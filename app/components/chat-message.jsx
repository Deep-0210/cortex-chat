"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Icon } from "./icons";

export function IconButton({ icon, label, className = "", ...props }) {
  return (
    <button type="button" className={"icon-button " + className} title={label} aria-label={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

function CodeBlock({ children, copy }) {
  const language = children?.props?.className?.replace(/^language-/, "") || "code";
  const text = String(children?.props?.children ?? "").replace(/\n$/, "");
  return (
    <div className="code-wrap">
      <div className="code-head">
        <span>{language}</span>
        <button type="button" onClick={() => copy(text)}><Icon name="copy" />Copy code</button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

export function AttachmentChip({ name, onRemove }) {
  return (
    <span className="attachment-chip">
      <Icon name="clip" /><span title={name}>{name}</span>
      {onRemove && <IconButton icon="close" label={"Remove " + name} onClick={onRemove} />}
    </span>
  );
}

function formatMetrics(message) {
  const details = [];
  if (message.model) details.push(message.model);
  const effortLabels = { none: "Default", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra-high" };
  if (effortLabels[message.effort]) details.push(effortLabels[message.effort] + " reasoning");
  if (Number.isFinite(message.elapsedMs)) details.push((message.elapsedMs / 1000).toFixed(1) + "s");
  if (message.tokens) details.push(Number(message.tokens).toLocaleString() + " tokens");
  if (Number.isFinite(message.reasoningTokens)) details.push((message.reasoningTokensEstimated ? "≈" : "") + message.reasoningTokens.toLocaleString() + " thinking tokens");
  return details.join(" · ");
}

function Progress({ steps }) {
  if (!steps?.length) return null;
  const icons = { done: "✓", in_progress: "●", pending: "○", skipped: "–", failed: "×" };
  return (
    <details className="steps-card" open={steps.some((step) => step.status === "in_progress") || undefined}>
      <summary>Progress ({steps.filter((step) => step.status === "done").length}/{steps.length})</summary>
      {steps.map((step, index) => (
        <div key={index} className={"step-row step-" + step.status}>
          <span>{icons[step.status] || "○"}</span><span>{step.title}</span>
        </div>
      ))}
    </details>
  );
}

export default function ChatMessage({ message, last, busy, copy, onEdit, onRetry }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(message.content);
  if (message.role === "user") {
    return (
      <article id={"question-" + message.id} data-question-id={message.id} className="message user" aria-label="Your message">
        {message.files?.length > 0 && (
          <div className="message-files">{message.files.map((file, index) => <AttachmentChip key={index} name={file.name} />)}</div>
        )}
        {editing ? (
          <form className="edit-form" onSubmit={(event) => {
            event.preventDefault();
            if (!text.trim() && !message.files?.length) return;
            setEditing(false);
            onEdit(text.trim());
          }}>
            <textarea aria-label="Edit message" value={text} onChange={(event) => setText(event.target.value)} autoFocus rows={4} />
            {!last && <p>Resending starts the conversation again from this message.</p>}
            <div className="dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setEditing(false)}>Cancel</button>
              <button type="submit" className="primary-button" disabled={busy || (!text.trim() && !message.files?.length)}>Save &amp; resend</button>
            </div>
          </form>
        ) : (
          <>
            {message.content && <div className="user-bubble">{message.content}</div>}
            <div className="message-actions">
              <IconButton icon="copy" label="Copy message" onClick={() => copy(message.content)} />
              <IconButton icon="write" label="Edit message" disabled={busy} onClick={() => { setText(message.content); setEditing(true); }} />
            </div>
          </>
        )}
      </article>
    );
  }

  const streaming = message.status === "streaming";
  const status = streaming ? message.activity || "Thinking…" : message.status === "stopped" ? "Stopped" : "";
  return (
    <article className="message assistant" aria-label="Cortex response">
      <span className="assistant-mark"><Icon name="cortex" /></span>
      <div className="assistant-content">
        <div className="assistant-heading">
          Cortex
          {status && <span className="reply-status" role="status">{streaming && <span className="thinking-dot" />}{status}</span>}
        </div>
        <Progress steps={message.steps} />
        {message.content && (
          <div className="reply-body">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
              pre: ({ children }) => <CodeBlock copy={copy}>{children}</CodeBlock>,
              table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
              a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
              img: ({ alt }) => <span>{alt}</span>
            }}>{message.content}</ReactMarkdown>
          </div>
        )}
        {message.error && <div className="error-line" role="alert">{message.error}</div>}
        {!streaming && (
          <div className="message-actions">
            {message.content && <IconButton icon="copy" label="Copy response" onClick={() => copy(message.content)} />}
            {last && <IconButton icon="retry" label="Regenerate response" disabled={busy} onClick={onRetry} />}
            <span className="metrics">{formatMetrics(message)}</span>
          </div>
        )}
      </div>
    </article>
  );
}
