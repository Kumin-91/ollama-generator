const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Chat } = require("@lmstudio/sdk");
const { generate } = require("../dist/generator.js");
const { globalConfigSchematics } = require("../dist/config.js");
const { resolveGenerationOptions } = require("../dist/settings.js");

function controller(overrides = {}) {
  const values = {
    model: "lfm-2.5-1.2b-instruct",
    serverUrl: "http://ollama.test:11434",
    apiKey: "",
    thinking: "default",
    stopStrings: [],
    keepAliveOption: { checked: false, value: 300 },
    requestTimeoutSeconds: 600,
    maxToolRounds: 16,
    contextUsage: false,
    contextLengthOption: { checked: false, value: 4096 },
    temperatureOption: { checked: false, value: 0.8 },
    topPOption: { checked: false, value: 0.9 },
    maxTokensOption: { checked: false, value: 512 },
    seedOption: { checked: false, value: 0 },
    topKOption: { checked: false, value: 40 },
    repeatPenaltyOption: { checked: false, value: 1 },
    minPOption: { checked: false, value: 0 },
    ...overrides,
  };
  const abortController = new AbortController();
  const fragments = [];
  const config = { get(key) {
    assert.ok(Object.hasOwn(values, key), `Unknown configuration key: ${key}`);
    return values[key];
  } };
  return {
    fragments,
    abortController,
    ctl: {
      abortSignal: abortController.signal,
      client: { files: {} },
      getPluginConfig: () => config,
      getGlobalPluginConfig: () => config,
      getToolDefinitions: () => [],
      fragmentGenerated: (text) => fragments.push(text),
    },
  };
}

function successStream() {
  return packets([{ message: { content: "settings-ready" }, done: false }, { done: true }]);
}

function packets(values) {
  return new Response(values.map(value => JSON.stringify(value)).join("\n"), {
    headers: { "content-type": "application/x-ndjson" },
  });
}

const history = () => Chat.from([{ role: "user", content: "settings test" }]);

test("SDK defaults keep existing configurations on server settings", () => {
  const config = globalConfigSchematics.parse({ fields: [] });
  assert.deepEqual(resolveGenerationOptions(config), {});
  const previous = globalConfigSchematics.parse({ fields: [
    { key: "advanced", value: true }, { key: "temperature", value: 0.1 },
    { key: "temperatureEnabled", value: true }, { key: "topP", value: 0.1 },
    { key: "temperatureOverride", value: "0.1" },
    { key: "useTemperature", value: true }, { key: "temperatureValue", value: 0.1 },
  ] });
  assert.deepEqual(resolveGenerationOptions(previous), {});
});

test("Internal checkbox fields serialize and parse through the installed SDK", async (t) => {
  const fields = globalConfigSchematics.serialize().fields;
  const temperature = fields.find(field => field.shortKey === "temperatureOption");
  assert.equal(temperature.typeKey, "checkboxNumeric");
  assert.deepEqual(temperature.defaultValue, { checked: false, value: 0.8 });
  assert.deepEqual(temperature.typeParams.slider, { min: 0, max: 2, step: 0.01 });
  const state = controller();
  state.ctl.getGlobalPluginConfig = () => globalConfigSchematics.parse({ fields: [
    { key: "serverUrl", value: "http://ollama.test:11434" },
    { key: "temperatureOption", value: { checked: true, value: 0.1 } },
    { key: "topPOption", value: { checked: false, value: 0.1 } },
    { key: "minPOption", value: { checked: true, value: 0 } },
  ] });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.deepEqual(JSON.parse(options.body).options, { temperature: 0.1, min_p: 0 });
    return successStream();
  });
  await generate(state.ctl, history());
});

test("Uses configured server and model without inference overrides", async (t) => {
  const state = controller();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(String(url), "http://ollama.test:11434/api/chat");
    assert.equal(new Headers(options.headers).get("authorization"), null);
    assert.deepEqual(JSON.parse(options.body), {
      model: "lfm-2.5-1.2b-instruct",
      messages: [{ role: "user", content: "settings test" }],
      stream: true,
    });
    return successStream();
  });
  await generate(state.ctl, history());
  assert.equal(calls, 1);
  assert.equal(state.fragments.join(""), "settings-ready");
});

