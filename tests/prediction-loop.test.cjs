const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loopHarness } = require('./helpers/loop-harness.cjs');
const { globalConfigSchematics } = require('../dist/config.js');
const { owner, name } = require('../manifest.json');
const packet = (...values) => new Response(values.map(value=>JSON.stringify(value)).join('\n'));
const done = {done:true,done_reason:'stop',prompt_eval_count:100,eval_count:10,eval_duration:500000000,prompt_eval_duration:100000000,total_duration:800000000};
const text = value => ({done:false,message:{content:value}});
const toolCall = (args={a:1,b:2},id='call-1',name='add') => ({done:false,message:{thinking:'Use the calculator.',tool_calls:[{id,function:{name,arguments:args}}]}});
const tool = {type:'function',function:{name:'add',description:'Add two integers',parameters:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}},required:['a','b'],additionalProperties:false}}};
const providers = [{identifier:'test/calculator',tools:[tool]}];
function setup(t, options={}) {
  const h=loopHarness(options); t.after(h.close);
  t.mock.method(globalThis,'fetch',async ()=>assert.fail('Unexpected HTTP request'));
  return h;
}
function blocks(h) {
  return h.updates.filter(update=>update.type==='contentBlock.create').map(block=>({...block,
    text:h.updates.filter(update=>update.type==='contentBlock.appendText'&&update.id===block.id).map(update=>update.text).join(''),
  }));
}

