const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { generateOllama } = require('../dist/ollama-client.js');
const { globalConfigSchematics, resolveGenerationConfig } = require('../dist/config.js');
const { loopHarness } = require('./helpers/loop-harness.cjs');
const encoder = new TextEncoder();
const limit = 1024 * 1024;
const content = value => JSON.stringify({done:false,message:{content:value}});
const end = JSON.stringify({done:true});
const tool = {done:false,message:{thinking:'Use a tool.',tool_calls:[{id:'repeat',function:{name:'missing',arguments:{}}}]}};
const packet = (...values) => new Response(values.map(JSON.stringify).join('\n'));
function request(overrides = {}) {
  return {settings:{serverUrl:'http://ollama.test',model:'test'},messages:[],tools:[],options:{},
    signal:new AbortController().signal,onThinking(){},onContent(){},...overrides};
}
function mockStream(t, chunks, close = true) {
  let cancelled = false;
  const stream = new ReadableStream({
    start(ctl) { for (const chunk of chunks) ctl.enqueue(encoder.encode(chunk)); if (close) ctl.close(); },
    cancel() { cancelled = true; },
  });
  t.mock.method(globalThis,'fetch',async () => new Response(stream));
  return () => ({cancelled,locked:stream.locked});
}

test('Defaults apply safety limits to old saved configurations', () => {
  const config = globalConfigSchematics.parse({fields:[{key:'serverUrl',value:'http://ollama.test'}]});
  const resolved = resolveGenerationConfig({getGlobalPluginConfig:()=>config,
    getPluginConfig:()=>({get:()=> 'test'})});
  assert.equal(resolved.timeoutMs,600000);
  assert.equal(resolved.maxToolRounds,16);
  assert.deepEqual(resolved.options,{});
});

test('Runtime validation rejects invalid safety settings before connecting', () => {
  for (const [key,value] of [['requestTimeoutSeconds',0],['requestTimeoutSeconds',Infinity],
    ['requestTimeoutSeconds',86401],['requestTimeoutSeconds',1.5],['maxToolRounds',0],
    ['maxToolRounds',129],['maxToolRounds',NaN]]) {
    const config = globalConfigSchematics.parse({fields:[{key:'serverUrl',value:'http://ollama.test'}]});
    assert.throws(()=>resolveGenerationConfig({getPluginConfig:()=>({get:()=> 'test'}),
      getGlobalPluginConfig:()=>({get:name=>name===key?value:config.get(name)})}),/must be an integer/);
  }
});