test("Keeps model aliases and optional auth on the configured server", async (t) => {
  const state = controller({ serverUrl: "https://ollama.test/proxy/api/", apiKey: " test-token ", model: "gpt-local-alias" });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(String(url), "https://ollama.test/proxy/api/chat");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer test-token");
    assert.equal(JSON.parse(options.body).model, "gpt-local-alias");
    return successStream();
  });
  await generate(state.ctl, history());
  assert.equal(state.fragments.join(""), "settings-ready");
});

test("Does not retry generation after server errors", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(JSON.stringify({ error: "test server error" }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  });
  await assert.rejects(generate(controller().ctl, history()));
  assert.equal(calls, 1);
});

test("Omits every unchecked override regardless of its saved value", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(!Object.hasOwn(body, "options"));
    assert.ok(!Object.hasOwn(body, "think"));
    return successStream();
  });
  await generate(controller({ temperatureOption: { checked: false, value: 1.5 },
    topPOption: { checked: false, value: 0.1 }, seedOption: { checked: false, value: 0 } }).ctl, history());
  await generate(controller().ctl, history());
});

test("Sends checked numeric options and preserves zero values", async (t) => {
  const state = controller({ thinking: "off", temperatureOption: { checked: true, value: 0 },
    topPOption: { checked: true, value: 0.1 }, maxTokensOption: { checked: true, value: 256 },
    seedOption: { checked: true, value: 0 }, topKOption: { checked: true, value: 50 },
    repeatPenaltyOption: { checked: true, value: 1.05 }, minPOption: { checked: true, value: 0 } });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.think, false);
    assert.deepEqual(body.options, { temperature: 0, top_p: 0.1, num_predict: 256, seed: 0,
      top_k: 50, repeat_penalty: 1.05, min_p: 0 });
    return successStream();
  });
  await generate(state.ctl, history());
});

test("Maps Thinking modes without an overall toggle", async (t) => {
  for (const [thinking, expected] of [["on", true], ["low", "low"], ["medium", "medium"], ["high", "high"]]) {
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.think, expected);
      assert.ok(!Object.hasOwn(body, "options"));
      return successStream();
    });
    await generate(controller({ thinking }).ctl, history());
  }
});

test("Allows individual overrides and Ollama's unlimited/random sentinel", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    bodies.push(JSON.parse(options.body));
    return successStream();
  });
  await generate(controller({ topPOption: { checked: true, value: 0 } }).ctl, history());
  await generate(controller({ maxTokensOption: { checked: true, value: -1 }, seedOption: { checked: true, value: -1 } }).ctl, history());
  assert.deepEqual(bodies[0].options, { top_p: 0 });
  assert.deepEqual(bodies[1].options, { num_predict: -1, seed: -1 });
});

test("Rejects invalid numbers before sending HTTP requests", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  for (const [key, value] of [
    ["temperatureOption", NaN], ["temperatureOption", Infinity],
    ["temperatureOption", -0.1], ["temperatureOption", 2.1],
    ["topPOption", 1.1], ["minPOption", -1],
    ["repeatPenaltyOption", -1], ["repeatPenaltyOption", Infinity],
    ["topKOption", 1.5], ["seedOption", 2147483648], ["seedOption", 1.5],
    ["maxTokensOption", 0], ["maxTokensOption", -2],
  ]) {
    await assert.rejects(generate(controller({ [key]: { checked: true, value } }).ctl, history()), /valid|Response Length/);
  }
});

test("Decodes split UTF-8 packets and reports Thinking separately", async (t) => {
  const state = controller();
  const fragments = [];
  state.ctl.fragmentGenerated = (text, opts) => fragments.push([text, opts]);
  const data = new TextEncoder().encode([
    { done: false, message: { thinking: "생각" } },
    { done: false, message: { content: "안녕" } },
    { done: true },
  ].map(value => JSON.stringify(value)).join("\r\n"));
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(stream) {
      for (let i = 0; i < data.length; i += 7) stream.enqueue(data.slice(i, i + 7));
      stream.close();
    },
  })));
  await generate(state.ctl, history());
  assert.deepEqual(fragments, [["생각", { reasoningType: "reasoning" }], ["안녕", undefined]]);
});

