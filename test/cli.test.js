const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const cliPath = path.join(__dirname, "..", "cli.js");

async function runWithServer(t, responses, extraArgs = [], setup = () => {}, options = {}) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-test-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  setup(projectDir);
  let requestCount = 0;
  const server = http.createServer((_req, res) => {
    const response = responses[Math.min(requestCount++, responses.length - 1)];
    if (typeof response === "function") return response(res, _req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of response) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const promptArgs = options.input === undefined ? ["test prompt"] : [];
  const child = spawn(process.execPath, [cliPath, "--dir", projectDir, ...extraArgs, ...promptArgs], {
    env: { ...process.env, OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: "test-key", OPENAI_MODEL: "test-model", ...options.env },
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
  });
  if (options.input !== undefined) child.stdin.end(options.input);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const timeout = setTimeout(() => child.kill(), 10000);
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timeout);
  return { projectDir, output, exitCode, requestCount };
}

function textResponse(content) {
  return [{ choices: [{ delta: { content } }] }];
}

function toolResponse(name, args) {
  return [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] }];
}

test("JSON shown in a chat reply is never executed", async (t) => {
  const message = 'Example: ```json\n{"tool":"write_file","args":{"path":"unsafe.txt","content":"bad"}}\n```';
  const run = await runWithServer(t, [textResponse(message)], ["--auto-approve"]);
  assert.equal(run.exitCode, 0, run.output);
  assert.equal(run.requestCount, 1);
  assert.equal(fs.existsSync(path.join(run.projectDir, "unsafe.txt")), false);
  assert.match(run.output, /Example:/);
});

test("noninteractive file changes require explicit auto approval", async (t) => {
  const responses = [toolResponse("write_file", { path: "result.txt", content: "ok" }), textResponse("Done")];
  const denied = await runWithServer(t, responses);
  assert.equal(denied.exitCode, 0, denied.output);
  assert.equal(fs.existsSync(path.join(denied.projectDir, "result.txt")), false);
  assert.match(denied.output, /requires confirmation/);

  const allowed = await runWithServer(t, responses, ["--auto-approve"]);
  assert.equal(allowed.exitCode, 0, allowed.output);
  assert.equal(fs.readFileSync(path.join(allowed.projectDir, "result.txt"), "utf8"), "ok");
});

test("a dropped stream does not execute a partial tool call", async (t) => {
  const droppedStream = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"partial.txt","content":"bad"}' } }] } }] })}\n\n`);
    setTimeout(() => res.destroy(), 10);
  };
  const run = await runWithServer(t, [droppedStream], ["--auto-approve"]);
  assert.equal(run.exitCode, 1, run.output);
  assert.equal(fs.existsSync(path.join(run.projectDir, "partial.txt")), false);
  assert.match(run.output, /Stream Error/);
});

test("a clean close without a completion marker still leaves tool calls unexecuted", async (t) => {
  const incomplete = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = toolResponse("write_file", { path: "unfinished.txt", content: "example" })[0];
    res.end(`data:${JSON.stringify(chunk)}\r\n\r\n`);
  };
  const run = await runWithServer(t, [incomplete], ["--auto-approve"]);
  assert.equal(run.exitCode, 1, run.output);
  assert.match(run.output, /closed the stream before finishing/);
  assert.equal(fs.existsSync(path.join(run.projectDir, "unfinished.txt")), false);
});

test("a JSON chat reply is displayed and its reported usage is saved", async (t) => {
  const reply = (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "Reply from JSON" } }],
      usage: { total_tokens: 12 }
    }));
  };
  const run = await runWithServer(t, [reply]);
  assert.equal(run.exitCode, 0, run.output);
  assert.match(run.output, /Reply from JSON/);
  const sessions = path.join(run.projectDir, ".session");
  const latest = JSON.parse(fs.readFileSync(path.join(sessions, "latest.json"), "utf8"));
  const saved = JSON.parse(fs.readFileSync(path.join(sessions, `${latest.id}.json`), "utf8"));
  assert.equal(saved.usage.reportedTokens, 12);
  assert.equal(saved.history.at(-1).content, "Reply from JSON");
});

test("doctor distinguishes an invalid response from a model missing in a valid list", async (t) => {
  const invalid = await runWithServer(t, [(res) => res.end("<html>Welcome</html>")], ["--doctor"]);
  assert.equal(invalid.exitCode, 1, invalid.output);
  assert.match(invalid.output, /Could not read the model list/);

  const valid = await runWithServer(t, [(res) => res.end(JSON.stringify({ data: [{ id: "available-model" }] }))], ["--doctor"]);
  assert.equal(valid.exitCode, 0, valid.output);
  assert.match(valid.output, /did not list "test-model"/);
  assert.match(valid.output, /Listed models include available-model/);
});

