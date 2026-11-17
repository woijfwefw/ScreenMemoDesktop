/**
 * AI 对话检索工具的数据层：
 * - ai_search_frames（search_screenshots_ocr）：按文字找 / query 为空按时间列，时间、应用都在 SQL 里筛，总数是真实条数。
 *   回归：原来渲染进程只取范围里最早的 5000 帧在内存里找，一周上万帧时后几天的截图搜不到、总数偏小；
 * - ai_search_segments：每段带样本帧的应用（排除的应用不列）；summarizedOnly 只给有摘要的段。
 * 用临时数据目录里的新库（不碰真实的 %APPDATA%）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { queryCommands } from "./queries.js";
import { segmentCommands } from "./segments.js";

const T = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s).getTime();
/** 上周一 00:00 起的一周，每 50 秒一帧：12096 帧，远多于原来的 5000 帧上限 */
const WEEK_START = T(9, 0, 0);
const WEEK_END = T(16, 0, 0);
const STEP = 50_000;
const WEEK_FRAMES = (WEEK_END - WEEK_START) / STEP;

const search = (args: Record<string, unknown>) =>
  queryCommands.ai_search_frames(args) as { totalCount: number; hasMore: boolean; items: { id: number; capturedAt: number; appId: string | null }[] };

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-search-"));
  writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_apps: ["Secret.exe"] }));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'phone', 'android')");
  const shot = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100)",
  );
  db.exec("BEGIN");
  for (let i = 0; i < WEEK_FRAMES; i++) {
    const id = i + 1;
    const at = WEEK_START + i * STEP;
    const app = i % 3 === 0 ? "chrome.exe" : "code.exe";
    // 周六（11/14）下午的「使用概况」页：在第 5000 帧之后
    const ocr = id === 11_000 ? "应用 使用概况 近7天 5小时33分" : id === 11_001 ? "本周 2 小时" : `普通画面 ${id}`;
    shot.run(id, i % 2 === 0 ? "d1" : "d2", at, `f/${id}.webp`, `h${id}`, app, id === 11_002 ? "使用概况 - ScreenMemo" : `win ${id}`, ocr);
  }
  // 本周的几帧（排除的应用 Secret.exe 录进来的老帧也在）
  shot.run(20_001, "d1", T(16, 9, 0), "f/a.webp", "ha", "chrome.exe", "GitHub", "使用概况 今天");
  shot.run(20_002, "d1", T(16, 9, 1), "f/b.webp", "hb", "Secret.exe", "secret", "密码");
  shot.run(20_003, "d1", T(16, 9, 2), "f/c.webp", "hc", "code.exe", "main.ts", "const x = 1");
  db.exec("COMMIT");

  // 动态：一段有摘要、一段归纳失败、一段还在等（样本里有排除的应用）
  const seg = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, ?)");
  const res = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, ?)");
  const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
  seg.run(1, T(16, 9, 0), T(16, 9, 5), "completed");
  res.run(1, "看 GitHub", JSON.stringify({ v: 2, title: "看 GitHub", overall_summary: "看仓库", apps: ["Chrome"] }));
  sample.run(1, 20_001, 0);
  seg.run(2, T(16, 10, 0), T(16, 10, 5), "failed");
  sample.run(2, 20_003, 0);
  sample.run(2, 20_001, 1);
  sample.run(2, 1, 2);
  sample.run(2, 2, 3);
  seg.run(3, T(16, 11, 0), T(16, 11, 5), "pending");
  sample.run(3, 20_002, 0);
  sample.run(3, 20_003, 1);
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着：临时目录系统会清 */
  }
});

