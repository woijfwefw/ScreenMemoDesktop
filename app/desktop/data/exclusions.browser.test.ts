/**
 * 删浏览器记录（截图留着）以后，排除的网站仍然有效：
 * 「排除的网站」→「同时删除这个网站已有的网页记录」、按时间 / 全部清除、历史过期留下的收藏帧、删别的浏览器应用的记录——
 * 对齐就靠这些行，行一删，原来认得出是排除网站的帧就认不出来了，截图会重新发给 AI。
 * 删之前记下这些帧（browser_frame_exclusions，只存帧 id），读取时照旧当排除网站处理。
 * 临时数据目录里的新库，不碰真实数据；不压缩图片（不加载 sharp）。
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
import { mediaCommands } from "./media.js";
import { queryCommands } from "./queries.js";
import { segmentCommands } from "./segments.js";

const DAY = 86_400_000;
const MIN = 60_000;
const NOW = Date.now();
/** 场景放在三天前（离历史过期的截止时间很远），按本地时间 */
const BASE = (() => {
  const d = new Date(NOW - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const T = (h: number, m: number, s = 0) => BASE + h * 3600_000 + m * MIN + s * 1000;
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

type Ev = {
  ts: number; kind: string; source?: string; session?: string; browser?: string | null; windowId?: number | null; tabId?: number | null;
  focused?: boolean | null; url?: string | null; domain?: string | null; title?: string | null; excluded?: boolean;
};

function addEvent(db: DatabaseSync, e: Ev) {
  db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, excluded)
    VALUES (?, ?, 'd1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    e.ts, e.ts, e.source ?? "pa", e.session ?? "s1", e.browser === undefined ? "chrome" : e.browser, e.kind,
    e.windowId ?? null, e.tabId ?? null, e.focused === undefined || e.focused === null ? null : e.focused ? 1 : 0,
    e.url ?? null, e.domain ?? null, e.title ?? null, e.excluded ? 1 : 0,
  );
}

function addFrame(db: DatabaseSync, id: number, at: number, title: string, app = "chrome.exe", starred = false) {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, starred)
    VALUES (?, 'd1', ?, ?, ?, ?, ?, ?)`).run(id, at, `f/${id}.webp`, `h${id}`, app, title, starred ? 1 : 0);
}

/** 一个会话：先有一个 news 标签，再切到 bank 标签，最后切回 news */
function bankThenNews(db: DatabaseSync, at: number, session: string, bank: string, frames: { bank: number; bankUntitled: number; news: number; newsUntitled: number }) {
  const s = { session, source: `src-${session}` };
  addEvent(db, { ts: at, kind: "hello", ...s });
  addEvent(db, { ts: at + 5000, kind: "checkpoint", windowId: 1, tabId: 2, focused: true, url: "https://news.example/a", domain: "news.example", title: "News", ...s });
  addEvent(db, { ts: at + 10_000, kind: "tab_activated", windowId: 1, tabId: 1, focused: true, url: `https://${bank}/account`, domain: bank, title: "Bank", ...s });
  addFrame(db, frames.bank, at + 20_000, "Bank - Google Chrome");
  addFrame(db, frames.bankUntitled, at + 30_000, "");
  addEvent(db, { ts: at + 60_000, kind: "tab_activated", windowId: 1, tabId: 2, focused: true, url: "https://news.example/a", domain: "news.example", title: "News", ...s });
  addFrame(db, frames.news, at + 70_000, "News - Google Chrome");
  addFrame(db, frames.newsUntitled, at + 80_000, "");
}

const config = (value: Record<string, unknown> | null) => {
  const file = join(tmp.dir, "config.json");
  if (value === null) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify(value));
};

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};

const context = (frameIds: number[]) => segmentCommands.segment_browser_context({ frameIds, includeSearches: false, includeDownloads: false });
const tombstones = () => withDb((db) => db.prepare("SELECT screenshot_id FROM browser_frame_exclusions ORDER BY screenshot_id").all()
  .map((row) => Number(row.screenshot_id)));

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-exclusions-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    // 01:00 按网站删；03:00 删一个没排除的网站；05:00 按时间删；07:00 全部删（每块之间隔开好几个小时，会话早已过期）
    bankThenNews(db, T(1, 0), "a", "bank.example", { bank: 1, bankUntitled: 2, news: 3, newsUntitled: 4 });
    db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'pending')").run(T(1, 0), T(1, 5));
    bankThenNews(db, T(3, 0), "b", "shop.example", { bank: 11, bankUntitled: 12, news: 13, newsUntitled: 14 });
    bankThenNews(db, T(5, 0), "c", "pay.example", { bank: 21, bankUntitled: 22, news: 23, newsUntitled: 24 });
    bankThenNews(db, T(7, 0), "d", "mail.vault.example", { bank: 31, bankUntitled: 32, news: 33, newsUntitled: 34 });
    // 09:00 落库时就排除了的页面（没有网址、标题），没有窗口标题的帧按焦点对上它
    addEvent(db, { ts: T(9, 0), kind: "hello", source: "src-e", session: "e" });
    addEvent(db, { ts: T(9, 0, 5), kind: "checkpoint", source: "src-e", session: "e", windowId: 1, tabId: 1, focused: true, excluded: true });
    addFrame(db, 61, T(9, 0, 20), "");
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

