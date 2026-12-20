const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { MongoClient } = require("mongodb");
const { ConversationStore, handleConversationRequest, handleStoredChat } = require("../web-conversations");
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

  await request(path, "PATCH", { title: "Renamed chat" });
  assert.equal((await (await request(path)).json()).chat.title, "Renamed chat");
  await request(path, "DELETE");
  assert.equal((await request(path)).status, 404);
});
