// ScreenMemo browser extension — phase 1 (tabs / webNavigation / optional downloads).
//
// Collects only browser-level facts: which tab is active in which window, which window has focus,
// committed navigations (with how they were started), audible state and — only after the user grants
// the optional "downloads" permission in the popup and turns it on in ScreenMemo — downloads. It never
// injects scripts into pages and never reads page content, form fields or what you type.
//
// Everything goes to the ScreenMemo desktop app on this computer through Native Messaging
// (host "com.screenmemo.browser"); nothing is sent over the network. Privacy rules (excluded
// domains, private windows, search terms, downloads) are applied by the host before anything is
// written; private-window URLs and titles are also dropped here before they leave the browser.
//
// Robustness notes (why the code below looks the way it does):
//   - URL / title changes of the active tab are taken from tabs.onUpdated, but the tab is treated as
//     active if either the event's tab snapshot says so or our own window → active-tab map does, and a
//     finished load (status "complete") or a replaced tab re-reads the tab and sends an update if the
//     address or title differs from what was last sent. A navigation whose url/title change is not
//     reported in changeInfo (prerendered or restored pages) is therefore not lost.
//   - Navigations are accepted for the outermost frame (frameId 0 or frameType "outermost_frame") and
//     only the lifecycles that are known not to be the visible page (prerender, cached,
//     pending_deletion) are skipped — an empty or new lifecycle value no longer drops every commit.
//   - Queued events expire by the time they were queued, not by their own timestamp, and the queue and
//     the counters live in chrome.storage.session (memory only, never on disk) so a service-worker
//     restart while the app is unreachable does not lose them.
//   - Every listener counts what it saw, sent and skipped (and why); the popup shows these counts so a
//     missing kind of event can be checked live. Every event that is seen ends up in exactly one of
//     those buckets: an address / title change that is folded into a later re-read counts as "merged".
//   - Addresses, titles and file names are cut before they are sent (a data: address can be megabytes;
//     ScreenMemo keeps at most 2048 characters of it anyway), checkpoints carry at most 100 windows, and
//     queued events are sent in batches of at most 2 MiB, well below the 4 MiB the app accepts per message.

const HOST = "com.screenmemo.browser";
/** 2: hello / checkpoint carry incognitoAllowed; tab info and navigations carry active; policy carries reason */
const PROTOCOL = 2;
const CHECKPOINT_MS = 5 * 60_000;
const QUEUE_MAX = 500;
const QUEUE_MAX_AGE_MS = 10 * 60_000;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 10 * 60_000;
const TITLE_DEBOUNCE_MS = 500;
/** After a load finishes, re-read the tab after this long (titles often settle right after "complete") */
const SETTLE_MS = 300;
/** webNavigation timestamps further than this from the worker clock are replaced by the worker clock */
const TIMESTAMP_SANE_MS = 10 * 60_000;
/** Document lifecycles that are not the page the user sees */
const HIDDEN_LIFECYCLES = new Set(["prerender", "cached", "pending_deletion"]);
const PERSIST_DEBOUNCE_MS = 1000;
/** Longest address / title / file name sent (ScreenMemo keeps at most 2048 / 500 characters and only the file's name) */
const URL_MAX = 8192;
const TITLE_MAX = 2048;
const FILENAME_MAX = 1024;
/** The app reads the first 100 windows of a checkpoint */
const CHECKPOINT_WINDOWS_MAX = 100;
/** One message to the app stays below this (the app skips messages over 4 MiB) */
const MESSAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Room for the batch envelope around the events */
const ENVELOPE_BYTES = 64;

const state = {
  port: null,
  connected: false,
  connecting: false,
  sessionId: null,
  connectedAt: null,
  policy: { enabled: true, skipIncognito: true, recordDownloads: false, reason: null },
  /** true once the host told us its rules (welcome / policy) on some connection of this worker */
  policyKnown: false,
  lastError: null,
  /** last error the host itself reported (e.g. it could not open its database) */
  hostError: null,
  retryAt: 0,
  retryDelay: RETRY_MIN_MS,
  retryTimer: null,
  /** [{ event, at }] — at = when it was queued */
  queue: [],
  checkpointTimer: null,
  tabTimers: new Map(),
  /** windowId → active tabId, kept from onActivated / onCreated / onUpdated / checkpoints */
  activeTabs: new Map(),
  /** tabId → "url\ntitle\nincognito" last sent for that tab (skip identical tab_updated rows) */
  lastSent: new Map(),
  downloadsAttached: false,
  stats: { since: Date.now(), seen: {}, sent: {}, skipped: {} },
};

