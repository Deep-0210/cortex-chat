const { createHash, randomBytes } = require("node:crypto");
const { MongoClient } = require("mongodb");
const { handleChatRequest, loadWebConfig, resolveChatSelection } = require("./web-chat");

const COOKIE_NAME = "cortex_chat_session";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CHAT_BYTES = 3800000;
const GENERATION_LEASE_MS = 45000;

class ConversationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function getOwner(req, res) {
  const token = (req.headers.cookie || "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(COOKIE_NAME + "="))?.slice(COOKIE_NAME.length + 1);
  let session = token;
  if (!/^[a-f0-9]{64}$/.test(session || "")) {
    session = randomBytes(32).toString("hex");
  }
  const secure = req.socket?.encrypted || req.headers["x-forwarded-proto"] === "https" || process.env.VERCEL;
  res.setHeader("Set-Cookie", COOKIE_NAME + "=" + session + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000" + (secure ? "; Secure" : ""));
  return createHash("sha256").update(session).digest("hex");
}

function validateOrigin(req) {
  if (req.method === "GET" || !req.headers.origin) return;
  const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean);
  try {
    if (hosts.includes(new URL(req.headers.origin).host)) return;
  } catch {}
  throw new ConversationError(403, "Invalid request origin.");
}

function validateId(id) {
  if (typeof id !== "string" || !UUID.test(id)) throw new ConversationError(400, "Invalid conversation or message ID.");
  return id.toLowerCase();
}

function validateTitle(title) {
  if (typeof title !== "string" || !title.trim() || title.length > 100) {
    throw new ConversationError(400, "Conversation names must contain 1–100 characters.");
  }
  return title.trim();
}

function normalizeMessage(message) {
  if (!message || !["user", "assistant"].includes(message.role) || typeof message.content !== "string") {
    throw new ConversationError(400, "Invalid chat message.");
  }
  const result = { id: validateId(message.id), role: message.role, content: message.content };
  if (message.role === "user") {
    if (message.files != null && !Array.isArray(message.files)) throw new ConversationError(400, "Invalid attachments.");
    result.files = (message.files || []).map((file) => {
      if (!file || typeof file.name !== "string" || typeof file.content !== "string" || file.name.length > 255) {
        throw new ConversationError(400, "Invalid attachment.");
      }
      const size = Buffer.byteLength(file.content);
      if (size > 100 * 1024) throw new ConversationError(413, "Attachments must be under 100 KB each.");
      return { name: file.name, content: file.content, size };
    });
    if (result.files.reduce((sum, file) => sum + file.size, 0) > 250 * 1024) {
      throw new ConversationError(413, "Attachments must be under 250 KB in total.");
    }
    if (!result.content.trim() && !result.files.length) throw new ConversationError(400, "Enter a message or attach a file.");
    if (Buffer.byteLength(JSON.stringify(result)) > 1800000) throw new ConversationError(413, "Message is too large.");
  } else {
    result.status = ["complete", "stopped", "error", "streaming"].includes(message.status) ? message.status : "complete";
    for (const field of ["model", "effort", "activity", "error"]) {
      if (typeof message[field] === "string") result[field] = message[field].slice(0, 2000);
    }
    for (const field of ["elapsedMs", "tokens", "reasoningTokens"]) {
      if (Number.isFinite(message[field]) && message[field] >= 0) result[field] = message[field];
    }
    if (message.reasoningTokensEstimated === true) result.reasoningTokensEstimated = true;
    if (Array.isArray(message.steps)) {
      result.steps = message.steps.filter((step) => step && typeof step.title === "string")
        .slice(0, 12).map((step) => ({
          title: step.title.slice(0, 1000),
          status: ["pending", "in_progress", "done", "skipped", "failed"].includes(step.status) ? step.status : "pending"
        }));
    }
  }
  return result;
}

function checkChatSize(messages, limit = MAX_CHAT_BYTES) {
  if (Buffer.byteLength(JSON.stringify(messages)) > limit) {
    throw new ConversationError(413, "This conversation is too large. Start a new chat or use smaller attachments.");
  }
}

function publicChat(doc, includeMessages = true) {
  const result = { id: doc.id, title: doc.title, updated: doc.updated, revision: doc.revision };
  if (includeMessages) result.messages = doc.messages.map((message) =>
    message.status === "streaming" && message.activity === "Connecting…"
      ? { ...message, activity: "Waiting for response…" } : message);
  return result;
}

function chatKey(owner, id) {
  return owner + ":" + validateId(id);
}

class ConversationStore {
  constructor(collection) {
    this.collection = collection;
  }

