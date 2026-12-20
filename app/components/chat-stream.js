export function messageContent(message) {
  const files = (message.files || []).map((file) => "[Attached file: " + file.name + "]\n" + file.content + "\n[End of file]");
  return [message.content, ...files].filter(Boolean).join("\n\n");
}

export async function conversationRequest(path = "", { method = "GET", body, signal } = {}) {
  const response = await fetch("/api/conversations" + path, {
    method,
    cache: "no-store",
    signal,
    ...(body !== undefined ? {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Conversation request failed (HTTP " + response.status + ").");
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function streamChat(request, model, effort, signal, onEvent) {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, model, effort }),
    signal
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || (response.status === 504
      ? "The deployment reached its request time limit. Try a lower reasoning level or a shorter prompt."
      : "Request failed (HTTP " + response.status + ")."));
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error("The server returned an empty response.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let complete = false;
  try {
    while (!complete) {
      const { value, done } = await reader.read();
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
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