test("Keeps native tool arguments, IDs, names, and results across history", async (t) => {
  const state = controller();
  const calls = [];
  Object.assign(state.ctl, {
    getToolDefinitions: () => [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    toolCallGenerationStarted: () => {}, toolCallGenerationNameReceived: () => {},
    toolCallGenerationArgumentFragmentGenerated: () => {}, toolCallGenerationEnded: call => calls.push(call),
  });
  const chat = Chat.from({ messages: [
    { role: "assistant", content: [{ type: "toolCallRequest", toolCallRequest: { type: "function", id: "call-1", name: "lookup", arguments: { city: "Seoul" } } }] },
    { role: "tool", content: [{ type: "toolCallResult", toolCallId: "call-1", content: "Sunny" }] },
  ] });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.messages[0].tool_calls, [{ id: "call-1", function: { name: "lookup", arguments: { city: "Seoul" } } }]);
    assert.deepEqual(body.messages[1], { role: "tool", content: "Sunny", tool_call_id: "call-1", tool_name: "lookup" });
    assert.equal(body.tools[0].function.name, "lookup");
    return packets([{ done: false, message: { tool_calls: [
      { id: "native-1", function: { name: "lookup", arguments: { city: "Busan" } } },
      { function: { name: "lookup", arguments: { city: "Jeju" } } },
    ] } }, { done: true }]);
  });
  await generate(state.ctl, chat);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, "native-1");
  assert.match(calls[1].id, /^[\da-f-]{36}$/);
  assert.deepEqual(calls[1].arguments, { city: "Jeju" });
});

test("Generator tool IDs remain unique against saved history and survive the next request", async (t) => {
  const state = controller();
  const calls = [], started = [];
  Object.assign(state.ctl, {
    toolCallGenerationStarted: call => started.push(call.toolCallId),
    toolCallGenerationNameReceived() {},
    toolCallGenerationArgumentFragmentGenerated() {},
    toolCallGenerationEnded: call => calls.push(call),
  });
  const chat = Chat.from({ messages: [
    { role: "assistant", content: [{ type: "toolCallRequest", toolCallRequest: {
      type: "function", id: "reused", name: "lookup", arguments: {},
    } }] },
    { role: "tool", content: [{ type: "toolCallResult", toolCallId: "reused", content: "Old result" }] },
    { role: "user", content: [{ type: "text", text: "Look up another city." }] },
  ] });
  t.mock.method(globalThis, "fetch", async () => packets([
    { done: false, message: { tool_calls: [
      { id: "reused", function: { name: "lookup", arguments: { city: "Seoul" } } },
      { id: "native-new", function: { name: "lookup", arguments: { city: "Busan" } } },
    ] } },
    { done: true },
  ]));
  await generate(state.ctl, chat);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].id, "reused");
  assert.equal(calls[1].id, "native-new");
  assert.deepEqual(started, calls.map(call => call.id));
  chat.append({ role: "assistant", content: calls.map(call => ({ type: "toolCallRequest", toolCallRequest: call })) });
  chat.append({ role: "tool", content: calls.map(call => ({ type: "toolCallResult", toolCallId: call.id, content: "New result" })) });
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const messages = JSON.parse(request.body).messages;
    const ids = messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(messages.filter(message => message.role === "tool").map(message => message.tool_call_id), ids);
    return successStream();
  });
  await generate(state.ctl, chat);
});

test("Rejects invalid or truncated streams before reporting tool calls", async (t) => {
  for (const ending of [{ done: false, message: { tool_calls: [{ function: { name: "bad", arguments: "{}" } }] } },
    { error: "test stream error" }, null]) {
    const state = controller();
    state.ctl.toolCallGenerationStarted = () => assert.fail("Tool call must not execute");
    t.mock.method(globalThis, "fetch", async () => packets([
      { done: false, message: { tool_calls: [{ function: { name: "lookup", arguments: {} } }] } },
      ...(ending ? [ending] : []),
    ]));
    await assert.rejects(generate(state.ctl, history()), /Ollama/);
  }
});

test("Cancels and releases the native response stream after an active abort", async (t) => {
  const state = controller();
  let cancelled = false;
  state.ctl.fragmentGenerated = () => state.abortController.abort();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode('{"done":false,"message":{"content":"first"}}\n')); },
    cancel() { cancelled = true; },
  })));
  await assert.doesNotReject(generate(state.ctl, history()));
  assert.equal(cancelled, true);
});

test("Skips HTTP requests for missing settings or cancellation", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  await assert.rejects(generate(controller({ serverUrl: "" }).ctl, history()), /Ollama Server URL/);
  const state = controller();
  state.abortController.abort();
  await assert.doesNotReject(generate(state.ctl, history()));
});

