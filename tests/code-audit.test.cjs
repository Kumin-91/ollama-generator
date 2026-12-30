const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Chat } = require('@lmstudio/sdk');
const { generateOllama, getOllamaContextLength } = require('../dist/ollama-client.js');
const { toOllamaMessages } = require('../dist/ollama-messages.js');
const { resolveOllamaSettings } = require('../dist/settings.js');
const { withAbort } = require('../dist/abort.js');
const { loopHarness } = require('./helpers/loop-harness.cjs');
const settings={serverUrl:'http://ollama.test',model:'test',apiKey:undefined};
const content=text=>({done:false,message:{content:text}});
const end={done:true};
const call=(id='call')=>({id,function:{name:'run',arguments:{}}});
const toolPacket={done:false,message:{tool_calls:[call()]}};
const definition={type:'function',function:{name:'run',description:'Run',parameters:{type:'object',properties:{}}}};
const providers=[{identifier:'test/tools',tools:[definition]}];
const packets=(...values)=>new Response(values.map(JSON.stringify).join('\n'));
const request=(overrides={})=>({settings,messages:[],tools:[],options:{},signal:new AbortController().signal,onThinking(){},onContent(){},...overrides});

test('A Stop received at the callingTool transition prevents tool execution',async t=>{
  let h;
  h=loopHarness({providers,onUpdate:update=>{
    if(update.type==='toolStatus.update'&&update.state.status.type==='callingTool')h.abort();
  }});
  t.after(h.close);
  t.mock.method(globalThis,'fetch',async()=>packets(toolPacket,end));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.calls.length,0);
});

test('Cancelling a thinking fragment prevents content from the same packet',async t=>{
  const abort=new AbortController(), text=[];
  t.mock.method(globalThis,'fetch',async()=>packets({done:false,message:{thinking:'Reason',content:'Late'}},end));
  await assert.rejects(generateOllama(request({signal:abort.signal,onThinking:()=>abort.abort(),onContent:value=>text.push(value)})),{name:'AbortError'});
  assert.deepEqual(text,[]);
});

