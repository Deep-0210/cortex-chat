export function messageContent(message) {
  const files = (message.files || []).map((file) => "[Attached file: " + file.name + "]\n" + file.content + "\n[End of file]");
  return [message.content, ...files].filter(Boolean).join("\n\n");
}

const REQUEST_TIMEOUT_MS = 20000;
const STREAM_IDLE_TIMEOUT_MS = 35000;

function requestDeadline(signal, timeoutMs, message) {
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  function abort() { controller.abort(signal?.reason); }
  function reset() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  reset();
  return {
    signal: controller.signal,
    reset,
    error(error) { return timedOut ? new Error(message) : error; },
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  };
}

async function jsonRequest(url, { method = "GET", body, signal } = {}, label) {
  const deadline = requestDeadline(signal, REQUEST_TIMEOUT_MS, label + " took too long to respond. Please retry.");
  try {
    const response = await fetch(url, {
      method,
      cache: "no-store",
      signal: deadline.signal,
      ...(body !== undefined ? {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      } : {})
    });
    const data = await response.json().catch((error) => {
      if (deadline.signal.aborted) throw error;
      if (response.ok) throw new Error(label + " returned an invalid response. Please retry.");
      return {};
    });
    if (!response.ok) {
      const error = new Error(data.error || label + " failed (HTTP " + response.status + ").");
      error.status = response.status;
      throw error;
    }
    return data;
  } catch (error) {
    throw deadline.error(error);
  } finally {
    deadline.dispose();
  }
}

export function conversationRequest(path = "", options = {}) {
  return jsonRequest("/api/conversations" + path, options, "Conversation storage");
}

export function healthRequest() {
  return jsonRequest("/api/health", {}, "Chat API");
}

export async function streamChat(request, model, effort, signal, onEvent) {
  const deadline = requestDeadline(signal, STREAM_IDLE_TIMEOUT_MS, "The chat connection stopped responding. Please retry.");
  let reader;
  const decoder = new TextDecoder();
  let buffer = "";
  let complete = false;
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, model, effort }),
      signal: deadline.signal
    });
    deadline.reset();
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(data.error || (response.status === 504
        ? "The deployment reached its request time limit. Try a lower reasoning level or a shorter prompt."
        : "Request failed (HTTP " + response.status + ")."));
      error.status = response.status;
      throw error;
    }
    if (!response.body) throw new Error("The server returned an empty response.");
    reader = response.body.getReader();
    while (!complete) {
      const { value, done } = await reader.read();
      deadline.reset();
      buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop();
      for (const frame of frames) {
        let event = "message";
        const data = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        const payload = JSON.parse(data.join("\n"));
        onEvent(event, payload);
        if (event === "error") throw new Error(payload.message || "Request failed.");
        if (event === "done") {
          complete = true;
          break;
        }
      }
      if (done) break;
    }
    if (!complete) throw new Error("Connection ended before the response completed. Please retry.");
  } catch (error) {
    throw deadline.error(error);
  } finally {
    deadline.dispose();
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
