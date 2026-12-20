const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const {
  handleChatRequest,
  handleHealthRequest,
  isPrivateOrLocalHost,
  loadWebConfig,
  normalizeProviderError,
  parseRetryAfterMs,
  publicErrorMessage
} = require("../web-chat");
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
    OPENAI_MODEL: "gemini-4-carbon",
    GEMINI_MODELS: "gemini-2.5-flash-lite,gemini-3-flash-preview,gemini-3.1-flash-lite,gemini-3.5-flash-lite,gemini-3.1-pro-preview-customtools,gemini-4-helium,gemini-4-neon,gemini-4-carbon,gemini-4-argon"
  });
  assert.deepEqual(config.keys, ["AQ.GeminiWebKey"]);
  assert.equal(config.defaultModel, "auto");
  assert.deepEqual(config.models, ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-helium", "gemini-4-hydrogen"]);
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
      if (payload.model === "gemini-4-hydrogen") return new Response('{"error":{"message":"Permission denied for this model"}}', { status: 403 });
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
  await (await request("gemini-3.8-flash", "none")).text();
  assert.equal(requests.at(-1).extra_body, undefined);
  const invalid = await request("gemini-3.8-flash", "xhigh");
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /reasoning level is unavailable/);
  const beforeExcluded = requests.length;
  for (const model of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]) {
    const excluded = await request(model, "high");
    assert.equal(excluded.status, 400);
    assert.match(await excluded.text(), /model is not configured/);
  }
  assert.equal(requests.length, beforeExcluded);
  assert.match(await (await request("gemini-4-hydrogen", "high")).text(), /event: error/);
  assert.deepEqual(requests.slice(beforeExcluded).map((payload) => payload.model), ["gemini-4-hydrogen", "gemini-4-hydrogen"]);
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

test("parseRetryAfterMs and normalizeProviderError handle Google array errors and Retry-After formats", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs("12", now), 12000);
  assert.equal(parseRetryAfterMs(new Date(now + 15000).toUTCString(), now), 15000);
  assert.equal(parseRetryAfterMs("invalid", now), 0);

  const arrayBody = JSON.stringify([{
    error: {
      code: 503,
      message: "This model is currently experiencing high demand. Key AQ.SecretTest123",
      status: "UNAVAILABLE"
    }
  }]);
  const config = { keys: ["AQ.SecretTest123"], baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" };
  const err = normalizeProviderError({
    status: 503,
    rawText: arrayBody,
    headers: new Headers({ "Retry-After": "4" }),
    config,
    model: "gemini-3.8-flash",
    now
  });
  assert.equal(err.status, 503);
  assert.equal(err.providerStatus, "UNAVAILABLE");
  assert.equal(err.retryAfterMs, 4000);
  assert.equal(err.modelOverload, true);
  assert.equal(err.retryable, true);
  assert.doesNotMatch(err.message, /AQ\.SecretTest123/);
  assert.match(publicErrorMessage(arrayBody, config.keys), /experiencing high demand/);
});

test("503 overload retries with backoff on an explicit model and succeeds without duplicate replies", async (t) => {
  const requests = [];
  const logs = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.ManualRetryKey",
    OPENAI_MODEL: "gemini-3.8-flash",
    MAX_RETRIES: "2"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    overloadCooldownMs: 10,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    async fetch(_url, options) {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      if (requests.length === 1) {
        return new Response(JSON.stringify([{
          error: {
            code: 503,
            message: "This model is currently experiencing high demand.",
            status: "UNAVAILABLE"
          }
        }]), { status: 503, headers: { "Content-Type": "application/json" } });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"Recovered reply"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n\n' +
        'data: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.8-flash", effort: "high", messages: [{ role: "user", content: "PrivateUserPromptToken" }] })
  });
  const sse = await response.text();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((r) => r.model), ["gemini-3.8-flash", "gemini-3.8-flash"]);
  assert.deepEqual(requests[1].extra_body.google.thinking_config, { thinking_level: "high" });
  assert.match(sse, /event: retry/);
  assert.match(sse, /"status":503/);
  assert.match(sse, /"code":"UNAVAILABLE"/);
  assert.match(sse, /Recovered reply/);
  assert.match(sse, /event: done/);
  assert.equal(logs.some((line) => line.includes("AQ.ManualRetryKey") || line.includes("PrivateUserPromptToken")), false);
});

test("Auto model rotates immediately on 503 to another eligible model with compatible reasoning config", async (t) => {
  const requests = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEYS: "AQ.AutoKey1,AQ.AutoKey2",
    OPENAI_MODEL: "auto"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    overloadCooldownMs: 1000,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    async fetch(_url, options) {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      if (requests.length === 1) {
        return new Response('[{"error":{"code":503,"status":"UNAVAILABLE","message":"High demand"}}]', {
          status: 503, headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Fallback answer" } }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
      }), { headers: { "Content-Type": "application/json" } });
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "auto", effort: "minimal", messages: [{ role: "user", content: "hi" }] })
  });
  const sse = await response.text();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].model, requests[1].model);
  assert.deepEqual(requests[1].extra_body.google.thinking_config, { thinking_level: "minimal" });
  assert.match(sse, /event: rotation/);
  assert.doesNotMatch(sse, /event: retry/);
  assert.match(sse, /Fallback answer/);
});