test('Cancellation stops an unresponsive SDK image path lookup',async()=>{
  const abort=new AbortController();
  const history=Chat.from({messages:[{role:'user',content:[{type:'file',fileType:'image',name:'test.png',sizeBytes:1,identifier:'local:test'}]}]});
  const client={files:{getLocalFileAbsolutePath:()=>{queueMicrotask(()=>abort.abort());return new Promise(()=>{});}}};
  let timer;
  try {
    await Promise.race([
      assert.rejects(toOllamaMessages(history,client,abort.signal),{name:'AbortError'}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Image lookup ignored cancellation')),100);}),
    ]);
  } finally { clearTimeout(timer); }
});

test('Duplicate results for one historical call are rejected before HTTP',async()=>{
  const history=Chat.from({messages:[
    {role:'assistant',content:[{type:'toolCallRequest',toolCallRequest:{type:'function',id:'call',name:'run',arguments:{}}}]},
    {role:'tool',content:[{type:'toolCallResult',toolCallId:'call',content:'one'},{type:'toolCallResult',toolCallId:'call',content:'two'}]},
  ]});
  await assert.rejects(toOllamaMessages(history,{files:{}},new AbortController().signal),/duplicate.*result/i);
});

for (const [label, value, expected] of [
  ['string', 'A line\n"Quoted"', 'A line\n"Quoted"'],
  ['null', null, 'null'],
  ['undefined', undefined, 'undefined'],
  ['false', false, 'false'],
  ['zero', 0, '0'],
  ['empty string', '', ''],
]) {
  test(`Tool ${label} results retain their serialized content in history and UI`, async t => {
    const h = loopHarness({ providers, invoke: () => value });
    t.after(h.close);
    let round = 0;
    t.mock.method(globalThis, 'fetch', async (_url, opts) => {
      if (++round === 1) return packets(toolPacket, end);
      assert.equal(JSON.parse(opts.body).messages.at(-1).content, expected);
      return packets(content('Done'), end);
    });
    assert.equal((await h.run()).type, 'complete');
    assert.equal(round, 2);
    assert.equal(h.updates.find(update => update.type === 'contentBlock.appendToolResult').content, expected);
  });
}

test('Non-streaming metadata bodies have a byte limit and release the reader',async t=>{
  let cancelled=false;
  const stream=new ReadableStream({start(ctl){ctl.enqueue(new Uint8Array(8*1024*1024+1).fill(32));},cancel(){cancelled=true;}});
  t.mock.method(globalThis,'fetch',async()=>new Response(stream));
  const abort=new AbortController();
  const timer=setTimeout(()=>abort.abort(),100);
  t.after(()=>clearTimeout(timer));
  await assert.rejects(generateOllama(request({signal:abort.signal,messages:[{role:'user',content:'image',images:['AA==']}]})),/JSON response.*limit/i);
  assert.equal(cancelled,true);
  assert.equal(stream.locked,false);
});

test('Tool calls accumulated across valid packets have a total limit',async t=>{
  t.mock.method(globalThis,'fetch',async()=>packets(...Array.from({length:129},(_,i)=>({done:false,message:{tool_calls:[call('call-'+i)]}})),end));
  await assert.rejects(generateOllama(request()),/limit.*tool calls/i);
});

test('Rejects duplicate tool IDs before emitting fragments from the invalid packet', async t => {
  const text = [];
  t.mock.method(globalThis, 'fetch', async () => packets(content('OK'), toolPacket,
    { done: true, message: { content: 'late', tool_calls: [call()] } }));
  await assert.rejects(generateOllama(request({ onContent: value => text.push(value) })), /duplicate tool call ID/i);
  assert.deepEqual(text, ['OK']);
});

test('Rejects a packet over the remaining tool budget before emitting its fragments', async t => {
  const text = [];
  const first = {done:false, message:{tool_calls:Array.from({length:127}, (_, i) => call(String(i)))}};
  const excess = {done:true, message:{thinking:'late', content:'late', tool_calls:[call('a'), call('b')]}};
  t.mock.method(globalThis, 'fetch', async () => packets(first, excess));
  const append = value => text.push(value);
  await assert.rejects(generateOllama(request({onContent:append, onThinking:append})), /limit.*tool calls/i);
  assert.deepEqual(text, []);
});

test('Invalid UTF-8 is rejected instead of rewriting tool arguments',async t=>{
  const prefix=Buffer.from('{"done":false,"message":{"tool_calls":[{"function":{"name":"run","arguments":{"text":"');
  const suffix=Buffer.from('"}}}]}}\n{"done":true}');
  t.mock.method(globalThis,'fetch',async()=>new Response(Buffer.concat([prefix,Buffer.from([255]),suffix])));
  await assert.rejects(generateOllama(request()),/UTF-8|encoded data/i);
});

test('Request abort takes precedence over a masked HTTP error body',async t=>{
  const abort=new AbortController();
  t.mock.method(globalThis,'fetch',async()=>{abort.abort();return new Response('not JSON',{status:500});});
  await assert.rejects(generateOllama(request({signal:abort.signal})),{name:'AbortError'});
});

test('Unavailable or cancelled context metadata does not fail a completed answer',async t=>{
  t.mock.method(globalThis,'fetch',async()=>packets({models:[{model:'test:latest',context_length:4096}]}));
  assert.equal(await getOllamaContextLength(settings,new AbortController().signal),4096);
  const abort=new AbortController();abort.abort();
  assert.equal(await getOllamaContextLength(settings,abort.signal),undefined);
});

test('Malformed UTF-8 and a stalled cancellation acknowledgment cannot hang cleanup',async t=>{
  let cancelStarted=false;
  const stream=new ReadableStream({
    start(ctl){ctl.enqueue(new Uint8Array([255,10]));},
    cancel(){cancelStarted=true;return new Promise(()=>{});},
  });
  t.mock.method(globalThis,'fetch',async()=>new Response(stream));
  let timer;
  try {
    await Promise.race([
      assert.rejects(generateOllama(request()),/UTF-8|encoded data/i),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Cleanup hung')),100);}),
    ]);
  } finally {clearTimeout(timer);}
  assert.equal(cancelStarted,true);
  assert.equal(stream.locked,false);
});

test('HTTP redirects cannot forward prompts to an unconfigured endpoint',async t=>{
  const {createServer}=require('node:http');
  const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const close=server=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));};
  let forwarded=0;
  const target=createServer((req,res)=>{forwarded++;req.resume();res.end(JSON.stringify(end));});
  await listen(target);t.after(()=>close(target));
  const source=createServer((req,res)=>{req.resume();res.writeHead(307,{location:`http://127.0.0.1:${target.address().port}/api/chat`});res.end();});
  await listen(source);t.after(()=>close(source));
  await assert.rejects(generateOllama(request({settings:{...settings,serverUrl:`http://127.0.0.1:${source.address().port}`},messages:[{role:'user',content:'Private prompt'}]})),/redirect/i);
  assert.equal(forwarded,0);
});

