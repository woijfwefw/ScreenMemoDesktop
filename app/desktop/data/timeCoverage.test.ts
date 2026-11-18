/**
 * ai_time_coverage（D03 时间带的覆盖数据，规格 §2.5）：
 * - 按桶、按应用的帧数和估算停留时长：两台设备分别走、加到同一桶；单帧封顶 120 秒、不超过 min(end, now)，最后一帧算到区间后第一帧；
 * - 排除的应用、app_id 为 null / 空串 → 应用下标 -1，排除的应用名不出现；
 * - 桶号在 JS 里算（node:sqlite 把数字绑成 REAL，SQL 里除出来是小数）；
 * - 坏范围、超过 62 天报错；帧数超过上限 → tooMany，不做逐帧那一遍；
 * - 只走覆盖索引，不读每行带 OCR 全文的 screenshots 表本身。
 * 用临时数据目录里的新库和 config.json（不碰真实数据）。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { COVERAGE_FRAME_CAP, USAGE_GAP_CAP_MS, queryCommands, setCoverageFrameCap } from "./queries.js";

const q = queryCommands;
const T = (h: number, m: number, s = 0, d = 16) => new Date(2026, 10, d, h, m, s).getTime();
const S = 1000;
const START = T(10, 0);
const END = T(11, 0);
const AFTER = T(15, 0);

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-coverage-"));
  writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_apps: ["KeePass.exe"] }));
  const db = openDatabase();
  try {
    db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'laptop', 'windows')");
    const shot = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const frames: [number, string, number, string | null][] = [
      [12, "d1", T(9, 59, 59), "chrome.exe"], // 区间前
      [1, "d1", T(10, 0, 0), "chrome.exe"], // → 10:00:30，30 秒
      [2, "d1", T(10, 0, 30), "chrome.exe"], // → 10:01:10，40 秒
      [3, "d1", T(10, 1, 10), "code.exe"], // → 10:05:00，封顶 120 秒
      [4, "d1", T(10, 5, 0), "keepass.exe"], // 排除的应用（大小写不同）→ -1，20 秒
      [5, "d1", T(10, 5, 20), null], // 没有应用 → -1，20 秒
      [6, "d1", T(10, 5, 40), ""], // 空串 → -1，封顶
      [7, "d1", T(10, 30, 0), "code.exe"], // 封顶
      [8, "d1", T(10, 59, 30), "chrome.exe"], // 下一帧在区间外（11:00:10），只算到区间结束：30 秒
      [9, "d1", T(11, 0, 10), "chrome.exe"], // 区间后
      [10, "d2", T(10, 0, 5), "chrome.exe"], // 另一台设备：→ 10:02:00，115 秒
      [11, "d2", T(10, 2, 0), "figma.exe"], // 这台设备最后一帧：算到 now（封顶）
    ];
    for (const [id, device, at, app] of frames) shot.run(id, device, at, `f/${id}.webp`, `h${id}`, app, `窗口 ${id}`, `屏幕文字 ${id}`);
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

afterEach(() => {
  setCoverageFrameCap();
  vi.restoreAllMocks();
});

/** 四元组 → [{bucket, app, frames, ms}] 方便断言 */
const quads = (cells: number[]) => {
  const out: { bucket: number; app: number; frames: number; ms: number }[] = [];
  for (let i = 0; i < cells.length; i += 4) out.push({ bucket: cells[i], app: cells[i + 1], frames: cells[i + 2], ms: cells[i + 3] });
  return out;
};