test("repeated 503s on an explicit model exhaust bounded retries and emit a readable availability error", async (t) => {
  const requests = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.BusyKey",
    OPENAI_MODEL: "gemini-3.8-flash",
    MAX_RETRIES: "2"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    overloadCooldownMs: 10,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    async fetch(_url, options) {
      requests.push(JSON.parse(options.body));
      return new Response(
        'data: [{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}]\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.8-flash", effort: "low", messages: [{ role: "user", content: "Explain this" }] })
  });
  const sse = await response.text();
  assert.equal(requests.length, 3);
  assert.ok(requests.every((r) => r.model === "gemini-3.8-flash"));
  assert.match(sse, /event: error/);
  assert.match(sse, /"status":503/);
  assert.match(sse, /"providerStatus":"UNAVAILABLE"/);
  assert.match(sse, /experiencing high demand\. Please try again shortly or select Auto/);
});

test("429 with Retry-After cools only the affected route and aborts fast when wait exceeds retry budget", async (t) => {
  const seenKeys = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEYS: "AQ.RateKey1,AQ.RateKey2",
    OPENAI_MODEL: "gemini-3.6-flash",
    MAX_RETRIES: "2"
  });
  const pool = new RotationPool({ keys: config.keys, models: config.models });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    pool,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    async fetch(_url, options) {
      seenKeys.push(options.headers.Authorization);
      if (options.headers.Authorization === "Bearer AQ.RateKey1") {
        return new Response('{"error":{"code":429,"message":"Rate limited"}}', {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "90" }
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "Key2 ok" } }] }), {
        headers: { "Content-Type": "application/json" }
      });
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const firstRes = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.6-flash", messages: [{ role: "user", content: "Hello" }] })
  });
  const firstSse = await firstRes.text();
  assert.match(firstSse, /Key2 ok/);
  assert.equal(pool.isPairCooling(0, "gemini-3.6-flash"), true);
  assert.equal(pool.isPairCooling(1, "gemini-3.6-flash"), false);

  // Now also rate-limit key 2 with a 90s Retry-After exceeding the 30s retry budget.
  pool.markFailure(1, "gemini-3.6-flash", { cooldownMs: 90_000 });
  const start = Date.now();
  const blockedRes = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.6-flash", messages: [{ role: "user", content: "Hello again" }] })
  });
  const blockedSse = await blockedRes.text();
  assert.ok(Date.now() - start < 2000);
  assert.match(blockedSse, /event: error/);
  assert.match(blockedSse, /"status":429/);
});

test("401, 404, 400, and 402 errors follow rotation and terminal failure policies", async (t) => {
  const requests = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEYS: "AQ.BadKey1,AQ.GoodKey2",
    OPENAI_MODEL: "auto"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    async fetch(_url, options) {
      const payload = JSON.parse(options.body);
      requests.push({ auth: options.headers.Authorization, model: payload.model });
      if (options.headers.Authorization === "Bearer AQ.BadKey1") {
        return new Response('{"error":{"code":401,"message":"Invalid API key AQ.BadKey1"}}', { status: 401 });
      }
      if (payload.model === "gemini-3.5-flash-lite") {
        return new Response('{"error":{"code":404,"message":"Model not found"}}', { status: 404 });
      }
      if (payload.model === "gemini-4-hydrogen") {
        return new Response('{"error":{"code":402,"message":"Payment required"}}', { status: 402 });
      }
      if (payload.model === "gemini-3.8-flash") {
        return new Response('{"error":{"code":400,"message":"Bad parameter"}}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "Recovered after 401+404" } }] }), {
        headers: { "Content-Type": "application/json" }
      });
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const autoRes = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
  });
  const autoSse = await autoRes.text();
  assert.match(autoSse, /Recovered after 401\+404/);
  assert.doesNotMatch(autoSse, /AQ\.BadKey1/);

  const before402 = requests.length;
  const res402 = await (await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "Explain" }] })
  })).text();
  assert.match(res402, /"status":402/);
  assert.equal(requests.length - before402, 1);

  const before400 = requests.length;
  const res400 = await (await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "Explain" }] })
  })).text();
  assert.match(res400, /"status":400/);
  assert.equal(requests.length - before400, 1);
});

