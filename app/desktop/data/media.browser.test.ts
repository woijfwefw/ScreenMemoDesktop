/**
 * 浏览器记录的保留与删除：清除浏览器记录（按时间 / 网站 / 全部）、删某个浏览器应用的全部帧时一起删同一种浏览器的记录、
 * 历史过期时按 ts 一起删。临时数据目录里的新库，不碰真实数据；不压缩图片（不加载 sharp）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOOKBACK_MS } from "../shared/browser-align.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches } from "../shared/browser-url.js";
import { openDatabase } from "../shared/db.js";
import { deleteBrowserEventsForFrames, mediaCommands } from "./media.js";

const NOW = Date.now();
const DAY = 86_400_000;
const MIN = 60_000;

type Row = { ts: number; browser: string | null; kind?: string; domain?: string | null; referrer?: string };

function reset(rows: Row[]) {
  const db = openDatabase();
  try {
    db.exec("DELETE FROM browser_events; DELETE FROM screenshots;");
    const insert = db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, domain, detail_json)
      VALUES (?, ?, 'd1', 'p', 's', ?, ?, ?, ?)`);
    for (const r of rows) {
      insert.run(r.ts, r.ts, r.browser, r.kind ?? "checkpoint", r.domain ?? null, r.referrer ? JSON.stringify({ id: 1, referrerDomain: r.referrer }) : null);
    }
  } finally {
    db.close();
  }
}

function remaining(): Row[] {
  const db = openDatabase();
  try {
    return db.prepare("SELECT ts, browser, kind, domain FROM browser_events ORDER BY ts, id").all()
      .map((r) => ({ ts: Number(r.ts), browser: (r.browser as string | null) ?? null, kind: String(r.kind), domain: (r.domain as string | null) ?? null }));
  } finally {
    db.close();
  }
}

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-media-browser-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("delete_browser_events", () => {
  beforeEach(() => reset([
    { ts: NOW - 3 * DAY, browser: "chrome", domain: "example.com" },
    { ts: NOW - 2 * DAY, browser: "chrome", domain: "mail.example.com" },
    { ts: NOW - 90 * MIN, browser: "chrome", domain: "notexample.com" },
    { ts: NOW - 30 * MIN, browser: "edge", kind: "download", domain: "cdn.other", referrer: "example.com" },
    { ts: NOW - 10 * MIN, browser: "edge", domain: "other.org" },
  ]));

  it("没给范围、网站写错时报错，什么都不删", () => {
    expect(() => mediaCommands.delete_browser_events({})).toThrow();
    expect(() => mediaCommands.delete_browser_events({ domain: "???" })).toThrow();
    expect(remaining()).toHaveLength(5);
  });

  it("按时间（最近一小时）", () => {
    expect(mediaCommands.delete_browser_events({ from: NOW - 60 * MIN, to: NOW })).toEqual({ deleted: 2 });
    expect(remaining().map((r) => r.domain)).toEqual(["example.com", "mail.example.com", "notexample.com"]);
  });

  it("按网站：含子域名和来源是它的下载，不动名字相近的网站", () => {
    expect(mediaCommands.delete_browser_events({ domain: "https://www.example.com/path" })).toEqual({ deleted: 3 });
    expect(remaining().map((r) => r.domain)).toEqual(["notexample.com", "other.org"]);
  });

  it("全部", () => {
    expect(mediaCommands.delete_browser_events({ all: true })).toEqual({ deleted: 5 });
    expect(remaining()).toEqual([]);
  });

  it("按网站和排除规则同一种匹配：多级子域名、*.、大小写、www.、Unicode 写法都一样", () => {
    const stored = [
      "example.com", "mail.example.com", "a.b.example.com", "notexample.com", "example.com.cn", "example.co",
      "xn--fiq228c.com", "www.xn--fiq228c.com", "mail.xn--fiq228c.com", "xn--fiq228c.com.evil", "other.org",
    ];
    for (const rule of ["*.Example.COM", "https://WWW.example.com:8443/x", "中文.com", "https://mail.中文.com/inbox", "example.co"]) {
      reset(stored.map((domain, i) => ({ ts: NOW - i * MIN, browser: "chrome", domain })));
      // 和宿主 / 引擎读 excluded_domains 时完全同一套：规则先规范化，再按「本身或子域名」匹配
      const [normalized] = readBrowserPolicy({ excluded_domains: [rule] }).excludedDomains;
      const expected = stored.filter((domain) => !domainMatches(domain, [normalized]));
      const { deleted } = mediaCommands.delete_browser_events({ domain: rule });
      expect(remaining().map((r) => r.domain).sort()).toEqual([...expected].sort());
      expect(deleted).toBe(stored.length - expected.length);
    }
  });

  it("按网站：来源（referrer）是它子域名的下载也删；名字相近的来源不删", () => {
    reset([
      { ts: NOW - 3 * MIN, browser: "chrome", kind: "download", domain: "cdn.other", referrer: "docs.example.com" },
      { ts: NOW - 2 * MIN, browser: "chrome", kind: "download", domain: "cdn.other", referrer: "notexample.com" },
      { ts: NOW - MIN, browser: "chrome", kind: "download", domain: "cdn.other" },
    ]);
    expect(mediaCommands.delete_browser_events({ domain: "example.com" })).toEqual({ deleted: 1 });
    expect(remaining()).toHaveLength(2);
  });
});

describe("删帧时一起删的浏览器记录", () => {
  it("deleteBrowserEventsForFrames：[from − LOOKBACK_MS, to)", () => {
    const from = NOW - 2 * DAY;
    const to = NOW - DAY;
    reset([
      { ts: from - LOOKBACK_MS - 1, browser: "chrome" },
      { ts: from - LOOKBACK_MS, browser: "chrome" },
      { ts: to - 1, browser: "chrome" },
      { ts: to, browser: "chrome" },
    ]);
    const db = openDatabase();
    try {
      expect(deleteBrowserEventsForFrames(db, from, to)).toBe(2);
      expect(deleteBrowserEventsForFrames(db, null, to)).toBe(1);
    } finally {
      db.close();
    }
    expect(remaining().map((r) => r.ts)).toEqual([to]);
  });

  it("删一个浏览器应用的全部帧：同一种浏览器的记录一起删，认得出品牌的浏览器不动别人的记录；非浏览器应用不动记录", async () => {
    reset([
      { ts: NOW - DAY, browser: "chrome" },
      { ts: NOW - DAY + 1, browser: "edge" },
      { ts: NOW - DAY + 2, browser: null },
      { ts: NOW - DAY + 3, browser: "chromium" },
    ]);
    const db = openDatabase();
    try {
      const shot = db.prepare("INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id) VALUES ('d1', ?, ?, ?, ?)");
      shot.run(NOW - DAY, "f/1.webp", "h1", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
      shot.run(NOW - DAY + 5, "f/2.webp", "h2", "code.exe");
    } finally {
      db.close();
    }
    expect(await mediaCommands.delete_app_frames({ appId: "code.exe" })).toBe(1);
    expect(remaining()).toHaveLength(4);
    expect(await mediaCommands.delete_app_frames({ appId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" })).toBe(1);
    expect(remaining().map((r) => r.browser)).toEqual(["edge", null, "chromium"]);
    // 扩展认不出品牌的浏览器（记成 chromium）：没有帧也照样删它的记录
    expect(await mediaCommands.delete_app_frames({ appId: "vivaldi.exe" })).toBe(0);
    expect(remaining().map((r) => r.browser)).toEqual(["edge", null]);
  });
});

describe("历史过期", () => {
  const settings = {
    compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 30, keepStarred: true, autoMaintenance: false, lastRunAt: null,
  };

  it("预览里带上要过期的浏览器记录条数；执行时按 ts 一起删", async () => {
    reset([
      { ts: NOW - 40 * DAY, browser: "chrome" },
      { ts: NOW - 31 * DAY, browser: "edge", kind: "download" },
      { ts: NOW - 29 * DAY, browser: "chrome" },
      { ts: NOW - MIN, browser: "chrome" },
    ]);
    expect(mediaCommands.history_maintenance_preview({ settings })).toMatchObject({ expireCount: 0, expireBrowserCount: 2 });
    const result = await mediaCommands.run_history_maintenance({ settings });
    expect(result).toMatchObject({ deletedCount: 0, browserEventsDeleted: 2 });
    expect(remaining().map((r) => r.ts)).toEqual([NOW - 29 * DAY, NOW - MIN]);
  });

  it("不过期时不动浏览器记录", async () => {
    reset([{ ts: NOW - 400 * DAY, browser: "chrome" }]);
    const result = await mediaCommands.run_history_maintenance({ settings: { ...settings, expireAfterDays: 0 } });
    expect(result.browserEventsDeleted).toBe(0);
    expect(remaining()).toHaveLength(1);
  });
});
