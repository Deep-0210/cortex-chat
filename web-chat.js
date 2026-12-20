const fs = require("fs");
const path = require("path");
const { setTimeout: delay } = require("node:timers/promises");
const {
  DEFAULT_COOLDOWN_MS,
  MODEL_OVERLOAD_COOLDOWN_MS,
  isGoogleApiKey,
  splitConfigList,
  dedupePreserveOrder,
  collectNumberedKeys,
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
const DEFAULT_WEB_MAX_RETRIES = 4;
const DEFAULT_WEB_RETRY_MAX_MS = 60000;
// General-purpose text models verified against Gemini's model catalog.
const GOOGLE_MODELS = [
  { id: "gemini-3.5-flash-lite", description: "Fastest current Flash-Lite", minimal: true },
  { id: "gemini-3.6-flash", description: "Balanced everyday tasks", minimal: true },
  { id: "gemini-3.8-flash", description: "Coding and complex tasks" },
  { id: "gemini-helium", description: "Fast Gemini 4 reasoning", minimal: true, xhigh: true },
  { id: "gemini-4-hydrogen", description: "Advanced Gemini 4 reasoning", xhigh: true }
];
const GOOGLE_MODEL_ALIASES = {
  "gemini-4-helium": "gemini-helium",
  "gemini-3.5-flash": "gemini-3.6-flash",
  "gemini-3.7-flash": "gemini-3.8-flash"
};

function isExcludedGeminiModel(model) {
  if (/^(?:models\/)?gemini-4-(?:neon|carbon|argon)$/i.test(model)) return true;
  const version = model.match(/^(?:models\/)?gemini-(\d+)(?:\.(\d+))?(?:-|$)/i);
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
  if (google && (defaultModel.startsWith("auto:") || isExcludedGeminiModel(defaultModel))) defaultModel = "auto";
  defaultModel = canonicalModel(defaultModel, { baseUrl });
  const concreteConfigured = configuredModels.filter((model) => model && model !== "auto")
    .map((model) => canonicalModel(model, { baseUrl }))
    .filter((model) => !google || !isExcludedGeminiModel(model));
  const configured = dedupePreserveOrder([...(defaultModel === "auto" ? [] : [defaultModel]), ...concreteConfigured]);
  const models = google
    ? dedupePreserveOrder([...GOOGLE_MODELS.map((entry) => entry.id), ...configured])
    : (configured.length ? configured : ["gemini-3-flash-preview"]);
  const autoModels = google
    ? dedupePreserveOrder([...configured, ...GOOGLE_MODELS.map((entry) => entry.id)])
    : models;

  const configuredEffort = env.OPENAI_EFFORT || env.REASONING_EFFORT || fileValues.get("OPENAI_EFFORT") || fileValues.get("REASONING_EFFORT") || "low";
  const effort = configuredEffort === "off" ? "none" : (ALL_EFFORTS.includes(configuredEffort) ? configuredEffort : "low");
  const timeoutMs = Number(env.WEB_CHAT_TIMEOUT_MS || fileValues.get("WEB_CHAT_TIMEOUT_MS") || env.OPENAI_TIMEOUT_MS || fileValues.get("OPENAI_TIMEOUT_MS") || DEFAULT_WEB_TIMEOUT_MS);
  const maxRetriesRaw = env.MAX_RETRIES ?? fileValues.get("MAX_RETRIES");
  const maxRetries = maxRetriesRaw !== undefined && maxRetriesRaw !== "" ? Number(maxRetriesRaw) : DEFAULT_WEB_MAX_RETRIES;
  const retryMaxTimeMsRaw = env.WEB_RETRY_MAX_MS ?? fileValues.get("WEB_RETRY_MAX_MS");
  const retryMaxTimeMs = retryMaxTimeMsRaw !== undefined && retryMaxTimeMsRaw !== "" ? Number(retryMaxTimeMsRaw) : DEFAULT_WEB_RETRY_MAX_MS;

  const fallbackBaseUrl = (env.FALLBACK_BASE_URL || fileValues.get("FALLBACK_BASE_URL") || "").trim().replace(/\/+$/, "");
  let fallbackKeys = dedupePreserveOrder([
    ...splitConfigList(env.FALLBACK_API_KEYS || fileValues.get("FALLBACK_API_KEYS") || ""),
    ...splitConfigList(env.FALLBACK_API_KEY || fileValues.get("FALLBACK_API_KEY") || ""),
    ...collectNumberedKeys((name) => env[name] ?? fileValues.get(name), ["FALLBACK_API_KEY"])
  ]);
  if (fallbackBaseUrl && !fallbackKeys.length && google) {
    const nonGoogleKeys = (envKeys.length ? envKeys : fileKeys).filter((k) => !isGoogleApiKey(k));
    fallbackKeys = dedupePreserveOrder(nonGoogleKeys);
  }
  const fallbackGoogle = isGoogleGeminiEndpoint(fallbackBaseUrl);
  const rawFallbackModels = dedupePreserveOrder([
    ...splitConfigList(env.FALLBACK_MODEL || fileValues.get("FALLBACK_MODEL") || ""),
    ...splitConfigList(env.FALLBACK_MODELS || fileValues.get("FALLBACK_MODELS") || "")
  ])
    .map((m) => canonicalModel(m, { baseUrl: fallbackBaseUrl }))
    .filter((m) => !fallbackGoogle || !isExcludedGeminiModel(m));
  const fallbackModels = rawFallbackModels.length
    ? rawFallbackModels
    : (fallbackBaseUrl && supportsAutoEndpointFallback(fallbackBaseUrl, fallbackKeys[0]) ? ["auto:fast"] : []);
  const fallback = fallbackBaseUrl && fallbackKeys.length && fallbackModels.length
    ? { baseUrl: fallbackBaseUrl, keys: fallbackKeys, models: fallbackModels }
    : null;

  return {
    keys,
    baseUrl,
    defaultModel,
    models,
    autoModels,
    effort,
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_WEB_TIMEOUT_MS) : DEFAULT_WEB_TIMEOUT_MS,
    maxRetries: Number.isSafeInteger(maxRetries) && maxRetries >= 0 ? maxRetries : DEFAULT_WEB_MAX_RETRIES,
    retryMaxTimeMs: Number.isSafeInteger(retryMaxTimeMs) && retryMaxTimeMs > 0 ? retryMaxTimeMs : DEFAULT_WEB_RETRY_MAX_MS,
    fallback
  };
}