// ---------------------------------------------------------------------------------------------------
// Counters and session persistence

const sessionStore = chrome.storage?.session ?? null;
let persistTimer = null;

function schedulePersist() {
  if (!sessionStore || persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    // Never overwrite what an earlier worker left before it has been merged in
    await restored;
    sessionStore.set({ queue: state.queue, stats: state.stats }).catch(() => {});
  }, PERSIST_DEBOUNCE_MS);
}

function bump(bucket, key, n = 1) {
  bucket[key] = (bucket[key] ?? 0) + n;
  schedulePersist();
}
const seen = (kind) => bump(state.stats.seen, kind);
const skip = (kind, reason) => bump(state.stats.skipped, `${kind}:${reason}`);

// ---------------------------------------------------------------------------------------------------
// Size limits

/** Cut a string to its first max characters (non-strings pass through) */
const clip = (value, max) => (typeof value === "string" && value.length > max ? value.slice(0, max) : value);
/** Cut a path to its last max characters: the app only keeps the file name at the end */
const clipTail = (value, max) => (typeof value === "string" && value.length > max ? value.slice(-max) : value);

const encoder = new TextEncoder();
/** Size of a value as the UTF-8 JSON Native Messaging sends */
function byteSize(value) {
  try {
    return encoder.encode(JSON.stringify(value)).length;
  } catch {
    return Infinity;
  }
}
const tooLarge = (event) => byteSize(event) > MESSAGE_MAX_BYTES - ENVELOPE_BYTES;

function mergeCounts(a, b) {
  const out = { ...a };
  for (const [key, value] of Object.entries(b ?? {})) if (typeof value === "number") out[key] = (out[key] ?? 0) + value;
  return out;
}

/** Restore what an earlier instance of this worker left (same browser session only) */
const restored = (async () => {
  if (!sessionStore) return;
  try {
    const saved = await sessionStore.get(["queue", "stats"]);
    if (Array.isArray(saved.queue)) {
      const valid = saved.queue.filter((q) => q && typeof q.at === "number" && q.event && typeof q.event.kind === "string");
      state.queue = [...valid, ...state.queue].slice(-QUEUE_MAX);
    }
    const s = saved.stats;
    if (s && typeof s === "object") {
      state.stats = {
        since: typeof s.since === "number" ? Math.min(s.since, state.stats.since) : state.stats.since,
        seen: mergeCounts(s.seen, state.stats.seen),
        sent: mergeCounts(s.sent, state.stats.sent),
        skipped: mergeCounts(s.skipped, state.stats.skipped),
      };
    }
  } catch {
    // storage.session unavailable: counters start from zero
  }
})();

// ---------------------------------------------------------------------------------------------------
// Environment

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

/** Whether the user let this extension run in private / InPrivate windows (otherwise it cannot see them at all) */
async function incognitoAllowed() {
  try {
    return await chrome.extension.isAllowedIncognitoAccess();
  } catch {
    return null;
  }
}

async function downloadsAllowed() {
  try {
    return await chrome.permissions.contains({ permissions: ["downloads"] });
  } catch {
    return null;
  }
}

function updateBadge() {
  const text = state.connected ? "" : state.lastError ? "!" : "";
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#B3261E" }).catch(() => {});
}

// ---------------------------------------------------------------------------------------------------
// Connection

function scheduleRetry() {
  state.retryAt = Date.now() + state.retryDelay;
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(connect, state.retryDelay + 50);
  state.retryDelay = Math.min(RETRY_MAX_MS, state.retryDelay * 2);
}

function dropConnection(port, reason) {
  if (state.port !== port) return;
  state.lastError = reason;
  state.port = null;
  state.connected = false;
  state.sessionId = null;
  clearInterval(state.checkpointTimer);
  state.checkpointTimer = null;
  scheduleRetry();
  updateBadge();
}

