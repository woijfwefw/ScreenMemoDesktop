/**
 * 删掉浏览器的截图时，删的那一刻判断它能不能确认不是排除的网站（deleted_clean_frames）：
 * 能确认的，AI 对话照常发看过它的动态摘要；不能确认的（当时对上排除网站、无痕页面、删记录时留下了记号、刚截的），
 * 删了以后再也看不出来，按无法确认处理。以前浏览器的帧一律按无法确认，删一个浏览器应用的截图，几个月的摘要就都发不出去。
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
import { aiFrameCommands } from "./aiFrames.js";
import { mediaCommands } from "./media.js";

const DAY = 86_400_000;
const MIN = 60_000;
const BASE = (() => {
  const d = new Date(Date.now() - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const T = (h: number, m: number, s = 0) => BASE + h * 3600_000 + m * MIN + s * 1000;

type Ev = {
  ts: number; kind: string; browser?: string; session?: string; windowId?: number; tabId?: number; focused?: boolean;
  url?: string; domain?: string; title?: string; incognito?: boolean;
};

function addEvent(db: DatabaseSync, e: Ev) {
  db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, incognito)
    VALUES (?, ?, 'd1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    e.ts, e.ts, `src-${e.session ?? "s1"}`, e.session ?? "s1", e.browser ?? "chrome", e.kind, e.windowId ?? null, e.tabId ?? null,
    e.focused === undefined ? null : e.focused ? 1 : 0, e.url ?? null, e.domain ?? null, e.title ?? null, e.incognito ? 1 : 0,
  );
}

function addFrame(db: DatabaseSync, id: number, at: number, title: string, app = "chrome.exe") {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title)
    VALUES (?, 'd1', ?, ?, ?, ?, ?)`).run(id, at, `f/${id}.webp`, `h${id}`, app, title);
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
const clean = (ids: number[]) => aiFrameCommands.ai_deleted_frames({ ids }).nonBrowser as number[];

const news = { url: "https://news.example/a", domain: "news.example", title: "News" };
const bank = { url: "https://bank.example/account", domain: "bank.example", title: "Bank" };

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-deleted-frames-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    // Chrome，01:00：先看新闻（1），切到网银（2），再切回新闻（3）；中间在编辑器里（4）
    addEvent(db, { ts: T(1, 0), kind: "hello" });
    addEvent(db, { ts: T(1, 0, 5), kind: "checkpoint", windowId: 1, tabId: 1, focused: true, ...news });
    addFrame(db, 1, T(1, 0, 20), "News - Google Chrome");
    addEvent(db, { ts: T(1, 1), kind: "tab_activated", windowId: 1, tabId: 2, focused: true, ...bank });
    addFrame(db, 2, T(1, 1, 20), "Bank - Google Chrome");
    addEvent(db, { ts: T(1, 2), kind: "tab_activated", windowId: 1, tabId: 1, focused: true, ...news });
    addFrame(db, 3, T(1, 2, 20), "News - Google Chrome");
    addFrame(db, 4, T(1, 2, 30), "main.ts - Visual Studio Code", "code.exe");
    // 03:00：关掉「跳过无痕」期间截的无痕窗口（没有标题，按焦点认）
    addEvent(db, { ts: T(3, 0), kind: "hello", session: "s2" });
    addEvent(db, { ts: T(3, 0, 5), kind: "checkpoint", session: "s2", windowId: 2, tabId: 5, focused: true, incognito: true });
    addFrame(db, 5, T(3, 0, 20), "");
    // 05:00：删网页记录时留下了记号的帧（那段记录已经删了）
    addFrame(db, 6, T(5, 0, 20), "Old page - Google Chrome");
    db.prepare("INSERT INTO browser_frame_exclusions (screenshot_id, created_at) VALUES (6, ?)").run(Date.now());
    // 刚截的（扩展断开时排队的事件可能还没到）
    addFrame(db, 7, Date.now() - MIN, "Something - Google Chrome");
    // 07:00：扩展没连着，对不上任何网页
    addFrame(db, 8, T(7, 0, 20), "Docs - Google Chrome");
    // Edge，09:00：新闻和网银
    addEvent(db, { ts: T(9, 0), kind: "hello", session: "e1", browser: "edge" });
    addEvent(db, { ts: T(9, 0, 5), kind: "checkpoint", session: "e1", browser: "edge", windowId: 1, tabId: 1, focused: true, ...news });
    addFrame(db, 11, T(9, 0, 20), "News - Microsoft Edge", "msedge.exe");
    addEvent(db, { ts: T(9, 1), kind: "tab_activated", session: "e1", browser: "edge", windowId: 1, tabId: 2, focused: true, ...bank });
    addFrame(db, 12, T(9, 1, 20), "Bank - Microsoft Edge", "msedge.exe");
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

describe("删浏览器的截图：删的那一刻按当时的规则判断", () => {
  it("排除了网银、关着跳过无痕：对上新闻的、对不上任何网页的确认干净；网银、无痕页面、有记号的、刚截的不算", async () => {
    config({ excluded_domains: ["bank.example"], browser_skip_incognito: false });
    expect(await mediaCommands.delete_app_frames({ appId: "chrome.exe" })).toBe(7);
    expect(clean([1, 2, 3, 4, 5, 6, 7, 8])).toEqual([1, 3, 8]);
    // 记号跟着截图删了
    expect(withDb((db) => db.prepare("SELECT count(*) AS n FROM browser_frame_exclusions").get()!.n)).toBe(0);
  });

  it("不是浏览器的帧照常确认干净", async () => {
    expect(await mediaCommands.delete_app_frames({ appId: "code.exe" })).toBe(1);
    expect(clean([1, 2, 3, 4])).toEqual([1, 3, 4]);
  });

  it("没有排除清单：对上网银的帧也确认干净（当时没有任何规则能排除它）", async () => {
    config({});
    expect(await mediaCommands.delete_app_frames({ appId: "msedge.exe" })).toBe(2);
    expect(clean([11, 12])).toEqual([11, 12]);
  });

  it("ai_segment_frame_refs 的 deletedNonBrowser 是同一份：字段名照旧，AI 一侧不用改", () => {
    withDb((db) => {
      db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'completed')").run(T(1, 0), T(1, 5));
      db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (1, 'x', ?)")
        .run(JSON.stringify({ v: 2, title: "t", seen_frames: ["1", "2", "3", "4"] }));
    });
    const out = aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1] });
    expect(out.frames).toEqual([]);
    expect(out.deletedNonBrowser).toEqual([1, 3, 4]);
  });
});