  async list(owner, search = "") {
    const filter = { owner };
    if (search.trim()) {
      const pattern = search.trim().slice(0, 300).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const text = { $regex: pattern, $options: "i" };
      filter.$or = [{ title: text }, { "messages.content": text }, { "messages.files.name": text }];
    }
    const docs = await this.collection.find(filter, { projection: { id: 1, title: 1, updated: 1, revision: 1 } })
      .sort({ updated: -1 }).toArray();
    return docs.map((doc) => publicChat(doc, false));
  }

  async get(owner, id) {
    const _id = chatKey(owner, id);
    let doc = await this.collection.findOne({ _id, owner });
    if (!doc) throw new ConversationError(404, "Conversation not found.");
    if (doc.generation && doc.generation.expiresAt <= Date.now()) {
      const messages = doc.messages.map((message) => {
        if (message.id !== doc.generation.id) return message;
        const reply = { ...message, status: "error", error: "The response was interrupted. You can regenerate it." };
        delete reply.activity;
        return reply;
      });
      await this.collection.updateOne({ _id, owner, "generation.id": doc.generation.id, "generation.expiresAt": { $lte: Date.now() } }, {
        $set: { messages }, $unset: { generation: "" }, $inc: { revision: 1 }
      });
      doc = await this.collection.findOne({ _id, owner });
      if (!doc) throw new ConversationError(404, "Conversation not found.");
    }
    return doc;
  }

  async create(owner, input) {
    if (!input || !Array.isArray(input.messages)) throw new ConversationError(400, "Invalid conversation.");
    const id = validateId(input.id);
    const title = validateTitle(input.title);
    const messages = input.messages.map(normalizeMessage).map((message) => message.status === "streaming"
      ? { ...message, status: "stopped" } : message);
    if (new Set(messages.map((message) => message.id)).size !== messages.length) {
      throw new ConversationError(400, "Duplicate message IDs.");
    }
    checkChatSize(messages);
    const _id = chatKey(owner, id);
    const updated = Number.isFinite(input.updated) && input.updated > 0 ? input.updated : Date.now();
    const doc = { _id, owner, id, title, messages, updated, revision: 0 };
    await this.collection.updateOne({ _id, owner }, { $setOnInsert: doc }, { upsert: true });
    return publicChat(await this.get(owner, id));
  }

  async rename(owner, id, title) {
    const doc = await this.collection.findOneAndUpdate(
      { _id: chatKey(owner, id), owner }, { $set: { title: validateTitle(title) } },
      { returnDocument: "after" }
    );
    if (!doc) throw new ConversationError(404, "Conversation not found.");
    return publicChat(doc, false);
  }

  async remove(owner, id) {
    const result = await this.collection.deleteOne({ _id: chatKey(owner, id), owner });
    if (!result.deletedCount) throw new ConversationError(404, "Conversation not found.");
  }

  async clear(owner) {
    await this.collection.deleteMany({ owner });
  }

  async begin(owner, id, input, generationTimeoutMs = GENERATION_LEASE_MS) {
    const doc = await this.get(owner, id);
    if (doc.revision !== input.revision || doc.generation) {
      throw new ConversationError(409, "This conversation changed or is generating in another tab. Reload it and try again.");
    }
    const replyId = validateId(input.replyId);
    let previous;
    if (input.operation === "append") {
      const message = normalizeMessage(input.message);
      if (message.role !== "user") throw new ConversationError(400, "Expected a user message.");
      previous = [...doc.messages, message];
    } else if (input.operation === "edit") {
      const index = doc.messages.findIndex((message) => message.id === input.messageId && message.role === "user");
      if (index < 0) throw new ConversationError(400, "The message to edit was not found.");
      const edited = normalizeMessage({ ...doc.messages[index], content: input.content });
      previous = [...doc.messages.slice(0, index), edited];
    } else if (input.operation === "retry") {
      if (doc.messages.at(-1)?.role !== "assistant" || doc.messages.at(-2)?.role !== "user") {
        throw new ConversationError(400, "There is no response to regenerate.");
      }
      previous = doc.messages.slice(0, -1);
    } else {
      throw new ConversationError(400, "Invalid conversation operation.");
    }
    const reply = { id: replyId, role: "assistant", content: "", status: "streaming", activity: "Preparing response…" };
    const messages = [...previous, reply];
    if (new Set(messages.map((message) => message.id)).size !== messages.length) throw new ConversationError(400, "Duplicate message IDs.");
    checkChatSize(messages, MAX_CHAT_BYTES - 600000);
    const updated = await this.collection.findOneAndUpdate(
      { _id: doc._id, owner, revision: doc.revision, generation: { $exists: false } },
      { $set: { messages, updated: Date.now(), generation: { id: replyId, expiresAt: Date.now() + generationTimeoutMs } }, $inc: { revision: 1 } },
      { returnDocument: "after" }
    );
    if (!updated) throw new ConversationError(409, "This conversation changed in another tab. Please try again.");
    return { previous, reply, revision: updated.revision, updated: updated.updated };
  }