async function connect() {
  if (state.port || state.connecting || Date.now() < state.retryAt) return;
  state.connecting = true;
  try {
    const [source, incognito, downloads] = await Promise.all([sourceId(), incognitoAllowed(), downloadsAllowed()]);
    if (state.port) return;
    const { browser, version } = detectBrowser();
    const port = chrome.runtime.connectNative(HOST);
    state.port = port;
    port.onMessage.addListener(onHostMessage);
    port.onDisconnect.addListener(() => dropConnection(port, chrome.runtime.lastError?.message ?? "Disconnected"));
    port.postMessage({
      type: "hello",
      v: PROTOCOL,
      source,
      browser,
      browserVersion: version,
      extensionVersion: chrome.runtime.getManifest().version,
      platform: navigator.userAgentData?.platform ?? null,
      incognitoAllowed: incognito,
      downloadsAllowed: downloads,
    });
  } catch (error) {
    state.lastError = String(error?.message ?? error);
    state.port = null;
    scheduleRetry();
    updateBadge();
  } finally {
    state.connecting = false;
  }
}

function setPolicy(policy) {
  const p = policy && typeof policy === "object" ? policy : {};
  state.policy = {
    enabled: p.enabled !== false,
    skipIncognito: p.skipIncognito !== false,
    recordDownloads: p.recordDownloads === true,
    reason: typeof p.reason === "string" ? p.reason : null,
  };
  state.policyKnown = true;
}

function onHostMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "welcome") {
    onWelcome(message);
  } else if (message.type === "policy") {
    const wasRecording = state.policyKnown && state.policy.enabled;
    setPolicy(message.policy);
    if (!state.policy.enabled) discardQueue();
    // Recording resumed: send the current state right away, otherwise the app has no tab state
    // (and cannot hold back screenshots of excluded sites) until the next 5-minute checkpoint.
    else if (!wasRecording && state.connected) checkpoint();
  } else if (message.type === "error") {
    state.hostError = {
      code: typeof message.code === "string" ? message.code.slice(0, 40) : null,
      message: String(message.message ?? "").slice(0, 300),
      fatal: message.fatal === true,
    };
    console.warn("ScreenMemo host error:", message.message);
  }
}

async function onWelcome(message) {
  state.connected = true;
  state.sessionId = message.sessionId ?? null;
  state.connectedAt = Date.now();
  state.lastError = null;
  state.hostError = null;
  state.retryDelay = RETRY_MIN_MS;
  setPolicy(message.policy);
  updateBadge();
  await restored;
  if (!state.connected) return;
  // Queued events first, then a fresh snapshot, so the newest state is the last thing written.
  flushQueue();
  if (state.policy.enabled) checkpoint();
  clearInterval(state.checkpointTimer);
  state.checkpointTimer = setInterval(() => {
    if (state.connected && state.policy.enabled) checkpoint();
  }, CHECKPOINT_MS);
}

function post(message) {
  const port = state.port;
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch (error) {
    // A dead port that has not reported onDisconnect yet: drop it ourselves so the queue gets flushed
    // by the next welcome instead of waiting behind a connection that will never answer.
    try {
      port.disconnect();
    } catch {
      // already gone
    }
    dropConnection(port, String(error?.message ?? error));
    return false;
  }
}

function discardQueue() {
  for (const q of state.queue) skip(q.event.kind, state.policy.reason ?? "paused");
  state.queue = [];
  schedulePersist();
}

