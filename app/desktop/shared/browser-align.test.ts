/**
 * 浏览器事件 → 截图帧的对齐（browser-align.ts）。帧只知道前台进程、窗口标题和时间；
 * 这里覆盖：标签切换前后、多窗口、两种浏览器同时开、标题晚到、会话断开 / 过期、无标题帧、排除 / 无痕标签。
 */
import { describe, expect, it } from "vitest";
import {
  alignFrames,
  browserAppsReporting,
  browserEventFromRow,
  browserFamilyOf,
  BrowserTimeline,
  compatibleBrowser,
  LOOKAHEAD_MS,
  STALE_MS,
  titleMatches,
  type AlignFrame,
  type BrowserEvent,
} from "./browser-align.js";
import { domainOf } from "./browser-url.js";

const T0 = new Date(2026, 10, 14, 10, 0, 0).getTime();
const at = (sec: number) => T0 + sec * 1000;

let nextId = 1;
function ev(ts: number, kind: string, extra: Partial<BrowserEvent> = {}): BrowserEvent {
  return {
    id: nextId++,
    ts,
    source: "profile-a",
    sessionId: "s1",
    browser: "chrome",
    kind,
    windowId: null,
    tabId: null,
    focused: null,
    url: null,
    domain: null,
    title: null,
    incognito: false,
    excluded: false,
    ...extra,
  };
}
function tab(ts: number, kind: string, windowId: number, tabId: number, url: string, title: string, extra: Partial<BrowserEvent> = {}): BrowserEvent {
  return ev(ts, kind, { windowId, tabId, url, domain: domainOf(url), title, ...extra });
}
const chrome = (sec: number, title: string | null): AlignFrame => ({ capturedAt: at(sec), appId: "chrome.exe", windowTitle: title });

describe("browserFamilyOf / compatibleBrowser", () => {
  it("认得 Windows exe 名和 macOS bundle id，别的应用返回 null", () => {
    expect(browserFamilyOf("chrome.exe")).toBe("chrome");
    expect(browserFamilyOf("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")).toBe("edge");
    expect(browserFamilyOf("com.google.Chrome")).toBe("chrome");
    expect(browserFamilyOf("org.mozilla.firefox")).toBe("firefox");
    expect(browserFamilyOf("code.exe")).toBeNull();
    expect(browserFamilyOf(null)).toBeNull();
  });

  it("browserAppsReporting：报这个品牌的扩展可能在哪些进程里（按平台取 exe 名或 bundle id）", () => {
    expect(browserAppsReporting("chrome", "win32")).toEqual(["chrome"]);
    expect(browserAppsReporting("chrome", "darwin")).toEqual(["com.google.chrome", "com.google.chrome.beta", "com.google.chrome.canary"]);
    expect(browserAppsReporting("firefox", "win32")).toEqual(["firefox", "waterfox", "librewolf", "floorp", "zen"]);
    const chromium = browserAppsReporting("chromium", "win32");
    expect(chromium).toEqual(expect.arrayContaining(["chrome", "vivaldi", "chromium", "thorium", "arc", "360se", "qqbrowser", "sogouexplorer"]));
    expect(chromium).not.toContain("firefox");
    expect(browserAppsReporting(null, "win32")).toEqual(expect.arrayContaining([...chromium, "msedge", "brave", "opera", "firefox"]));
    expect(browserAppsReporting("nope", "win32")).toEqual([]);
  });

  it("报 chromium 的扩展不可能装在总会自报品牌的 Edge、Brave、Opera 里（复审 ui#8）", () => {
    for (const platform of ["win32", "darwin"]) {
      const chromium = browserAppsReporting("chromium", platform);
      for (const family of ["edge", "brave", "opera"]) expect(chromium.some((key) => browserFamilyOf(key) === family), `${platform} ${family}`).toBe(false);
    }
    expect(browserAppsReporting("chromium", "darwin")).toEqual(expect.arrayContaining(["com.google.chrome", "company.thebrowser.browser", "org.chromium.chromium"]));
  });

  it("扩展认不出品牌（chromium）时可以配 Edge、Brave、Opera 以外的 Chromium 系进程，但不配 Firefox", () => {
    expect(compatibleBrowser("chrome", "chrome")).toBe(true);
    expect(compatibleBrowser("chrome", "edge")).toBe(false);
    expect(compatibleBrowser("chromium", "vivaldi")).toBe(true);
    expect(compatibleBrowser("chromium", "chrome")).toBe(true);
    expect(compatibleBrowser("chromium", "arc")).toBe(true);
    expect(compatibleBrowser("chromium", "edge")).toBe(false);
    expect(compatibleBrowser("chromium", "brave")).toBe(false);
    expect(compatibleBrowser("chromium", "opera")).toBe(false);
    expect(compatibleBrowser("chromium", "firefox")).toBe(false);
    expect(compatibleBrowser(null, "firefox")).toBe(true);
    expect(compatibleBrowser(null, "edge")).toBe(true);
  });
});

