const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { MongoClient } = require("mongodb");
const { ConversationStore, getConversationStore, handleConversationRequest, handleStoredChat } = require("../web-conversations");
const { loadWebConfig } = require("../web-chat");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

test("conversation requests use separate private browser session cookies", async (t) => {
  const owners = [];
  const store = { list: async (owner) => { owners.push(owner); return []; } };
  const server = http.createServer((req, res) => handleConversationRequest(req, res, { store }));
  await listen(server);
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/conversations`;

  const first = await fetch(url);
  const cookie = first.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  await first.json();
  const same = await fetch(url, { headers: { Cookie: cookie.split(";")[0] } });
  await same.json();
  const other = await fetch(url);
  await other.json();
  assert.equal(owners[0], owners[1]);
  assert.notEqual(owners[0], owners[2]);
  assert.doesNotMatch(cookie, new RegExp(owners[0]));
});

test("MongoDB stores streamed chats, supports URLs and search, and isolates browser sessions", {
  skip: !process.env.MONGODB_TEST_URI
}, async (t) => {
  const client = new MongoClient(process.env.MONGODB_TEST_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db("cortex_test_" + randomUUID().replaceAll("-", ""));
  t.after(async () => {
    assert.match(db.databaseName, /^cortex_test_[a-f0-9]{32}$/);
    await db.dropDatabase();
    await client.close();
  });
  const store = new ConversationStore(db.collection("conversations"));
  const providerRequests = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    providerRequests.push(body.messages);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"A database-backed reply"}}]}\n\n');
    if (body.messages.at(-1).content === "Stop this response") return;
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20,"completion_tokens_details":{"reasoning_tokens":4}}}\n\ndata: [DONE]\n\n');
  });
  await listen(provider);
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const config = loadWebConfig({
    OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    OPENAI_API_KEY: "AQ.MockProviderKey",
    OPENAI_MODEL: "gemini-test"
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/chat") return handleStoredChat(req, res, { store, chatOptions: { config } });
    req.query = { id: url.pathname.split("/")[3], q: url.searchParams.get("q") };
    return handleConversationRequest(req, res, { store });
  });
  await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const initial = await fetch(base + "/api/conversations");
  const cookie = initial.headers.get("set-cookie").split(";")[0];
  assert.deepEqual((await initial.json()).chats, []);
  async function request(path, method = "GET", body, session = cookie) {
    const response = await fetch(base + path, {
      method,
      headers: { Cookie: session, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return response;
  }

  const id = randomUUID();
  const path = "/api/conversations/" + id;
  const created = await request("/api/conversations", "POST", { id, title: "First chat", messages: [] });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).chat.revision, 0);
  const userMessage = { id: randomUUID(), role: "user", content: "Remember the blue umbrella.", files: [] };
  const generated = await request("/api/chat", "POST", {
    chatId: id, revision: 0, replyId: randomUUID(), operation: "append", message: userMessage, effort: "high"
  });
  assert.equal(generated.status, 200);
  assert.match(await generated.text(), /A database-backed reply/);
  const stored = (await (await request(path)).json()).chat;
  assert.equal(stored.messages.length, 2);
  assert.equal(stored.messages[1].status, "complete");
  assert.equal(stored.messages[1].content, "A database-backed reply");
  assert.equal(stored.messages[1].effort, "high");
  assert.equal(stored.messages[1].reasoningTokens, 4);
  assert.equal(stored.revision, 2);

  const search = await request("/api/conversations?q=blue%20umbrella");
  assert.equal((await search.json()).chats[0].id, id);
  const original = await request("/api/conversations", "POST", { id, title: "Legacy copy", messages: [] });
  assert.equal((await original.json()).chat.messages.length, 2);

  const other = await fetch(base + "/api/conversations");
  const otherCookie = other.headers.get("set-cookie").split(";")[0];
  assert.deepEqual((await other.json()).chats, []);
  assert.equal((await request(path, "GET", undefined, otherCookie)).status, 404);
  assert.equal((await request(path, "PATCH", { title: "Intruder" }, otherCookie)).status, 404);
  assert.equal((await request(path, "DELETE", undefined, otherCookie)).status, 404);

  const edited = await request("/api/chat", "POST", {
    chatId: id, revision: stored.revision, replyId: randomUUID(), operation: "edit", messageId: userMessage.id, content: "Remember the green umbrella."
  });
  assert.equal(edited.status, 200);
  await edited.text();
  const revised = (await (await request(path)).json()).chat;
  assert.equal(revised.messages[0].content, "Remember the green umbrella.");
  assert.equal(providerRequests[1].at(-1).content, "Remember the green umbrella.");
  const stale = await request("/api/chat", "POST", { chatId: id, revision: 0, replyId: randomUUID(), operation: "retry" });
  assert.equal(stale.status, 409);
  const regenerated = await request("/api/chat", "POST", { chatId: id, revision: revised.revision, replyId: randomUUID(), operation: "retry" });
  assert.equal(regenerated.status, 200);
  await regenerated.text();
  assert.equal((await (await request(path)).json()).chat.messages.length, 2);

  const beforeStop = (await (await request(path)).json()).chat;
  const controller = new AbortController();
  const stopped = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    signal: controller.signal,
    body: JSON.stringify({
      chatId: id, revision: beforeStop.revision, replyId: randomUUID(), operation: "append",
      message: { id: randomUUID(), role: "user", content: "Stop this response", files: [] }
    })
  });
  const reader = stopped.body.getReader();
  const decoder = new TextDecoder();
  let partial = "";
  while (!partial.includes("A database-backed reply")) {
    const { value, done } = await reader.read();
    if (done) break;
    partial += decoder.decode(value, { stream: true });
  }
  assert.match(partial, /A database-backed reply/);
  let inProgress;
  for (let attempt = 0; attempt < 30; attempt++) {
    inProgress = (await (await request(path)).json()).chat;
    if (inProgress.messages.at(-1).content === "A database-backed reply") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(inProgress.messages.at(-1).status, "streaming");
  assert.equal(inProgress.messages.at(-1).activity, "Responding…");
  assert.equal(inProgress.messages.at(-1).content, "A database-backed reply");
  assert.equal(inProgress.revision, beforeStop.revision + 1);
  controller.abort();
  reader.releaseLock();
  let stoppedChat;
  for (let attempt = 0; attempt < 30; attempt++) {
    stoppedChat = (await (await request(path)).json()).chat;
    if (stoppedChat.messages.at(-1).status === "stopped") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(stoppedChat.messages.at(-1).status, "stopped");
  assert.equal(stoppedChat.messages.at(-1).content, "A database-backed reply");

  const owner = (await db.collection("conversations").findOne({ id })).owner;
  const abandoned = await store.begin(owner, id, {
    revision: stoppedChat.revision, replyId: randomUUID(), operation: "retry"
  });
  const progress = { ...abandoned.reply, content: "Saved before interruption", activity: "Responding…" };
  assert.equal(await store.saveProgress(owner, id, progress), true);
  const active = await store.get(owner, id);
  assert.ok(active.generation.expiresAt > Date.now());
  assert.equal(active.messages.at(-1).content, "Saved before interruption");
  assert.equal(active.revision, abandoned.revision);
  await db.collection("conversations").updateOne({ id, "generation.id": progress.id }, {
    $set: { "generation.expiresAt": Date.now() - 1 }
  });
  const expired = (await (await request(path)).json()).chat;
  assert.equal(expired.messages.at(-1).status, "error");
  assert.match(expired.messages.at(-1).error, /interrupted/);
  assert.equal(expired.messages.at(-1).content, "Saved before interruption");
  assert.equal(expired.revision, abandoned.revision + 1);
  assert.equal(await store.saveProgress(owner, id, progress), false);

  await request(path, "PATCH", { title: "Renamed chat" });
  assert.equal((await (await request(path)).json()).chat.title, "Renamed chat");
  await request(path, "DELETE");
  assert.equal((await request(path)).status, 404);
});

test("handleStoredChat persists retry activity, recovers once on success, and supports cancellation and lease expiry", async (t) => {
  const docs = new Map();
  let nowOffset = 0;
  const fakeCollection = {
    async findOne(filter) {
      const doc = docs.get(filter._id);
      if (!doc || doc.owner !== filter.owner) return null;
      return structuredClone(doc);
    },
    async updateOne(filter, update, options = {}) {
      const doc = docs.get(filter._id);
      if (!doc || doc.owner !== filter.owner) return { matchedCount: 0 };
      if (filter["generation.id"] && doc.generation?.id !== filter["generation.id"]) return { matchedCount: 0 };
      if (filter["generation.expiresAt"]?.$gt && !(doc.generation?.expiresAt > filter["generation.expiresAt"].$gt)) return { matchedCount: 0 };
      if (filter["generation.expiresAt"]?.$lte && !(doc.generation?.expiresAt <= filter["generation.expiresAt"].$lte)) return { matchedCount: 0 };
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k === "messages.$[reply]") {
            const targetId = options.arrayFilters?.[0]?.["reply.id"];
            const idx = doc.messages.findIndex((m) => m.id === targetId);
            if (idx >= 0) doc.messages[idx] = structuredClone(v);
          } else if (k === "generation.expiresAt") {
            if (doc.generation) doc.generation.expiresAt = v;
          } else {
            doc[k] = structuredClone(v);
          }
        }
      }
      if (update.$unset?.generation !== undefined) delete doc.generation;
      if (update.$inc?.revision) doc.revision += update.$inc.revision;
      return { matchedCount: 1 };
    },
    async findOneAndUpdate(filter, update, options = {}) {
      const doc = docs.get(filter._id);
      if (!doc || doc.owner !== filter.owner) return null;
      if (filter.revision !== undefined && doc.revision !== filter.revision) return null;
      if (filter.generation?.$exists === false && doc.generation) return null;
      if (filter["generation.id"] && doc.generation?.id !== filter["generation.id"]) return null;
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k === "messages.$[reply]") {
            const targetId = options.arrayFilters?.[0]?.["reply.id"];
            const idx = doc.messages.findIndex((m) => m.id === targetId);
            if (idx >= 0) doc.messages[idx] = structuredClone(v);
          } else {
            doc[k] = structuredClone(v);
          }
        }
      }
      if (update.$unset?.generation !== undefined) delete doc.generation;
      if (update.$inc?.revision) doc.revision += update.$inc.revision;
      return structuredClone(doc);
    }
  };
  const store = new ConversationStore(fakeCollection);
  const progressSnapshots = [];
  const origSaveProgress = store.saveProgress.bind(store);
  store.saveProgress = async (owner, id, reply) => {
    progressSnapshots.push({ status: reply.status, activity: reply.activity, model: reply.model });
    return origSaveProgress(owner, id, reply);
  };

  let mode = "recover";
  let calls = 0;
  const config = loadWebConfig({
    OPENAI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
    GEMINI_API_KEY: "AQ.ConvKey",
    OPENAI_MODEL: "gemini-3.8-flash",
    MAX_RETRIES: "2"
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/chat") {
      return handleStoredChat(req, res, {
        store,
        chatOptions: {
          config,
          overloadCooldownMs: 10,
          retryOptions: mode === "stop"
            ? { minTimeout: 10000, maxTimeout: 10000, randomize: false }
            : { minTimeout: 30, maxTimeout: 50, randomize: false },
          async fetch() {
            calls++;
            if (mode === "stop" || calls === 1) {
              return new Response('[{"error":{"code":503,"status":"UNAVAILABLE","message":"Busy"}}]', { status: 503 });
            }
            return new Response(
              'data: {"choices":[{"delta":{"content":"Single recovered answer"}}]}\n\n' +
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
              'data: [DONE]\n\n',
              { headers: { "Content-Type": "text/event-stream" } }
            );
          }
        }
      });
    }
    req.query = { id: url.pathname.split("/")[3] };
    return handleConversationRequest(req, res, { store });
  });
  await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const init = await fetch(base + "/api/conversations");
  const cookie = init.headers.get("set-cookie").split(";")[0];
  const chatId = randomUUID();
  const chatRes = await fetch(base + "/api/conversations", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ id: chatId, title: "Retry test", messages: [] })
  });
  assert.equal(chatRes.status, 404); // fakeCollection doesn't implement upsert; seed directly via store owner
  const { createHash } = require("node:crypto");
  const sessionToken = cookie.split("=")[1];
  const owner = createHash("sha256").update(sessionToken).digest("hex");
  docs.set(`${owner}:${chatId}`, {
    _id: `${owner}:${chatId}`,
    owner,
    id: chatId,
    title: "Retry test",
    messages: [],
    updated: Date.now() + nowOffset,
    revision: 0
  });

  // 1. 503 followed by retry recovery saves retry activity and finalizes once.
  const firstRes = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      chatId,
      revision: 0,
      replyId: randomUUID(),
      operation: "append",
      model: "gemini-3.8-flash",
      message: { id: randomUUID(), role: "user", content: "Hello", files: [] }
    })
  });
  const firstSse = await firstRes.text();
  assert.match(firstSse, /event: retry/);
  assert.match(firstSse, /Single recovered answer/);
  assert.ok(progressSnapshots.some((snap) => snap.activity === "Model busy · retrying…"));

  const afterRecover = (await (await fetch(base + "/api/conversations/" + chatId, { headers: { Cookie: cookie } })).json()).chat;
  assert.equal(afterRecover.messages.length, 2);
  assert.equal(afterRecover.messages[1].status, "complete");
  assert.equal(afterRecover.messages[1].content, "Single recovered answer");

  // 2. Stop during retry delay cancels cleanly and saves stopped state.
  mode = "stop";
  const stopController = new AbortController();
  const stopRes = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    signal: stopController.signal,
    body: JSON.stringify({
      chatId,
      revision: afterRecover.revision,
      replyId: randomUUID(),
      operation: "append",
      model: "gemini-3.8-flash",
      message: { id: randomUUID(), role: "user", content: "Stop during retry", files: [] }
    })
  });
  const reader = stopRes.body.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("event: retry")) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  const refreshedDuringRetry = (await (await fetch(base + "/api/conversations/" + chatId, { headers: { Cookie: cookie } })).json()).chat;
  assert.equal(refreshedDuringRetry.messages.at(-1).status, "streaming");
  assert.equal(refreshedDuringRetry.messages.at(-1).activity, "Model busy · retrying…");

  stopController.abort();
  reader.releaseLock();
  let stoppedChat;
  for (let i = 0; i < 20; i++) {
    stoppedChat = (await (await fetch(base + "/api/conversations/" + chatId, { headers: { Cookie: cookie } })).json()).chat;
    if (stoppedChat.messages.at(-1).status === "stopped") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(stoppedChat.messages.at(-1).status, "stopped");

  // 3. Expired generation lease during an interrupted retry becomes retryable error.
  const abandoned = await store.begin(owner, chatId, {
    revision: stoppedChat.revision,
    replyId: randomUUID(),
    operation: "retry"
  });
  await store.saveProgress(owner, chatId, { ...abandoned.reply, activity: "Model busy · retrying…" });
  docs.get(`${owner}:${chatId}`).generation.expiresAt = Date.now() - 1;
  const expiredChat = (await (await fetch(base + "/api/conversations/" + chatId, { headers: { Cookie: cookie } })).json()).chat;
  assert.equal(expiredChat.messages.at(-1).status, "error");
  assert.match(expiredChat.messages.at(-1).error, /interrupted/);
});

test("getConversationStore upgrades stale cached store instances without saveProgress", async (t) => {
  const prevCache = globalThis.__cortexMongoConnection;
  t.after(() => {
    if (prevCache === undefined) delete globalThis.__cortexMongoConnection;
    else globalThis.__cortexMongoConnection = prevCache;
  });
  const fakeCollection = { name: "conversations" };
  globalThis.__cortexMongoConnection = {
    signature: "mongodb://127.0.0.1:27017\ncortex_chat",
    promise: Promise.resolve({ collection: fakeCollection })
  };
  const store = await getConversationStore({});
  assert.equal(store instanceof ConversationStore, true);
  assert.equal(typeof store.saveProgress, "function");
  assert.equal(store.collection, fakeCollection);
});
