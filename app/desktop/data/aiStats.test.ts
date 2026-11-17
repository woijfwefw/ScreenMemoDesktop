/**
 * AI 助手页的本机数据概况（设计 R · P0）：ai_local_stats（S1「AI 能看到的数据」卡）和 ai_scope_stats（右栏「这个范围里有什么」）。
 * - 只有数字和时刻，不带标题、网址、屏幕文字；
 * - 排除的应用（config.json excluded_apps，比较不分大小写）不单列、不算进截图数；网页记录按现在的规则去掉排除的网站、无痕页面；
 * - 只走覆盖索引，不读每行带 OCR 全文的 screenshots 表本身。
 * 用临时数据目录里的新库和 config.json（不碰真实数据）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { USAGE_GAP_CAP_MS, invalidateBrowserSourcesCache, queryCommands } from "./queries.js";

const q = queryCommands;
const T = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s).getTime();
const NOW = T(16, 15, 0);
const S = 1000;

const config = (value: Record<string, unknown>) => writeFileSync(join(tmp.dir, "config.json"), JSON.stringify(value));
const RULES = { excluded_apps: ["KeePass.exe"], excluded_domains: ["bank.example"] };

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-stats-"));
  config(RULES);
  const db = openDatabase();
  try {
    db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'laptop', 'windows')");
    const shot = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const frames: [number, string, number, string | null, string | null][] = [
      [1, "d1", T(3, 10, 0), "chrome.exe", "最早"],
      [2, "d1", T(10, 9, 0), "code.exe", "上周"],
      [3, "d1", T(16, 14, 0, 0), "chrome.exe", "GitHub"],
      [4, "d1", T(16, 14, 0, 10), "chrome.exe", "GitHub"],
      [5, "d1", T(16, 14, 0, 30), "code.exe", "main.ts"],
      [6, "d1", T(16, 14, 1, 0), "keepass.exe", "KeePass 密码库"],
      [7, "d1", T(16, 14, 1, 20), "code.exe", "main.ts"],
      [8, "d1", T(16, 14, 30, 0), "figma.exe", "海报 v3"],
      [9, "d2", T(16, 14, 0, 5), "chrome.exe", "Mobile"],
      [10, "d2", T(16, 14, 5, 0), null, null],
    ];
    for (const [id, device, at, app, title] of frames) shot.run(id, device, at, `f/${id}.webp`, `h${id}`, app, title, `屏幕文字 ${title}`);

    const seg = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status, merged_into_id) VALUES (?, 'd1', ?, ?, ?, ?)");
    const res = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, NULL)");
    const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
    seg.run(1, T(16, 14, 0), T(16, 14, 5), "completed", null);
    res.run(1, "看 GitHub、写代码");
    sample.run(1, 3, 0);
    sample.run(1, 5, 1);
    seg.run(2, T(16, 14, 25), T(16, 14, 35), "pending", null);
    seg.run(3, T(15, 9, 0), T(15, 9, 5), "completed", null);
    res.run(3, "昨天");
    seg.run(4, T(16, 14, 10), T(16, 14, 15), "completed", 1);
    res.run(4, "并进了第 1 段");
    seg.run(5, T(16, 14, 1), T(16, 14, 2), "completed", null);
    res.run(5, "排除的应用");
    sample.run(5, 6, 0);

    const event = db.prepare(`INSERT INTO browser_events (ts, received_at, source, session_id, browser, kind, url, domain, incognito, excluded, detail_json)
      VALUES (?, ?, 's1', 'sess', 'chrome', ?, ?, ?, ?, ?, ?)`);
    event.run(T(16, 9, 0), T(16, 9, 0), "hello", null, null, 0, 0, JSON.stringify({ extensionVersion: "0.2.3" }));
    event.run(T(16, 14, 0), T(16, 14, 0), "navigation", "https://a.example/x", "a.example", 0, 0, null);
    event.run(T(16, 14, 2), T(16, 14, 2), "navigation", "https://www.a.example/y", "www.a.example", 0, 0, null);
    // 落库后才加进排除清单的网站：按现在的规则不算
    event.run(T(16, 14, 3), T(16, 14, 3), "navigation", "https://login.bank.example/", "login.bank.example", 0, 0, null);
    // 落库时就排除的、无痕的、后台标签的导航（没有网址）、昨天的
    event.run(T(16, 14, 4), T(16, 14, 4), "navigation", null, null, 0, 1, null);
    event.run(T(16, 14, 5), T(16, 14, 5), "navigation", "https://private.example/", "private.example", 1, 0, null);
    event.run(T(16, 14, 6), T(16, 14, 6), "navigation", null, "bg.example", 0, 0, null);
    event.run(T(15, 20, 0), T(15, 20, 0), "navigation", "https://a.example/old", "a.example", 0, 0, null);
    event.run(NOW - 2 * 60 * S, NOW - 2 * 60 * S, "checkpoint", "https://a.example/x", "a.example", 0, 0, null);
  } finally {
    db.close();
  }
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("ai_local_stats", () => {
  it("最早一天、有数据的天数、今天的截图（不算排除的应用）、今天已归纳的动态、整理到哪、扩展、排除清单条数", () => {
    config(RULES);
    expect(q.ai_local_stats({ now: NOW })).toEqual({
      earliestDay: "2026-11-03",
      daysWithData: 3,
      todayScreenshots: 7,
      // 第 1 段和只有排除应用的第 5 段（数量可以给）；没归纳的、并进别的段的不算
      todaySegments: 2,
      lastSummarizedAt: T(16, 14, 5),
      autoSummaries: null,
      browserExtension: { connected: true, todayRecords: 2 },
      excludedApps: 1,
      excludedSites: 1,
      lastCapturedAt: T(16, 14, 30),
    });
  });

  it("不带标题、网址、屏幕文字、排除的应用名", () => {
    config(RULES);
    const text = JSON.stringify(q.ai_local_stats({ now: NOW })).toLowerCase();
    for (const secret of ["keepass", "bank", "github", "a.example", "屏幕文字", "密码"]) expect(text).not.toContain(secret);
  });

  it("跳过无痕关掉时无痕页面也算；关了接收网页记录时什么都不给", () => {
    config({ ...RULES, browser_skip_incognito: false });
    expect(q.ai_local_stats({ now: NOW }).browserExtension).toEqual({ connected: true, todayRecords: 3 });
    config({ ...RULES, browser_extension_enabled: false });
    expect(q.ai_local_stats({ now: NOW }).browserExtension).toEqual({ connected: false, todayRecords: 0 });
    config(RULES);
  });

  it("扩展超过 7 分钟没动静、最后一行是 disconnect：不算连着", () => {
    config(RULES);
    expect(q.ai_local_stats({ now: NOW + 10 * 60 * S }).browserExtension.connected).toBe(false);
    const db = openDatabase();
    try {
      db.prepare(`INSERT INTO browser_events (ts, received_at, source, session_id, browser, kind) VALUES (?, ?, 's1', 'sess', 'chrome', 'disconnect')`)
        .run(NOW - 60 * S, NOW - 60 * S);
    } finally {
      db.close();
    }
    expect(q.ai_local_stats({ now: NOW }).browserExtension.connected).toBe(false);
    const db2 = openDatabase();
    try {
      db2.exec("DELETE FROM browser_events WHERE kind = 'disconnect'");
    } finally {
      db2.close();
    }
    invalidateBrowserSourcesCache();
    expect(q.ai_local_stats({ now: NOW }).browserExtension.connected).toBe(true);
  });

  it("空库：没有数字可报的给 0 / null", () => {
    const empty = mkdtempSync(join(tmpdir(), "sm-ai-stats-empty-"));
    const saved = tmp.dir;
    tmp.dir = empty;
    invalidateBrowserSourcesCache();
    try {
      expect(q.ai_local_stats({ now: NOW })).toEqual({
        earliestDay: null,
        daysWithData: 0,
        todayScreenshots: 0,
        todaySegments: 0,
        lastSummarizedAt: null,
        autoSummaries: null,
        browserExtension: { connected: false, todayRecords: 0 },
        excludedApps: 0,
        excludedSites: 0,
        lastCapturedAt: null,
      });
    } finally {
      tmp.dir = saved;
      invalidateBrowserSourcesCache();
      try {
        rmSync(empty, { recursive: true, force: true });
      } catch {
        /* 同上 */
      }
    }
  });
});

