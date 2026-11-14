/**
 * 采集引擎的浏览器守卫：宿主写进 browser_events 的事件 → 前台是排除 / 无痕页面时不截图；
 * 读库失败退避重试、browser-guard.status、关掉接收时什么都不做、Edge InPrivate 标题兜底。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../shared/db.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { insertRows, readPolicy, rowsFor, blankRow, type SessionContext } from "../browser/record.js";
import { BrowserGuard, privateWindowTitle } from "./browser-guard.js";

const NOW = new Date(2026, 10, 14, 15, 0, 0).getTime();
const ctx = { deviceId: null, source: "profile-a", sessionId: "s1", browser: "chrome" };
const chrome = (windowTitle: string | null) => ({ appId: "chrome.exe", windowTitle });
const edge = (windowTitle: string | null) => ({ appId: "msedge.exe", windowTitle });
const ZWSP = "\u200b";
const edgeTitle = (page: string, slot: string) => `${page} - ${slot} - Microsoft${ZWSP} Edge`;

function setup(config: Record<string, unknown> = {}, session: SessionContext = ctx) {
  const db = openDatabase(":memory:");
  const hostPolicy = readPolicy(config);
  const write = (event: Record<string, unknown>, ts: number) => insertRows(db, session, rowsFor({ ...event, ts }, hostPolicy, ts), ts);
  insertRows(db, session, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
  return { db, write, policy: readBrowserPolicy(config) };
}
const tab = (id: number, url: string, title: string, extra: Record<string, unknown> = {}) => ({ id, windowId: 1, url, title, ...extra });

/** 让 browser_events 暂时读不了（表改名），模拟读库出错；restore 改回来 */
function breakEvents(db: ReturnType<typeof openDatabase>) {
  db.exec("ALTER TABLE browser_events RENAME TO browser_events_hold");
  return () => db.exec("ALTER TABLE browser_events_hold RENAME TO browser_events");
}

const temps: string[] = [];
function statusFile() {
  const dir = mkdtempSync(join(tmpdir(), "sm-guard-"));
  temps.push(dir);
  const path = join(dir, "browser-guard.status");
  return { path, read: () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> };
}
beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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
    expect(guard.verdict(chrome("Accounts - Google Chrome"), policy, NOW)).toBe("excluded");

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
    expect(guard.verdict(chrome("X - Google Chrome"), policy, NOW)).toBe("incognito");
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

describe("BrowserGuard · 读库失败", () => {
  it("失败后按退避间隔重试（1 秒、2 秒…），恢复后照常读新事件、照常拦", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    const guard = new BrowserGuard(db, NOW);
    const restore = breakEvents(db);
    guard.poll(NOW);
    expect(guard.status(NOW)).toMatchObject({ failed: true });
    expect(guard.status(NOW).error).toMatch(/browser_events/);
    guard.poll(NOW + 1000); // 第二次失败：下次要等 2 秒
    restore();
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW + 1500);
    guard.poll(NOW + 2500); // 还在退避，不读
    expect(guard.status(NOW + 2500).failed).toBe(true);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + 2500)).toBe(false);
    guard.poll(NOW + 3000);
    expect(guard.status(NOW + 3000)).toMatchObject({ failed: false, error: null });
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + 3000)).toBe(true);
  });

  it("退避最长 30 秒：一直失败也不会永久放弃", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    const guard = new BrowserGuard(db, NOW);
    const restore = breakEvents(db);
    let t = NOW;
    for (let i = 0; i < 12; i += 1) {
      guard.poll(t);
      t += 30_000;
    }
    expect(guard.status(t).failed).toBe(true);
    expect(console.warn).toHaveBeenCalledTimes(1); // 同样的错误只记一次日志
    restore();
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, t - 1000);
    guard.poll(t);
    expect(guard.status(t).failed).toBe(false);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, t)).toBe(true);
  });

  it("失败期间沿用最后读到的状态，不是一律放行", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    const guard = new BrowserGuard(db, NOW);
    breakEvents(db);
    guard.poll(NOW + 1000);
    expect(guard.status(NOW + 1000).failed).toBe(true);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + 1000)).toBe(true);
  });

  it("启动时就读不了：不抛错，恢复后从最近的事件重放", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    const restore = breakEvents(db);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.status(NOW).failed).toBe(true);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW)).toBe(false);
    restore();
    guard.poll(NOW + 1000);
    expect(guard.status(NOW + 1000).failed).toBe(false);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + 1000)).toBe(true);
  });
});

