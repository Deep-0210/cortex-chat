const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isGoogleApiKey,
  maskApiKey,
  splitConfigList,
  classifyRotationFailure,
  selectAutoModelForPrompt,
  RotationPool
} = require("../rotation");

test("maskApiKey masks middle characters and preserves short-key safety", () => {
  assert.equal(maskApiKey("AIzaSyDemo1234567890wxyz"), "AIza…wxyz");
  assert.equal(maskApiKey("short"), "****");
  assert.equal(maskApiKey(""), "(none)");
});

test("splitConfigList filters out empty values and template placeholders", () => {
  assert.deepEqual(
    splitConfigList("AIzaKey1, your_google_gemini_api_key_2, , AIzaKey3"),
    ["AIzaKey1", "AIzaKey3"]
  );
});

test("RotationPool rotates across 4 keys on a model before falling back to next model", () => {
  const pool = new RotationPool({
    keys: ["k1", "k2", "k3", "k4"],
    models: ["gemini-2.5-flash", "gemini-2.5-flash-lite"]
  });

  const now = 1_000_000;
  const first = pool.selectNextAvailable(now);
  assert.deepEqual([first.apiKey, first.model], ["k1", "gemini-2.5-flash"]);

  pool.markFailure(0, "gemini-2.5-flash", { cooldownMs: 30_000 }, now);
  const second = pool.selectNextAvailable(now);
  assert.deepEqual([second.apiKey, second.model], ["k2", "gemini-2.5-flash"]);

  pool.markFailure(1, "gemini-2.5-flash", { cooldownMs: 30_000 }, now);
  pool.markFailure(2, "gemini-2.5-flash", { cooldownMs: 30_000 }, now);
  pool.markFailure(3, "gemini-2.5-flash", { cooldownMs: 30_000 }, now);

  const fallback = pool.selectNextAvailable(now);
  assert.deepEqual([fallback.apiKey, fallback.model], ["k1", "gemini-2.5-flash-lite"]);
});

test("RotationPool permanently disables 401 invalid keys across all models", () => {
  const pool = new RotationPool({
    keys: ["bad-key", "good-key"],
    models: ["m1", "m2"]
  });
  const now = 1_000_000;
  pool.markFailure(0, "m1", { disableKey: true }, now);
  const next = pool.selectNextAvailable(now);
  assert.equal(next.apiKey, "good-key");
  assert.equal(pool.isPairCooling(0, "m2", now), true);
});

test("classifyRotationFailure distinguishes quota, bad key, model 404, and non-retriable 400", () => {
  assert.equal(classifyRotationFailure(429, "Quota exceeded").rotate, true);
  assert.equal(classifyRotationFailure(401, "Invalid API key").disableKey, true);
  const notFound = classifyRotationFailure(404, "This model is no longer available");
  assert.equal(notFound.rotate, true);
  assert.equal(notFound.disableModel, true);
  assert.equal(classifyRotationFailure(400, "Invalid JSON payload").rotate, false);
});

test("RotationPool skips all remaining accounts on a model marked unavailable (404)", () => {
  const pool = new RotationPool({
    keys: ["AQ.key1", "AQ.key2", "AQ.key3"],
    models: ["retired-model", "gemini-3.5-flash-lite"]
  });
  const now = 1_000_000;
  pool.markFailure(0, "retired-model", { disableModel: true }, now);
  const next = pool.selectNextAvailable(now);
  assert.deepEqual([next.apiKey, next.model], ["AQ.key1", "gemini-3.5-flash-lite"]);
});

test("selectAutoModelForPrompt routes lite, flash, and pro prompts appropriately", () => {
  const available = ["gemini-3-flash-preview", "gemini-3.5-flash-lite", "gemini-4-helium"];
  assert.equal(selectAutoModelForPrompt("hello", available).model, "gemini-3.5-flash-lite");
  assert.equal(selectAutoModelForPrompt("Edit the button color in src/app.js", available).model, "gemini-3-flash-preview");
  assert.equal(selectAutoModelForPrompt("Diagnose root cause of this race condition and refactor auth architecture", available).model, "gemini-4-helium");
  assert.equal(isGoogleApiKey("AQ.Ab8RN6TestKey"), true);
  assert.equal(isGoogleApiKey("AIzaSyTestKey"), true);
});

test("RotationPool.getPoolSummary reports ready accounts, cooling accounts, and route counts", () => {
  const pool = new RotationPool({
    keys: ["k1", "k2"],
    models: ["m1", "m2"]
  });
  const now = 1_000_000;
  assert.deepEqual(pool.getPoolSummary(now), {
    totalKeys: 2,
    readyKeys: 2,
    disabledKeys: 0,
    coolingKeys: 0,
    totalRoutes: 4,
    readyRoutes: 4,
    soonestCooldownSec: 0
  });
  pool.markFailure(0, "m1", { cooldownMs: 45_000 }, now);
  pool.markFailure(0, "m2", { cooldownMs: 45_000 }, now);
  assert.deepEqual(pool.getPoolSummary(now), {
    totalKeys: 2,
    readyKeys: 1,
    disabledKeys: 0,
    coolingKeys: 1,
    totalRoutes: 4,
    readyRoutes: 2,
    soonestCooldownSec: 45
  });
});
