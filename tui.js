const readline = require("readline");
const { pathToFileURL } = require("url");

const THEME = {
  // Antigravity-inspired cool cyan/blue primary with neutral slate and semantic accents
  brand: "\x1b[38;2;100;181;246m",
  brandBright: "\x1b[38;2;144;202;249m",
  brandBg: "\x1b[48;2;100;181;246m\x1b[38;2;15;20;28m",
  dim: "\x1b[38;2;130;138;150m",
  dimmer: "\x1b[38;2;75;82;95m",
  success: "\x1b[38;2;76;175;80m",
  green: "\x1b[38;2;76;175;80m",
  error: "\x1b[38;2;244;67;54m",
  warning: "\x1b[38;2;255;183;77m",
  cyan: "\x1b[38;2;77;208;225m",
  magenta: "\x1b[38;2;186;104;200m",
  blue: "\x1b[38;2;100;181;246m",
  white: "\x1b[38;2;238;242;247m",
  codeBg: "\x1b[48;2;32;36;44m",
  diffAddBg: "\x1b[48;2;20;50;28m",
  diffDelBg: "\x1b[48;2;58;22;24m",
  bold: "\x1b[1m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  reset: "\x1b[0m"
};

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function stripAnsi(str) {
  return (str || "").replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function getTermWidth(stdout = process.stdout) {
  return Math.min(stdout?.columns || 80, 100);
}

/**
 * Create a TTY-aware spinner with an elapsed timer.
 */
function createSpinner({ stdout = process.stdout, isTTY = Boolean(stdout?.isTTY) } = {}) {
  let timer = null;
  let frameIndex = 0;
  let startTime = 0;
  let currentLabel = "";
  let active = false;

  function render() {
    if (!active || !isTTY) return;
    const frame = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length];
    frameIndex++;
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const maxLen = Math.max(20, (stdout.columns || 80) - 16);
    const label = currentLabel.length > maxLen ? `${currentLabel.slice(0, maxLen - 1)}…` : currentLabel;
    stdout.write(`\r\x1b[2K${THEME.cyan}${frame}${THEME.reset} ${THEME.dim}${label} (${elapsed}s)${THEME.reset}`);
  }

  function start(label) {
    currentLabel = label || "Working...";
    if (!active) {
      startTime = Date.now();
      frameIndex = 0;
      active = true;
      if (isTTY) {
        render();
        timer = setInterval(render, 80);
        if (typeof timer.unref === "function") timer.unref();
      }
    } else if (isTTY) {
      render();
    }
  }

  function update(label) {
    currentLabel = label || currentLabel;
    if (active && isTTY) render();
  }

  function stop(finalText = "") {
    if (!active) return 0;
    active = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    const elapsedMs = Date.now() - startTime;
    if (isTTY) {
      stdout.write("\r\x1b[2K");
    }
    if (finalText) {
      stdout.write(`${finalText}\n`);
    }
    return elapsedMs;
  }

  return { start, update, stop, isActive: () => active };
}

function formatInlineMarkdown(text, isTTY = false) {
  if (!text) return "";
  const codeSpans = [];
  let output = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(`${THEME.cyan}${code}${THEME.reset}`);
    return token;
  });

  output = output.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    if (isTTY) {
      return `\x1b]8;;${url}\x07${THEME.brand}${THEME.underline}${label}${THEME.reset}\x1b]8;;\x07`;
    }
    return `${THEME.brand}${THEME.underline}${label}${THEME.reset} ${THEME.dim}(${url})${THEME.reset}`;
  });

  output = output.replace(/\*\*([^*\n]+)\*\*/g, `${THEME.bold}$1\x1b[22m`);
  output = output.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, `$1${THEME.italic}$2\x1b[23m`);
  output = output.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || "");
  return output;
}

