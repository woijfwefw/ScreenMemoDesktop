/**
 * 清除网页记录以后，动态抽屉不该说「这段时间浏览器扩展未连接」（data#3）：
 *   - 按时间 / 全部清除、历史过期：数据层记下清除过的时间段（只存时间），day_segments 给这段时间的段带 browserCleared；
 *   - 正在用的会话的 hello 被删了：browser_sources 仍用删之前留下的那一份（只写守卫要用的行的 guardOnly、扩展版本、
 *     能不能进无痕窗口），不然只写守卫行的浏览器之后新录的段也被说成「未连接」。
 * 临时数据目录里的新库，不碰真实数据；不加载 sharp。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { mediaCommands } from "./media.js";
import { queryCommands } from "./queries.js";
import { segmentCommands } from "./segments.js";

const DAY = 86_400_000;
const MIN = 60_000;
const BASE = (() => {
  const d = new Date(Date.now() - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const T = (h: number, m: number, s = 0) => BASE + h * 3600_000 + m * MIN + s * 1000;
const DAY_KEY = (() => {
  const d = new Date(BASE);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
})();

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};

function addEvent(db: DatabaseSync, ts: number, source: string, kind: string, extra: { domain?: string; detail?: object; browser?: string } = {}) {
  db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, detail_json)
    VALUES (?, ?, 'd1', ?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?)`).run(
    ts, ts, source, `${source}-session`, extra.browser ?? "chrome", kind,
    extra.domain ? `https://${extra.domain}/` : null, extra.domain ?? null, extra.domain ? extra.domain.split(".")[0] : null,
    extra.detail ? JSON.stringify(extra.detail) : null,
  );
}

/** 一段 5 分钟的 Chrome：扩展连着，每帧都对上 domain */
function browsingSegment(db: DatabaseSync, id: number, at: number, domain: string) {
  addEvent(db, at, "p", "checkpoint", { domain });
  db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, 'pending')").run(id, at, at + 5 * MIN);
  for (let k = 0; k < 4; k++) {
    const frame = id * 10 + k;
    db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title)
      VALUES (?, 'd1', ?, ?, ?, 'chrome.exe', ?)`).run(frame, at + 10_000 + k * MIN, `f/${frame}.webp`, `h${frame}`, `${domain.split(".")[0]} - Google Chrome`);
    db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)").run(id, frame, k);
  }
}

const segment = (id: number) => segmentCommands.day_segments({ day: DAY_KEY, activity: true }).find((s: { id: number }) => s.id === id);

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-browser-cleared-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    browsingSegment(db, 1, T(10, 0), "news.example");
    browsingSegment(db, 2, T(14, 0), "docs.example");
    browsingSegment(db, 3, T(18, 0), "site.example");
  });
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("清除过网页记录的时间段（day_segments 的 browserCleared）", () => {
  it("清除前：每段都对得上网址，都不带 browserCleared", () => {
    for (const id of [1, 2, 3]) {
      expect(segment(id).titles.some((t: { url?: string }) => t.url)).toBe(true);
      expect(segment(id).browserCleared).toBeUndefined();
    }
  });

  it("按时间清除 13:00–15:00：那段时间的段没有网址了，带 browserCleared；别的时间的段不带", () => {
    expect(mediaCommands.delete_browser_events({ from: T(13, 0), to: T(15, 0) })).toEqual({ deleted: 1 });
    expect(segment(2).titles.some((t: { url?: string }) => t.url)).toBe(false);
    expect(segment(2).browserCleared).toBe(true);
    expect(segment(1).browserCleared).toBeUndefined();
    expect(segment(3).browserCleared).toBeUndefined();
  });

  it("按网站删不算（那段时间别的网页记录还在，没有网址就是没对上）", () => {
    expect(mediaCommands.delete_browser_events({ domain: "site.example" })).toEqual({ deleted: 1 });
    expect(segment(3).browserCleared).toBeUndefined();
  });

  it("只存时间段，不存网址、网站、标题", () => {
    const columns = withDb((db) => db.prepare("SELECT name FROM pragma_table_info('browser_events_cleared')").all().map((r) => String(r.name)));
    expect(columns.sort()).toEqual(["end_ts", "start_ts"]);
  });
});

describe("正在用的会话的 hello 被删以后（browser_sources）", () => {
  const row = (source: string) => queryCommands.browser_sources({}).find((r: { source: string }) => r.source === source);

  it("全部清除：只写守卫要用的行的来源，之后新写的守卫行照样认得出 guardOnly，扩展版本、能不能进无痕窗口也还在", () => {
    withDb((db) => {
      addEvent(db, T(20, 0), "g", "hello", { browser: "chromium", detail: { protocol: 2, extensionVersion: "0.2.2", incognitoAllowed: true, guardOnly: true } });
      addEvent(db, T(20, 5), "g", "checkpoint", { browser: "chromium" });
    });
    expect(row("g")).toMatchObject({ guardOnly: true, extensionVersion: "0.2.2" });
    mediaCommands.delete_browser_events({ all: true });
    expect(row("g")).toBeUndefined();
    withDb((db) => addEvent(db, T(20, 10), "g", "checkpoint", { browser: "chromium" }));
    expect(row("g")).toMatchObject({ browser: "chromium", guardOnly: true, extensionVersion: "0.2.2", incognitoAllowed: true, protocol: 2, rows: 1 });
  });

  it("按时间清除删掉了最近一次 hello、留下了更早的那次：用删掉的那次（更新），不退回更早的", () => {
    withDb((db) => {
      addEvent(db, T(1, 0), "h", "hello", { browser: "chromium", detail: { protocol: 2, extensionVersion: "0.2.1" } });
      addEvent(db, T(21, 0), "h", "hello", { browser: "chromium", detail: { protocol: 2, extensionVersion: "0.2.2", guardOnly: true } });
    });
    mediaCommands.delete_browser_events({ from: T(20, 59), to: T(21, 1) });
    withDb((db) => addEvent(db, T(21, 5), "h", "checkpoint", { browser: "chromium" }));
    expect(row("h")).toMatchObject({ guardOnly: true, extensionVersion: "0.2.2" });
    // 之后换回正常记录的新会话：表里的 hello 更新，用它
    withDb((db) => addEvent(db, T(22, 0), "h", "hello", { browser: "chromium", detail: { protocol: 2, extensionVersion: "0.2.2" } }));
    expect(row("h")).toMatchObject({ guardOnly: false, extensionVersion: "0.2.2" });
  });
});