function flushQueue() {
  const cutoff = Date.now() - QUEUE_MAX_AGE_MS;
  const fresh = [];
  const sizes = [];
  for (const q of state.queue) {
    if (q.at < cutoff) {
      skip(q.event.kind, "expired");
      continue;
    }
    // Only events queued by an earlier, older worker can be this big; sending them would lose the whole batch
    const size = byteSize(q.event);
    if (size > MESSAGE_MAX_BYTES - ENVELOPE_BYTES) {
      skip(q.event.kind, "too_large");
      continue;
    }
    fresh.push(q);
    sizes.push(size);
  }
  state.queue = [];
  if (!state.policy.enabled) {
    state.queue = fresh;
    discardQueue();
    return;
  }
  // In order, in batches below MESSAGE_MAX_BYTES; if one cannot be posted, it and the rest stay queued
  let start = 0;
  while (start < fresh.length) {
    let end = start;
    let bytes = ENVELOPE_BYTES;
    while (end < fresh.length && (end === start || bytes + sizes[end] + 1 <= MESSAGE_MAX_BYTES)) {
      bytes += sizes[end] + 1;
      end += 1;
    }
    const chunk = fresh.slice(start, end);
    if (!post({ type: "batch", events: chunk.map((q) => q.event) })) {
      state.queue = fresh.slice(start);
      break;
    }
    for (const q of chunk) bump(state.stats.sent, q.event.kind);
    start = end;
  }
  schedulePersist();
}

function enqueue(event) {
  // The app said it is not recording: keep nothing (a reconnect asks again and sends a fresh checkpoint)
  if (state.policyKnown && !state.policy.enabled) {
    skip(event.kind, state.policy.reason ?? "paused");
    return;
  }
  state.queue.push({ event, at: Date.now() });
  while (state.queue.length > QUEUE_MAX) skip(state.queue.shift().event.kind, "queue_full");
  schedulePersist();
}

function send(event) {
  if (tooLarge(event)) {
    skip(event.kind, "too_large");
    return;
  }
  if (state.connected && state.port) {
    if (!state.policy.enabled) {
      skip(event.kind, state.policy.reason ?? "paused");
      return;
    }
    if (post({ type: "event", event })) {
      bump(state.stats.sent, event.kind);
      return;
    }
  }
  enqueue(event);
  connect();
}

/** Permission changes the host shows in ScreenMemo's settings (private-window access, downloads) */
async function reportState() {
  if (!state.connected) return;
  const [incognito, downloads] = await Promise.all([incognitoAllowed(), downloadsAllowed()]);
  post({ type: "state", incognitoAllowed: incognito, downloadsAllowed: downloads });
}

// ---------------------------------------------------------------------------------------------------
// Tabs and windows

function isActive(tab) {
  return tab.active === true || state.activeTabs.get(tab.windowId) === tab.id;
}

/** Only the fields ScreenMemo uses. Private-window tabs lose URL and title here unless the user allowed them in the app. */
function tabInfo(tab) {
  if (!tab || typeof tab.id !== "number" || tab.id < 0) return null;
  const hide = tab.incognito && state.policy.skipIncognito;
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: isActive(tab),
    incognito: tab.incognito === true,
    audible: tab.audible === true,
    url: hide ? undefined : clip(tab.url, URL_MAX),
    title: hide ? undefined : clip(tab.title, TITLE_MAX),
  };
}

const sentKey = (info) => `${info.url ?? ""}\n${info.title ?? ""}\n${info.incognito}`;