test("aborting during a retry delay stops the wait promptly and saves stopped state", async (t) => {
  let finishedEvent = null;
  let finishedResolve;
  const finishedDone = new Promise((resolve) => { finishedResolve = resolve; });
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.StopKey",
    OPENAI_MODEL: "gemini-3.8-flash",
    MAX_RETRIES: "2"
  });
  let fetchCalls = 0;
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    overloadCooldownMs: 10,
    retryOptions: { minTimeout: 10000, maxTimeout: 10000, randomize: false },
    async fetch() {
      fetchCalls++;
      return new Response('[{"error":{"code":503,"status":"UNAVAILABLE","message":"Busy"}}]', { status: 503 });
    },
    onFinish(event) {
      finishedEvent = event;
      finishedResolve();
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: controller.signal,
    body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "Hello" }] })
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("event: retry")) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  assert.match(seen, /event: retry/);
  controller.abort();
  reader.releaseLock();
  await Promise.race([
    finishedDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Did not stop in time")), 2000))
  ]);
  assert.equal(finishedEvent, "stopped");
  assert.equal(fetchCalls, 1);
});

test("provider disconnect after partial text preserves partial output without retrying", async (t) => {
  let fetchCalls = 0;
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.PartialKey",
    OPENAI_MODEL: "gemini-3.8-flash",
    MAX_RETRIES: "2"
  });
  const server = http.createServer((req, res) => handleChatRequest(req, res, {
    config,
    retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
    async fetch() {
      fetchCalls++;
      return new Response('data: {"choices":[{"delta":{"content":"Partial text"}}]}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" }
      });
    }
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const sse = await (await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "Hello" }] })
  })).text();
  assert.equal(fetchCalls, 1);
  assert.match(sse, /Partial text/);
  assert.match(sse, /event: error/);
  assert.doesNotMatch(sse, /event: retry/);
});

test("web config raises default retry budget and falls back to secondary OpenAI-compatible provider on 503 exhaustion", async (t) => {
  const requests = [];
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.PrimaryKey",
    OPENAI_MODEL: "gemini-helium",
    FALLBACK_BASE_URL: "https://fallback.example.com/v1",
    FALLBACK_API_KEY: "sk-fallback-secret",
    FALLBACK_MODEL: "gpt-4o-mini"
  });
  assert.equal(config.maxRetries, 4);
  assert.equal(config.retryMaxTimeMs, 60000);
  assert.deepEqual(config.fallback, {
    baseUrl: "https://fallback.example.com/v1",
    keys: ["sk-fallback-secret"],
    models: ["gpt-4o-mini"]
  });

  const server = http.createServer((req, res) => {
    if (req.url === "/api/health") return handleHealthRequest(req, res, { config });
    return handleChatRequest(req, res, {
      config,
      overloadCooldownMs: 10,
      retryOptions: { minTimeout: 10, maxTimeout: 20, randomize: false },
      async fetch(url, options) {
        const payload = JSON.parse(options.body);
        requests.push({ url, auth: options.headers.Authorization, payload });
        if (url.startsWith("https://generativelanguage.googleapis.com")) {
          return new Response('[{"error":{"code":503,"status":"UNAVAILABLE","message":"Busy"}}]', { status: 503 });
        }
        // Fallback provider executes a tool turn and then completes without returning to primary.
        if (requests.filter((r) => r.url.startsWith("https://fallback.example.com")).length === 1) {
          return new Response(
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "tc1", function: { name: "update_steps", arguments: JSON.stringify({ steps: [{ title: "Fallback step", status: "done" }] }) } }] } }] })}\n\n` +
            'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
            'data: [DONE]\n\n',
            { headers: { "Content-Type": "text/event-stream" } }
          );
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"Answered by fallback provider"}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}\n\n' +
          'data: [DONE]\n\n',
          { headers: { "Content-Type": "text/event-stream" } }
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const healthText = await (await fetch(`${base}/api/health`)).text();
  assert.doesNotMatch(healthText, /sk-fallback-secret|fallback\.example\.com/);
  assert.equal(JSON.parse(healthText).fallbackConfigured, true);

  const sse = await (await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-helium", effort: "xhigh", messages: [{ role: "user", content: "Create a step plan" }] })
  })).text();

  const primaryCalls = requests.filter((r) => r.url.startsWith("https://generativelanguage.googleapis.com"));
  const fallbackCalls = requests.filter((r) => r.url.startsWith("https://fallback.example.com"));
  assert.equal(primaryCalls.length, 5);
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[0].auth, "Bearer sk-fallback-secret");
  assert.equal(fallbackCalls[0].payload.model, "gpt-4o-mini");
  assert.equal(fallbackCalls[0].payload.reasoning_effort, "high");
  assert.equal(fallbackCalls[0].payload.extra_body, undefined);
  assert.match(sse, /event: rotation/);
  assert.match(sse, /Answered by fallback provider/);
  assert.match(sse, /"model":"gpt-4o-mini"/);
  assert.doesNotMatch(sse, /sk-fallback-secret/);
});
