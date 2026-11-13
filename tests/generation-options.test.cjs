const assert = require("node:assert/strict");
const { test } = require("node:test");
const { globalConfigSchematics } = require("../dist/config.js");
const { resolveGenerationOptions } = require("../dist/settings.js");

function requestOptions(values = {}) {
  const defaults = globalConfigSchematics.parse({ fields: [] });
  const options = resolveGenerationOptions({
    get: key => Object.hasOwn(values, key) ? values[key] : defaults.get(key),
  });
  return JSON.parse(JSON.stringify(options));
}

test("Stop Strings and Keep Alive default to the server, with length settings first", () => {
  const fields = globalConfigSchematics.serialize().fields;
  for (const [key, type] of [["stopStrings", "string"], ["keepAliveOption", "checkboxNumeric"]]) {
    const field = fields.find(field => field.shortKey === key);
    assert.ok(field, key);
    assert.equal(field.typeKey, type);
  }
  assert.ok(fields.find(field => field.shortKey === "stopStrings").typeParams.placeholder.startsWith("["));
  assert.deepEqual(fields.slice(2, 6).map(field => field.shortKey),
    ["thinking", "contextLengthOption", "maxTokensOption", "temperatureOption"]);
  assert.deepEqual(requestOptions(), {});
});

test("Stop Strings preserve exact whitespace, newlines, and multiple markers", () => {
  const stops = ["<END>", "\nUser:", " ", "끝"];
  assert.deepEqual(requestOptions({ stopStrings: stops }), { options: { stop: stops } });
  assert.deepEqual(stops, ["<END>", "\nUser:", " ", "끝"]);
  assert.deepEqual(requestOptions({ stopStrings: [] }), {});
});

test("Invalid Stop Strings fail with a clear setting error", () => {
  for (const stopStrings of ["END", null, [""], ["END", 1]]) {
    assert.throws(() => requestOptions({ stopStrings }), /Stop Strings/);
  }
});

test("Keep Alive sends seconds and preserves zero and the keep-loaded sentinel", () => {
  for (const value of [-1, 0, 1, 300, 2147483647]) {
    assert.deepEqual(requestOptions({ keepAliveOption: { checked: true, value } }), { keep_alive: value });
  }
  assert.deepEqual(requestOptions({ keepAliveOption: { checked: false, value: Infinity } }), {});
});

test("Keep Alive rejects invalid seconds before any request", () => {
  for (const value of [-2, 1.5, Infinity, NaN, 2147483648, "5m"]) {
    assert.throws(() => requestOptions({ keepAliveOption: { checked: true, value } }), /Keep Alive/);
  }
});

test("All options combine without replacing Thinking, context, or sampling settings", () => {
  assert.deepEqual(requestOptions({ thinking: "high", stopStrings: ["<END>"],
    keepAliveOption: { checked: true, value: 0 }, contextLengthOption: { checked: true, value: 8192 },
    temperatureOption: { checked: true, value: 0 }, maxTokensOption: { checked: true, value: 128 },
  }), { think: "high", keep_alive: 0,
    options: { num_ctx: 8192, temperature: 0, num_predict: 128, stop: ["<END>"] } });
});

test("The installed SDK parses selected values and keeps existing configs on server defaults", () => {
  const values = { stopStrings: '["<END>"]',
    keepAliveOption: { checked: true, value: 0 } };
  const parsed = globalConfigSchematics.parse({ fields: Object.entries(values).map(([key, value]) => ({ key, value })) });
  assert.deepEqual(JSON.parse(JSON.stringify(resolveGenerationOptions(parsed))), { keep_alive: 0, options: { stop: ["<END>"] } });
});

test("Stop Strings JSON input preserves escaped sequences and accepts empty server-default values", () => {
  const strings = ["<END>", "\nUser:", " ", "끝"];
  assert.deepEqual(requestOptions({ stopStrings: JSON.stringify(strings) }), { options: { stop: strings } });
  for (const stopStrings of ["", "  ", "[]"]) assert.deepEqual(requestOptions({ stopStrings }), {});
  for (const stopStrings of ["[", '"END"', "null", "{}", '[""]', '["END", 1]']) {
    assert.throws(() => requestOptions({ stopStrings }), /Stop Strings/);
  }
});

test("UI labels omit Optional, preserve API key guidance, and show a valid Stop Strings example", () => {
  const fields = globalConfigSchematics.serialize().fields;
  assert.ok(fields.every(field => !field.typeParams.displayName?.includes("(Optional)")));
  assert.equal(fields.find(field => field.shortKey === "apiKey").typeParams.placeholder, "(Optional) Enter API key");
  assert.equal(fields.find(field => field.shortKey === "maxTokensOption").typeParams.displayName, "Response Length");
  const stops = fields.find(field => field.shortKey === "stopStrings");
  assert.equal(stops.typeKey, "string");
  assert.ok(stops.typeParams.subtitle);
  assert.deepEqual(JSON.parse(stops.typeParams.placeholder), ["<END>", "\nUser:"]);
});