for(const pluginIdentifier of [`${owner}/${name}`,`dev/${owner}/${name}`]) {
  test(`Accepts the exact own Generator identity: ${pluginIdentifier}`,async t=>{
    const h=setup(t,{source:{type:'generator',pluginIdentifier}});
    t.mock.method(globalThis,'fetch',async ()=>packet(text('OK'),done));
    assert.equal((await h.run()).type,'complete');
    assert.equal(blocks(h).find(block=>block.includeInContext).text,'OK');
  });
}
test('Foreign and misleading Generator names are rejected before history, tools, or HTTP',async t=>{
  for(const pluginIdentifier of ['other/generator',`x/dev/${owner}/${name}`,`${owner}/${name}-copy`]) {
    const h=setup(t,{source:{type:'generator',pluginIdentifier}});
    assert.equal((await h.run()).type,'error');
    assert.equal(h.requests.length,1);
    assert.equal(h.requests[0].endpoint,'processingGetOrLoadTokenSource');
  }
});
test('A local model with a matching identifier is still rejected',async t=>{
  const h=setup(t,{source:{type:'model',identifier:`${owner}/${name}`}});
  t.mock.method(h.client.llm,'model',async ()=>({identifier:`${owner}/${name}`,modelKey:'local-model'}));
  assert.equal((await h.run()).type,'error');
  assert.equal(h.requests.length,1);
});
test('Thinking ends cleanly and native generation info is attached to the answer',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>String(url).endsWith('/ps')
    ?Response.json({models:[{name:'test:latest',context_length:1000}]})
    :packet({done:false,message:{thinking:'Reason.'}},text('Answer'),done));
  assert.equal((await h.run()).type,'complete');
  const values=blocks(h);
  assert.equal(values[0].style.type,'thinking'); assert.equal(values[0].includeInContext,false);
  assert.ok(h.updates.some(update=>update.type==='contentBlock.setStyle'&&update.id===values[0].id&&update.style.ended));
  assert.equal(values[1].text,'Answer'); assert.equal(values[1].includeInContext,true);
  assert.equal(values.length,2);
  assert.deepEqual(h.updates.filter(update=>update.type==='status.create').map(update=>update.state),
    [{status:'done',text:'Context (last request): 110 / 1,000 tokens (11.00%)'}]);
  const update=h.updates.find(update=>update.type==='contentBlock.attachGenInfo');
  assert.equal(update.id,values[1].id);
  assert.equal(update.genInfo.identifier,'test:latest');
  assert.equal(update.genInfo.stats.stopReason,'eosFound');
  assert.equal(update.genInfo.stats.tokensPerSecond,20);
  assert.equal(update.genInfo.stats.predictedTokensCount,10);
  assert.equal(update.genInfo.stats.promptTokensCount,100);
  assert.equal(update.genInfo.stats.totalTokensCount,110);
  assert.ok(update.genInfo.stats.timeToFirstTokenSec>=0);
  assert.deepEqual(update.genInfo.loadModelConfig.fields,[{key:'llm.load.contextLength',value:1000}]);
  assert.doesNotMatch(values.slice(0,2).map(block=>block.text).join(''),/Token Stats|Context:|Stop|Alpha|<!--/);
});
test('Missing usage and context stay unavailable and do not fail the answer',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>String(url).endsWith('/ps')?Response.json({models:[]}):packet(text('OK'),{done:true}));
  assert.equal((await h.run()).type,'complete');
  assert.equal(blocks(h)[0].text,'OK');
  assert.equal(blocks(h).length,1);
  assert.equal(h.updates.find(update=>update.type==='status.create').state.text,'Context (last request): N/A / N/A tokens (N/A)');
  const {genInfo}=h.updates.find(update=>update.type==='contentBlock.attachGenInfo');
  assert.equal(genInfo.stats.predictedTokensCount,undefined);
  assert.equal(genInfo.stats.totalTokensCount,undefined);
  assert.deepEqual(genInfo.loadModelConfig.fields,[]);
});
test('Literal LFM think tags remain ordinary content',async t=>{
  const h=setup(t); t.mock.method(globalThis,'fetch',async ()=>packet(text('<think>literal</think>OK'),done));
  await h.run(); assert.equal(blocks(h)[0].text,'<think>literal</think>OK');
});
test('Tools require confirmation, retain reasoning and IDs, and continue to the final answer',async t=>{
  const h=setup(t,{providers,invoke:call=>call.arguments.a+call.arguments.b,config:{}});
  let round=0;
  t.mock.method(globalThis,'fetch',async (_url,request)=>{
    const body=JSON.parse(request.body); round++;
    assert.equal(body.tools[0].function.name,'add');
    if(round===1) return packet(toolCall(),done);
    assert.equal(body.messages[1].thinking,'Use the calculator.');
    assert.equal(body.messages[1].tool_calls[0].id,'call-1');
    assert.deepEqual(body.messages[2],{role:'tool',content:'3',tool_call_id:'call-1',tool_name:'add'});
    assert.doesNotMatch(JSON.stringify(body.messages),/Token Stats|Context:/);
    return packet(text('3'),done);
  });
  assert.equal((await h.run()).type,'complete'); assert.equal(round,2);
  assert.equal(h.confirmations[0].pluginIdentifier,'test/calculator'); assert.equal(h.calls.length,1);
  const thinking=blocks(h).find(block=>block.style?.type==='thinking');
  const call=h.updates.find(update=>update.type==='contentBlock.appendToolRequest');
  assert.notEqual(call.id,thinking.id);
  assert.equal(blocks(h).find(block=>block.id===call.id).includeInContext,true);
  assert.deepEqual(h.disposed,['test/calculator']);
  assert.deepEqual(h.updates.filter(update=>update.type==='contentBlock.attachGenInfo').map(update=>update.genInfo.stats.stopReason),['toolCalls','eosFound']);
});
test('Approved argument edits are validated, executed, saved, and echoed to the next round',async t=>{
  const h=setup(t,{providers,confirm:()=>({type:'allow',toolArgsOverride:{a:5,b:7}}),invoke:call=>call.arguments.a+call.arguments.b});
  let round=0;
  t.mock.method(globalThis,'fetch',async (_url,request)=>{
    if(++round===1)return packet(toolCall(),done);
    const body=JSON.parse(request.body);
    assert.deepEqual(body.messages[1].tool_calls[0].function.arguments,{a:5,b:7});
    assert.equal(body.messages[2].content,'12'); return packet(text('12'),done);
  });
  assert.equal((await h.run()).type,'complete');
  assert.deepEqual(h.calls[0].arguments,{a:5,b:7});
  assert.deepEqual(h.updates.find(update=>update.type==='contentBlock.replaceToolRequest').parameters,{a:5,b:7});
});
for(const mode of ['denied','invalid-edit','invalid-original','unknown-tool']) {
  test(`${mode} calls cannot execute a tool`,async t=>{
    const h=setup(t,{providers,confirm:()=>mode==='denied'?{type:'deny',denyReason:'No'}:{type:'allow',toolArgsOverride:{a:'bad',b:2}}});
    let round=0;
    t.mock.method(globalThis,'fetch',async (_url,request)=>{
      if(++round===1)return packet(toolCall(mode==='invalid-original'?{a:'bad',b:2}:{a:1,b:2},'call-1',mode==='unknown-tool'?'missing':'add'),done);
      assert.match(JSON.parse(request.body).messages[2].content,/error/); return packet(text('Not executed.'),done);
    });
    assert.equal((await h.run()).type,'complete'); assert.equal(h.calls.length,0);
    assert.equal(h.confirmations.length,['invalid-original','unknown-tool'].includes(mode)?0:1);
    assert.equal(h.disposed.length,1);
  });
}
test('A tool execution error fails the turn and closes the tool session',async t=>{
  const h=setup(t,{providers,invoke:()=>{throw Error('Execution failed');}});
  t.mock.method(globalThis,'fetch',async ()=>packet(toolCall(),done));
  assert.equal((await h.run()).type,'error'); assert.equal(h.calls.length,1); assert.equal(h.disposed.length,1);
  assert.ok(h.updates.some(update=>update.type==='toolStatus.update'&&update.state.status.type==='toolCallFailed'));
});
test('Duplicate tool names fail before inference',async t=>{
  const h=setup(t,{providers:[...providers,{identifier:'other/calculator',tools:[tool]}]});
  assert.equal((await h.run()).type,'error'); assert.equal(h.disposed.length,2);
});
test('Reused model call IDs become unique across tool rounds',async t=>{
  const h=setup(t,{providers}); let round=0; let previous;
  t.mock.method(globalThis,'fetch',async (_url,request)=>{
    const body=JSON.parse(request.body); round++;
    if(round<3)return packet(toolCall({},'reused','missing'),done);
    previous=body.messages.filter(message=>message.tool_calls).map(message=>message.tool_calls[0].id);
    return packet(text('OK'),done);
  });
  assert.equal((await h.run()).type,'complete'); assert.equal(new Set(previous).size,2);
});
test('Truncated streams never execute generated tool calls',async t=>{
  const h=setup(t,{providers});t.mock.method(globalThis,'fetch',async ()=>packet(toolCall()));
  assert.equal((await h.run()).type,'error'); assert.equal(h.confirmations.length,0);assert.equal(h.calls.length,0);assert.equal(h.disposed.length,1);
});
test('Cancellation during thinking closes the block and reports native userStopped',async t=>{
  let h;
  h=setup(t,{config:{},onUpdate:update=>{if(update.type==='contentBlock.appendText')h.abort();}});
  t.mock.method(globalThis,'fetch',async ()=>packet({done:false,message:{thinking:'Partial'}},done));
  assert.equal((await h.run()).type,'complete');assert.equal(blocks(h).length,1);
  assert.ok(h.updates.some(update=>update.type==='contentBlock.setStyle'&&update.style.ended));
  assert.equal(h.updates.find(update=>update.type==='contentBlock.attachGenInfo').genInfo.stats.stopReason,'userStopped');
});
test('Cancellation during confirmation executes no tool and closes its session',async t=>{
  let h; h=setup(t,{providers,confirm:()=>{h.abort();return {type:'allow'};}});
  t.mock.method(globalThis,'fetch',async ()=>packet(toolCall(),done));
  assert.equal((await h.run()).type,'complete');assert.equal(h.calls.length,0);assert.equal(h.disposed.length,1);
});
test('Cancellation during an unresponsive tool returns promptly without another round',async t=>{
  let h;h=setup(t,{providers,invoke:()=>{h.abort();return new Promise(()=>{});}});
  t.mock.method(globalThis,'fetch',async ()=>packet(toolCall(),done));
  assert.equal((await h.run()).type,'complete');assert.equal(h.calls.length,1);assert.equal(h.disposed.length,1);
});
test('Conversation naming uses the user message without another generation',async t=>{
  const h=setup(t,{needsNaming:true});t.mock.method(globalThis,'fetch',async ()=>packet(text('OK'),done));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.requests.find(request=>request.endpoint==='processingSuggestName').parameter.name,'Reply OK.');
});

