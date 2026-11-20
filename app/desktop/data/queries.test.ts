/**
 * 应用详情页的查询：app_detail（使用时长估算、逐日 / 按小时、常用窗口、相关动态）与按窗口筛选（app_days / frames_in_range 的 titleKey）。
 * 用临时数据目录里的新库（不碰真实的 %APPDATA%）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { USAGE_GAP_CAP_MS, dayFramesSql, dayOcrSignature, homeUsage, queryCommands } from "./queries.js";

const T = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s).getTime();
const NOW = T(14, 18, 0);
const S = 1000;

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-q-test-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'phone', 'android')");
  const shot = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let id = 1;
  const add = (device: string, at: number, app: string, title: string | null, size = 1000) => {
    shot.run(id, device, at, `f/${id}.webp`, `h${id}`, app, title, size);
    id += 1;
  };
  // 今天 14:00：chrome 三帧（间隔 10 秒）→ 切到 code（20 秒）→ 回 chrome 一帧，之后离开 1 小时（封顶 2 分钟）
  add("d1", T(14, 14, 0, 0), "chrome.exe", "(2) GitHub - Google Chrome");
  add("d1", T(14, 14, 0, 10), "chrome.exe", "(3) GitHub - Google Chrome");
  add("d1", T(14, 14, 0, 20), "chrome.exe", "‎Docs - Google Chrome");
  add("d1", T(14, 14, 0, 30), "code.exe", "main.ts");
  add("d1", T(14, 14, 0, 50), "chrome.exe", "GitHub - Google Chrome");
  add("d1", T(14, 15, 0, 50), "code.exe", "main.ts");
  // 另一台设备同一时刻的帧不影响本机的「下一帧」
  add("d2", T(14, 14, 0, 5), "chrome.exe", "Mobile");
  // 10 天前、40 天前
  add("d1", T(4, 9, 0), "chrome.exe", "Old - Google Chrome");
  add("d1", T(4, 9, 1), "code.exe", "x");
  add("d1", T(5, 9, 0) - 40 * 86_400_000 + 86_400_000 * 10, "chrome.exe", "Older");
  db.prepare("INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, file_size) VALUES (99, 'd1', ?, 'f/99.webp', 'h99', 'chrome.exe', 'Ancient', 500)")
    .run(T(14, 9, 0) - 40 * 86_400_000);

  // 动态：一段 chrome 占大头、一段 chrome 只有零头、一段还没归纳
  const seg = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, ?)");
  const res = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, ?)");
  seg.run(1, T(14, 14, 0), T(14, 14, 5), "completed");
  res.run(1, "看 GitHub\n正文", JSON.stringify({ v: 2, title: "看 GitHub", overall_summary: "正文" }));
  seg.run(2, T(14, 15, 0), T(14, 15, 5), "completed");
  res.run(2, "写代码", null);
  seg.run(3, T(4, 9, 0), T(4, 9, 5), "pending");
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着：临时目录系统会清 */
  }
});

describe("app_detail", () => {
  const d = () => queryCommands.app_detail({ appId: "chrome.exe", now: NOW });

  it("全部历史的统计", () => {
    const r = d();
    expect(r.total.frames).toBe(8);
    expect(r.total.activeDays).toBe(4);
    expect(r.total.firstAt).toBe(T(14, 9, 0) - 40 * 86_400_000);
  });

  it("时长 = 到同一设备下一帧的间隔，单次封顶", () => {
    const r = d();
    // d1：10 + 10 + 10 + 封顶 120（下一帧在 1 小时后）；d2：最后一帧，到 now 的间隔封顶 120
    expect(r.today).toEqual({ frames: 5, ms: (30 * S) + USAGE_GAP_CAP_MS + USAGE_GAP_CAP_MS });
    expect(r.month.frames).toBe(6);
    expect(r.month.frames).toBeLessThan(r.total.frames);
    expect(r.hours[14].frames).toBe(5);
    expect(r.daily.map((x) => x.day)).toEqual(["2026-11-04", "2026-11-14"]);
  });

  it("窗口按 titleKey 聚合（未读计数、不可见字符不拆组），按时长降序", () => {
    const r = d();
    const keys = r.windows.map((w) => w.key);
    expect(keys[0]).toBe("GitHub - Google Chrome");
    expect(r.windows[0].frames).toBe(3);
    expect(keys).toContain("Docs - Google Chrome");
    expect(r.windowCount).toBe(4);
  });

  it("相关动态：只要已归纳、这个应用占一成以上的段", () => {
    const r = d();
    expect(r.related.map((x) => x.id)).toEqual([1]);
    expect(r.related[0]).toMatchObject({ appFrames: 5, allFrames: 6 });
  });

  it("没有记录的应用", () => {
    const r = queryCommands.app_detail({ appId: "nothing.exe", now: NOW });
    expect(r.total.frames).toBe(0);
    expect(r.related).toEqual([]);
    expect(r.windows).toEqual([]);
  });
});