describe("ai_search_frames", () => {
  it("一周上万帧：第 5000 帧之后的命中照样找到，总数是真实条数（3 个字以上走全文索引）", () => {
    const r = search({ query: "使用概况", startMs: WEEK_START, endMs: WEEK_END });
    expect(r.totalCount).toBe(2);
    expect(r.items.map((f) => f.id)).toEqual([11_002, 11_000]);
    expect(r.hasMore).toBe(false);
  });

  it("短词（1–2 个字）走 LIKE，同样在 SQL 里按时间筛；窗口标题也算", () => {
    const r = search({ query: "本周", startMs: WEEK_START, endMs: WEEK_END });
    expect(r.items.map((f) => f.id)).toEqual([11_001]);
    expect(search({ query: "GitHub" }).items.map((f) => f.id)).toEqual([20_001]);
  });

  it("query 为空：按时间列出范围里的截图，从新到旧，limit / offset 翻页，总数是范围里的全部帧", () => {
    const first = search({ query: "", startMs: WEEK_START, endMs: WEEK_END, limit: 2 });
    expect(first.totalCount).toBe(WEEK_FRAMES);
    expect(first.hasMore).toBe(true);
    expect(first.items.map((f) => f.id)).toEqual([WEEK_FRAMES, WEEK_FRAMES - 1]);
    const next = search({ startMs: WEEK_START, endMs: WEEK_END, limit: 2, offset: 2 });
    expect(next.items.map((f) => f.id)).toEqual([WEEK_FRAMES - 2, WEEK_FRAMES - 3]);
    const last = search({ startMs: WEEK_START, endMs: WEEK_END, limit: 50, offset: WEEK_FRAMES - 1 });
    expect(last.items.map((f) => f.id)).toEqual([1]);
    expect(last.hasMore).toBe(false);
  });

  it("limit 超过 50 按 50 给；不传范围时也能按时间列（最近的在前）", () => {
    expect(search({ startMs: WEEK_START, endMs: WEEK_END, limit: 100 }).items).toHaveLength(50);
    expect(search({ limit: 1 }).items.map((f) => f.id)).toEqual([20_003]);
  });

  it("应用：只要 appIds 里的；空数组 = 一个都没对上，什么都不给", () => {
    const r = search({ query: "使用概况", appIds: ["chrome.exe"] });
    expect(r.items.map((f) => f.id)).toEqual([20_001, 11_002]);
    expect(r.items.every((f) => f.appId === "chrome.exe")).toBe(true);
    expect(search({ query: "使用概况", appIds: [] })).toEqual({ totalCount: 0, hasMore: false, items: [] });
  });

  it("时间范围是 [start, end)：end 那一刻的帧不算", () => {
    const r = search({ startMs: T(16, 9, 0), endMs: T(16, 9, 2) });
    expect(r.items.map((f) => f.id)).toEqual([20_002, 20_001]);
  });
});

describe("ai_search_segments", () => {
  const segs = (args: Record<string, unknown>) =>
    segmentCommands.ai_search_segments(args) as { totalCount: number; items: { id: number; status: string; summary: string; sampleApps: string[] }[] };

  it("每段带样本帧的应用（按张数从多到少），排除的应用不列", () => {
    const r = segs({ startMs: T(16, 0, 0), endMs: T(17, 0, 0) });
    expect(r.items.map((s) => s.id)).toEqual([3, 2, 1]);
    const by = new Map(r.items.map((s) => [s.id, s]));
    expect(by.get(1)!.sampleApps).toEqual(["chrome.exe"]);
    // 2：chrome 2 张（20001、1）、code 2 张（20003、2）→ 一样多按名字
    expect(by.get(2)!.sampleApps).toEqual(["chrome.exe", "code.exe"]);
    expect(by.get(3)!.sampleApps).toEqual(["code.exe"]);
    expect(by.get(2)!.status).toBe("failed");
    expect(by.get(2)!.summary).toBe("");
  });

  it("summarizedOnly：只给有摘要的段，总数也按它算", () => {
    const r = segs({ startMs: T(16, 0, 0), endMs: T(17, 0, 0), summarizedOnly: true });
    expect(r.totalCount).toBe(1);
    expect(r.items.map((s) => s.id)).toEqual([1]);
  });
});
