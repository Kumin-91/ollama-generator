const assert = require("node:assert/strict");
const { test } = require("node:test");
const { generateOllama, getOllamaContextLength } = require("../dist/ollama-client.js");
const { nativeGenerationInfo } = require("../dist/loop-renderer.js");

test("Overlapping generations keep fragments, tools, usage, and context isolated", async (t) => {
  const streams = new Map();
  const fragments = new Map();
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const { model } = JSON.parse(request.body);
    return new Response(new ReadableStream({
      start(stream) { streams.set(model, stream); },
    }));
  });
  const start = model => {
    const text = [];
    fragments.set(model, text);
    return generateOllama({
      settings: { serverUrl: "http://ollama.test", model },
      messages: [{ role: "user", content: model }], tools: [], options: {},
      signal: new AbortController().signal,
      onThinking: value => text.push(`thinking:${value}`), onContent: value => text.push(value),
    });
  };
  const send = (model, packet) => streams.get(model).enqueue(
    new TextEncoder().encode(`${JSON.stringify(packet)}\n`),
  );
  const finish = (model, prompt, output) => {
    send(model, { done: true, prompt_eval_count: prompt, eval_count: output, eval_duration: 1000000000 });
    streams.get(model).close();
  };
  const first = start("first");
  const second = start("second");
  send("first", { done: false, message: { thinking: "one", content: "First" } });
  send("second", { done: false, message: {
    content: "Second", tool_calls: [{ id: "second-call", function: { name: "lookup", arguments: {} } }],
  } });
  finish("second", 200, 20);
  const secondResult = await second;
  send("first", { done: false, message: { tool_calls: [
    { id: "first-call", function: { name: "lookup", arguments: { source: "first" } } },
  ] } });
  finish("first", 100, 10);
  const firstResult = await first;
  assert.deepEqual(fragments.get("first"), ["thinking:one", "First"]);
  assert.deepEqual(fragments.get("second"), ["Second"]);
  assert.deepEqual(firstResult.toolCalls.map(call => call.id), ["first-call"]);
  assert.deepEqual(secondResult.toolCalls.map(call => call.id), ["second-call"]);
  for (const [result, tokens, used] of [[firstResult, 10, 110], [secondResult, 20, 220]]) {
    const {stats} = nativeGenerationInfo("test", result, true, 1000);
    assert.equal(stats.tokensPerSecond, tokens);
    assert.equal(stats.totalTokensCount, used);
  }
});

const packets = values => new Response(values.map(value => JSON.stringify(value)).join("\n"));
const usagePacket = (overrides = {}) => ({
  done: true, done_reason: "stop", prompt_eval_count: 1200,
  eval_count: 30, eval_duration: 500751127, ...overrides,
});

test("Native statistics do not invent invalid usage or divide by zero", async (t) => {
  for (const packet of [
    {done:true},
    usagePacket({prompt_eval_count:-1,eval_count:1.5,eval_duration:-1,total_duration:-1}),
    usagePacket({prompt_eval_count:Number.MAX_SAFE_INTEGER,eval_count:1,eval_duration:0}),
    usagePacket({prompt_eval_count:0,eval_count:0,eval_duration:0}),
  ]) {
    t.mock.method(globalThis,"fetch",async ()=>packets([packet]));
    const result=await generateOllama({settings:{serverUrl:"http://ollama.test",model:"test"},
      messages:[],tools:[],options:{},signal:new AbortController().signal,onContent(){},onThinking(){}});
    const {stats}=nativeGenerationInfo("test",result,true);
    assert.equal(stats.tokensPerSecond,undefined);
    assert.equal(stats.totalTimeSec,undefined);
    assert.equal(stats.totalTokensCount,packet.prompt_eval_count===0?0:undefined);
    assert.equal(stats.predictedTokensCount,Number.isSafeInteger(packet.eval_count)&&packet.eval_count>=0?packet.eval_count:undefined);
  }
});

test("Context lookup uses the exact registry model, optional auth, and proxy path", async (t) => {
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(String(url),"https://ollama.test/proxy/api/ps");
    assert.equal(options.method,"GET");
    assert.equal(options.body,undefined);
    assert.equal(new Headers(options.headers).get("authorization"),"Bearer token");
    return Response.json({models:[{name:"different:latest",context_length:4096},
      {model:"registry.test:5000/team/model:latest",context_length:128000}]});
  });
  const settings={serverUrl:"https://ollama.test/proxy",model:"registry.test:5000/team/model",apiKey:"token"};
  assert.equal(await getOllamaContextLength(settings,new AbortController().signal),128000);
});

test("Context lookup failures stay unavailable", async (t) => {
  for (const mode of ["http","network","json","missing"]) {
    t.mock.method(globalThis,"fetch",async ()=>{
      if(mode==="network")throw new TypeError("test network error");
      if(mode==="http")return new Response("unavailable",{status:503});
      if(mode==="json")return new Response("invalid JSON");
      return Response.json({models:[]});
    });
    assert.equal(await getOllamaContextLength({serverUrl:"https://ollama.test",model:"test"},new AbortController().signal),undefined);
  }
});

test("Does not guess a context limit from a different model, invalid values, or conflicting runners", async (t) => {
  const settings = { serverUrl: "https://ollama.test", model: "model:q8", apiKey: undefined };
  for (const models of [
    [{ name: "other:q8", context_length: 128000 }],
    [{ name: "model:q4", context_length: 128000 }],
    [{ name: "model:q8", context_length: 0 }],
    [{ name: "model:q8", context_length: "128000" }],
    [{ name: "model:q8", context_length: 128000 }, { name: "model:q8", context_length: 4096 }],
  ]) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ models }));
    assert.equal(await getOllamaContextLength(settings, new AbortController().signal), undefined);
  }
});

test("The optional context lookup has a timeout", async (t) => {
  t.mock.method(AbortSignal,"timeout",milliseconds=>{
    assert.equal(milliseconds,3000);
    return AbortSignal.abort(new DOMException("test timeout","TimeoutError"));
  });
  t.mock.method(globalThis,"fetch",()=>assert.fail("An expired lookup must not make a request"));
  assert.equal(await getOllamaContextLength({serverUrl:"https://ollama.test",model:"test"},new AbortController().signal),undefined);
});

test("First includes reasoning latency and server output counts include thinking", async (t) => {
  let now=1000;
  t.mock.method(performance,"now",()=>now);
  t.mock.method(globalThis,"fetch",async ()=>new Response(new ReadableStream({
    start(stream) {
      now=1250;
      stream.enqueue(new TextEncoder().encode(JSON.stringify({done:false,message:{thinking:"Thinking"}})+"\n"));
      setImmediate(()=>{
        now=2000;
        stream.enqueue(new TextEncoder().encode(JSON.stringify({done:false,message:{content:"Answer"}})+"\n"));
        stream.enqueue(new TextEncoder().encode(JSON.stringify(usagePacket())+"\n"));
        stream.close();
      });
    },
  })));
  const result=await generateOllama({settings:{serverUrl:"http://ollama.test",model:"test"},
    messages:[],tools:[],options:{},signal:new AbortController().signal,onContent(){},onThinking(){}});
  const {stats}=nativeGenerationInfo("test",result,false);
  assert.equal(stats.predictedTokensCount,30);
  assert.equal(stats.timeToFirstTokenSec,0.25);
  assert.equal(stats.tokensPerSecond.toFixed(2),"59.91");
});