test("an ambiguous edit leaves the file unchanged", async (t) => {
  const responses = [
    toolResponse("write_file", { path: "same.txt", content: "repeat\nrepeat\n" }),
    toolResponse("edit_file", { path: "same.txt", target: "repeat", replacement: "changed" }),
    textResponse("Done")
  ];
  const run = await runWithServer(t, responses, ["--auto-approve"]);
  assert.equal(run.exitCode, 0, run.output);
  assert.equal(fs.readFileSync(path.join(run.projectDir, "same.txt"), "utf8"), "repeat\nrepeat\n");
  assert.match(run.output, /occurs more than once/);
});

test("sensitive reads require confirmation and project root cannot be deleted", async (t) => {
  const secret = "SENTINEL_SECRET=hidden-value\n";
  const read = await runWithServer(t, [
    toolResponse("read_file", { path: ".env" }), textResponse("Done")
  ], [], (dir) => fs.writeFileSync(path.join(dir, ".env"), secret));
  assert.equal(read.exitCode, 0, read.output);
  assert.match(read.output, /requires confirmation/);
  assert.doesNotMatch(read.output, /hidden-value/);

  const deletion = await runWithServer(t, [
    toolResponse("delete_file", { path: "." }), textResponse("Done")
  ], ["--auto-approve"]);
  assert.equal(deletion.exitCode, 0, deletion.output);
  assert.equal(fs.existsSync(deletion.projectDir), true);
  assert.match(deletion.output, /Refusing to delete the active project/);
});

test("project scan omits environment secrets", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-scan-test-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(projectDir, ".env"), "SENTINEL_SECRET=hidden-value\n");
  fs.writeFileSync(path.join(projectDir, "app.js"), "console.log('hello');\n");
  const child = spawn(process.execPath, [cliPath, "--dir", projectDir, "--scan"], {
    env: { ...process.env, OPENAI_API_KEY: "test-key" }, stdio: "ignore"
  });
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0);
  const report = fs.readFileSync(path.join(projectDir, "information.md"), "utf8");
  assert.doesNotMatch(report, /SENTINEL_SECRET|hidden-value|\.env/);
});

test("read-only info command does not create session files", async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-info-test-"));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [cliPath, "--dir", projectDir, "--info"], {
    env: { ...process.env, OPENAI_API_KEY: "test-key" }, stdio: "ignore"
  });
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0);
  assert.equal(fs.existsSync(path.join(projectDir, ".session")), false);
});

function getSavedHistory(projectDir) {
  const sessionDir = path.join(projectDir, ".session");
  const latest = JSON.parse(fs.readFileSync(path.join(sessionDir, "latest.json"), "utf8"));
  return JSON.parse(fs.readFileSync(path.join(sessionDir, `${latest.id}.json`), "utf8")).history;
}

test("structured tool calls cover file operations, search and shell output", async (t) => {
  const run = await runWithServer(t, [
    toolResponse("write_file", { path: "work/notes.txt", content: "first\n" }),
    toolResponse("append_file", { path: "work/notes.txt", content: "second\n" }),
    toolResponse("edit_file", { path: "work/notes.txt", target: "second", replacement: "updated" }),
    toolResponse("read_file", { path: "work/notes.txt", start_line: 2, end_line: 2 }),
    toolResponse("list_directory", { path: "work" }),
    toolResponse("search_files", { path: "work", file_pattern: "*.txt", pattern: "updated" }),
    toolResponse("run_command", { command: 'node -p "1+2"', cwd: "work" }),
    toolResponse("run_command", { command: 'node -e "process.exit(7)"', cwd: "work" }),
    toolResponse("delete_file", { path: "work/notes.txt" }),
    textResponse("Tools complete")
  ], ["--auto-approve"], (dir) => {
    fs.mkdirSync(path.join(dir, "work"));
    fs.writeFileSync(path.join(dir, "work", "other.txt.js"), "updated");
  });
  assert.equal(run.exitCode, 0, run.output);
  const results = getSavedHistory(run.projectDir).filter((entry) => entry.role === "tool").map((entry) => JSON.parse(entry.content));
  assert.equal(results.length, 9);
  assert.ok(results.filter((_, index) => index !== 7).every((result) => result.success), JSON.stringify(results));
  assert.match(results[3].content, /2 \| updated/);
  assert.match(results[4].items, /notes\.txt/);
  assert.equal(results[5].total_matches, 1);
  assert.equal(results[6].stdout.trim(), "3");
  assert.equal(results[7].success, false);
  assert.equal(results[7].exit_code, 7);
  assert.equal(fs.existsSync(path.join(run.projectDir, "work", "notes.txt")), false);
});