test("Treats cancellation while connecting as a normal stop", async (t) => {
  const state = controller();
  t.mock.method(globalThis, "fetch", async () => {
    state.abortController.abort();
    throw new DOMException("This operation was aborted", "AbortError");
  });
  await assert.doesNotReject(generate(state.ctl, history()));
  assert.deepEqual(state.fragments, []);
});

test("Preserves partial output when aborting a pending response read", async (t) => {
  const state = controller();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('{"done":false,"message":{"content":"partial"}}\n'));
      state.abortController.signal.addEventListener("abort", () => {
        stream.error(new DOMException("This operation was aborted", "AbortError"));
      });
    },
  })));
  const generation = generate(state.ctl, history());
  await new Promise(resolve => setImmediate(resolve));
  state.abortController.abort();
  await assert.doesNotReject(generation);
  assert.deepEqual(state.fragments, ["partial"]);
});

test("Rejects non-image attachments instead of silently dropping them", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  const chat = Chat.from({ messages: [{ role: "user", content: [
    { type: "text", text: "Describe this image." },
    { type: "file", name: "fixture.pdf", identifier: "test-document", sizeBytes: 10, fileType: "application/pdf" },
  ] }] });
  await assert.rejects(generate(controller().ctl, chat), /attachments/i);
});

test("Rejects orphaned results and duplicate IDs in tool history", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  const orphan = Chat.from({ messages: [{ role: "tool", content: [
    { type: "toolCallResult", toolCallId: "orphan", content: "result" },
  ] }] });
  await assert.rejects(generate(controller().ctl, orphan), /matching tool call/i);
  const duplicate = Chat.from({ messages: [{ role: "assistant", content: [
    { type: "toolCallRequest", toolCallRequest: { type: "function", id: "same", name: "lookup", arguments: {} } },
    { type: "toolCallRequest", toolCallRequest: { type: "function", id: "same", name: "lookup", arguments: {} } },
  ] }] });
  await assert.rejects(generate(controller().ctl, duplicate), /duplicate.*ID/);
});

test("Rejects duplicate generated tool IDs before reporting any calls", async (t) => {
  const state = controller();
  state.ctl.toolCallGenerationStarted = () => assert.fail("Tool call must not execute");
  t.mock.method(globalThis, "fetch", async () => packets([
    { done: false, message: { tool_calls: [{ id: "same", function: { name: "lookup", arguments: { a: 1 } } }] } },
    { done: false, message: { tool_calls: [{ id: "same", function: { name: "lookup", arguments: { a: 2 } } }] } },
    { done: true },
  ]));
  await assert.rejects(generate(state.ctl, history()), /duplicate.*ID/);
});

test("Rejects a null streaming message", async (t) => {
  t.mock.method(globalThis, "fetch", async () => packets([{ done: false, message: null }, { done: true }]));
  await assert.rejects(generate(controller().ctl, history()), /invalid chat message/);
});

test("Skips configuration and history processing when already stopped", async () => {
  const state = controller();
  state.abortController.abort();
  state.ctl.getPluginConfig = () => assert.fail("Configuration must not be read after cancellation");
  await assert.doesNotReject(generate(state.ctl, history()));
});

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
function imagePart(identifier = `base64:${pngBase64}`) {
  return { type: "file", name: "fixture.png", identifier, sizeBytes: Buffer.from(pngBase64, "base64").length, fileType: "image" };
}
function imageHistory() {
  return Chat.from({ messages: [{ role: "user", content: [
    { type: "text", text: "Describe this image." }, imagePart(),
  ] }] });
}

test("Checks the exact model and sends multiple images with their original messages", async (t) => {
  const state = controller({ serverUrl: "https://ollama.test/proxy/api/", apiKey: " test-token ", model: "gemma-4-e2b:latest" });
  const chat = Chat.from({ messages: [
    { role: "user", content: [{ type: "text", text: "First" }, imagePart(), imagePart()] },
    { role: "assistant", content: [{ type: "text", text: "Answer" }] },
    { role: "user", content: [imagePart()] },
  ] });
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    urls.push(String(url));
    const body = JSON.parse(options.body);
    assert.equal(body.model, "gemma-4-e2b:latest");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer test-token");
    if (String(url).endsWith("/show")) {
      assert.deepEqual(body, { model: "gemma-4-e2b:latest" });
      return Response.json({ capabilities: ["completion", "vision", "thinking"] });
    }
    assert.deepEqual(body.messages, [
      { role: "user", content: "First", images: [pngBase64, pngBase64] },
      { role: "assistant", content: "Answer" },
      { role: "user", content: "", images: [pngBase64] },
    ]);
    return successStream();
  });
  await generate(state.ctl, chat);
  assert.deepEqual(urls, ["https://ollama.test/proxy/api/show", "https://ollama.test/proxy/api/chat"]);
  assert.equal(state.fragments.join(""), "settings-ready");
});

