const assert = require("node:assert/strict");
const { test } = require("node:test");
const { resolveOllamaSettings } = require("../dist/settings.js");

const defaults = { serverUrl: "http://ollama.lan:11434", apiKey: "", model: "lfm-2.5-1.2b-instruct" };

test("Normalizes API suffixes and preserves proxy paths", () => {
  for (const suffix of ["", "/", "/v1", "/v1/", "/api", "/api/"]) {
    const settings = resolveOllamaSettings({ ...defaults, serverUrl: ` https://ollama.lan/proxy${suffix} ` });
    assert.equal(settings.serverUrl, "https://ollama.lan/proxy");
  }
  assert.equal(resolveOllamaSettings({ ...defaults, serverUrl: "http://[::1]:11434/v1" }).serverUrl, "http://[::1]:11434");
  assert.equal(resolveOllamaSettings({ ...defaults, serverUrl: "https://ollama.lan/api/ollama/v1" }).serverUrl,
    "https://ollama.lan/api/ollama");
});

test("Preserves model tags and case", () => {
  assert.equal(resolveOllamaSettings({ ...defaults, model: " LiquidAI/lfm2.5-1.2b-instruct:Q8_0 " }).model,
    "LiquidAI/lfm2.5-1.2b-instruct:Q8_0");
});

test("Rejects missing or invalid settings", () => {
  for (const serverUrl of ["", "ollama.lan:11434", "http:ollama.lan", "http:/ollama.lan", "file:///tmp/model", "http://ollama.lan/api/chat", "http://ollama.lan/v1/chat/completions"]) {
    assert.throws(() => resolveOllamaSettings({ ...defaults, serverUrl }), /Ollama Server URL/);
  }
  for (const model of ["", " ", "two models", "model\nnext"]) {
    assert.throws(() => resolveOllamaSettings({ ...defaults, model }), /Model/);
  }
});

test("Rejects URL credentials without exposing input", () => {
  for (const serverUrl of ["https://user:do-not-log@ollama.lan", "https://ollama.lan?key=do-not-log", "https://ollama.lan#do-not-log"]) {
    assert.throws(() => resolveOllamaSettings({ ...defaults, serverUrl }), (error) => {
      assert.match(error.message, /Ollama Server URL/);
      assert.doesNotMatch(error.message, /do-not-log/);
      return true;
    });
  }
  assert.equal(resolveOllamaSettings({ ...defaults, apiKey: "  " }).apiKey, undefined);
  assert.throws(() => resolveOllamaSettings({ ...defaults, apiKey: "token\r\nheader" }), /line breaks/);
});

test("Rejects ambiguous authority and backslashes without exposing credentials", () => {
  for (const serverUrl of [
    "https:///proxy/api", "https:////proxy/api", "https://\\proxy/api",
    "https://ollama.lan\\proxy/api", "https://ollama.lan/proxy\\api",
  ]) {
    assert.throws(() => resolveOllamaSettings({ ...defaults, serverUrl, apiKey: "do-not-log" }), error => {
      assert.match(error.message, /Ollama Server URL/);
      assert.doesNotMatch(error.message, /do-not-log/);
      return true;
    });
  }
  assert.equal(resolveOllamaSettings({ ...defaults, serverUrl: "https://[::1]:11434/a%2Fb/api" }).serverUrl,
    "https://[::1]:11434/a%2Fb");
});

test("Rejects empty query and fragment delimiters before they can change the request path", () => {
  for (const suffix of ["?", "#", "?#", "/api?", "/v1#"]) {
    assert.throws(() => resolveOllamaSettings({ ...defaults, serverUrl: defaults.serverUrl + suffix }), /query, or a fragment/);
  }
  assert.equal(resolveOllamaSettings({ ...defaults, serverUrl: defaults.serverUrl + "/proxy%3F%23" }).serverUrl,
    defaults.serverUrl + "/proxy%3F%23");
});