test("piped slash commands wait for the reply at EOF and keep the transcript", async (t) => {
  const run = await runWithServer(t, [textResponse("Queued reply")], [], () => {}, {
    input: "/help\n/rename release smoke\n/permissions invalid\n/multiline\nLine one\nLine two\n/submit\n/tokens\n/sessions\n"
  });
  assert.equal(run.exitCode, 0, run.output);
  assert.match(run.output, /Usage: \/permissions auto \| confirm/);
  assert.match(run.output, /Queued reply/);
  assert.match(run.output, /Messages in Context:\s+2/);
  assert.match(run.output, /release-smoke/);
  assert.deepEqual(getSavedHistory(run.projectDir).slice(1).map((message) => message.content), ["Line one\nLine two", "Queued reply"]);
});

test("a stalled model request exits at the configured timeout", async (t) => {
  const run = await runWithServer(t, [() => {}], [], () => {}, { env: { OPENAI_TIMEOUT_MS: "125", MAX_RETRIES: "0" } });
  assert.equal(run.exitCode, 1, run.output);
  assert.match(run.output, /Chat request timed out/);
});

test("a long Retry-After returns the API error without replaying the prompt", async (t) => {
  const run = await runWithServer(t, [(res) => {
    res.writeHead(429, { "Retry-After": "3600" });
    res.end("Model capacity exhausted");
  }], [], undefined, { env: { MAX_RETRIES: "2", OPENAI_TIMEOUT_MS: "5000" } });
  assert.equal(run.exitCode, 1);
  assert.equal(run.requestCount, 1);
  assert.match(run.output, /Retry delay exceeds/);
  assert.match(run.output, /Model capacity exhausted/);
});

test("compaction waits for the provider and saves the summary before the next prompt", async (t) => {
  const summary = (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "Retain the decision" } }] }));
  };
  const run = await runWithServer(t, [
    textResponse("First reply"), textResponse("Second reply"), summary, textResponse("After compact")
  ], [], () => {}, { input: "One\nTwo\n/compact\nThree\n" });
  assert.equal(run.exitCode, 0, run.output);
  assert.match(run.output, /Context compacted successfully/);
  const history = getSavedHistory(run.projectDir);
  assert.match(history[1].content, /Retain the decision/);
  assert.equal(history.at(-1).content, "After compact");
});

test("interactive init generates memory with one isolated request and refreshes the active project", async (t) => {
  let payload;
  const guide = "# Nested project\n\nStart in `notes.md`.";
  const run = await runWithServer(t, [async (res, req) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    payload = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: guide } }] }));
  }], [], (dir) => {
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "nested", "notes.md"), "Local navigation fixture\n");
    fs.writeFileSync(path.join(dir, "nested", "package.json"), JSON.stringify({ name: "nested", scripts: { test: "echo PRIVATE_SCRIPT_BODY" } }));
    fs.writeFileSync(path.join(dir, "nested", ".env"), "SECRET=PRIVATE_ENV_VALUE");
  }, {
    input: '/cd "nested"\n/pwd\n/ls\n/read "notes.md"\n/init\n/memory\n/model fixture-model\n/effort low\n/turns 4\n/diff off\n/save\n/session-id\n'
  });
  assert.equal(run.exitCode, 0, run.output);
  assert.equal(run.requestCount, 1);
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.tools, undefined);
  assert.match(payload.messages[0].content, /cortex\.md/);
  assert.match(payload.messages[1].content, /npm run test/);
  assert.doesNotMatch(payload.messages[1].content, /PRIVATE_SCRIPT_BODY|PRIVATE_ENV_VALUE/);
  assert.match(run.output, /Local navigation fixture/);
  assert.match(run.output, /# Nested project/);
  assert.equal(fs.readFileSync(path.join(run.projectDir, "nested", "cortex.md"), "utf8"), guide + "\n");
  assert.match(run.output, /fixture-model/);
  assert.match(run.output, /Visual diffs disabled/);
  assert.deepEqual(getSavedHistory(path.join(run.projectDir, "nested")).map((message) => message.role), ["system"]);
});

