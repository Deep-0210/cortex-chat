# Development plan — Gemini API overload recovery

## Objective

Make Cortex Chat recover from temporary Gemini provider failures such as `HTTP 503 UNAVAILABLE` during high demand. A successful recovery should produce one streamed response, retain the conversation in MongoDB, and show the user which model is being used. When capacity remains unavailable, the user should receive an understandable error and be able to regenerate the response.

Google recommends increasing retry delays with random jitter, restricting retries to transient failures, and setting a maximum retry count. [Gemini troubleshooting guide](https://ai.google.dev/gemini-api/docs/troubleshooting)

## Current implementation

| File | Responsibility |
| --- | --- |
| `web-chat.js` | Builds the Gemini request, opens the upstream stream, rotates keys and models, parses provider responses, and emits SSE events. |
| `rotation.js` | Tracks available API keys, per-key/model cooldowns, model-wide cooldowns, and automatic model selection. Also used by the terminal CLI. |
| `web-conversations.js` | Creates and finalizes assistant messages, saves generation progress, and manages MongoDB generation leases. |
| `app/components/chat-stream.js` | Reads SSE events, handles cancellation, and enforces browser-side connection deadlines. |
| `app/components/chat-workspace.jsx` | Displays connection, model, reasoning, generation, and error states. |
| `pages/api/chat.js` | Exposes the chat API with a 300-second Vercel function limit. |

The current provider loop rotates routes for 503 responses immediately and applies a cooldown to each key/model pair. A capacity issue affecting a model can therefore cause several requests to the same overloaded model in quick succession. The error formatter also expects a JSON object, while Gemini may return an array containing an error object.

Keep the existing five-model Gemini catalog, the selected reasoning level, the current conversation format, and the existing progress recovery changes. The terminal CLI continues running directly on Node.js 18 with built-in dependencies.

## Phase 1 — Add the retry package and normalize provider errors

Use `p-retry` for the web backend's bounded exponential backoff. Version 7 supports Node.js 20, which is compatible with the project's documented Next.js runtime of Node.js 20.9 or newer. The package is ESM, so load it through a dynamic import from the CommonJS web backend. [p-retry v7 package manifest](https://raw.githubusercontent.com/sindresorhus/p-retry/v7.1.0/package.json)

```bash
npm install p-retry@^7.1.0
```

- [ ] Update `package.json` and `package-lock.json` through npm.
- [ ] Import `p-retry` in the server-side request path in `web-chat.js`, keeping web dependencies out of `cli.js` and shared CLI startup code.
- [ ] Normalize provider failures into an error carrying the HTTP status, provider error code, sanitized message, and optional retry time.
- [ ] Handle Google error objects, arrays such as `[{"error":{"code":503,"status":"UNAVAILABLE","message":"High demand"}}]`, and plain-text error bodies.
- [ ] Parse `Retry-After` as either a number of seconds or an HTTP date. Apply the provider's retry time as a minimum wait for the affected route.
- [ ] Keep API keys, request headers, and private conversation content out of public errors and diagnostics. Preserve the existing redaction in `publicErrorMessage`.

## Phase 2 — Integrate retry scheduling with model and key rotation

### Error handling policy

| Failure | Handling |
| --- | --- |
| 503 / temporary model overload | Give the affected model a short model-wide cooldown. Auto may try another eligible model. A manually selected model waits and retries at the selected reasoning level. |
| 408, 500, 502, 504, transient network failure | Retry with backoff and rotate to a healthy eligible route when available. |
| 429 / request rate limit | Cool the affected key/model pair, honor the provider's retry time, and use a healthy route. |
| 429 / exhausted daily quota | Keep the affected route unavailable until its reported reset time or existing quota cooldown. Return a quota message when every eligible route is exhausted. |
| 401 or explicitly invalid API key | Disable the rejected key using the existing rotation pool, then use another configured key. |
| 403 / model permission or billing restriction | Cool the affected pair and use another eligible route when available. |
| 404 / model unavailable | Use the existing model-unavailable cooldown. Auto may select another eligible model. |
| Other 400, 402, invalid model, invalid reasoning level | End the attempt with a clear error. |

### Retry and fallback rules

- [ ] Add a short model-wide cooldown method to `RotationPool` for temporary overload. Preserve the longer existing cooldown for unavailable models.
- [ ] Extend `getSoonestWaitMs` with an optional list of allowed models, matching the existing `selectNextAvailable` filtering behavior.
- [ ] Maintain request-local route selection and a set of attempted routes during each retry round. Each round visits an eligible key/model pair at most once. A model-wide 503 excludes that model for the remainder of the round.
- [ ] Preserve the explicit model selection through every retry. In Auto mode, recalculate eligible fallback routes from `config.autoModels` and the requested reasoning level.
- [ ] Reapply the native Gemini thinking configuration whenever a fallback changes the model. Keep Neon, Carbon, and their excluded aliases outside the web model catalog.
- [ ] Use `p-retry` as the scheduler between retry rounds. Replace the existing immediate retry counter in `handleChatRequest` with this bounded schedule so the two mechanisms share one retry budget. Route selection within a round can move immediately to a different healthy route.
- [ ] At the start of a retry round, select a ready route. When all eligible routes are cooling, calculate the remaining cooldown and wait only if it fits the retry budget. The built-in backoff may already have satisfied part of that cooldown.

Suggested configuration:

```js
const { default: pRetry, AbortError } = await import("p-retry");

const retryOptions = {
  retries: config.maxRetries, // currently defaults to 2 additional rounds
  factor: 2,
  minTimeout: 1000,
  maxTimeout: 8000,
  randomize: true,
  maxRetryTime: Math.min(30000, remainingRequestTimeMs),
  signal: abortController.signal,
  shouldRetry: ({ error }) => error.retryable === true,
  onFailedAttempt: ({ error, retriesLeft }) => {
    // Emit a sanitized retry status when another attempt is allowed.
  }
};
```

Initialize the allowed-model list, remaining request time and provider-error classification before calling `pRetry`. Throw its `AbortError` for terminal provider failures. The `p-retry` callback can run for failures that end the retry sequence, so check its retry budget and classification before showing a retry status. Use the existing abort controller for the hard request deadline as well as the retry signal, since `maxRetryTime` measures the retry lifecycle. [p-retry API and callback types](https://raw.githubusercontent.com/sindresorhus/p-retry/v7.1.0/index.d.ts)

Keep an overall bound on provider attempts. A retry round can visit at most the number of configured keys multiplied by the number of eligible models. Track the total across rounds and use `Math.max(1, pool.keys.length * allowedModels.length) + config.maxRetries` as the initial per-turn attempt cap, with the existing request timeout bounding all model turns combined. When the provider asks for a wait exceeding the remaining retry budget, return an actionable availability or quota error. The rotation pool's cooldown state is scoped to the running server instance.

## Phase 3 — Protect streaming and conversation recovery

- [ ] Perform retries while establishing the upstream response, or when a provider error arrives before any answer text or tool-call fragments have been accepted. Extend `completionChunks` to recognize structured errors sent inside an HTTP 200 stream, including the Google array error format. Inspect the first meaningful stream event within the retry boundary, carry that event and the iterator into the existing stream consumer, and cancel failed attempts' readers before trying another route.
- [ ] After any output or tool-call fragments have been accepted, preserve the partial response and finish with a recoverable error. The existing Regenerate action starts a new attempt explicitly and avoids duplicate text or tool execution.
- [ ] Create the MongoDB generation once in `handleStoredChat`. All provider attempts use the same assistant message ID and conversation revision. Finalize the generation once with the successful answer or the terminal error.
- [ ] Continue sending SSE heartbeats during backoff and model changes. The browser's 35-second idle deadline, AbortController cancellation, and the 45-second renewable MongoDB lease must work throughout the retry sequence.
- [ ] Emit a `retry` SSE event with the attempt number, model, reason, and known wait duration when applicable. Reuse `rotation` and `model` events to show fallback activity.
- [ ] Handle `retry` in `app/components/chat-workspace.jsx`, showing a status such as “Model busy · retrying…” or “Switching to Gemini 3.5 Flash-Lite…”. Save the activity in `web-conversations.js` so a refreshed conversation displays the current generation state.
- [ ] Keep the Stop button responsive during retry delays. Cancellation must terminate the pending wait and current provider request, then save the existing stopped state.
- [ ] Format the terminal availability error for the selected model. Example: “Gemini is experiencing high demand. Please try again shortly or select Auto.” Include the provider status in diagnostics while showing readable text in the chat.

## Phase 4 — Verification and regression coverage

Use mock provider responses in `test/web-chat.test.js` so failure scenarios are repeatable and consume zero live API quota. Use the existing `node:test` style, the `options.fetch` injection point, and a deterministic delay or mocked clock for retry tests.

| Test scenario | Expected result |
| --- | --- |
| First provider request returns 503, retry succeeds | A backoff occurs, one final response is delivered, and the stored reply completes. |
| Auto model returns 503 while another model is ready | The next eligible model is used, with its compatible native reasoning configuration and a visible rotation event. |
| Explicit model returns repeated 503s | Attempts remain on that model, the retry budget is bounded, and the final error is readable. |
| Provider returns a JSON array error | The underlying message and status are extracted correctly. |
| 429 with `Retry-After` | The affected route stays cooling until the required time, with other ready routes remaining selectable. |
| Retry time exceeds the remaining request budget | The request terminates predictably instead of waiting for the Vercel function timeout. |
| 401, 403, 404, 400, and 402 errors | Existing key/model classification and terminal-error behavior remain correct. |
| Stop clicked during the retry delay | The wait is cancelled promptly and the reply is saved as stopped. |
| Provider disconnects after partial text | The partial reply is saved once and the user can regenerate it. |
| Page refreshed during an ongoing retry | The saved activity and generation state are restored; an interrupted generation becomes retryable. |
| Attempt to select an excluded paid model | The web API rejects the request before contacting Gemini. |

- [ ] Extend `test/rotation.test.js` to verify temporary model cooldowns and allowed-model filtering.
- [ ] Extend `test/web-conversations.test.js` to verify retry activity, final persistence, cancellation, and generation lease recovery.
- [ ] Confirm the existing direct Node.js CLI tests still pass.
- [ ] Run the full test suite and the production build.

```bash
npm test
npm run build
```

To include the local MongoDB integration test on PowerShell:

```powershell
$env:MONGODB_TEST_URI = 'mongodb://127.0.0.1:27017'
npm.cmd test
```

## Phase 5 — Deploy and validate

- [ ] Update `README.md` and the relevant `.env.example` comments to describe the retry behavior and existing `MAX_RETRIES` and `WEB_CHAT_TIMEOUT_MS` settings.
- [ ] Verify that the Vercel project uses a compatible Node.js runtime, Fluid Compute, and the existing 300-second chat function limit.
- [ ] Deploy the tested changes to the Cortex Chat environment.
- [ ] Test a short request on Auto and a manually selected model, and verify that saved conversations reload normally.
- [ ] Inspect sanitized Vercel runtime logs for overload status, retry counts, fallback model, cancellation and completion. Confirm that the logs contain no credentials.

## Completion criteria

- [ ] A short-lived Gemini overload can recover automatically without duplicate messages.
- [ ] An exhausted retry budget produces a readable error with a usable Regenerate action.
- [ ] Auto uses only eligible configured models and a manual model selection retains its model and reasoning preferences.
- [ ] Retries and cooldown waits respect the existing browser, server and persistence lifecycles.
- [ ] All tests and the production build pass, with the terminal CLI retaining its zero-dependency runtime behavior.

Success depends on provider capacity and available free quotas. The retry strategy gives temporary failures a bounded opportunity to recover.
