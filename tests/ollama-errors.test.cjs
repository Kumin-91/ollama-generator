const assert = require("node:assert/strict");
const { test } = require("node:test");
const { generateOllama } = require("../dist/ollama-client.js");
const { loopHarness } = require("./helpers/loop-harness.cjs");

const apiKey = 'synthetic$key\\with"marks';
function request(overrides = {}) {
  return {
    settings: { serverUrl: "https://ollama.test", model: "test", apiKey },
    messages: [], tools: [], options: {}, signal: new AbortController().signal,
    onThinking() {}, onContent() {}, ...overrides,
  };
}

for (const mode of ["http", "stream"]) {
  test(`Remote ${mode} errors redact credentials before limiting their length`, async t => {
    const detail = `Authorization: Bearer another-secret\nKey ${apiKey}\u0000 ${"x".repeat(1000)}`;
    t.mock.method(globalThis, "fetch", async () => mode === "http"
      ? Response.json({ error: detail }, { status: 401 })
      : new Response(JSON.stringify({ error: detail }) + "\n"));
    await assert.rejects(generateOllama(request()), error => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.length <= 500);
      assert.match(error.message, /REDACTED/);
      assert.ok(!error.message.includes(apiKey));
      assert.ok(!error.message.includes("another-secret"));
      assert.doesNotMatch(error.message, /[\x00-\x1f\x7f]/);
      return true;
    });
  });
}

test("HTTP failures explain authentication, models, rate limits, and server errors", async t => {
  for (const [status, advice] of [
    [401, /API key/i], [403, /permission/i], [404, /URL.*model/i],
    [429, /rate limit/i], [503, /server/i],
  ]) {
    t.mock.method(globalThis, "fetch", async () => new Response("Unavailable", { status }));
    await assert.rejects(generateOllama(request()), error => {
      assert.match(error.message, new RegExp(String(status)));
      assert.match(error.message, advice);
      return true;
    });
  }
});

test("Image capability lookup errors use the same credential protection", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async url => {
    requests++;
    assert.ok(String(url).endsWith("/show"));
    return Response.json({ error: apiKey }, { status: 403 });
  });
  await assert.rejects(generateOllama(request({
    messages: [{ role: "user", content: "Describe", images: ["AA=="] }],
  })), error => {
    assert.ok(!error.message.includes(apiKey));
    assert.match(error.message, /REDACTED/);
    return true;
  });
  assert.equal(requests, 1);
});

test("Connection errors provide safe troubleshooting guidance", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError(`Connection failed: ${apiKey}`); });
  await assert.rejects(generateOllama(request()), error => {
    assert.match(error.message, /connect.*Ollama/i);
    assert.match(error.message, /URL|network|TLS/i);
    assert.ok(!error.message.includes(apiKey));
    assert.ok(!error.stack.includes(apiKey));
    return true;
  });
});

test("Malformed streaming JSON never exposes the rejected payload", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"content":"private fragment'));
  await assert.rejects(generateOllama(request()), error => {
    assert.match(error.message, /invalid streaming JSON/i);
    assert.doesNotMatch(error.stack, /private fragment/);
    return true;
  });
});

test("The SDK receives sanitized remote errors", async t => {
  const h = loopHarness({ config: { apiKey } });
  t.after(h.close);
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: apiKey }, { status: 401 }));
  const result = await h.run();
  assert.equal(result.type, "error");
  for (const value of Object.values(result.error)) {
    if (typeof value === "string") assert.ok(!value.includes(apiKey));
  }
  assert.match(JSON.stringify(result), /REDACTED/);
});
