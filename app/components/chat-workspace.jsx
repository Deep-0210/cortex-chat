"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Icon, IconLibrary } from "./icons";
import ChatMessage, { AttachmentChip, IconButton } from "./chat-message";
import { conversationRequest, healthRequest, messageContent, streamChat } from "./chat-stream";
import SelectMenu from "./select-menu";
import QuestionRail from "./question-rail";

const STORAGE_KEY = "cortex-web-chats-v1";
const PREFERENCES_KEY = "cortex-web-preferences-v1";
const MAX_FILE_BYTES = 100 * 1024;
const MAX_ATTACHMENT_BYTES = 250 * 1024;
const SUGGESTIONS = [
  { icon: "book", label: "Learn something", prompt: "Explain a complex topic to me in simple terms." },
  { icon: "write", label: "Write something", prompt: "Help me write a clear, professional email." },
  { icon: "code", label: "Work with code", prompt: "Help me debug a piece of code." },
  { icon: "bulb", label: "Brainstorm ideas", prompt: "Help me brainstorm creative ideas for a new project." }
];
const EFFORT_OPTIONS = [
  { value: "none", label: "Default", icon: "settings", description: "Use the model's default" },
  { value: "minimal", label: "Minimal", icon: "bolt", description: "Lowest available thinking level" },
  { value: "low", label: "Quick", icon: "bolt", description: "Low reasoning effort for faster replies" },
  { value: "medium", label: "Balanced", icon: "layers", description: "Medium reasoning effort" },
  { value: "high", label: "Deep thinking", icon: "network", description: "High reasoning effort for complex tasks" },
  { value: "xhigh", label: "Maximum", icon: "network", description: "Extra-high reasoning effort" }
];
const STANDARD_EFFORTS = ["none", "low", "medium", "high"];
const MODEL_DISPLAY_NAMES = {
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3.6-flash": "Gemini 3.6 Flash",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-helium": "Gemini Helium",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen"
};

function formatModelDisplayName(model) {
  return MODEL_DISPLAY_NAMES[model] || model;
}

function availableEfforts(model, health) {
  return (model === "auto" ? health?.autoEfforts : health?.modelDetails?.[model]?.efforts) || STANDARD_EFFORTS;
}

function compatibleEffort(effort, model, health) {
  const available = availableEfforts(model, health);
  if (available.includes(effort)) return effort;
  return effort === "xhigh" ? "high" : "low";
}
const THEME_OPTIONS = [
  { value: "system", label: "System", icon: "monitor" },
  { value: "light", label: "Light", icon: "sun" },
  { value: "dark", label: "Dark", icon: "moon" }
];

function titleFor(text, files) {
  const title = text.replace(/\s+/g, " ").trim() || files[0]?.name || "New chat";
  return title.length > 72 ? title.slice(0, 72) + "…" : title;
}

function chatIdFromPath(pathname) {
  return pathname.match(/^\/c\/([0-9a-f-]{36})\/?$/i)?.[1]?.toLowerCase() || null;
}

function chatPath(id) {
  return id ? "/c/" + id : "/";
}

function groupFor(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Yesterday";
  return "Previous";
}

function getConnection(health) {
  if (!health) return { title: "Connecting…", detail: "Checking API configuration", kind: "" };
  if (health.error) return { title: "Server unavailable", detail: health.error, kind: "warning" };
  if (!health.configured) return { title: "API key required", detail: "Set GEMINI_API_KEY on the server", kind: "warning" };
  const pool = health.poolSummary;
  if (pool && !pool.readyKeys) return { title: "Quota unavailable", detail: "Retry when an API route is ready", kind: "warning" };
  return {
    title: "API configured",
    detail: pool ? pool.readyKeys + "/" + pool.totalKeys + " keys ready · " + pool.readyRoutes + " routes" : "Ready to chat",
    kind: "ready"
  };
}