test('Naming failures leave a completed response successful',async t=>{
  const h=setup(t,{needsNaming:true,suggestName:()=>{throw Error('Naming unavailable');}});
  t.mock.method(globalThis,'fetch',async ()=>packet(text('OK'),done));
  assert.equal((await h.run()).type,'complete');
  assert.equal(blocks(h)[0].text,'OK');
});
test('Cancellation while tool sessions initialize disposes a late session',async ()=>{
  const {openToolSession}=require('../dist/loop-tools.js');
  const abort=new AbortController();let ready;let disposed=0;
  const pending=openToolSession({abortSignal:abort.signal,startToolUseSession:()=>new Promise(resolve=>{ready=resolve;})});
  abort.abort();await assert.rejects(pending,{name:'AbortError'});
  ready({tools:[],[Symbol.dispose](){disposed++;}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(disposed,1);
});
test('Cancellation during tool session handoff disposes the ready session',async ()=>{
  const {openToolSession}=require('../dist/loop-tools.js');
  const abort=new AbortController();let disposed=0;
  const pending=openToolSession({abortSignal:abort.signal,startToolUseSession:()=>Promise.resolve({
    tools:[],[Symbol.dispose](){disposed++;},
  })});
  queueMicrotask(()=>abort.abort());
  await assert.rejects(pending,{name:'AbortError'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(disposed,1);
});
test('Multiple requested tools retain distinct UI IDs and matching results',async t=>{
  const h=setup(t,{providers,invoke:call=>call.arguments.a+call.arguments.b});let round=0;
  t.mock.method(globalThis,'fetch',async (_url,request)=>{
    if(++round===1) return packet({done:false,message:{tool_calls:[
      {id:'one',function:{name:'add',arguments:{a:1,b:2}}},
      {id:'two',function:{name:'add',arguments:{a:3,b:4}}},
    ]}},done);
    const body=JSON.parse(request.body);
    assert.deepEqual(body.messages.slice(2).map(message=>[message.tool_call_id,message.content]),[['one','3'],['two','7']]);
    return packet(text('10'),done);
  });
  assert.equal((await h.run()).type,'complete');
  assert.deepEqual(h.confirmations.map(request=>request.callId),[0,1]);
  assert.deepEqual(h.updates.filter(update=>update.type==='contentBlock.appendToolResult').map(update=>update.callId),[0,1]);
});
test('Independent chats keep results, tool sessions, and cancellation isolated',async t=>{
  let first;
  first=setup(t,{model:'first:latest',providers,invoke:()=>{first.abort();return new Promise(()=>{});}});
  const second=setup(t,{model:'second:latest',providers,invoke:call=>call.arguments.a+call.arguments.b,config:{}});
  t.mock.method(globalThis,'fetch',async (_url,request)=>{
    const body=JSON.parse(request.body);
    if(body.messages.length===1)return packet(toolCall(),done);
    assert.equal(body.model,'second:latest'); assert.equal(body.messages[2].content,'3');
    return packet(text('Second answer'),done);
  });
  const results=await Promise.all([first.run(),second.run()]);
  assert.ok(results.every(result=>result.type==='complete'));
  assert.ok(!blocks(first).some(block=>block.style?.type==='customLabel'));
  assert.equal(second.updates.filter(update=>update.type==='contentBlock.attachGenInfo').at(-1).genInfo.stats.tokensPerSecond,20);
  assert.deepEqual(first.disposed,['test/calculator']);assert.deepEqual(second.disposed,['test/calculator']);
});
test('Image forwarding and capability checks remain available in the Loop',async t=>{
  const h=setup(t,{history:{messages:[{role:'user',content:[
    {type:'text',text:'Describe.'},{type:'file',name:'sample.png',identifier:'base64:aW1hZ2U=',sizeBytes:5,fileType:'image'},
  ]}]}});
  let lookups=0;
  t.mock.method(globalThis,'fetch',async (url,request)=>{
    if(String(url).endsWith('/show')){lookups++;return Response.json({capabilities:['vision','completion']});}
    assert.deepEqual(JSON.parse(request.body).messages[0].images,['aW1hZ2U=']);
    return packet(text('Image'),done);
  });
  assert.equal((await h.run()).type,'complete');assert.equal(lookups,1);
});
test('MCP bridge provider identities are retained in confirmation and tool sessions',async t=>{
  const h=setup(t,{providers:[{identifier:'mcp/calculator',tools:[tool]}]});let round=0;
  t.mock.method(globalThis,'fetch',async ()=>++round===1?packet(toolCall(),done):packet(text('OK'),done));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.confirmations[0].pluginIdentifier,'mcp/calculator');
  assert.deepEqual(h.disposed,['mcp/calculator']);
});

test('Token limit completion uses the native length-limit reason',async t=>{
  const h=setup(t,{config:{}});
  t.mock.method(globalThis,'fetch',async ()=>packet(text('Partial'),{...done,done_reason:'length'}));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.updates.find(update=>update.type==='contentBlock.attachGenInfo').genInfo.stats.stopReason,'maxPredictedTokensReached');
});
test('Native statistics are enabled by default without context requests',async t=>{
  const h=setup(t);
  t.mock.method(globalThis,'fetch',async url=>{assert.ok(String(url).endsWith('/chat'));return packet(text('OK'),done);});
  assert.equal((await h.run()).type,'complete');
  const {genInfo}=h.updates.find(update=>update.type==='contentBlock.attachGenInfo');
  assert.equal(genInfo.stats.predictedTokensCount,10);
  assert.equal(genInfo.stats.tokensPerSecond,20);
  assert.equal(genInfo.stats.promptTokensCount,undefined);
  assert.equal(genInfo.stats.totalTokensCount,undefined);
  assert.deepEqual(genInfo.loadModelConfig.fields,[]);
  assert.equal(blocks(h).length,1);
  assert.equal(h.updates.filter(update=>update.type==='status.create').length,0);
});
test('A truncated response reports failed without invented final usage',async t=>{
  const h=setup(t,{config:{}});
  t.mock.method(globalThis,'fetch',async ()=>packet(text('Partial')));
  assert.equal((await h.run()).type,'error');
  const {stats}=h.updates.find(update=>update.type==='contentBlock.attachGenInfo').genInfo;
  assert.equal(stats.stopReason,'failed');
  assert.equal(stats.predictedTokensCount,undefined);
});

test('Context is shown once after the final tool round using its latest usage',async t=>{
  const h=setup(t,{providers,config:{contextUsage:true}});
  let round=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).endsWith('/ps'))return Response.json({models:[{name:'test:latest',context_length:1000}]});
    return ++round===1?packet(toolCall(),done):packet(text('3'),{...done,prompt_eval_count:200,eval_count:20});
  });
  assert.equal((await h.run()).type,'complete');
  const context=h.updates.filter(update=>update.type==='status.create');
  assert.equal(context.length,1);
  assert.deepEqual(context[0].state,{status:'done',text:'Context (last request): 220 / 1,000 tokens (22.00%)'});
  assert.ok(blocks(h).every(block=>!block.text.includes('Context')));
});
test('Unavailable context lookup still shows measured tokens without inventing a limit',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>String(url).endsWith('/ps')
    ?new Response('Unavailable',{status:503}):packet(text('Answer'),done));
  assert.equal((await h.run()).type,'complete');
  assert.equal(blocks(h).length,1);
  assert.equal(h.updates.find(update=>update.type==='status.create').state.text,'Context (last request): 110 / N/A tokens (N/A)');
});
test('Cancelled responses do not display a completed context snapshot',async t=>{
  let h;
  h=setup(t,{config:{contextUsage:true},onUpdate:update=>{if(update.type==='contentBlock.appendText')h.abort();}});
  t.mock.method(globalThis,'fetch',async url=>{
    assert.ok(String(url).endsWith('/chat'));
    return packet(text('Partial'),done);
  });
  assert.equal((await h.run()).type,'complete');
  assert.equal(blocks(h).length,1);
  assert.equal(blocks(h)[0].text,'Partial');
  assert.equal(h.updates.filter(update=>update.type==='status.create').length,0);
});