describe("ai_scope_stats", () => {
  it("按应用：张数、动态段数、估算时长（到同一设备下一帧，单次封顶）；排除的应用不列、不算；没有应用的帧算进总数", () => {
    config(RULES);
    const stats = q.ai_scope_stats({ start: T(16, 14, 0), end: T(16, 15, 0), now: NOW });
    expect(stats).toEqual({
      start: T(16, 14, 0),
      end: T(16, 15, 0),
      screenshots: 7,
      segments: 2,
      perApp: [
        // d1：10 秒 + 20 秒；d2：到下一帧 4 分 55 秒，封顶
        { appId: "chrome.exe", screenshots: 3, segments: 1, durationMs: 30 * S + USAGE_GAP_CAP_MS },
        // 30 秒 + 到 14:30 那一帧 28 分多，封顶
        { appId: "code.exe", screenshots: 2, segments: 1, durationMs: 30 * S + USAGE_GAP_CAP_MS },
        { appId: "figma.exe", screenshots: 1, segments: 0, durationMs: USAGE_GAP_CAP_MS },
      ],
    });
    expect(JSON.stringify(stats).toLowerCase()).not.toContain("keepass");
  });

  it("时长不超过范围的结束", () => {
    config(RULES);
    const stats = q.ai_scope_stats({ start: T(16, 14, 0), end: T(16, 14, 0, 20), now: NOW });
    // d1：14:00:00 → 14:00:10 是 10 秒，14:00:10 → 下一帧在范围外，只算到 14:00:20；d2：14:00:05 → 只算到 14:00:20
    expect(stats.perApp).toEqual([{ appId: "chrome.exe", screenshots: 3, segments: 1, durationMs: 35 * S }]);
  });

  it("只看某些应用：截图和动态都按这些应用算；排除的应用即使点名也不给", () => {
    config(RULES);
    const stats = q.ai_scope_stats({ start: T(16, 14, 0), end: T(16, 15, 0), apps: ["code.exe", "KeePass.exe"], now: NOW });
    expect(stats.screenshots).toBe(2);
    expect(stats.segments).toBe(1);
    expect(stats.perApp.map((row: any) => row.appId)).toEqual(["code.exe"]);
  });

  it("范围不对时报错", () => {
    expect(() => q.ai_scope_stats({ start: T(16, 15, 0), end: T(16, 14, 0) })).toThrow("时间范围不对");
    expect(() => q.ai_scope_stats({ start: "x", end: 1 })).toThrow("时间范围不对");
  });

  it("只走覆盖索引：不读每行带 OCR 全文的 screenshots 表本身", () => {
    const db = openDatabase();
    try {
      const plans = [
        "SELECT app_id FROM screenshots WHERE app_id > ? ORDER BY app_id LIMIT 1",
        "SELECT count(*) AS n FROM screenshots WHERE app_id = ? AND captured_at >= ? AND captured_at < ?",
        "SELECT id FROM screenshots WHERE app_id = ? AND captured_at >= ? AND captured_at < ?",
        "SELECT id FROM screenshots WHERE app_id IS NULL AND captured_at >= ? AND captured_at < ?",
        "SELECT id, captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? AND captured_at < ? ORDER BY captured_at, id",
        "SELECT captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? ORDER BY captured_at LIMIT 1",
        "SELECT captured_at FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1",
      ].map((sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join(" | "));
      for (const plan of plans) {
        expect(plan).toMatch(/^SEARCH screenshots USING COVERING INDEX idx_screenshots_(app_time|time) /);
        expect(plan).not.toMatch(/TEMP B-TREE/);
      }
    } finally {
      db.close();
    }
  });
});