test("Reads local images using the SDK file handle and preserves image bytes", async (t) => {
  const { mkdtemp, writeFile, rm } = require("node:fs/promises");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const directory = await mkdtemp(join(tmpdir(), "ollama-image-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "fixture.png");
  await writeFile(path, Buffer.from(pngBase64, "base64"));
  const state = controller();
  state.ctl.client.files.getLocalFileAbsolutePath = async name => {
    assert.equal(name, "stored-image");
    return { path };
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new Headers(options.headers).get("authorization"), null);
    if (String(url).endsWith("/show")) return Response.json({ capabilities: ["vision"] });
    assert.deepEqual(JSON.parse(options.body).messages[0].images, [pngBase64]);
    return successStream();
  });
  await generate(state.ctl, Chat.from({ messages: [{ role: "user", content: [imagePart("local:stored-image")] }] }));
});

test("Does not send images to a text-only model or use stale capabilities for a new model", async (t) => {
  const checkedModels = [];
  let chats = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith("/show")) {
      checkedModels.push(body.model);
      return Response.json({ capabilities: body.model === "vision-model" ? ["vision"] : ["completion"] });
    }
    chats++;
    return successStream();
  });
  await generate(controller({ model: "vision-model" }).ctl, imageHistory());
  await assert.rejects(generate(controller({ model: "text-model" }).ctl, imageHistory()), /text-model.*does not support image input/);
  assert.deepEqual(checkedModels, ["vision-model", "text-model"]);
  assert.equal(chats, 1);
});

test("Rejects missing or malformed capability metadata before sending images", async (t) => {
  for (const value of [null, {}, { capabilities: "vision" }, { capabilities: ["vision", null] }]) {
    t.mock.method(globalThis, "fetch", async (url) => {
      assert.ok(String(url).endsWith("/show"));
      return Response.json(value);
    });
    await assert.rejects(generate(controller().ctl, imageHistory()), /valid model capabilities/);
  }
});

test("Surfaces capability lookup errors without generating or retrying", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    calls++;
    assert.ok(String(url).endsWith("/show"));
    return Response.json({ error: "model not found" }, { status: 404 });
  });
  await assert.rejects(generate(controller().ctl, imageHistory()), /Ollama \(404\): model not found/);
  assert.equal(calls, 1);
});

test("Stops normally during capability lookup without sending images", async (t) => {
  const state = controller();
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok(String(url).endsWith("/show"));
    state.abortController.abort();
    return Response.json({ capabilities: ["vision"] });
  });
  await assert.doesNotReject(generate(state.ctl, imageHistory()));
  assert.deepEqual(state.fragments, []);
});

test("Rejects empty images and attachments in unsupported roles before HTTP", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  const empty = Chat.from({ messages: [{ role: "user", content: [imagePart("base64:")] }] });
  await assert.rejects(generate(controller().ctl, empty), /attachment.*empty/);
  for (const role of ["system", "assistant"]) {
    const chat = Chat.from({ messages: [{ role, content: [imagePart()] }] });
    await assert.rejects(generate(controller().ctl, chat), /only supported in user messages/);
  }
});

test("Stops normally while resolving a local image path", async (t) => {
  const state = controller();
  state.ctl.client.files.getLocalFileAbsolutePath = async () => {
    state.abortController.abort();
    return { path: "/not/read/after/cancellation.png" };
  };
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  const chat = Chat.from({ messages: [{ role: "user", content: [imagePart("local:stored-image")] }] });
  await assert.doesNotReject(generate(state.ctl, chat));
});

test("Only the Beta context toggle remains, and obsolete settings do not change inference", () => {
  const fields = globalConfigSchematics.serialize().fields;
  assert.ok(!fields.some(field => ["inputStats", "outputStats"].includes(field.shortKey)));
  assert.deepEqual(fields.filter(field => field.typeParams.displayName.startsWith("(Beta)")).map(field=>field.shortKey),["contextUsage"]);
  assert.equal(globalConfigSchematics.parse({fields:[]}).get("contextUsage"),false);
  const previous = globalConfigSchematics.parse({ fields: [
    { key: "inputStats", value: false }, { key: "outputStats", value: false }, { key: "contextUsage", value: true },
  ] });
  assert.equal(previous.get("contextUsage"),true);
  assert.deepEqual(resolveGenerationOptions(previous),{});
});