test('Timeout aborts a pending connection with an actionable error', async t => {
  let signal;
  t.mock.method(globalThis,'fetch',async (_url,opts) => {
    signal=opts.signal;
    return await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const keepAlive=delay(100);
  await assert.rejects(generateOllama(request({timeoutMs:20})),{name:'TimeoutError',message:/timed out/});
  assert.equal(signal.aborted,true);
  await keepAlive;
});

test('Timeout cancels a stalled body and preserves already emitted content', async t => {
  const state=mockStream(t,[content('Partial')+'\n'],false), text=[];
  const keepAlive=delay(100);
  await assert.rejects(generateOllama(request({timeoutMs:20,onContent:value=>text.push(value)})),{name:'TimeoutError'});
  assert.deepEqual(text,['Partial']);
  assert.deepEqual(state(),{cancelled:true,locked:false});
  await keepAlive;
});

test('The same deadline covers image capability lookup and generation', async t => {
  t.mock.method(globalThis,'fetch',async (url,{signal})=>{
    assert.match(url,/\/show$/);
    return await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const keepAlive=delay(100);
  await assert.rejects(generateOllama(request({timeoutMs:20,messages:[{role:'user',content:'Image',images:['AA==']}]})),{name:'TimeoutError'});
  await keepAlive;
});

test('Successful requests clear their timeout and release the stream', async t => {
  let signal;
  t.mock.method(globalThis,'fetch',async (_url,opts)=>{signal=opts.signal;return new Response(end);});
  await generateOllama(request({timeoutMs:20}));
  await delay(40);
  assert.equal(signal.aborted,false);
});

test('User cancellation remains distinct from request timeout', async t => {
  const abort=new AbortController();
  const state=mockStream(t,[content('Partial')+'\n'],false);
  const pending=generateOllama(request({signal:abort.signal,onContent:()=>abort.abort()}));
  await assert.rejects(pending,{name:'AbortError'});
  assert.deepEqual(state(),{cancelled:true,locked:false});
});

for (const chunks of [ ['x'.repeat(limit+1)], ['x'.repeat(limit+1)+'\n'], ['x'.repeat(limit),'x'],
  [content('가'.repeat(Math.ceil(limit/3)))+'\n'] ]) {
  test(`Rejects oversized JSON lines (${chunks.length} chunks, ${chunks[0].length} characters)`, async t => {
    const state=mockStream(t,chunks,false);
    await assert.rejects(generateOllama(request()),/1 MiB limit/);
    assert.deepEqual(state(),{cancelled:true,locked:false});
  });
}

test('Accepts the exact byte limit and valid final JSON without a newline', async t => {
  mockStream(t,[content('OK').padEnd(limit-1,' ')+'\r\n'+end]);
  const text=[];
  await generateOllama(request({onContent:value=>text.push(value)}));
  assert.deepEqual(text,['OK']);
});

test('A large transport chunk containing many small lines remains valid', async t => {
  const line=content('x'.repeat(1024))+'\n';
  const data=line.repeat(1100)+end;
  assert.ok(encoder.encode(data).length>limit);
  mockStream(t,[data]);
  let count=0;
  await generateOllama(request({onContent:()=>count++}));
  assert.equal(count,1100);
});

for (const finalAnswer of [false,true]) {
  test(`Tool budget ${finalAnswer?'allows a final answer':'stops repeated calls'} after the last allowed round`,async t=>{
    const h=loopHarness({config:{maxToolRounds:2}});t.after(h.close);
    let rounds=0;
    t.mock.method(globalThis,'fetch',async()=>++rounds===3&&finalAnswer
      ?packet({done:false,message:{content:'Done'}},{done:true}):packet(tool,{done:true}));
    assert.equal((await h.run()).type,finalAnswer?'complete':'error');
    assert.equal(rounds,3);
    assert.equal(h.confirmations.length,0);
    assert.equal(h.updates.filter(update=>update.type==='contentBlock.appendToolRequest').length,2);
    assert.equal(h.updates.filter(update=>update.type==='contentBlock.attachGenInfo').at(-1).genInfo.stats.stopReason,finalAnswer?'eosFound':'failed');
  });
}

test('A stalled confirmation can be cancelled without executing the tool',async t=>{
  const definition={type:'function',function:{name:'missing',parameters:{type:'object',properties:{}}}};
  let h;
  h=loopHarness({providers:[{identifier:'test/tool',tools:[definition]}],
    confirm:()=>{queueMicrotask(()=>h.abort());return new Promise(()=>{});}});
  t.after(h.close);
  t.mock.method(globalThis,'fetch',async()=>packet(tool,{done:true}));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.calls.length,0);
  assert.deepEqual(h.disposed,['test/tool']);
});

test('A loop request timeout is a failure, preserves partial output, and disposes tool sessions',async t=>{
  const definition={type:'function',function:{name:'missing',parameters:{type:'object',properties:{}}}};
  const h=loopHarness({config:{requestTimeoutSeconds:1},providers:[{identifier:'test/tool',tools:[definition]}]});
  t.after(h.close);
  const state=mockStream(t,[content('Partial')+'\n'],false);
  const keepAlive=delay(1100);
  const result=await h.run();
  assert.equal(result.type,'error');
  assert.match(JSON.stringify(result),/timed out/);
  assert.deepEqual(state(),{cancelled:true,locked:false});
  assert.ok(h.updates.some(update=>update.type==='contentBlock.appendText'&&update.text==='Partial'));
  assert.equal(h.updates.find(update=>update.type==='contentBlock.attachGenInfo').genInfo.stats.stopReason,'failed');
  assert.deepEqual(h.disposed,['test/tool']);
  await keepAlive;
});

test('Real HTTP handles timeout, disconnect, cancellation, and a subsequent successful request',async t=>{
  const {createServer}=require('node:http');
  let mode='headers';
  const server=createServer((req,res)=>{
    req.resume();
    if(mode==='headers')return;
    res.writeHead(200,{'content-type':'application/x-ndjson'});
    res.write(content('Partial')+'\n');
    if(mode==='disconnect')setImmediate(()=>res.destroy());
    if(mode==='success')res.end(end);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const settings={serverUrl:`http://127.0.0.1:${server.address().port}`,model:'test'};
  await assert.rejects(generateOllama(request({settings,timeoutMs:100})),{name:'TimeoutError'});
  mode='body';
  const text=[];
  await assert.rejects(generateOllama(request({settings,timeoutMs:100,onContent:value=>text.push(value)})),{name:'TimeoutError'});
  assert.deepEqual(text,['Partial']);
  mode='disconnect';
  await assert.rejects(generateOllama(request({settings,timeoutMs:1000})),/terminated|completion|fetch failed/);
  mode='body';
  const abort=new AbortController();
  await assert.rejects(generateOllama(request({settings,signal:abort.signal,onContent:()=>abort.abort()})),{name:'AbortError'});
  mode='success';
  assert.equal((await generateOllama(request({settings}))).toolCalls.length,0);
});
