/**
 * segments / media / aiFrames / storage 的命令接到数据 worker 的常驻连接（data/connection.ts）以后：
 * - 时间线热路径 day_segments（60 s 轮询）、frame_page（查看器每翻一帧）和别的同步短命令，开了常驻只开一次库；
 * - 返回的结果和每次开库时一模一样；
 * - 自己开事务的写命令（apply_merge 等）不把事务 / 写锁留在常驻连接上；
 * - 会 yieldTurn 的长任务、分批删的命令还用自己的独立连接，删完常驻连接下一次读就看得到；
 * - 删库之前 closeSharedConnection()：常驻连接放掉库文件（Windows 上开着的句柄删不掉库），之后的命令对新库重开。
 * 临时数据目录里的新库；sharp 换成假的（缩略图只走查路径、写缓存的调用链，不读图）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
const opened = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => {
  const chain: Record<string, unknown> = {};
  for (const name of ["resize", "toColourspace", "removeAlpha", "raw", "jpeg"]) chain[name] = () => chain;
  chain.toBuffer = async () => Buffer.from("jpeg");
  return { nativeModule: () => () => chain };
});
vi.mock("../shared/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/db.js")>();
  return {
    ...actual,
    openDatabase: (path?: string) => {
      const db = path === undefined ? actual.openDatabase() : actual.openDatabase(path);
      opened.paths.push(path ?? "(default)");
      return db;
    },
  };
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { blankRow, insertRows, readPolicy, rowsFor } from "../browser/record.js";
import { closeSharedConnection, enableSharedConnection, sharedConnectionPath, withDatabase } from "./connection.js";
import { segmentCommands } from "./segments.js";
import { mediaCommands } from "./media.js";
import { aiFrameCommands } from "./aiFrames.js";
import { storageCommands } from "./storage.js";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 14, h, m, s).getTime();
const DAY = "2026-11-14";
const dirs: string[] = [];

/** 新的临时数据目录，种一天的帧、两段动态（各带样本）、一段浏览器记录（帧 2、3 对得上 github 的网页） */
function seed(): string {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-conn-cmd-"));
  dirs.push(tmp.dir);
  const db = openDatabase();
  try {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    const shot = db.prepare(
      "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, file_size) VALUES (?, 'd1', ?, ?, ?, ?, ?, 100)",
    );
    const frames: [number, number, string, string][] = [
      [1, T(9, 0, 5), "code.exe", "main.ts - app - Visual Studio Code"],
      [2, T(9, 0, 30), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
      [3, T(9, 0, 40), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
      [4, T(9, 6, 0), "code.exe", "main.ts - app - Visual Studio Code"],
      [5, T(9, 7, 0), "notes.exe", "todo - Notes"],
    ];
    for (const [id, at, app, title] of frames) shot.run(id, at, `f/${id}.webp`, `h${id}`, app, title);
    const segment = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, 'completed')");
    const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
    const result = db.prepare(`INSERT INTO segment_results (segment_id, ai_provider, ai_model, output_text, structured_json, categories, created_at)
      VALUES (?, 'p', 'm', ?, ?, 'work', ?)`);
    segment.run(1, T(9, 0), T(9, 5));
    segment.run(2, T(9, 5), T(9, 10));
    [1, 2, 3].forEach((frame, i) => sample.run(1, frame, i));
    [4, 5].forEach((frame, i) => sample.run(2, frame, i));
    result.run(1, "写代码、看 PR", JSON.stringify({ title: "写代码", apps: ["code.exe"], image_descriptions: [{ from_file: 1, to_file: 3, description: "编辑 main.ts" }] }), T(9, 5));
    result.run(2, "记待办", JSON.stringify({ title: "记待办", apps: ["notes.exe"] }), T(9, 10));

    const ctx = { deviceId: "d1", source: "profile-a", sessionId: "s1", browser: "chrome" };
    const policy = readPolicy({});
    insertRows(db, ctx, [blankRow(T(9, 0, 20), "hello")], T(9, 0, 20));
    const checkpoint = {
      kind: "checkpoint",
      ts: T(9, 0, 21),
      windows: [{ windowId: 1, focused: true, tab: { id: 3, windowId: 1, url: "https://github.com/acme/app/pulls", title: "Pull requests · acme/app" } }],
    };
    insertRows(db, ctx, rowsFor(checkpoint, policy, T(9, 0, 21)), T(9, 0, 21));
  } finally {
    db.close();
  }
  opened.paths.length = 0;
  return tmp.dir;
}

/** 时间线、查看器、动态页、AI、存储页会调的同步只读命令，一次各调一遍 */
function readAll() {
  return {
    daySegments: segmentCommands.day_segments({ day: DAY }),
    daySegmentsActivity: segmentCommands.day_segments({ day: DAY, activity: true }),
    framePage2: segmentCommands.frame_page({ frameId: 2 }),
    framePage1: segmentCommands.frame_page({ frameId: 1 }),
    framePageMissing: segmentCommands.frame_page({ frameId: 999 }),
    browserContext: segmentCommands.segment_browser_context({ frameIds: [1, 2, 3, 77], includeSearches: true }),
    aiSearch: segmentCommands.ai_search_segments({ query: "" }),
    aiResult: segmentCommands.ai_segment_result({ segmentId: 1 }),
    aiSamples: segmentCommands.ai_segment_samples({ segmentId: 1 }),
    samplesAll: segmentCommands.segment_samples({ segmentId: 2 }),
    rows: segmentCommands.ai_segment_rows({ ids: [1, 2] }),
    rowsFull: segmentCommands.ai_segment_rows({ ids: [1], full: true }),
    rowsTitles: segmentCommands.ai_segment_rows({ ids: [1, 2], titles: true }),
    imageMeta: segmentCommands.ai_search_image_meta({ query: "main" }),
    mergeCandidate: segmentCommands.merge_prev_candidate({ segmentId: 2 }),
    frameTimes: aiFrameCommands.ai_frame_times({ ids: [1, 2, 3, 99] }),
    frameRefs: aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1, 2] }),
    deletedFrames: aiFrameCommands.ai_deleted_frames({ ids: [99] }),
    storage: storageCommands.storage_overview({ now: T(12, 0), appDaysSince: T(0, 0) }),
    preview: mediaCommands.history_maintenance_preview({
      settings: { compressAfterDays: 1, expireAfterDays: 0, keepStarred: true, compressTargetKb: 200, autoMaintenance: false, lastRunAt: null },
    }),
    exclusions: mediaCommands.browser_frame_exclusions_stats(),
  };
}

