/**
 * 扩展的 Service Worker（browser-extension/background.js）放在假的 chrome.* 里跑：
 * 确认导航和网址 / 标题变化在各种 Chrome 语义下都能送到宿主（#19：现场只有切换 / 焦点 / 快照，没有导航和网址变化），
 * 以及排队、重启恢复、规则联动、可选下载权限、弹窗计数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (...args: any[]) => any;
type FakeEvent = { addListener: (f: Listener) => void; removeListener: (f: Listener) => void; fire: (...args: any[]) => unknown[]; listeners: Listener[] };

function fakeEvent(): FakeEvent {
  const listeners: Listener[] = [];
  return {
    listeners,
    addListener: (f) => listeners.push(f),
    removeListener: (f) => listeners.splice(listeners.indexOf(f), 1),
    fire: (...args) => listeners.map((f) => f(...args)),
  };
}

type FakePort = { onMessage: FakeEvent; onDisconnect: FakeEvent; sent: any[]; dead: boolean; postMessage: (m: unknown) => void; disconnect: () => void };

type Options = { incognito?: boolean; downloads?: boolean; session?: Map<string, unknown>; nativeFails?: boolean };

function fakeChrome(options: Options = {}) {
  const tabs = new Map<number, any>();
  const windows = new Map<number, any>();
  const ports: FakePort[] = [];
  const session = options.session ?? new Map<string, unknown>();
  const local = new Map<string, unknown>([["sourceId", "11111111-2222-3333-4444-555555555555"]]);
  let downloadsGranted = options.downloads === true;
  const downloadsApi = () => ({ onCreated: fakeEvent(), onChanged: fakeEvent(), search: async () => [] });
  const pick = (store: Map<string, unknown>, keys: string | string[]) =>
    Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))]));
  const chrome: any = {
    runtime: {
      id: "ext",
      lastError: undefined as { message: string } | undefined,
      getManifest: () => ({ version: "0.2.0" }),
      connectNative: () => {
        if (options.nativeFails) throw new Error("Specified native messaging host not found.");
        const port: FakePort = {
          onMessage: fakeEvent(),
          onDisconnect: fakeEvent(),
          sent: [],
          dead: false,
          postMessage(m) {
            if (port.dead) throw new Error("Attempting to use a disconnected port object");
            port.sent.push(structuredClone(m));
          },
          disconnect() {
            port.dead = true;
          },
        };
        ports.push(port);
        return port;
      },
      onMessage: fakeEvent(),
      onStartup: fakeEvent(),
      onInstalled: fakeEvent(),
    },
    storage: {
      local: { get: async (k: string | string[]) => pick(local, k), set: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) local.set(k, v); } },
      session: { get: async (k: string | string[]) => pick(session, k), set: async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) session.set(k, structuredClone(v)); } },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: {
      onActivated: fakeEvent(), onUpdated: fakeEvent(), onRemoved: fakeEvent(), onCreated: fakeEvent(), onReplaced: fakeEvent(),
      get: async (id: number) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...tabs.get(id) };
      },
      query: async (q: { active?: boolean; windowId?: number }) =>
        [...tabs.values()].filter((t) => (q.active === undefined || t.active === q.active) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: fakeEvent(),
      onRemoved: fakeEvent(),
      get: async (id: number) => ({ ...windows.get(id) }),
      getAll: async () => [...windows.values()].map((w) => ({ ...w, tabs: [...tabs.values()].filter((t) => t.windowId === w.id).map((t) => ({ ...t })) })),
    },
    webNavigation: { onCommitted: fakeEvent(), onHistoryStateUpdated: fakeEvent() },
    extension: { isAllowedIncognitoAccess: async () => options.incognito === true },
    permissions: {
      contains: async () => downloadsGranted,
      request: async () => {
        downloadsGranted = true;
        chrome.downloads = downloadsApi();
        chrome.permissions.onAdded.fire({ permissions: ["downloads"] });
        return true;
      },
      onAdded: fakeEvent(),
      onRemoved: fakeEvent(),
    },
    downloads: downloadsGranted ? downloadsApi() : undefined,
  };
  return { chrome, tabs, windows, ports, session };
}

type World = ReturnType<typeof fakeChrome>;

async function settle(ms = 0) {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function boot(world: World) {
  (globalThis as any).chrome = world.chrome;
  vi.resetModules();
  await import("../../browser-extension/background.js");
  await settle();
}

const port = (world: World) => world.ports.at(-1)!;
const events = (world: World) => world.ports.flatMap((p) => p.sent).flatMap((m) => (m.type === "event" ? [m.event] : m.type === "batch" ? m.events : []));
const kindsSent = (world: World) => events(world).map((e) => e.kind);
async function welcome(world: World, policy: Record<string, unknown> = { enabled: true, skipIncognito: true, recordDownloads: false, reason: null }) {
  port(world).onMessage.fire({ type: "welcome", v: 2, sessionId: "s1", policy });
  await settle();
}
async function popupStatus(world: World): Promise<any> {
  let response: any;
  const keep = world.chrome.runtime.onMessage.listeners[0]({ type: "status" }, { id: "ext" }, (r: unknown) => { response = r; });
  expect(keep).toBe(true);
  await settle();
  return response;
}

function standardWorld(options: Options = {}) {
  const world = fakeChrome(options);
  world.windows.set(1, { id: 1, focused: true, incognito: false });
  world.tabs.set(11, { id: 11, windowId: 1, active: true, incognito: false, audible: false, url: "https://a.example/", title: "A" });
  world.tabs.set(12, { id: 12, windowId: 1, active: false, incognito: false, audible: false, url: "https://bg.example/", title: "BG" });
  return world;
}

const commit = (extra: Record<string, unknown> = {}) => ({
  tabId: 11, frameId: 0, parentFrameId: -1, frameType: "outermost_frame", documentLifecycle: "active",
  url: "https://b.example/x", transitionType: "link", transitionQualifiers: [], timeStamp: Date.now() + 0.4, ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 10, 14, 12, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).chrome;
  delete (globalThis as any).document;
});

describe("扩展 background.js", () => {
  it("连上后：hello 带 incognitoAllowed；导航、网址变化、标题变化都送到宿主", async () => {
    const world = standardWorld({ incognito: true });
    await boot(world);
    expect(port(world).sent[0]).toMatchObject({ type: "hello", v: 2, source: "11111111-2222-3333-4444-555555555555", incognitoAllowed: true, downloadsAllowed: false });
    await welcome(world);
    expect(kindsSent(world)).toEqual(["checkpoint"]);
    expect(events(world)[0]).toMatchObject({ incognitoAllowed: true, windows: [{ windowId: 1, tab: { id: 11, active: true } }] });

    const tab = world.tabs.get(11);
    Object.assign(tab, { url: "https://b.example/x", title: "https://b.example/x" });
    world.chrome.tabs.onUpdated.fire(11, { status: "loading", url: tab.url }, { ...tab });
    world.chrome.webNavigation.onCommitted.fire(commit());
    await settle();
    tab.title = "B page";
    world.chrome.tabs.onUpdated.fire(11, { title: "B page" }, { ...tab });
    await settle(600);
    expect(kindsSent(world)).toEqual(["checkpoint", "tab_updated", "navigation", "tab_updated"]);
    const sent = events(world);
    expect(sent[1].tab).toMatchObject({ id: 11, url: "https://b.example/x", active: true });
    expect(sent[2]).toMatchObject({ kind: "navigation", tabId: 11, windowId: 1, active: true, url: "https://b.example/x", transition: "link", via: "commit" });
    expect(Number.isInteger(sent[2].ts)).toBe(true);
    expect(sent[3].tab).toMatchObject({ title: "B page" });
  });

  it("导航：空的或新的 documentLifecycle 也收；预渲染、缓存、子框架跳过；outermost_frame 即使 frameId 不是 0 也收", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    world.chrome.webNavigation.onCommitted.fire(commit({ documentLifecycle: "" }));
    world.chrome.webNavigation.onCommitted.fire(commit({ documentLifecycle: undefined, frameType: undefined }));
    world.chrome.webNavigation.onCommitted.fire(commit({ documentLifecycle: "pending_commit" }));
    world.chrome.webNavigation.onCommitted.fire(commit({ frameId: 77, documentLifecycle: "active" }));
    world.chrome.webNavigation.onCommitted.fire(commit({ frameId: 78, documentLifecycle: "prerender" }));
    world.chrome.webNavigation.onCommitted.fire(commit({ documentLifecycle: "cached" }));
    world.chrome.webNavigation.onCommitted.fire(commit({ frameId: 5, frameType: "sub_frame", parentFrameId: 0 }));
    world.chrome.webNavigation.onHistoryStateUpdated.fire(commit({ url: "https://b.example/y" }));
    await settle();
    const navs = events(world).filter((e) => e.kind === "navigation");
    expect(navs).toHaveLength(5);
    expect(navs.at(-1)).toMatchObject({ via: "history", url: "https://b.example/y" });
    const status = await popupStatus(world);
    expect(status.stats.sent.navigation).toBe(5);
    expect(status.stats.seen.navigation).toBe(8);
    expect(status.stats.skipped).toMatchObject({ "navigation:prerender": 1, "navigation:cached": 1, "navigation:subframe": 1 });
  });

  it("onUpdated 的标签快照说不在前台，但这个窗口的活动标签就是它（onActivated 记下的）：照样发；真正的后台标签不发", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    world.chrome.tabs.onActivated.fire({ tabId: 11, windowId: 1 });
    await settle();
    const stale = { ...world.tabs.get(11), active: false, url: "https://c.example/" };
    world.chrome.tabs.onUpdated.fire(11, { url: stale.url }, stale);
    world.chrome.tabs.onUpdated.fire(12, { url: "https://bg.example/2" }, { ...world.tabs.get(12), url: "https://bg.example/2" });
    await settle();
    const updates = events(world).filter((e) => e.kind === "tab_updated");
    expect(updates.map((e) => e.tab.url)).toEqual(["https://c.example/"]);
    expect((await popupStatus(world)).stats.skipped["tab_updated:background_tab"]).toBe(1);
  });

  it("加载完成时补发：网址 / 标题变了却没在 changeInfo 里报（预渲染激活、恢复的页面）；没变化不重复发", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    Object.assign(world.tabs.get(11), { url: "https://prerendered.example/", title: "Prerendered" });
    world.chrome.tabs.onUpdated.fire(11, { status: "complete" }, { ...world.tabs.get(11) });
    await settle(400);
    world.chrome.tabs.onUpdated.fire(11, { status: "complete" }, { ...world.tabs.get(11) });
    await settle(400);
    const updates = events(world).filter((e) => e.kind === "tab_updated");
    expect(updates.map((e) => e.tab.url)).toEqual(["https://prerendered.example/"]);
    expect((await popupStatus(world)).stats.skipped["tab_updated:unchanged"]).toBe(1);
  });

  it("onReplaced：换进来的标签在前台就补发一次", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    world.tabs.delete(11);
    world.tabs.set(21, { id: 21, windowId: 1, active: true, incognito: false, audible: false, url: "https://instant.example/", title: "Instant" });
    world.chrome.tabs.onReplaced.fire(21, 11);
    await settle();
    expect(events(world).filter((e) => e.kind === "tab_updated").map((e) => e.tab.id)).toEqual([21]);
  });

  it("没连上时排队，连上后补发；按排队时间过期，导航的 timeStamp 不像毫秒时间戳也不会被当成过期丢掉", async () => {
    const world = standardWorld();
    await boot(world);
    world.chrome.webNavigation.onCommitted.fire(commit({ timeStamp: 12345.6 }));
    await settle(120_000);
    await welcome(world);
    const batch = port(world).sent.find((m) => m.type === "batch");
    expect(batch.events.map((e: any) => e.kind)).toEqual(["navigation"]);
    expect(batch.events[0].ts).toBeGreaterThan(Date.now() - 200_000);
    expect(kindsSent(world)).toEqual(["navigation", "checkpoint"]);
  });

  it("排队超过 10 分钟的丢掉并计数", async () => {
    const world = standardWorld();
    await boot(world);
    world.chrome.webNavigation.onCommitted.fire(commit());
    await settle(11 * 60_000);
    await welcome(world);
    expect(kindsSent(world)).toEqual(["checkpoint"]);
    expect((await popupStatus(world)).stats.skipped["navigation:expired"]).toBe(1);
  });

  it("Service Worker 重启：排队的事件和计数从 storage.session 恢复", async () => {
    const session = new Map<string, unknown>();
    const first = standardWorld({ session, nativeFails: true });
    await boot(first);
    first.chrome.webNavigation.onCommitted.fire(commit());
    await settle(1500);
    expect((session.get("queue") as unknown[]).length).toBe(1);
    const second = standardWorld({ session });
    await boot(second);
    await welcome(second);
    expect(kindsSent(second)).toEqual(["navigation", "checkpoint"]);
    expect((await popupStatus(second)).stats.seen.navigation).toBe(1);
  });

  it("规则：暂停时不发事件、不排队；从暂停变回录制立刻补发 checkpoint", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world, { enabled: false, skipIncognito: true, recordDownloads: false, reason: "paused" });
    expect(kindsSent(world)).toEqual([]);
    world.chrome.webNavigation.onCommitted.fire(commit());
    await settle();
    expect(kindsSent(world)).toEqual([]);
    expect((await popupStatus(world)).stats.skipped["navigation:paused"]).toBe(1);
    port(world).onMessage.fire({ type: "policy", policy: { enabled: true, skipIncognito: true, recordDownloads: false, reason: null } });
    await settle();
    expect(kindsSent(world)).toEqual(["checkpoint"]);
    // 规则没变（仍在录制）不再补发
    port(world).onMessage.fire({ type: "policy", policy: { enabled: true, skipIncognito: false, recordDownloads: false, reason: null } });
    await settle();
    expect(kindsSent(world)).toEqual(["checkpoint"]);
  });

  it("出声：同一次变化里的标题和出声都处理；后台标签带 active:false", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    world.chrome.tabs.onUpdated.fire(12, { audible: true }, { ...world.tabs.get(12), audible: true });
    Object.assign(world.tabs.get(11), { title: "A playing", audible: true });
    world.chrome.tabs.onUpdated.fire(11, { title: "A playing", audible: true }, { ...world.tabs.get(11) });
    await settle(600);
    const sent = events(world).filter((e) => e.kind !== "checkpoint");
    expect(sent.map((e) => [e.kind, e.tab.id, e.tab.active])).toEqual([["tab_audible", 12, false], ["tab_audible", 11, true], ["tab_updated", 11, true]]);
  });

  it("下载：没授权时不挂监听；弹窗授权后挂上，应用开了「记录下载」才发", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world, { enabled: true, skipIncognito: true, recordDownloads: true, reason: null });
    expect(world.chrome.downloads).toBeUndefined();
    await world.chrome.permissions.request({ permissions: ["downloads"] });
    await settle();
    expect(port(world).sent.at(-1)).toEqual({ type: "state", incognitoAllowed: false, downloadsAllowed: true });
    world.chrome.downloads.onCreated.fire({ id: 1, url: "https://cdn.example/a.zip", filename: "C:\\Users\\me\\a.zip", state: "in_progress", incognito: false });
    port(world).onMessage.fire({ type: "policy", policy: { enabled: true, skipIncognito: true, recordDownloads: false, reason: null } });
    world.chrome.downloads.onCreated.fire({ id: 2, url: "https://cdn.example/b.zip", filename: "b.zip", state: "in_progress", incognito: false });
    await settle();
    expect(events(world).filter((e) => e.kind === "download").map((e) => e.download.id)).toEqual([1]);
    expect((await popupStatus(world)).stats.skipped["download:off"]).toBe(1);
  });

  it("端口已经死了但还没报断开：postMessage 抛错时自己断开、排队，并按退避重连后补发", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    port(world).dead = true;
    world.chrome.webNavigation.onCommitted.fire(commit());
    await settle();
    const status = await popupStatus(world);
    expect(status).toMatchObject({ connected: false, queued: 1 });
    await settle(16_000);
    expect(world.ports).toHaveLength(2);
    await welcome(world);
    expect(port(world).sent.find((m) => m.type === "batch").events.map((e: any) => e.kind)).toEqual(["navigation"]);
  });

  it("弹窗计数对得上（#20）：被后一次变化合并掉的 onUpdated 记「合并」，等重读时标签关了记「标签已关闭」；收到 = 发出 + 各类没发", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    const tab = world.tabs.get(11);
    // 一次普通的加载：网址变化（立刻发）、标题变化（等 500 ms）、加载完成（取代前一个，等 300 ms）
    Object.assign(tab, { url: "https://b.example/", title: "https://b.example/" });
    world.chrome.tabs.onUpdated.fire(11, { status: "loading", url: tab.url }, { ...tab });
    tab.title = "B";
    world.chrome.tabs.onUpdated.fire(11, { title: "B" }, { ...tab });
    world.chrome.tabs.onUpdated.fire(11, { status: "complete" }, { ...tab });
    await settle(400);
    // 标题一直在变的页面：50 次合成一次
    for (let i = 0; i < 50; i += 1) {
      tab.title = `(${i}) B`;
      world.chrome.tabs.onUpdated.fire(11, { title: tab.title }, { ...tab });
      await settle(100);
    }
    await settle(600);
    // 还没重读标签就关了
    tab.title = "Closing";
    world.chrome.tabs.onUpdated.fire(11, { title: "Closing" }, { ...tab });
    world.tabs.delete(11);
    world.chrome.tabs.onRemoved.fire(11, { windowId: 1, isWindowClosing: false });
    await settle(600);
    const { stats } = await popupStatus(world);
    expect(events(world).filter((e) => e.kind === "tab_updated").map((e) => e.tab.title)).toEqual(["https://b.example/", "B", "(49) B"]);
    expect(stats.seen.tab_updated).toBe(54);
    expect(stats.sent.tab_updated).toBe(3);
    expect(stats.skipped).toMatchObject({ "tab_updated:merged": 50, "tab_updated:no_tab": 1 });
    // 每一类：收到的都有去处
    for (const kind of Object.keys(stats.seen)) {
      const skipped = Object.entries(stats.skipped as Record<string, number>)
        .filter(([key]) => key.startsWith(`${kind}:`))
        .reduce((sum, [, n]) => sum + n, 0);
      expect(stats.seen[kind], kind).toBe((stats.sent[kind] ?? 0) + skipped);
    }
  });

  it("超长的网址、标题、下载文件名在扩展里先截短（data: 网址可达几 MB，宿主反正只留 2048 字）", async () => {
    const world = standardWorld({ downloads: true });
    const huge = `data:image/png;base64,${"A".repeat(300_000)}`;
    Object.assign(world.tabs.get(11), { url: huge, title: "T".repeat(10_000) });
    await boot(world);
    await welcome(world, { enabled: true, skipIncognito: true, recordDownloads: true, reason: null });
    world.chrome.webNavigation.onCommitted.fire(commit({ url: huge }));
    world.chrome.downloads.onCreated.fire({
      id: 1, url: huge, finalUrl: huge, referrer: huge, filename: `C:\\${"deep\\".repeat(400)}shot.png`, state: "complete", incognito: false,
    });
    await settle();
    const byKind = (kind: string) => events(world).find((e) => e.kind === kind);
    const [checkpoint, navigation, download] = [byKind("checkpoint"), byKind("navigation"), byKind("download")];
    const tab = checkpoint.windows[0].tab;
    expect(tab.url.length).toBeLessThanOrEqual(8192);
    expect(tab.url.startsWith("data:image/png;base64,AAAA")).toBe(true);
    expect(tab.title.length).toBeLessThanOrEqual(2048);
    expect(navigation.url.length).toBeLessThanOrEqual(8192);
    for (const field of ["url", "finalUrl", "referrer"]) expect(download.download[field].length).toBeLessThanOrEqual(8192);
    // 文件名从后往前留：宿主只要最后的文件名
    expect(download.download.filename.endsWith("\\shot.png")).toBe(true);
    expect(download.download.filename.length).toBeLessThanOrEqual(1024);
  });

  it("排队的事件按大小分批补发，每批都远小于宿主 4 MiB 的上限，计数照样对得上（#21）", async () => {
    const world = standardWorld();
    await boot(world);
    // 还没连上（没有 welcome）：一个截图扩展打开了很多 data: 页面
    for (let i = 0; i < 300; i += 1) world.chrome.webNavigation.onCommitted.fire(commit({ url: `data:image/png;base64,${String(i).padStart(4, "0")}${"A".repeat(100_000)}` }));
    await settle();
    await welcome(world);
    const batches = port(world).sent.filter((m) => m.type === "batch");
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(2 * 1024 * 1024);
    const navs = batches.flatMap((b) => b.events);
    expect(navs).toHaveLength(300);
    // 顺序不变
    expect(navs.map((e: any) => e.url.slice(22, 26))).toEqual(Array.from({ length: 300 }, (_, i) => String(i).padStart(4, "0")));
    const status = await popupStatus(world);
    expect(status).toMatchObject({ queued: 0, stats: { seen: { navigation: 300 }, sent: { navigation: 300 } } });
  });

  it("早先的 Service Worker（旧版）留下的超大事件不再整批发出去，记成「太大」", async () => {
    const session = new Map<string, unknown>();
    const at = Date.now();
    session.set("queue", [
      { event: { kind: "navigation", ts: at, tabId: 11, url: `data:text/plain,${"x".repeat(5 * 1024 * 1024)}` }, at },
      { event: { kind: "window_focus", ts: at, windowId: -1 }, at },
    ]);
    session.set("stats", { since: at, seen: { navigation: 1, window_focus: 1 }, sent: {}, skipped: {} });
    const world = standardWorld({ session });
    await boot(world);
    await welcome(world);
    expect(kindsSent(world)).toEqual(["window_focus", "checkpoint"]);
    const status = await popupStatus(world);
    expect(status.stats.skipped["navigation:too_large"]).toBe(1);
  });

  it("checkpoint 最多带 100 个窗口（宿主只读前 100 个），有焦点的窗口一定在里面", async () => {
    const world = fakeChrome();
    for (let i = 1; i <= 120; i += 1) {
      world.windows.set(i, { id: i, focused: i === 120, incognito: false });
      world.tabs.set(1000 + i, { id: 1000 + i, windowId: i, active: true, incognito: false, audible: false, url: `https://w${i}.example/`, title: `W${i}` });
    }
    await boot(world);
    await welcome(world);
    const [checkpoint] = events(world);
    expect(checkpoint.windows).toHaveLength(100);
    expect(checkpoint.windows[0]).toMatchObject({ windowId: 120, focused: true });
  });

  it("弹窗状态：已发送总数、各类事件计数、规则和权限", async () => {
    const world = standardWorld();
    await boot(world);
    await welcome(world);
    world.chrome.windows.onFocusChanged.fire(-1);
    await settle();
    const status = await popupStatus(world);
    expect(status).toMatchObject({
      connected: true, sent: 2, queued: 0, policyKnown: true, incognitoAllowed: false, downloadsAllowed: false, extensionVersion: "0.2.0",
      stats: { sent: { checkpoint: 1, window_focus: 1 } },
    });
  });
});

/** 只够 popup.js 用的假 DOM：按 id 取元素，记下文本、hidden、子元素 */
class FakeElement {
  textContent = "";
  hidden = false;
  className = "";
  colSpan = 1;
  children: FakeElement[] = [];
  listeners: Record<string, Listener> = {};
  dataset: Record<string, string> = {};
  append(...nodes: FakeElement[]) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  addEventListener(type: string, f: Listener) { this.listeners[type] = f; }
  get text(): string { return this.textContent || this.children.map((c) => c.text).join("|"); }
}

