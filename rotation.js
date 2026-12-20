/**
 * Multi-key and multi-model quota/rate-limit rotation pool + prompt-based auto model router.
 */

const DEFAULT_COOLDOWN_MS = 60_000;
const MODEL_OVERLOAD_COOLDOWN_MS = 2_500;
const MODEL_UNAVAILABLE_COOLDOWN_MS = 30 * 60_000;

function isGoogleApiKey(key) {
  return /^(?:AIza|AQ\.)/.test((key || "").trim());
}

function maskApiKey(key) {
  if (!key || typeof key !== "string") return "(none)";
  const trimmed = key.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function isPlaceholderKey(key) {
  if (!key || typeof key !== "string") return true;
  const trimmed = key.trim();
  return !trimmed || /^your_(?:google_gemini_)?api_key(?:_here|_\d+)?$/i.test(trimmed);
}

function splitConfigList(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter((item) => !isPlaceholderKey(item));
}

function dedupePreserveOrder(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

/**
 * Collect numbered environment keys like GEMINI_API_KEY_1..GEMINI_API_KEY_20.
 */
function collectNumberedKeys(getter, prefixes) {
  const found = [];
  for (const prefix of prefixes) {
    for (let i = 1; i <= 20; i++) {
      const val = getter(`${prefix}_${i}`);
      if (val) found.push(...splitConfigList(val));
    }
  }
  return found;
}

/**
 * Determine whether an HTTP response indicates a quota, rate-limit, auth, or model-limit failure.
 */
function classifyRotationFailure(status, bodyText = "") {
  const lower = (bodyText || "").toLowerCase();
  if (status === 401) {
    return { rotate: true, disableKey: true, disableModel: false, reason: "authentication failed (HTTP 401)" };
  }
  if (status === 429) {
    return { rotate: true, disableKey: false, disableModel: false, reason: "quota or rate limit reached (HTTP 429)" };
  }
  if (status === 403 && /(quota|rate|limit|exhausted|billing|permission|api key|key not valid)/.test(lower)) {
    const isBadKey = /(api key|key not valid|permission|billing)/.test(lower);
    return {
      rotate: true,
      disableKey: isBadKey,
      disableModel: false,
      reason: isBadKey ? "account/key rejected (HTTP 403)" : "quota reached (HTTP 403)"
    };
  }
  if (status === 404 && /(model|not found|not supported|no longer available|catalog)/.test(lower)) {
    return { rotate: true, disableKey: false, disableModel: true, reason: "model unavailable (HTTP 404)" };
  }
  if ([500, 502, 503, 504, 520, 521, 522, 524].includes(status)) {
    return { rotate: true, disableKey: false, disableModel: false, reason: `upstream busy (HTTP ${status})` };
  }
  return { rotate: false, disableKey: false, disableModel: false, reason: `HTTP ${status}` };
}

const TIER_PREFERENCES = {
  lite: [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-flash-lite-preview",
    "gemini-flash-lite-latest",
    "gemini-2.5-flash-lite"
  ],
  flash: [
    "gemini-3.6-flash",
    "gemini-helium",
    "gemini-3-flash-preview",
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-flash-latest",
    "gemini-2.5-flash"
  ],
  pro: [
    "gemini-helium",
    "gemini-4-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.1-pro-preview",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-pro-latest",
    "gemini-2.5-pro"
  ]
};

/**
 * Pick the best concrete model from availableModels for a given user prompt.
 */
function selectAutoModelForPrompt(promptText, availableModels = [], { historyLength = 1, reasoningEffort } = {}) {
  const models = dedupePreserveOrder(availableModels.filter((m) => m && m !== "auto"));
  if (!models.length) return { model: "gemini-3-flash-preview", tier: "flash", reason: "default" };

  const text = (promptText || "").trim();
  const lower = text.toLowerCase();
  const lineCount = text ? text.split(/\r?\n/).length : 1;

  const heavySignals = /\b(architect|architecture|refactor|multi[- ]?file|debug|diagnose|root cause|security|audit|vulnerab|optimize|performance|migrate|migration|race condition|deadlock|memory leak|stack ?trace|exception|design pattern|end[- ]?to[- ]?end|comprehensive|rewrite)\b/i;
  const codingSignals = /\b(file|function|class|component|route|api|test|bug|fix|edit|write|create|build|script|command|git|npm|node|python|sql|css|html|json|error|install|config)\b/i;
  const liteSignals = /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|what is|who is|explain briefly|summarize|define|translate)\b/i;

  let tier = "flash";
  let reason = "standard task";

  if (reasoningEffort === "high" || reasoningEffort === "xhigh") {
    tier = "pro";
    reason = "high reasoning effort";
  } else if (heavySignals.test(text) || text.length > 600 || lineCount > 12 || historyLength > 14) {
    tier = "pro";
    reason = text.length > 600 || lineCount > 12 ? "large or multi-line task" : "complex reasoning/engineering";
  } else if (text.length <= 120 && lineCount <= 2 && (liteSignals.test(lower) || !codingSignals.test(text))) {
    tier = "lite";
    reason = "quick/lightweight prompt";
  }

  const pickByTier = (tierName) => {
    const preferred = TIER_PREFERENCES[tierName] || [];
    for (const candidate of preferred) {
      if (models.includes(candidate)) return candidate;
    }
    if (tierName === "lite") {
      return models.find((m) => /lite/i.test(m));
    }
    if (tierName === "pro") {
      return models.find((m) => /(?:pro|helium|carbon|hydrogen|neon|3\.8)/i.test(m));
    }
    return models.find((m) => /flash/i.test(m));
  };

  const fallbackOrder = tier === "pro"
    ? ["pro", "flash", "lite"]
    : tier === "lite"
      ? ["lite", "flash", "pro"]
      : ["flash", "lite", "pro"];

  for (const candidateTier of fallbackOrder) {
    const match = pickByTier(candidateTier);
    if (match) return { model: match, tier, reason };
  }

  return { model: models[0], tier, reason };
}

class RotationPool {
  constructor({ keys = [], models = [] } = {}) {
    this.keys = dedupePreserveOrder(keys.map((k) => String(k).trim()).filter(Boolean));
    this.models = dedupePreserveOrder(models.map((m) => String(m).trim()).filter(Boolean));
    this.activeKeyIndex = 0;
    this.activeModelIndex = 0;
    this.pairCooldowns = new Map(); // `${keyIndex}:${model}` -> timestamp
    this.modelCooldowns = new Map(); // model -> timestamp (model-wide 404/unavailable)
    this.disabledKeys = new Set(); // permanently bad keys (e.g. 401)
  }

  pairKey(keyIndex, model) {
    return `${keyIndex}:${model}`;
  }

  isKeyDisabled(keyIndex) {
    return this.disabledKeys.has(keyIndex);
  }

  isPairCooling(keyIndex, model, now = Date.now()) {
    if (this.disabledKeys.has(keyIndex)) return true;
    const modelUntil = this.modelCooldowns.get(model) || 0;
    if (modelUntil > now) return true;
    const until = this.pairCooldowns.get(this.pairKey(keyIndex, model)) || 0;
    return until > now;
  }

  getActiveKey() {
    return this.keys[this.activeKeyIndex] || null;
  }

  getActiveModel() {
    return this.models[this.activeModelIndex] || null;
  }

  setActiveModel(model) {
    if (!model) return;
    const existing = this.models.indexOf(model);
    if (existing !== -1) {
      this.activeModelIndex = existing;
    } else {
      this.models.unshift(model);
      this.activeModelIndex = 0;
    }
  }

  setActiveKeyIndex(index) {
    if (index >= 0 && index < this.keys.length && !this.disabledKeys.has(index)) {
      this.activeKeyIndex = index;
      return true;
    }
    return false;
  }

  markModelOverload(model, cooldownMs = MODEL_OVERLOAD_COOLDOWN_MS, now = Date.now()) {
    if (!model) return;
    const duration = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : MODEL_OVERLOAD_COOLDOWN_MS;
    const until = Math.max(this.modelCooldowns.get(model) || 0, now + duration);
    this.modelCooldowns.set(model, until);
  }

  markFailure(keyIndex, model, { cooldownMs = DEFAULT_COOLDOWN_MS, modelCooldownMs = 0, disableKey = false, disableModel = false } = {}, now = Date.now()) {
    if (disableKey) {
      this.disabledKeys.add(keyIndex);
      return;
    }
    if (disableModel) {
      this.modelCooldowns.set(model, now + MODEL_UNAVAILABLE_COOLDOWN_MS);
      return;
    }
    if (modelCooldownMs > 0) {
      this.markModelOverload(model, modelCooldownMs, now);
      return;
    }
    const duration = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : DEFAULT_COOLDOWN_MS;
    const key = this.pairKey(keyIndex, model);
    this.pairCooldowns.set(key, Math.max(this.pairCooldowns.get(key) || 0, now + duration));
  }

  /**
   * Pick the next available (keyIndex, model) pair:
   * 1. Prefer the active model (or preferredModel) across all non-cooling keys (starting from activeKeyIndex).
   * 2. If all keys are cooling/disabled on the active model, switch to the next model starting from key #1.
   * Returns null if every (key, model) pair is currently cooling or disabled.
   */
  selectNextAvailable(now = Date.now(), allowedModels = this.models, options = {}) {
    if (!this.keys.length || !this.models.length) return null;
    const { preferredModel = null, excludedPairs = null, excludedModels = null, updateActive = true } = options;
    const preferredIdx = preferredModel ? this.models.indexOf(preferredModel) : -1;
    const startModelIndex = preferredIdx !== -1 ? preferredIdx : this.activeModelIndex;

    for (let mOffset = 0; mOffset < this.models.length; mOffset++) {
      const mIdx = (startModelIndex + mOffset) % this.models.length;
      const model = this.models[mIdx];
      if (!allowedModels.includes(model)) continue;
      if (excludedModels?.has?.(model)) continue;
      const startKey = mOffset === 0 ? this.activeKeyIndex : 0;
      for (let kOffset = 0; kOffset < this.keys.length; kOffset++) {
        const kIdx = (startKey + kOffset) % this.keys.length;
        if (excludedPairs?.has?.(this.pairKey(kIdx, model))) continue;
        if (!this.isPairCooling(kIdx, model, now)) {
          if (updateActive !== false) {
            this.activeKeyIndex = kIdx;
            this.activeModelIndex = mIdx;
          }
          return {
            keyIndex: kIdx,
            apiKey: this.keys[kIdx],
            model,
            modelIndex: mIdx
          };
        }
      }
    }
    return null;
  }

  /**
   * When all candidates are cooling, return the soonest wait in ms (or null if all keys/models are disabled).
   */
  getSoonestWaitMs(now = Date.now(), allowedModels = this.models) {
    if (!this.keys.length || !this.models.length) return null;
    let soonest = Infinity;
    for (let mIdx = 0; mIdx < this.models.length; mIdx++) {
      const model = this.models[mIdx];
      if (Array.isArray(allowedModels) && !allowedModels.includes(model)) continue;
      const modelUntil = this.modelCooldowns.get(model) || 0;
      for (let kIdx = 0; kIdx < this.keys.length; kIdx++) {
        if (this.disabledKeys.has(kIdx)) continue;
        const pairUntil = this.pairCooldowns.get(this.pairKey(kIdx, model)) || 0;
        const until = Math.max(modelUntil, pairUntil);
        const wait = Math.max(0, until - now);
        if (wait < soonest) soonest = wait;
      }
    }
    return Number.isFinite(soonest) ? soonest : null;
  }

  getStatusSnapshot(now = Date.now()) {
    return this.keys.map((key, idx) => {
      const coolingModels = [];
      for (const model of this.models) {
        const until = Math.max(this.modelCooldowns.get(model) || 0, this.pairCooldowns.get(this.pairKey(idx, model)) || 0);
        if (until > now) {
          coolingModels.push({ model, remainingSec: Math.ceil((until - now) / 1000) });
        }
      }
      return {
        index: idx,
        number: idx + 1,
        maskedKey: maskApiKey(key),
        active: idx === this.activeKeyIndex,
        disabled: this.disabledKeys.has(idx),
        coolingModels
      };
    });
  }

  getPoolSummary(now = Date.now()) {
    const totalKeys = this.keys.length;
    const totalModels = this.models.length;
    const totalRoutes = totalKeys * totalModels;
    let readyKeys = 0;
    let readyRoutes = 0;
    let disabledKeys = 0;
    let soonestCooldownMs = Infinity;

    for (let kIdx = 0; kIdx < totalKeys; kIdx++) {
      if (this.disabledKeys.has(kIdx)) {
        disabledKeys++;
        continue;
      }
      let keyHasReadyModel = false;
      for (const model of this.models) {
        const modelUntil = this.modelCooldowns.get(model) || 0;
        const pairUntil = this.pairCooldowns.get(this.pairKey(kIdx, model)) || 0;
        const until = Math.max(modelUntil, pairUntil);
        if (until > now) {
          soonestCooldownMs = Math.min(soonestCooldownMs, until - now);
        } else {
          readyRoutes++;
          keyHasReadyModel = true;
        }
      }
      if (keyHasReadyModel) readyKeys++;
    }

    return {
      totalKeys,
      readyKeys,
      disabledKeys,
      coolingKeys: Math.max(0, totalKeys - readyKeys - disabledKeys),
      totalRoutes,
      readyRoutes,
      soonestCooldownSec: Number.isFinite(soonestCooldownMs) ? Math.ceil(soonestCooldownMs / 1000) : 0
    };
  }
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  MODEL_OVERLOAD_COOLDOWN_MS,
  MODEL_UNAVAILABLE_COOLDOWN_MS,
  isGoogleApiKey,
  maskApiKey,
  isPlaceholderKey,
  splitConfigList,
  dedupePreserveOrder,
  collectNumberedKeys,
  classifyRotationFailure,
  selectAutoModelForPrompt,
  RotationPool
};
