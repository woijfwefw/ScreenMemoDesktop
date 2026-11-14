// ScreenMemo browser extension — phase 1 (tabs / webNavigation / downloads).
//
// Collects only browser-level facts: which tab is active in which window, which window has focus,
// committed navigations (with how they were started), audible state and downloads. It never injects
// scripts into pages and never reads page content, form fields or what you type.
//
// Everything goes to the ScreenMemo desktop app on this computer through Native Messaging
// (host "com.screenmemo.browser"); nothing is sent over the network. Privacy rules (excluded
// domains, private windows) are applied by the host before anything is written; private-window
// URLs and titles are also dropped here before they leave the browser.

const HOST = "com.screenmemo.browser";
const PROTOCOL = 1;
const CHECKPOINT_MS = 5 * 60_000;
const QUEUE_MAX = 500;
const QUEUE_MAX_AGE_MS = 10 * 60_000;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 10 * 60_000;
const TITLE_DEBOUNCE_MS = 500;

const state = {
  port: null,
  connected: false,
  connecting: false,
  sessionId: null,
  connectedAt: null,
  policy: { enabled: true, skipIncognito: true },
  lastError: null,
  retryAt: 0,
  retryDelay: RETRY_MIN_MS,
  sent: 0,
  queue: [],
  checkpointTimer: null,
  titleTimers: new Map(),
};

function firefox() {
  const match = /Firefox\/(\d+)/.exec(navigator.userAgent);
  return match ? { browser: "firefox", version: match[1] } : null;
}

function detectBrowser() {
  const brands = (navigator.userAgentData?.brands ?? []).map((b) => ({ name: b.brand.toLowerCase(), version: b.version }));
  const pick = (test, id) => {
    const hit = brands.find((b) => test(b.name));
    return hit ? { browser: id, version: hit.version } : null;
  };
  return pick((n) => n.includes("edge"), "edge")
    ?? pick((n) => n.startsWith("opera"), "opera")
    ?? pick((n) => n === "brave", "brave")
    ?? pick((n) => n.includes("vivaldi"), "vivaldi")
    ?? pick((n) => n === "google chrome", "chrome")
    ?? firefox()
    ?? pick((n) => n === "chromium", "chromium")
    ?? { browser: "chromium", version: null };
}

async function sourceId() {
  const stored = await chrome.storage.local.get("sourceId");
  if (typeof stored.sourceId === "string") return stored.sourceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ sourceId: id });
  return id;
}

function updateBadge() {
  const text = state.connected ? "" : state.lastError ? "!" : "";
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#B3261E" }).catch(() => {});
}

async function connect() {
  if (state.port || state.connecting || Date.now() < state.retryAt) return;
  state.connecting = true;
  try {
    const source = await sourceId();
    const { browser, version } = detectBrowser();
    const port = chrome.runtime.connectNative(HOST);
    state.port = port;
    port.onMessage.addListener(onHostMessage);
    port.onDisconnect.addListener(() => {
      state.lastError = chrome.runtime.lastError?.message ?? "Disconnected";
      state.port = null;
      state.connected = false;
      state.sessionId = null;
      clearInterval(state.checkpointTimer);
      state.checkpointTimer = null;
      state.retryAt = Date.now() + state.retryDelay;
      setTimeout(connect, state.retryDelay + 50);
      state.retryDelay = Math.min(RETRY_MAX_MS, state.retryDelay * 2);
      updateBadge();
    });
    port.postMessage({
      type: "hello",
      v: PROTOCOL,
      source,
      browser,
      browserVersion: version,
      extensionVersion: chrome.runtime.getManifest().version,
      platform: navigator.userAgentData?.platform ?? null,
    });
  } catch (error) {
    state.lastError = String(error?.message ?? error);
    state.port = null;
    state.retryAt = Date.now() + state.retryDelay;
    updateBadge();
  } finally {
    state.connecting = false;
  }
}

function onHostMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "welcome") {
    state.connected = true;
    state.sessionId = message.sessionId ?? null;
    state.connectedAt = Date.now();
    state.policy = { ...state.policy, ...(message.policy ?? {}) };
    state.lastError = null;
    state.retryDelay = RETRY_MIN_MS;
    updateBadge();
    // Queued events first, then a fresh snapshot, so the newest state is the last thing written.
    const cutoff = Date.now() - QUEUE_MAX_AGE_MS;
    const queued = state.queue.filter((event) => event.ts >= cutoff);
    state.queue = [];
    if (queued.length > 0) post({ type: "batch", events: queued }, queued.length);
    checkpoint();
    clearInterval(state.checkpointTimer);
    state.checkpointTimer = setInterval(checkpoint, CHECKPOINT_MS);
  } else if (message.type === "policy") {
    state.policy = { ...state.policy, ...(message.policy ?? {}) };
  } else if (message.type === "error") {
    console.warn("ScreenMemo host error:", message.message);
  }
}

function post(message, count) {
  try {
    state.port.postMessage(message);
    state.sent += count;
    return true;
  } catch {
    return false;
  }
}