describe("删网页记录后，排除的网站对已有截图仍然有效", () => {
  it("加了排除再「同时删除这个网站已有的网页记录」：这些截图照样不发给 AI，抽屉 / 查看器也不把它们安到别的网页上", () => {
    config({ excluded_domains: ["bank.example"] });
    // 2 号帧没有窗口标题，按有焦点窗口的活动标签认出是 bank
    expect(context([1, 2, 3, 4]).excludedFrameIds).toEqual([1, 2]);

    expect(mediaCommands.delete_browser_events({ domain: "bank.example" })).toEqual({ deleted: 1 });
    const after = context([1, 2, 3, 4]);
    expect(after.excludedFrameIds).toEqual([1, 2]);
    expect(after.pages.map((p: { frameId: number }) => p.frameId)).toEqual([3, 4]);
    // 删了 bank 那一行，2 号帧按焦点会退回更早的 news 标签：不能这样认
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 1 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 4 })).toMatchObject({ domain: "news.example", how: "focus" });
    const seg = segmentCommands.day_segments({ day: dayOf(T(1, 0)), activity: true }).find((s: { id: number }) => s.id === 1);
    expect(seg.frameCount).toBe(4);
    expect(seg.titles).toEqual([
      { appId: "chrome.exe", title: "News", frames: 2, url: "https://news.example/a", domain: "news.example", frameIds: [3, 4] },
      { appId: "chrome.exe", title: "Bank - Google Chrome", frames: 1, frameIds: [1] },
    ]);
  });

  it("记下的只有帧 id：不留网站、网址、标题", () => {
    expect(tombstones()).toEqual([1, 2]);
    const columns = withDb((db) => db.prepare("SELECT name FROM pragma_table_info('browser_frame_exclusions')").all().map((r) => String(r.name)));
    expect(columns.sort()).toEqual(["created_at", "screenshot_id"]);
  });

  it("关闭接收时记下的帧照样不发给 AI（只是不再给网站、标题）", () => {
    config({ browser_extension_enabled: false });
    expect(context([1, 2, 3, 4])).toEqual({ pages: [], searches: [], downloads: [], excludedFrameIds: [1, 2], missingFrameIds: [] });
  });

  it("删一个没有排除的网站的记录：不记任何帧", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(mediaCommands.delete_browser_events({ domain: "shop.example" })).toEqual({ deleted: 1 });
    expect(tombstones()).toEqual([1, 2]);
    expect(context([11, 12, 13, 14]).excludedFrameIds).toEqual([]);
  });

  it("按时间清除：时段里对上排除网站的帧照样不发；只删别的行、排除照样认得出的帧不用记", () => {
    config({ excluded_domains: ["bank.example", "pay.example"] });
    expect(context([21, 22, 23, 24]).excludedFrameIds).toEqual([21, 22]);
    // 只删 news 的 checkpoint（bank 那一行还在，21、22 仍按它认得出）
    expect(mediaCommands.delete_browser_events({ from: T(5, 0, 5), to: T(5, 0, 5) })).toEqual({ deleted: 1 });
    expect(tombstones()).toEqual([1, 2]);
    expect(mediaCommands.delete_browser_events({ from: T(5, 0), to: T(5, 2) })).toEqual({ deleted: 3 });
    expect(context([21, 22, 23, 24]).excludedFrameIds).toEqual([21, 22]);
    expect(tombstones()).toEqual([1, 2, 21, 22]);
  });

  it("落库时就排除的页面：现在清单是空的，按时间清除后也照样不发", () => {
    config({});
    expect(context([61]).excludedFrameIds).toEqual([61]);
    expect(mediaCommands.delete_browser_events({ from: T(9, 0), to: T(9, 1) })).toEqual({ deleted: 2 });
    expect(context([61]).excludedFrameIds).toEqual([61]);
    expect(tombstones()).toEqual([1, 2, 21, 22, 61]);
  });

  it("全部清除（含子域名命中的规则）", () => {
    config({ excluded_domains: ["*.vault.example"] });
    expect(context([31, 32, 33, 34]).excludedFrameIds).toEqual([31, 32]);
    mediaCommands.delete_browser_events({ all: true });
    expect(withDb((db) => Number(db.prepare("SELECT count(*) AS n FROM browser_events").get()!.n))).toBe(0);
    expect(context([31, 32, 33, 34]).excludedFrameIds).toEqual([31, 32]);
    // 后来把网站移出排除清单：这些帧仍然不发（宁可少发；记下的不带网站，没法按网站恢复）
    config({});
    expect(context([31, 32]).excludedFrameIds).toEqual([31, 32]);
  });

  it("删掉截图时一起删掉它的记号", async () => {
    withDb((db) => addFrame(db, 41, T(9, 0), "x", "chrome.exe"));
    expect(tombstones().length).toBeGreaterThan(0);
    expect(await mediaCommands.delete_app_frames({ appId: "chrome.exe" })).toBe(18);
    expect(tombstones()).toEqual([]);
  });
});

