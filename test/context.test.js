const test = require("node:test");
const assert = require("node:assert/strict");
const {
  LIGHT_SYSTEM_PROMPT,
  shouldEnableAgentContext,
  prepareOutgoingMessages,
  shouldAutoCompact
} = require("../context");

test("shouldEnableAgentContext uses lightweight mode for greetings and full mode for coding prompts", () => {
  assert.equal(shouldEnableAgentContext("Hi", [{ role: "system", content: "full" }]), false);
  assert.equal(shouldEnableAgentContext("What is HTTP 429?", [{ role: "system", content: "full" }]), false);
  assert.equal(shouldEnableAgentContext("Read package.json and fix the bug", [{ role: "system", content: "full" }]), true);
  assert.equal(shouldEnableAgentContext("Hi", [
    { role: "system", content: "full" },
    { role: "user", content: "inspect cli.js" },
    { role: "assistant", content: null, tool_calls: [{ id: "1" }] }
  ]), true);
});

test("prepareOutgoingMessages swaps light system prompt and compacts stale tool outputs", () => {
  const history = [
    { role: "system", content: "FULL_SYSTEM_PROMPT_WITH_PROJECT_GUIDE" },
    { role: "user", content: "inspect file" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ success: true, path: "a.js", content: "x".repeat(500) }) },
    { role: "assistant", content: "Done inspecting a.js" },
    { role: "user", content: "check b.js" },
    { role: "tool", tool_call_id: "c2", content: JSON.stringify({ success: true, path: "b.js", content: "y".repeat(500) }) }
  ];

  const light = prepareOutgoingMessages(history, { agentMode: false });
  assert.equal(light[0].content, LIGHT_SYSTEM_PROMPT);

  const agent = prepareOutgoingMessages(history, { agentMode: true, staleToolKeepLast: 2, maxToolChars: 200 });
  assert.equal(agent[0].content, "FULL_SYSTEM_PROMPT_WITH_PROJECT_GUIDE");
  assert.match(agent[3].content, /"compacted":true/);
  assert.equal(agent[6].content.length > 400, true);
  // Original history remains untouched
  assert.equal(history[3].content.length > 400, true);
});

test("shouldAutoCompact triggers only above threshold with enough messages", () => {
  const shortHistory = [{ role: "system", content: "s" }, { role: "user", content: "x".repeat(20000) }];
  assert.equal(shouldAutoCompact(shortHistory, 1000), false);

  const longHistory = [
    { role: "system", content: "s" },
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
    { role: "assistant", content: "d" },
    { role: "user", content: "e" },
    { role: "assistant", content: "x".repeat(6000) }
  ];
  assert.equal(shouldAutoCompact(longHistory, 1000), true);
});
