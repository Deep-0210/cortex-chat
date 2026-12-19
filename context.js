/**
 * Context tiering, stale tool-output pruning, and auto-compaction helpers.
 */

const LIGHT_SYSTEM_PROMPT = "You are Cortex CLI, a concise terminal AI engineering assistant.";
const DEFAULT_AUTO_COMPACT_TOKENS = 48000;

const AGENT_INTENT_REGEX = /\b(file|files|dir|directory|folder|read|write|edit|patch|fix|bug|error|stack|trace|code|function|class|test|tests|run|command|npm|node|python|git|status|diff|commit|scan|init|project|repo|src|package|env|url|fetch|search|refactor|build|lint|debug|create|delete|update|check|inspect|analyze|list|install|implement|modify)\b|[\\/][a-z0-9._-]+|\.[a-z0-9]{1,6}\b/i;

/**
 * Decide whether a prompt needs full agent tools + project memory or can run in lightweight chat mode.
 */
function shouldEnableAgentContext(promptText = "", history = []) {
  const hasToolHistory = Array.isArray(history) && history.some(
    (msg) => msg && (msg.role === "tool" || (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0))
  );
  if (hasToolHistory) return true;

  const text = (promptText || "").trim();
  if (!text) return false;
  if (text.length > 160 || text.includes("\n")) return true;
  return AGENT_INTENT_REGEX.test(text);
}

/**
 * Build outgoing messages without mutating saved history:
 * - Uses LIGHT_SYSTEM_PROMPT when agentMode is false.
 * - Compacts stale tool outputs older than the recent tail to keep context lean.
 */
function prepareOutgoingMessages(history = [], {
  agentMode = true,
  staleToolKeepLast = 4,
  maxToolChars = 280
} = {}) {
  const total = history.length;
  const cutoff = Math.max(1, total - staleToolKeepLast);

  return history.map((msg, idx) => {
    if (!msg) return msg;
    if (idx === 0 && msg.role === "system" && !agentMode) {
      return { role: "system", content: LIGHT_SYSTEM_PROMPT };
    }
    if (msg.role === "tool" && idx < cutoff && typeof msg.content === "string" && msg.content.length > maxToolChars) {
      let summary = msg.content.slice(0, 180).replace(/\s+/g, " ").trim();
      try {
        const parsed = JSON.parse(msg.content);
        if (parsed.summary) summary = String(parsed.summary);
        else if (parsed.message) summary = String(parsed.message);
        else if (parsed.path) summary = `${parsed.path}: ${parsed.success ? "ok" : parsed.error || "failed"}`;
        else if (parsed.command) summary = `$ ${parsed.command} (exit ${parsed.exit_code ?? "?"})`;
      } catch {}
      return {
        ...msg,
        content: JSON.stringify({ compacted: true, summary: summary.slice(0, 200) })
      };
    }
    return msg;
  });
}

function estimateHistoryTokens(history = []) {
  return Math.ceil(JSON.stringify(history).length / 4);
}

function shouldAutoCompact(history = [], thresholdTokens = DEFAULT_AUTO_COMPACT_TOKENS) {
  if (!Array.isArray(history) || history.length <= 6) return false;
  if (!Number.isFinite(thresholdTokens) || thresholdTokens <= 0) return false;
  return estimateHistoryTokens(history) >= thresholdTokens;
}

module.exports = {
  LIGHT_SYSTEM_PROMPT,
  DEFAULT_AUTO_COMPACT_TOKENS,
  shouldEnableAgentContext,
  prepareOutgoingMessages,
  estimateHistoryTokens,
  shouldAutoCompact
};