describe("BrowserGuard · browser-guard.status", () => {
  it("字段按接口约定；失败、恢复立即写，没变化时 30 秒刷新一次", () => {
    const { db, write } = setup();
    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 5000);
    const file = statusFile();
    const guard = new BrowserGuard(db, NOW, { statusPath: file.path });
    const first = file.read();
    expect(Object.keys(first).sort()).toEqual(["error", "failed", "lastEventAt", "live", "updatedAt"]);
    expect(first).toEqual({ failed: false, error: null, lastEventAt: NOW - 5000, live: true, updatedAt: NOW });

    guard.poll(NOW + 10_000);
    expect(file.read().updatedAt).toBe(NOW); // 没变化，不重写
    guard.poll(NOW + 30_000);
    expect(file.read().updatedAt).toBe(NOW + 30_000);

    const restore = breakEvents(db);
    guard.poll(NOW + 31_000);
    expect(file.read()).toMatchObject({ failed: true, updatedAt: NOW + 31_000 });
    expect(String(file.read().error)).toMatch(/browser_events/);
    restore();
    guard.poll(NOW + 33_000);
    expect(file.read()).toMatchObject({ failed: false, error: null, updatedAt: NOW + 33_000 });
  });

  it("live：断开或超过 15 分钟没有事件就不算在线；状态里没有网址和标题", () => {
    const { db, write } = setup();
    write({ kind: "tab_activated", tab: tab(1, "https://secret.example/path", "Secret title"), focused: true }, NOW - 1000);
    const file = statusFile();
    const guard = new BrowserGuard(db, NOW, { statusPath: file.path });
    expect(file.read().live).toBe(true);
    const text = readFileSync(file.path, "utf8");
    expect(text).not.toMatch(/secret/i);
    guard.poll(NOW + 16 * 60_000);
    expect(file.read().live).toBe(false);

    insertRows(db, ctx, [blankRow(NOW + 17 * 60_000, "hello")], NOW + 17 * 60_000);
    guard.poll(NOW + 17 * 60_000);
    expect(file.read().live).toBe(true);
    insertRows(db, ctx, [blankRow(NOW + 18 * 60_000, "disconnect")], NOW + 18 * 60_000);
    guard.poll(NOW + 18 * 60_000);
    expect(file.read()).toMatchObject({ live: false, lastEventAt: NOW + 18 * 60_000 });
  });

  it("同一来源重新 hello：旧会话结束，新会话在线", () => {
    const db = openDatabase(":memory:");
    insertRows(db, ctx, [blankRow(NOW - 2000, "hello")], NOW - 2000);
    const guard = new BrowserGuard(db, NOW);
    insertRows(db, { ...ctx, sessionId: "s2" }, [blankRow(NOW - 1000, "hello")], NOW - 1000);
    insertRows(db, ctx, [blankRow(NOW - 500, "disconnect")], NOW - 500); // 旧会话迟到的断开
    guard.poll(NOW);
    expect(guard.status(NOW).live).toBe(true);
  });
});

describe("BrowserGuard · 关掉接收浏览器扩展的网页记录", () => {
  it("什么都不做：不拦排除网站和无痕窗口，也不按标题兜底；重新打开后照常", () => {
    const config = { excluded_domains: ["bank.example"] };
    const { db, write, policy } = setup(config);
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    const off = readBrowserPolicy({ ...config, browser_extension_enabled: false });
    const file = statusFile();
    const guard = new BrowserGuard(db, NOW, { statusPath: file.path, policy: off });
    expect(guard.blocks(chrome("Bank - Google Chrome"), off, NOW)).toBe(false);
    expect(guard.blocks(edge(edgeTitle("New InPrivate tab", "[InPrivate]")), off, NOW)).toBe(false);
    expect(guard.covers(chrome("Bank - Google Chrome"), off)).toBe(false);
    expect(file.read()).toMatchObject({ failed: false, error: null, lastEventAt: null, live: false });

    // 关着时读库出错也不算失败（根本不读）
    const restore = breakEvents(db);
    guard.poll(NOW + 1000, off);
    expect(guard.status(NOW + 1000).failed).toBe(false);
    restore();

    guard.poll(NOW + 2000, policy);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + 2000)).toBe(true);
    expect(guard.covers(chrome("Bank - Google Chrome"), policy)).toBe(true);
  });
});