describe("按窗口筛选", () => {
  it("app_days 与 frames_in_range 认 titleKey", () => {
    const days = queryCommands.app_days({ appId: "chrome.exe", titleKey: "GitHub - Google Chrome" });
    expect(days).toEqual([{ day: "2026-11-14", count: 3 }]);
    const frames = queryCommands.frames_in_range({
      appId: "chrome.exe",
      startMs: T(14, 0, 0),
      endMs: T(15, 0, 0),
      titleKey: "GitHub - Google Chrome",
    });
    expect(frames.map((f: { id: number }) => f.id)).toEqual([1, 2, 5]);
    expect(queryCommands.app_days({ appId: "chrome.exe" }).length).toBe(4);
  });
});

/* ---------------- home_stats 的 usage 改写（覆盖索引 + 部分索引）、按天拉帧走 captured_at 索引 ---------------- */

/** 改写前的 usage 子查询（原样保留在这里做对照） */
const OLD_USAGE_SQL = `
  SELECT count(DISTINCT app_id) AS apps, coalesce(sum(file_size),0) AS bytes,
         coalesce(sum(starred <> 0),0) AS starred
  FROM screenshots
`;

function oldUsage(db: DatabaseSync) {
  const row = db.prepare(OLD_USAGE_SQL).get()!;
  return { apps: Number(row.apps), bytes: Number(row.bytes), starred: Number(row.starred) };
}

/** 查询计划里的每一步（EXPLAIN QUERY PLAN 的 detail） */
function plan(db: DatabaseSync, sql: string, ...params: (number | string)[]): string[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail));
}

