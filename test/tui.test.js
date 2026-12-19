const test = require("node:test");
const assert = require("node:assert/strict");
const {
  stripAnsi,
  MarkdownStreamRenderer,
  renderStepsChecklist,
  renderVisualDiffBlock,
  createSpinner,
  extractRateLimitInfo,
  formatPromptMetricsLine
} = require("../tui");

test("MarkdownStreamRenderer formats headings, lists, tables, and fenced code blocks", () => {
  let out = "";
  const renderer = new MarkdownStreamRenderer({
    write: (chunk) => { out += chunk; },
    isTTY: false,
    width: 60
  });

  renderer.write("# Overview\n\n- **First** item with `code`\n1. Second item\n\n");
  renderer.write("| Name | Status |\n| --- | --- |\n| api | ready |\n\n");
  renderer.write("```js\nconst x = 1;\n```\n");
  renderer.end();

  const plain = stripAnsi(out);
  assert.match(plain, /Overview/);
  assert.match(plain, /• First item with code/);
  assert.match(plain, /1\. Second item/);
  assert.match(plain, /│ Name │ Status │/);
  assert.match(plain, /│ api\s+│ ready\s+│/);
  assert.match(plain, /┌─ js/);
  assert.match(plain, /│ const x = 1;/);
  assert.match(plain, /└─+/);
});

test("renderStepsChecklist renders progress counts and status icons", () => {
  const rendered = renderStepsChecklist([
    { title: "Inspect repo", status: "done" },
    { title: "Update TUI", status: "in_progress" },
    { title: "Run tests", status: "pending" }
  ], 60);
  const plain = stripAnsi(rendered);
  assert.match(plain, /Progress \(1\/3\)/);
  assert.match(plain, /✔ Inspect repo/);
  assert.match(plain, /● Update TUI/);
  assert.match(plain, /○ Run tests/);
});

test("renderVisualDiffBlock includes file header and added/removed lines", () => {
  const diff = stripAnsi(renderVisualDiffBlock("app.js", "oldLine", "newLine", 60, false));
  assert.match(diff, /Diff: app\.js/);
  assert.match(diff, /- oldLine/);
  assert.match(diff, /\+ newLine/);
});

test("createSpinner skips interval timers in non-TTY mode and tracks active state", () => {
  let written = "";
  const spinner = createSpinner({
    stdout: { write: (s) => { written += s; }, columns: 80 },
    isTTY: false
  });
  spinner.start("Working");
  assert.equal(spinner.isActive(), true);
  spinner.stop("Done line");
  assert.equal(spinner.isActive(), false);
  assert.equal(written, "Done line\n");
});

test("extractRateLimitInfo and formatPromptMetricsLine display duration, tokens, and limits", () => {
  const headers = new Headers({
    "x-ratelimit-remaining-requests": "98",
    "x-ratelimit-limit-requests": "100",
    "x-ratelimit-remaining-tokens": "48500",
    "x-ratelimit-limit-tokens": "50000"
  });
  const rlInfo = extractRateLimitInfo(headers);
  const line = stripAnsi(formatPromptMetricsLine({
    elapsedMs: 1850,
    promptTokens: 120,
    completionTokens: 45,
    totalTokens: 165,
    hasReportedUsage: true,
    turnsUsed: 2,
    maxTurns: 100,
    rateLimit: rlInfo,
    poolSummary: { totalKeys: 5, readyKeys: 4, coolingKeys: 1, soonestCooldownSec: 32, totalRoutes: 30, readyRoutes: 29 }
  }));
  assert.match(line, /1\.9s \(2 turns\)/);
  assert.match(line, /tokens: 165 \(120 in \/ 45 out\)/);
  assert.match(line, /98\/100 req/);
  assert.match(line, /48\.5k\/50\.0k tok/);
  assert.match(line, /4\/5 accounts ready \(1 cooling 32s\)/);
  assert.match(line, /29\/30 routes/);
  assert.match(line, /98\/100 turns left/);
});
