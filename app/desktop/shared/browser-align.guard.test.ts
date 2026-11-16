/**
 * alignFramesGuarded（browser-align.ts）：判断截图能不能发给 AI 时，照引擎守卫规则②再看有焦点窗口的活动标签，
 * 不管帧有没有窗口标题（复审 privacy#2）。match 和 alignFrames 一样，显示网址不受影响。
 */
import { describe, expect, it } from "vitest";
import {
  alignFrames,
  alignFramesGuarded,
  LOOKAHEAD_MS,
  STALE_MS,
  type AlignFrame,
  type BrowserEvent,
  type BrowserMatch,
} from "./browser-align.js";
import { domainOf } from "./browser-url.js";

const T0 = new Date(2026, 10, 14, 10, 0, 0).getTime();
const at = (sec: number) => T0 + Math.round(sec * 1000);

let nextId = 1;
function ev(ts: number, kind: string, extra: Partial<BrowserEvent> = {}): BrowserEvent {
  return {
    id: nextId++, ts, source: "profile-a", sessionId: "s1", browser: "chrome", kind,
    windowId: null, tabId: null, focused: null, url: null, domain: null, title: null, incognito: false, excluded: false,
    ...extra,
  };
}
const page = (ts: number, kind: string, windowId: number, tabId: number, url: string, title: string, extra: Partial<BrowserEvent> = {}) =>
  ev(ts, kind, { windowId, tabId, url, domain: domainOf(url), title, ...extra });
/** 宿主给排除的网站写的行：没有网址、域名、标题 */
const excludedTab = (ts: number, kind: string, windowId: number, tabId: number, extra: Partial<BrowserEvent> = {}) =>
  ev(ts, kind, { windowId, tabId, excluded: true, ...extra });
const chrome = (sec: number, title: string | null): AlignFrame => ({ capturedAt: at(sec), appId: "chrome.exe", windowTitle: title });
const edge = (sec: number, title: string | null): AlignFrame => ({ capturedAt: at(sec), appId: "msedge.exe", windowTitle: title });

const sensitive = (tab: BrowserMatch) => tab.excluded || tab.incognito;
const guarded = (frames: AlignFrame[], events: BrowserEvent[], predicate = sensitive) =>
  alignFramesGuarded(frames, events, predicate).map((g) => (g.focus ? { tabId: g.focus.tabId, session: g.focus.sessionId } : null));

/** 新闻（窗口 1 标签 1）有焦点 */
const newsFocused = (sec: number, extra: Partial<BrowserEvent> = {}) =>
  page(at(sec), "checkpoint", 1, 1, "https://news.example/", "News", { focused: true, ...extra });