  async saveProgress(owner, id, reply) {
    const normalized = normalizeMessage(reply);
    const now = Date.now();
    const result = await this.collection.updateOne(
      { _id: chatKey(owner, id), owner, "generation.id": normalized.id, "generation.expiresAt": { $gt: now }, "messages.id": normalized.id },
      { $set: { "messages.$[reply]": normalized, "generation.expiresAt": now + GENERATION_LEASE_MS } },
      { arrayFilters: [{ "reply.id": normalized.id }] }
    );
    return result.matchedCount === 1;
  }

  async finish(owner, id, reply) {
    const normalized = normalizeMessage(reply);
    const doc = await this.collection.findOneAndUpdate(
      { _id: chatKey(owner, id), owner, "generation.id": normalized.id, "messages.id": normalized.id },
      { $set: { "messages.$[reply]": normalized, updated: Date.now() }, $unset: { generation: "" }, $inc: { revision: 1 } },
      { arrayFilters: [{ "reply.id": normalized.id }], returnDocument: "after", projection: { revision: 1, updated: 1 } }
    );
    return doc ? { revision: doc.revision, updated: doc.updated } : null;
  }
}

async function getConversationStore(env = process.env) {
  const uri = env.MONGODB_URI || (!env.VERCEL ? "mongodb://127.0.0.1:27017" : "");
  if (!uri) throw new ConversationError(503, "Set MONGODB_URI in your web application environment.");
  const database = env.MONGODB_DB || "cortex_chat";
  const signature = uri + "\n" + database;
  const cache = globalThis.__cortexMongoConnection;
  if (cache?.signature === signature) {
    const cached = await cache.promise;
    return cached?.collection ? new ConversationStore(cached.collection) : cached;
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, timeoutMS: 10000, maxPoolSize: 10 });
  const promise = client.connect().then(async () => {
    const collection = client.db(database).collection("conversations");
    await collection.createIndex({ owner: 1, updated: -1 });
    return new ConversationStore(collection);
  }).catch(async () => {
    if (globalThis.__cortexMongoConnection?.promise === promise) delete globalThis.__cortexMongoConnection;
    await client.close().catch(() => {});
    throw new ConversationError(503, "Could not connect to MongoDB. Check the web server database configuration.");
  });
  globalThis.__cortexMongoConnection = { signature, promise };
  return promise;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendConversationError(res, error) {
  if (!res.headersSent) sendJson(res, error instanceof ConversationError ? error.status : 503, {
    error: error instanceof ConversationError ? error.message : "Conversation storage is unavailable. Try again."
  });
}

async function readConversationBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const value = Buffer.from(chunk);
    bytes += value.length;
    if (bytes > MAX_CHAT_BYTES + 10000) throw new ConversationError(413, "Conversation request is too large.");
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ConversationError(400, "Invalid JSON request.");
  }
}

async function handleConversationRequest(req, res, options = {}) {
  try {
    validateOrigin(req);
    const store = options.store || await getConversationStore();
    const owner = getOwner(req, res);
    const id = options.id ?? req.query?.id;
    if (!id && req.method === "GET") {
      const search = typeof req.query?.q === "string" ? req.query.q : "";
      return sendJson(res, 200, { chats: await store.list(owner, search) });
    }
    if (!id && req.method === "POST") return sendJson(res, 201, { chat: await store.create(owner, await readConversationBody(req)) });
    if (id && req.method === "GET") return sendJson(res, 200, { chat: publicChat(await store.get(owner, id)) });
    if (id && req.method === "PATCH") {
      const body = await readConversationBody(req);
      return sendJson(res, 200, { chat: await store.rename(owner, id, body?.title) });
    }
    if (req.method === "DELETE") {
      if (id) await store.remove(owner, id);
      else await store.clear(owner);
      return sendJson(res, 200, { ok: true });
    }
    sendJson(res, 405, { error: "Method not allowed." });
  } catch (error) {
    sendConversationError(res, error);
  }
}

const MODEL_DISPLAY_NAMES = {
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3.6-flash": "Gemini 3.6 Flash",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-helium": "Gemini Helium",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen"
};

function formatModelDisplayName(model) {
  return MODEL_DISPLAY_NAMES[model] || model;
}

