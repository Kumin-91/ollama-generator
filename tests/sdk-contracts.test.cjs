const assert=require('node:assert/strict');
const {test}=require('node:test');
const {processingUpdateSchema}=require('./helpers/sdk-contracts.cjs');
const {loopHarness}=require('./helpers/loop-harness.cjs');
const {main}=require('../dist/index.js');
const tool={type:'function',function:{name:'run',parameters:{type:'object',properties:{}}}};
const packets=(...values)=>new Response(values.map(JSON.stringify).join('\n'));

test('Tool completion updates satisfy the actual installed SDK wire schema',async t=>{
  const h=loopHarness({providers:[{identifier:'test/tools',tools:[tool]}]});t.after(h.close);
  let clock=0,round=0;
  t.mock.method(performance,'now',()=>clock+=0.125);
  t.mock.method(globalThis,'fetch',async()=>++round===1
    ?packets({done:false,message:{tool_calls:[{function:{name:'run',arguments:{}}}]}},{done:true,total_duration:800000000})
    :packets({done:false,message:{content:'Done'}},{done:true,total_duration:1250000000}));
  assert.equal((await h.run()).type,'complete');
  const updates = h.updates.map(update => {
    const parsed=processingUpdateSchema.safeParse(update);
    assert.equal(parsed.success,true,JSON.stringify({update,issues:parsed.error?.issues}));
    return parsed.data;
  });
  assert.deepEqual(updates.filter(update => update.type === 'contentBlock.attachGenInfo')
    .map(update => update.genInfo.stats.totalTimeSec), [0.8, 1.25]);
  assert.deepEqual(updates.filter(update => update.type === 'contentBlock.appendToolResult')
    .map(update => update.name), ['run']);
});

for (const phase of ['needsNaming', 'suggestName']) {
  test(`A stalled ${phase} RPC cannot keep a completed response open`, { timeout: 5000 }, async t => {
    let release;
    const stalled = new Promise(resolve => { release = resolve; });
    const h = loopHarness(phase === 'needsNaming'
      ? { needsNaming: stalled }
      : { needsNaming: true, suggestName: () => stalled });
    t.after(() => {
      h.abort();
      release(phase === 'needsNaming' ? false : undefined);
      return h.close();
    });
    t.mock.method(globalThis, 'fetch', async () => packets({done:false,message:{content:'Done'}},{done:true}));
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
      assert.equal(milliseconds, 3000);
      return deadline.signal;
    });
    const result = h.run();
    await new Promise(resolve => setImmediate(resolve));
    const endpoint = phase === 'needsNaming' ? 'processingNeedsNaming' : 'processingSuggestName';
    assert.ok(h.requests.some(request => request.endpoint === endpoint));
    deadline.abort(new DOMException('Naming timed out.', 'TimeoutError'));
    assert.equal((await result).type, 'complete');
  });
}

test("The production entry point registers Generator and Loop together", async () => {
  const registrations = [];
  const context = {};
  for (const name of ["withConfigSchematics", "withGlobalConfigSchematics", "withGenerator",
    "withPredictionLoopHandler", "withPromptPreprocessor", "withToolsProvider"]) {
    context[name] = () => { registrations.push(name); return context; };
  }
  await main(context);
  assert.deepEqual(registrations, ["withConfigSchematics", "withGlobalConfigSchematics", "withGenerator", "withPredictionLoopHandler"]);
});

test("Returning from a Loop completes the request without default-loop delegation", { timeout: 1000 }, async (t) => {
  const loop = loopHarness();
  t.after(loop.close);
  const result = await loop.run(async () => {});
  assert.deepEqual(result, { type: "complete", taskId: "loop-check" });
  assert.deepEqual(loop.requests, []);
});