export default function ChatWorkspace({ author }) {
  const pathname = usePathname();
  const [chats, setChats] = useState([]);
  const chatsRef = useRef([]);
  const [activeId, setActiveId] = useState(null);
  const activeRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [historyReady, setHistoryReady] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [chatError, setChatError] = useState("");
  const [loadingChat, setLoadingChat] = useState(null);
  const [creating, setCreating] = useState(false);
  const [savingAction, setSavingAction] = useState(false);
  const [searchIds, setSearchIds] = useState([]);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [health, setHealth] = useState(null);
  const [model, setModel] = useState("auto");
  const [effort, setEffort] = useState("low");
  const [theme, setTheme] = useState("dark");
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [prompt, setPrompt] = useState("");
  const [files, setFiles] = useState([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [menu, setMenu] = useState(null);
  const [action, setAction] = useState(null);
  const [actionValue, setActionValue] = useState("");
  const [toast, setToast] = useState("");
  const [showScroll, setShowScroll] = useState(false);
  const [activeQuestionId, setActiveQuestionId] = useState(null);
  const requests = useRef(new Map());
  const drafts = useRef(new Map());
  const preferences = useRef({});
  const historyLoading = useRef(false);
  const loadSequence = useRef(0);
  const toastTimer = useRef(null);
  const scrollRef = useRef(null);
  const followBottom = useRef(true);
  const inputRef = useRef(null);
  const searchRef = useRef(null);
  const fileRef = useRef(null);
  const settingsRef = useRef(null);
  const actionRef = useRef(null);
  const menuRef = useRef(null);
  const chat = chats.find((item) => item.id === activeId);
  const messages = chat?.messages || [];
  const questions = messages.filter((message) => message.role === "user");
  const busy = messages.at(-1)?.status === "streaming";
  const ownBusy = busy && requests.current.has(activeId);
  const composerDisabled = !historyReady || creating || Boolean(chatError) || (activeId && loadingChat === activeId);
  const connection = getConnection(health);
  const modelOptions = [...new Set(["auto", ...(health?.models || []), health?.defaultModel, model].filter(Boolean))]
    .map((option) => ({
      value: option,
      label: option === "auto" ? "Auto" : option,
      description: option === "auto" ? "Choose a model for the task and reasoning level" : health?.modelDetails?.[option]?.description
    }));
  const effortOptions = EFFORT_OPTIONS.filter((option) => availableEfforts(model, health).includes(option.value));
  const selectedEffort = compatibleEffort(effort, model, health);

  function notify(message) {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 3000);
  }

  function changeChats(update) {
    chatsRef.current = update(chatsRef.current);
    setChats(chatsRef.current);
  }

  function updateChat(id, update) {
    changeChats((items) => items.map((item) => item.id === id ? update(item) : item));
  }

  function mergeChat(item) {
    changeChats((items) => {
      const existing = items.find((current) => current.id === item.id);
      return existing
        ? items.map((current) => current.id === item.id ? { ...current, ...item } : current)
        : [item, ...items];
    });
  }

  async function loadHistory() {
    if (historyLoading.current) return;
    historyLoading.current = true;
    setHistoryError("");
    try {
      let { chats: stored } = await conversationRequest();
      try {
        const legacy = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
        if (Array.isArray(legacy?.chats)) {
          for (const item of legacy.chats) await conversationRequest("", { method: "POST", body: item });
          ({ chats: stored } = await conversationRequest());
          localStorage.removeItem(STORAGE_KEY);
          if (window.location.pathname === "/" && stored.some((item) => item.id === legacy.activeId)) {
            window.history.replaceState(null, "", chatPath(legacy.activeId));
          }
        }
      } catch {
        notify("Some previous browser chats could not be imported. They are still stored locally.");
        try { ({ chats: stored } = await conversationRequest()); } catch {}
      }
      changeChats(() => stored);
      setHistoryReady(true);
    } catch (error) {
      setHistoryError(error.message);
    } finally {
      historyLoading.current = false;
    }
  }

  function updateReply(chatId, messageId, update) {
    updateChat(chatId, (item) => ({
      ...item,
      messages: item.messages.map((message) => message.id === messageId ? { ...message, ...update(message) } : message)
    }));
  }

  async function loadHealth() {
    try {
      const result = await healthRequest();
      setHealth(result);
      const savedModel = preferences.current.model;
      if (savedModel !== "auto" && !result.models?.includes(savedModel)) {
        setModel(result.defaultModel || "auto");
      }
      if (!preferences.current.effort) {
        const defaultEffort = result.defaultEffort === "off" ? "none" : result.defaultEffort;
        setEffort(EFFORT_OPTIONS.some((option) => option.value === defaultEffort) ? defaultEffort : "low");
      }
    } catch (error) {
      setHealth({ error: error.message || "Could not reach the chat API" });
    }
  }

  useEffect(() => {
    try {
      const savedPreferences = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || "{}");
      preferences.current = savedPreferences;
      if (savedPreferences.model) setModel(savedPreferences.model);
      if (EFFORT_OPTIONS.some((option) => option.value === savedPreferences.effort)) setEffort(savedPreferences.effort);
      if (["light", "dark", "system"].includes(savedPreferences.theme)) setTheme(savedPreferences.theme);
      setCollapsed(Boolean(savedPreferences.collapsed));
    } catch {
      notify("Saved browser data could not be restored.");
    }
    setReady(true);
    loadHealth();
    loadHistory();
  }, []);

  useEffect(() => {
    if (!historyReady) return;
    const id = chatIdFromPath(pathname);
    if (id !== activeRef.current) selectChat(id, false);
  }, [pathname, historyReady]);

  useEffect(() => {
    if (!historyReady || !query.trim()) {
      setSearchIds([]);
      return;
    }
    setSearchIds([]);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await conversationRequest("?q=" + encodeURIComponent(query.trim()), { signal: controller.signal });
        setSearchIds(result.chats.map((item) => item.id));
        changeChats((items) => [...items, ...result.chats.filter((item) => !items.some((current) => current.id === item.id))]);
      } catch {}
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, historyReady, historyVersion]);

  useEffect(() => {
    if (!activeId || !busy) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      if (!requests.current.has(activeId)) {
        try {
          const { chat: stored } = await conversationRequest("/" + activeId, { signal: controller.signal });
          if (!controller.signal.aborted && !requests.current.has(activeId) && activeRef.current === activeId) {
            mergeChat(stored);
            setChatError("");
          }
        } catch (error) {
          if (!controller.signal.aborted && activeRef.current === activeId && !requests.current.has(activeId)) {
            if (error.status === 404) selectChat(null);
            else setChatError(error.message);
          }
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1800);
    }
    timer = setTimeout(poll, 1800);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [activeId, busy]);

  useEffect(() => {
    if (!ready) return;

    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ model, effort, theme, collapsed }));
    } catch {}
  }, [model, effort, theme, collapsed, ready]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    function applyTheme() {
      document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme;
    }
    applyTheme();
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [theme]);

  useEffect(() => {
    if (followBottom.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    checkScroll();
  }, [chat, activeId]);

  useEffect(() => {
    const textarea = inputRef.current;
    if (textarea) {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
    }
  }, [prompt, activeId]);

  useEffect(() => {
    function dismiss(event) {
      if (!menuRef.current?.contains(event.target)) setMenu(null);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);

  useEffect(() => {
    function keydown(event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openSidebar();
        setTimeout(() => searchRef.current?.focus(), 30);
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        newChat();
      }
      if (event.key === "Escape") {
        setMenu(null);
        setMobileOpen(false);
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [prompt, files, activeId]);

  function openSidebar() {
    if (window.matchMedia("(max-width: 760px)").matches) setMobileOpen(true);
    else setCollapsed(false);
  }

  function closeSidebar() {
    if (window.matchMedia("(max-width: 760px)").matches) setMobileOpen(false);
    else setCollapsed(true);
  }

  async function selectChat(id, navigate = true) {
    if (readingFiles && navigate) {
      notify("Wait for the files to finish loading.");
      return;
    }
    if (activeRef.current !== id) {
      drafts.current.set(activeRef.current, { prompt, files });
      const draft = drafts.current.get(id);
      setPrompt(draft?.prompt || "");
      setFiles(draft?.files || []);
    }
    activeRef.current = id;
    setActiveId(id);
    if (navigate && window.location.pathname !== chatPath(id)) window.history.pushState(null, "", chatPath(id));
    setMenu(null);
    setMobileOpen(false);
    setChatError("");
    followBottom.current = true;
    setShowScroll(false);
    const sequence = ++loadSequence.current;
    if (id === null || requests.current.has(id)) {
      setLoadingChat(null);
      if (id === null) setTimeout(() => inputRef.current?.focus(), 0);
      return;
    }
    setLoadingChat(id);
    try {
      const { chat: stored } = await conversationRequest("/" + id);
      if (sequence === loadSequence.current && !requests.current.has(id)) mergeChat(stored);
    } catch (error) {
      if (sequence !== loadSequence.current) return;
      if (error.status === 404) {
        changeChats((items) => items.filter((item) => item.id !== id));
        activeRef.current = null;
        setActiveId(null);
        window.history.replaceState(null, "", "/");
        notify("This conversation is unavailable in your browser session.");
      } else {
        setChatError(error.message);
      }
    } finally {
      if (sequence === loadSequence.current) setLoadingChat(null);
    }
  }

  function newChat() {
    if (readingFiles) {
      notify("Wait for the files to finish loading.");
      return;
    }
    drafts.current.delete(null);
    if (activeRef.current === null) {
      if (window.location.pathname !== "/") window.history.pushState(null, "", "/");
      setPrompt("");
      setFiles([]);
      setMobileOpen(false);
      inputRef.current?.focus();
      return;
    }
    selectChat(null);
  }

  function checkScroll() {
    const area = scrollRef.current;
    if (!area || !area.clientHeight) return;
    const near = area.scrollHeight - area.scrollTop - area.clientHeight < 100;
    setShowScroll(!near);
    const anchors = area.querySelectorAll("[data-question-id]");
    const threshold = area.getBoundingClientRect().top + Math.min(100, area.clientHeight / 4);
    let current = anchors[0];
    for (const anchor of anchors) {
      if (anchor.getBoundingClientRect().top > threshold) break;
      current = anchor;
    }
    if (near) current = anchors[anchors.length - 1];
    setActiveQuestionId(current?.dataset.questionId || null);
  }

  function scrollToQuestion(id) {
    const area = scrollRef.current;
    const question = document.getElementById("question-" + id);
    if (!area || !question || !area.contains(question)) return;
    followBottom.current = false;
    setActiveQuestionId(id);
    const top = area.scrollTop + question.getBoundingClientRect().top - area.getBoundingClientRect().top - 24;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    area.scrollTo({ top: Math.max(0, top), behavior: reducedMotion || busy ? "instant" : "smooth" });
  }

  function scrollToBottom() {
    followBottom.current = true;
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    setShowScroll(false);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      notify("Copied to clipboard.");
    } catch {
      notify("Clipboard access is unavailable.");
    }
  }

  async function addFiles(selected) {
    if (readingFiles) return;
    setReadingFiles(true);
    const added = [];
    let total = files.reduce((sum, file) => sum + file.size, 0);
    try {
      for (const file of selected) {
        if (file.size > MAX_FILE_BYTES || total + file.size > MAX_ATTACHMENT_BYTES) {
          notify("Files must be under 100 KB each and 250 KB in total.");
          continue;
        }
        const content = await file.text();
        if (content.includes("\0") || (file.type && !file.type.startsWith("text/") && !/\.(md|json|js|ts|jsx|tsx|py|csv|html|css|xml|ya?ml|sql|sh|ps1|java|c|cpp|rs|go|log)$/i.test(file.name))) {
          notify("Only text and source code files are supported.");
          continue;
        }
        added.push({ name: file.name, content, size: file.size });
        total += file.size;
      }
      setFiles((existing) => [...existing, ...added]);
    } catch {
      notify("Could not read an attachment.");
    } finally {
      setReadingFiles(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function exportChat(item) {
    setMenu(null);
    try {
      const stored = item.messages ? item : (await conversationRequest("/" + item.id)).chat;
      const markdown = "# " + stored.title + "\n\n" + stored.messages.map((message) =>
        "## " + (message.role === "user" ? "You" : "Cortex") + "\n\n" + messageContent(message)).join("\n\n");
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = (stored.title.replace(/[^\p{L}\p{N}._-]+/gu, "-").slice(0, 70) || "cortex-chat") + ".md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      notify(error.message);
    }
  }

  function openAction(type, item) {
    setMenu(null);
    setAction({ type, item });
    setActionValue(type === "rename" ? item.title : "");
    actionRef.current?.showModal();
  }

  async function confirmAction(event) {
    event.preventDefault();
    if (!action || savingAction) return;
    const { type, item } = action;
    if (type === "rename" && !actionValue.trim()) return;
    setSavingAction(true);
    try {
      if (type === "rename") {
        const { chat: stored } = await conversationRequest("/" + item.id, { method: "PATCH", body: { title: actionValue.trim() } });
        updateChat(item.id, (current) => ({ ...current, title: stored.title }));
      } else if (type === "delete") {
        await conversationRequest("/" + item.id, { method: "DELETE" });
        requests.current.get(item.id)?.abort();
        drafts.current.delete(item.id);
        changeChats((items) => items.filter((current) => current.id !== item.id));
        if (activeRef.current === item.id) {
          window.history.pushState(null, "", "/");
          selectChat(null, false);
          drafts.current.delete(item.id);
        }
      } else {
        await conversationRequest("", { method: "DELETE" });
        for (const controller of requests.current.values()) controller.abort();
        changeChats(() => []);
        drafts.current.clear();
        window.history.pushState(null, "", "/");
        selectChat(null, false);
        drafts.current.clear();
        setPrompt("");
        setFiles([]);
      }
      setHistoryVersion((version) => version + 1);
      actionRef.current.close();
    } catch (error) {
      notify(error.message);
    } finally {
      setSavingAction(false);
    }
  }

  async function generate(chatId, previous, operation) {
    if (requests.current.has(chatId)) return;
    const original = chatsRef.current.find((item) => item.id === chatId);
    if (!original) return;
    const controller = new AbortController();
    requests.current.set(chatId, controller);
    const replyId = crypto.randomUUID();
    updateChat(chatId, (item) => ({
      ...item, updated: Date.now(),
      messages: [...previous, { id: replyId, role: "assistant", content: "", status: "streaming", activity: "Connecting…" }]
    }));
    if (activeRef.current === chatId) followBottom.current = true;
    let accepted = false;
    let saved = false;
    try {
      await streamChat({ chatId, revision: original.revision, replyId, ...operation }, model, selectedEffort, controller.signal, (event, payload) => {
        if (event === "chat") {
          accepted = true;
          updateChat(chatId, (item) => ({ ...item, revision: payload.revision, updated: payload.updated }));
          return;
        }
        if ((event === "done" || event === "error") && Number.isInteger(payload.revision)) {
          saved = true;
          updateChat(chatId, (item) => ({ ...item, revision: payload.revision, updated: payload.updated }));
        }
        updateReply(chatId, replyId, (message) => {
          if (event === "delta") return { content: message.content + (payload.text || ""), activity: "Responding…" };
          if (event === "thinking") return { activity: "Thinking…" };
          if (event === "meta" && payload.autoSelected) return { model: payload.autoSelected.model, activity: "Thinking…" };
          if (event === "model") return { model: payload.model, effort: payload.effort, activity: "Thinking…" };
          if (event === "retry") return {
            model: payload.model || message.model,
            activity: payload.status === 429 ? "Rate limited · waiting to retry…" : "Model busy · retrying…"
          };
          if (event === "rotation") return {
            model: payload.toModel,
            activity: payload.toModel && payload.toModel !== payload.fromModel
              ? "Switching to " + formatModelDisplayName(payload.toModel) + "…"
              : "Switching API route…"
          };
          if (event === "steps" && Array.isArray(payload.steps)) return { steps: payload.steps, activity: "Working…" };
          if (event === "done") return {
            status: message.content ? "complete" : "error",
            error: message.content ? undefined : "No answer was returned. Try regenerating the response.",
            model: payload.model || message.model,
            effort: payload.effort || message.effort,
            elapsedMs: payload.elapsedMs,
            tokens: payload.usage?.hasReportedUsage ? payload.usage.totalTokens : undefined,
            reasoningTokens: payload.usage?.reasoningTokens,
            reasoningTokensEstimated: payload.usage?.reasoningTokensEstimated
          };
          return {};
        });
        if (event === "done" && payload.poolSummary) setHealth((current) => current ? { ...current, poolSummary: payload.poolSummary } : current);
      });
    } catch (error) {
      if (!accepted) {
        updateChat(chatId, (item) => ({ ...item, messages: original.messages, updated: original.updated }));
        if (operation.operation === "append" && activeRef.current === chatId) {
          setPrompt((current) => current || operation.message.content);
          setFiles((current) => current.length ? current : operation.message.files);
        }
        if (!controller.signal.aborted) notify(error.message);
      } else {
        updateReply(chatId, replyId, () => ({
          status: controller.signal.aborted ? "stopped" : "error",
          error: controller.signal.aborted ? undefined : error.message || "Request failed. Please retry."
        }));
      }
    } finally {
      requests.current.delete(chatId);
      if (!saved && chatsRef.current.some((item) => item.id === chatId)) {
        try {
          const { chat: stored } = await conversationRequest("/" + chatId);
          if (!requests.current.has(chatId) && chatsRef.current.some((item) => item.id === chatId)) mergeChat(stored);
        } catch {}
      }
      setHistoryVersion((version) => version + 1);
    }
  }

  async function sendPrompt(event) {
    event?.preventDefault();
    if (busy) {
      requests.current.get(activeId)?.abort();
      return;
    }
    const text = prompt.trim();
    if ((!text && !files.length) || readingFiles || composerDisabled || requests.current.has(activeId)) return;
    if (text === "/new" || text === "/clear") {
      newChat();
      setPrompt("");
      return;
    }
    if (text === "/help") {
      setPrompt("");
      settingsRef.current.showModal();
      return;
    }
    const userMessage = { id: crypto.randomUUID(), role: "user", content: text, files };
    let id = activeId;
    if (!id) {
      id = crypto.randomUUID();
      setCreating(true);
      try {
        const { chat: stored } = await conversationRequest("", {
          method: "POST", body: { id, title: titleFor(text, files), updated: Date.now(), messages: [] }
        });
        mergeChat(stored);
        if (activeRef.current === null) {
          activeRef.current = id;
          setActiveId(id);
          window.history.pushState(null, "", chatPath(id));
          drafts.current.delete(null);
        }
      } catch (error) {
        notify(error.message);
        return;
      } finally {
        setCreating(false);
      }
    }
    const previous = chatsRef.current.find((item) => item.id === id)?.messages || [];
    if (activeRef.current === id) {
      setPrompt("");
      setFiles([]);
    }
    drafts.current.delete(id);
    generate(id, [...previous, userMessage], { operation: "append", message: userMessage });
  }

  function editMessage(index, content) {
    if (!chat || busy) return;
    const previous = messages.slice(0, index + 1);
    previous[index] = { ...previous[index], content };
    generate(chat.id, previous, { operation: "edit", messageId: previous[index].id, content });
  }

  const matching = chats.filter((item) => {
    const term = query.trim().toLowerCase();
    return !term || item.title.toLowerCase().includes(term) ||
      searchIds.includes(item.id) || item.messages?.some((message) => message.content.toLowerCase().includes(term));
  }).sort((a, b) => b.updated - a.updated);

  return (
    <div className={"app-shell" + (collapsed ? " sidebar-collapsed" : "") + (mobileOpen ? " mobile-sidebar" : "")}>
      <IconLibrary />
      <div className="backdrop" hidden={!mobileOpen} onClick={closeSidebar} />
      <aside className="sidebar" aria-label="Conversations">
        <div className="sidebar-top">
          <button className="brand" onClick={newChat}><span className="brand-mark"><Icon name="cortex" /></span><span>Cortex<span className="brand-period">.</span></span></button>
          <IconButton icon="panel" label="Close sidebar" onClick={closeSidebar} />
        </div>
        <button className="new-chat" onClick={newChat}><Icon name="plus" /><span>New chat</span><span className="key-hint">Ctrl ⇧ O</span></button>
        <label className="search-box"><Icon name="search" /><input ref={searchRef} type="search" placeholder="Search chats" aria-label="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} /><kbd>Ctrl K</kbd></label>
        <div className="history-heading">Conversations</div>
        <nav className="history-list" aria-label="Chat history">
          {!matching.length && <p className="history-empty">{historyError ? "Conversation history unavailable." : !historyReady ? "Loading your conversations…" : query ? "No matching conversations." : "Your recent chats will appear here."}</p>}
          {matching.map((item, index) => {
            const group = groupFor(item.updated);
            return (
              <div key={item.id}>
                {(index === 0 || group !== groupFor(matching[index - 1].updated)) && <div className="history-group">{group}</div>}
                <div className={"history-row" + (activeId === item.id ? " active" : "")}>
                  <button className="history-chat" title={item.title} onClick={() => selectChat(item.id)} aria-current={activeId === item.id ? "page" : undefined}><Icon name="chat" /><span>{item.title}</span></button>
                  <IconButton icon="more" label={"Options for " + item.title} className="history-more" onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenu(menu?.id === item.id ? null : { id: item.id, top: Math.max(8, Math.min(rect.bottom + 3, window.innerHeight - 170)), left: Math.max(8, rect.right - 168) });
                  }} />
                </div>
              </div>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <div className={"connection " + connection.kind}><span className="status-dot" /><div><strong>{connection.title}</strong><small>{connection.detail}</small></div></div>
          <button className="settings-button" onClick={() => settingsRef.current.showModal()}><Icon name="settings" /><span>Settings</span></button>
        </div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div className="topbar-left">
            <IconButton id="openSidebar" icon="panel" label="Open sidebar" onClick={openSidebar} />
            <SelectMenu className="model-picker" prefix="Cortex" label="Select model" value={model} options={modelOptions}
              onChange={(value) => {
                const nextEffort = compatibleEffort(effort, value, health);
                preferences.current.model = value;
                preferences.current.effort = nextEffort;
                setModel(value);
                setEffort(nextEffort);
              }} />
          </div>
          <div className="topbar-right">
            <span className="local-label">Personal workspace</span>
            {chat && <IconButton icon="download" label="Export conversation" onClick={() => exportChat(chat)} />}
            <IconButton className="topbar-settings" icon="gear" label="Open settings" onClick={() => settingsRef.current.showModal()} />
          </div>
        </header>
        <div className={"chat-layout" + (!messages.length ? " empty" : "")}>
          <div className={"transcript-frame" + (questions.length ? " has-questions" : "")}>
            <div className="scroll-area" ref={scrollRef} onScroll={() => {
              const area = scrollRef.current;
              followBottom.current = area.scrollHeight - area.scrollTop - area.clientHeight < 100;
              checkScroll();
            }}>
              <div className="stream" aria-label="Conversation">
                {messages.map((message, index) => (
                  <ChatMessage key={message.id} message={message} last={index === messages.length - 1} busy={busy} copy={copy}
                    onEdit={(content) => editMessage(index, content)}
                    onRetry={() => generate(chat.id, messages.slice(0, index), { operation: "retry" })} />
                ))}
              </div>
            </div>
            {questions.length > 0 && <QuestionRail key={activeId} questions={questions} activeId={activeQuestionId} onSelect={scrollToQuestion} />}
          </div>
          <section className="welcome">
            <span className="welcome-mark"><Icon name="cortex" /></span>
            <h1>What are we working on?</h1>
            <p>Ask a question, explore an idea, or work through code.</p>
          </section>
          <div className="composer-section">
            {showScroll && messages.length > 0 && <IconButton className="scroll-button" icon="down" label="Scroll to latest" onClick={scrollToBottom} />}
            {(historyError || chatError) && <div className="storage-notice" role="alert"><span>{historyError || chatError}</span><button className="secondary-button" onClick={() => historyError ? loadHistory() : selectChat(activeId, false)}>Retry</button></div>}
            {!historyError && !chatError && (!historyReady || loadingChat || creating) && <div className="storage-loading" role="status">{creating ? "Creating conversation…" : "Loading conversations…"}</div>}
            {busy && !ownBusy && <div className="storage-loading" role="status">This response is generating in another tab.</div>}
            <form className="composer" onSubmit={sendPrompt} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)); }}>
              {files.length > 0 && <div className="attachments">{files.map((file, index) => <AttachmentChip key={index} name={file.name} onRemove={() => setFiles((items) => items.filter((_, i) => i !== index))} />)}</div>}
              <textarea ref={inputRef} rows={2} placeholder="Message Cortex…" aria-label="Message Cortex" value={prompt} disabled={Boolean(chatError) || Boolean(activeId && loadingChat === activeId)} onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!busy) sendPrompt(); } }} />
              <div className="composer-toolbar">
                <div className="composer-tools">
                  <IconButton className="attach-button" icon="clip" label="Attach a text or code file" disabled={readingFiles} onClick={() => fileRef.current.click()} />
                  <input type="file" ref={fileRef} multiple accept="text/*,.md,.json,.js,.ts,.jsx,.tsx,.py,.csv,.html,.css,.xml,.yaml,.yml,.sql,.sh,.ps1,.java,.c,.cpp,.rs,.go,.log" hidden onChange={(event) => addFiles(Array.from(event.target.files))} />
                  <SelectMenu className="effort-picker" label="Reasoning effort" value={selectedEffort} options={effortOptions} placement="top"
                    onChange={(value) => { preferences.current.effort = value; setEffort(value); }} />
                </div>
                <button className="send-button" type="submit" title={busy ? "Stop generating" : "Send message"} aria-label={busy ? "Stop generating" : "Send message"} disabled={busy ? !ownBusy : Boolean(composerDisabled || (!prompt.trim() && !files.length) || readingFiles)}><Icon name={busy ? "stop" : "arrow"} /></button>
              </div>
            </form>
            <div className="suggestions">
              {SUGGESTIONS.map((suggestion) => <button key={suggestion.label} className="suggestion" onClick={() => { setPrompt(suggestion.prompt); inputRef.current.focus(); }}><Icon name={suggestion.icon} /><span>{suggestion.label}</span><Icon name="right" className="card-arrow" /></button>)}
            </div>
            <p className="composer-note">
              <span>Cortex can make mistakes. Check important information.</span>
              <span className="creator-credit">Developed by <a href={author.url} target="_blank" rel="noopener noreferrer">{author.name}</a></span>
            </p>
          </div>
        </div>
      </main>

      {menu && <div ref={menuRef} className="chat-menu" style={{ top: menu.top, left: menu.left }}>
        <button onClick={() => openAction("rename", chats.find((item) => item.id === menu.id))}><Icon name="write" />Rename</button>
        <button onClick={() => { copy(window.location.origin + chatPath(menu.id)); setMenu(null); }}><Icon name="link" />Copy chat link</button>
        <button onClick={() => exportChat(chats.find((item) => item.id === menu.id))}><Icon name="download" />Export</button>
        <button className="danger" onClick={() => openAction("delete", chats.find((item) => item.id === menu.id))}><Icon name="trash" />Delete</button>
      </div>}
      <dialog ref={settingsRef} className="dialog">
        <div className="dialog-head"><h2>Settings</h2><IconButton icon="close" label="Close settings" onClick={() => settingsRef.current.close()} /></div>
        <div className="setting-row"><div><strong>Appearance</strong><p>Choose how Cortex looks.</p></div><SelectMenu className="theme-picker" label="Appearance" value={theme} options={THEME_OPTIONS} onChange={setTheme} /></div>
        <div className="setting-row"><div><strong>Conversation history</strong><p>Chats are saved to MongoDB for this browser session.</p></div><button className="secondary-button danger" onClick={() => { settingsRef.current.close(); openAction("clear"); }} disabled={!chats.length}>Clear all</button></div>
        <div className="setting-row"><div><strong>API connection</strong><p>{connection.title} · {connection.detail}</p></div><button className="secondary-button" onClick={loadHealth}>Refresh</button></div>
        <div className="setting-row shortcuts"><div><strong>Keyboard shortcuts</strong><p>Enter to send · Shift+Enter for a new line<br />Ctrl/⌘ + K to search · Ctrl/⌘ + Shift + O for new chat<br />/new and /clear start a new chat · /help opens settings</p></div></div>
      </dialog>
      <dialog ref={actionRef} className="dialog small-dialog">
        <form onSubmit={confirmAction}>
          <div className="dialog-head"><h2>{action?.type === "rename" ? "Rename conversation" : action?.type === "delete" ? "Delete conversation?" : "Clear all conversations?"}</h2><IconButton icon="close" label="Close dialog" onClick={() => actionRef.current.close()} /></div>
          <p>{action?.type === "rename" ? "Choose a name for this conversation." : "This permanently deletes the saved conversation history."}</p>
          {action?.type === "rename" && <input aria-label="Conversation name" maxLength={100} value={actionValue} onChange={(event) => setActionValue(event.target.value)} autoFocus required />}
          <div className="dialog-actions"><button type="button" className="secondary-button" disabled={savingAction} onClick={() => actionRef.current.close()}>Cancel</button><button type="submit" disabled={savingAction} className={"primary-button" + (action?.type !== "rename" ? " danger" : "")}>{savingAction ? "Saving…" : action?.type === "rename" ? "Save" : "Delete"}</button></div>
        </form>
      </dialog>
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}