let cachedPoolKey = "";
let cachedPool = null;
const cachedFallbackPools = new Map();

function getSharedPool(config) {
  const signature = `${config.baseUrl}::${config.keys.join("|")}::${config.models.join("|")}`;
  if (!cachedPool || cachedPoolKey !== signature) {
    cachedPoolKey = signature;
    cachedPool = new RotationPool({ keys: config.keys, models: config.models });
  }
  return cachedPool;
}

function getSharedFallbackPool(fallback) {
  if (!fallback) return null;
  const signature = `${fallback.baseUrl}::${fallback.keys.join("|")}::${fallback.models.join("|")}`;
  if (!cachedFallbackPools.has(signature)) {
    cachedFallbackPools.set(signature, new RotationPool({ keys: fallback.keys, models: fallback.models }));
  }
  return cachedFallbackPools.get(signature);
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

let cachedPRetry = null;
async function loadPRetry() {
  if (!cachedPRetry) cachedPRetry = import("p-retry");
  return cachedPRetry;
}

class ProviderError extends Error {
  constructor({
    status = 502,
    code,
    providerStatus,
    message = "Request failed.",
    retryAfterMs = 0,
    model,
    retryable = false,
    rotate = false,
    disableKey = false,
    disableModel = false,
    modelOverload = false,
    dailyQuota = false,
    cooldownExceeded = false,
    reason = ""
  } = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    this.providerStatus = providerStatus;
    this.retryAfterMs = retryAfterMs;
    this.model = model;
    this.retryable = retryable;
    this.rotate = rotate;
    this.disableKey = disableKey;
    this.disableModel = disableModel;
    this.modelOverload = modelOverload;
    this.dailyQuota = dailyQuota;
    this.cooldownExceeded = cooldownExceeded;
    this.reason = reason;
  }
}

function parseRetryAfterMs(header, now = Date.now()) {
  if (header == null || header === "") return 0;
  const trimmed = String(header).trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? Math.max(0, parsedDate - now) : 0;
}

function parseDurationMs(value) {
  if (typeof value !== "string") return 0;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s)$/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  return match[2].toLowerCase() === "ms" ? Math.ceil(amount) : Math.ceil(amount * 1000);
}

function extractErrorObject(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = extractErrorObject(item);
      if (found) return found;
    }
    return null;
  }
  if (parsed.error && typeof parsed.error === "object") return parsed.error;
  if (typeof parsed.message === "string" && (parsed.code !== undefined || parsed.status !== undefined)) return parsed;
  return null;
}