describe("ai_time_coverage", () => {
  it("按桶、按应用：帧数和停留时长；两台设备各走各的；排除的应用和没有应用的帧 = -1", () => {
    const result = q.ai_time_coverage({ start: START, end: END, bucketMs: 60_000, now: AFTER });
    expect(result.start).toBe(START);
    expect(result.end).toBe(END);
    expect(result.bucketMs).toBe(60_000);
    expect(result.tooMany).toBeUndefined();
    // 跳着列出来的应用（按 id 排序）；排除的应用不列
    expect(result.apps).toEqual(["chrome.exe", "code.exe", "figma.exe"]);
    expect(quads(result.cells)).toEqual([
      // d1 的 1、2（30 + 40 秒）+ d2 的 10（115 秒）
      { bucket: 0, app: 0, frames: 3, ms: 185 * S },
      { bucket: 1, app: 1, frames: 1, ms: USAGE_GAP_CAP_MS },
      { bucket: 2, app: 2, frames: 1, ms: USAGE_GAP_CAP_MS },
      // 排除的应用 + null + 空串：20 + 20 + 封顶
      { bucket: 5, app: -1, frames: 3, ms: 40 * S + USAGE_GAP_CAP_MS },
      { bucket: 30, app: 1, frames: 1, ms: USAGE_GAP_CAP_MS },
      { bucket: 59, app: 0, frames: 1, ms: 30 * S },
    ]);
    expect(result.firstAt).toBe(T(10, 0, 0));
    expect(result.lastAt).toBe(T(10, 59, 30));
  });

  it("不带排除的应用名、窗口标题、屏幕文字", () => {
    const text = JSON.stringify(q.ai_time_coverage({ start: START, end: END, now: AFTER })).toLowerCase();
    for (const secret of ["keepass", "窗口", "屏幕文字"]) expect(text).not.toContain(secret);
  });

  it("时长不超过 min(end, now)；最后一帧算到区间后的第一帧", () => {
    // now 在区间中间：10:00:30 那一帧只算到 10:01:00；10:01:10 之后的帧时长为 0
    const early = quads(q.ai_time_coverage({ start: START, end: END, bucketMs: 60_000, now: T(10, 1, 0) }).cells);
    expect(early.find((c) => c.bucket === 0 && c.app === 0)).toEqual({ bucket: 0, app: 0, frames: 3, ms: (30 + 30 + 55) * S });
    expect(early.find((c) => c.bucket === 30)?.ms).toBe(0);
    // 区间截在 10:59:40：8 号帧的下一帧在区间外（11:00:10），只算到 10:59:40
    const cut = quads(q.ai_time_coverage({ start: START, end: T(10, 59, 40), bucketMs: 60_000, now: AFTER }).cells);
    expect(cut.find((c) => c.bucket === 59)?.ms).toBe(10 * S);
    // 区间到 11:30：8 号帧算到 11:00:10（40 秒），9 号帧是 d1 最后一帧，没有下一帧时算到 now（封顶）
    const wide = q.ai_time_coverage({ start: START, end: T(11, 30), bucketMs: 60_000, now: AFTER });
    const wideCells = quads(wide.cells);
    expect(wideCells.find((c) => c.bucket === 59)?.ms).toBe(40 * S);
    expect(wideCells.find((c) => c.bucket === 60)).toEqual({ bucket: 60, app: 0, frames: 1, ms: USAGE_GAP_CAP_MS });
    expect(wide.lastAt).toBe(T(11, 0, 10));
  });

  it("桶号是整数、按帧自己的时刻落桶（起点不对齐整分钟也对；REAL 绑定不会一帧一组）", () => {
    const start = T(9, 59, 50);
    const result = q.ai_time_coverage({ start, end: END, bucketMs: 60_000, now: AFTER });
    const cells = quads(result.cells);
    for (const cell of cells) expect(Number.isInteger(cell.bucket)).toBe(true);
    // 9:59:59 → 桶 0；10:00:00、10:00:05、10:00:30 → 桶 0（[9:59:50, 10:00:50)）
    expect(cells.find((c) => c.bucket === 0 && c.app === 0)?.frames).toBe(4);
    expect(cells.reduce((sum, c) => sum + c.frames, 0)).toBe(11);
    // 桶宽至少 ceil(范围 / 20000)、至少 1 秒；默认 1 分钟
    expect(q.ai_time_coverage({ start: START, end: END, bucketMs: 10, now: AFTER }).bucketMs).toBe(1000);
    expect(q.ai_time_coverage({ start: START, end: END, now: AFTER }).bucketMs).toBe(60_000);
    expect(q.ai_time_coverage({ start: T(0, 0, 0, 1), end: T(0, 0, 0, 31), bucketMs: 1000, now: AFTER }).bucketMs).toBe(Math.ceil((30 * 86_400_000) / 20_000));
  });

  it("帧 id 很稀疏（中间删掉了很多帧：owner 退回 Map）、运行时没有 setReturnArrays（按对象读）：结果一样", () => {
    const day = 17;
    const db = openDatabase();
    try {
      const shot = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      shot.run(1_000_000, "d1", T(10, 0, 0, day), "f/a.webp", "ha", "chrome.exe", "", "");
      shot.run(50_000_000, "d1", T(10, 0, 30, day), "f/b.webp", "hb", "code.exe", "", "");
      shot.run(50_000_001, "d1", T(10, 1, 0, day), "f/c.webp", "hc", null, "", "");
    } finally {
      db.close();
    }
    const args = { start: T(10, 0, 0, day), end: T(11, 0, 0, day), bucketMs: 60_000, now: T(15, 0, 0, day) };
    const sparse = q.ai_time_coverage(args);
    expect(sparse.apps).toEqual(["chrome.exe", "code.exe"]);
    expect(quads(sparse.cells)).toEqual([
      { bucket: 0, app: 0, frames: 1, ms: 30 * S },
      { bucket: 0, app: 1, frames: 1, ms: 30 * S },
      { bucket: 1, app: -1, frames: 1, ms: USAGE_GAP_CAP_MS },
    ]);
    const proto = StatementSync.prototype as any;
    const own = Object.getOwnPropertyDescriptor(proto, "setReturnArrays");
    Object.defineProperty(proto, "setReturnArrays", { value: undefined, configurable: true, writable: true });
    try {
      expect(q.ai_time_coverage(args)).toEqual(sparse);
      // 密的那一天也一样
      expect(q.ai_time_coverage({ start: START, end: END, bucketMs: 60_000, now: AFTER }).cells.length).toBe(6 * 4);
    } finally {
      if (own) Object.defineProperty(proto, "setReturnArrays", own);
      else delete proto.setReturnArrays;
    }
  });

  it("区间里没有帧：空的 apps / cells，firstAt / lastAt 为 null", () => {
    expect(q.ai_time_coverage({ start: T(12, 0), end: T(13, 0), now: AFTER })).toEqual({
      start: T(12, 0),
      end: T(13, 0),
      bucketMs: 60_000,
      apps: [],
      cells: [],
      firstAt: null,
      lastAt: null,
    });
  });

  it("坏范围、超过 62 天报错", () => {
    expect(() => q.ai_time_coverage({ start: END, end: START })).toThrow("时间范围不对");
    expect(() => q.ai_time_coverage({ start: "x", end: 1 })).toThrow("时间范围不对");
    expect(() => q.ai_time_coverage({})).toThrow("时间范围不对");
    expect(() => q.ai_time_coverage({ start: START, end: START + 63 * 86_400_000 })).toThrow("时间范围太长");
    expect(() => q.ai_time_coverage({ start: START, end: START + 62 * 86_400_000, now: AFTER })).not.toThrow();
  });

  it("帧数超过上限：tooMany，apps / cells 为空，没有做逐帧那一遍", () => {
    expect(COVERAGE_FRAME_CAP).toBe(300_000);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    const all = vi.spyOn(StatementSync.prototype, "all");
    const iterate = vi.spyOn(StatementSync.prototype, "iterate");
    setCoverageFrameCap(5);
    expect(q.ai_time_coverage({ start: START, end: END, now: AFTER })).toEqual({
      start: START,
      end: END,
      bucketMs: 60_000,
      apps: [],
      cells: [],
      firstAt: null,
      lastAt: null,
      tooMany: true,
    });
    const sql = prepare.mock.calls.map((call) => String(call[0]));
    expect(sql.some((text) => /count\(\*\)/.test(text))).toBe(true);
    expect(sql.some((text) => /device_id = \?/.test(text))).toBe(false);
    // 帧 id 那一遍（按应用取 id、逐设备按时间走）一条都没执行
    const ran = [...all.mock.contexts, ...iterate.mock.contexts].map((statement) => String((statement as StatementSync).sourceSQL));
    expect(ran.some((text) => /^SELECT id\b/.test(text))).toBe(false);
    expect(iterate).not.toHaveBeenCalled();
    // 刚好等于上限照常
    setCoverageFrameCap(10);
    expect(q.ai_time_coverage({ start: START, end: END, now: AFTER }).tooMany).toBeUndefined();
  });

  it("只走覆盖索引：用到的每条语句都是 SEARCH … USING COVERING INDEX，没有 SCAN screenshots、没有临时 B 树", () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    q.ai_time_coverage({ start: START, end: END, now: AFTER });
    const statements = [...new Set(prepare.mock.calls.map((call) => String(call[0])))].filter((sql) => /\bFROM screenshots\b/.test(sql));
    prepare.mockRestore();
    // 跳着列应用（两条）、按应用数 / 取 id（含 app_id IS NULL）、逐设备按时间走、区间后的第一帧
    expect(statements.length).toBeGreaterThanOrEqual(7);
    const db = openDatabase();
    try {
      for (const sql of statements) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join(" | ");
        expect(plan, sql).toMatch(/^SEARCH screenshots USING COVERING INDEX idx_screenshots_(app_time|time) /);
        expect(plan, sql).not.toMatch(/SCAN screenshots/);
        expect(plan, sql).not.toMatch(/TEMP B-TREE/);
      }
    } finally {
      db.close();
    }
  });
});