beforeEach(() => {
  opened.paths.length = 0;
});

afterEach(() => {
  enableSharedConnection(false);
});

afterAll(() => {
  closeSharedConnection();
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 上库文件可能还被占着：临时目录系统会清 */
    }
  }
});

describe("segments / media / aiFrames / storage 接到常驻连接", () => {
  it("day_segments、frame_page 在常驻模式下不再每次开库：轮询、翻帧几十次只开一次", () => {
    const dir = seed();
    enableSharedConnection();
    for (let i = 0; i < 30; i += 1) {
      segmentCommands.day_segments({ day: DAY });
      segmentCommands.frame_page({ frameId: 2 + (i % 2) });
    }
    expect(opened.paths).toEqual([join(dir, "screenmemo.db")]);
    expect(sharedConnectionPath()).toBe(join(dir, "screenmemo.db"));
    expect(withDatabase((db) => db.isTransaction)).toBe(false);
  });

  it("没开常驻（测试、主进程里调）：day_segments、frame_page 跟原来一样每次开库", () => {
    seed();
    segmentCommands.day_segments({ day: DAY });
    segmentCommands.frame_page({ frameId: 2 });
    expect(opened.paths).toHaveLength(2);
    expect(sharedConnectionPath()).toBeNull();
  });

  it("全部改过来的只读命令：常驻模式下只开一次库，结果和每次开库时一模一样", () => {
    seed();
    const fresh = readAll();
    const freshOpens = opened.paths.length;
    expect(freshOpens).toBeGreaterThan(15);
    // 有意义的数据，不是一堆空结果
    expect(fresh.daySegments.map((row: { id: number }) => row.id)).toEqual([2, 1]);
    expect(fresh.framePage2).toMatchObject({ domain: "github.com", title: "Pull requests · acme/app" });
    expect(fresh.framePage1).toBeNull();
    expect(fresh.storage.frames).toMatchObject({ count: 5 });

    opened.paths.length = 0;
    enableSharedConnection();
    const shared = readAll();
    expect(opened.paths).toHaveLength(1);
    expect(shared).toEqual(fresh);
    // 再来一轮：还是那一条连接
    expect(readAll()).toEqual(fresh);
    expect(opened.paths).toHaveLength(1);
  });

  it("缩略图查路径走常驻连接（查完才 await 编码）；帧不在时照旧报「截图不存在」", async () => {
    seed();
    enableSharedConnection();
    for (const id of [1, 2, 3]) {
      const cached = await mediaCommands.frame_thumbnail_path({ id, maxDim: 320 });
      expect(cached).toBe(join(tmp.dir, "thumb-cache", `${id}_320.jpg`));
    }
    await expect(mediaCommands.frame_thumbnail_path({ id: 404, maxDim: 320 })).rejects.toThrow("截图不存在");
    expect(opened.paths).toHaveLength(1);
    expect(sharedConnectionPath()).not.toBeNull();
  });

  it("写命令（含自己开事务的 apply_merge）不把事务、写锁留在常驻连接上；结果和每次开库时一样", () => {
    const writes = () => {
      const out: unknown[] = [];
      out.push(segmentCommands.plan_segments({ day: DAY }));
      out.push(segmentCommands.record_ai_usage({ event: {
        requestId: "r1", segmentId: 1, operation: "summarize", providerId: "p", providerName: "P", model: "m",
        inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.01, costKind: "estimated",
      } }));
      out.push(segmentCommands.update_merge_decision({ segmentId: 2, prevSegmentId: 1, decisionJson: "{}", reason: "同一件事", forced: false }));
      out.push(segmentCommands.set_merge_attempted({ segmentId: 2, attempted: true }));
      out.push(segmentCommands.apply_merge({
        segmentId: 2, prevSegmentId: 1, forced: false, aiProvider: "p", aiModel: "m", outputText: "合并", structuredJson: "{}", categories: "work",
      }));
      out.push(segmentCommands.save_segment_result({ segmentId: 2, aiProvider: "p", aiModel: "m2", outputText: "改", structuredJson: "{}", categories: "x" }));
      out.push(segmentCommands.mark_segment_failed({ segmentId: 2, error: "e" }));
      expect(() => segmentCommands.apply_merge({ segmentId: 2, prevSegmentId: 1 })).toThrow("时间段 #1 不存在");
      expect(() => segmentCommands.merge_prev_candidate({ segmentId: 1 })).toThrow("时间段不存在");
      expect(() => segmentCommands.ai_segment_result({ segmentId: 1 })).toThrow("动态事件 #1 不存在");
      expect(() => segmentCommands.delete_segment({ segmentId: 1 })).toThrow("时间段不存在");
      out.push(segmentCommands.reset_day_segments({ day: DAY }));
      out.push(segmentCommands.day_segments({ day: DAY }));
      return out;
    };
    // 两次各用一个新的临时目录：截图的 absPath 里换掉目录再比
    const normalized = (value: unknown, dir: string) => JSON.stringify(value).replaceAll(JSON.stringify(dir).slice(1, -1), "<dir>");
    const freshDir = seed();
    const fresh = normalized(writes(), freshDir);
    expect(opened.paths.length).toBeGreaterThan(10);

    const sharedDir = seed();
    enableSharedConnection();
    const shared = normalized(writes(), sharedDir);
    expect(opened.paths).toEqual([join(sharedDir, "screenmemo.db")]);
    expect(shared).toBe(fresh);
    expect(shared).toContain('"mergePrevId":1');
    expect(withDatabase((db) => db.isTransaction)).toBe(false);
    // 写锁也放掉了：别的连接（引擎）不等就能拿到写锁
    const engine = new DatabaseSync(join(tmp.dir, "screenmemo.db"));
    try {
      engine.exec("PRAGMA busy_timeout = 0");
      engine.exec("BEGIN IMMEDIATE");
      engine.exec("ROLLBACK");
    } finally {
      engine.close();
    }
  });

  it("命令把出错原因换成给人看的说法时，连接层面的错误（放在 cause 里）照样丢掉常驻连接", () => {
    seed();
    enableSharedConnection();
    segmentCommands.day_segments({ day: DAY });
    expect(() => withDatabase(() => {
      throw new Error("时间段不存在", { cause: Object.assign(new Error("disk I/O error"), { errcode: 10 }) });
    })).toThrow("时间段不存在");
    expect(sharedConnectionPath()).toBeNull();
    // 「不存在」这种普通错误不丢
    segmentCommands.day_segments({ day: DAY });
    expect(() => segmentCommands.ai_segment_result({ segmentId: 404 })).toThrow("动态事件 #404 不存在");
    expect(sharedConnectionPath()).not.toBeNull();
    expect(opened.paths).toHaveLength(2);
  });

  it("长任务和分批删的命令用自己的独立连接；删完常驻连接下一次读就看得到，常驻连接不用重开", async () => {
    seed();
    enableSharedConnection();
    expect(segmentCommands.day_segments({ day: DAY })).toHaveLength(2);
    expect(segmentCommands.frame_page({ frameId: 2 })).not.toBeNull();
    const before = opened.paths.length;

    expect(await mediaCommands.delete_app_frames({ appId: "notes.exe" })).toBe(1);
    expect(opened.paths).toHaveLength(before + 1);
    expect(aiFrameCommands.ai_frame_times({ ids: [1, 2, 3, 4, 5] }).map((f: { id: number }) => f.id)).toEqual([1, 2, 3, 4]);
    expect(segmentCommands.frame_page({ frameId: 2 })).not.toBeNull();

    expect(mediaCommands.delete_browser_events({ all: true }).deleted).toBeGreaterThan(0);
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    expect(mediaCommands.browser_frame_exclusions_clear()).toEqual({ cleared: 0 });
    expect(opened.paths).toHaveLength(before + 3);
    expect(segmentCommands.day_segments({ day: DAY }).flatMap((row: { samples: { id: number }[] }) => row.samples.map((s) => s.id)))
      .toEqual([4, 1, 2, 3]);
    // 常驻连接一直是开头那一条
    expect(opened.paths.filter((path) => path !== "(default)")).toEqual([join(tmp.dir, "screenmemo.db")]);
  });

  it("删库前 closeSharedConnection()：放掉库文件，删掉以后 day_segments / frame_page 对新库重开", () => {
    const dir = seed();
    enableSharedConnection();
    expect(segmentCommands.day_segments({ day: DAY })).toHaveLength(2);
    const files = ["", "-wal", "-shm"].map((suffix) => join(dir, `screenmemo.db${suffix}`));
    if (process.platform === "win32") {
      // 常驻连接开着时 Windows 上删不掉库文件：这就是删库 / 换库 / 恢复备份前必须先关的原因
      expect(() => rmSync(files[0])).toThrow();
    }
    closeSharedConnection();
    expect(sharedConnectionPath()).toBeNull();
    for (const file of files) rmSync(file, { force: true });
    expect(segmentCommands.day_segments({ day: DAY })).toEqual([]);
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    expect(opened.paths).toEqual([join(dir, "screenmemo.db"), join(dir, "screenmemo.db")]);
  });

  it("测量：day_segments、frame_page 每次开库 vs 常驻连接（只打印，不卡阈值）", () => {
    seed();
    const N = 40;
    const time = (run: () => void) => {
      run();
      const began = performance.now();
      for (let i = 0; i < N; i += 1) run();
      return (performance.now() - began) / N;
    };
    const day = () => segmentCommands.day_segments({ day: DAY });
    const page = () => segmentCommands.frame_page({ frameId: 2 });
    const dayFresh = time(day);
    const pageFresh = time(page);
    enableSharedConnection();
    const dayShared = time(day);
    const pageShared = time(page);
    console.info(`day_segments 每次 ${dayFresh.toFixed(2)} ms → 常驻 ${dayShared.toFixed(2)} ms；`
      + `frame_page 每次 ${pageFresh.toFixed(2)} ms → 常驻 ${pageShared.toFixed(2)} ms（N=${N}）`);
    expect(opened.paths.length).toBe(2 * (N + 1) + 1);
  });
});