describe("titleMatches", () => {
  it("窗口标题 = 标签标题 + 浏览器后缀；Edge 的零宽字符、「和另外 N 个页面」也认", () => {
    expect(titleMatches("GitHub - Google Chrome", "GitHub")).toBe(true);
    expect(titleMatches("Inbox (3) - Personal - Microsoft\u200b Edge", "Inbox (3)")).toBe(true);
    expect(titleMatches("Docs and 4 more pages - Work - Microsoft Edge", "Docs")).toBe(true);
    expect(titleMatches("Rust — Mozilla Firefox", "Rust")).toBe(true);
    expect(titleMatches("  github  -  google chrome ", "GitHub")).toBe(true);
  });

  it("只是前缀相同、后面不是分隔符的不算；空标题不算", () => {
    expect(titleMatches("GitHubber - Google Chrome", "GitHub")).toBe(false);
    expect(titleMatches("Other page - Google Chrome", "GitHub")).toBe(false);
    expect(titleMatches("GitHub - Google Chrome", "")).toBe(false);
    expect(titleMatches(null, "GitHub")).toBe(false);
  });
});

describe("alignFrames", () => {
  it("标签切换前的帧对到旧标签，切换后的对到新标签；别的应用的帧不对", () => {
    const events = [
      ev(at(0), "hello"),
      tab(at(1), "checkpoint", 1, 10, "https://github.com/acme/app", "acme/app", { focused: true }),
      tab(at(30), "tab_activated", 1, 11, "https://www.youtube.com/watch?v=abc", "Cat video - YouTube", { focused: true }),
    ];
    const frames = [
      chrome(5, "acme/app - Google Chrome"),
      chrome(29, "acme/app - Google Chrome"),
      chrome(35, "Cat video - YouTube - Google Chrome"),
      { capturedAt: at(40), appId: "code.exe", windowTitle: "acme/app - Visual Studio Code" },
    ];
    const out = alignFrames(frames, events);
    expect(out.map((m) => m?.url ?? null)).toEqual([
      "https://github.com/acme/app",
      "https://github.com/acme/app",
      "https://www.youtube.com/watch?v=abc",
      null,
    ]);
    expect(out[2]).toMatchObject({ domain: "youtube.com", how: "title", tabId: 11 });
  });

  it("frames 乱序传进来，结果按原顺序返回", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }),
      tab(at(20), "tab_activated", 1, 11, "https://b.example/", "Page B", { focused: true }),
    ];
    const out = alignFrames([chrome(25, "Page B - Google Chrome"), chrome(5, "Page A - Google Chrome")], events);
    expect(out.map((m) => m?.url)).toEqual(["https://b.example/", "https://a.example/"]);
  });

  it("两个窗口：标题对上的那个窗口胜出，即使焦点事件还没到", () => {
    const events = [
      tab(at(0), "checkpoint", 1, 10, "https://news.example/", "News", { focused: true }),
      tab(at(0), "checkpoint", 2, 20, "https://mail.example/inbox", "Inbox", { focused: false }),
    ];
    const out = alignFrames([chrome(10, "Inbox - Google Chrome"), chrome(11, "News - Google Chrome")], events);
    expect(out[0]).toMatchObject({ windowId: 2, url: "https://mail.example/inbox" });
    expect(out[1]).toMatchObject({ windowId: 1, url: "https://news.example/" });
  });

  it("Chrome 和 Edge 同时开着：按前台进程选会话，标题一样也不串", () => {
    const events = [
      tab(at(0), "checkpoint", 1, 10, "https://chrome-side.example/", "Dashboard", { focused: true }),
      tab(at(0), "checkpoint", 1, 10, "https://edge-side.example/", "Dashboard", {
        focused: true, sessionId: "s2", source: "profile-b", browser: "edge",
      }),
    ];
    const out = alignFrames([
      chrome(5, "Dashboard - Google Chrome"),
      { capturedAt: at(6), appId: "msedge.exe", windowTitle: "Dashboard - Personal - Microsoft\u200b Edge" },
    ], events);
    expect(out.map((m) => m?.url)).toEqual(["https://chrome-side.example/", "https://edge-side.example/"]);
  });

  it("标题后来才更新（tab_updated）：之前的帧不认，之后的帧认新标题", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://docs.example/a", "Loading…", { focused: true }),
      tab(at(8), "tab_updated", 1, 10, "https://docs.example/a", "Design notes"),
    ];
    const out = alignFrames([chrome(4, "Design notes - Google Chrome"), chrome(9, "Design notes - Google Chrome")], events);
    // 第一帧的窗口标题已经是新标题，但事件 4 秒后才到，超出 LOOKAHEAD：不认
    expect(out[0]).toBeNull();
    expect(out[1]?.url).toBe("https://docs.example/a");
  });

  it("事件比截图晚几百毫秒落库：往后看 LOOKAHEAD_MS 内标题对得上的事件", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://old.example/", "Old", { focused: true }),
      ev(at(10) + 300, "tab_activated", { windowId: 1, tabId: 11, url: "https://new.example/", domain: "new.example", title: "New", focused: true }),
    ];
    const out = alignFrames([chrome(10, "New - Google Chrome")], events);
    expect(out[0]).toMatchObject({ url: "https://new.example/", tabId: 11 });
    const late = alignFrames([chrome(10, "New - Google Chrome")], [
      events[0],
      { ...events[1], ts: at(10) + LOOKAHEAD_MS + 1 },
    ]);
    expect(late[0]).toBeNull();
  });

  it("导航换了网站：标题等 tab_updated 再认，不把旧标题安到新网址上", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://search.example/?q=x", "x - Search", { focused: true }),
      ev(at(10), "navigation", { tabId: 10, windowId: 1, url: "https://result.example/page", domain: "result.example" }),
      tab(at(12), "tab_updated", 1, 10, "https://result.example/page", "Result page"),
    ];
    const out = alignFrames([
      chrome(11, "x - Search - Google Chrome"),
      chrome(13, "Result page - Google Chrome"),
    ], events);
    expect(out[0]).toBeNull();
    expect(out[1]?.url).toBe("https://result.example/page");
  });

  it("同一网站内导航（SPA）：标题暂时不变，网址跟着变", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://app.example/inbox", "Mail", { focused: true }),
      ev(at(10), "navigation", { tabId: 10, windowId: 1, url: "https://app.example/inbox/42", domain: "app.example" }),
    ];
    const out = alignFrames([chrome(11, "Mail - Google Chrome")], events);
    expect(out[0]?.url).toBe("https://app.example/inbox/42");
  });

  it("disconnect 之后、或超过 STALE_MS 没有任何事件：会话不再参与对齐", () => {
    const base = [tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true })];
    const ended = alignFrames([chrome(20, "Page A - Google Chrome")], [...base, ev(at(10), "disconnect")]);
    expect(ended[0]).toBeNull();
    const stale = alignFrames([{ ...chrome(0, "Page A - Google Chrome"), capturedAt: at(0) + STALE_MS + 1000 }], base);
    expect(stale[0]).toBeNull();
    const checkpointed = alignFrames(
      [{ ...chrome(0, "Page A - Google Chrome"), capturedAt: at(0) + STALE_MS + 1000 }],
      [...base, tab(at(0) + STALE_MS - 60_000, "checkpoint", 1, 10, "https://a.example/", "Page A", { focused: true })],
    );
    expect(checkpointed[0]?.url).toBe("https://a.example/");
  });

  it("同一扩展实例重新 hello：旧会话结束，新会话从头开始", () => {
    const events = [
      ev(at(0), "hello"),
      tab(at(1), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }),
      ev(at(10), "hello", { sessionId: "s2" }),
    ];
    const out = alignFrames([chrome(5, "Page A - Google Chrome"), chrome(15, "Page A - Google Chrome")], events);
    expect(out[0]?.url).toBe("https://a.example/");
    expect(out[1]).toBeNull();
  });

  it("帧没有窗口标题：只有一个候选会话时按有焦点窗口的活动标签认（how=focus）", () => {
    const events = [tab(at(0), "window_focus", 3, 30, "https://video.example/live", "Live", { focused: true })];
    const out = alignFrames([chrome(5, null)], events);
    expect(out[0]).toMatchObject({ url: "https://video.example/live", how: "focus" });
    const blurred = alignFrames([chrome(5, null)], [...events, ev(at(2), "window_focus", { windowId: -1, focused: false })]);
    expect(blurred[0]).toBeNull();
  });

  // 只是显示网址用的对齐对不上；守卫漏截时，截图能不能发给 AI 另按焦点认（alignFramesGuarded，见 browser-align.guard.test.ts）
  it("排除域名、无痕标签没有网址和标题，带标题的帧对不上", () => {
    const events = [
      ev(at(0), "tab_activated", { windowId: 1, tabId: 10, focused: true, excluded: true }),
      ev(at(10), "tab_activated", { windowId: 2, tabId: 20, focused: true, incognito: true }),
    ];
    const out = alignFrames([chrome(5, "My Bank - Google Chrome"), chrome(15, "Secret - Google Chrome")], events);
    expect(out).toEqual([null, null]);
  });

  it("没有事件、没有帧：全是 null / 空数组", () => {
    expect(alignFrames([chrome(1, "x - Google Chrome")], [])).toEqual([null]);
    expect(alignFrames([], [ev(at(0), "hello")])).toEqual([]);
  });
});

