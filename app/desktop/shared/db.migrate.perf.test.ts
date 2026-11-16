/**
 * 大库升到 16 时别的连接开库要等多久。升级的那次启动，引擎 Store、宿主、数据 worker 谁先开库，谁就在 openDatabase 的
 * BEGIN IMMEDIATE 里做一次性迁移；别的连接开库也要先 BEGIN IMMEDIATE。平时它们最多等 busy_timeout 5 秒，引擎等满就在
 * new Store() 报 database is locked、退出，这次启动录不了屏。这次迁移里慢的有两步：
 *   - 库里从没有过网页记录时（大多数老用户），把 screenshots 的 id 空洞全记成干净的：只读覆盖索引 idx_screenshots_time 拿 id
 *     （db.ts 的 screenshotIdGaps），不读每行带 OCR 全文的 screenshots 表本身，写锁外还先把这个索引读进系统缓存（prefetchIdGapIndex）；
 *   - f333589（11-14）之前写的 v15 库没有 idx_screenshots_app_time（那次加索引没升版本），迁移要建它：screenshots 整表读一遍，
 *     file_size 在 ocr_text 后面，大行还要顺着溢出页读，冷缓存几十万帧要 5–12 s，写锁外先读也省不掉这一遍。
 * 所以库版本比 SCHEMA_VERSION 低时，openDatabase 等写锁的上限临时放长（UPGRADE_BUSY_TIMEOUT_MS），等先开库的那个做完迁移，
 * 拿到写锁后看到已经是 16 就跳过；拿到锁马上改回 5 秒。
 *
 * 合成库：每帧 OCR 文字 0–3000 字符、区域坐标再带一遍文字，按 id 顺序一帧一帧插（索引页散在表页、溢出页中间，和真实的库一样），
 * 每 97 帧删一帧、再删一整段。每次迁移前退回 f333589 之前的 v15：删掉 idx_screenshots_app_time、idx_segment_samples_screenshot
 * 和网页记录那几张表，user_version 改回 15；从没写过 browser_events。迁移前把库文件的系统缓存丢掉（Windows 上用
 * FILE_FLAG_NO_BUFFERING 打开一次）。主线程用 openDatabase 开库，另一个线程同时每 20 ms 用同一份 openDatabase
 * （esbuild 打包 db.ts）开一次库，像同时启动的引擎、数据 worker，记下开一次库最长用了多久、失败几次。谁先拿到写锁谁做迁移。
 * 本机实测（SSD，冷缓存；同时有别的测试在跑，时间有抖动）：
 *   - 只修了找空洞、库已带 idx_screenshots_app_time 时：30 万帧（库 1.3 GB，3087 个空洞）改之前（lag 窗口函数按 id 顺序
 *     整表扫描 screenshots）四次迁移 4.7–10.8 s，三次另一个连接等满约 5.5 s 报 database is locked；只读覆盖索引并在写锁外
 *     先读一遍后迁移 0.68–0.77 s，另一个连接最多等 0.09–0.12 s；100 万帧（4.4 GB）迁移 1.85–2.1 s，最多等约 0.27 s；
 *   - f333589 之前的 v15 库（要建 idx_screenshots_app_time），50 万帧（库 2.2 GB，5150 个空洞）：开库等写锁只等 5 秒时
 *     （改之前），主线程开库 10.2 s，另一个线程开库 6.5 s 后报 database is locked（复核者同样形状实测 8.0–11.5 s，
 *     三次都报）；升级没做完时把等写锁的上限放长后（现在的写法），两次主线程开库 9.8 s、9.5 s，另一个线程开库最长 9.7 s，
 *     都成功。持锁的这十秒差不多都花在建 idx_screenshots_app_time 上（复核者对照：库里已有这个索引时迁移 1.3–1.6 s）。
 * 补的区间和原来的写法逐个一样。
 *
 * 要建 2 GB 多的库，平时不跑：SM_MIGRATE_PERF=1 npx vitest run desktop/shared/db.migrate.perf.test.ts
 * （SM_MIGRATE_FRAMES 改帧数，默认 50 万）。库在系统临时目录，跑完删掉，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { buildSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { openDatabase } from "./db.js";

const RUN = process.env.SM_MIGRATE_PERF === "1";
const FRAMES = Number(process.env.SM_MIGRATE_FRAMES ?? 500_000);
const dbPath = () => join(tmp.dir, "screenmemo.db");
const bundlePath = () => join(tmp.dir, "db.bundle.mjs");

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

/** 退回 f333589 之前写的 v15 库：没有 idx_screenshots_app_time、idx_segment_samples_screenshot，也没有网页记录那几张表 */
function revertToOldV15(): void {
  const db = new DatabaseSync(dbPath());
  try {
    db.exec(`DROP INDEX IF EXISTS idx_screenshots_app_time; DROP INDEX IF EXISTS idx_segment_samples_screenshot;
      DROP TABLE IF EXISTS browser_events; DROP TABLE IF EXISTS browser_frame_exclusions; DROP TABLE IF EXISTS deleted_clean_frames;
      DROP TABLE IF EXISTS browser_source_hello; DROP TABLE IF EXISTS browser_events_cleared;
      PRAGMA user_version = 15;`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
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

/**
 * 像同时启动的引擎、数据 worker 一样：主线程开始开库 50 ms 后，每 20 ms 用 openDatabase（打包好的 db.ts，和主线程同一份代码）
 * 开一次库，记下开一次最长用了多久（等写锁的时间；自己先拿到锁、做了迁移时也算在内）
 */
const OPENER = `
const { workerData, parentPort } = require("node:worker_threads");
const { pathToFileURL } = require("node:url");
import(pathToFileURL(workerData.bundle).href).then(({ openDatabase }) => {
  const state = new Int32Array(workerData.state);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  let ok = 0, failed = 0, maxWait = 0, error = null;
  parentPort.postMessage({ type: "ready" });
  Atomics.wait(state, 0, 0);
  Atomics.wait(nap, 0, 0, 50);
  while (Atomics.load(state, 0) === 1) {
    const began = performance.now();
    try {
      openDatabase(workerData.path).close();
      ok += 1;
    } catch (e) {
      failed += 1;
      error = String((e && e.message) || e);
    }
    maxWait = Math.max(maxWait, performance.now() - began);
    Atomics.wait(nap, 0, 0, 20);
  }
  parentPort.postMessage({ type: "done", ok, failed, maxWait: Math.round(maxWait), error });
});
`;

beforeAll(() => {
  if (!RUN) return;
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-db-migrate-perf-"));
  buildSync({
    entryPoints: [fileURLToPath(new URL("./db.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundlePath(),
    logLevel: "silent",
  });
  const db = openDatabase(dbPath());
  try {
    // 合成库不建 FTS 索引（trigram 建 2 GB 文字要很久），和迁移的这几步无关；下次 openDatabase 会把触发器建回来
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
}, 1_800_000);

afterAll(() => {
  if (!tmp.dir) return;
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe.runIf(RUN)("大库升到 16：同时开库的连接等迁移做完，不报 database is locked（SM_MIGRATE_PERF=1 才跑）", () => {
  it("f333589 之前的 v15 库、冷缓存迁移：主线程和另一个线程开库都成功，补的区间和原来的写法一样", async () => {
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
      revertToOldV15();
      const cold = dropFileCache(dbPath());

      // 0：等主线程开始开库；1：主线程开着库；2：主线程开完了，停
      const state = new SharedArrayBuffer(4);
      const flag = new Int32Array(state);
      const opener = new Worker(OPENER, { eval: true, workerData: { path: dbPath(), bundle: bundlePath(), state } });
      const ready = new Promise<void>((resolve, reject) => {
        opener.on("message", (m) => m.type === "ready" && resolve());
        opener.on("error", reject);
      });
      const done = new Promise<{ ok: number; failed: number; maxWait: number; error: string | null }>((resolve, reject) => {
        opener.on("message", (m) => m.type === "done" && resolve(m));
        opener.on("error", reject);
      });
      await ready;
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      const began = performance.now();
      let openMs = 0;
      let mainError: string | null = null;
      let ranges: [number, number][] = [];
      try {
        const db = openDatabase(dbPath());
        openMs = Math.round(performance.now() - began);
        try {
          ranges = db.prepare("SELECT first_id, last_id FROM deleted_clean_frames ORDER BY first_id").all()
            .map((row): [number, number] => [Number(row.first_id), Number(row.last_id)]);
        } finally {
          db.close();
        }
      } catch (error) {
        openMs = Math.round(performance.now() - began);
        mainError = String((error as Error).message ?? error);
      } finally {
        Atomics.store(flag, 0, 2);
        Atomics.notify(flag, 0);
      }
      const other = await done;
      console.log(`第 ${round} 次${cold ? "（冷缓存）" : ""}：主线程开库 ${openMs} ms${mainError ? `，报 ${mainError}` : ""}；`
        + `另一个线程开了 ${other.ok + other.failed} 次库，最长一次 ${other.maxWait} ms，`
        + `${other.failed ? `${other.failed} 次 ${other.error}` : "都成功"}`);
      expect(mainError).toBeNull();
      expect(other.failed).toBe(0);
      expect(ranges).toEqual(reference);
    }
  }, 1_800_000);
});