test("The programmatic Generator returns only the model response, including with old statistics settings", async (t) => {
  const state = controller({ inputStats: true, outputStats: true, contextUsage: true });
  t.mock.method(globalThis, "fetch", async url => {
    assert.ok(String(url).endsWith("/chat"));
    return packets([{ done: false, message: { content: "Answer" } },
      { done: true, prompt_eval_count: 1200, eval_count: 30, eval_duration: 500751127 }]);
  });
  await generate(state.ctl,history());
  assert.deepEqual(state.fragments,["Answer"]);
});


test("A programmatic Generator reports empty output while preserving Thinking-only responses", async t => {
  const state = controller();
  t.mock.method(globalThis, "fetch", async () => packets([{ done: true }]));
  await assert.rejects(generate(state.ctl, history()), /returned no output/i);
  assert.deepEqual(state.fragments, []);
  t.mock.method(globalThis, "fetch", async () => packets([
    { done: false, message: { thinking: "Reasoning only." } },
    { done: true, done_reason: "length" },
  ]));
  await generate(state.ctl, history());
  assert.deepEqual(state.fragments, ["Reasoning only."]);
});


test("Context Length uses an unchecked numeric field and remains absent from old configurations", () => {
  const field = globalConfigSchematics.serialize().fields.find(field => field.shortKey === "contextLengthOption");
  assert.equal(field.typeKey, "checkboxNumeric");
  assert.deepEqual(field.defaultValue, { checked: false, value: 4096 });
  assert.equal(field.typeParams.min, 1);
  assert.equal(field.typeParams.int, true);
  assert.deepEqual(resolveGenerationOptions(globalConfigSchematics.parse({ fields: [] })), {});
});

test("Context Length is sent with other selected options and unchecked values are omitted", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const body = JSON.parse(request.body);
    if (calls++ === 0) assert.deepEqual(body.options, { num_ctx: 8192, temperature: 0 });
    else assert.ok(!Object.hasOwn(body, "options"));
    return successStream();
  });
  await generate(controller({ contextLengthOption: { checked: true, value: 8192 },
    temperatureOption: { checked: true, value: 0 } }).ctl, history());
  await generate(controller({ contextLengthOption: { checked: false, value: Infinity } }).ctl, history());
  assert.equal(calls, 2);
});

test("Context Length rejects invalid integers before HTTP and accepts its valid boundaries", async t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Invalid context settings must fail before HTTP."));
  for (const value of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
    await assert.rejects(generate(controller({ contextLengthOption: { checked: true, value } }).ctl, history()),
      /Context Length/);
  }
  for (const value of [1, 2147483647]) {
    t.mock.method(globalThis, "fetch", async (_url, request) => {
      assert.deepEqual(JSON.parse(request.body).options, { num_ctx: value });
      return successStream();
    });
    await generate(controller({ contextLengthOption: { checked: true, value } }).ctl, history());
  }
});


test("The programmatic Generator forwards Stop Strings and Keep Alive together", async t => {
  const state = controller({ stopStrings: '["<END>"]',
    keepAliveOption: { checked: true, value: 0 }, temperatureOption: { checked: true, value: 0 },
  });
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.deepEqual(body.options, { temperature: 0, stop: ["<END>"] });
    assert.equal(body.keep_alive, 0);
    assert.ok(!Object.hasOwn(body, "format"));
    assert.ok(!Object.hasOwn(body.options, "format"));
    assert.ok(!Object.hasOwn(body.options, "keep_alive"));
    return packets([{ done: false, message: { content: '{"ok":true}' } }, { done: true }]);
  });
  await generate(state.ctl, history());
  assert.deepEqual(state.fragments, ['{"ok":true}']);
});

test("Invalid selected generation settings fail before contacting Ollama", async t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP request."));
  for (const [values, message] of [
    [{ stopStrings: [""] }, /Stop Strings/],
    [{ stopStrings: "[" }, /Stop Strings/],
    [{ keepAliveOption: { checked: true, value: 1.5 } }, /Keep Alive/],
  ]) {
    await assert.rejects(generate(controller(values).ctl, history()), message);
  }
});