function extractProviderError(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return { message: "", code: undefined, providerStatus: undefined, retryDelayMs: 0 };
  try {
    const parsed = JSON.parse(text);
    const errObj = extractErrorObject(parsed);
    if (errObj) {
      let retryDelayMs = 0;
      if (Array.isArray(errObj.details)) {
        for (const detail of errObj.details) {
          if (detail?.retryDelay) retryDelayMs = Math.max(retryDelayMs, parseDurationMs(detail.retryDelay));
        }
      }
      return {
        code: typeof errObj.code === "number" || typeof errObj.code === "string" ? errObj.code : undefined,
        providerStatus: typeof errObj.status === "string" ? errObj.status : undefined,
        message: typeof errObj.message === "string" ? errObj.message : text,
        retryDelayMs
      };
    }
  } catch {}
  return { message: text, code: undefined, providerStatus: undefined, retryDelayMs: 0 };
}

function normalizeProviderError({ status, rawText = "", headers = null, error = null, config = { keys: [], baseUrl: "" }, model = "", now = Date.now() } = {}) {
  if (error instanceof ProviderError) {
    if (model && !error.model) error.model = model;
    return error;
  }
  const keys = config?.keys || [];
  if (error && status == null && !rawText) {
    const sanitized = publicErrorMessage(error.message || "Could not reach the model provider.", keys);
    return new ProviderError({
      status: Number(error.status) || 502,
      code: error.code || "NETWORK_ERROR",
      message: sanitized,
      model,
      retryable: true,
      rotate: true,
      reason: "Connection failed"
    });
  }

  const extracted = extractProviderError(rawText);
  const numericCode = Number(extracted.code);
  const effectiveStatus = Number(status || (Number.isFinite(numericCode) ? numericCode : 0)) || 502;
  const headerWait = parseRetryAfterMs(headers?.get?.("retry-after"), now);
  const retryAfterMs = Math.max(headerWait, extracted.retryDelayMs || 0);
  const messageSource = extracted.message || rawText || `Upstream error (${effectiveStatus})`;
  const sanitizedMsg = publicErrorMessage(messageSource, keys);
  const lower = messageSource.toLowerCase();
  const providerStatus = extracted.providerStatus || (effectiveStatus === 503 ? "UNAVAILABLE" : undefined);
  const isGoogle = isGoogleGeminiEndpoint(config?.baseUrl || "");

  if (effectiveStatus === 503 || providerStatus === "UNAVAILABLE") {
    return new ProviderError({
      status: 503,
      code: extracted.code ?? 503,
      providerStatus: providerStatus || "UNAVAILABLE",
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: true,
      rotate: true,
      modelOverload: true,
      reason: "Model temporarily overloaded (HTTP 503)"
    });
  }

  if ([408, 500, 502, 504, 520, 521, 522, 524].includes(effectiveStatus)) {
    return new ProviderError({
      status: effectiveStatus,
      code: extracted.code ?? effectiveStatus,
      providerStatus,
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: true,
      rotate: true,
      reason: `Upstream busy (HTTP ${effectiveStatus})`
    });
  }

  if (effectiveStatus === 429) {
    const dailyQuota = /per\s*day|daily|free_tier|exceeded your current quota|plan and billing|quota.*exhausted/.test(lower);
    return new ProviderError({
      status: 429,
      code: extracted.code ?? 429,
      providerStatus: providerStatus || "RESOURCE_EXHAUSTED",
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: !dailyQuota,
      rotate: true,
      dailyQuota,
      reason: dailyQuota ? "Daily quota exhausted (HTTP 429)" : "Quota or rate limit reached (HTTP 429)"
    });
  }

  if (effectiveStatus === 401) {
    return new ProviderError({
      status: 401,
      code: extracted.code ?? 401,
      providerStatus,
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: false,
      rotate: true,
      disableKey: true,
      reason: "Authentication failed (HTTP 401)"
    });
  }

  if (effectiveStatus === 400 && isGoogle && /api_key_invalid|api key not valid/.test(lower)) {
    return new ProviderError({
      status: 400,
      code: extracted.code ?? 400,
      providerStatus,
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: false,
      rotate: true,
      disableKey: true,
      reason: "API key rejected (HTTP 400)"
    });
  }

  if (effectiveStatus === 403) {
    if (isGoogle && /api_key_invalid|api key not valid|invalid api key|api key expired/.test(lower)) {
      return new ProviderError({
        status: 403,
        code: extracted.code ?? 403,
        providerStatus,
        message: sanitizedMsg,
        retryAfterMs,
        model,
        retryable: false,
        rotate: true,
        disableKey: true,
        reason: "API key rejected (HTTP 403)"
      });
    }
    if (isGoogle || /(quota|rate|limit|exhausted|billing|permission|api key|key not valid)/.test(lower)) {
      const disableKey = !isGoogle && /(api key|key not valid|permission|billing)/.test(lower);
      return new ProviderError({
        status: 403,
        code: extracted.code ?? 403,
        providerStatus,
        message: sanitizedMsg,
        retryAfterMs,
        model,
        retryable: false,
        rotate: true,
        disableKey,
        reason: isGoogle ? "Model access refused (HTTP 403)" : "Access or quota refused (HTTP 403)"
      });
    }
    return new ProviderError({
      status: 403,
      code: extracted.code ?? 403,
      providerStatus,
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: false,
      rotate: false,
      reason: "HTTP 403"
    });
  }

  if (effectiveStatus === 404 && /(model|not found|not supported|no longer available|catalog)/.test(lower)) {
    return new ProviderError({
      status: 404,
      code: extracted.code ?? 404,
      providerStatus,
      message: sanitizedMsg,
      retryAfterMs,
      model,
      retryable: false,
      rotate: true,
      disableModel: true,
      reason: "Model unavailable (HTTP 404)"
    });
  }

  return new ProviderError({
    status: effectiveStatus,
    code: extracted.code ?? effectiveStatus,
    providerStatus,
    message: sanitizedMsg,
    retryAfterMs,
    model,
    retryable: false,
    rotate: false,
    reason: `HTTP ${effectiveStatus}`
  });
}

