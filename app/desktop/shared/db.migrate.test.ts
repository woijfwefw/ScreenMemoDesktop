/**
 * 升到 16：删掉的截图改按 id 区间记进 deleted_clean_frames（和段无关），segment_samples 按 screenshot_id 加索引。
 * - 老表 deleted_nonbrowser_frames 里的帧并进来，老表删掉；
 * - 库里从没有过网页记录（也没有记号）时，升级前删掉的帧都不可能是排除的网站：id 空洞全记成干净的，
 *   升级前删过截图的动态摘要不会因为「无法确认」在 AI 对话里扣下；有过网页记录的库不补。
 * - 找 id 空洞在升级的写事务里跑，只读覆盖索引、不读每行带 OCR 全文的 screenshots 表本身，区间和原来的写法一样
 *   （大库上的持锁时间见 db.migrate.perf.test.ts）。
 * - 升级没做完时开库，等先开库的连接做完迁移（大库上可能远超 5 秒），不等满平时的 busy_timeout 5 秒就报 database is locked。
 * 临时目录里的库，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { addCleanFrameRanges, idRuns, openDatabase, screenshotIdGaps } from "./db.js";

/**
 * 现在的 SCHEMA_VERSION：从 15 升上来一次升到最新（16 之后 17 又给 ai_conversations 加了列，见 desktop/data/conversations.test.ts；
 * 18 加了 ai_context_texts；19 加了 OCR 队列的列和索引，都见文件末尾）
 */
const CURRENT_VERSION = 19;

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-db-migrate-"));
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