describe("Edge InPrivate 窗口标题", () => {
  it("认：浏览器名前面紧挨着的「[InPrivate]」段（零宽空格、多个页面、en dash、In Private、Beta / Dev / Canary）", () => {
    expect(privateWindowTitle("msedge.exe", edgeTitle("New InPrivate tab", "[InPrivate]"))).toBe(true);
    expect(privateWindowTitle("msedge.exe", edgeTitle("Bing and 3 more pages", "[InPrivate]"))).toBe(true);
    expect(privateWindowTitle("msedge.exe", "新建 InPrivate 标签页 和另外 2 个页面 - [InPrivate] - Microsoft\u200b Edge")).toBe(true);
    expect(privateWindowTitle("msedge.exe", "Example Domain ja 3 muuta sivua – [InPrivate] – Microsoft Edge")).toBe(true);
    expect(privateWindowTitle("msedge.exe", "Neuer Tab - [In Private] - Microsoft Edge")).toBe(true);
    expect(privateWindowTitle("msedge.exe", "Docs - [InPrivate] - Microsoft Edge Beta")).toBe(true);
    expect(privateWindowTitle("C:\\Program Files (x86)\\Microsoft\\Edge Dev\\Application\\msedge.exe", "Docs - [InPrivate] - Microsoft Edge Dev")).toBe(true);
  });

  it("不认：普通窗口、配置名、页面标题里的 InPrivate、Guest、别的浏览器、macOS 标题、空标题", () => {
    expect(privateWindowTitle("msedge.exe", edgeTitle("Inbox", "Personal"))).toBe(false);
    expect(privateWindowTitle("msedge.exe", "Inbox - Microsoft Edge")).toBe(false);
    expect(privateWindowTitle("msedge.exe", edgeTitle("Docs", "InPrivate"))).toBe(false); // 配置名恰好叫 InPrivate
    expect(privateWindowTitle("msedge.exe", "Browse InPrivate in Microsoft Edge - Microsoft Support - Microsoft Edge")).toBe(false);
    expect(privateWindowTitle("msedge.exe", "[InPrivate] notes - Microsoft Edge")).toBe(false);
    expect(privateWindowTitle("msedge.exe", "Docs - [InPrivate] - Microsoft Edge - Personal - Microsoft Edge")).toBe(false);
    expect(privateWindowTitle("msedge.exe", edgeTitle("New tab", "[Guest]"))).toBe(false);
    expect(privateWindowTitle("chrome.exe", "Docs - [InPrivate] - Microsoft Edge")).toBe(false);
    expect(privateWindowTitle("chrome.exe", "New Incognito tab - Google Chrome")).toBe(false);
    expect(privateWindowTitle("com.microsoft.edgemac", "New InPrivate Tab")).toBe(false);
    expect(privateWindowTitle("msedge.exe", null)).toBe(false);
    expect(privateWindowTitle(null, "Docs - [InPrivate] - Microsoft Edge")).toBe(false);
  });

  it("没有扩展数据：InPrivate 窗口不截，普通窗口照常；关掉「跳过无痕」后照常截", () => {
    const db = openDatabase(":memory:");
    const guard = new BrowserGuard(db, NOW);
    const policy = readBrowserPolicy({});
    expect(guard.verdict(edge(edgeTitle("Bank", "[InPrivate]")), policy, NOW)).toBe("private_title");
    expect(guard.blocks(edge(edgeTitle("Bank", "Personal")), policy, NOW)).toBe(false);
    expect(guard.blocks(edge(edgeTitle("Bank", "[InPrivate]")), readBrowserPolicy({ browser_skip_incognito: false }), NOW)).toBe(false);
    expect(guard.covers(edge(edgeTitle("Bank", "[InPrivate]")), policy)).toBe(true);
  });

  it("扩展在线、但没获准进入 InPrivate（焦点报成「不在浏览器」）：按标题兜底", () => {
    const edgeCtx = { ...ctx, source: "profile-e", sessionId: "e1", browser: "edge" };
    const { db, write, policy } = setup({}, edgeCtx);
    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 5000);
    write({ kind: "window_focus", windowId: -1 }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(edge(edgeTitle("Private stuff", "[InPrivate]")), policy, NOW)).toBe("private_title");
  });

  it("扩展说焦点在它看得见的普通窗口：以扩展为准，不按标题兜底（宁可漏掉）", () => {
    const edgeCtx = { ...ctx, source: "profile-e", sessionId: "e1", browser: "edge" };
    const { db, write, policy } = setup({}, edgeCtx);
    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(edge(edgeTitle("News", "[InPrivate]")), policy, NOW)).toBe(false);
    expect(guard.blocks(edge(edgeTitle("Other", "[InPrivate]")), policy, NOW)).toBe(false);
  });

  it("Chrome 的无痕窗口标题没有标记：没有扩展数据时认不出来（照常截）", () => {
    const db = openDatabase(":memory:");
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("New Incognito tab - Google Chrome"), readBrowserPolicy({}), NOW)).toBe(false);
  });
});