test('A failed stream cannot leave a completed context status',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>{
    assert.ok(String(url).endsWith('/chat'));
    return packet(text('Partial'));
  });
  assert.equal((await h.run()).type,'error');
  assert.equal(blocks(h)[0].text,'Partial');
  assert.equal(h.updates.filter(update=>update.type==='status.create').length,0);
});

test('Cancellation during context lookup keeps the answer without a completed status',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).endsWith('/ps')){
      h.abort();
      return Response.json({models:[{name:'test:latest',context_length:1000}]});
    }
    return packet(text('Answer'),done);
  });
  assert.equal((await h.run()).type,'complete');
  assert.equal(blocks(h)[0].text,'Answer');
  const statistics = h.updates.filter(update => update.type === 'contentBlock.attachGenInfo');
  assert.equal(statistics.length, 1);
  assert.equal(statistics[0].genInfo.stats.stopReason, 'eosFound');
  assert.equal(statistics[0].genInfo.stats.predictedTokensCount, 10);
  assert.equal(statistics[0].genInfo.stats.tokensPerSecond, 20);
  assert.equal(h.updates.filter(update=>update.type==='status.create').length,0);
});

test('Context status follows the answer and native statistics, with zero usage preserved',async t=>{
  const h=setup(t,{config:{contextUsage:true}});
  t.mock.method(globalThis,'fetch',async url=>String(url).endsWith('/ps')
    ?Response.json({models:[{name:'test:latest',context_length:131072}]})
    :packet(text('Answer'),{...done,prompt_eval_count:0,eval_count:0}));
  assert.equal((await h.run()).type,'complete');
  const statusIndex=h.updates.findIndex(update=>update.type==='status.create');
  assert.deepEqual(h.updates[statusIndex].state,{status:'done',text:'Context (last request): 0 / 131,072 tokens (0.00%)'});
  assert.ok(statusIndex>h.updates.findIndex(update=>update.type==='contentBlock.attachGenInfo'));
  assert.deepEqual(blocks(h).map(block=>block.text),['Answer']);
});