function conversationContext(messages) {
  const context = messages
    .filter((message) => message.role === "user" || (message.content && message.status !== "error"))
    .slice(-40)
    .map((message) => ({
      role: message.role,
      content: [message.content, ...(message.files || []).map((file) =>
        "[Attached file: " + file.name + "]\n" + file.content + "\n[End of file]"
      )].filter(Boolean).join("\n\n")
    }));
  while (context.length > 1 && Buffer.byteLength(JSON.stringify(context)) > 1800000) context.shift();
  return context;
}

async function handleStoredChat(req, res, options = {}) {
  const requestStartedAt = Date.now();
  if (req.method !== "POST") return handleChatRequest(req, res, options.chatOptions);
  let accepted;
  let finalized = false;
  let finish;
  try {
    validateOrigin(req);
    const body = await readConversationBody(req);
    if (!body || typeof body !== "object") throw new ConversationError(400, "Invalid chat request.");
    if (!body.chatId) {
      req.body = body;
      return handleChatRequest(req, res, options.chatOptions);
    }
    const config = options.chatOptions?.config || loadWebConfig();
    if (!config.keys.length) throw new ConversationError(503, "No API keys configured. Set GEMINI_API_KEY on the server.");
    const selection = resolveChatSelection(body, config);
    if (selection.error) throw new ConversationError(400, selection.error);
    const store = options.store || await getConversationStore();
    const owner = getOwner(req, res);
    accepted = await store.begin(owner, body.chatId, body);
    const { reply, previous, revision, updated } = accepted;
    req.body = { messages: conversationContext(previous), model: selection.requestedModel, effort: selection.effort };
    let savingProgress = false;
    let progressQueued = false;
    function checkpoint() {
      if (finalized || reply.status !== "streaming" || typeof store.saveProgress !== "function") return;
      if (savingProgress) {
        progressQueued = true;
        return;
      }
      savingProgress = true;
      Promise.resolve(store.saveProgress(owner, body.chatId, reply)).catch(() => {}).finally(() => {
        savingProgress = false;
        if (progressQueued) {
          progressQueued = false;
          checkpoint();
        }
      });
    }
    finish = async (event, data) => {
      if (finalized) return;
      if (event === "done") {
        reply.status = reply.content ? "complete" : "error";
        if (!reply.content) reply.error = "No answer was returned. Try regenerating the response.";
        reply.model = data.model || reply.model;
        reply.effort = data.effort || reply.effort;
        reply.elapsedMs = data.elapsedMs;
        reply.tokens = data.usage?.hasReportedUsage ? data.usage.totalTokens : undefined;
        reply.reasoningTokens = data.usage?.reasoningTokens;
        reply.reasoningTokensEstimated = data.usage?.reasoningTokensEstimated;
      } else {
        reply.status = event === "stopped" ? "stopped" : "error";
        reply.error = event === "error" ? data.message || "Request failed. Please retry." : undefined;
      }
      delete reply.activity;
      const saved = await store.finish(owner, body.chatId, reply);
      finalized = true;
      if (!saved) throw new ConversationError(409, "This response is no longer active.");
      return saved;
    };
    await handleChatRequest(req, res, {
      ...options.chatOptions,
      config: { ...config, timeoutMs: Math.max(1, config.timeoutMs - (Date.now() - requestStartedAt)) },
      started: { revision, updated },
      onEvent(event, payload) {
        if (event === "delta") {
          reply.content += payload.text || "";
          if (reply.activity !== "Responding…") {
            reply.activity = "Responding…";
            checkpoint();
          }
        }
        if (event === "meta" && payload.autoSelected) reply.model = payload.autoSelected.model;
        if (event === "retry") {
          reply.model = payload.model || reply.model;
          reply.activity = payload.status === 429
            ? "Rate limited · waiting to retry…"
            : "Model busy · retrying…";
          checkpoint();
        }
        if (event === "rotation") {
          reply.model = payload.toModel;
          reply.activity = payload.toModel && payload.toModel !== payload.fromModel
            ? `Switching to ${formatModelDisplayName(payload.toModel)}…`
            : "Switching API route…";
          checkpoint();
        }
        if (event === "model") {
          reply.model = payload.model;
          reply.effort = payload.effort;
          reply.activity = "Thinking…";
          checkpoint();
        }
        if (event === "thinking") reply.activity = "Thinking…";
        if (event === "steps") {
          reply.steps = payload.steps;
          reply.activity = "Working…";
        }
      },
      onHeartbeat: checkpoint,
      onFinish: finish
    });
  } catch (error) {
    sendConversationError(res, error);
    if (res.headersSent && !res.writableEnded) res.end();
  } finally {
    if (accepted && !finalized && finish) {
      try { await finish("error", { message: "The response was interrupted. Reload and try again." }); } catch {}
    }
  }
}

module.exports = {
  ConversationStore, ConversationError, getConversationStore, handleConversationRequest,
  handleStoredChat
};