test("a truncated model reply during forced shell init preserves existing memory", async (t) => {
  const run = await runWithServer(t, [[{ choices: [{ delta: { content: "# Partial\n\nDraft" }, finish_reason: "length" }] }]],
    ["--init", "--force"], (dir) => {
      fs.writeFileSync(path.join(dir, "cortex.md"), "Existing instructions");
      fs.writeFileSync(path.join(dir, "README.md"), "# Fixture\n\nA test project.");
    });
  assert.equal(run.exitCode, 1);
  assert.equal(run.requestCount, 1);
  assert.equal(fs.readFileSync(path.join(run.projectDir, "cortex.md"), "utf8"), "Existing instructions");
});

test("streamed tool calls preserve extra_content thought signatures across turns", async (t) => {
  let secondPayload = null;
  const run = await runWithServer(t, [
    [{
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: "call_sig",
            type: "function",
            function: { name: "list_directory", arguments: "{}" },
            extra_content: { google: { thought_signature: "sig_abc123" } }
          }]
        }
      }]
    }],
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      secondPayload = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Done with signature" } }] }));
    }
  ], ["--auto-approve"]);
  assert.equal(run.exitCode, 0, run.output);
  assert.equal(run.requestCount, 2);
  const assistantTurn = secondPayload.messages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
  assert.deepEqual(assistantTurn.tool_calls[0].extra_content, { google: { thought_signature: "sig_abc123" } });
});

test("doctor recognizes models prefixed with models/ and retries keep model on non-FreeLLMAPI endpoints", async (t) => {
  const doctor = await runWithServer(t, [(res) => res.end(JSON.stringify({ data: [{ id: "models/test-model" }] }))], ["--doctor"]);
  assert.equal(doctor.exitCode, 0, doctor.output);
  assert.match(doctor.output, /The model list includes "test-model"/);

  const seenModels = [];
  const retryRun = await runWithServer(t, [
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      seenModels.push(JSON.parse(body).model);
      res.writeHead(502);
      res.end("Upstream error");
    }
  ], [], undefined, { env: { MAX_RETRIES: "3", OPENAI_TIMEOUT_MS: "30000" } });
  assert.equal(retryRun.exitCode, 1);
  assert.equal(seenModels.length, 4);
  assert.ok(seenModels.every((m) => m === "test-model"), JSON.stringify(seenModels));
});

test("update_steps renders checklist card and reasoning defaults to collapsed summary", async (t) => {
  const run = await runWithServer(t, [
    [{ choices: [{ delta: { reasoning_content: "internal step one" } }] },
     { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_steps", type: "function", function: { name: "update_steps", arguments: JSON.stringify({ steps: [{ title: "Check files", status: "done" }, { title: "Reply", status: "in_progress" }] }) } }] } }] }],
    textResponse("All finished")
  ], [], () => {}, { input: "Do task\n/steps\n/thinking on\n" });
  assert.equal(run.exitCode, 0, run.output);
  assert.match(run.output, /Progress \(1\/2\)/);
  assert.match(run.output, /Check files/);
  assert.match(run.output, /Thought for/);
  assert.doesNotMatch(run.output, /internal step one/);
  assert.match(run.output, /Thinking display:.*expanded/);
});

test("multi-key rotation shifts across 4 accounts on 429 and falls back to next model when all accounts limit", async (t) => {
  const attempts = [];
  const run = await runWithServer(t, [
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const auth = req.headers.authorization;
      const model = JSON.parse(body).model;
      attempts.push({ auth, model });
      if (model === "model-a") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Quota exceeded for model-a" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Recovered on model-b" } }] }));
    }
  ], [], () => {}, {
    env: {
      OPENAI_API_KEY: "",
      GEMINI_API_KEY_1: "AIzaKeyOne1111",
      GEMINI_API_KEY_2: "AIzaKeyTwo2222",
      GEMINI_API_KEY_3: "AIzaKeyThree33",
      GEMINI_API_KEY_4: "AIzaKeyFour444",
      OPENAI_MODEL: "model-a",
      GEMINI_MODELS: "model-a,model-b",
      MAX_RETRIES: "1"
    }
  });

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(attempts.length, 5);
  assert.deepEqual(
    attempts.slice(0, 4).map((a) => [a.auth, a.model]),
    [
      ["Bearer AIzaKeyOne1111", "model-a"],
      ["Bearer AIzaKeyTwo2222", "model-a"],
      ["Bearer AIzaKeyThree33", "model-a"],
      ["Bearer AIzaKeyFour444", "model-a"]
    ]
  );
  assert.equal(attempts[4].model, "model-b");
  assert.match(run.output, /Recovered on model-b/);
});