test('A Stop received while statistics are attached prevents context status creation',async t=>{
  let h;
  h=setup(t,{config:{contextUsage:true},onUpdate:update=>{
    if(update.type==='contentBlock.attachGenInfo')h.abort();
  }});
  t.mock.method(globalThis,'fetch',async url=>String(url).endsWith('/ps')
    ?Response.json({models:[{name:'test:latest',context_length:1000}]})
    :packet(text('Answer'),done));
  assert.equal((await h.run()).type,'complete');
  assert.equal(h.updates.filter(update=>update.type==='status.create').length,0);
});


test('An empty response shows a notice and native usage without entering model context', async t => {
  const h = setup(t);
  t.mock.method(globalThis, 'fetch', async () => packet({ ...done, eval_count: 0 }));
  assert.equal((await h.run()).type, 'complete');
  const output = blocks(h);
  assert.equal(output.length, 1);
  assert.equal(output[0].includeInContext, false);
  assert.match(output[0].text, /returned no output/i);
  const info = h.updates.find(update => update.type === 'contentBlock.attachGenInfo');
  assert.equal(info.id, output[0].id);
  assert.equal(info.genInfo.stats.predictedTokensCount, 0);
  assert.equal(info.genInfo.stats.stopReason, 'eosFound');
});

test('Thinking-only and length-limited responses keep their original output and statistics', async t => {
  for (const withThinking of [false, true]) {
    const h = setup(t);
    t.mock.method(globalThis, 'fetch', async () => packet(
      ...(withThinking ? [{ done: false, message: { thinking: 'Reasoning only.' } }] : []),
      { ...done, done_reason: 'length', eval_count: withThinking ? 10 : 0 },
    ));
    assert.equal((await h.run()).type, 'complete');
    assert.equal(blocks(h).length, 1);
    assert.equal(blocks(h)[0].includeInContext, false);
    if (withThinking) {
      assert.equal(blocks(h)[0].text, 'Reasoning only.');
      assert.equal(blocks(h)[0].style.type, 'thinking');
    } else {
      assert.match(blocks(h)[0].text, /returned no output/i);
    }
    assert.equal(h.updates.find(update => update.type === 'contentBlock.attachGenInfo').genInfo.stats.stopReason,
      'maxPredictedTokensReached');
  }
});

