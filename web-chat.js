const fs = require("fs");
const path = require("path");
const {
  DEFAULT_COOLDOWN_MS,
  isGoogleApiKey,
  splitConfigList,
  dedupePreserveOrder,
  collectNumberedKeys,
  classifyRotationFailure,
  selectAutoModelForPrompt,
  RotationPool
} = require("./rotation");
const {
  prepareOutgoingMessages
} = require("./context");
const { extractRateLimitInfo } = require("./tui");

const DEFAULT_GOOGLE_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-helium",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash"
];

const CHAT_SYSTEM_PROMPT = "You are Cortex, a helpful AI assistant. Answer questions clearly and accurately, help with writing, learning, reasoning, and code, and use Markdown when helpful.";
const WEB_SYSTEM_PROMPT = CHAT_SYSTEM_PROMPT + " Use 'update_steps' for 3+ step plans and 'fetch_url' only when the user asks to read a public http/https URL.";

const WEB_TOOLS_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "update_steps",
      description: "Update a live checklist of steps (pending, in_progress, done, skipped, failed).",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            description: "List of { title, status } steps."
          }
        },
        required: ["steps"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: "Fetch readable text content from a public http/https URL.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public http or https URL to fetch" }
        },
        required: ["url"]
      }
    }
  }
];

function isGoogleGeminiEndpoint(url) {
  return /generativelanguage\.googleapis\.com/i.test(url || "");
}

function supportsAutoEndpointFallback(url, key) {
  return /:3001\b|freellmapi/i.test(url || "") || /^freellmapi-/i.test(key || "");
}