/** 内存库夹具：几台设备、有 / 没有应用、大小不一、星标零散，外加一批带长 OCR 文字的帧（让整表比索引大得多） */
function usageFixture(): DatabaseSync {
  const db = openDatabase(":memory:");
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'mac', 'macos'), ('d3', 'empty', 'linux')");
  const shot = db.prepare(`
    INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id, ocr_text, starred, file_size)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const apps = ["chrome.exe", "code.exe", "Telegram", "", null, "explorer.exe"];
  const base = new Date(2026, 10, 1, 8, 0).getTime();
  for (let i = 0; i < 600; i += 1) {
    shot.run(
      i % 3 === 0 ? "d2" : "d1",
      base + i * 37_000,
      `f/${i}.webp`,
      `h${i}`,
      apps[i % apps.length],
      i % 4 === 0 ? "x".repeat(3000 + i) : null,
      i % 7 === 0 ? 1 : 0,
      (i * 7919) % 450_000,
    );
  }
  return db;
}

describe("home_stats：usage 改写前后结果完全一致", () => {
  it("夹具库：新旧 SQL 数出来一样（应用数含空串、不含 NULL；总大小；星标数）", () => {
    const db = usageFixture();
    try {
      const before = oldUsage(db);
      expect(before.starred).toBeGreaterThan(0);
      expect(homeUsage(db)).toEqual(before);
      // 改星标、删帧以后照样一致
      db.exec("UPDATE screenshots SET starred = 1 WHERE id % 5 = 0");
      db.exec("UPDATE screenshots SET starred = 0 WHERE id % 35 = 0");
      db.exec("DELETE FROM screenshots WHERE id % 11 = 0");
      expect(homeUsage(db)).toEqual(oldUsage(db));
    } finally {
      db.close();
    }
  });

  it("空库：全是 0", () => {
    const db = openDatabase(":memory:");
    try {
      expect(oldUsage(db)).toEqual({ apps: 0, bytes: 0, starred: 0 });
      expect(homeUsage(db)).toEqual(oldUsage(db));
    } finally {
      db.close();
    }
  });

  it("set_star 只写 0 / 1：经命令星标、取消星标后，home_stats 的计数和旧 SQL 一样", () => {
    queryCommands.set_star({ id: 1, starred: true });
    queryCommands.set_star({ id: 2, starred: 5 });
    queryCommands.set_star({ id: 3, starred: true });
    queryCommands.set_star({ id: 3, starred: false });
    const stats = queryCommands.home_stats();
    const db = openDatabase();
    try {
      expect({ apps: stats.appCount, bytes: stats.totalSize, starred: stats.starredCount }).toEqual(oldUsage(db));
      expect(stats.starredCount).toBe(2);
    } finally {
      db.exec("UPDATE screenshots SET starred = 0");
      db.close();
    }
  });

  it("新写法不扫全表：apps / bytes 走覆盖索引，星标走部分索引", () => {
    const db = usageFixture();
    try {
      expect(plan(db, OLD_USAGE_SQL).join(" | ")).not.toContain("COVERING INDEX");
      const usage = plan(db, "SELECT count(DISTINCT app_id) AS apps, coalesce(sum(file_size),0) AS bytes FROM screenshots");
      expect(usage.join(" | ")).toContain("COVERING INDEX idx_screenshots_app_time");
      const starred = plan(db, "SELECT count(*) AS n FROM screenshots WHERE starred = 1");
      expect(starred.join(" | ")).toContain("idx_screenshots_starred");
    } finally {
      db.close();
    }
  });
});

describe("day_frames：按 captured_at 范围取，能走 captured_at 索引", () => {
  it("有 idx_screenshots_captured（schema 19 建）时按索引范围查找，不全表扫、不另外排序", () => {
    const db = usageFixture();
    try {
      // schema 19 由 db.ts 建；这里补上同样的索引，库里已经有了就是空操作
      db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_captured ON screenshots(captured_at)");
      const steps = plan(db, dayFramesSql("id, captured_at, file_path"), 0, 1, -1, 0).join(" | ");
      expect(steps).toMatch(/SEARCH screenshots USING INDEX idx_screenshots_captured \(captured_at>\? AND captured_at<\?\)/);
      expect(steps).not.toContain("TEMP B-TREE");
    } finally {
      db.close();
    }
  });

  it("按本地日取整天：倒序，absPath 拼在数据目录下，不带 OCR 区域", () => {
    const rows = queryCommands.day_frames({ day: "2026-11-14", all: true, regions: false });
    expect(rows.map((f: { id: number }) => f.id)).toEqual([6, 5, 4, 3, 2, 7, 1]);
    expect(rows[0].absPath).toBe(join(tmp.dir, "f/6.webp"));
    expect(rows.every((f: { ocrRegions: unknown }) => f.ocrRegions === null)).toBe(true);
  });
});

/* ---------------- day_ocr_progress：过去某天的 OCR 进度签名 ---------------- */

const DAY = (d: number): [number, number] => [new Date(2026, 10, d).getTime(), new Date(2026, 10, d + 1).getTime()];

/** 两天的帧（11-18 积压着没 OCR 的帧、失败的帧、旧引擎做过的帧；11-19 全做完了），OCR 文字很长（行比索引大得多） */
function ocrFixture(): DatabaseSync {
  const db = openDatabase(":memory:");
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  const shot = db.prepare(`
    INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, ocr_text, ocr_engine)
    VALUES (?, 'd1', ?, ?, ?, ?, ?)
  `);
  const engines = [null, "ppocr-v5", "failed", "ppocr-v4", null, "ppocr-v5"];
  for (let i = 1; i <= 240; i += 1) {
    const day = i <= 120 ? 18 : 19;
    const engine = day === 19 ? "ppocr-v5" : engines[i % engines.length];
    shot.run(i, new Date(2026, 10, day, 9, 0).getTime() + i * 60_000, `f/${i}.webp`, `o${i}`, engine && engine !== "failed" ? "字".repeat(4000) : null, engine);
  }
  return db;
}

/** 签名拆回「ocr_engine → 帧数」（去掉 0），和直接 GROUP BY 的结果对照 */
function parseSignature(signature: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of signature.split("|")) {
    const at = part.lastIndexOf(":");
    const n = Number(part.slice(at + 1));
    if (n > 0) out[part.slice(0, at)] = n;
  }
  return out;
}

function groupByEngine(db: DatabaseSync, [start, end]: [number, number]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of db.prepare(
    "SELECT ocr_engine AS engine, count(*) AS n FROM screenshots WHERE captured_at >= ? AND captured_at < ? GROUP BY ocr_engine",
  ).all(start, end)) out[row.engine == null ? "-" : String(row.engine)] = Number(row.n);
  return out;
}

describe("day_ocr_progress：过去某天的 OCR 进度签名", () => {
  it("和按天 GROUP BY ocr_engine 数出来的一样（有 / 没有 schema 19 的索引都一样）", () => {
    const db = ocrFixture();
    try {
      for (const d of [17, 18, 19]) expect(parseSignature(dayOcrSignature(db, ...DAY(d)))).toEqual(groupByEngine(db, DAY(d)));
      db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_ocr_pick ON screenshots(ocr_engine, captured_at)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_captured ON screenshots(captured_at)");
      for (const d of [17, 18, 19]) expect(parseSignature(dayOcrSignature(db, ...DAY(d)))).toEqual(groupByEngine(db, DAY(d)));
      expect(dayOcrSignature(db, ...DAY(17))).toBe("");
      expect(dayOcrSignature(db, ...DAY(19))).toBe("ppocr-v5:120");
    } finally {
      db.close();
    }
  });

  it("那天的帧做完 OCR、失败、换引擎重做、失败的放回队列，签名都会变；别的天的 OCR 不影响它", () => {
    const db = ocrFixture();
    try {
      const sig = () => dayOcrSignature(db, ...DAY(18));
      const seen = new Set([sig()]);
      const step = (sql: string) => {
        db.exec(sql);
        const next = sig();
        expect(seen.has(next)).toBe(false);
        seen.add(next);
      };
      // 和 OCR worker 一样的写法：完成（NULL → 引擎名）、识别失败（→ 'failed'）、换了引擎重做（旧引擎名 → 新的）
      step("UPDATE screenshots SET ocr_text = 'a', ocr_engine = 'ppocr-v5' WHERE id = (SELECT max(id) FROM screenshots WHERE id <= 120 AND ocr_engine IS NULL)");
      step("UPDATE screenshots SET ocr_engine = 'failed' WHERE id = (SELECT max(id) FROM screenshots WHERE id <= 120 AND ocr_engine IS NULL)");
      step("UPDATE screenshots SET ocr_text = 'b', ocr_engine = 'ppocr-v5' WHERE id = (SELECT max(id) FROM screenshots WHERE id <= 120 AND ocr_engine = 'ppocr-v4')");
      // schema 19：失败的帧放回队列
      step("UPDATE screenshots SET ocr_engine = NULL WHERE id <= 120 AND ocr_engine = 'failed'");
      // 头一回出现的引擎名
      step("UPDATE screenshots SET ocr_text = 'c', ocr_engine = 'vision' WHERE id = (SELECT max(id) FROM screenshots WHERE id <= 120 AND ocr_engine IS NULL)");

      const before = sig();
      db.exec("UPDATE screenshots SET ocr_engine = 'failed' WHERE id = 200");
      db.exec("UPDATE screenshots SET note = 'x' WHERE id = 10");
      expect(sig()).toBe(before);
    } finally {
      db.close();
    }
  });

  it("有 idx_screenshots_ocr_pick（schema 19 建）时全程只读这个覆盖索引：不扫表、不回表、不另外排序", () => {
    const db = ocrFixture();
    try {
      db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_ocr_pick ON screenshots(ocr_engine, captured_at)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_captured ON screenshots(captured_at)");
      const [start, end] = DAY(18);
      const steps = [
        plan(db, "SELECT count(*) AS n FROM screenshots WHERE ocr_engine IS NULL AND captured_at >= ? AND captured_at < ?", start, end),
        plan(db, "SELECT ocr_engine AS engine FROM screenshots WHERE ocr_engine IS NOT NULL ORDER BY ocr_engine LIMIT 1"),
        plan(db, "SELECT ocr_engine AS engine FROM screenshots WHERE ocr_engine > ? ORDER BY ocr_engine LIMIT 1", "failed"),
        plan(db, "SELECT count(*) AS n FROM screenshots WHERE ocr_engine = ? AND captured_at >= ? AND captured_at < ?", "ppocr-v5", start, end),
      ];
      for (const step of steps) {
        const text = step.join(" | ");
        expect(text).toContain("SEARCH screenshots USING COVERING INDEX idx_screenshots_ocr_pick");
        expect(text).not.toMatch(/SCAN|TEMP B-TREE/);
      }
    } finally {
      db.close();
    }
  });

  it("命令按本地日取：过去那天的签名，换一天就是那天的", () => {
    expect(queryCommands.day_ocr_progress({ day: "2026-11-14" })).toBe("-:7");
    expect(queryCommands.day_ocr_progress({ day: "2026-11-13" })).toBe("");
    expect(() => queryCommands.day_ocr_progress({ day: "nope" })).toThrow();
  });
});