test('Stopping before any output does not create an empty-response notice', async t => {
  const h = setup(t);
  t.mock.method(globalThis, 'fetch', async () => {
    h.abort();
    return packet(done);
  });
  assert.equal((await h.run()).type, 'complete');
  assert.deepEqual(blocks(h), []);
});


test('Context Length is retained across tool rounds and statistics use the reported loaded limit', async t => {
  for (const actualLimit of [8192, undefined]) {
    const h = setup(t, { providers, config: {
      contextUsage: true, contextLengthOption: { checked: true, value: 16384 },
    } });
    let rounds = 0, lookups = 0;
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      if (String(url).endsWith('/ps')) {
        lookups++;
        return Response.json({ models: actualLimit === undefined ? [] : [
          { name: 'test:latest', context_length: actualLimit },
        ] });
      }
      assert.equal(JSON.parse(request.body).options.num_ctx, 16384);
      return ++rounds === 1 ? packet(toolCall(), done) : packet(text('Done'), done);
    });
    assert.equal((await h.run()).type, 'complete');
    assert.equal(rounds, 2);
    assert.equal(lookups, 1);
    const info = h.updates.filter(update => update.type === 'contentBlock.attachGenInfo').at(-1).genInfo;
    assert.deepEqual(info.loadModelConfig.fields, actualLimit === undefined ? [] : [
      { key: 'llm.load.contextLength', value: actualLimit },
    ]);
    const status = h.updates.find(update => update.type === 'status.create').state.text;
    assert.equal(status, actualLimit === undefined
      ? 'Context (last request): 110 / N/A tokens (N/A)'
      : 'Context (last request): 110 / 8,192 tokens (1.34%)');
  }
});


