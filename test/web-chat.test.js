const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { handleChatRequest, handleHealthRequest, isPrivateOrLocalHost, loadWebConfig } = require("../web-chat");
const { RotationPool } = require("../rotation");

test("isPrivateOrLocalHost blocks loopback and private network targets", () => {
  assert.equal(isPrivateOrLocalHost("localhost"), true);
  assert.equal(isPrivateOrLocalHost("127.0.0.1"), true);
  assert.equal(isPrivateOrLocalHost("169.254.169.254"), true);
  assert.equal(isPrivateOrLocalHost("10.0.0.5"), true);
  assert.equal(isPrivateOrLocalHost("192.168.1.10"), true);
  assert.equal(isPrivateOrLocalHost("example.com"), false);
});

test("Gemini web configuration uses Google keys when CLI credentials are also present", () => {
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    OPENAI_API_KEY: "freellmapi-local-secret",
    GEMINI_API_KEY: "AQ.GeminiWebKey",
    OPENAI_MODEL: "gemini-3.1-pro-preview",
    GEMINI_MODELS: "gemini-2.5-flash-lite,gemini-3-flash-preview,gemini-3.1-flash-lite,gemini-3.5-flash-lite,gemini-3.1-pro-preview-customtools,gemini-4-helium"
  });
  assert.deepEqual(config.keys, ["AQ.GeminiWebKey"]);
  assert.equal(config.defaultModel, "auto");
  assert.deepEqual(config.models, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]);
  assert.ok(config.autoModels.every((model) => config.models.includes(model)));
  assert.equal(config.autoModels[0], "gemini-3.5-flash-lite");
  assert.equal(config.autoModels.includes("gemini-4-carbon"), false);
  assert.equal(config.timeoutMs, 240000);
});

test("Gemini reasoning levels use native model settings and keep explicit selections through key rotation", async (t) => {
  const requests = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEYS: "AQ.MockKey1,AQ.MockKey2",
    OPENAI_MODEL: "auto",
    GEMINI_MODELS: "gemini-4-helium"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    async fetch(_url, options) {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      if (requests.length === 1) return new Response('{"error":{"message":"Rate limit"}}', { status: 429 });
      if (payload.model === "gemini-4-neon") return new Response('{"error":{"message":"Paid billing is required for this model"}}', { status: 403 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Answer" } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 55 }
      }), { headers: { "Content-Type": "application/json" } });
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (model, effort) => fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, effort, messages: [{ role: "user", content: "Explain this equation." }] })
  });
  const high = await (await request("gemini-4-helium", "high")).text();
  assert.match(high, /"effort":"high"/);
  assert.match(high, /"reasoningTokens":30/);
  assert.match(high, /"reasoningTokensEstimated":true/);
  assert.match(high, /event: rotation/);
  assert.deepEqual(requests.slice(0, 2).map((payload) => payload.model), ["gemini-helium", "gemini-helium"]);
  assert.deepEqual(requests[1].extra_body.google.thinking_config, { thinking_level: "high" });
  assert.equal(requests[1].reasoning_effort, undefined);

  await (await request("gemini-3.5-flash-lite", "low")).text();
  assert.deepEqual(requests.at(-1).extra_body.google.thinking_config, { thinking_level: "low" });
  await (await request("gemini-3.6-flash", "medium")).text();
  assert.deepEqual(requests.at(-1).extra_body.google.thinking_config, { thinking_level: "medium" });
  const legacy = await request("gemini-2.5-flash-lite", "medium");
  assert.equal(legacy.status, 400);
  assert.match(await legacy.text(), /model is not configured/);
  await (await request("gemini-4-carbon", "none")).text();
  assert.equal(requests.at(-1).extra_body, undefined);
  const invalid = await request("gemini-4-carbon", "xhigh");
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /reasoning level is unavailable/);
  const beforePaid = requests.length;
  assert.match(await (await request("gemini-4-neon", "high")).text(), /event: error/);
  assert.deepEqual(requests.slice(beforePaid).map((payload) => payload.model), ["gemini-4-neon", "gemini-4-neon"]);
  await (await request("auto", "xhigh")).text();
  assert.equal(requests.at(-1).model, "gemini-helium");
  assert.deepEqual(requests.at(-1).extra_body.google.thinking_config, { thinking_level: "xhigh" });
});