async function popup(status: Record<string, unknown>) {
  const elements = new Map<string, FakeElement>();
  (globalThis as any).document = {
    documentElement: {},
    getElementById: (id: string) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id),
    querySelectorAll: () => [],
    createElement: () => new FakeElement(),
  };
  (globalThis as any).chrome = {
    i18n: { getMessage: (key: string, subs: string[] = []) => [key, ...subs].join(":"), getUILanguage: () => "en" },
    runtime: { sendMessage: async () => status },
    permissions: { request: async () => true },
  };
  vi.resetModules();
  await import("../../browser-extension/popup.js");
  await settle();
  return (id: string) => elements.get(id)!;
}

const base = { connected: false, connecting: false, browser: "chrome", browserVersion: "157", sent: 0, queued: 0, lastError: null, policy: { enabled: true, skipIncognito: true, recordDownloads: false, reason: null }, policyKnown: false, incognitoAllowed: true, downloadsAllowed: false, stats: { since: 0, seen: {}, sent: {}, skipped: {} } };

describe("扩展弹窗 popup.js", () => {
  it("按错误类型给出不同的提示，原始错误留在「最近的错误」", async () => {
    const missing = await popup({ ...base, lastError: "Specified native messaging host not found." });
    expect(missing("hint").textContent).toBe("popupHostMissing");
    expect(missing("error")).toMatchObject({ hidden: false, textContent: "Specified native messaging host not found." });
    expect((await popup({ ...base, lastError: "Access to the specified native messaging host is forbidden." }))("hint").textContent).toBe("popupHostForbidden");
    expect((await popup({ ...base, lastError: "Native host has exited." }))("hint").textContent).toBe("popupHostFailed");
    const fatal = await popup({ ...base, lastError: "Native host has exited.", hostError: { code: "node_sqlite_missing", message: "node:sqlite unavailable", fatal: true } });
    expect(fatal("hint").textContent).toBe("popupHostRuntimeOld");
    expect(fatal("error").textContent).toBe("Native host has exited. — node:sqlite unavailable");
  });

  it("在 ScreenMemo 设置里断开（复审 host-ext#3）：宿主退出后不说成「助手启动失败」，没发的事件不记成「已关闭」", async () => {
    const revoked = { code: "revoked", message: "disconnected in ScreenMemo settings", fatal: false };
    const policy = { ...base.policy, enabled: false, reason: "revoked" };
    // 宿主回了 revoked 后退出，Chrome 报「Native host has exited.」；15 秒后重连时注册已删，报 not found
    for (const lastError of ["Native host has exited.", "Specified native messaging host not found."]) {
      const view = await popup({ ...base, lastError, hostError: revoked, policyKnown: true, policy, stats: { since: 0, seen: { navigation: 2 }, sent: {}, skipped: { "navigation:revoked": 2 } } });
      expect(view("hint")).toMatchObject({ hidden: false, textContent: "popupHostRevoked" });
      expect(view("error").textContent).toBe(`${lastError} — disconnected in ScreenMemo settings`);
      expect(view("counts").children.map((row) => row.text)).toContain("popupSkipped:skipRevoked 2");
    }
    // 断开那一刻还连着：按暂停原因说明
    const connected = await popup({ ...base, connected: true, policyKnown: true, policy });
    expect(connected("hint").textContent).toBe("popupPausedRevoked");
    // 之后重新连接被拒（forbidden）：按真正的错误说明
    expect((await popup({ ...base, lastError: "Access to the specified native messaging host is forbidden.", hostError: revoked }))("hint").textContent).toBe("popupHostForbidden");
  });

  it("暂停时说明原因；无痕窗口没授权时如实说扩展看不到", async () => {
    const paused = await popup({ ...base, connected: true, policyKnown: true, incognitoAllowed: false, policy: { ...base.policy, enabled: false, reason: "app_excluded" } });
    expect(paused("state").textContent).toBe("popupConnectedPaused");
    expect(paused("hint")).toMatchObject({ hidden: false, textContent: "popupPausedAppExcluded" });
    expect(paused("private").textContent).toBe("popupPrivateNoAccess");
    expect(paused("error").hidden).toBe(true);
    expect((await popup({ ...base, connected: true, policyKnown: true, policy: { ...base.policy, enabled: false, reason: "paused" } }))("hint").textContent).toBe("popupPausedNotRecording");
  });

  it("只记截图保护要用的信息（policy.reason = guard_only，enabled 仍为 true）：不显示成正常在记，按品牌说明原因（复审 S1）", async () => {
    const guardOnly = { ...base, connected: true, policyKnown: true, downloadsAllowed: false, policy: { ...base.policy, recordDownloads: true, reason: "guard_only" } };
    const unknown = await popup({ ...guardOnly, browser: "chromium" });
    expect(unknown("state").textContent).toBe("popupConnectedGuardOnly");
    expect(unknown("dot").className).not.toContain("ok");
    expect(unknown("hint")).toMatchObject({ hidden: false, textContent: "popupGuardOnlyUnknownBrand" });
    expect(unknown("downloads").textContent).toBe("popupDownloadsGuardOnly");
    expect(unknown("grantDownloads").hidden).toBe(true);
    const sameBrand = await popup(guardOnly);
    expect(sameBrand("hint").textContent).toBe("popupGuardOnlySameBrand");
    // 正常在记时没有说明
    const normal = await popup({ ...base, connected: true, policyKnown: true });
    expect(normal("state").textContent).toBe("popupConnected");
    expect(normal("dot").className).toContain("ok");
    expect(normal("hint").hidden).toBe(true);
  });

  it("应用开了「记录下载」但没授权：显示授权按钮；各类事件计数和没发的原因", async () => {
    const view = await popup({
      ...base, connected: true, policyKnown: true, policy: { ...base.policy, recordDownloads: true },
      stats: { since: 0, seen: { navigation: 9 }, sent: { navigation: 4 }, skipped: { "navigation:subframe": 5 } },
    });
    expect(view("downloads").textContent).toBe("popupDownloadsNeedsPermission");
    expect(view("grantDownloads").hidden).toBe(false);
    const rows = view("counts").children;
    expect(rows[0].text).toBe("kindNavigation|4|9");
    expect(rows[1].text).toBe("popupSkipped:skipSubframe 5");
  });

  it("「合并」「太大」两种没发的原因有本地化文字（#20 / #21）", async () => {
    const view = await popup({
      ...base, connected: true, policyKnown: true,
      stats: { since: 0, seen: { tab_updated: 5, navigation: 1 }, sent: { tab_updated: 2 }, skipped: { "tab_updated:merged": 3, "navigation:too_large": 1 } },
    });
    const texts = view("counts").children.map((row) => row.text);
    expect(texts).toContain("popupSkipped:skipMerged 3");
    expect(texts).toContain("popupSkipped:skipTooLarge 1");
  });

  it("两种语言的 messages.json 键一致，弹窗用到的没发原因都有文字", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (locale: string) => JSON.parse(readFileSync(new URL(`../../browser-extension/_locales/${locale}/messages.json`, import.meta.url), "utf8"));
    const en = read("en");
    const zh = read("zh_CN");
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    const source = readFileSync(new URL("../../browser-extension/popup.js", import.meta.url), "utf8");
    for (const [, key] of source.matchAll(/:\s*"(skip[A-Za-z]+)"/g)) expect(en[key], key).toBeDefined();
    // 弹窗里按名字取的提示（msg("popup…")）都要有文字
    for (const [, key] of source.matchAll(/"(popup[A-Za-z]+)"/g)) expect(en[key], key).toBeDefined();
    expect(en.skipMerged).toBeDefined();
    expect(en.skipTooLarge).toBeDefined();
  });
});