test('Empty-response statistics survive context lookup and cancellation suppresses the notice', async t => {
  for (const cancelLookup of [false, true]) {
    const h = setup(t, { config: { contextUsage: true } });
    t.mock.method(globalThis, 'fetch', async url => {
      if (String(url).endsWith('/ps')) {
        if (cancelLookup) h.abort();
        return Response.json({ models: [{ name: 'test:latest', context_length: 1000 }] });
      }
      return packet({ ...done, eval_count: 0 });
    });
    assert.equal((await h.run()).type, 'complete');
    if (cancelLookup) {
      assert.deepEqual(blocks(h), []);
      assert.equal(h.updates.filter(update => update.type === 'status.create').length, 0);
    } else {
      assert.equal(blocks(h)[0].includeInContext, false);
      assert.match(blocks(h)[0].text, /returned no output/i);
      const info = h.updates.find(update => update.type === 'contentBlock.attachGenInfo').genInfo;
      assert.equal(info.stats.totalTokensCount, 100);
      assert.equal(h.updates.find(update => update.type === 'status.create').state.text,
        'Context (last request): 100 / 1,000 tokens (10.00%)');
    }
  }
});


test('Stop Strings and Keep Alive persist across SDK tool rounds', async t => {
  const h = setup(t, { providers, config: {
    thinking: 'on', contextUsage: true,
    stopStrings: '["<END>"]',
    keepAliveOption: { checked: true, value: 0 },
    contextLengthOption: { checked: true, value: 8192 },
  } });
  let rounds = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (String(url).endsWith('/ps')) return Response.json({ models: [] });
    const body = JSON.parse(request.body);
    assert.equal(body.keep_alive, 0);
    assert.equal(body.think, true);
    assert.ok(!Object.hasOwn(body, 'format'));
    assert.deepEqual(body.options, { num_ctx: 8192, stop: ['<END>'] });
    if (++rounds === 1) return packet(toolCall(), done);
    assert.equal(body.messages.at(-1).role, 'tool');
    return packet(text('Answer'), done);
  });
  assert.equal((await h.run()).type, 'complete');
  assert.equal(rounds, 2);
  assert.equal(h.calls.length, 1);
  const answer = blocks(h).find(block => block.text === 'Answer');
  assert.ok(answer);
  assert.equal(answer.includeInContext, true);
  const info = h.updates.filter(update => update.type === 'contentBlock.attachGenInfo').at(-1);
  assert.equal(info.id, answer.id);
  assert.equal(info.genInfo.stats.predictedTokensCount, 10);
  assert.deepEqual(info.genInfo.loadModelConfig.fields, []);
  assert.equal(h.updates.find(update => update.type === 'status.create').state.text,
    'Context (last request): 110 / N/A tokens (N/A)');
});

test('Saved response format settings are ignored after removal', async t => {
  const fields = globalConfigSchematics.serialize().fields;
  assert.ok(fields.every(field => !['responseFormat', 'jsonSchema'].includes(field.shortKey)));
  const h = setup(t, { config: { responseFormat: 'schema', jsonSchema: '{' } });
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    assert.ok(!Object.hasOwn(JSON.parse(request.body), 'format'));
    return packet(text('Answer'), done);
  });
  assert.equal((await h.run()).type, 'complete');
  assert.equal(blocks(h)[0].text, 'Answer');
});

test('Saved Stop Strings lists and JSON text both work through the real SDK config parser', async t => {
  for (const stopStrings of [['<END>', '\nUser:'], '["<END>", "\\nUser:"]', '']) {
    const h = setup(t, { config: { stopStrings } });
    t.mock.method(globalThis, 'fetch', async (_url, request) => {
      const options = JSON.parse(request.body).options;
      if (stopStrings === '') assert.equal(options, undefined);
      else assert.deepEqual(options.stop, ['<END>', '\nUser:']);
      return packet(text('Answer'), done);
    });
    assert.equal((await h.run()).type, 'complete');
    assert.equal(blocks(h)[0].text, 'Answer');
  }
});
