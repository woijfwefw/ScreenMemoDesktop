/**
 * 判断截图能不能发给 AI、删的时候算不算干净：照引擎守卫规则②，截图那一刻在线、同一种浏览器的会话有焦点窗口的活动标签
 * 是排除的网站（或跳过无痕时的无痕窗口），这一帧就算排除，不管帧有没有窗口标题（复审 privacy#2）。
 * 宿主给排除的页面只写一行 excluded = 1、没有网址和标题，带标题的帧按标题永远对不上它：守卫因为事件晚到漏截的网银帧，
 * 以前在读取端被当成干净的，发给 AI、删的时候还记进 deleted_clean_frames。
 * 事件行用真实宿主的 rowsFor / insertRows（只写守卫要用的行时再过 guardRows）写入。
 * 临时数据目录里的新库，不碰真实数据；不加载 sharp。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { LOOKAHEAD_MS } from "../shared/browser-align.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { blankRow, insertRows, rowsFor, type EventRow } from "../browser/record.js";
import { guardRows } from "../browser/session.js";
import { aiFrameCommands } from "./aiFrames.js";
import { mediaCommands } from "./media.js";
import { segmentCommands } from "./segments.js";

const DAY = 86_400_000;
const NOW = Date.now();
/** 场景放在三天前（离历史过期的截止时间、宿主收事件的 7 天上限都很远），按本地时间；每个场景隔一小时，会话早已过期 */
const BASE = (() => {
  const d = new Date(NOW - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const T = (h: number, m: number, s = 0) => BASE + h * 3600_000 + m * 60_000 + Math.round(s * 1000);

/** 宿主落库时的规则：排除 bank.example，跳过无痕 */
const HOST_POLICY = readBrowserPolicy({ excluded_domains: ["bank.example"] });

type Session = { session: string; source: string; browser: string; guardOnly?: boolean };

function write(db: DatabaseSync, s: Session, rows: EventRow[]) {
  insertRows(db, { deviceId: "d1", source: s.source, sessionId: s.session, browser: s.browser }, s.guardOnly ? guardRows(rows) : rows, NOW);
}
const hello = (db: DatabaseSync, s: Session, ts: number) => write(db, s, [{ ...blankRow(ts, "hello"), detail: s.guardOnly ? { guardOnly: true } : null }]);
const disconnect = (db: DatabaseSync, s: Session, ts: number) => write(db, s, [blankRow(ts, "disconnect")]);
const extension = (db: DatabaseSync, s: Session, event: Record<string, unknown>) => write(db, s, rowsFor(event, HOST_POLICY, NOW));

type Page = { id: number; windowId: number; url: string; title: string; incognito?: boolean };
const news = (windowId = 1): Page => ({ id: 1, windowId, url: "https://news.example/today", title: "News" });
const bank = (windowId = 1): Page => ({ id: 2, windowId, url: "https://bank.example/account", title: "Bank" });
const secret: Page = { id: 5, windowId: 2, url: "https://secret.example/", title: "Secret", incognito: true };

const activated = (ts: number, tab: Page) => ({ kind: "tab_activated", ts, tab, focused: true });
const checkpoint = (ts: number, tab: Page) => ({ kind: "checkpoint", ts, windows: [{ windowId: tab.windowId, focused: true, incognito: tab.incognito === true, tab }] });
const windowFocus = (ts: number, windowId: number, tab?: Page) => ({ kind: "window_focus", ts, windowId, ...(tab ? { tab } : {}) });

function addFrame(db: DatabaseSync, id: number, at: number, title: string, app = "chrome.exe") {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title)
    VALUES (?, 'd1', ?, ?, ?, ?, ?)`).run(id, at, `f/${id}.webp`, `h${id}`, app, title);
}

const config = (value: Record<string, unknown> | null) => {
  const file = join(tmp.dir, "config.json");
  if (value === null) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify(value));
};
const withDb = <R>(action: (db: DatabaseSync) => R): R => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};
const excludedIds = (frameIds: number[]): number[] =>
  segmentCommands.segment_browser_context({ frameIds, includeSearches: false, includeDownloads: false }).excludedFrameIds;
const tombstones = () => withDb((db) => db.prepare("SELECT screenshot_id FROM browser_frame_exclusions ORDER BY screenshot_id").all()
  .map((row) => Number(row.screenshot_id)));

const A = { session: "a", source: "src-a", browser: "chrome" };
const B = { session: "b", source: "src-b", browser: "chrome", guardOnly: true };
const C = { session: "c", source: "src-c", browser: "chrome" };
const D_EDGE = { session: "d-edge", source: "src-d-edge", browser: "edge" };
const D_CHROME = { session: "d-chrome", source: "src-d-chrome", browser: "chrome" };
const E1 = { session: "e1", source: "src-e", browser: "chrome" };
const E2 = { session: "e2", source: "src-e", browser: "chrome" };
const F_CHROME = { session: "f-chrome", source: "src-f-chrome", browser: "chrome" };
const F_UNBRANDED = { session: "f-unbranded", source: "src-f-unbranded", browser: "chromium" };

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-focus-exclusion-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");

    // 01:00 普通会话：新闻 ↔ 网银来回切
    hello(db, A, T(1, 0));
    extension(db, A, checkpoint(T(1, 0, 1), news()));
    addFrame(db, 1, T(1, 0, 5), "News - Google Chrome");
    extension(db, A, activated(T(1, 0, 10), bank()));
    // 切过去 100 ms 就截了：窗口标题已经是网银，守卫当时还没读到这条事件
    addFrame(db, 2, T(1, 0, 10.1), "Bank - Google Chrome");
    addFrame(db, 3, T(1, 0, 12), "");
    extension(db, A, activated(T(1, 0, 20), news()));
    addFrame(db, 4, T(1, 0, 25), "News - Google Chrome");
    // 事件时间比截图晚 500 ms（LOOKAHEAD_MS 内）
    addFrame(db, 5, T(1, 0, 30), "Bank - Google Chrome");
    extension(db, A, activated(T(1, 0, 30.5), bank()));
    extension(db, A, activated(T(1, 0, 40), news()));
    // 截的时候窗口标题还是新闻、800 ms 后焦点切到网银：发给 AI 时宁可算排除，显示照旧是新闻
    addFrame(db, 6, T(1, 0, 45), "News - Google Chrome");
    extension(db, A, activated(T(1, 0, 45.8), bank()));
    extension(db, A, activated(T(1, 0, 50), news()));
    // 焦点切到网银在 LOOKAHEAD_MS 之外：不算
    addFrame(db, 7, T(1, 0, 55), "News - Google Chrome");
    extension(db, A, activated(T(1, 0, 55) + LOOKAHEAD_MS + 100, bank()));

    // 02:00 只写守卫要用的行的会话（没有网址、域名、标题）
    hello(db, B, T(2, 0));
    extension(db, B, checkpoint(T(2, 0, 1), news()));
    addFrame(db, 11, T(2, 0, 5), "News - Google Chrome");
    extension(db, B, activated(T(2, 0, 10), bank()));
    addFrame(db, 12, T(2, 0, 15), "Bank - Google Chrome");
    addFrame(db, 13, T(2, 0, 16), "");

    // 03:00 无痕窗口（扩展有无痕权限、宿主跳过无痕）
    hello(db, C, T(3, 0));
    extension(db, C, checkpoint(T(3, 0, 1), news()));
    extension(db, C, windowFocus(T(3, 0, 10), 2, secret));
    addFrame(db, 21, T(3, 0, 15), "Secret - Google Chrome");
    extension(db, C, windowFocus(T(3, 0, 20), 1, news()));
    addFrame(db, 22, T(3, 0, 25), "News - Google Chrome");

    // 04:00 Edge 和 Chrome 同时开：Edge 的焦点停在网银，Chrome 在看新闻
    hello(db, D_EDGE, T(4, 0));
    extension(db, D_EDGE, checkpoint(T(4, 0, 1), bank()));
    hello(db, D_CHROME, T(4, 0, 0.5));
    extension(db, D_CHROME, checkpoint(T(4, 0, 2), news()));
    addFrame(db, 31, T(4, 0, 5), "News - Google Chrome");
    addFrame(db, 32, T(4, 0, 6), "Bank - Personal - Microsoft​ Edge", "msedge.exe");

    // 05:00 会话断开 / 浏览器失焦：最后的焦点标签是网银，但不能拿来扣帧
    hello(db, E1, T(5, 0));
    extension(db, E1, checkpoint(T(5, 0, 1), bank()));
    disconnect(db, E1, T(5, 0, 5));
    addFrame(db, 41, T(5, 0, 10), "Bank - Google Chrome");
    hello(db, E2, T(5, 1));
    extension(db, E2, checkpoint(T(5, 1, 1), bank()));
    extension(db, E2, windowFocus(T(5, 1, 5), -1));
    addFrame(db, 42, T(5, 1, 10), "Bank - Google Chrome");
    addFrame(db, 43, T(5, 1, 11), "Bank statement.pdf - Adobe Acrobat", "acrobat.exe");
    // 截图之后、LOOKAHEAD_MS 内才连上的新会话（截图那一刻不在线）：它报的网银不算
    addFrame(db, 44, T(5, 2, 10), "Bank - Google Chrome");
    hello(db, { ...E2, session: "e3" }, T(5, 2, 10.3));
    extension(db, { ...E2, session: "e3" }, checkpoint(T(5, 2, 10.5), bank()));

    // 06:00 认不出品牌的 Chromium 系扩展（报 chromium）可能就装在 chrome.exe 里：它的焦点标签照样算
    hello(db, F_CHROME, T(6, 0));
    extension(db, F_CHROME, checkpoint(T(6, 0, 1), news()));
    hello(db, F_UNBRANDED, T(6, 0, 0.5));
    extension(db, F_UNBRANDED, checkpoint(T(6, 0, 2), bank(3)));
    addFrame(db, 51, T(6, 0, 5), "News - Google Chrome");
    addFrame(db, 52, T(6, 0, 6), "News - Microsoft​ Edge", "msedge.exe");
  });
});

afterEach(() => config(null));

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("排除的网站：带窗口标题的帧也照守卫规则②按焦点认", () => {
  it("宿主给排除的页面只写 excluded = 1、没有网址和标题", () => {
    const row = withDb((db) => db.prepare("SELECT excluded, url, domain, title FROM browser_events WHERE session_id = 'a' AND ts = ?").get(T(1, 0, 10)));
    expect(row).toEqual({ excluded: 1, url: null, domain: null, title: null });
  });

  it("截图那一刻有焦点的是网银：带标题的帧也不发给 AI；事件晚到 LOOKAHEAD_MS 内也算，再晚就不算", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(excludedIds([1, 2, 3, 4, 5, 6, 7])).toEqual([2, 3, 5, 6]);
  });

  it("排除清单清空以后，落库时就排除的行照样算（规则②只看行上的标记和当前规则）", () => {
    config({});
    expect(excludedIds([1, 2, 3, 4, 5, 6, 7])).toEqual([2, 3, 5, 6]);
  });

  it("关了接收：哪些截图不能发照样算", () => {
    config({ browser_extension_enabled: false });
    expect(excludedIds([1, 2, 3, 4, 5, 6, 7])).toEqual([2, 3, 5, 6]);
  });

  it("只写守卫要用的行的会话：所有行都没有标题，带标题的网银帧也扣下", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(excludedIds([11, 12, 13])).toEqual([12, 13]);
  });

  it("无痕窗口有焦点：跳过无痕时扣下带标题的帧，关掉跳过无痕时不扣", () => {
    config({});
    expect(excludedIds([21, 22])).toEqual([21]);
    config({ browser_skip_incognito: false });
    expect(excludedIds([21, 22])).toEqual([]);
  });

  it("Edge 和 Chrome 同时开：只看和前台进程同一种浏览器的会话", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(excludedIds([31, 32])).toEqual([32]);
  });

  it("会话断开、浏览器失焦、不是浏览器、截图时还不在线的会话：不套这条", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(excludedIds([41, 42, 43, 44])).toEqual([]);
  });

  it("报 chromium 的扩展可能装在 chrome.exe 里，它的焦点标签算；不可能装在 Edge 里，不算", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(excludedIds([51, 52])).toEqual([51]);
  });

  it("只影响能不能发给 AI：查看器、抽屉显示的网页不变", () => {
    config({ excluded_domains: ["bank.example"] });
    // 6 号帧截的时候还是新闻（800 ms 后才切到网银）：网址照旧显示
    expect(segmentCommands.frame_page({ frameId: 6 })).toMatchObject({ domain: "news.example", how: "title" });
    expect(segmentCommands.frame_page({ frameId: 1 })).toMatchObject({ domain: "news.example", how: "title" });
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    const context = segmentCommands.segment_browser_context({ frameIds: [1, 4, 6, 7] });
    expect(context.excludedFrameIds).toEqual([6]);
    expect(context.pages.map((p: { frameId: number }) => p.frameId)).toEqual([1, 4, 7]);
  });
});

describe("删记录、删截图时同一道判断", () => {
  it("删掉守卫会话的网页记录：带标题的网银帧记下记号，之后照样不发给 AI", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(mediaCommands.delete_browser_events({ from: T(2, 0), to: T(2, 1) }).deleted).toBeGreaterThan(0);
    expect(tombstones()).toEqual([12, 13]);
    expect(excludedIds([11, 12, 13])).toEqual([12, 13]);
  });

  it("删浏览器的截图：截图那一刻焦点在网银的帧不记成确认干净", async () => {
    config({ excluded_domains: ["bank.example"] });
    expect(await mediaCommands.delete_app_frames({ appId: "chrome.exe" })).toBe(17);
    const clean = aiFrameCommands.ai_deleted_frames({ ids: [1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 21, 22, 31, 41, 42, 44, 51] }).nonBrowser as number[];
    expect(clean).toEqual([1, 4, 7, 11, 22, 31, 41, 42, 44]);
  });
});