function formatTerminalError(error, { requestedModel, config } = {}) {
  const keys = config?.keys || [];
  const isGoogle = isGoogleGeminiEndpoint(config?.baseUrl || "");
  if (error?.modelOverload || error?.status === 503 || error?.providerStatus === "UNAVAILABLE") {
    if (isGoogle) {
      return requestedModel === "auto"
        ? "Gemini is experiencing high demand. Please try again shortly."
        : "Gemini is experiencing high demand. Please try again shortly or select Auto.";
    }
    return requestedModel === "auto"
      ? "The model provider is experiencing high demand. Please try again shortly."
      : "The selected model is experiencing high demand. Please try again shortly or select Auto.";
  }
  if (error?.dailyQuota) {
    return "API quota for the selected model is exhausted. Please try again later or select another model.";
  }
  if (error?.status === 429 && error?.cooldownExceeded) {
    return "Rate limit reached and the required wait exceeds the request timeout. Please try again shortly.";
  }
  return publicErrorMessage(error?.message || `Upstream error (${error?.status || 502})`, keys);
}

function logDiagnostic(options, level, event, details = {}) {
  const logger = options?.logger || (process.env.VERCEL ? console : null);
  if (!logger) return;
  const fn = typeof logger[level] === "function" ? logger[level].bind(logger) : logger.log?.bind(logger);
  if (!fn) return;
  const sanitized = { event, ...details };
  fn(`[cortex-web] ${JSON.stringify(sanitized)}`);
}

function isMeaningfulChunk(chunk) {
  const choice = chunk?.choices?.[0];
  if (!choice) return false;
  if (choice.finish_reason != null) return true;
  const delta = choice.delta || choice.message;
  if (!delta) return false;
  if (typeof delta.content === "string" && delta.content.length > 0) return true;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true;
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  return false;
}

async function* completionChunks(response, context = {}) {
  const contentType = response.headers.get("content-type") || "";
  const now = context.now || Date.now;
  if (/\b(?:json|\w+\+json)\b/i.test(contentType)) {
    const rawText = await response.text();
    let body;
    try {
      body = rawText ? JSON.parse(rawText) : null;
    } catch {
      throw new ProviderError({
        status: 502,
        message: "API response returned invalid JSON.",
        model: context.model,
        retryable: true,
        rotate: true,
        reason: "Invalid JSON response"
      });
    }
    if (extractErrorObject(body)) {
      throw normalizeProviderError({
        status: response.status >= 400 ? response.status : undefined,
        rawText,
        headers: response.headers,
        config: context.config,
        model: context.model,
        now: now()
      });
    }
    if (!body?.choices?.[0]?.message) {
      throw new ProviderError({
        status: 502,
        message: "API response did not contain a chat message.",
        model: context.model,
        retryable: true,
        rotate: true,
        reason: "Missing chat message in response"
      });
    }
    yield body;
    return;
  }
  if (!response.body) {
    throw new ProviderError({
      status: 502,
      message: "API response did not contain a body.",
      model: context.model,
      retryable: true,
      rotate: true,
      reason: "Empty response body"
    });
  }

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
        if (extractErrorObject(chunk)) {
          throw normalizeProviderError({
            rawText: event,
            headers: response.headers,
            config: context.config,
            model: context.model,
            now: now()
          });
        }
        if (chunk?.choices?.[0]?.finish_reason) finished = true;
        yield chunk;
      }
      if (done) break;
    }
    if (!finished) {
      throw new ProviderError({
        status: 502,
        message: "Provider closed the stream before finishing the reply.",
        model: context.model,
        retryable: true,
        rotate: true,
        reason: "Upstream stream closed prematurely"
      });
    }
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