test('Every byte split of a multi-packet UTF-8 response produces identical content',async t=>{
  const bytes=Buffer.from([content('가😀'),{done:false,message:{thinking:'想'}},content('나'),end].map(JSON.stringify).join('\r\n'));
  for(let split=1;split<bytes.length;split++){
    const text=[],reason=[];
    t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({start(ctl){ctl.enqueue(bytes.subarray(0,split));ctl.enqueue(bytes.subarray(split));ctl.close();}})));
    await generateOllama(request({onContent:value=>text.push(value),onThinking:value=>reason.push(value)}));
    assert.equal(text.join(''),'가😀나',`split ${split}`);
    assert.deepEqual(reason,['想']);
    t.mock.restoreAll();
  }
});

test('Invalid API key characters fail without echoing the key in the error',()=>{
  for(const apiKey of ['dummy\u0000secret','dummy\tsecret','dummy\u007fsecret','dummy\u0100secret']){
    assert.throws(()=>resolveOllamaSettings({...settings,apiKey}),error=>{
      assert.match(error.message,/API Key/);
      assert.ok(!error.message.includes('dummy'));
      assert.ok(!error.message.includes('secret'));
      return true;
    });
  }
});

test('URL and model control characters are rejected rather than silently normalized',()=>{
  for(const values of [{serverUrl:'https://exam\nple.test'},{model:'test\u0000name'}]){
    assert.throws(()=>resolveOllamaSettings({...settings,apiKey:'',...values}),/control characters/);
  }
});

test('Already resolved operations cannot win against an already cancelled signal',async()=>{
  const abort=new AbortController();abort.abort();
  await assert.rejects(withAbort(Promise.resolve('late'),abort.signal),{name:'AbortError'});
});

test('Malformed URL errors do not contain credentials',()=>{
  assert.throws(()=>resolveOllamaSettings({...settings,apiKey:'',serverUrl:'https://user:dummy-secret@[broken'}),error=>{
    assert.match(error.message,/valid HTTP/);
    assert.ok(!error.message.includes('dummy-secret'));
    return true;
  });
});

test('Invalid stream packet shapes fail before reporting tool calls',async t=>{
  for(const value of [null,[],{}, {done:false}, {done:'true',message:{}},
    {done:false,message:{content:1}}, {done:false,message:{thinking:1}},
    {done:false,message:{tool_calls:{}}}, {done:false,message:{tool_calls:[{function:{name:'run',arguments:[]}}]}}]){
    t.mock.method(globalThis,'fetch',async()=>packets(value,end));
    await assert.rejects(generateOllama(request()),/invalid/i);
    t.mock.restoreAll();
  }
});

test('Invalid low-level timeout values are rejected before fetch',async t=>{
  t.mock.method(globalThis,'fetch',async()=>assert.fail('Unexpected HTTP'));
  for(const timeoutMs of [0,-1,NaN,Infinity,1.5,86400001]){
    await assert.rejects(generateOllama(request({timeoutMs})),/timeout must be/);
  }
});

test('One response may contain the maximum tool calls without changing their arguments',async t=>{
  const calls=Array.from({length:128},(_,i)=>call('max-'+i));
  t.mock.method(globalThis,'fetch',async()=>packets({done:false,message:{tool_calls:calls}},end));
  const result=await generateOllama(request());
  assert.equal(result.toolCalls.length,128);
  assert.equal(result.toolCalls.at(-1).id,'max-127');
});

test('A historical call may have only one result even across separate messages',async()=>{
  const history=Chat.from({messages:[
    {role:'assistant',content:[{type:'toolCallRequest',toolCallRequest:{type:'function',id:'call',name:'run',arguments:{}}}]},
    {role:'tool',content:[{type:'toolCallResult',toolCallId:'call',content:'one'}]},
    {role:'user',content:[{type:'text',text:'Continue'}]},
    {role:'tool',content:[{type:'toolCallResult',toolCallId:'call',content:'two'}]},
  ]});
  await assert.rejects(toOllamaMessages(history,{files:{}},new AbortController().signal),/duplicate result/);
});