function rememberSent(info) {
  if (info) state.lastSent.set(info.id, sentKey(info));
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

async function seedActiveTabs() {
  try {
    for (const w of await chrome.windows.getAll({ populate: true })) {
      const active = w.tabs?.find((t) => t.active);
      if (active && typeof active.id === "number") state.activeTabs.set(w.id, active.id);
    }
  } catch {
    // no windows yet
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
  const [incognito, downloads] = await Promise.all([incognitoAllowed(), downloadsAllowed()]);
  seen("checkpoint");
  const activeOf = (w) => w.tabs?.find((t) => t.active);
  for (const w of windows) {
    const active = activeOf(w);
    if (active && typeof active.id === "number") state.activeTabs.set(w.id, active.id);
  }
  // The app reads the first 100 windows: with more than that, the focused one goes first
  const listed = windows.length > CHECKPOINT_WINDOWS_MAX
    ? [...windows.filter((w) => w.focused === true), ...windows.filter((w) => w.focused !== true)].slice(0, CHECKPOINT_WINDOWS_MAX)
    : windows;
  send({
    kind: "checkpoint",
    ts,
    incognitoAllowed: incognito,
    downloadsAllowed: downloads,
    windows: listed.map((w) => {
      const info = tabInfo(activeOf(w));
      rememberSent(info);
      return { windowId: w.id, focused: w.focused === true, incognito: w.incognito === true, tab: info };
    }),
  });
}

/**
 * Cancel a pending re-read of the tab. The onUpdated call that scheduled it was already counted as seen, so it is
 * counted here too: "merged" when a later change or re-read covers it, "no_tab" when the tab is gone.
 */
function clearTabTimer(tabId, reason = "merged") {
  if (!state.tabTimers.has(tabId)) return;
  clearTimeout(state.tabTimers.get(tabId));
  state.tabTimers.delete(tabId);
  skip("tab_updated", reason);
}

/** Send the tab's current address and title unless exactly that was already sent for it */
function sendTabUpdate(tab, ts) {
  const info = tabInfo(tab);
  if (!info) {
    skip("tab_updated", "no_tab");
    return;
  }
  const key = sentKey(info);
  if (state.lastSent.get(info.id) === key) {
    skip("tab_updated", "unchanged");
    return;
  }
  state.lastSent.set(info.id, key);
  send({ kind: "tab_updated", ts, tab: info, focused: null });
}

/** Re-read the tab a little later (title bursts, finished loads) and send it if it changed */
function scheduleTabRefresh(tabId, delay) {
  clearTabTimer(tabId);
  state.tabTimers.set(tabId, setTimeout(async () => {
    state.tabTimers.delete(tabId);
    const fresh = await getTab(tabId);
    if (!fresh) {
      skip("tab_updated", "no_tab");
      return;
    }
    if (!isActive(fresh)) {
      skip("tab_updated", "background_tab");
      return;
    }
    sendTabUpdate(fresh, Date.now());
  }, delay));
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const ts = Date.now();
  seen("tab_activated");
  state.activeTabs.set(windowId, tabId);
  const tab = await getTab(tabId);
  if (!tab) {
    skip("tab_activated", "no_tab");
    return;
  }
  const win = await getWindow(windowId);
  const info = tabInfo(tab);
  rememberSent(info);
  send({ kind: "tab_activated", ts, tab: info, focused: win ? win.focused === true : null });
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab?.active === true && typeof tab.id === "number" && typeof tab.windowId === "number") state.activeTabs.set(tab.windowId, tab.id);
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const ts = Date.now();
  if (!tab || typeof tab.id !== "number") return;
  if (tab.active === true) state.activeTabs.set(tab.windowId, tabId);
  if ("audible" in change) {
    seen("tab_audible");
    send({ kind: "tab_audible", ts, tab: tabInfo(tab) });
  }
  const urlChanged = "url" in change;
  const titleChanged = "title" in change;
  if (!urlChanged && !titleChanged && change.status !== "complete" && !("discarded" in change)) return;
  seen("tab_updated");
  if (!isActive(tab)) {
    skip("tab_updated", "background_tab");
    return;
  }
  if (urlChanged) {
    clearTabTimer(tabId);
    sendTabUpdate(tab, ts);
    return;
  }
  // Some pages animate their title; coalesce bursts into one event. A finished load re-checks too.
  scheduleTabRefresh(tabId, titleChanged ? TITLE_DEBOUNCE_MS : SETTLE_MS);
});

chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  for (const [windowId, tabId] of state.activeTabs) if (tabId === removedTabId) state.activeTabs.set(windowId, addedTabId);
  clearTabTimer(removedTabId);
  state.lastSent.delete(removedTabId);
  seen("tab_updated");
  const tab = await getTab(addedTabId);
  if (!tab) {
    skip("tab_updated", "no_tab");
    return;
  }
  if (!isActive(tab)) {
    skip("tab_updated", "background_tab");
    return;
  }
  sendTabUpdate(tab, Date.now());
});

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  clearTabTimer(tabId, "no_tab");
  state.lastSent.delete(tabId);
  if (removeInfo && state.activeTabs.get(removeInfo.windowId) === tabId) state.activeTabs.delete(removeInfo.windowId);
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  const ts = Date.now();
  seen("window_focus");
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
  if (tab && typeof tab.id === "number") state.activeTabs.set(windowId, tab.id);
  const info = tabInfo(tab);
  rememberSent(info);
  send({ kind: "window_focus", ts, windowId, incognito: win?.incognito === true, tab: info });
});