function highlightCodeLine(line, lang = "") {
  if (!line) return "";
  const lowerLang = lang.toLowerCase();
  const commentMatch = lowerLang === "python" || lowerLang === "py" || lowerLang === "bash" || lowerLang === "sh" || lowerLang === "yaml"
    ? line.match(/^(\s*#.*)$/)
    : line.match(/^(\s*\/\/.*)$/);
  if (commentMatch) {
    return `${THEME.dim}${commentMatch[1]}${THEME.reset}`;
  }
  return line
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, (m) => `${THEME.green}${m}${THEME.reset}`)
    .replace(/\b(const|let|var|function|async|await|return|if|else|for|while|switch|case|break|try|catch|finally|throw|new|class|import|from|export|default|def|True|False|None)\b/g, (m) => `${THEME.magenta}${m}${THEME.reset}`);
}

function isTableRow(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 3;
}

function isTableSeparator(line) {
  const cells = line.trim().slice(1, -1).split("|").map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function formatTableLines(rows, isTTY) {
  const parsed = rows.map((row) =>
    row.trim().slice(1, -1).split("|").map((cell) => cell.trim())
  );
  const sepIndex = parsed.findIndex((_, idx) => isTableSeparator(rows[idx]));
  const dataRows = parsed.filter((_, idx) => idx !== sepIndex);
  if (!dataRows.length) return rows;

  const colCount = Math.max(...dataRows.map((r) => r.length));
  const widths = new Array(colCount).fill(0);
  for (const row of dataRows) {
    for (let i = 0; i < colCount; i++) {
      const len = stripAnsi(row[i] || "").length;
      if (len > widths[i]) widths[i] = len;
    }
  }

  const out = [];
  dataRows.forEach((row, rIdx) => {
    const formatted = [];
    for (let i = 0; i < colCount; i++) {
      const raw = row[i] || "";
      const pad = " ".repeat(Math.max(0, widths[i] - stripAnsi(raw).length));
      const rendered = formatInlineMarkdown(raw, isTTY);
      formatted.push(rIdx === 0 ? `${THEME.bold}${rendered}${THEME.reset}${pad}` : `${rendered}${pad}`);
    }
    out.push(`  ${THEME.dim}│${THEME.reset} ${formatted.join(` ${THEME.dim}│${THEME.reset} `)} ${THEME.dim}│${THEME.reset}`);
    if (rIdx === 0 && sepIndex !== -1) {
      const rule = widths.map((w) => "─".repeat(w)).join("─┼─");
      out.push(`  ${THEME.dim}├─${rule}─┤${THEME.reset}`);
    }
  });
  return out;
}

/**
 * Stateful streaming Markdown terminal renderer.
 */
class MarkdownStreamRenderer {
  constructor({ write, isTTY = false, width = 76 } = {}) {
    this.writeFn = write || ((str) => process.stdout.write(str));
    this.isTTY = Boolean(isTTY);
    this.width = Math.min(Math.max(width || 76, 40), 96);
    this.lineBuffer = "";
    this.inCodeBlock = false;
    this.codeFence = "";
    this.codeLang = "";
    this.tableBuffer = [];
  }

  flushTable() {
    if (!this.tableBuffer.length) return;
    const formatted = formatTableLines(this.tableBuffer, this.isTTY);
    for (const line of formatted) {
      this.writeFn(`${line}\n`);
    }
    this.tableBuffer = [];
  }

  renderLine(rawLine) {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();

    // Fenced code block open/close
    const fenceMatch = trimmed.match(/^(```+|~~~+)\s*([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      this.flushTable();
      if (!this.inCodeBlock) {
        this.inCodeBlock = true;
        this.codeFence = fenceMatch[1][0];
        this.codeLang = fenceMatch[2] || "code";
        const barLen = Math.max(8, this.width - this.codeLang.length - 7);
        this.writeFn(`  ${THEME.dim}┌─ ${THEME.cyan}${this.codeLang}${THEME.dim} ${"─".repeat(barLen)}${THEME.reset}\n`);
        return;
      }
      if (trimmed.startsWith(this.codeFence)) {
        this.inCodeBlock = false;
        this.codeFence = "";
        this.codeLang = "";
        this.writeFn(`  ${THEME.dim}└${"─".repeat(Math.max(12, this.width - 3))}${THEME.reset}\n`);
        return;
      }
    }

    if (this.inCodeBlock) {
      const highlighted = highlightCodeLine(line, this.codeLang);
      this.writeFn(`  ${THEME.dim}│${THEME.reset} ${highlighted}\n`);
      return;
    }

    // Table buffering
    if (isTableRow(line)) {
      this.tableBuffer.push(line);
      return;
    }
    this.flushTable();

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      this.writeFn(`${THEME.dim}${"─".repeat(Math.min(this.width, 72))}${THEME.reset}\n`);
      return;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = formatInlineMarkdown(headingMatch[2], this.isTTY);
      const color = level === 1 ? THEME.brandBright : level === 2 ? THEME.brand : THEME.cyan;
      this.writeFn(`${color}${THEME.bold}${text}${THEME.reset}\n`);
      return;
    }

    // Blockquotes
    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      this.writeFn(`  ${THEME.cyan}┃${THEME.reset} ${THEME.dim}${formatInlineMarkdown(quoteMatch[1], this.isTTY)}${THEME.reset}\n`);
      return;
    }

    // Bullet lists
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bulletMatch) {
      const indent = "  ".repeat(Math.floor(bulletMatch[1].length / 2));
      this.writeFn(`${indent}  ${THEME.brand}•${THEME.reset} ${formatInlineMarkdown(bulletMatch[2], this.isTTY)}\n`);
      return;
    }

    // Ordered lists
    const orderedMatch = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
    if (orderedMatch) {
      const indent = "  ".repeat(Math.floor(orderedMatch[1].length / 2));
      this.writeFn(`${indent}  ${THEME.brand}${orderedMatch[2]}${THEME.reset} ${formatInlineMarkdown(orderedMatch[3], this.isTTY)}\n`);
      return;
    }

    this.writeFn(`${formatInlineMarkdown(line, this.isTTY)}\n`);
  }

  write(chunk) {
    if (!chunk) return;
    this.lineBuffer += chunk;
    const parts = this.lineBuffer.split("\n");
    this.lineBuffer = parts.pop();
    for (const part of parts) {
      this.renderLine(part);
    }
  }

  end() {
    if (this.lineBuffer) {
      this.renderLine(this.lineBuffer);
      this.lineBuffer = "";
    }
    this.flushTable();
    if (this.inCodeBlock) {
      this.inCodeBlock = false;
      this.writeFn(`  ${THEME.dim}└${"─".repeat(Math.max(12, this.width - 3))}${THEME.reset}\n`);
    }
  }
}

/**
 * Render an Antigravity-style task checklist card.
 */
function renderStepsChecklist(steps = [], maxWidth = 74) {
  if (!Array.isArray(steps) || steps.length === 0) return "";
  const width = Math.min(Math.max(maxWidth, 42), 86);
  const doneCount = steps.filter((s) => s.status === "done").length;
  const headerText = `Progress (${doneCount}/${steps.length})`;
  const topBorder = `${THEME.brand}╭─ ${THEME.bold}${headerText}${THEME.reset}${THEME.brand} ${"─".repeat(Math.max(2, width - headerText.length - 4))}╮${THEME.reset}`;

  const lines = [topBorder];
  const maxTitleWidth = Math.max(10, width - 8);
  for (const step of steps) {
    const rawTitle = String(step.title || "");
    const clippedTitle = rawTitle.length > maxTitleWidth ? `${rawTitle.slice(0, maxTitleWidth - 1)}…` : rawTitle;
    let icon = `${THEME.dim}○${THEME.reset}`;
    let title = `${THEME.dim}${clippedTitle}${THEME.reset}`;
    if (step.status === "done") {
      icon = `${THEME.success}✔${THEME.reset}`;
      title = `${THEME.white}${clippedTitle}${THEME.reset}`;
    } else if (step.status === "in_progress") {
      icon = `${THEME.cyan}●${THEME.reset}`;
      title = `${THEME.bold}${THEME.white}${clippedTitle}${THEME.reset}`;
    } else if (step.status === "skipped") {
      icon = `${THEME.dim}–${THEME.reset}`;
    } else if (step.status === "failed") {
      icon = `${THEME.error}✖${THEME.reset}`;
      title = `${THEME.error}${clippedTitle}${THEME.reset}`;
    }
    const content = `${icon} ${title}`;
    const visible = stripAnsi(content).length;
    const pad = " ".repeat(Math.max(0, width - visible - 4));
    lines.push(`${THEME.brand}│${THEME.reset}  ${content}${pad}  ${THEME.brand}│${THEME.reset}`);
  }
  lines.push(`${THEME.brand}╰${"─".repeat(width)}╯${THEME.reset}`);
  return lines.join("\n");
}

function renderVisualDiffBlock(filePath, oldText, newText, width = 76, isTTY = false) {
  const boxWidth = Math.min(Math.max(width, 44), 86);
  const oldLines = (oldText || "").split(/\r?\n/);
  const newLines = (newText || "").split(/\r?\n/);
  const maxDisplay = 12;
  const header = `Diff: ${filePath}`;
  const out = [`  ${THEME.dim}╭─ ${THEME.white}${header}${THEME.dim} ${"─".repeat(Math.max(2, boxWidth - header.length - 4))}╮${THEME.reset}`];

  for (let i = 0; i < Math.min(oldLines.length, maxDisplay); i++) {
    const bg = isTTY ? THEME.diffDelBg : "";
    out.push(`  ${THEME.dim}│${THEME.reset} ${bg}${THEME.error}- ${oldLines[i]}${THEME.reset}`);
  }
  if (oldLines.length > maxDisplay) {
    out.push(`  ${THEME.dim}│ ... (${oldLines.length - maxDisplay} more lines removed)${THEME.reset}`);
  }
  for (let i = 0; i < Math.min(newLines.length, maxDisplay); i++) {
    const bg = isTTY ? THEME.diffAddBg : "";
    out.push(`  ${THEME.dim}│${THEME.reset} ${bg}${THEME.success}+ ${newLines[i]}${THEME.reset}`);
  }
  if (newLines.length > maxDisplay) {
    out.push(`  ${THEME.dim}│ ... (${newLines.length - maxDisplay} more lines added)${THEME.reset}`);
  }
  out.push(`  ${THEME.dim}╰${"─".repeat(boxWidth)}╯${THEME.reset}`);
  return out.join("\n");
}

/**
 * Interactive arrow-key menu for TTY terminals.
 * Returns null if stdin/stdout are not TTYs.
 */
function selectMenuOption({ title, options, defaultIndex = 0, rl = null, stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!stdin?.isTTY || !stdout?.isTTY || !Array.isArray(options) || !options.length) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let selected = Math.max(0, Math.min(defaultIndex, options.length - 1));
    let renderedLines = 0;
    const wasRaw = Boolean(stdin.isRaw);
    if (rl && typeof rl.pause === "function") rl.pause();

    readline.emitKeypressEvents(stdin);
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();

    function draw() {
      if (renderedLines > 0) {
        stdout.write(`\x1b[${renderedLines}A`);
      }
      const lines = [`${THEME.brand}?${THEME.reset} ${THEME.bold}${title}${THEME.reset} ${THEME.dim}(↑/↓, Enter)${THEME.reset}`];
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const pointer = i === selected ? `${THEME.cyan}❯${THEME.reset}` : " ";
        const label = i === selected ? `${THEME.bold}${THEME.white}${opt.label}${THEME.reset}` : `${THEME.dim}${opt.label}${THEME.reset}`;
        const hint = opt.hint ? ` ${THEME.dim}${opt.hint}${THEME.reset}` : "";
        lines.push(`  ${pointer} ${label}${hint}`);
      }
      for (const line of lines) {
        stdout.write(`\r\x1b[2K${line}\n`);
      }
      renderedLines = lines.length;
    }

    function cleanup(result) {
      stdin.removeListener("keypress", onKeypress);
      if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      if (renderedLines > 0) {
        stdout.write(`\x1b[${renderedLines}A`);
        for (let i = 0; i < renderedLines; i++) {
          stdout.write("\r\x1b[2K\n");
        }
        stdout.write(`\x1b[${renderedLines}A`);
      }
      if (rl && typeof rl.resume === "function") rl.resume();
      resolve(result);
    }

    function onKeypress(str, key = {}) {
      if (key.ctrl && key.name === "c") {
        cleanup(null);
        return;
      }
      if (key.name === "escape" || key.name === "q") {
        cleanup(null);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        selected = (selected - 1 + options.length) % options.length;
        draw();
        return;
      }
      if (key.name === "down" || key.name === "j") {
        selected = (selected + 1) % options.length;
        draw();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        cleanup(options[selected].value);
        return;
      }
      if (str) {
        const lower = str.toLowerCase();
        const shortcutMatch = options.find((opt) => opt.shortcut && opt.shortcut.toLowerCase() === lower);
        if (shortcutMatch) {
          cleanup(shortcutMatch.value);
        }
      }
    }

    stdin.on("keypress", onKeypress);
    draw();
  });
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60000);
  const secs = ((ms % 60000) / 1000).toFixed(0);
  return `${mins}m ${secs}s`;
}

function formatCompactNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
  return num.toLocaleString();
}

/**
 * Extract provider rate-limit headers if present.
 */
function extractRateLimitInfo(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const pick = (...names) => {
    for (const name of names) {
      const val = headers.get(name);
      if (val !== null && val !== undefined && val !== "") return val;
    }
    return null;
  };
  const remainingRequests = pick("x-ratelimit-remaining-requests", "x-ratelimit-remaining-requests-day", "x-ratelimit-remaining-requests-minute", "ratelimit-remaining");
  const limitRequests = pick("x-ratelimit-limit-requests", "x-ratelimit-limit-requests-day", "x-ratelimit-limit-requests-minute", "ratelimit-limit");
  const remainingTokens = pick("x-ratelimit-remaining-tokens", "x-ratelimit-remaining-tokens-minute", "x-ratelimit-remaining-tokens-day");
  const limitTokens = pick("x-ratelimit-limit-tokens", "x-ratelimit-limit-tokens-minute", "x-ratelimit-limit-tokens-day");
  const reset = pick("x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "ratelimit-reset");

  if (!remainingRequests && !remainingTokens && !limitRequests && !limitTokens) return null;
  return { remainingRequests, limitRequests, remainingTokens, limitTokens, reset };
}

/**
 * Format a compact per-prompt execution metrics line (time, tokens, remaining limits).
 */
function formatPromptMetricsLine({
  elapsedMs = 0,
  promptTokens = 0,
  completionTokens = 0,
  totalTokens = 0,
  hasReportedUsage = false,
  estimatedTokens = 0,
  turnsUsed = 1,
  maxTurns = 100,
  rateLimit = null,
  poolSummary = null
} = {}) {
  const timeText = formatDurationMs(elapsedMs) + (turnsUsed > 1 ? ` (${turnsUsed} turns)` : "");
  const tokenText = hasReportedUsage
    ? (promptTokens || completionTokens)
      ? `${formatCompactNumber(totalTokens || (promptTokens + completionTokens))} (${formatCompactNumber(promptTokens)} in / ${formatCompactNumber(completionTokens)} out)`
      : `${formatCompactNumber(totalTokens)}`
    : `~${formatCompactNumber(estimatedTokens)} est.`;

  const limitParts = [];
  if (rateLimit?.remainingRequests !== null && rateLimit?.remainingRequests !== undefined) {
    const reqPart = rateLimit.limitRequests
      ? `${formatCompactNumber(rateLimit.remainingRequests)}/${formatCompactNumber(rateLimit.limitRequests)} req`
      : `${formatCompactNumber(rateLimit.remainingRequests)} req`;
    limitParts.push(reqPart);
  }
  if (rateLimit?.remainingTokens !== null && rateLimit?.remainingTokens !== undefined) {
    const tokPart = rateLimit.limitTokens
      ? `${formatCompactNumber(rateLimit.remainingTokens)}/${formatCompactNumber(rateLimit.limitTokens)} tok`
      : `${formatCompactNumber(rateLimit.remainingTokens)} tok`;
    limitParts.push(tokPart);
  }
  if (poolSummary && poolSummary.totalKeys > 0) {
    const acctLabel = poolSummary.totalKeys === 1 ? "account" : "accounts";
    let acctPart = `${poolSummary.readyKeys}/${poolSummary.totalKeys} ${acctLabel} ready`;
    if (poolSummary.coolingKeys > 0 && poolSummary.soonestCooldownSec > 0) {
      acctPart += ` (${poolSummary.coolingKeys} cooling ${poolSummary.soonestCooldownSec}s)`;
    }
    limitParts.push(acctPart);
    if (poolSummary.totalRoutes > 1) {
      limitParts.push(`${poolSummary.readyRoutes}/${poolSummary.totalRoutes} routes`);
    }
  }
  if (Number.isFinite(maxTurns) && maxTurns > 0) {
    const remainingTurns = Math.max(0, maxTurns - turnsUsed);
    limitParts.push(`${remainingTurns}/${maxTurns} turns left`);
  }

  const limitsText = limitParts.length ? limitParts.join(" · ") : "n/a";
  return `  ${THEME.dim}⏱ ${THEME.white}${timeText}${THEME.dim} · tokens: ${THEME.cyan}${tokenText}${THEME.dim} · limits: ${limitsText}${THEME.reset}`;
}

function formatTerminalLink(label, targetPathOrUrl, isTTY = Boolean(process.stdout?.isTTY)) {
  if (!isTTY || !targetPathOrUrl) return label;
  try {
    const href = /^https?:\/\//i.test(targetPathOrUrl) || /^file:\/\//i.test(targetPathOrUrl)
      ? targetPathOrUrl
      : pathToFileURL(targetPathOrUrl).href;
    return `\x1b]8;;${href}\x07${label}\x1b]8;;\x07`;
  } catch {
    return label;
  }
}

module.exports = {
  THEME,
  SPINNER_FRAMES,
  stripAnsi,
  getTermWidth,
  createSpinner,
  formatInlineMarkdown,
  MarkdownStreamRenderer,
  renderStepsChecklist,
  renderVisualDiffBlock,
  selectMenuOption,
  formatDurationMs,
  extractRateLimitInfo,
  formatPromptMetricsLine,
  formatTerminalLink
};