test("a stalled stream ends with a saved timeout error before the deployment deadline", async (t) => {
  const config = loadWebConfig({
    OPENAI_BASE_URL: "http://127.0.0.1:3001/v1",
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "mock-model",
    WEB_CHAT_TIMEOUT_MS: "80"
  });
  const finished = [];
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    fetch: async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      }
    }), { headers: { "Content-Type": "text/event-stream" } }),
    onFinish(event, data) { finished.push({ event, status: data.status }); return { revision: 2 }; }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] })
  });
  const body = await response.text();
  assert.match(body, /Partial/);
  assert.match(body, /event: error/);
  assert.match(body, /"status":504/);
  assert.match(body, /"revision":2/);
  assert.doesNotMatch(body, /event: done/);
  assert.deepEqual(finished, [{ event: "error", status: 504 }]);
});

test("web API reports health without leaking secrets and streams multi-turn replies with key rotation", async (t) => {
  const seenRequests = [];
  const mockProvider = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    seenRequests.push({ auth: req.headers.authorization, model: parsed.model, messages: parsed.messages });

    if (seenRequests.length === 1) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Rate limit" } }));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: { content: "Hi from web!" } }],
      usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 }
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => mockProvider.listen(0, "127.0.0.1", resolve));
  t.after(() => mockProvider.close());

  const config = loadWebConfig({
    OPENAI_BASE_URL: `http://127.0.0.1:${mockProvider.address().port}/v1`,
    GEMINI_API_KEYS: "AQ.WebSecretKey1111,AQ.WebSecretKey2222",
    OPENAI_MODEL: "auto",
    GEMINI_MODELS: "gemini-3.5-flash-lite,gemini-3-flash-preview"
  });
  const pool = new RotationPool({ keys: config.keys, models: config.models });
  const webServer = http.createServer((req, res) => {
    if (req.url === "/api/health") return handleHealthRequest(req, res, { config, pool });
    return handleChatRequest(req, res, { config, pool });
  });
  await new Promise((resolve) => webServer.listen(0, "127.0.0.1", resolve));
  t.after(() => webServer.close());

  const webUrl = `http://127.0.0.1:${webServer.address().port}`;

  const healthRes = await fetch(`${webUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthText = await healthRes.text();
  assert.doesNotMatch(healthText, /WebSecretKey/);
  const health = JSON.parse(healthText);
  assert.equal(health.keyCount, 2);

  const chatRes = await fetch(`${webUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "auto",
      messages: [
        { role: "system", content: "INJECTED_SYSTEM_SHOULD_BE_IGNORED" },
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Hi" }
      ]
    })
  });
  assert.equal(chatRes.status, 200);
  const sseText = await chatRes.text();
  assert.match(sseText, /event: rotation/);
  assert.match(sseText, /Hi from web!/);
  assert.match(sseText, /"totalTokens":19/);
  assert.doesNotMatch(sseText, /WebSecretKey|fromMasked|toMasked/);

  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0].auth, "Bearer AQ.WebSecretKey1111");
  assert.equal(seenRequests[1].auth, "Bearer AQ.WebSecretKey2222");
  assert.equal(seenRequests[1].messages.some((m) => m.content.includes("INJECTED_SYSTEM")), false);
  assert.equal(seenRequests[1].messages.some((m) => m.content === "Earlier question"), true);
});

test("closing the chat response stops the upstream streaming request", async (t) => {
  let upstreamClosed;
  const closed = new Promise((resolve) => { upstreamClosed = resolve; });
  const mockProvider = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"Partial reply"}}]}\n\n');
    res.on("close", upstreamClosed);
  });
  await new Promise((resolve) => mockProvider.listen(0, "127.0.0.1", resolve));
  t.after(() => { mockProvider.closeAllConnections(); mockProvider.close(); });
  const config = loadWebConfig({
    OPENAI_BASE_URL: `http://127.0.0.1:${mockProvider.address().port}/v1`,
    GEMINI_API_KEY: "AQ.MockKey",
    OPENAI_MODEL: "gemini-test"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, { config }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
    signal: controller.signal
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let partial = "";
  while (!partial.includes("Partial reply")) {
    const { value, done } = await reader.read();
    if (done) break;
    partial += decoder.decode(value, { stream: true });
  }
  assert.match(partial, /Partial reply/);
  controller.abort();
  let timeout;
  try {
    await Promise.race([
      closed,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Upstream stream did not close")), 3000); })
    ]);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
});