chrome.windows.onRemoved.addListener((windowId) => {
  seen("window_removed");
  state.activeTabs.delete(windowId);
  send({ kind: "window_removed", ts: Date.now(), windowId });
});

// ---------------------------------------------------------------------------------------------------
// Navigations

async function navigation(details, via) {
  const kind = "navigation";
  seen(kind);
  if (details.frameId !== 0 && details.frameType !== "outermost_frame") {
    skip(kind, "subframe");
    return;
  }
  if (HIDDEN_LIFECYCLES.has(details.documentLifecycle)) {
    skip(kind, details.documentLifecycle);
    return;
  }
  if (typeof details.tabId !== "number" || details.tabId < 0) {
    skip(kind, "no_tab");
    return;
  }
  const now = Date.now();
  const ts = Number.isFinite(details.timeStamp) && Math.abs(details.timeStamp - now) < TIMESTAMP_SANE_MS ? Math.round(details.timeStamp) : now;
  const tab = await getTab(details.tabId);
  if (!tab) {
    skip(kind, "no_tab");
    return;
  }
  const hide = tab.incognito && state.policy.skipIncognito;
  send({
    kind,
    ts,
    via,
    tabId: details.tabId,
    windowId: tab.windowId,
    active: isActive(tab),
    incognito: tab.incognito === true,
    url: hide ? undefined : clip(details.url, URL_MAX),
    transition: hide ? undefined : details.transitionType,
    qualifiers: hide ? [] : details.transitionQualifiers ?? [],
  });
}

chrome.webNavigation.onCommitted.addListener((details) => navigation(details, "commit"));
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => navigation(details, "history"));

// ---------------------------------------------------------------------------------------------------
// Downloads (optional permission, granted from the popup; recorded only when turned on in ScreenMemo)

function download(item) {
  seen("download");
  if (!state.policy.recordDownloads) {
    skip("download", "off");
    return;
  }
  if (item.incognito && state.policy.skipIncognito) {
    skip("download", "incognito");
    return;
  }
  send({
    kind: "download",
    ts: Date.now(),
    download: {
      id: item.id,
      url: clip(item.url, URL_MAX),
      finalUrl: clip(item.finalUrl, URL_MAX),
      referrer: clip(item.referrer, URL_MAX),
      filename: clipTail(item.filename, FILENAME_MAX),
      mime: clip(item.mime, 200),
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

function attachDownloads() {
  if (state.downloadsAttached || !chrome.downloads) return;
  state.downloadsAttached = true;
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
}

attachDownloads();
chrome.permissions.onAdded.addListener((permissions) => {
  if (permissions.permissions?.includes("downloads")) attachDownloads();
  reportState();
});
chrome.permissions.onRemoved.addListener(() => reportState());

// ---------------------------------------------------------------------------------------------------
// Popup

async function statusSnapshot() {
  const [incognito, downloads] = await Promise.all([incognitoAllowed(), downloadsAllowed()]);
  const { browser, version } = detectBrowser();
  const sent = Object.values(state.stats.sent).reduce((sum, n) => sum + n, 0);
  return {
    connected: state.connected,
    connecting: state.connecting || (state.port !== null && !state.connected),
    sessionId: state.sessionId,
    connectedAt: state.connectedAt,
    browser,
    browserVersion: version,
    extensionVersion: chrome.runtime.getManifest().version,
    sent,
    queued: state.queue.length,
    lastError: state.lastError,
    hostError: state.hostError,
    retryAt: state.retryAt,
    policy: state.policy,
    policyKnown: state.policyKnown,
    incognitoAllowed: incognito,
    downloadsAllowed: downloads,
    stats: state.stats,
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return undefined;
  const type = message?.type;
  if (type === "reconnect") {
    state.retryAt = 0;
    state.retryDelay = RETRY_MIN_MS;
    connect();
  } else if (type === "permissionsChanged") {
    attachDownloads();
    reportState();
  } else if (type !== "status") {
    return undefined;
  }
  statusSnapshot().then(sendResponse, () => sendResponse(null));
  return true;
});

seedActiveTabs();
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