describe("alignFramesGuarded", () => {
  it("match 和 alignFrames 完全一样（显示网址不受影响）", () => {
    const events = [
      ev(at(0), "hello"),
      newsFocused(1),
      excludedTab(at(10), "tab_activated", 1, 2, { focused: true }),
      page(at(20), "tab_activated", 1, 1, "https://news.example/", "News", { focused: true }),
      excludedTab(at(25.5), "tab_activated", 1, 2, { focused: true }),
    ];
    const frames = [chrome(5, "News - Google Chrome"), chrome(10.1, "Bank - Google Chrome"), chrome(12, null), chrome(25, "News - Google Chrome")];
    expect(alignFramesGuarded(frames, events, sensitive).map((g) => g.match)).toEqual(alignFrames(frames, events));
  });

  it("截图那一刻有焦点的是排除的网站：带标题的帧也认出来（how = focus），没标题的也是", () => {
    const events = [newsFocused(0), excludedTab(at(10), "tab_activated", 1, 2, { focused: true })];
    const out = alignFramesGuarded([chrome(5, "News - Google Chrome"), chrome(10.1, "Bank - Google Chrome"), chrome(12, null)], events, sensitive);
    expect(out.map((g) => g.focus?.tabId ?? null)).toEqual([null, 2, 2]);
    expect(out[1].match).toBeNull();
    expect(out[1].focus).toMatchObject({ excluded: true, sessionId: "s1", how: "focus", windowId: 1 });
  });

  it("敏感不敏感由调用方判断：同一个无痕标签，跳过无痕时算、不跳过时不算", () => {
    const events = [newsFocused(0), ev(at(10), "window_focus", { windowId: 2, tabId: 5, focused: true, incognito: true })];
    const frames = [chrome(15, "Secret - Google Chrome")];
    expect(guarded(frames, events)).toEqual([{ tabId: 5, session: "s1" }]);
    expect(guarded(frames, events, (tab) => tab.excluded)).toEqual([null]);
  });

  it("截图之后 LOOKAHEAD_MS 内焦点切到排除的网站也算，正好在边界上算，过了边界不算", () => {
    const base = [newsFocused(0)];
    const late = (ms: number) => [...base, excludedTab(at(10) + ms, "tab_activated", 1, 2, { focused: true })];
    expect(guarded([chrome(10, "Bank - Google Chrome")], late(500))).toEqual([{ tabId: 2, session: "s1" }]);
    expect(guarded([chrome(10, "News - Google Chrome")], late(LOOKAHEAD_MS))).toEqual([{ tabId: 2, session: "s1" }]);
    expect(guarded([chrome(10, "Bank - Google Chrome")], late(LOOKAHEAD_MS + 1))).toEqual([null]);
  });

  it("往后看按事件之后的状态：只带 windowId 的 window_focus 切到停在排除网站的窗口、焦点标签导航到排除的网站，都算", () => {
    // 窗口 2 在后台停在排除的网站上（checkpoint，focused = false）
    const background = [newsFocused(0), excludedTab(at(0), "checkpoint", 2, 9, { focused: false })];
    const switched = [...background, ev(at(10) + 300, "window_focus", { windowId: 2, focused: true })];
    expect(guarded([chrome(10, "News - Google Chrome")], switched)).toEqual([{ tabId: 9, session: "s1" }]);
    const navigated = [newsFocused(0), excludedTab(at(10) + 300, "navigation", 1, 1)];
    expect(guarded([chrome(10, "News - Google Chrome")], navigated)).toEqual([{ tabId: 1, session: "s1" }]);
    // 后台窗口的变化不算：焦点一直在新闻上
    const elsewhere = [...background, excludedTab(at(10) + 300, "tab_activated", 2, 10, { focused: false })];
    expect(guarded([chrome(10, "News - Google Chrome")], elsewhere)).toEqual([null]);
  });

  it("几帧共用同一段往后看的事件：每一帧都看得到", () => {
    const events = [newsFocused(0), excludedTab(at(11), "tab_activated", 1, 2, { focused: true })];
    // 乱序传进来
    expect(guarded([chrome(10.5, "Bank - Google Chrome"), chrome(10, "News - Google Chrome"), chrome(9, "News - Google Chrome")], events))
      .toEqual([{ tabId: 2, session: "s1" }, { tabId: 2, session: "s1" }, null]);
  });

  it("会话已经断开、超过 STALE_MS 没有事件、浏览器失焦：最后的焦点标签不拿来扣帧", () => {
    const bank = [ev(at(0), "hello"), excludedTab(at(1), "checkpoint", 1, 2, { focused: true })];
    expect(guarded([chrome(10, "Bank - Google Chrome")], [...bank, ev(at(5), "disconnect")])).toEqual([null]);
    expect(guarded([{ ...chrome(0, "Bank - Google Chrome"), capturedAt: at(1) + STALE_MS + 1 }], bank)).toEqual([null]);
    expect(guarded([chrome(10, "Bank - Google Chrome")], [...bank, ev(at(5), "window_focus", { windowId: -1, focused: false })])).toEqual([null]);
    // 同一来源重新 hello：旧会话到此为止
    expect(guarded([chrome(10, "Bank - Google Chrome")], [...bank, ev(at(5), "hello", { sessionId: "s2" })])).toEqual([null]);
    // 失焦以后、LOOKAHEAD_MS 内又切回停在排除网站的窗口：算
    const back = [...bank, ev(at(5), "window_focus", { windowId: -1, focused: false }), ev(at(10) + 400, "window_focus", { windowId: 1, focused: true })];
    expect(guarded([chrome(10, "Bank - Google Chrome")], back)).toEqual([{ tabId: 2, session: "s1" }]);
  });

  it("截图那一刻还不在线的会话（之后才 hello）：往后看时不算", () => {
    const events = [
      ev(at(0), "hello"),
      ev(at(5), "disconnect"),
      ev(at(10) + 300, "hello", { sessionId: "s2" }),
      excludedTab(at(10) + 500, "checkpoint", 1, 2, { focused: true, sessionId: "s2" }),
    ];
    expect(guarded([chrome(10, "Bank - Google Chrome")], events)).toEqual([null]);
    expect(guarded([chrome(11, "Bank - Google Chrome")], events)).toEqual([{ tabId: 2, session: "s2" }]);
  });

  it("只看和前台进程同一种浏览器的会话；报 chromium 的扩展可以配 chrome.exe，不配 Edge", () => {
    const events = [
      excludedTab(at(0), "checkpoint", 1, 2, { focused: true, sessionId: "e1", source: "profile-edge", browser: "edge" }),
      newsFocused(1),
    ];
    expect(guarded([chrome(5, "News - Google Chrome"), edge(5, "Bank - Microsoft Edge")], events))
      .toEqual([null, { tabId: 2, session: "e1" }]);
    // Edge 那边往后看的事件也不算到 Chrome 的帧上
    const later = [newsFocused(1), excludedTab(at(5) + 300, "tab_activated", 1, 2, { focused: true, sessionId: "e1", source: "profile-edge", browser: "edge" })];
    expect(guarded([chrome(5, "News - Google Chrome")], later)).toEqual([null]);
    const unbranded = [newsFocused(0), excludedTab(at(1), "checkpoint", 3, 7, { focused: true, sessionId: "u1", source: "profile-u", browser: "chromium" })];
    expect(guarded([chrome(5, "News - Google Chrome"), edge(5, "News - Microsoft Edge")], unbranded)).toEqual([{ tabId: 7, session: "u1" }, null]);
  });

  it("不是浏览器的帧、没有事件：都没有", () => {
    const events = [excludedTab(at(0), "checkpoint", 1, 2, { focused: true })];
    expect(guarded([{ capturedAt: at(5), appId: "code.exe", windowTitle: "Bank - notes" }], events)).toEqual([null]);
    expect(alignFramesGuarded([chrome(5, "x - Google Chrome")], [], sensitive)).toEqual([{ match: null, focus: null }]);
    expect(alignFramesGuarded([], events, sensitive)).toEqual([]);
  });
});