function publicErrorMessage(message, keys = []) {
  let text = String(message || "Request failed.");
  try {
    const parsed = JSON.parse(text);
    const errObj = extractErrorObject(parsed);
    if (errObj?.message) text = String(errObj.message);
    else if (parsed?.message) text = String(parsed.message);
  } catch {}
  for (const key of keys) {
    if (key) text = text.split(key).join("[redacted]");
  }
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

function compatibleEffortForProvider(effort, model, providerConfig) {
  const efforts = reasoningEfforts(model, providerConfig);
  if (efforts.includes(effort)) return effort;
  if (effort === "xhigh" && efforts.includes("high")) return "high";
  if (effort === "minimal" && efforts.includes("low")) return "low";
  return efforts.includes("none") ? "none" : efforts[0] || "low";
}

function shouldTriggerFallbackProvider(error) {
  if (!error) return false;
  if (error.modelOverload || error.dailyQuota || error.cooldownExceeded) return true;
  return [408, 429, 500, 502, 503, 504, 520, 521, 522, 524].includes(error.status);
}

async function establishProviderStream({
  providerConfig,
  pool,
  allowedModels,
  preferredModel,
  effort,
  sessionMessages,
  useWebTools,
  maxRetries,
  retryMaxTimeMs,
  overloadCooldownMs,
  requestDeadlineAt,
  abortController,
  providerFetch,
  emit,
  nowFn,
  waitSleep,
  pRetry,
  AbortError,
  retryOptions,
  allKeys,
  options
}) {
  const remainingRequestTimeMs = Math.max(1, requestDeadlineAt - nowFn());
  const maxRetryTime = Math.min(retryMaxTimeMs, retryOptions?.maxRetryTime ?? remainingRequestTimeMs);
  const retryDeadlineAt = nowFn() + maxRetryTime;
  const maxAttemptsPerTurn = Math.max(1, pool.keys.length * allowedModels.length) + maxRetries;
  let totalAttempts = 0;
  let currentPreferredModel = preferredModel;
  const errorConfig = { ...providerConfig, keys: allKeys };

  const established = await pRetry(async () => {
    const roundAttemptedPairs = new Set();
    const roundExcludedModels = new Set();
    let lastRoundError = null;

    let candidate = pool.selectNextAvailable(nowFn(), allowedModels, {
      preferredModel: currentPreferredModel,
      excludedPairs: roundAttemptedPairs,
      excludedModels: roundExcludedModels,
      updateActive: false
    });

    if (!candidate) {
      const now = nowFn();
      const waitMs = pool.getSoonestWaitMs(now, allowedModels);
      if (waitMs === null) {
        throw new AbortError(new ProviderError({
          status: 401,
          message: "All API keys or models for this selection are unavailable.",
          retryable: false,
          rotate: false
        }));
      }
      const remainingBudgetMs = Math.min(Math.max(0, retryDeadlineAt - now), Math.max(0, requestDeadlineAt - now));
      if (waitMs > remainingBudgetMs) {
        throw new AbortError(new ProviderError({
          status: 429,
          message: "All API routes for the selected model or reasoning level are cooling down. Please try again shortly or choose another model.",
          retryable: false,
          rotate: false,
          cooldownExceeded: true
        }));
      }
      if (waitMs > 0) {
        await waitSleep(waitMs, abortController.signal);
      }
      candidate = pool.selectNextAvailable(nowFn(), allowedModels, {
        preferredModel: currentPreferredModel,
        excludedPairs: roundAttemptedPairs,
        excludedModels: roundExcludedModels,
        updateActive: false
      });
      if (!candidate) {
        throw new AbortError(new ProviderError({
          status: 429,
          message: "All API routes for the selected model or reasoning level are unavailable. Try again later or choose another model.",
          retryable: false,
          rotate: false
        }));
      }
    }

    while (candidate && totalAttempts < maxAttemptsPerTurn) {
      abortController.signal.throwIfAborted();
      totalAttempts++;
      const reqKeyIdx = candidate.keyIndex;
      const reqKey = candidate.apiKey;
      const reqModel = candidate.model || allowedModels[0];
      roundAttemptedPairs.add(pool.pairKey(reqKeyIdx, reqModel));
      currentPreferredModel = reqModel;

      const payload = {
        model: reqModel,
        stream: true,
        stream_options: { include_usage: true },
        messages: prepareOutgoingMessages(sessionMessages)
      };
      if (useWebTools) payload.tools = WEB_TOOLS_DEFINITIONS;
      applyReasoning(payload, effort, providerConfig);
      emit("model", { model: reqModel, effort });

      let upstream = null;
      let iterator = null;
      const bufferedChunks = [];
      try {
        upstream = await providerFetch(`${providerConfig.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${reqKey}` },
          body: JSON.stringify(payload),
          signal: abortController.signal
        });
        if (!upstream.ok) {
          const rawText = (await upstream.text()).slice(0, 2000);
          throw normalizeProviderError({
            status: upstream.status,
            rawText,
            headers: upstream.headers,
            config: errorConfig,
            model: reqModel,
            now: nowFn()
          });
        }

        iterator = completionChunks(upstream, {
          config: errorConfig,
          model: reqModel,
          headers: upstream.headers,
          now: nowFn
        });
        while (true) {
          const step = await iterator.next();
          if (step.done) break;
          bufferedChunks.push(step.value);
          if (isMeaningfulChunk(step.value)) break;
        }

        return { upstream, iterator, bufferedChunks, reqKeyIdx, reqModel, totalAttempts };
      } catch (rawErr) {
        if (iterator) await iterator.return?.().catch(() => {});
        else await upstream?.body?.cancel?.().catch(() => {});
        if (abortController.signal.aborted) throw rawErr;

        const err = normalizeProviderError({
          error: rawErr,
          config: errorConfig,
          model: reqModel,
          now: nowFn()
        });
        lastRoundError = err;

        if (err.disableKey) {
          pool.markFailure(reqKeyIdx, reqModel, { disableKey: true }, nowFn());
        } else if (err.disableModel) {
          pool.markFailure(reqKeyIdx, reqModel, { disableModel: true }, nowFn());
          roundExcludedModels.add(reqModel);
        } else if (err.modelOverload) {
          const modelCooldownMs = Math.max(overloadCooldownMs, err.retryAfterMs || 0);
          pool.markModelOverload(reqModel, modelCooldownMs, nowFn());
          roundExcludedModels.add(reqModel);
        } else if (err.rotate) {
          const cooldownMs = err.retryAfterMs || (err.retryable ? overloadCooldownMs : DEFAULT_COOLDOWN_MS);
          pool.markFailure(reqKeyIdx, reqModel, { cooldownMs }, nowFn());
        }

        logDiagnostic(options, "warn", "provider_attempt_failed", {
          attempt: totalAttempts,
          model: reqModel,
          status: err.status,
          providerStatus: err.providerStatus,
          reason: err.reason
        });

        if (!err.rotate) throw new AbortError(err);
        if (totalAttempts >= maxAttemptsPerTurn) break;

        const next = pool.selectNextAvailable(nowFn(), allowedModels, {
          preferredModel: currentPreferredModel,
          excludedPairs: roundAttemptedPairs,
          excludedModels: roundExcludedModels,
          updateActive: false
        });
        if (!next) break;

        emit("rotation", {
          fromKey: reqKeyIdx + 1,
          toKey: next.keyIndex + 1,
          fromModel: reqModel,
          toModel: next.model,
          reason: err.reason
        });
        logDiagnostic(options, "info", "route_rotated", {
          fromModel: reqModel,
          toModel: next.model,
          reason: err.reason
        });
        candidate = next;
      }
    }

    if (!lastRoundError) {
      throw new AbortError(new ProviderError({
        status: 429,
        message: "All API routes for the selected model or reasoning level are unavailable.",
        retryable: false,
        rotate: false
      }));
    }
    if (!lastRoundError.retryable) throw new AbortError(lastRoundError);
    throw lastRoundError;
  }, {
    retries: maxRetries,
    factor: 2,
    minTimeout: 1000,
    maxTimeout: 8000,
    randomize: true,
    ...retryOptions,
    maxRetryTime,
    signal: abortController.signal,
    shouldRetry: ({ error }) => Boolean(error?.retryable) && totalAttempts < maxAttemptsPerTurn && !abortController.signal.aborted,
    onFailedAttempt: ({ error, attemptNumber, retriesLeft }) => {
      if (abortController.signal.aborted) return;
      if (!error?.retryable || retriesLeft <= 0 || totalAttempts >= maxAttemptsPerTurn) return;
      const now = nowFn();
      const remainingBudgetMs = Math.min(Math.max(0, retryDeadlineAt - now), Math.max(0, requestDeadlineAt - now));
      if (remainingBudgetMs <= 0) return;
      const soonestWaitMs = pool.getSoonestWaitMs(now, allowedModels);
      if (soonestWaitMs === null || soonestWaitMs > remainingBudgetMs) {
        throw new ProviderError({
          status: error.status || 503,
          code: error.code,
          providerStatus: error.providerStatus,
          message: error.message,
          model: error.model,
          modelOverload: error.modelOverload,
          dailyQuota: error.dailyQuota,
          cooldownExceeded: soonestWaitMs !== null && soonestWaitMs > remainingBudgetMs,
          retryable: false,
          rotate: false,
          reason: error.reason
        });
      }
      const minBackoff = retryOptions?.minTimeout ?? 1000;
      const factor = retryOptions?.factor ?? 2;
      const maxTimeout = retryOptions?.maxTimeout ?? 8000;
      const scheduledDelayMs = Math.min(maxTimeout, Math.round(minBackoff * (factor ** (attemptNumber - 1))));
      const waitMs = Math.max(soonestWaitMs, scheduledDelayMs);
      emit("retry", {
        attempt: attemptNumber + 1,
        maxAttempts: maxRetries + 1,
        model: error.model || currentPreferredModel,
        status: error.status,
        ...(error.providerStatus ? { code: error.providerStatus } : error.code ? { code: error.code } : {}),
        reason: error.reason || error.message,
        waitMs
      });
      logDiagnostic(options, "warn", "chat_retry_scheduled", {
        attempt: attemptNumber + 1,
        model: error.model || currentPreferredModel,
        status: error.status,
        providerStatus: error.providerStatus,
        waitMs
      });
    }
  });

  return established;
}

