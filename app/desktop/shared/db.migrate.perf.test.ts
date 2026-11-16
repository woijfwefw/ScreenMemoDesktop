/**
 * 大库升到 16 时的持锁时间：库里从没有过网页记录时（大多数老用户），迁移要把 screenshots 的 id 空洞全记成干净的。
 * 这一步在 openDatabase 的 BEGIN IMMEDIATE 里跑，别的连接（引擎 Store、宿主、数据 worker）开库都要先 BEGIN IMMEDIATE、
 * 最多等 busy_timeout 5 秒；引擎等满就在 new Store() 报 database is locked、退出，这次启动录不了屏。
 * 所以找空洞只读覆盖索引 idx_screenshots_time 拿 id（db.ts 的 screenshotIdGaps），不读每行带 OCR 全文的 screenshots 表本身，
 * 写锁外面还先把这个索引读进系统缓存（prefetchIdGapIndex），持锁时只剩热缓存的那一遍。
 *
 * 合成库：每帧 OCR 文字 0–3000 字符、区域坐标再带一遍文字，按 id 顺序一帧一帧插（索引页散在表页、溢出页中间，和真实的库一样），
 * 每 97 帧删一帧、再删一整段；从没写过 browser_events。迁移前把库文件的系统缓存丢掉（Windows 上用 FILE_FLAG_NO_BUFFERING
 * 打开一次），迁移期间另一个线程照 openDatabase 的写法（busy_timeout 5000、BEGIN IMMEDIATE）每 20 ms 开一次库。
 * 本机实测（SSD，冷缓存；同时有别的测试在跑，时间有抖动）：
 *   - 30 万帧（库 1.3 GB，3087 个空洞）改之前（lag 窗口函数按 id 顺序整表扫描 screenshots）：四次迁移 4.7–10.8 s，
 *     其中三次另一个连接等满约 5.5 s 报 database is locked；
 *   - 30 万帧只读覆盖索引、不先读进缓存：迁移 0.6–0.8 s，另一个连接最多等 0.55–0.8 s；
 *   - 30 万帧再加上写锁外先读一遍索引（现在的写法）：迁移 0.68–0.77 s，另一个连接最多等 0.09–0.12 s；
 *   - 100 万帧（库 4.4 GB）只读覆盖索引、不先读进缓存：迁移约 2.8 s，另一个连接等了约 2.7 s；
 *     加上写锁外先读一遍：迁移 1.85–2.1 s，另一个连接最多等约 0.27 s。
 * 补的区间和原来的写法逐个一样。
 *
 * 要建 1 GB 多的库，平时不跑：SM_MIGRATE_PERF=1 npx vitest run desktop/shared/db.migrate.perf.test.ts
 * （SM_MIGRATE_FRAMES 改帧数，默认 30 万）。库在系统临时目录，跑完删掉，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { openDatabase } from "./db.js";

const RUN = process.env.SM_MIGRATE_PERF === "1";
const FRAMES = Number(process.env.SM_MIGRATE_FRAMES ?? 300_000);
const dbPath = () => join(tmp.dir, "screenmemo.db");

/** 改之前的写法（lag 窗口函数整表扫描 screenshots），拿来对照补的区间 */
function gapsBefore(db: DatabaseSync): [number, number][] {
  const out = db.prepare(`SELECT prev + 1 AS lo, id - 1 AS hi
    FROM (SELECT id, lag(id, 1, 0) OVER (ORDER BY id) AS prev FROM screenshots) WHERE id > prev + 1`).all()
    .map((row): [number, number] => [Number(row.lo), Number(row.hi)]);
  const max = Number(db.prepare("SELECT max(id) AS v FROM screenshots").get()?.v ?? 0);
  const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'screenshots'").get()?.seq ?? 0);
  if (seq > max) out.push([max + 1, seq]);
  return out;
}

/** 丢掉库文件的系统缓存：没有别的句柄开着时，用 FILE_FLAG_NO_BUFFERING（0x20000000）打开一次，Windows 会清掉它的缓存页 */
function dropFileCache(file: string): boolean {
  if (process.platform !== "win32") return false;
  const quoted = file.replaceAll("'", "''");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$f = [System.IO.FileStream]::new('${quoted}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ` +
    `[System.IO.FileShare]::ReadWrite, 4096, [System.IO.FileOptions]0x20000000); $f.Dispose()`]);
  return true;
}