test("/keys displays pool status and allows manual account switching", async (t) => {
  const seenKeys = [];
  const run = await runWithServer(t, [
    async (res, req) => {
      seenKeys.push(req.headers.authorization);
      if (seenKeys.length === 1) {
        res.writeHead(429);
        res.end("Rate limit reached");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Reply from rotated key" } }] }));
    }
  ], [], () => {}, {
    input: "First message\n/keys\n/keys 1\n",
    env: {
      OPENAI_API_KEY: "",
      GEMINI_API_KEYS: "AIzaAccount1111,AIzaAccount2222",
      OPENAI_MODEL: "gemini-2.5-flash"
    }
  });

  assert.equal(run.exitCode, 0, run.output);
  assert.deepEqual(seenKeys, ["Bearer AIzaAccount1111", "Bearer AIzaAccount2222"]);
  assert.match(run.output, /Reply from rotated key/);
  assert.match(run.output, /API Key Pool \(2 configured\)/);
  assert.match(run.output, /Switched to Account #1/);
});

test("OPENAI_MODEL=auto routes per prompt and 404 skips retired model across accounts", async (t) => {
  const requests = [];
  const run = await runWithServer(t, [
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const model = JSON.parse(body).model;
      requests.push({ auth: req.headers.authorization, model });
      if (model === "gemini-3.5-flash-lite" && requests.length === 1) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "This model is no longer available" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: `Answered with ${model}` } }] }));
    }
  ], [], () => {}, {
    input: "hi\nRefactor the auth architecture and debug root cause\n",
    env: {
      OPENAI_API_KEY: "",
      GEMINI_API_KEYS: "AQ.Key1111,AQ.Key2222",
      OPENAI_MODEL: "auto",
      GEMINI_MODELS: "gemini-3.5-flash-lite,gemini-3-flash-preview,gemini-4-helium"
    }
  });

  assert.equal(run.exitCode, 0, run.output);
  assert.deepEqual(requests, [
    { auth: "Bearer AQ.Key1111", model: "gemini-3.5-flash-lite" },
    { auth: "Bearer AQ.Key1111", model: "gemini-3-flash-preview" },
    { auth: "Bearer AQ.Key1111", model: "gemini-4-helium" }
  ]);
  assert.match(run.output, /Answered with gemini-3-flash-preview/);
  assert.match(run.output, /Answered with gemini-4-helium/);
});

test("each completed prompt prints execution time, token usage, and remaining limits", async (t) => {
  const run = await runWithServer(t, [
    (res) => {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "x-ratelimit-remaining-requests": "49",
        "x-ratelimit-limit-requests": "50"
      });
      res.end(JSON.stringify({
        choices: [{ message: { content: "Metrics check reply" } }],
        usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 }
      }));
    }
  ]);
  assert.equal(run.exitCode, 0, run.output);
  const plain = run.output.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(plain, /Metrics check reply/);
  assert.match(plain, /tokens: 25 \(18 in \/ 7 out\)/);
  assert.match(plain, /limits: 49\/50 req · 1\/1 account ready · 99\/100 turns left/);
});

test("casual prompts omit tools and heavy context while research_files inspects multiple files in parallel", async (t) => {
  const payloads = [];
  const run = await runWithServer(t, [
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      payloads.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Hello!" } }] }));
    },
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      payloads.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_research",
              type: "function",
              function: { name: "research_files", arguments: JSON.stringify({ paths: ["a.js", "b.js"] }) }
            }]
          }
        }]
      }));
    },
    async (res, req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      payloads.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Inspected both files." } }] }));
    }
  ], ["--auto-approve"], (dir) => {
    fs.writeFileSync(path.join(dir, "a.js"), "const alpha = 1;\n");
    fs.writeFileSync(path.join(dir, "b.js"), "const beta = 2;\n");
  }, { input: "Hi\nInspect a.js and b.js\n" });

  assert.equal(run.exitCode, 0, run.output);
  assert.equal(payloads.length, 3);
  assert.equal(payloads[0].tools, undefined);
  assert.equal(payloads[0].messages[0].content, "You are Cortex CLI, a concise terminal AI engineering assistant.");
  assert.ok(Array.isArray(payloads[1].tools) && payloads[1].tools.length > 0);
  const toolResultMsg = payloads[2].messages.find((m) => m.role === "tool");
  assert.match(toolResultMsg.content, /const alpha = 1/);
  assert.match(toolResultMsg.content, /const beta = 2/);
  assert.match(run.output, /Inspected both files/);
});