function handleHealthRequest(_req, res, options = {}) {
  const config = options.config || loadWebConfig(options.env || process.env);
  const pool = options.pool || getSharedPool(config);
  sendJson(res, 200, {
    ok: true,
    configured: config.keys.length > 0,
    fallbackConfigured: Boolean(config.fallback),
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
  const fallbackPool = options.fallbackPool || getSharedFallbackPool(config.fallback);
  const allRedactedKeys = dedupePreserveOrder([...config.keys, ...(config.fallback?.keys || [])]);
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

  const nowFn = options.now || Date.now;
  const startedAt = nowFn();
  const requestDeadlineAt = startedAt + config.timeoutMs;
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
    if (!disconnected && !res.writableEnded) {
      res.write(": keep-alive\n\n");
      options.onHeartbeat?.();
    }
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
    const { default: pRetry, AbortError } = await loadPRetry();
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
    const overloadCooldownMs = Number.isFinite(options.overloadCooldownMs) ? options.overloadCooldownMs : MODEL_OVERLOAD_COOLDOWN_MS;
    const waitSleep = options.wait || ((ms, signal) => delay(ms, undefined, { signal }));
    const retryMaxTimeMs = config.retryMaxTimeMs ?? DEFAULT_WEB_RETRY_MAX_MS;
    let usingFallback = false;
    let activeEffort = effort;

    while (turnsUsed < maxWebTurns) {
      abortController.signal.throwIfAborted();
      turnsUsed++;

      const activeProviderConfig = usingFallback && config.fallback ? config.fallback : config;
      const activePool = usingFallback && fallbackPool ? fallbackPool : pool;
      const activeAllowedModels = usingFallback && config.fallback ? config.fallback.models : allowedModels;

      let established;
      try {
        established = await establishProviderStream({
          providerConfig: activeProviderConfig,
          pool: activePool,
          allowedModels: activeAllowedModels,
          preferredModel: activeModelUsed,
          effort: activeEffort,
          sessionMessages,
          useWebTools,
          maxRetries: config.maxRetries,
          retryMaxTimeMs,
          overloadCooldownMs,
          requestDeadlineAt,
          abortController,
          providerFetch,
          emit,
          nowFn,
          waitSleep,
          pRetry,
          AbortError,
          retryOptions: options.retryOptions,
          allKeys: allRedactedKeys,
          options
        });
      } catch (retryErr) {
        if (abortController.signal.aborted) throw retryErr;
        const terminal = retryErr instanceof AbortError ? (retryErr.originalError || retryErr) : retryErr;

        if (!usingFallback && config.fallback && fallbackPool && shouldTriggerFallbackProvider(terminal)) {
          const fallbackModel = config.fallback.models[0];
          const fallbackEffort = compatibleEffortForProvider(effort, fallbackModel, config.fallback);
          emit("rotation", {
            fromKey: 1,
            toKey: 1,
            fromModel: terminal?.model || activeModelUsed,
            toModel: fallbackModel,
            reason: "Primary provider unavailable · switching to fallback provider"
          });
          logDiagnostic(options, "warn", "fallback_provider_activated", {
            fromModel: terminal?.model || activeModelUsed,
            toModel: fallbackModel,
            status: terminal?.status,
            providerStatus: terminal?.providerStatus
          });
          try {
            established = await establishProviderStream({
              providerConfig: config.fallback,
              pool: fallbackPool,
              allowedModels: config.fallback.models,
              preferredModel: fallbackModel,
              effort: fallbackEffort,
              sessionMessages,
              useWebTools,
              maxRetries: config.maxRetries,
              retryMaxTimeMs,
              overloadCooldownMs,
              requestDeadlineAt,
              abortController,
              providerFetch,
              emit,
              nowFn,
              waitSleep,
              pRetry,
              AbortError,
              retryOptions: options.retryOptions,
              allKeys: allRedactedKeys,
              options
            });
            usingFallback = true;
            activeEffort = fallbackEffort;
          } catch (fallbackErr) {
            if (abortController.signal.aborted) throw fallbackErr;
            const fbTerminal = fallbackErr instanceof AbortError ? (fallbackErr.originalError || fallbackErr) : fallbackErr;
            const finalMessage = formatTerminalError(fbTerminal, { requestedModel, config: { ...config.fallback, keys: allRedactedKeys } });
            logDiagnostic(options, "error", "chat_failed", {
              model: fbTerminal?.model || fallbackModel,
              status: fbTerminal?.status || 502,
              providerStatus: fbTerminal?.providerStatus
            });
            await finish("error", {
              status: fbTerminal?.status || 502,
              ...(fbTerminal?.providerStatus ? { providerStatus: fbTerminal.providerStatus } : {}),
              message: finalMessage
            });
            return;
          }
        } else {
          const finalMessage = formatTerminalError(terminal, { requestedModel, config: { ...activeProviderConfig, keys: allRedactedKeys } });
          logDiagnostic(options, "error", "chat_failed", {
            model: terminal?.model || activeModelUsed,
            status: terminal?.status || 502,
            providerStatus: terminal?.providerStatus
          });
          await finish("error", {
            status: terminal?.status || 502,
            ...(terminal?.providerStatus ? { providerStatus: terminal.providerStatus } : {}),
            message: finalMessage
          });
          return;
        }
      }

      const { upstream, iterator, bufferedChunks, reqKeyIdx, reqModel } = established;
      activeModelUsed = reqModel;
      const hdrRl = extractRateLimitInfo(upstream.headers);
      if (hdrRl) rateLimit = hdrRl;

      let replyText = "";
      let reportedUsage = null;
      const toolCallsMap = new Map();

      const processChunk = (chunk) => {
        reportedUsage = chunk?.usage ?? reportedUsage;
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta || choice?.message;
        if (!delta) return;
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
      };

      try {
        for (const chunk of bufferedChunks) processChunk(chunk);
        for await (const chunk of iterator) processChunk(chunk);
      } finally {
        await iterator.return?.().catch(() => {});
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
          if (reasoning == null && isGoogleGeminiEndpoint(usingFallback && config.fallback ? config.fallback.baseUrl : config.baseUrl) &&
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
      const donePool = usingFallback && fallbackPool ? fallbackPool : pool;
      if (!toolCalls.length) {
        logDiagnostic(options, "info", "chat_completed", {
          model: activeModelUsed,
          effort: activeEffort,
          turnsUsed,
          elapsedMs: nowFn() - startedAt
        });
        await finish("done", {
          elapsedMs: nowFn() - startedAt,
          model: activeModelUsed,
          effort: activeEffort,
          activeKey: reqKeyIdx + 1,
          turnsUsed,
          usage: usageTotals,
          estimatedTokens: Math.max(1, Math.ceil((lastUserPrompt.length + replyText.length) / 4)),
          rateLimit,
          poolSummary: donePool.getPoolSummary()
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
    const donePool = usingFallback && fallbackPool ? fallbackPool : pool;
    logDiagnostic(options, "info", "chat_completed", {
      model: activeModelUsed,
      effort: activeEffort,
      turnsUsed,
      elapsedMs: nowFn() - startedAt
    });
    await finish("done", {
      elapsedMs: nowFn() - startedAt,
      model: activeModelUsed,
      effort: activeEffort,
      turnsUsed,
      usage: usageTotals,
      rateLimit,
      poolSummary: donePool.getPoolSummary()
    });
  } catch (err) {
    if (timedOut && !disconnected) {
      logDiagnostic(options, "warn", "chat_timed_out", { elapsedMs: nowFn() - startedAt });
      await finish("error", { status: 504, message: "The model did not finish within the chat time limit. Try a lower reasoning level or a shorter prompt." });
    } else if (!disconnected) {
      logDiagnostic(options, "error", "chat_stream_error", { status: err.status || 500 });
      await finish("error", {
        status: err.status || 500,
        ...(err.providerStatus ? { providerStatus: err.providerStatus } : {}),
        message: publicErrorMessage(err.message, allRedactedKeys)
      });
    } else {
      logDiagnostic(options, "info", "chat_disconnected", { elapsedMs: nowFn() - startedAt });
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
  parseRetryAfterMs,
  normalizeProviderError,
  publicErrorMessage,
  handleHealthRequest,
  handleChatRequest
};