/** 像同时启动的引擎、数据 worker 一样每 20 ms 开一次库（openDatabase 的写法：busy_timeout 5000 + BEGIN IMMEDIATE），记下最长等了多久 */
const OPENER = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const stop = new Int32Array(workerData.stop);
const nap = new Int32Array(new SharedArrayBuffer(4));
let ok = 0, failed = 0, maxWait = 0, error = null;
parentPort.postMessage({ type: "ready" });
while (Atomics.load(stop, 0) === 0) {
  const began = performance.now();
  try {
    const db = new DatabaseSync(workerData.path);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      db.exec("BEGIN IMMEDIATE");
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    ok += 1;
  } catch (e) {
    failed += 1;
    error = String((e && e.message) || e);
  }
  maxWait = Math.max(maxWait, performance.now() - began);
  Atomics.wait(nap, 0, 0, 20);
}
parentPort.postMessage({ type: "done", ok, failed, maxWait: Math.round(maxWait), error });
`;

beforeAll(() => {
  if (!RUN) return;
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-db-migrate-perf-"));
  const db = openDatabase(dbPath());
  try {
    // 合成库不建 FTS 索引（trigram 建 1 GB 文字要很久），和找空洞无关；下次 openDatabase 会把触发器建回来
    db.exec(`DROP TRIGGER screenshots_ai; DROP TRIGGER screenshots_ad; DROP TRIGGER screenshots_au;
      PRAGMA synchronous = OFF; PRAGMA cache_size = -262144;
      INSERT INTO devices (id, name, platform) VALUES ('3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', 'pc', 'windows');`);
    db.exec("BEGIN");
    db.prepare(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
      INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title,
        ocr_text, ocr_engine, file_size, ocr_regions)
      SELECT i, '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', 1700000000000 + i * 5000, 'screenshots/2026/01/01/120000_000_' || i || '.webp',
        lower(hex(randomblob(32))), CASE i % 3 WHEN 0 THEN 'chrome.exe' WHEN 1 THEN 'Code.exe' ELSE 'slack.exe' END,
        'Window ' || i, t, 'paddle', 80000 + i % 5000, '[' || t || ',' || substr(t, 1, length(t) / 3) || ']'
      FROM (SELECT i, substr(hex(randomblob(1500)), 1, abs(random()) % 3001) AS t FROM c)`).run(FRAMES);
    db.prepare("DELETE FROM screenshots WHERE id % 97 = 0 OR id BETWEEN ? AND ?").run(Math.floor(FRAMES / 3), Math.floor(FRAMES / 3) + 500);
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}, 900_000);

afterAll(() => {
  if (!tmp.dir) return;
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe.runIf(RUN)("大库升到 16：找 id 空洞不长时间占着写锁（SM_MIGRATE_PERF=1 才跑）", () => {
  it("冷缓存迁移：同时开库的连接一次都没等满 busy_timeout，补的区间和原来的写法一样", async () => {
    const reference = (() => {
      const db = new DatabaseSync(dbPath());
      try {
        return gapsBefore(db);
      } finally {
        db.close();
      }
    })();
    expect(reference.length).toBeGreaterThan(FRAMES / 100);
    console.log(`库 ${Math.round(statSync(dbPath()).size / 1_048_576)} MB，${FRAMES} 帧，${reference.length} 个空洞`);

    for (let round = 1; round <= 2; round++) {
      // 退回 15：再跑一遍迁移
      const reset = new DatabaseSync(dbPath());
      reset.exec("DELETE FROM deleted_clean_frames; PRAGMA user_version = 15;");
      reset.close();
      const cold = dropFileCache(dbPath());

      const stop = new SharedArrayBuffer(4);
      const opener = new Worker(OPENER, { eval: true, workerData: { path: dbPath(), stop } });
      const ready = new Promise<void>((resolve) => opener.on("message", (m) => m.type === "ready" && resolve()));
      const done = new Promise<{ ok: number; failed: number; maxWait: number; error: string | null }>((resolve, reject) => {
        opener.on("message", (m) => m.type === "done" && resolve(m));
        opener.on("error", reject);
      });
      await ready;
      const began = performance.now();
      let migrateMs = 0;
      let ranges: [number, number][] = [];
      try {
        const db = openDatabase(dbPath());
        migrateMs = Math.round(performance.now() - began);
        try {
          ranges = db.prepare("SELECT first_id, last_id FROM deleted_clean_frames ORDER BY first_id").all()
            .map((row): [number, number] => [Number(row.first_id), Number(row.last_id)]);
        } finally {
          db.close();
        }
      } finally {
        Atomics.store(new Int32Array(stop), 0, 1);
      }
      const other = await done;
      console.log(`第 ${round} 次${cold ? "（冷缓存）" : ""}：迁移 ${migrateMs} ms；另一个连接开了 ${other.ok + other.failed} 次库，`
        + `最多等了 ${other.maxWait} ms，${other.failed ? `${other.failed} 次 ${other.error}` : "都拿到了写锁"}`);
      expect(ranges).toEqual(reference);
      expect(other.failed).toBe(0);
    }
  }, 900_000);
});