describe("历史过期留下的收藏帧", () => {
  it("过期删掉了那段时间的浏览器记录，收藏着留下的排除网站截图仍然不发", async () => {
    config({ excluded_domains: ["bank.example"] });
    withDb((db) => bankThenNews(db, NOW - 40 * DAY, "old", "bank.example", { bank: 51, bankUntitled: 52, news: 53, newsUntitled: 54 }));
    withDb((db) => db.exec("UPDATE screenshots SET starred = 1 WHERE id IN (51, 53)"));
    expect(context([51, 53]).excludedFrameIds).toEqual([51]);
    const settings = {
      compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 30, keepStarred: true, autoMaintenance: false, lastRunAt: null,
    };
    const result = await mediaCommands.run_history_maintenance({ settings });
    expect(result).toMatchObject({ deletedCount: 2, browserEventsDeleted: 4 });
    expect(context([51, 53]).excludedFrameIds).toEqual([51]);
    // 只记了留下来的那一帧（52 已经随过期删掉）
    expect(tombstones()).toEqual([51]);
  });
});

describe("记号的数量和清除（browser_frame_exclusions_stats / clear）", () => {
  it("能看到有几张、能全部清掉；清掉后这些截图只按剩下的记录判断（对应的记录已经删了，认不出来就会照常发给 AI）", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(mediaCommands.browser_frame_exclusions_stats({})).toEqual({ count: 1 });
    expect(context([51, 53]).excludedFrameIds).toEqual([51]);
    expect(mediaCommands.browser_frame_exclusions_clear({})).toEqual({ cleared: 1 });
    expect(mediaCommands.browser_frame_exclusions_stats({})).toEqual({ count: 0 });
    expect(tombstones()).toEqual([]);
    expect(context([51, 53]).excludedFrameIds).toEqual([]);
    // 再清一次：没有可清的
    expect(mediaCommands.browser_frame_exclusions_clear({})).toEqual({ cleared: 0 });
  });

  it("跳过无痕时，删记录前对上无痕页面的帧也记下（关了跳过无痕就不记）", () => {
    withDb((db) => {
      addEvent(db, { ts: T(11, 0), kind: "hello", source: "src-i", session: "i" });
      db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, incognito)
        VALUES (?, ?, 'd1', 'src-i', 'i', 'chrome', 'checkpoint', 1, 1, 1, 1)`).run(T(11, 0, 5), T(11, 0, 5));
      addFrame(db, 71, T(11, 0, 20), "");
    });
    config({ browser_skip_incognito: false });
    expect(context([71]).excludedFrameIds).toEqual([]);
    config({});
    expect(context([71]).excludedFrameIds).toEqual([71]);
    expect(mediaCommands.delete_browser_events({ from: T(11, 0), to: T(11, 1) })).toEqual({ deleted: 2 });
    expect(tombstones()).toEqual([71]);
    expect(context([71]).excludedFrameIds).toEqual([71]);
  });
});

describe("后台窗口里停着排除网站 / 无痕页：没有标题的后台行只在附近有过焦点时才算", () => {
  it("切到那个窗口时 window_focus 查不到标签（只带 windowId）：之前后台 checkpoint 报的排除标签照样按焦点认出，删记录前记下", () => {
    config({});
    const s = { source: "src-bg1", session: "bg1" };
    withDb((db) => {
      addEvent(db, { ts: T(13, 0), kind: "hello", ...s });
      addEvent(db, { ts: T(13, 0, 5), kind: "checkpoint", windowId: 1, tabId: 1, focused: true, url: "https://news.example/a", domain: "news.example", title: "News", ...s });
      addEvent(db, { ts: T(13, 0, 5), kind: "checkpoint", windowId: 2, tabId: 9, focused: false, excluded: true, ...s });
      addFrame(db, 81, T(13, 0, 30), "News - Google Chrome");
      addEvent(db, { ts: T(13, 2, 0), kind: "window_focus", windowId: 2, focused: true, ...s });
      addFrame(db, 82, T(13, 2, 30), "Google Chrome");
    });
    expect(context([81, 82]).excludedFrameIds).toEqual([82]);
    expect(mediaCommands.delete_browser_events({ from: T(13, 0), to: T(13, 3) })).toEqual({ deleted: 4 });
    expect(tombstones()).toContain(82);
    expect(tombstones()).not.toContain(81);
    expect(context([81, 82]).excludedFrameIds).toEqual([82]);
  });

  it("前台标签直接跳到排除的网站（导航行不带焦点、没有标题）：靠之前那个窗口有焦点的行认出，删记录前记下", () => {
    config({});
    const s = { source: "src-bg2", session: "bg2" };
    withDb((db) => {
      addEvent(db, { ts: T(15, 0), kind: "hello", ...s });
      addEvent(db, { ts: T(15, 0, 5), kind: "checkpoint", windowId: 1, tabId: 1, focused: true, url: "https://news.example/a", domain: "news.example", title: "News", ...s });
      addFrame(db, 91, T(15, 0, 30), "News - Google Chrome");
      addEvent(db, { ts: T(15, 1, 0), kind: "navigation", windowId: 1, tabId: 1, excluded: true, ...s });
      addFrame(db, 92, T(15, 1, 30), "");
    });
    expect(context([91, 92]).excludedFrameIds).toEqual([92]);
    expect(mediaCommands.delete_browser_events({ from: T(15, 0), to: T(15, 2) })).toEqual({ deleted: 3 });
    expect(tombstones()).toContain(92);
    expect(tombstones()).not.toContain(91);
    expect(context([91, 92]).excludedFrameIds).toEqual([92]);
  });

  it("从没切过去：后台窗口每 5 分钟报一次排除 / 无痕标签，前台的帧都不算排除，删记录时什么都不记", () => {
    config({});
    const s = { source: "src-bg3", session: "bg3" };
    const frames: number[] = [];
    withDb((db) => {
      addEvent(db, { ts: T(17, 0), kind: "hello", ...s });
      for (let k = 0; k < 6; k++) {
        const at = T(17, k * 5, 1);
        addEvent(db, { ts: at, kind: "checkpoint", windowId: 1, tabId: 1, focused: true, url: "https://news.example/a", domain: "news.example", title: "News", ...s });
        addEvent(db, { ts: at, kind: "checkpoint", windowId: 2, tabId: 9, focused: false, excluded: true, ...s });
        db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, incognito)
          VALUES (?, ?, 'd1', ?, ?, 'chrome', 'checkpoint', 3, 8, 0, 1)`).run(at, at, s.source, s.session);
        addFrame(db, 111 + k * 2, at + 30_000, "News - Google Chrome");
        addFrame(db, 112 + k * 2, at + 60_000, "");
        frames.push(111 + k * 2, 112 + k * 2);
      }
    });
    expect(context(frames).excludedFrameIds).toEqual([]);
    const before = tombstones();
    expect(mediaCommands.delete_browser_events({ from: T(17, 0), to: T(17, 30) })).toEqual({ deleted: 19 });
    expect(tombstones()).toEqual(before);
    expect(context(frames).excludedFrameIds).toEqual([]);
  });
});

