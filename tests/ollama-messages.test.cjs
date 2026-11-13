const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Chat } = require("@lmstudio/sdk");
const { toOllamaMessages, stripStatsFooter } = require("../dist/ollama-messages.js");

const savedFooter = "\n\n---\n**Token Stats:** 60.00 tok/sec | 30 tokens\n**Time:** Processing 0.20s | First 0.36s | Total 1.23s\n**Context:** 1,230 / 128,000 tokens (0.96%)";

test("Strips compact trailing statistics only from assistant history", async () => {
  const userText=`Show me this exact text.${savedFooter}`;
  const plainText="Output: 59.91 tok/s | 30 tokens | First 0.36s | Total 1.23s";
  const chat=Chat.from([
    {role:"user",content:userText},{role:"assistant",content:`Original answer${savedFooter}`},
    {role:"user",content:"Continue"},{role:"assistant",content:plainText},
  ]);
  const originalText=chat.at(1).getText();
  const converted = await toOllamaMessages(chat, { files: {} }, new AbortController().signal);
  assert.deepEqual(converted, [
    {role:"user",content:userText},{role:"assistant",content:"Original answer"},
    {role:"user",content:"Continue"},{role:"assistant",content:plainText},
  ]);
  assert.equal(chat.at(1).getText(),originalText);
  assert.equal(stripStatsFooter(`Before${savedFooter}\nActual answer`),`Before${savedFooter}\nActual answer`);
});

test("Strips every compact legacy footer combination", () => {
  const lines=savedFooter.slice("\n\n---\n".length).split("\n");
  for(let mask=1;mask<8;mask++) {
    const footer="\n\n---\n"+lines.filter((_,index)=>mask&(1<<index)).join("\n");
    assert.equal(stripStatsFooter(`Answer${footer}`),"Answer");
  }
});

test("Preserves statistics examples in fenced code and footer-like prose", () => {
  for(const fence of ["```","````","~~~"]) {
    const open=`Example:\n${fence}markdown${savedFooter}`;
    assert.equal(stripStatsFooter(open),open);
    const closed=`${open}\n${fence}`;
    assert.equal(stripStatsFooter(closed),closed);
    assert.equal(stripStatsFooter(`${closed}${savedFooter}`),closed);
  }
  const prose="Answer\n\n---\n**Token Stats:** These are not generated statistics.";
  assert.equal(stripStatsFooter(prose),prose);
});

test("Still removes earlier marked and hard-break footers from history", () => {
  const oldFooter="\n\n<!-- ollama-generator:stats:v1:start -->\n\n---\n\nInput: 1,200 tokens | Prompt processing: 0.20s  \nOutput: 60.00 tok/s | 30 tokens | First: 0.36s | Total: 1.23s\n\n<!-- ollama-generator:stats:v1:end -->";
  assert.equal(stripStatsFooter(`Answer${oldFooter}`),"Answer");
  const code="Example:\n```markdown"+oldFooter;
  assert.equal(stripStatsFooter(code),code);
  const hardBreakFooter="\n\n---\n**Token Stats:** 60.00 tok/sec | 30 tokens  \n**Time:** Processing: 0.20s | First: 0.36s | Total: 1.23s";
  assert.equal(stripStatsFooter(`Answer${hardBreakFooter}`),"Answer");
});