/** 一个「升级前」的库：帧 1–10，删过 3、4 和最后的 9、10；老表里记着 4 不是浏览器的帧 */
function oldDatabase(name: string, setup: (db: DatabaseSync) => void = () => {}): string {
  const path = join(tmp.dir, `${name}.db`);
  const db = openDatabase(path);
  try {
    db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id)
      VALUES (?, 'd1', ?, ?, ?, ?)`);
    for (let id = 1; id <= 10; id++) frame.run(id, 1_700_000_000_000 + id * 5000, `f/${id}.webp`, `h${id}`, id % 2 ? "chrome.exe" : "code.exe");
    db.exec("DELETE FROM screenshots WHERE id IN (3, 4, 9, 10)");
    db.exec(`CREATE TABLE deleted_nonbrowser_frames (screenshot_id INTEGER NOT NULL, segment_id INTEGER NOT NULL,
      PRIMARY KEY (screenshot_id, segment_id)) WITHOUT ROWID`);
    db.exec("INSERT INTO deleted_nonbrowser_frames VALUES (4, 1), (4, 2)");
    db.exec("DELETE FROM deleted_clean_frames");
    setup(db);
    db.exec("PRAGMA user_version = 15");
  } finally {
    db.close();
  }
  return path;
}

function inspect(path: string) {
  const db = openDatabase(path);
  try {
    return {
      version: Number(db.prepare("PRAGMA user_version").get()!.user_version),
      ranges: db.prepare("SELECT first_id, last_id FROM deleted_clean_frames ORDER BY first_id").all().map((r) => [Number(r.first_id), Number(r.last_id)]),
      oldTable: db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'deleted_nonbrowser_frames'").get() !== undefined,
      sampleIndex: db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'idx_segment_samples_screenshot'").get() !== undefined,
    };
  } finally {
    db.close();
  }
}

describe("升到 16", () => {
  it("从没有过网页记录：升级前删掉的帧（浏览器的、不是样本的、最后几帧）全记成干净的；老表并进来后删掉", () => {
    const path = oldDatabase("never");
    expect(inspect(path)).toEqual({ version: CURRENT_VERSION, ranges: [[3, 4], [9, 10]], oldTable: false, sampleIndex: true });
    // 再打开一次不重复做
    expect(inspect(path).ranges).toEqual([[3, 4], [9, 10]]);
  });

  it("有过网页记录（行删光了也算）：只并进老表记着的非浏览器帧，别的升级前删掉的帧照旧无法确认", () => {
    const path = oldDatabase("had-events", (db) => {
      db.exec(`INSERT INTO browser_events (ts, received_at, source, session_id, kind) VALUES (1, 1, 's', 's', 'hello')`);
      db.exec("DELETE FROM browser_events");
    });
    expect(inspect(path)).toEqual({ version: CURRENT_VERSION, ranges: [[4, 4]], oldTable: false, sampleIndex: true });
  });

  it("有删记录时留下的记号：同样不补", () => {
    const path = oldDatabase("tombstones", (db) => db.exec("INSERT INTO browser_frame_exclusions (screenshot_id, created_at) VALUES (5, 1)"));
    expect(inspect(path).ranges).toEqual([[4, 4]]);
  });

  it("更老的库（还没有网页记录那几张表、也没有 idx_screenshots_time）：写锁外先读索引那一步跳过，迁移里建好索引后照样补空洞", () => {
    const path = oldDatabase("older", (db) => db.exec(`
      DROP TABLE browser_events; DROP TABLE browser_frame_exclusions; DROP TABLE deleted_clean_frames;
      DROP TABLE browser_source_hello; DROP TABLE browser_events_cleared; DROP INDEX idx_screenshots_time;`));
    expect(inspect(path)).toEqual({ version: CURRENT_VERSION, ranges: [[3, 4], [9, 10]], oldTable: false, sampleIndex: true });
  });

  it("别的连接正占着写锁做这次升级、超过 5 秒：开库等它做完，不等满 busy_timeout 就报 database is locked；之后忙等回到 5 秒", async () => {
    // 升级的那次启动，引擎、宿主、数据 worker 谁先开库谁做一次性迁移：f333589 之前写的 v15 库要在写锁里建 idx_screenshots_app_time
    // （整表读一遍每行带 OCR 全文的 screenshots，50 万帧冷缓存 8–12 s），别的连接等满 5 秒就报错，引擎在 new Store() 退出、这次启动录不了屏
    const path = oldDatabase("held-by-upgrade");
    const begin = new SharedArrayBuffer(4);
    const holder = new Worker(HOLDER, { eval: true, workerData: { path, begin, holdMs: 6000 } });
    const finished = new Promise<void>((resolve, reject) => {
      holder.on("error", reject);
      holder.on("exit", () => resolve());
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.once("message", () => resolve());
        holder.once("error", reject);
      });
      // 从这里起对方再占 6 秒才提交
      Atomics.store(new Int32Array(begin), 0, 1);
      Atomics.notify(new Int32Array(begin), 0);
      const db = openDatabase(path);
      try {
        expect(db.prepare("SELECT id FROM devices WHERE id = 'holder'").get()).toEqual({ id: "holder" });
        expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
        expect(db.prepare("SELECT first_id, last_id FROM deleted_clean_frames ORDER BY first_id").all()
          .map((r) => [Number(r.first_id), Number(r.last_id)])).toEqual([[3, 4], [9, 10]]);
        // 只有升级的那一下等得久，拿到写锁后平时的读写照旧最多等 5 秒
        expect(Number(db.prepare("PRAGMA busy_timeout").get()!.timeout)).toBe(5000);
      } finally {
        db.close();
      }
    } finally {
      Atomics.store(new Int32Array(begin), 0, 1);
      Atomics.notify(new Int32Array(begin), 0);
      await finished;
    }
  }, 30_000);

  it("已经是新版本的库：忙等照旧 5 秒", () => {
    const path = oldDatabase("current");
    inspect(path);
    const db = openDatabase(path);
    try {
      expect(Number(db.prepare("PRAGMA busy_timeout").get()!.timeout)).toBe(5000);
    } finally {
      db.close();
    }
  });
});

/** 另一个连接（像先开库、正在做一次性迁移的引擎或数据 worker）拿到写锁、写一行，等主线程开始开库后再占 holdMs 毫秒才提交 */
const HOLDER = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("BEGIN IMMEDIATE");
db.exec("INSERT INTO devices (id, name, platform) VALUES ('holder', 'pc', 'windows')");
parentPort.postMessage("locked");
Atomics.wait(new Int32Array(workerData.begin), 0, 0);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
db.exec("COMMIT");
db.close();
`;

/** 只有这些 id 的帧的库；usedUpTo 大于最大的 id 时，AUTOINCREMENT 用到过它（那帧后来删了） */
function framesDatabase(name: string, ids: readonly number[], usedUpTo = 0): DatabaseSync {
  const db = openDatabase(join(tmp.dir, `${name}.db`));
  db.exec("INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, ocr_text)
    VALUES (?, 'd1', ?, ?, ?, ?)`);
  db.exec("BEGIN");
  for (const id of [...ids, ...(usedUpTo > Math.max(0, ...ids) ? [usedUpTo] : [])]) {
    frame.run(id, 1_700_000_000_000 + id * 5000, `f/${id}.webp`, `h${id}`, `ocr ${id} `.repeat(50));
  }
  if (usedUpTo > Math.max(0, ...ids)) db.prepare("DELETE FROM screenshots WHERE id = ?").run(usedUpTo);
  db.exec("COMMIT");
  return db;
}

/** 改之前的写法（lag 窗口函数整表扫描 screenshots），拿来对照结果 */
function gapsBefore(db: DatabaseSync): [number, number][] {
  const out = db.prepare(`SELECT prev + 1 AS lo, id - 1 AS hi
    FROM (SELECT id, lag(id, 1, 0) OVER (ORDER BY id) AS prev FROM screenshots) WHERE id > prev + 1`).all()
    .map((row): [number, number] => [Number(row.lo), Number(row.hi)]);
  const max = Number(db.prepare("SELECT max(id) AS v FROM screenshots").get()?.v ?? 0);
  const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'screenshots'").get()?.seq ?? 0);
  if (seq > max) out.push([max + 1, seq]);
  return out;
}

describe("找 screenshots 的 id 空洞（升到 16 时在写事务里跑）", () => {
  it("不读 screenshots 表本身：每行带 OCR 全文，整表读一遍冷缓存 30 万帧要 5–10 秒，同时开库的引擎等满 busy_timeout 就报 database is locked", () => {
    const db = framesDatabase("gaps-plan", [1, 2, 5, 6, 9]);
    try {
      const statements: string[] = [];
      const recording = new Proxy(db, {
        get(target, key) {
          if (key === "prepare") return (sql: string) => (statements.push(sql), target.prepare(sql));
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect(screenshotIdGaps(recording)).toEqual([[3, 4], [7, 8]]);
      expect(statements.length).toBeGreaterThan(0);
      const touches = statements.flatMap((sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)))
        .filter((detail) => /\b(SCAN|SEARCH) screenshots\b/.test(detail));
      expect(touches.length).toBeGreaterThan(0);
      // 只扫覆盖索引（几十 MB）：不回表、不读 OCR 那些行
      for (const detail of touches) expect(detail).toMatch(/^SCAN screenshots USING COVERING INDEX /);
    } finally {
      db.close();
    }
  });

  it("和原来的写法同样的区间：开头、中间、最后几帧、AUTOINCREMENT 用过的尾巴、空表", () => {
    const cases: [string, number[], number, [number, number][]][] = [
      ["gaps-none", [], 0, []],
      ["gaps-all-deleted", [], 5, [[1, 5]]],
      ["gaps-dense", [1, 2, 3, 4], 0, []],
      ["gaps-shapes", [3, 4, 6, 10, 11, 12, 18], 20, [[1, 2], [5, 5], [7, 9], [13, 17], [19, 20]]],
      ["gaps-single", [7], 7, [[1, 6]]],
    ];
    for (const [name, ids, usedUpTo, expected] of cases) {
      const db = framesDatabase(name, ids, usedUpTo);
      try {
        expect(screenshotIdGaps(db), name).toEqual(expected);
        expect(gapsBefore(db), name).toEqual(expected);
      } finally {
        db.close();
      }
    }
  });

  it("随机删过的大一点的库：和原来的写法逐个区间一样", () => {
    let state = 20261116;
    const rnd = () => (state = (state * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff;
    const ids: number[] = [];
    for (let id = 1; id <= 6000;) {
      // 有时连着删一段（历史过期、删某个应用），有时零星删一帧
      if (rnd() < 0.02) id += 1 + Math.floor(rnd() * 300);
      else {
        if (rnd() > 0.15) ids.push(id);
        id += 1;
      }
    }
    const db = framesDatabase("gaps-random", ids, 6400);
    try {
      const gaps = screenshotIdGaps(db);
      expect(gaps.length).toBeGreaterThan(100);
      expect(gaps).toEqual(gapsBefore(db));
    } finally {
      db.close();
    }
  });
});

describe("deleted_clean_frames 的区间", () => {
  it("idRuns：顺序、重复不限，连续的 id 合成一段", () => {
    expect(idRuns([5, 1, 2, 3, 3, 9, 7, 8])).toEqual([[1, 3], [5, 5], [7, 9]]);
    expect(idRuns([])).toEqual([]);
  });

  it("addCleanFrameRanges：和相邻、重叠的已有区间合成一段，不相邻的分开放", () => {
    const db = openDatabase(join(tmp.dir, "ranges.db"));
    try {
      const ranges = () => db.prepare("SELECT first_id, last_id FROM deleted_clean_frames ORDER BY first_id").all()
        .map((r) => [Number(r.first_id), Number(r.last_id)]);
      addCleanFrameRanges(db, [[10, 12], [20, 20]]);
      expect(ranges()).toEqual([[10, 12], [20, 20]]);
      addCleanFrameRanges(db, [[13, 14]]);
      expect(ranges()).toEqual([[10, 14], [20, 20]]);
      addCleanFrameRanges(db, [[8, 9], [16, 19]]);
      expect(ranges()).toEqual([[8, 14], [16, 20]]);
      addCleanFrameRanges(db, [[15, 15]]);
      expect(ranges()).toEqual([[8, 20]]);
      addCleanFrameRanges(db, [[30, 31], [5, 6]].sort((a, b) => a[0] - b[0]) as [number, number][]);
      expect(ranges()).toEqual([[5, 6], [8, 20], [30, 31]]);
      addCleanFrameRanges(db, [[1, 40]]);
      expect(ranges()).toEqual([[1, 40]]);
    } finally {
      db.close();
    }
  });
});

describe("升到 18：ai_context_texts", () => {
  it("从 15 升上来：表和按对话去重的唯一索引都在", () => {
    const path = oldDatabase("v15-ctx");
    const db = openDatabase(path);
    try {
      expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
      const columns = db.prepare("SELECT name FROM pragma_table_info('ai_context_texts') ORDER BY cid").all().map((r) => r.name);
      expect(columns).toEqual(["id", "conversation_id", "hash", "kind", "body", "created_at"]);
      db.exec("INSERT INTO ai_conversations (title, created_at, updated_at) VALUES ('c', 1, 1)");
      const insert = db.prepare("INSERT OR IGNORE INTO ai_context_texts (conversation_id, hash, kind, body, created_at) VALUES (1, 'h', 'system', 'x', 1)");
      insert.run();
      insert.run();
      expect(db.prepare("SELECT count(*) AS n FROM ai_context_texts").get()!.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it("老版本把版本写回 17、删对话时留下了孤儿行：再升回来清掉孤儿行，别的对话的原文不动；已是 18 时不再清", () => {
    const path = join(tmp.dir, "v17-orphans.db");
    const db = openDatabase(path);
    try {
      db.exec(`INSERT INTO ai_conversations (id, title, created_at, updated_at) VALUES (1, 'kept', 1, 1);
        INSERT INTO ai_context_texts (conversation_id, hash, kind, body, created_at) VALUES (1, 'a', 'system', 'kept', 1), (7, 'b', 'tools', 'orphan', 1);
        PRAGMA user_version = 17;`);
    } finally {
      db.close();
    }
    const reopened = openDatabase(path);
    try {
      expect(Number(reopened.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
      expect(reopened.prepare("SELECT conversation_id, body FROM ai_context_texts ORDER BY id").all().map((r) => [Number(r.conversation_id), r.body])).toEqual([[1, "kept"]]);
      // 已是 18：开库不再清（这时的孤儿行只可能是测试自己写的）
      reopened.exec("INSERT INTO ai_context_texts (conversation_id, hash, kind, body, created_at) VALUES (8, 'c', 'tools', 'x', 1)");
    } finally {
      reopened.close();
    }
    const again = openDatabase(path);
    try {
      expect(again.prepare("SELECT count(*) AS n FROM ai_context_texts").get()!.n).toBe(2);
    } finally {
      again.close();
    }
  });
});

describe("升到 19：OCR 队列", () => {
  /** 一个 18 版的库：没有 ocr_failures 列和两个新索引；帧 1 没识别，2、4 标了 failed，3 识别过 */
  function v18Database(name: string): string {
    const path = join(tmp.dir, `${name}.db`);
    const db = openDatabase(path);
    try {
      db.exec(`DROP INDEX idx_screenshots_ocr_pick;
        DROP INDEX idx_screenshots_captured;
        ALTER TABLE screenshots DROP COLUMN ocr_failures;
        INSERT INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows');`);
      const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, ocr_text, ocr_engine)
        VALUES (?, 'd1', ?, ?, ?, ?, ?)`);
      frame.run(1, 1000, "f/1.webp", "h1", null, null);
      frame.run(2, 2000, "f/2.webp", "h2", null, "failed");
      frame.run(3, 3000, "f/3.webp", "h3", "hello", "ppocr-v6-small");
      frame.run(4, 4000, "f/4.webp", "h4", "old text", "failed");
      db.exec("PRAGMA user_version = 18");
    } finally {
      db.close();
    }
    return path;
  }

  function frames(db: DatabaseSync) {
    return db.prepare("SELECT id, ocr_engine, ocr_failures, ocr_text FROM screenshots ORDER BY id").all()
      .map((r) => [Number(r.id), r.ocr_engine, Number(r.ocr_failures), r.ocr_text]);
  }

  function indexes(db: DatabaseSync): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const name of ["idx_screenshots_ocr_pick", "idx_screenshots_captured"]) {
      out[name] = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(name).map((r) => String(r.name));
    }
    return out;
  }

  it("从 18 升上来：加列和两个索引，标了 failed 的帧放回队列（识别过的文字留着）", () => {
    const path = v18Database("v18-ocr");
    const db = openDatabase(path);
    try {
      expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
      expect(indexes(db)).toEqual({ idx_screenshots_ocr_pick: ["ocr_engine", "captured_at"], idx_screenshots_captured: ["captured_at"] });
      expect(frames(db)).toEqual([
        [1, null, 0, null],
        [2, null, 0, null],
        [3, "ppocr-v6-small", 0, "hello"],
        [4, null, 0, "old text"],
      ]);
    } finally {
      db.close();
    }
  });

  it("失败帧只放回一次：之后又标了 failed、老引擎把版本写回 18，再升回来也不再放", () => {
    const path = v18Database("v18-ocr-once");
    openDatabase(path).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("UPDATE screenshots SET ocr_engine = 'failed', ocr_failures = 3 WHERE id = 2; PRAGMA user_version = 18;");
    } finally {
      db.close();
    }
    const reopened = openDatabase(path);
    try {
      expect(Number(reopened.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
      expect(frames(reopened)[1]).toEqual([2, "failed", 3, null]);
    } finally {
      reopened.close();
    }
  });

  it("已是 19 的库：开库不写库（别的连接看到的 data_version 不变），反复开都一样", () => {
    const path = v18Database("v19-noop");
    openDatabase(path).close();
    const watcher = new DatabaseSync(path);
    try {
      const version = () => Number(watcher.prepare("PRAGMA data_version").get()!.data_version);
      const before = version();
      const snapshot = () => {
        const db = openDatabase(path);
        try {
          return { frames: frames(db), indexes: indexes(db), version: Number(db.prepare("PRAGMA user_version").get()!.user_version) };
        } finally {
          db.close();
        }
      };
      const first = snapshot();
      const second = snapshot();
      expect(second).toEqual(first);
      expect(version()).toBe(before);
      // 对照：别的连接真写了库时 data_version 会变
      const writer = openDatabase(path);
      try {
        writer.exec("UPDATE screenshots SET ocr_failures = 1 WHERE id = 1");
      } finally {
        writer.close();
      }
      expect(version()).not.toBe(before);
    } finally {
      watcher.close();
    }
  });

  it("全新的库：建表时就有 ocr_failures，两个索引都在", () => {
    const db = openDatabase(join(tmp.dir, "fresh-19.db"));
    try {
      expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(CURRENT_VERSION);
      expect(db.prepare("SELECT dflt_value, \"notnull\" AS nn FROM pragma_table_info('screenshots') WHERE name = 'ocr_failures'").get())
        .toEqual({ dflt_value: "0", nn: 1 });
      expect(indexes(db)).toEqual({ idx_screenshots_ocr_pick: ["ocr_engine", "captured_at"], idx_screenshots_captured: ["captured_at"] });
    } finally {
      db.close();
    }
  });
});