function send(event) {
  if (state.connected && state.port && post({ type: "event", event }, 1)) return;
  state.queue.push(event);
  if (state.queue.length > QUEUE_MAX) state.queue.shift();
  connect();
}

/** Only the fields ScreenMemo uses. Private-window tabs lose URL and title here unless the user allowed them in the app. */
function tabInfo(tab) {
  if (!tab || typeof tab.id !== "number" || tab.id < 0) return null;
  const hide = tab.incognito && state.policy.skipIncognito;
  return {
    id: tab.id,
    windowId: tab.windowId,
    incognito: tab.incognito === true,
    audible: tab.audible === true,
    url: hide ? undefined : tab.url,
    title: hide ? undefined : tab.title,
  };
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function getWindow(windowId) {
  try {
    return await chrome.windows.get(windowId);
  } catch {
    return null;
  }
}

async function checkpoint() {
  const ts = Date.now();
  let windows;
  try {
    windows = await chrome.windows.getAll({ populate: true });
  } catch {
    return;
  }
  send({
    kind: "checkpoint",
    ts,
    windows: windows.map((w) => ({
      windowId: w.id,
      focused: w.focused === true,
      incognito: w.incognito === true,
      tab: tabInfo(w.tabs?.find((t) => t.active)),
    })),
  });
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const ts = Date.now();
  const tab = await getTab(tabId);
  if (!tab) return;
  const win = await getWindow(windowId);
  send({ kind: "tab_activated", ts, tab: tabInfo(tab), focused: win ? win.focused === true : null });
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const ts = Date.now();
  if (tab.active && "url" in change) {
    clearTimeout(state.titleTimers.get(tabId));
    state.titleTimers.delete(tabId);
    send({ kind: "tab_updated", ts, tab: tabInfo(tab), focused: null });
  } else if (tab.active && "title" in change) {
    // Some pages animate their title; coalesce bursts into one event.
    clearTimeout(state.titleTimers.get(tabId));
    state.titleTimers.set(tabId, setTimeout(async () => {
      state.titleTimers.delete(tabId);
      const fresh = await getTab(tabId);
      if (fresh?.active) send({ kind: "tab_updated", ts: Date.now(), tab: tabInfo(fresh), focused: null });
    }, TITLE_DEBOUNCE_MS));
  } else if ("audible" in change) {
    send({ kind: "tab_audible", ts, tab: tabInfo(tab) });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(state.titleTimers.get(tabId));
  state.titleTimers.delete(tabId);
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  const ts = Date.now();
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    send({ kind: "window_focus", ts, windowId: -1 });
    return;
  }
  const win = await getWindow(windowId);
  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, windowId });
  } catch {
    tab = null;
  }
  send({ kind: "window_focus", ts, windowId, incognito: win?.incognito === true, tab: tabInfo(tab) });
});

chrome.windows.onRemoved.addListener((windowId) => {
  send({ kind: "window_removed", ts: Date.now(), windowId });
});

async function navigation(details, via) {
  if (details.frameId !== 0) return;
  if (details.documentLifecycle && details.documentLifecycle !== "active") return; // prerender, back/forward cache
  const ts = Number.isFinite(details.timeStamp) ? Math.round(details.timeStamp) : Date.now();
  const tab = await getTab(details.tabId);
  if (!tab) return;
  const hide = tab.incognito && state.policy.skipIncognito;
  send({
    kind: "navigation",
    ts,
    via,
    tabId: details.tabId,
    windowId: tab.windowId,
    incognito: tab.incognito === true,
    url: hide ? undefined : details.url,
    transition: hide ? undefined : details.transitionType,
    qualifiers: hide ? [] : details.transitionQualifiers ?? [],
  });
}

chrome.webNavigation.onCommitted.addListener((details) => navigation(details, "commit"));
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => navigation(details, "history"));

function download(item) {
  if (item.incognito && state.policy.skipIncognito) return;
  send({
    kind: "download",
    ts: Date.now(),
    download: {
      id: item.id,
      url: item.url,
      finalUrl: item.finalUrl,
      referrer: item.referrer,
      filename: item.filename,
      mime: item.mime,
      totalBytes: item.totalBytes,
      fileSize: item.fileSize,
      state: item.state,
      danger: item.danger,
      error: item.error,
      incognito: item.incognito === true,
      startTime: item.startTime,
      endTime: item.endTime,
    },
  });
}

chrome.downloads.onCreated.addListener(download);
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || delta.state.current === "in_progress") return;
  try {
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (item) download(item);
  } catch {
    // The download record was removed in the meantime.
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "reconnect") {
    state.retryAt = 0;
    state.retryDelay = RETRY_MIN_MS;
    connect();
  }
  if (message?.type === "status" || message?.type === "reconnect") {
    sendResponse({
      connected: state.connected,
      connecting: state.connecting || (state.port !== null && !state.connected),
      sessionId: state.sessionId,
      connectedAt: state.connectedAt,
      browser: detectBrowser().browser,
      sent: state.sent,
      queued: state.queue.length,
      lastError: state.lastError,
      retryAt: state.retryAt,
      policy: state.policy,
    });
  }
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