describe("BrowserTimeline.focusedTabs", () => {
  it("采集引擎用：前台是浏览器时返回有焦点窗口的活动标签（含排除的）", () => {
    const timeline = new BrowserTimeline();
    timeline.apply(ev(at(0), "tab_activated", { windowId: 1, tabId: 10, focused: true, excluded: true }));
    expect(timeline.focusedTabs("chrome.exe", at(1))).toMatchObject([{ tabId: 10, excluded: true }]);
    expect(timeline.focusedTabs("msedge.exe", at(1))).toEqual([]);
    timeline.apply(ev(at(2), "window_removed", { windowId: 1 }));
    expect(timeline.focusedTabs("chrome.exe", at(3))).toEqual([]);
  });
});

describe("BrowserTimeline · 暂停收尾与状态没跟上（引擎守卫用）", () => {
  const FRESH = 15_000;

  it("暂停收尾的会话：不在线、不参与对齐，焦点标签留着只给 heldTabs；同一来源的新会话报了状态才作废", () => {
    const timeline = new BrowserTimeline();
    timeline.apply(ev(at(0), "hello"));
    timeline.apply(tab(at(1), "checkpoint", 1, 10, "https://a.example/", "Page A", { focused: true }));
    expect(timeline.unsettled("chrome.exe", at(2), FRESH)).toEqual([]);

    timeline.apply(ev(at(10), "disconnect", { pause: "paused" }));
    expect(timeline.focusedTabs("chrome.exe", at(11))).toEqual([]);
    expect(timeline.match({ appId: "chrome.exe", windowTitle: "Page A - Google Chrome" }, at(11))).toBeNull();
    expect(timeline.heldTabs("chrome.exe", at(11))).toMatchObject([{ tabId: 10, url: "https://a.example/" }]);
    expect(timeline.heldTabs("msedge.exe", at(11))).toEqual([]);
    expect(timeline.unsettled("chrome.exe", at(11), FRESH)).toEqual([{ source: "profile-a", browser: "chrome", kind: "paused" }]);
    expect(timeline.pausedSource("profile-a", at(11))).toBe(true);
    timeline.prune(at(12));
    expect(timeline.heldTabs("chrome.exe", at(12))).toHaveLength(1);

    // 恢复：新会话 hello，还没报状态
    timeline.apply(ev(at(20), "hello", { sessionId: "s2" }));
    expect(timeline.heldTabs("chrome.exe", at(21))).toHaveLength(1);
    expect(timeline.unsettled("chrome.exe", at(21), FRESH).map((u) => u.kind).sort()).toEqual(["fresh", "paused"]);

    timeline.apply(tab(at(22), "checkpoint", 1, 11, "https://b.example/", "Page B", { focused: true, sessionId: "s2" }));
    expect(timeline.heldTabs("chrome.exe", at(23))).toEqual([]);
    expect(timeline.unsettled("chrome.exe", at(23), FRESH)).toEqual([]);
    expect(timeline.pausedSource("profile-a", at(23))).toBe(false);
    expect(timeline.syncedSince("profile-a", at(10))).toBe(true);
    expect(timeline.match({ appId: "chrome.exe", windowTitle: "Page B - Google Chrome" }, at(23))?.url).toBe("https://b.example/");
  });

  it("暂停超过 STALE_MS：留下的标签不再拦；真的断开（不带原因）什么都不留", () => {
    const timeline = new BrowserTimeline();
    timeline.apply(tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }));
    timeline.apply(ev(at(1), "disconnect", { pause: "app_excluded" }));
    expect(timeline.heldTabs("chrome.exe", at(1) + STALE_MS)).toHaveLength(1);
    expect(timeline.heldTabs("chrome.exe", at(1) + STALE_MS + 1)).toEqual([]);

    const closed = new BrowserTimeline();
    closed.apply(tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }));
    closed.apply(ev(at(1), "disconnect"));
    expect(closed.heldTabs("chrome.exe", at(2))).toEqual([]);
    expect(closed.unsettled("chrome.exe", at(2), FRESH)).toEqual([]);
    expect(closed.pausedSource("profile-a", at(2))).toBe(false);
  });

  it("刚 hello、还没报前台标签：freshMs 内算没跟上；只有导航（不知道前台是哪个标签）也不算跟上", () => {
    const timeline = new BrowserTimeline();
    timeline.apply(ev(at(0), "hello"));
    timeline.apply(ev(at(1), "navigation", { windowId: 1, tabId: 10, url: "https://a.example/", domain: "a.example" }));
    expect(timeline.unsettled("chrome.exe", at(14), FRESH)).toEqual([{ source: "profile-a", browser: "chrome", kind: "fresh" }]);
    expect(timeline.unsettled("chrome.exe", at(15), FRESH)).toEqual([]);
    expect(timeline.unsettled("msedge.exe", at(1), FRESH)).toEqual([]);
    timeline.apply(ev(at(2), "window_focus", { windowId: -1, focused: false }));
    expect(timeline.unsettled("chrome.exe", at(3), FRESH)).toEqual([]);
  });

  it("睡醒（wake）：过期、没结束的会话焦点标签只拦不放，等它有新事件；离醒来超过 STALE_MS、结束了都作废；睡很久也不会刚醒就被丢掉", () => {
    const H = 3600_000;
    const timeline = new BrowserTimeline();
    timeline.apply(ev(at(0), "hello"));
    timeline.apply(tab(at(1), "checkpoint", 1, 10, "https://a.example/", "Page A", { focused: true }));
    const woke = at(1) + 8 * H; // 睡了 8 小时
    // 没有 wake：过期就什么都不留（和以前一样，宿主死了不会一直拦）
    expect(timeline.heldTabs("chrome.exe", woke)).toEqual([]);
    expect(timeline.present("profile-a", woke)).toBe(false);
    timeline.wake(woke);
    timeline.prune(woke);
    expect(timeline.focusedTabs("chrome.exe", woke)).toEqual([]);
    expect(timeline.heldTabs("chrome.exe", woke)).toMatchObject([{ tabId: 10 }]);
    expect(timeline.heldTabs("msedge.exe", woke)).toEqual([]);
    expect(timeline.unsettled("chrome.exe", woke, FRESH)).toEqual([{ source: "profile-a", browser: "chrome", kind: "asleep" }]);
    expect(timeline.pausedSource("profile-a", woke)).toBe(true);
    expect(timeline.present("profile-a", woke)).toBe(true);
    // 离醒来超过 STALE_MS 还没动静：作废；之后再睡醒也不往后推（上次记下以后没有新事件）
    expect(timeline.heldTabs("chrome.exe", woke + STALE_MS + 1)).toEqual([]);
    timeline.wake(woke + STALE_MS + 2);
    expect(timeline.heldTabs("chrome.exe", woke + STALE_MS + 3)).toEqual([]);

    // 有了新事件：又在线了，按在线的状态判断
    const live = new BrowserTimeline();
    live.apply(tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }));
    live.wake(at(0) + H);
    live.apply(tab(at(0) + H + 1000, "tab_activated", 1, 11, "https://b.example/", "Page B", { focused: true }));
    expect(live.heldTabs("chrome.exe", at(0) + H + 2000)).toEqual([]);
    expect(live.unsettled("chrome.exe", at(0) + H + 2000, FRESH)).toEqual([]);
    expect(live.focusedTabs("chrome.exe", at(0) + H + 2000)).toMatchObject([{ tabId: 11 }]);

    // 浏览器真的关了（disconnect 不带原因）：不留
    const closed = new BrowserTimeline();
    closed.apply(tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }));
    closed.wake(at(0) + H);
    closed.apply(ev(at(0) + H + 1000, "disconnect"));
    expect(closed.heldTabs("chrome.exe", at(0) + H + 2000)).toEqual([]);
    expect(closed.present("profile-a", at(0) + H + 2000)).toBe(false);
  });

  it("present 的 gone：已经知道宿主不在了的会话不算还在（只影响 present，焦点标签照样拿来拦）", () => {
    const timeline = new BrowserTimeline();
    timeline.apply(ev(at(0), "hello"));
    timeline.apply(tab(at(1), "checkpoint", 1, 10, "https://a.example/", "Page A", { focused: true, excluded: true }));
    expect(timeline.present("profile-a", at(60))).toBe(true);
    expect(timeline.present("profile-a", at(60), new Set(["s1"]))).toBe(false);
    expect(timeline.present("profile-a", at(60), new Set(["other"]))).toBe(true);
    expect(timeline.focusedTabs("chrome.exe", at(60))).toMatchObject([{ tabId: 10, excluded: true }]);
    // 同一来源的新会话不在 gone 里：在
    timeline.apply(ev(at(70), "hello", { sessionId: "s2" }));
    expect(timeline.present("profile-a", at(80), new Set(["s1"]))).toBe(true);
  });

  it("对齐（数据层）不受影响：暂停收尾之后的帧照样对不上", () => {
    const events = [
      tab(at(0), "tab_activated", 1, 10, "https://a.example/", "Page A", { focused: true }),
      ev(at(10), "disconnect", { pause: "paused" }),
    ];
    expect(alignFrames([chrome(20, "Page A - Google Chrome")], events)).toEqual([null]);
  });
});

describe("browserEventFromRow", () => {
  const row = (extra: Record<string, unknown>) => ({ id: 1, ts: at(0), source: "p", session_id: "s", browser: "chrome", kind: "disconnect", ...extra });

  it("disconnect 的 detail_json 里认得的暂停原因才算 pause；别的行、坏 JSON、没读这一列都是 null", () => {
    expect(browserEventFromRow(row({ detail_json: '{"reason":"paused"}' })).pause).toBe("paused");
    expect(browserEventFromRow(row({ detail_json: '{"reason":"app_excluded"}' })).pause).toBe("app_excluded");
    expect(browserEventFromRow(row({ detail_json: '{"reason":"disabled"}' })).pause).toBe("disabled");
    expect(browserEventFromRow(row({ detail_json: '{"reason":"closed"}' })).pause).toBeNull();
    expect(browserEventFromRow(row({ detail_json: "{oops" })).pause).toBeNull();
    expect(browserEventFromRow(row({ detail_json: null })).pause).toBeNull();
    expect(browserEventFromRow(row({})).pause).toBeNull();
    expect(browserEventFromRow(row({ kind: "hello", detail_json: '{"reason":"paused"}' })).pause).toBeNull();
  });
});