describe("browser_sources 的缓存", () => {
  it("清除记录后立刻反映（不等缓存过期）：删掉的是中间的行也一样", () => {
    withDb((db) => {
      addEvent(db, { ts: NOW - MIN, kind: "hello", source: "fresh", session: "f1" });
      addEvent(db, { ts: NOW - MIN + 1, kind: "checkpoint", source: "fresh", session: "f1", windowId: 1, tabId: 1, url: "https://a.example/", domain: "a.example", title: "A" });
      addEvent(db, { ts: NOW - MIN + 2, kind: "window_focus", source: "fresh", session: "f1", windowId: -1, focused: false });
    });
    const fresh = () => queryCommands.browser_sources({}).find((r: { source: string }) => r.source === "fresh");
    expect(fresh()).toMatchObject({ rows: 3, lastKind: "window_focus", kinds: { hello: 1, checkpoint: 1, window_focus: 1 } });
    expect(queryCommands.browser_events_stats({})).toMatchObject({ count: 3, byKind: { hello: 1, checkpoint: 1, window_focus: 1 } });
    expect(mediaCommands.delete_browser_events({ domain: "a.example" })).toEqual({ deleted: 1 });
    expect(fresh()).toMatchObject({ rows: 2, lastKind: "window_focus", kinds: { hello: 1, window_focus: 1 } });
    expect(fresh().kinds.checkpoint).toBeUndefined();
    expect(queryCommands.browser_events_stats({})).toMatchObject({ count: 2, byKind: { hello: 1, window_focus: 1 } });
    expect(queryCommands.browser_events_stats({}).byKind.checkpoint).toBeUndefined();
  });
});