function readLocalEnvFile(rootDir = __dirname) {
  const candidate = path.join(rootDir, ".env");
  const values = new Map();
  if (!fs.existsSync(candidate)) return values;
  try {
    const content = fs.readFileSync(candidate, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = line.trim().match(/^(?:\$env:|export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/i);
      if (!match) continue;
      const quoted = match[2].match(/^(["'])(.*?)\1\s*(?:#.*)?$/);
      const value = quoted ? quoted[2] : match[2].replace(/\s+#.*$/, "").trim();
      values.set(match[1].toUpperCase(), value);
    }
  } catch {}
  return values;
}

function loadWebConfig(env = process.env, rootDir = __dirname) {
  const envKeys = dedupePreserveOrder([
    ...splitConfigList(env.OPENAI_API_KEYS || ""),
    ...splitConfigList(env.GEMINI_API_KEYS || ""),
    ...splitConfigList(env.GOOGLE_API_KEYS || ""),
    ...splitConfigList(env.OPENAI_API_KEY || ""),
    ...splitConfigList(env.GEMINI_API_KEY || ""),
    ...splitConfigList(env.GOOGLE_API_KEY || ""),
    ...collectNumberedKeys((name) => env[name], ["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"])
  ]);

  const fileValues = envKeys.length ? new Map() : readLocalEnvFile(rootDir);
  const fileKeys = dedupePreserveOrder([
    ...splitConfigList(fileValues.get("OPENAI_API_KEYS") || ""),
    ...splitConfigList(fileValues.get("GEMINI_API_KEYS") || ""),
    ...splitConfigList(fileValues.get("GOOGLE_API_KEYS") || ""),
    ...splitConfigList(fileValues.get("OPENAI_API_KEY") || ""),
    ...splitConfigList(fileValues.get("GEMINI_API_KEY") || ""),
    ...splitConfigList(fileValues.get("GOOGLE_API_KEY") || ""),
    ...collectNumberedKeys((name) => fileValues.get(name), ["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"])
  ]);

  let keys = envKeys.length ? envKeys : fileKeys;
  const hasGeminiKey = keys.some((k) => isGoogleApiKey(k)) || ["GEMINI_API_KEY", "GEMINI_API_KEYS", "GOOGLE_API_KEY", "GOOGLE_API_KEYS"]
    .some((name) => env[name] || fileValues.get(name));

  let baseUrl = env.OPENAI_BASE_URL || fileValues.get("OPENAI_BASE_URL") || "";
  if (!baseUrl) {
    baseUrl = hasGeminiKey ? "https://generativelanguage.googleapis.com/v1beta/openai" : "http://localhost:3001/v1";
  }
  baseUrl = baseUrl.replace(/\/+$/, "");
  if (isGoogleGeminiEndpoint(baseUrl) && keys.some(isGoogleApiKey)) {
    keys = keys.filter(isGoogleApiKey);
  }

  const configuredModels = splitConfigList(
    env.OPENAI_MODELS || env.GEMINI_MODELS || env.MODEL_FALLBACKS ||
    (!env.OPENAI_BASE_URL && !env.OPENAI_MODEL ? (fileValues.get("OPENAI_MODELS") || fileValues.get("GEMINI_MODELS") || fileValues.get("MODEL_FALLBACKS") || "") : "")
  );

  const defaultModel = env.OPENAI_MODEL || fileValues.get("OPENAI_MODEL") || (isGoogleGeminiEndpoint(baseUrl) ? "auto" : "auto:fast");
  const concreteConfigured = configuredModels.filter((m) => m && m !== "auto");
  const models = concreteConfigured.length
    ? concreteConfigured
    : isGoogleGeminiEndpoint(baseUrl)
      ? DEFAULT_GOOGLE_MODELS
      : [defaultModel === "auto" ? "gemini-3-flash-preview" : defaultModel];

  const effort = env.OPENAI_EFFORT || env.REASONING_EFFORT || fileValues.get("OPENAI_EFFORT") || fileValues.get("REASONING_EFFORT") || "low";
  const timeoutMs = Number(env.OPENAI_TIMEOUT_MS || fileValues.get("OPENAI_TIMEOUT_MS") || 50000);
  const maxRetries = Number(env.MAX_RETRIES ?? fileValues.get("MAX_RETRIES") ?? 2);

  return {
    keys,
    baseUrl,
    defaultModel,
    models: dedupePreserveOrder([...(defaultModel === "auto" ? [] : [defaultModel]), ...models]),
    effort,
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 50000,
    maxRetries: Number.isSafeInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 2
  };
}

let cachedPoolKey = "";
let cachedPool = null;

function getSharedPool(config) {
  const signature = `${config.baseUrl}::${config.keys.join("|")}::${config.models.join("|")}`;
  if (!cachedPool || cachedPoolKey !== signature) {
    cachedPoolKey = signature;
    cachedPool = new RotationPool({ keys: config.keys, models: config.models });
  }
  return cachedPool;
}

function isPrivateOrLocalHost(hostname) {
  const host = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) return true;
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return true;
    }
  }
  return false;
}

async function executeWebTool(name, params, emit) {
  if (name === "update_steps") {
    const validStatuses = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
    const steps = (params.steps || [])
      .filter((s) => s && typeof s.title === "string" && s.title.trim())
      .slice(0, 12)
      .map((s) => ({ title: s.title.trim(), status: validStatuses.has(s.status) ? s.status : "pending" }));
    if (steps.length) emit("steps", { steps });
    return { success: true, count: steps.length, steps };
  }
  if (name === "fetch_url") {
    const rawUrl = String(params.url || "").trim();
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { success: false, error: `Invalid URL: ${rawUrl}` };
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return { success: false, error: "Only http and https URLs are supported." };
    }
    if (isPrivateOrLocalHost(parsed.hostname)) {
      return { success: false, error: "Refusing to fetch private or local network addresses." };
    }
    try {
      const res = await fetch(parsed.href, { signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      if (!res.ok) return { success: false, error: `HTTP ${res.status}` };
      const cleaned = text
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 10000);
      return { success: true, url: parsed.href, content: cleaned };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  return { success: false, error: `Unknown tool: ${name}` };
}

function needsWebTools(promptText = "") {
  return /https?:\/\/|fetch_url|\b(url|website|webpage|link|step|plan|checklist)\b/i.test(promptText);
}

async function* completionChunks(response) {
  const contentType = response.headers.get("content-type") || "";
  if (/\b(?:json|\w+\+json)\b/i.test(contentType)) {
    const body = await response.json();
    if (!body?.choices?.[0]?.message) throw new Error("API response did not contain a chat message.");
    yield body;
    return;
  }
  if (!response.body) throw new Error("API response did not contain a body.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data = [];
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (line.startsWith("data:")) {
          data.push(line.slice(5).trimStart());
          continue;
        }
        if (line || !data.length) continue;
        const event = data.join("\n");
        data = [];
        if (event === "[DONE]") return;
        const chunk = JSON.parse(event);
        if (chunk?.error) throw new Error(chunk.error.message || "Provider stream error.");
        if (chunk?.choices?.[0]?.finish_reason) finished = true;
        yield chunk;
      }
      if (done) break;
    }
    if (!finished) throw new Error("Provider closed the stream before finishing the reply.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2 * 1024 * 1024) throw new Error("Request body too large.");
  }
  return raw ? JSON.parse(raw) : {};
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function publicErrorMessage(message, keys) {
  let text = String(message || "Request failed.");
  try {
    const parsed = JSON.parse(text);
    text = String(parsed.error?.message || parsed.message || text);
  } catch {}
  for (const key of keys) text = text.split(key).join("[redacted]");
  return text;
}

function handleHealthRequest(_req, res, options = {}) {
  const config = options.config || loadWebConfig(options.env || process.env);
  const pool = options.pool || getSharedPool(config);
  sendJson(res, 200, {
    ok: true,
    configured: config.keys.length > 0,
    keyCount: config.keys.length,
    defaultModel: config.defaultModel,
    defaultEffort: config.effort,
    models: config.models,
    poolSummary: pool.getPoolSummary()
  });
}

async function handleChatRequest(req, res, options = {}) {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed. Use POST." });
    return;
  }

  const config = options.config || loadWebConfig(options.env || process.env);
  if (!config.keys.length) {
    sendJson(res, 500, { error: "No API keys configured on server. Set GEMINI_API_KEYS or OPENAI_API_KEY." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
    return;
  }

  const incomingMessages = Array.isArray(body?.messages) ? body.messages : [];
  const sanitized = incomingMessages
    .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string" && m.content.trim())
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content }));

  if (!sanitized.length || sanitized[sanitized.length - 1].role !== "user") {
    sendJson(res, 400, { error: "messages must end with a non-empty user prompt." });
    return;
  }

  const pool = options.pool || getSharedPool(config);
  const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : config.defaultModel;
  const effort = typeof body.effort === "string" && body.effort.trim() ? body.effort.trim() : config.effort;
  if (requestedModel !== "auto" && !config.models.includes(requestedModel)) {
    sendJson(res, 400, { error: "The selected model is not configured on the server." });
    return;
  }
  const lastUserPrompt = sanitized[sanitized.length - 1].content;
  const useWebTools = needsWebTools(lastUserPrompt);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive"
  });

  const startedAt = Date.now();
  const abortController = new AbortController();
  const onClose = () => abortController.abort();
  res.on("close", onClose);
  res.flushHeaders?.();
  const emit = (event, data) => {
    options.onEvent?.(event, data);
    if (!abortController.signal.aborted && !res.writableEnded) sendSse(res, event, data);
  };
  let finished = false;
  const finish = async (event, data) => {
    finished = true;
    try {
      const saved = await options.onFinish?.(event, data);
      emit(event, { ...data, ...saved });
    } catch {
      emit("error", { status: 503, message: "Could not save this conversation. Reload and try again." });
    }
    res.end();
  };

  try {
    if (options.started) emit("chat", options.started);
    const isAuto = requestedModel === "auto" && !supportsAutoEndpointFallback(config.baseUrl, config.keys[0]);
    if (isAuto) {
      const decision = selectAutoModelForPrompt(lastUserPrompt, pool.models, { historyLength: sanitized.length + 1 });
      pool.setActiveModel(decision.model);
      emit("meta", {
        autoSelected: decision,
        keyCount: config.keys.length
      });
    } else if (requestedModel !== "auto") {
      pool.setActiveModel(requestedModel);
    }

    const sessionMessages = [
      { role: "system", content: useWebTools ? WEB_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT },
      ...sanitized
    ];

    const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, hasReportedUsage: false };
    let rateLimit = null;
    let activeModelUsed = isAuto ? pool.getActiveModel() : requestedModel;
    let turnsUsed = 0;
    const maxWebTurns = 3;

    while (turnsUsed < maxWebTurns) {
      abortController.signal.throwIfAborted();
      turnsUsed++;
      if (activeModelUsed !== "auto") pool.setActiveModel(activeModelUsed);
      const candidate = pool.selectNextAvailable() || {
        keyIndex: pool.activeKeyIndex,
        apiKey: pool.getActiveKey() || config.keys[0],
        model: isAuto ? pool.getActiveModel() : requestedModel
      };
      let reqKeyIdx = candidate.keyIndex;
      let reqKey = candidate.apiKey;
      let reqModel = candidate.model || config.models[0];

      const payload = {
        model: reqModel,
        stream: true,
        stream_options: { include_usage: true },
        messages: prepareOutgoingMessages(sessionMessages)
      };
      if (useWebTools) payload.tools = WEB_TOOLS_DEFINITIONS;
      if (effort && effort !== "off" && effort !== "none") payload.reasoning_effort = effort;

      let upstream = null;
      let rotations = 0;
      let retries = 0;
      let lastErrText = "";
      const maxRotations = Math.max(1, pool.keys.length * pool.models.length);

      while (retries <= config.maxRetries) {
        abortController.signal.throwIfAborted();
        const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
        const signal = typeof AbortSignal.any === "function"
          ? AbortSignal.any([abortController.signal, timeoutSignal])
          : timeoutSignal;

        upstream = await fetch(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${reqKey}` },
          body: JSON.stringify(payload),
          signal
        });

        if (upstream.ok) break;

        lastErrText = (await upstream.text().catch(() => "")).slice(0, 500);
        const failure = classifyRotationFailure(upstream.status, lastErrText);
        if (failure.rotate && rotations < maxRotations) {
          const retryAfter = upstream.headers.get("retry-after");
          const headerMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
          const cooldownMs = (failure.disableKey || failure.disableModel) ? 0 : (headerMs || DEFAULT_COOLDOWN_MS);
          pool.markFailure(reqKeyIdx, reqModel, { cooldownMs, disableKey: failure.disableKey, disableModel: failure.disableModel });
          pool.setActiveModel(reqModel);
          const next = pool.selectNextAvailable();
          if (next && (next.keyIndex !== reqKeyIdx || next.model !== reqModel)) {
            rotations++;
            emit("rotation", {
              fromKey: reqKeyIdx + 1,
              toKey: next.keyIndex + 1,
              fromModel: reqModel,
              toModel: next.model,
              reason: failure.reason
            });
            reqKeyIdx = next.keyIndex;
            reqKey = next.apiKey;
            reqModel = next.model;
            payload.model = next.model;
            continue;
          }
          if (failure.disableKey) break;
        }
        retries++;
        if (retries > config.maxRetries) break;
      }

      if (!upstream || !upstream.ok) {
        await finish("error", { status: upstream?.status || 502, message: publicErrorMessage(lastErrText || `Upstream error (${upstream?.status || 502})`, config.keys) });
        return;
      }

      activeModelUsed = reqModel;
      const hdrRl = extractRateLimitInfo(upstream.headers);
      if (hdrRl) rateLimit = hdrRl;

      let replyText = "";
      let reportedUsage = null;
      const toolCallsMap = new Map();

      for await (const chunk of completionChunks(upstream)) {
        reportedUsage = chunk?.usage ?? reportedUsage;
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta || choice?.message;
        if (!delta) continue;
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
          emit("thinking", { text: delta.reasoning_content });
        }
        if (typeof delta.content === "string" && delta.content) {
          replyText += delta.content;
          emit("delta", { text: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const [pos, tc] of delta.tool_calls.entries()) {
            const idx = tc.index ?? pos;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, {
                id: tc.id || `call_${Date.now()}_${idx}`,
                type: tc.type || "function",
                function: { name: tc.function?.name || "", arguments: tc.function?.arguments || "" },
                ...(tc.thought_signature ? { thought_signature: tc.thought_signature } : {}),
                ...(tc.extra_content ? { extra_content: tc.extra_content } : {})
              });
            } else {
              const ex = toolCallsMap.get(idx);
              if (tc.id) ex.id = tc.id;
              if (tc.function?.name) ex.function.name += tc.function.name;
              if (tc.function?.arguments) ex.function.arguments += tc.function.arguments;
              if (tc.extra_content) ex.extra_content = { ...ex.extra_content, ...tc.extra_content };
            }
          }
        }
      }

      if (reportedUsage) {
        const pTok = Number(reportedUsage.prompt_tokens ?? reportedUsage.input_tokens ?? 0);
        const cTok = Number(reportedUsage.completion_tokens ?? reportedUsage.output_tokens ?? 0);
        const tTok = Number(reportedUsage.total_tokens ?? (pTok + cTok));
        if (Number.isFinite(tTok)) {
          usageTotals.hasReportedUsage = true;
          usageTotals.promptTokens += Number.isFinite(pTok) ? pTok : 0;
          usageTotals.completionTokens += Number.isFinite(cTok) ? cTok : 0;
          usageTotals.totalTokens += tTok;
        }
      }

      const toolCalls = [...toolCallsMap.entries()].sort(([a], [b]) => a - b).map(([, c]) => c).filter((c) => c.function?.name);
      if (!toolCalls.length) {
        await finish("done", {
          elapsedMs: Date.now() - startedAt,
          model: activeModelUsed,
          activeKey: reqKeyIdx + 1,
          turnsUsed,
          usage: usageTotals,
          estimatedTokens: Math.max(1, Math.ceil((lastUserPrompt.length + replyText.length) / 4)),
          rateLimit,
          poolSummary: pool.getPoolSummary()
        });
        return;
      }

      sessionMessages.push({ role: "assistant", content: replyText || null, tool_calls: toolCalls });
      for (const tc of toolCalls) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
        const result = await executeWebTool(tc.function.name, args, emit);
        sessionMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
      }
    }

    await finish("done", {
      elapsedMs: Date.now() - startedAt,
      model: activeModelUsed,
      turnsUsed,
      usage: usageTotals,
      rateLimit,
      poolSummary: pool.getPoolSummary()
    });
  } catch (err) {
    if (!abortController.signal.aborted) {
      await finish("error", { status: 500, message: publicErrorMessage(err.message, config.keys) });
    } else {
      res.end();
    }
  } finally {
    res.removeListener("close", onClose);
    if (!finished) {
      try {
        await options.onFinish?.("stopped", {});
      } catch {}
    }
  }
}

module.exports = {
  loadWebConfig,
  isPrivateOrLocalHost,
  handleHealthRequest,
  handleChatRequest
};
