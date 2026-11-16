/**
 * 采集引擎的浏览器守卫：宿主写进 browser_events 的事件 → 前台是排除 / 无痕页面时不截图；
 * 读库失败退避重试、browser-guard.status、关掉接收时什么都不做、Edge InPrivate 标题兜底；
 * 标题对上别的窗口不能盖过敏感的焦点标签；开始 / 恢复录制、睡醒（宿主先检查 / 引擎先跑）、浏览器冷启动时扩展状态还没跟上
 * 先不截（上一段会话没写 disconnect 就没了时按宿主状态文件认出来）；认不出品牌的浏览器不因别的浏览器被排除而停记，
 * 只写守卫要用的行，守卫照样拦（和真实的宿主会话一起跑）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../shared/db.js";
import { STALE_MS } from "../shared/browser-align.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { insertRows, readPolicy, rowsFor, blankRow, type SessionContext } from "../browser/record.js";
import { HostSession } from "../browser/session.js";
import { REVOCATION_FILE, serializeRevocation } from "../browser/revocation.js";
import { writeStartingMarker } from "../browser/starting.js";
import { BrowserGuard, RESUME_GRACE_MS, REWAIT_MIN_GAP_MS, privateWindowTitle } from "./browser-guard.js";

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

  it("宿主断开后不再按它的标签拦（浏览器已经关了，前台的可能是刚重新打开的：只先等一下）；启动时只重放最近的事件", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW)).toBe(true);
    insertRows(db, ctx, [blankRow(NOW - 1000, "disconnect")], NOW - 1000);
    guard.poll(NOW);
    expect(guard.verdict(chrome("Bank - Google Chrome"), policy, NOW)).toBe("resuming");
    expect(guard.blocks(chrome("Bank - Google Chrome"), policy, NOW + RESUME_GRACE_MS)).toBe(false);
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

  it("窗口标题是 InPrivate：即使扩展说焦点在它看得见的普通窗口（焦点事件晚到）、甚至有同名的普通标签，也不截", () => {
    const edgeCtx = { ...ctx, source: "profile-e", sessionId: "e1", browser: "edge" };
    const { db, write, policy } = setup({}, edgeCtx);
    write({ kind: "tab_activated", tab: tab(1, "https://news.example/", "News"), focused: true }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(edge(edgeTitle("News", "[InPrivate]")), policy, NOW)).toBe("private_title");
    expect(guard.verdict(edge(edgeTitle("Other", "[InPrivate]")), policy, NOW)).toBe("private_title");
    // 普通窗口照常
    expect(guard.blocks(edge(edgeTitle("News", "Personal")), policy, NOW)).toBe(false);
  });

  it("Chrome 的无痕窗口标题没有标记：没有扩展数据时认不出来（照常截）", () => {
    const db = openDatabase(":memory:");
    const guard = new BrowserGuard(db, NOW);
    expect(guard.blocks(chrome("New Incognito tab - Google Chrome"), readBrowserPolicy({}), NOW)).toBe(false);
  });
});

describe("BrowserGuard · 标题对上别的窗口，不能盖过敏感的焦点标签", () => {
  it("扩展看得见的无痕窗口在前台：另一个普通窗口的活动标签同名，也不截", () => {
    const { db, write, policy } = setup();
    write({ kind: "checkpoint", windows: [
      { windowId: 1, focused: false, tab: tab(1, "https://www.youtube.com/watch?v=a", "YouTube") },
      { windowId: 9, focused: true, tab: tab(5, "https://www.youtube.com/watch?v=b", "YouTube", { windowId: 9, incognito: true }) },
    ] }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(chrome("YouTube - Google Chrome"), policy, NOW)).toBe("incognito");
  });

  it("排除的网站在前台：另一个窗口里标题是它前缀的普通标签，也不截", () => {
    const { db, write, policy } = setup({ excluded_domains: ["mail.google.com"] });
    write({ kind: "checkpoint", windows: [
      { windowId: 1, focused: false, tab: tab(1, "https://news.example/", "Inbox") },
      { windowId: 2, focused: true, tab: tab(2, "https://mail.google.com/mail/u/0/#inbox", "Inbox (3) - me@gmail.com - Gmail", { windowId: 2 }) },
    ] }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(chrome("Inbox (3) - me@gmail.com - Gmail - Google Chrome"), policy, NOW)).toBe("excluded");
  });

  it("扩展看不见的 InPrivate 窗口在前台（焦点报成 -1）：别的窗口里同名的普通标签不能拿来放行", () => {
    const edgeCtx = { ...ctx, source: "profile-e", sessionId: "e1", browser: "edge" };
    const { db, write, policy } = setup({}, edgeCtx);
    write({ kind: "tab_activated", tab: tab(1, "https://www.youtube.com/", "YouTube"), focused: true }, NOW - 5000);
    write({ kind: "window_focus", windowId: -1 }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(edge(`YouTube - [InPrivate] - Microsoft${ZWSP} Edge`), policy, NOW)).toBe("private_title");
  });

  it("排除的标签在后台窗口、前台是对上标题的普通标签：照常截", () => {
    const { db, write, policy } = setup({ excluded_domains: ["bank.example"] });
    write({ kind: "checkpoint", windows: [
      { windowId: 1, focused: true, tab: tab(1, "https://docs.example/", "Docs") },
      { windowId: 2, focused: false, tab: tab(2, "https://bank.example/", "Bank", { windowId: 2 }) },
    ] }, NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(chrome("Docs - Google Chrome"), policy, NOW)).toBeNull();
  });
});

describe("BrowserGuard · 开始 / 恢复录制时扩展的状态还没跟上", () => {
  const SOURCE = "11111111-2222-3333-4444-555555555555";
  let dir: string;
  let clock: number;
  let db: ReturnType<typeof openDatabase>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sm-guard-resume-"));
    temps.push(dir);
    db = openDatabase(":memory:");
    clock = NOW;
  });

  const beat = (at = clock) => writeFileSync(join(dir, "engine.heartbeat"), String(at));
  const config = (value: Record<string, unknown>) => writeFileSync(join(dir, "config.json"), JSON.stringify(value));
  // pid 用测试进程自己的：守卫会按状态文件里的 pid 看宿主进程还在不在
  const host = () => new HostSession({ dataDir: dir, db, send: () => {}, now: () => clock, pid: process.pid, env: {}, log: () => {}, platform: "win32" });
  const hello = { type: "hello", v: 2, source: SOURCE, browser: "chrome", incognitoAllowed: true };
  const checkpoint = (url: string, title: string) => ({
    type: "event",
    event: { kind: "checkpoint", ts: clock, windows: [{ windowId: 1, focused: true, tab: { id: 7, windowId: 1, active: true, url, title, incognito: false } }] },
  });
  const guardFor = () => new BrowserGuard(db, clock, { hostStatusDir: join(dir, "browser-host") });
  const policy = readBrowserPolicy({ excluded_domains: ["bank.example"] });
  const bank = chrome("Bank - Google Chrome");
  const news = chrome("News - Google Chrome");

  it("排除的网站停在前台时暂停（睡眠 / 停止录制）：恢复后照样不截，直到扩展补发了新的状态", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://bank.example/accounts", "Bank"));
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");

    // 心跳过期：宿主写 disconnect 收尾，什么都不再发
    clock += 40_000;
    h.tick();
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");

    // 引擎恢复、马上截图；宿主要到下一次检查才发现
    beat();
    clock += 1000;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");

    // 宿主恢复：新会话 hello，但扩展的 checkpoint 还没到
    clock += 4000;
    h.tick();
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");

    // 扩展补发 checkpoint：以新状态为准
    h.handle(checkpoint("https://news.example/", "News"));
    clock += 1000;
    guard.poll(clock);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });

  it("暂停时前台是普通页面、暂停期间换成了排除的网站：恢复后先不截，等扩展报了状态再按它判断", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    clock += 40_000;
    h.tick(); // 暂停
    guard.poll(clock);

    beat();
    clock += 1000;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");

    clock += 4000;
    h.tick(); // 宿主恢复，写 hello
    h.handle(checkpoint("https://bank.example/", "Bank"));
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
    clock += 5000;
    h.handle(checkpoint("https://news.example/", "News"));
    guard.poll(clock);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });

  it("应用启动时浏览器早就开着（宿主一直在暂停、一行都没写过）：按宿主状态文件先不截，宿主恢复后照常判断", () => {
    config({ excluded_domains: ["bank.example"] });
    beat(clock - 3600_000);
    const h = host();
    h.handle(hello); // 心跳过期：暂停，不写 hello 行，只写状态文件
    expect(db.prepare("SELECT count(*) AS n FROM browser_events").get()).toEqual({ n: 0 });

    clock += 10_000;
    beat();
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    // 不是同一种浏览器不等
    expect(guard.verdict(edge("Bank - Microsoft Edge"), policy, clock)).toBeNull();

    clock += 4000;
    h.tick(); // 宿主发现心跳：写 hello
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming"); // checkpoint 还没到
    h.handle(checkpoint("https://bank.example/", "Bank"));
    clock += 500;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
  });

  it("宿主一直不恢复（扩展被卸载、浏览器不在录制范围）：从第一次拦起最多等 RESUME_GRACE_MS，不会一直不截", () => {
    beat(clock - 3600_000);
    const h = host();
    h.handle(hello);
    clock += 60_000; // 引擎过了一阵才第一次碰到这个浏览器在前台
    const guard = guardFor();
    expect(guard.verdict(news, policy, clock)).toBe("resuming");
    guard.poll(clock + RESUME_GRACE_MS - 1);
    expect(guard.verdict(news, policy, clock + RESUME_GRACE_MS - 1)).toBe("resuming");
    guard.poll(clock + RESUME_GRACE_MS);
    expect(guard.verdict(news, policy, clock + RESUME_GRACE_MS)).toBeNull();
    // 没什么可拦（没有排除的网站、也不跳过无痕）时根本不等
    const other = guardFor();
    expect(other.verdict(news, readBrowserPolicy({ browser_skip_incognito: false }), clock)).toBeNull();
  });

  it("每次暂停都重新等：上次恢复跟上了，下次暂停再从头计时", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    const pauseAndResume = () => {
      clock += 40_000;
      h.tick(); // 暂停
      beat();
      clock += 1000;
      guard.poll(clock);
      expect(guard.verdict(news, policy, clock)).toBe("resuming");
      clock += 4000;
      h.tick(); // 恢复
      h.handle(checkpoint("https://news.example/", "News"));
      guard.poll(clock);
      expect(guard.verdict(news, policy, clock)).toBeNull();
    };
    pauseAndResume();
    clock += 120_000;
    beat();
    h.tick();
    guard.poll(clock);
    pauseAndResume();
  });

  it("浏览器刚启动（录制中）：hello 之后、扩展报前台标签之前先不截", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    // 一直没报（比如只有扩展看不见的窗口）：hello 后 RESUME_GRACE_MS 就不等了
    expect(guard.verdict(bank, policy, clock + RESUME_GRACE_MS)).toBeNull();
    h.handle(checkpoint("https://bank.example/", "Bank"));
    guard.poll(clock + 500);
    expect(guard.verdict(bank, policy, clock + 500)).toBe("excluded");
  });

  it("关掉又打开「接收」：宿主发现之前先不截", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    config({ excluded_domains: ["bank.example"], browser_extension_enabled: false });
    clock += 5000;
    beat();
    h.tick(); // 宿主写 disconnect（原因 disabled）
    const off = readBrowserPolicy({ excluded_domains: ["bank.example"], browser_extension_enabled: false });
    guard.poll(clock, off);
    expect(guard.verdict(bank, off, clock)).toBeNull();

    config({ excluded_domains: ["bank.example"] });
    clock += 2000;
    guard.poll(clock, policy);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    clock += 3000;
    beat();
    h.tick(); // 宿主发现重新打开
    h.handle(checkpoint("https://news.example/", "News"));
    guard.poll(clock, policy);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });

  it("浏览器真的关了（stdin 结束，disconnect 不带原因）：不留标签状态；前台又是这种浏览器时只按冷启动等一下", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://bank.example/", "Bank"));
    clock += 1000;
    h.shutdown();
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    expect(guard.verdict(bank, policy, clock + RESUME_GRACE_MS)).toBeNull();
  });

  it("暂停收尾留下的标签状态只拦不放，暂停超过 STALE_MS 后作废", () => {
    insertRows(db, ctx, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
    const write = (event: Record<string, unknown>, ts: number) => insertRows(db, ctx, rowsFor({ ...event, ts }, readPolicy({}), ts), ts);
    write({ kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 2000);
    insertRows(db, ctx, [{ ...blankRow(NOW - 1000, "disconnect"), detail: { reason: "paused" } }], NOW - 1000);
    const guard = new BrowserGuard(db, NOW);
    expect(guard.verdict(bank, policy, NOW)).toBe("excluded");
    // 现在的规则没排除它：暂停前的状态不拦，等过了 RESUME_GRACE_MS 也不再因为「没跟上」而拦
    expect(guard.verdict(bank, readBrowserPolicy({}), NOW)).toBe("resuming");
    expect(guard.verdict(bank, readBrowserPolicy({}), NOW + RESUME_GRACE_MS)).toBeNull();
    guard.poll(NOW + STALE_MS);
    expect(guard.verdict(bank, policy, NOW + STALE_MS)).toBeNull();
  });

  it("留下的状态比在线的弱：另一个浏览器配置在线、焦点标签和窗口标题对上了，就以它为准；对不上仍然不截", () => {
    const other = { deviceId: null, source: "profile-b", sessionId: "b1", browser: "chrome" };
    const write = (session: SessionContext, event: Record<string, unknown>, ts: number) =>
      insertRows(db, session, rowsFor({ ...event, ts }, readPolicy({ excluded_domains: ["bank.example"] }), ts), ts);
    insertRows(db, ctx, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
    write(ctx, { kind: "tab_activated", tab: tab(2, "https://bank.example/", "Bank"), focused: true }, NOW - 50_000);
    insertRows(db, ctx, [{ ...blankRow(NOW - 40_000, "disconnect"), detail: { reason: "paused" } }], NOW - 40_000);
    // 配置 A 的窗口在暂停期间关了，宿主没再回来；配置 B 早就恢复、报过状态
    insertRows(db, other, [blankRow(NOW - 30_000, "hello")], NOW - 30_000);
    write(other, { kind: "checkpoint", windows: [{ windowId: 1, focused: true, tab: tab(1, "https://docs.example/", "Docs") }] }, NOW - 29_000);
    const guard = new BrowserGuard(db, NOW);
    // 前台是 B 认领的窗口（标题对上了 B 的焦点标签）：不为一直没接上的 A 等（复审 guard-engine#1）
    expect(guard.verdict(chrome("Docs - Google Chrome"), policy, NOW)).toBeNull();
    // 没人认领的窗口：A 暂停前的焦点标签只拦不放
    expect(guard.verdict(chrome("Something else - Google Chrome"), policy, NOW)).toBe("excluded");
    expect(guard.verdict(chrome("Something else - Google Chrome"), policy, NOW + RESUME_GRACE_MS)).toBe("excluded");
  });
});

describe("BrowserGuard · 睡眠、浏览器冷启动、认不出品牌的浏览器（和真实的宿主会话一起跑）", () => {
  const SOURCE = "11111111-2222-3333-4444-555555555555";
  const MIN = 60_000;
  const HOUR = 3600_000;
  let dir: string;
  let clock: number;
  let db: ReturnType<typeof openDatabase>;
  let sent: { type: string; policy?: { enabled: boolean } }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sm-guard-wake-"));
    temps.push(dir);
    db = openDatabase(":memory:");
    clock = NOW;
    sent = [];
  });

  const beat = (at = clock) => writeFileSync(join(dir, "engine.heartbeat"), String(at));
  const config = (value: Record<string, unknown>) => writeFileSync(join(dir, "config.json"), JSON.stringify(value));
  // pid 用测试进程自己的：守卫会按状态文件里的 pid 看宿主进程还在不在
  const host = (database: DatabaseSync = db) => new HostSession({
    dataDir: dir, db: database, send: (m) => sent.push(m as never), now: () => clock, pid: process.pid, env: {}, log: () => {}, platform: "win32",
  });
  const pushed = () => sent.filter((m) => m.type === "policy").map((m) => m.policy!.enabled);
  const hello = { type: "hello", v: 2, source: SOURCE, browser: "chrome", incognitoAllowed: true };
  const checkpoint = (url: string, title: string) => ({
    type: "event",
    event: { kind: "checkpoint", ts: clock, windows: [{ windowId: 1, focused: true, tab: { id: 7, windowId: 1, active: true, url, title, incognito: false } }] },
  });
  const guardFor = () => new BrowserGuard(db, clock, { hostStatusDir: join(dir, "browser-host") });
  const policy = readBrowserPolicy({ excluded_domains: ["bank.example"] });
  const bank = chrome("Bank - Google Chrome");
  const news = chrome("News - Google Chrome");
  /** 引擎照常每 5 秒一轮（给了宿主的话它也每 5 秒检查一次） */
  const run = (ms: number, guard: BrowserGuard, h?: HostSession) => {
    for (let t = 0; t < ms; t += 5000) {
      clock += 5000;
      beat();
      h?.tick();
      guard.poll(clock);
    }
  };
  const seed = () => {
    const session = { ...ctx, source: SOURCE };
    insertRows(db, session, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
    const ts = NOW - 1000;
    insertRows(db, session, rowsFor({ kind: "tab_activated", ts, tab: tab(2, "https://bank.example/", "Bank"), focused: true }, readPolicy({}), ts), ts);
  };

  for (const [label, sleep] of [["20 分钟", 20 * MIN], ["一整夜", 8 * HOUR]] as const) {
    it(`睡了${label}、醒来时引擎先跑：会话已经过期也拿睡前的焦点标签只拦不放；宿主随后换会话、扩展补发状态后照常`, () => {
      config({ excluded_domains: ["bank.example"] });
      beat();
      const h = host();
      h.handle(hello);
      h.handle(checkpoint("https://bank.example/accounts", "Bank"));
      const guard = guardFor();
      run(15_000, guard, h);
      expect(guard.verdict(bank, policy, clock)).toBe("excluded");

      // 谁都没跑；醒来引擎先写心跳、读库、截图，宿主还没检查（它看到的心跳会是新的）
      clock += sleep;
      beat();
      guard.poll(clock);
      expect(guard.verdict(bank, policy, clock)).toBe("excluded");
      // 只拦不放：不随「没跟上」的等待结束而放行
      guard.poll(clock + RESUME_GRACE_MS);
      expect(guard.verdict(bank, policy, clock + RESUME_GRACE_MS)).toBe("excluded");

      // 宿主检查：发现两次检查隔了太久，按暂停收尾、换会话，推 enabled false → true
      clock += 2000;
      h.tick();
      expect(pushed()).toEqual([false, true]);
      guard.poll(clock);
      expect(guard.verdict(bank, policy, clock)).toBe("excluded");

      // 扩展补发 checkpoint：以新状态为准
      h.handle(checkpoint("https://news.example/", "News"));
      clock += 500;
      guard.poll(clock);
      expect(guard.verdict(news, policy, clock)).toBeNull();
    });
  }

  it("睡醒、引擎先跑，睡前是普通页面：先不截（最多 RESUME_GRACE_MS），宿主换了会话、扩展报了状态就照常", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    run(10_000, guard, h);
    expect(guard.verdict(news, policy, clock)).toBeNull();
    clock += 30 * MIN;
    beat();
    guard.poll(clock);
    expect(guard.verdict(news, policy, clock)).toBe("resuming");
    clock += 3000;
    h.tick();
    h.handle(checkpoint("https://news.example/", "News"));
    guard.poll(clock);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });

  it("睡醒时宿主先检查（心跳过期、按暂停收尾）：同样拦到扩展报了新状态", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://bank.example/accounts", "Bank"));
    const guard = guardFor();
    run(10_000, guard, h);
    clock += 2 * HOUR;
    h.tick(); // 心跳还是睡前的：暂停收尾
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
    clock += 1000;
    beat();
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
    clock += 4000;
    h.tick(); // 恢复：新会话 hello，推 enabled
    expect(pushed()).toEqual([false, true]);
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
    h.handle(checkpoint("https://news.example/", "News"));
    clock += 500;
    guard.poll(clock);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });

  it("睡醒后这个来源一直没动静（宿主在睡眠中没了）：最多拦到醒来后 STALE_MS，「没跟上」最多等 RESUME_GRACE_MS", () => {
    seed();
    const guard = new BrowserGuard(db, NOW);
    const woke = NOW + 20 * MIN;
    guard.poll(woke);
    expect(guard.verdict(bank, policy, woke)).toBe("excluded");
    expect(guard.verdict(news, readBrowserPolicy({}), woke)).toBe("resuming");
    expect(guard.verdict(news, readBrowserPolicy({}), woke + RESUME_GRACE_MS)).toBeNull();
    guard.poll(woke + STALE_MS - 1000);
    expect(guard.verdict(bank, policy, woke + STALE_MS - 1000)).toBe("excluded");
    guard.poll(woke + STALE_MS + 1000);
    expect(guard.verdict(bank, policy, woke + STALE_MS + 1000)).toBeNull();
  });

  it("没睡（引擎一直照常在跑）、宿主没了不再有事件：过期的会话不拿来拦，只按冷启动等一次", () => {
    seed();
    const guard = new BrowserGuard(db, NOW);
    for (let t = NOW + 20_000; t <= NOW + 16 * MIN; t += 20_000) guard.poll(t);
    const at = NOW + 16 * MIN;
    expect(guard.verdict(bank, policy, at)).toBe("resuming");
    expect(guard.verdict(bank, policy, at + RESUME_GRACE_MS)).toBeNull();
  });

  it("录制中冷启动浏览器（会话恢复出排除的网站、窗口已经在前台）：hello 写进库之前也先不截，报了状态按它判断", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h1 = host();
    h1.handle(hello);
    h1.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    clock += 1000;
    h1.shutdown(); // 浏览器关了
    run(2 * MIN, guard);
    // 重新打开：宿主要经启动器拉起 Node、打开数据库才写 hello
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    clock += 800;
    const h2 = host();
    h2.handle(hello);
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    h2.handle(checkpoint("https://bank.example/accounts", "Bank"));
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
    // 不是同一种浏览器不等；没什么可拦时不等
    h2.shutdown();
    guard.poll(clock + 1000);
    expect(guard.verdict(edge("Bank - Microsoft Edge"), policy, clock + 1000)).toBeNull();
    expect(guard.verdict(bank, readBrowserPolicy({ browser_skip_incognito: false }), clock + 1000)).toBeNull();
  });

  it("引擎刚启动、浏览器头一天就关了（只有宿主状态文件知道这个来源）：录制中打开浏览器同样先等；状态文件太旧不算", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    h.shutdown();
    clock += 14 * HOUR;
    beat();
    const guard = guardFor(); // 回看窗口里没有任何事件
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    expect(guard.verdict(bank, policy, clock + RESUME_GRACE_MS)).toBeNull();

    clock += 8 * 24 * HOUR;
    const later = guardFor();
    expect(later.verdict(bank, policy, clock)).toBeNull();
  });

  it("来源一直不来（扩展被卸载、另一个配置没装扩展）：每个来源只等一次；它接上过、再断开才重新等", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h1 = host();
    h1.handle(hello);
    h1.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    h1.shutdown();
    run(10_000, guard);
    expect(guard.verdict(news, policy, clock)).toBe("resuming");
    run(RESUME_GRACE_MS, guard);
    expect(guard.verdict(news, policy, clock)).toBeNull();
    run(10 * MIN, guard);
    expect(guard.verdict(news, policy, clock)).toBeNull();

    const h2 = host();
    h2.handle(hello);
    h2.handle(checkpoint("https://news.example/", "News"));
    run(5000, guard);
    expect(guard.verdict(news, policy, clock)).toBeNull();
    h2.shutdown();
    run(5000, guard);
    expect(guard.verdict(news, policy, clock)).toBe("resuming");
  });

  // 认不出品牌的扩展报 chromium：宿主分不清它在被排除的进程里，还是在没被排除、照常截图的浏览器里
  for (const [excludedApp, appId, name] of [
    ["chrome.exe", "thorium.exe", "Thorium"],
    ["chromium.exe", "arc.exe", "Arc"],
    ["thorium.exe", "360se.exe", "360"],
  ] as const) {
    it(`排除了 ${excludedApp}、扩展报 chromium（其实装在 ${name} 里）：不停记，只写守卫要用的行；守卫一直拦它的排除网站和无痕窗口`, () => {
      config({ excluded_apps: [excludedApp], excluded_domains: ["bank.example"] });
      beat();
      const h = host();
      h.handle({ ...hello, browser: "chromium" });
      // enabled 仍为 true（扩展照常发标签和焦点，守卫靠它拦）；reason 让弹窗说明不记网页
      expect(sent[0]).toMatchObject({ type: "welcome", policy: { enabled: true, reason: "guard_only" } });
      h.handle(checkpoint("https://bank.example/accounts", "Bank"));
      const guard = guardFor();
      const app = (title: string) => ({ appId, windowTitle: title });
      expect(guard.verdict(app(`Bank - ${name}`), policy, clock)).toBe("excluded");
      run(RESUME_GRACE_MS + 1000, guard, h);
      expect(guard.verdict(app(`Bank - ${name}`), policy, clock)).toBe("excluded");
      h.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: 9, incognito: true, tab: { id: 5, windowId: 9, active: true, url: "https://x.example/", title: "X", incognito: true } } });
      guard.poll(clock);
      expect(guard.verdict(app(`X - ${name}`), policy, clock)).toBe("incognito");
      // 普通页面照常截
      h.handle(checkpoint("https://news.example/", "News"));
      guard.poll(clock);
      expect(guard.verdict(app(`News - ${name}`), policy, clock)).toBeNull();
      // 落库的行里没有网址、域名、标题
      expect(db.prepare("SELECT count(*) AS n FROM browser_events WHERE url IS NOT NULL OR domain IS NOT NULL OR title IS NOT NULL").get()).toEqual({ n: 0 });
    });
  }

  it("上一段会话没写 disconnect 就没了（断电 / 强制关机），几分钟后录制中重新打开浏览器：按状态文件当它已断开，hello 进库之前先不截", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h1 = host();
    h1.handle(hello);
    h1.handle(checkpoint("https://bank.example/accounts", "Bank"));
    h1.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: -1 } }); // 关机前在用别的应用
    // 不调 shutdown：宿主没来得及收尾。4 分钟后（库里的会话还没过 STALE_MS）引擎重启
    clock += 4 * MIN;
    beat();
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    // 浏览器起来了：hello 进库后等它报状态，再按状态判断
    clock += 1000;
    const h2 = host();
    h2.handle(hello);
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    h2.handle(checkpoint("https://bank.example/accounts", "Bank"));
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
  });

  it("宿主进程没了（崩溃后浏览器马上重开，状态文件还新鲜）：按 pid 认出来，同样先等", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h1 = host();
    h1.handle(hello);
    h1.handle(checkpoint("https://news.example/", "News"));
    clock += 20_000;
    let alive = true;
    const guard = new BrowserGuard(db, clock, { hostStatusDir: join(dir, "browser-host"), processAlive: () => alive });
    expect(guard.verdict(bank, policy, clock)).toBeNull();
    alive = false;
    clock += 2000;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    expect(guard.verdict(bank, policy, clock + RESUME_GRACE_MS)).toBeNull();
  });

  it("关浏览器时 disconnect 没写进库（库被锁住），状态文件写着未连接：重新打开时同样先等", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    let locked = false;
    const flaky = new Proxy(db, {
      get(target, key) {
        if (key === "exec") {
          return (sql: string) => {
            if (sql === "BEGIN IMMEDIATE" && locked) throw new Error("database is locked");
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DatabaseSync;
    const h1 = host(flaky);
    h1.handle(hello);
    h1.handle(checkpoint("https://news.example/", "News"));
    locked = true;
    clock += 1000;
    h1.shutdown();
    expect(db.prepare("SELECT count(*) AS n FROM browser_events WHERE kind = 'disconnect'").get()).toEqual({ n: 0 });
    clock += 30_000;
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
  });

  it("在「设置 › 浏览器」里断开过（状态文件 revoked、未连接）：这个来源不会再来，之后的引擎进程不按冷启动等它；重新连接后照旧", () => {
    // 排除清单为空，但默认跳过无痕：没断开的来源这时照样要等
    const plain = readBrowserPolicy({});
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    clock += 1000;
    h.noteRevoked();
    h.shutdown();
    expect(JSON.parse(readFileSync(join(dir, "browser-host", `${SOURCE}.status`), "utf8"))).toMatchObject({ connected: false, revoked: true });
    // 刚断开就停止再开始录制（回看窗口里还有它的事件）
    clock += 60_000;
    beat();
    let guard = guardFor();
    guard.poll(clock);
    expect(guard.verdict(news, plain, clock)).toBeNull();
    expect(guard.verdict(bank, policy, clock)).toBeNull();
    // 几天后（只有状态文件知道这个来源）
    clock += 3 * 24 * HOUR;
    beat();
    guard = guardFor();
    guard.poll(clock);
    expect(guard.verdict(news, plain, clock)).toBeNull();
    // 先停录、再断开（库里最后是暂停收尾的会话）：同样不等
    clock += HOUR;
    beat();
    const h2 = host();
    h2.handle(hello);
    h2.handle(checkpoint("https://news.example/", "News"));
    clock += 60_000; // 停止录制：心跳过期，宿主按暂停收尾
    h2.tick();
    h2.noteRevoked();
    h2.shutdown();
    expect(db.prepare("SELECT detail_json FROM browser_events WHERE kind = 'disconnect' ORDER BY id DESC LIMIT 1").get()).toEqual({ detail_json: JSON.stringify({ reason: "paused" }) });
    clock += 1000;
    beat();
    guard = guardFor();
    guard.poll(clock);
    expect(guard.verdict(news, plain, clock)).toBeNull();
    // 重新连接后宿主把 revoked 清掉：之后关了浏览器、再开始录制，又按冷启动等它
    const h3 = host();
    h3.handle(hello);
    h3.handle(checkpoint("https://news.example/", "News"));
    clock += 1000;
    h3.shutdown();
    clock += 60_000;
    beat();
    guard = guardFor();
    guard.poll(clock);
    expect(guard.verdict(news, plain, clock)).toBe("resuming");
  });

  it("两个配置：B 关了以后 A 的普通页面照常截，也不把 B 的等待用掉；B 重新打开、会话恢复出排除的网站时 hello 进库之前先不截（复审 guard-engine#1）", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const B = "22222222-2222-3333-4444-555555555555";
    const a = host();
    a.handle(hello);
    a.handle(checkpoint("https://news.example/", "News"));
    const b1 = host();
    b1.handle({ ...hello, source: B });
    b1.handle(checkpoint("https://docs.example/", "Docs"));
    const guard = guardFor();
    clock += 1000;
    b1.shutdown(); // 关掉 B 的窗口
    guard.poll(clock);
    // A 的普通页面在前台：前台是 A 的，不为关着的 B 等
    expect(guard.verdict(news, policy, clock)).toBeNull();
    run(10 * MIN, guard, a);
    expect(guard.verdict(news, policy, clock)).toBeNull();
    a.handle(checkpoint("https://news.example/", "News"));
    // 重新打开 B：会话恢复出的银行页已经在前台，A 失去焦点；B 的宿主还在启动
    a.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: -1 } });
    clock += 300;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    clock += 900;
    const b2 = host();
    b2.handle({ ...hello, source: B });
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("resuming");
    b2.handle(checkpoint("https://bank.example/accounts", "Bank"));
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
  });

  it("认不出品牌的浏览器（Thorium 报 chromium）关着、Chrome 开着：Chrome 的普通页面不等它；打开 Thorium（没见过的前台进程）时先等，等满了来回切也不再等；Thorium 重启、宿主再启动时从头等，新进程、启动标记 10 分钟内各最多一次（复审 guard-engine#1、engine-refix#1）", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const T = "33333333-2222-3333-4444-555555555555";
    const thoriumHello = { ...hello, source: T, browser: "chromium" };
    const thorium = (title: string, pid = 700) => ({ appId: "thorium.exe", windowTitle: `${title} - Thorium`, pid });
    const chromeNews = { ...news, pid: 100 };
    const code = { appId: "code.exe", windowTitle: "main.ts - Visual Studio Code", pid: 300 };
    const t1 = host();
    t1.handle(thoriumHello);
    t1.handle(checkpoint("https://docs.example/", "Docs"));
    clock += 1000;
    t1.shutdown();
    const a = host();
    a.handle(hello);
    a.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    expect(guard.verdict(chromeNews, policy, clock)).toBeNull();
    run(30_000, guard, a);
    expect(guard.verdict(chromeNews, policy, clock)).toBeNull();
    // 打开 Thorium：hello 进库之前先等
    expect(guard.verdict(thorium("Bank"), policy, clock)).toBe("resuming");
    // Thorium 一直没连上（扩展被停用）：等满了就照常截，标题一直在变也不再等
    run(RESUME_GRACE_MS, guard, a);
    expect(guard.verdict(thorium("Inbox (1)"), policy, clock)).toBeNull();
    run(5000, guard, a);
    expect(guard.verdict(thorium("Inbox (2)"), policy, clock)).toBeNull();
    // 回到 Chrome 认领的页面、切到 VS Code、再回到同一个 Thorium 进程里别的窗口：没有它在启动的迹象，不再等
    expect(guard.verdict(chromeNews, policy, clock)).toBeNull();
    expect(guard.verdict(thorium("Login"), policy, clock)).toBeNull();
    expect(guard.verdict(code, policy, clock)).toBeNull();
    run(20_000, guard, a);
    expect(guard.verdict(thorium("Statement"), policy, clock)).toBeNull();
    // Thorium 重启（前台换成没见过的进程）：会话恢复出来的窗口可能是它的，从头再等
    expect(guard.verdict(thorium("Bank", 701), policy, clock)).toBe("resuming");
    run(RESUME_GRACE_MS, guard, a);
    expect(guard.verdict(thorium("Bank", 701), policy, clock)).toBeNull();
    // 10 分钟内又一个新进程：进程迹象这一份名额用过了，不再从头等
    expect(guard.verdict(thorium("Bank", 702), policy, clock)).toBeNull();
    // 宿主启动了（写了启动标记）：启动标记有自己的名额，不因进程迹象用过而作废，从头等一次（复审 engine-refix#1）
    writeStartingMarker(dir, thoriumHello, process.pid, clock);
    run(5000, guard, a);
    expect(guard.verdict(thorium("Bank", 702), policy, clock)).toBe("resuming");
    run(RESUME_GRACE_MS, guard, a);
    expect(guard.verdict(thorium("Bank", 702), policy, clock)).toBeNull();
    // 宿主一启动就失败、扩展反复重连（标记又更新了），浏览器又重启（又一个新进程）：两份名额都用过了，10 分钟内不再从头等
    writeStartingMarker(dir, thoriumHello, process.pid, clock);
    run(5000, guard, a);
    expect(guard.verdict(thorium("Bank", 702), policy, clock)).toBeNull();
    expect(guard.verdict(thorium("Bank", 703), policy, clock)).toBeNull();
    // 过了 10 分钟，宿主又启动：从头再等；间隔里见过的进程、标记不留到之后再拦
    run(REWAIT_MIN_GAP_MS, guard, a);
    expect(guard.verdict(thorium("Bank", 703), policy, clock)).toBeNull();
    writeStartingMarker(dir, thoriumHello, process.pid, clock);
    run(5000, guard, a);
    expect(guard.verdict(thorium("Bank", 703), policy, clock)).toBe("resuming");
    // 连上了：按它报的状态拦
    const t2 = host();
    t2.handle(thoriumHello);
    t2.handle(checkpoint("https://bank.example/accounts", "Bank"));
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(thorium("Bank", 703), policy, clock)).toBe("excluded");
  });

  it("没有任何在线的兼容会话（见过的来源关着、日常用的浏览器没装扩展）：在编辑器和浏览器之间来回切、中途翻页，只在第一次等，浏览器不会一直截不到（复审 guard-engine#1 跟进）", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const B = "44444444-2222-3333-4444-555555555555";
    const b = host();
    b.handle({ ...hello, source: B, browser: "chromium" });
    b.handle(checkpoint("https://docs.example/", "Docs"));
    b.shutdown();
    clock += 3 * 24 * HOUR;
    beat();
    for (const pid of [4242, undefined]) {
      const guard = new BrowserGuard(db, clock, { hostStatusDir: join(dir, "browser-host"), processAlive: () => false });
      const blocked: number[] = [];
      let frames = 0;
      const frameAt = (app: { appId: string; windowTitle: string; pid?: number }) => {
        guard.poll(clock, policy);
        const verdict = guard.verdict(app, policy, clock);
        clock += 5000;
        beat();
        return verdict;
      };
      for (let n = 1; n <= 20; n += 1) {
        // 在 Chrome 里看上次那页、读 5 秒、翻到下一页、再读 5 秒，然后回编辑器 20 秒
        for (const title of [`Doc ${n} - Google Chrome`, `Doc ${n} - Google Chrome`, `Doc ${n + 1} - Google Chrome`]) {
          if (frameAt({ appId: "chrome.exe", windowTitle: title, pid }) !== null) blocked.push(frames);
          frames += 1;
        }
        for (let i = 0; i < 4; i += 1) expect(frameAt({ appId: "code.exe", windowTitle: "main.ts - Visual Studio Code", pid: 300 })).toBeNull();
      }
      // 只有第一次到浏览器的 15 秒（3 帧）在等
      expect(blocked).toEqual([0, 1, 2]);
      expect(frames).toBe(60);
    }
  });

  it("同一个浏览器进程里的两个配置（Edge「工作」装了扩展、关着，「个人」没装）：在「个人」里来回切不一直等；打开「工作」时宿主一写启动标记就从头等，hello 进库之前不截（复审 guard-engine#1 跟进）", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const W = "55555555-2222-3333-4444-555555555555";
    const workHello = { ...hello, source: W, browser: "edge" };
    const personal = (title: string) => ({ appId: "msedge.exe", windowTitle: `${title} - 个人 - Microsoft${ZWSP} Edge`, pid: 900 });
    const work = (title: string) => ({ appId: "msedge.exe", windowTitle: `${title} - 工作 - Microsoft${ZWSP} Edge`, pid: 900 });
    const code = { appId: "code.exe", windowTitle: "main.ts - Visual Studio Code", pid: 300 };
    const w1 = host();
    w1.handle(workHello);
    w1.handle(checkpoint("https://docs.example/", "Docs"));
    w1.shutdown();
    clock += HOUR;
    beat();
    const guard = guardFor();
    expect(guard.verdict(personal("Weather"), policy, clock)).toBe("resuming");
    run(RESUME_GRACE_MS, guard);
    expect(guard.verdict(personal("Weather"), policy, clock)).toBeNull();
    for (let i = 1; i <= 5; i += 1) {
      expect(guard.verdict(code, policy, clock)).toBeNull();
      run(20_000, guard);
      expect(guard.verdict(personal(`Page ${i}`), policy, clock)).toBeNull();
    }
    // 从配置菜单打开「工作」：会话恢复出银行页（还是同一个 msedge.exe 进程）；宿主读到 hello 先写标记，还在打开数据库
    writeStartingMarker(dir, workHello, process.pid, clock);
    clock += 1000;
    guard.poll(clock);
    expect(guard.verdict(work("Bank"), policy, clock)).toBe("resuming");
    // hello 进库、扩展报了状态：按它拦
    const w2 = host();
    w2.handle(workHello);
    w2.handle(checkpoint("https://bank.example/accounts", "Bank"));
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(work("Bank"), policy, clock)).toBe("excluded");
  });

  describe("从头再等的名额：进程迹象和启动标记各算各的（复审 engine-refix#1）", () => {
    const W = "55555555-2222-3333-4444-555555555555";
    const workHello = { ...hello, source: W, browser: "edge" };
    const personal = (title: string, pid: number) => ({ appId: "msedge.exe", windowTitle: `${title} - 个人 - Microsoft${ZWSP} Edge`, pid });
    const work = (title: string, pid: number) => ({ appId: "msedge.exe", windowTitle: `${title} - 工作 - Microsoft${ZWSP} Edge`, pid });
    /** Edge「工作」装了扩展、关着，「个人」没装：在「个人」里第一次等满，「工作」的等待用完了 */
    const workClosed = () => {
      config({ excluded_domains: ["bank.example"] });
      beat();
      const w1 = host();
      w1.handle(workHello);
      w1.handle(checkpoint("https://docs.example/", "Docs"));
      w1.shutdown();
      clock += HOUR;
      beat();
      const guard = guardFor();
      expect(guard.verdict(personal("Weather", 900), policy, clock)).toBe("resuming");
      run(RESUME_GRACE_MS, guard);
      expect(guard.verdict(personal("Weather", 900), policy, clock)).toBeNull();
      return guard;
    };

    it("Edge 重启过一次（只恢复了「个人」，按新进程白等了一次）：5 分钟后在同一个进程里打开「工作」，宿主一写启动标记照样从头等，hello 进库之前不截", () => {
      const guard = workClosed();
      // 关掉 Edge 再打开，只恢复了「个人」：新的 msedge.exe 进程让「工作」从头等了一次（它其实没打开）
      expect(guard.verdict(personal("Weather", 901), policy, clock)).toBe("resuming");
      run(RESUME_GRACE_MS, guard);
      expect(guard.verdict(personal("Weather", 901), policy, clock)).toBeNull();
      // 5 分钟后从配置菜单打开「工作」（还是 901 这个进程），会话恢复出银行页；宿主读到 hello 先写了标记，还在打开数据库
      run(5 * MIN, guard);
      expect(guard.verdict(personal("Weather", 901), policy, clock)).toBeNull();
      writeStartingMarker(dir, workHello, process.pid, clock);
      clock += 1000;
      beat();
      guard.poll(clock);
      expect(guard.verdict(work("Example Bank", 901), policy, clock)).toBe("resuming");
      // hello 进库、扩展报了状态：按它拦
      const w2 = host();
      w2.handle(workHello);
      w2.handle(checkpoint("https://bank.example/accounts", "Example Bank"));
      clock += 200;
      guard.poll(clock);
      expect(guard.verdict(work("Example Bank", 901), policy, clock)).toBe("excluded");
    });

    it("两个 Chrome 配置都装了扩展（A 开着、B 关着）：Chrome 重启、A 的宿主重连前那一两秒让 B 按新进程从头等过；3 分钟后打开 B，标记写了照样先不截", () => {
      config({ excluded_domains: ["bank.example"] });
      beat();
      const B = "66666666-2222-3333-4444-555555555555";
      const bHello = { ...hello, source: B };
      const win = (title: string, pid: number) => ({ appId: "chrome.exe", windowTitle: `${title} - Google Chrome`, pid });
      const b1 = host();
      b1.handle(bHello);
      b1.handle(checkpoint("https://docs.example/", "Docs"));
      b1.shutdown();
      clock += HOUR;
      beat();
      let a = host();
      a.handle(hello);
      a.handle(checkpoint("https://news.example/", "News"));
      const guard = guardFor();
      expect(guard.verdict(win("News", 100), policy, clock)).toBeNull();
      // 切标签时扩展的事件晚到一点：前台一时没人认领，B 的等待开始、等满
      expect(guard.verdict(win("Mail", 100), policy, clock)).toBe("resuming");
      run(RESUME_GRACE_MS, guard);
      a.handle(checkpoint("https://news.example/", "News"));
      guard.poll(clock);
      expect(guard.verdict(win("News", 100), policy, clock)).toBeNull();
      // 「重新启动以更新」只恢复了 A：A 的宿主重连前，新的 chrome.exe 进程让 B 也从头等了一次（B 根本没打开）
      a.shutdown();
      clock += 2000;
      beat();
      guard.poll(clock);
      expect(guard.verdict(win("News", 101), policy, clock)).toBe("resuming");
      a = host();
      a.handle(hello);
      a.handle(checkpoint("https://news.example/", "News"));
      clock += 1000;
      beat();
      guard.poll(clock);
      expect(guard.verdict(win("News", 101), policy, clock)).toBeNull();
      // 3 分钟后打开 B：会话恢复出银行页，A 的焦点变成 -1；B 的宿主写了启动标记，hello 还没进库
      run(3 * MIN, guard);
      a.tick();
      a.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: -1 } });
      writeStartingMarker(dir, bHello, process.pid, clock);
      clock += 1000;
      beat();
      guard.poll(clock);
      expect(guard.verdict(win("Example Bank", 101), policy, clock)).toBe("resuming");
    });

    /** 每 5 秒一帧（先 poll 再判断），每 30 秒（第 0、6、12… 帧，在 poll 之前）调 sign(第几次) 一次；返回被拦的帧号 */
    const frames = (guard: BrowserGuard, count: number, app: () => { appId: string; windowTitle: string; pid: number }, sign: (k: number) => void) => {
      const blocked: number[] = [];
      for (let n = 0; n < count; n += 1) {
        clock += 5000;
        beat();
        if (n % 6 === 0) sign(n / 6);
        guard.poll(clock, policy);
        if (guard.verdict(app(), policy, clock) !== null) blocked.push(n);
      }
      return blocked;
    };

    it("启动标记反复出现（宿主一启动就失败、扩展反复重连）：10 分钟内只从头等一次，过了 10 分钟才再等一次", () => {
      const guard = workClosed();
      const blocked = frames(guard, 150, () => work("Example Bank", 900), () => writeStartingMarker(dir, workHello, process.pid, clock));
      // 第 0 帧看到标记、等 15 秒（3 帧）；第 120 帧正好过了 REWAIT_MIN_GAP_MS
      expect(REWAIT_MIN_GAP_MS).toBe(120 * 5000);
      expect(blocked).toEqual([0, 1, 2, 120, 121, 122]);
    });

    it("进程迹象和启动标记轮流反复出现：两种迹象 10 分钟内各自最多从头等一次，浏览器不会一直截不到", () => {
      const guard = workClosed();
      let pid = 900;
      const blocked = frames(guard, 150, () => work("Example Bank", pid), (k) => {
        if (k % 2 === 0) pid = 1000 + k; // 浏览器又重启了：前台换成没见过的进程
        else writeStartingMarker(dir, workHello, process.pid, clock); // 宿主又启动了
      });
      // 第 0 帧新进程、第 6 帧启动标记各等一次；之后 10 分钟内都不再等；第 120、126 帧两份名额各自到期，再各等一次
      expect(blocked).toEqual([0, 1, 2, 6, 7, 8, 120, 121, 122, 126, 127, 128]);
    });
  });

  it("只对上在线会话后台窗口的标签不算认领：A 的焦点是 -1，B 会话恢复出的排除页标题以 A 后台窗口的标题开头，hello 进库之前照样先不截（复审 guard-engine#1 跟进）", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const B = "66666666-2222-3333-4444-555555555555";
    const b = host();
    b.handle({ ...hello, source: B });
    b.handle(checkpoint("https://docs.example/", "Docs"));
    b.shutdown();
    clock += MIN;
    beat();
    const a = host();
    a.handle(hello);
    a.handle({ type: "event", event: { kind: "checkpoint", ts: clock, windows: [
      { windowId: 1, focused: true, tab: { id: 7, windowId: 1, active: true, url: "https://news.example/", title: "News", incognito: false } },
      { windowId: 2, focused: false, tab: { id: 8, windowId: 2, active: true, url: "https://router.example/", title: "Login", incognito: false } },
    ] } });
    const guard = guardFor();
    // B 重新打开、银行页在前台：A 收到焦点 -1，B 的 hello 还没进库
    clock += 5000;
    beat();
    a.tick();
    a.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: -1 } });
    guard.poll(clock);
    expect(guard.verdict(chrome("Login - Example Bank - Google Chrome"), policy, clock)).toBe("resuming");
    // 对上 A 焦点窗口的活动标签才算认领
    a.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: 2, tab: { id: 8, windowId: 2, active: true, url: "https://router.example/", title: "Login", incognito: false } } });
    clock += 200;
    guard.poll(clock);
    expect(guard.verdict(chrome("Login - Google Chrome"), policy, clock)).toBeNull();
  });

  it("断开过（状态文件 revoked）、之后重新连接、宿主又启动了（启动标记比状态文件新）：不再当断开过，hello 进库之前照样先等", () => {
    const plain = readBrowserPolicy({});
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    clock += 1000;
    h.noteRevoked();
    h.shutdown();
    clock += HOUR;
    beat();
    const guard = guardFor();
    expect(guard.verdict(news, plain, clock)).toBeNull();
    // 重新连接后打开浏览器：宿主读到 hello 先写标记
    writeStartingMarker(dir, hello, process.pid, clock);
    clock += 1000;
    guard.poll(clock);
    expect(guard.verdict(news, plain, clock)).toBe("resuming");
  });

  it("浏览器关着时在设置里断开（没有宿主去写 revoked）：按断开标记认出来，不按冷启动等它；重新连接后照旧（复审 host-ext#2）", () => {
    const plain = readBrowserPolicy({});
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://news.example/", "News"));
    clock += 1000;
    h.shutdown(); // 浏览器关了：状态文件 connected false、revoked false
    expect(JSON.parse(readFileSync(join(dir, "browser-host", `${SOURCE}.status`), "utf8"))).toMatchObject({ connected: false, revoked: false });
    clock += HOUR;
    beat();
    expect(guardFor().verdict(news, plain, clock)).toBe("resuming");
    // 设置页断开 Chrome：只写了断开标记
    const marker = join(dir, "browser-host", REVOCATION_FILE);
    writeFileSync(marker, serializeRevocation({ all: false, brands: ["chrome"], others: true, at: clock }));
    let guard = guardFor();
    expect(guard.verdict(news, plain, clock)).toBeNull();
    expect(guard.verdict(bank, policy, clock)).toBeNull();
    // 断开的是别的品牌：照旧等
    writeFileSync(marker, serializeRevocation({ all: false, brands: ["edge"], others: false, at: clock }));
    expect(guardFor().verdict(news, plain, clock)).toBe("resuming");
    // 全部断开
    writeFileSync(marker, serializeRevocation({ all: true, brands: ["chrome", "edge", "chromium", "brave"], others: true, at: clock }));
    expect(guardFor().verdict(news, plain, clock)).toBeNull();
    // 重新连接：主进程把品牌从标记里去掉
    rmSync(marker);
    clock += 2000;
    guard = guardFor();
    expect(guard.verdict(news, plain, clock)).toBe("resuming");
  });

  it("断开标记写了、宿主还连着（几秒内自己退出）：在线的会话照常判断，不当成断开过", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h = host();
    h.handle(hello);
    h.handle(checkpoint("https://bank.example/accounts", "Bank"));
    writeFileSync(join(dir, "browser-host", REVOCATION_FILE), serializeRevocation({ all: false, brands: ["chrome"], others: true, at: clock }));
    const guard = guardFor();
    expect(guard.verdict(bank, policy, clock)).toBe("excluded");
  });

  it("宿主还连着（状态文件新鲜、进程在）：不按冷启动等；重连时旧宿主后退出、把状态文件改成未连接，也不影响新会话", () => {
    config({ excluded_domains: ["bank.example"] });
    beat();
    const h1 = host();
    h1.handle(hello);
    h1.handle(checkpoint("https://news.example/", "News"));
    const guard = guardFor();
    run(2 * MIN, guard, h1);
    expect(guard.verdict(news, policy, clock)).toBeNull();
    // 扩展重连：新宿主先接上，旧宿主随后才收尾
    const h2 = host();
    h2.handle(hello);
    h2.handle(checkpoint("https://news.example/", "News"));
    clock += 100;
    h1.shutdown();
    run(5000, guard, h2);
    expect(guard.verdict(news, policy, clock)).toBeNull();
  });
});
