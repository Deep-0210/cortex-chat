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

const STANDARD_EFFORTS = ["none", "low", "medium", "high"];
const ALL_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];
const DEFAULT_WEB_TIMEOUT_MS = 240000;
const MAX_WEB_TIMEOUT_MS = 260000;
// General-purpose text models verified against Gemini's model catalog.
const GOOGLE_MODELS = [
  { id: "gemini-3.5-flash-lite", description: "Fastest current Flash-Lite", minimal: true },
  { id: "gemini-3.6-flash", description: "Balanced everyday tasks", minimal: true },
  { id: "gemini-3.8-flash", description: "Coding and complex tasks" },
  { id: "gemini-helium", description: "Fast Gemini 4 reasoning", minimal: true, xhigh: true },
  { id: "gemini-4-hydrogen", description: "Advanced Gemini 4 reasoning", xhigh: true },
  { id: "gemini-4-neon", description: "Advanced reasoning · paid API tier", paidOnly: true, xhigh: true },
  { id: "gemini-4-carbon", description: "Highest-capability reasoning · paid API tier", paidOnly: true }
];
const GOOGLE_MODEL_ALIASES = {
  "gemini-4-helium": "gemini-helium",
  "gemini-3.5-flash": "gemini-3.6-flash",
  "gemini-3.7-flash": "gemini-3.8-flash",
  "gemini-4-argon": "gemini-4-carbon"
};

function isOlderGeminiModel(model) {
  const version = model.match(/^gemini-(\d+)(?:\.(\d+))?(?:-|$)/i);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2] || 0);
  return major < 3 || (major === 3 && minor < 5);
}

function canonicalModel(model, config) {
  return isGoogleGeminiEndpoint(config.baseUrl) && Object.hasOwn(GOOGLE_MODEL_ALIASES, model)
    ? GOOGLE_MODEL_ALIASES[model] : model;
}

function reasoningEfforts(model, config) {
  if (!isGoogleGeminiEndpoint(config.baseUrl)) return STANDARD_EFFORTS;
  const details = GOOGLE_MODELS.find((entry) => entry.id === model);
  if (!details) return STANDARD_EFFORTS;
  return ALL_EFFORTS.filter((effort) => effort === "minimal" ? details.minimal : effort === "xhigh" ? details.xhigh : true);
}

function applyReasoning(payload, effort, config) {
  delete payload.reasoning_effort;
  delete payload.extra_body;
  if (effort === "none") return;
  if (isGoogleGeminiEndpoint(config.baseUrl) && GOOGLE_MODELS.some((entry) => entry.id === payload.model)) {
    payload.extra_body = { google: { thinking_config: { thinking_level: effort } } };
  } else {
    payload.reasoning_effort = effort;
  }
}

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

  const google = isGoogleGeminiEndpoint(baseUrl);
  let defaultModel = env.OPENAI_MODEL || fileValues.get("OPENAI_MODEL") || (google ? "auto" : "auto:fast");
  if (google && (defaultModel.startsWith("auto:") || isOlderGeminiModel(defaultModel))) defaultModel = "auto";
  defaultModel = canonicalModel(defaultModel, { baseUrl });
  const concreteConfigured = configuredModels.filter((model) => model && model !== "auto")
    .map((model) => canonicalModel(model, { baseUrl }))
    .filter((model) => !google || !isOlderGeminiModel(model));
  const configured = dedupePreserveOrder([...(defaultModel === "auto" ? [] : [defaultModel]), ...concreteConfigured]);
  const models = google
    ? dedupePreserveOrder([...GOOGLE_MODELS.map((entry) => entry.id), ...configured])
    : (configured.length ? configured : ["gemini-3-flash-preview"]);
  const autoModels = google
    ? dedupePreserveOrder([...configured, ...GOOGLE_MODELS.filter((entry) => !entry.paidOnly).map((entry) => entry.id)])
    : models;

  const configuredEffort = env.OPENAI_EFFORT || env.REASONING_EFFORT || fileValues.get("OPENAI_EFFORT") || fileValues.get("REASONING_EFFORT") || "low";
  const effort = configuredEffort === "off" ? "none" : (ALL_EFFORTS.includes(configuredEffort) ? configuredEffort : "low");
  const timeoutMs = Number(env.WEB_CHAT_TIMEOUT_MS || fileValues.get("WEB_CHAT_TIMEOUT_MS") || env.OPENAI_TIMEOUT_MS || fileValues.get("OPENAI_TIMEOUT_MS") || DEFAULT_WEB_TIMEOUT_MS);
  const maxRetries = Number(env.MAX_RETRIES ?? fileValues.get("MAX_RETRIES") ?? 2);

  return {
    keys,
    baseUrl,
    defaultModel,
    models,
    autoModels,
    effort,
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_WEB_TIMEOUT_MS) : DEFAULT_WEB_TIMEOUT_MS,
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

