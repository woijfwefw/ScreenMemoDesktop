/**
 * 采集引擎的浏览器守卫：宿主写进 browser_events 的事件 → 前台是排除 / 无痕页面时不截图。
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { insertRows, readPolicy, rowsFor, blankRow } from "../browser/record.js";
import { BrowserGuard } from "./browser-guard.js";

const NOW = new Date(2026, 10, 14, 15, 0, 0).getTime();
const ctx = { deviceId: null, source: "profile-a", sessionId: "s1", browser: "chrome" };
const chrome = (windowTitle: string | null) => ({ appId: "chrome.exe", windowTitle });

function setup(config: Record<string, unknown> = {}) {
  const db = openDatabase(":memory:");
  const hostPolicy = readPolicy(config);
  const write = (event: Record<string, unknown>, ts: number) => insertRows(db, ctx, rowsFor({ ...event, ts }, hostPolicy, ts), ts);
  insertRows(db, ctx, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
  return { db, write, policy: readBrowserPolicy(config) };
}
const tab = (id: number, url: string, title: string, extra: Record<string, unknown> = {}) => ({ id, windowId: 1, url, title, ...extra });

describe("BrowserGuard", () => {
  it("没装扩展（表是空的）、前台不是浏览器：一律放行", () => {
    const db = openDatabase(":memory:");
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("Anything - Google Chrome"), readBrowserPolicy({}), NOW)).toBe(false);
    expect(guard.blocks({ appId: "code.exe", windowTitle: "x" }, readBrowserPolicy({ excluded_domains: ["a.example"] }), NOW)).toBe(false);
  });

  it("切到排除的网站：标签没有标题、对不上，按有焦点窗口的活动标签拦下；切回来放行", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    const guard = new BrowserGuard(db, NOW);
    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 30_000);
    guard.poll(NOW);
    expect(guard.blocks(chrome("News - Google Chrome"), policy, NOW)).toBe(false);

    write({ kind: "tab_activated", tab: tab(2, "https://online.bank.example/accounts", "Accounts"), focused: true }, NOW - 10_000);
    guard.poll(NOW);
    expect(guard.blocks(chrome("Accounts - Google Chrome"), policy, NOW)).toBe(true);

    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 5_000);
    guard.poll(NOW);
    expect(guard.blocks(chrome("News - Google Chrome"), policy, NOW)).toBe(false);
  });

  it("排除规则是后加的：已经记下网址的标签也按当前规则拦", () => {
    const { db, write } = setup();
    write({ kind: "tab_activated", tab: tab(1, "https://mail.example/inbox", "Inbox"), focused: true }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("Inbox - Google Chrome"), readBrowserPolicy({}), NOW)).toBe(false);
    expect(guard.blocks(chrome("Inbox - Google Chrome"), readBrowserPolicy({ excluded_domains: ["mail.example"] }), NOW)).toBe(true);
  });

  it("扩展看得见的无痕窗口：默认不截；关掉「跳过无痕」后照常截", () => {
    const { db, write, policy } = setup();
    write({ kind: "window_focus", windowId: 9, incognito: true, tab: tab(5, "https://x.example/", "X", { windowId: 9, incognito: true }) }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("X - Google Chrome"), policy, NOW)).toBe(true);
    expect(guard.blocks(chrome("X - Google Chrome"), readBrowserPolicy({ browser_skip_incognito: false }), NOW)).toBe(false);
  });

  it("标题对上的是普通标签，即使另一个窗口的活动标签被排除，也放行", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "checkpoint", windows: [
      { windowId: 1, focused: false, tab: tab(1, "https://bank.example/", "Bank") },
      { windowId: 2, focused: true, tab: tab(2, "https://docs.example/", "Docs", { windowId: 2 }) },
    ] }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("Docs - Google Chrome"), policy, NOW)).toBe(false);
  });

  it("宿主断开后不再拦（浏览器已经关了）；启动时只重放最近的事件", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW)).toBe(true);
    insertRows(db, ctx, [blankRow(NOW - 1000, "disconnect")], NOW - 1000);
    guard.poll(NOW);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW)).toBe(false);
    // 一小时后重启的引擎：那些事件早于回看窗口，不参与
    const later = new BrowserGuard(db, NOW + 3600_000);
    expect(later.blocks(chrome("Bank - Google Chrome"), policy, NOW + 3600_000)).toBe(false);
  });
});