async function executeWebTool(name, params, emit, signal) {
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
      const timeoutSignal = AbortSignal.timeout(10000);
      const res = await fetch(parsed.href, { signal: typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal });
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

function resolveChatSelection(body, config) {
  const requestedModel = canonicalModel(typeof body.model === "string" && body.model.trim() ? body.model.trim() : config.defaultModel, config);
  const requestedEffort = typeof body.effort === "string" && body.effort.trim() ? body.effort.trim() : config.effort;
  const effort = requestedEffort === "off" ? "none" : requestedEffort;
  if (requestedModel !== "auto" && !config.models.includes(requestedModel)) {
    return { error: "The selected model is not configured on the server." };
  }
  const eligibleModels = requestedModel === "auto" ? (config.autoModels || config.models) : [requestedModel];
  const allowedModels = eligibleModels.filter((model) => reasoningEfforts(model, config).includes(effort));
  if (!allowedModels.length) return { error: "The selected reasoning level is unavailable for this model." };
  return { requestedModel, effort, allowedModels };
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
    requestTimeoutMs: config.timeoutMs,
    autoEfforts: ALL_EFFORTS.filter((effort) => (config.autoModels || config.models).some((model) => reasoningEfforts(model, config).includes(effort))),
    models: config.models,
    modelDetails: Object.fromEntries(config.models.map((model) => [model, {
      ...(isGoogleGeminiEndpoint(config.baseUrl) ? { description: GOOGLE_MODELS.find((entry) => entry.id === model)?.description } : {}),
      efforts: reasoningEfforts(model, config)
    }])),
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
  const providerFetch = options.fetch || fetch;
  const { requestedModel, effort, allowedModels, error: selectionError } = resolveChatSelection(body, config);
  if (selectionError) {
    sendJson(res, 400, { error: selectionError });
    return;
  }
  const lastUserPrompt = sanitized[sanitized.length - 1].content;
  const useWebTools = needsWebTools(lastUserPrompt);

  if (res.destroyed || res.writableEnded) {
    await options.onFinish?.("stopped", {});
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });

  const startedAt = Date.now();
  const abortController = new AbortController();
  let disconnected = false;
  let timedOut = false;
  const onClose = () => {
    disconnected = true;
    abortController.abort();
  };
  res.on("close", onClose);
  if (res.destroyed || res.writableEnded) onClose();
  res.flushHeaders?.();
  const timeout = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, config.timeoutMs);
  const heartbeat = setInterval(() => {
    if (!disconnected && !res.writableEnded) res.write(": keep-alive\n\n");
  }, 10000);
  const emit = (event, data) => {
    options.onEvent?.(event, data);
    if (!disconnected && !res.writableEnded) sendSse(res, event, data);
  };
  let finished = false;
  const finish = async (event, data) => {
    finished = true;
    clearTimeout(timeout);
    try {
      const saved = await options.onFinish?.(event, data);
      emit(event, { ...data, ...saved });
    } catch {
      emit("error", { status: 503, message: "Could not save this conversation. Reload and try again." });
    }
    res.end();
  };

  try {
    abortController.signal.throwIfAborted();
    if (options.started) emit("chat", options.started);
    const isAuto = requestedModel === "auto" && !supportsAutoEndpointFallback(config.baseUrl, config.keys[0]);
    let activeModelUsed = requestedModel === "auto" ? allowedModels[0] : requestedModel;
    if (isAuto) {
      const decision = selectAutoModelForPrompt(lastUserPrompt, allowedModels, { historyLength: sanitized.length + 1, reasoningEffort: effort });
      activeModelUsed = decision.model;
      emit("meta", {
        autoSelected: decision,
        keyCount: config.keys.length
      });
    }

    const sessionMessages = [
      { role: "system", content: useWebTools ? WEB_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT },
      ...sanitized
    ];

    const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, hasReportedUsage: false };
    let rateLimit = null;
    let turnsUsed = 0;
    const maxWebTurns = 3;

    while (turnsUsed < maxWebTurns) {
      abortController.signal.throwIfAborted();
      turnsUsed++;
      pool.setActiveModel(activeModelUsed);
      const candidate = pool.selectNextAvailable(Date.now(), allowedModels);
      if (!candidate) {
        await finish("error", { status: 429, message: "All API routes for the selected model or reasoning level are unavailable. Try again later or choose another model." });
        return;
      }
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
      applyReasoning(payload, effort, config);
      emit("model", { model: reqModel, effort });

      let upstream = null;
      let rotations = 0;
      let retries = 0;
      let lastStatus = 502;
      let lastErrText = "";
      const maxRotations = Math.max(1, pool.keys.length * allowedModels.length);

      while (retries <= config.maxRetries) {
        abortController.signal.throwIfAborted();
        try {
          upstream = await providerFetch(`${config.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${reqKey}` },
            body: JSON.stringify(payload),
            signal: abortController.signal
          });
          if (upstream.ok) break;
          lastStatus = upstream.status;
          lastErrText = (await upstream.text()).slice(0, 500);
        } catch (error) {
          abortController.signal.throwIfAborted();
          upstream = null;
          lastStatus = 502;
          lastErrText = error.message || "Could not reach the model provider.";
        }
        let failure = classifyRotationFailure(lastStatus, lastErrText);
        if (isGoogleGeminiEndpoint(config.baseUrl)) {
          if (lastStatus === 400 && /api_key_invalid|api key not valid/i.test(lastErrText)) {
            failure = { rotate: true, disableKey: true, disableModel: false, reason: "API key rejected (HTTP 400)" };
          } else if (lastStatus === 403 && failure.disableKey && !/api_key_invalid|api key not valid|invalid api key|api key expired/i.test(lastErrText)) {
            // Model-specific permissions and billing restrictions must not disable a key for other models.
            failure = { rotate: true, disableKey: false, disableModel: false, reason: "Model access refused (HTTP 403)" };
          }
        }
        if (failure.rotate && rotations < maxRotations) {
          const retryAfter = upstream?.headers.get("retry-after");
          const headerMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
          const cooldownMs = (failure.disableKey || failure.disableModel) ? 0 : (headerMs || DEFAULT_COOLDOWN_MS);
          pool.markFailure(reqKeyIdx, reqModel, { cooldownMs, disableKey: failure.disableKey, disableModel: failure.disableModel });
          pool.setActiveModel(reqModel);
          const next = pool.selectNextAvailable(Date.now(), allowedModels);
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
            applyReasoning(payload, effort, config);
            emit("model", { model: reqModel, effort });
            continue;
          }
        }
        if (!failure.rotate || lastStatus < 500 || failure.disableKey || failure.disableModel) break;
        retries++;
        if (retries > config.maxRetries) break;
      }

      if (!upstream || !upstream.ok) {
        await finish("error", { status: lastStatus, message: publicErrorMessage(lastErrText || `Upstream error (${lastStatus})`, config.keys) });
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
          let reasoning = reportedUsage.completion_tokens_details?.reasoning_tokens ?? reportedUsage.reasoning_tokens;
          if (reasoning == null && isGoogleGeminiEndpoint(config.baseUrl) &&
            (reportedUsage.prompt_tokens ?? reportedUsage.input_tokens) != null &&
            (reportedUsage.completion_tokens ?? reportedUsage.output_tokens) != null && reportedUsage.total_tokens != null &&
            Number.isFinite(pTok) && Number.isFinite(cTok)) {
            reasoning = Math.max(0, tTok - pTok - cTok - (Number(reportedUsage.tool_use_prompt_tokens) || 0));
            usageTotals.reasoningTokensEstimated = true;
          }
          if (Number.isFinite(reasoning) && reasoning >= 0) usageTotals.reasoningTokens = (usageTotals.reasoningTokens || 0) + reasoning;
        }
      }

      const toolCalls = [...toolCallsMap.entries()].sort(([a], [b]) => a - b).map(([, c]) => c).filter((c) => c.function?.name);
      abortController.signal.throwIfAborted();
      if (!toolCalls.length) {
        await finish("done", {
          elapsedMs: Date.now() - startedAt,
          model: activeModelUsed,
          effort,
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
        abortController.signal.throwIfAborted();
        let args = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
        const result = await executeWebTool(tc.function.name, args, emit, abortController.signal);
        sessionMessages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
      }
    }

    abortController.signal.throwIfAborted();
    await finish("done", {
      elapsedMs: Date.now() - startedAt,
      model: activeModelUsed,
      effort,
      turnsUsed,
      usage: usageTotals,
      rateLimit,
      poolSummary: pool.getPoolSummary()
    });
  } catch (err) {
    if (timedOut && !disconnected) {
      await finish("error", { status: 504, message: "The model did not finish within the chat time limit. Try a lower reasoning level or a shorter prompt." });
    } else if (!disconnected) {
      await finish("error", { status: 500, message: publicErrorMessage(err.message, config.keys) });
    } else {
      res.end();
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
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
  resolveChatSelection,
  isPrivateOrLocalHost,
  handleHealthRequest,
  handleChatRequest
};
