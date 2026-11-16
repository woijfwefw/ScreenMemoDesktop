/**
 * 大库上删帧（应用页「删除应用」、第一次开历史过期）的工作量和写锁：
 *   - 每帧只碰自己的几行：segment_samples 按 screenshot_id 有索引（以前每帧整表扫两遍：删样本一遍、删截图行的外键检查一遍），
 *     只清这一批碰到的段（以前每帧把 segments 整表 NOT EXISTS 一遍），一批帧一个短事务（以前每帧一个 BEGIN IMMEDIATE）；
 *   - 缩略图目录整个操作只读一次（以前每帧 readdir 一遍整个 thumb-cache）；
 *   - 批与批之间让出写锁：同时写库的连接（引擎、宿主）不会等到 busy_timeout 报 database is locked。
 * 顺带核对删的时候记下的「删了也能确认不是排除网站」的帧（deleted_clean_frames，按 id 区间存）：
 * 排除网站附近的那几帧不算，别的都算；历史过期删掉的连续帧合成很少几个区间。
 * 这里的合成帧没有 OCR 文字，只量每帧碰的那几行（约 0.1 ms 一帧）和表大了以后会不会整表扫描。真实的库每帧都有 OCR 全文，
 * 从 FTS5 trigram 索引里删这些文字一帧要 1 ms 多，那才是主要开销（几十万帧要好几分钟），见 media.ocr.perf.test.ts。
 * 临时数据目录里的合成库（30 万帧、2 万段、7.5 万样本），不碰真实数据；不加载 sharp。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { aiFrameCommands } from "./aiFrames.js";
import { mediaCommands } from "./media.js";

const DAY = 86_400_000;
const FRAMES = 300_000;
/** 20 秒一帧，一共约 69 天：从 80 天前到 11 天前 */
const STEP = 20_000;
const BASE = Date.now() - 80 * DAY;
/** 5 分钟一段（15 帧），每 4 帧取一张样本 */
const SEGMENT_MS = 300_000;
const SEGMENTS = Math.ceil((FRAMES * STEP) / SEGMENT_MS);
const frameAt = (id: number) => BASE + (id - 1) * STEP;
/** id 从 1 起：每 3 帧一帧 Chrome，其余是编辑器和聊天 */
const isChrome = (id: number) => (id - 1) % 3 === 0;
/** 两次去 bank.example（排除的网站），各约 5 分钟：第 3 天和第 50 天 */
const BANK_DAYS = [3, 50];

const config = (value: Record<string, unknown>) => writeFileSync(join(tmp.dir, "config.json"), JSON.stringify(value));
const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};
const count = (sql: string) => withDb((db) => Number(db.prepare(sql).get()!.n));

/** 去 bank.example 时截到的 Chrome 帧 */
const bankFrames: number[] = [];
const thumbDir = () => join(tmp.dir, "thumb-cache");

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-media-perf-"));
  config({ excluded_domains: ["bank.example"] });
  withDb((db) => {
    db.exec("PRAGMA cache_size = -262144");
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    db.exec("BEGIN");
    db.prepare(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
      INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, starred)
      SELECT i, 'd1', CAST(? + (i - 1) * ? AS INTEGER), 'f/' || i || '.webp', 'h' || i,
        CASE (i - 1) % 3 WHEN 0 THEN 'chrome.exe' WHEN 1 THEN 'code.exe' ELSE 'slack.exe' END,
        CASE (i - 1) % 3 WHEN 0 THEN 'News - Google Chrome' ELSE NULL END,
        CASE WHEN i % 997 = 0 THEN 1 ELSE 0 END
      FROM c`).run(FRAMES, BASE, STEP);
    db.prepare(`WITH RECURSIVE c(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM c WHERE k < ?)
      INSERT INTO segments (id, device_id, start_time, end_time, status) SELECT k + 1, 'd1', CAST(? + k * ? AS INTEGER), CAST(? + (k + 1) * ? AS INTEGER), 'completed' FROM c`)
      .run(SEGMENTS - 1, BASE, SEGMENT_MS, BASE, SEGMENT_MS);
    db.exec(`INSERT INTO segment_results (segment_id, output_text, structured_json) SELECT id, 'x', '{"v":2,"title":"t"}' FROM segments`);
    const perSegment = SEGMENT_MS / STEP;
    db.prepare(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 4 FROM c WHERE i + 4 <= ?)
      INSERT INTO segment_samples (segment_id, screenshot_id, position_index) SELECT CAST((i - 1) / CAST(? AS INTEGER) AS INTEGER) + 1, i, (i - 1) % CAST(? AS INTEGER) FROM c`)
      .run(FRAMES, perSegment, perSegment);
    // 扩展：每天一个会话，每 5 分钟一次 checkpoint 报前台标签 News
    db.prepare(`WITH RECURSIVE c(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM c WHERE k < ?)
      INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title)
      SELECT CAST(? + k * ? AS INTEGER) + 1000, CAST(? + k * ? AS INTEGER) + 1000, 'd1', 'src', 's' || (k / 288), 'chrome', 'checkpoint', 1, 1, 1,
        'https://news.example/', 'news.example', 'News' FROM c`)
      .run(SEGMENTS - 1, BASE, SEGMENT_MS, BASE, SEGMENT_MS);
    const tab = db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title)
      VALUES (?, ?, 'd1', 'src', ?, 'chrome', 'tab_activated', 1, 2, 1, 'https://bank.example/account', 'bank.example', 'Bank')`);
    const retitle = db.prepare("UPDATE screenshots SET window_title = 'Bank - Google Chrome' WHERE id = ?");
    for (const day of BANK_DAYS) {
      const k = day * 288 + 100;
      const at = BASE + k * SEGMENT_MS + 10_000;
      tab.run(at, at, `s${Math.floor(k / 288)}`);
      // 下一次 checkpoint（at + 4 分 51 秒）又报回 News：在那之前有焦点的一直是网银，这段时间的 Chrome 帧都算网银
      // （窗口标题对不上也一样，照守卫规则②，复审 privacy#2）
      for (let id = Math.ceil((at - BASE) / STEP) + 2; frameAt(id) < at + SEGMENT_MS - 9000; id++) {
        if (!isChrome(id)) continue;
        retitle.run(id);
        bankFrames.push(id);
      }
    }
    db.exec("COMMIT");
  });
  // 缩略图目录：几千个别的帧的缓存，加上要删的 Chrome 帧的
  mkdirSync(thumbDir(), { recursive: true });
  for (let id = 1; id <= 6000; id++) writeFileSync(join(thumbDir(), `${id}_480.jpg`), "x");
}, 180_000);

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

/**
 * 另一个线程像引擎、宿主一样隔一会儿写一次库（同一个库文件，自己的连接），busy_timeout 设成 1 秒：
 * 删除一次持锁超过 1 秒，这个连接就会报 database is locked。
 */
const WRITER = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 1000");
const stop = new Int32Array(workerData.stop);
const nap = new Int32Array(new SharedArrayBuffer(4));
let ok = 0, failed = 0, maxWait = 0;
parentPort.postMessage({ type: "ready" });
while (Atomics.load(stop, 0) === 0) {
  const began = performance.now();
  try {
    db.exec("INSERT INTO perf_probe (at) VALUES (1)");
    ok += 1;
  } catch {
    failed += 1;
  }
  maxWait = Math.max(maxWait, performance.now() - began);
  Atomics.wait(nap, 0, 0, 40);
}
db.close();
parentPort.postMessage({ type: "done", ok, failed, maxWait });
`;

async function whileWriting<T>(action: () => T | Promise<T>): Promise<{ value: T; ok: number; failed: number; maxWait: number }> {
  withDb((db) => db.exec("CREATE TABLE IF NOT EXISTS perf_probe (id INTEGER PRIMARY KEY, at INTEGER)"));
  const stop = new SharedArrayBuffer(4);
  const writer = new Worker(WRITER, { eval: true, workerData: { path: join(tmp.dir, "screenmemo.db"), stop } });
  const ready = new Promise<void>((resolve) => writer.on("message", (m) => m.type === "ready" && resolve()));
  const done = new Promise<any>((resolve, reject) => {
    writer.on("message", (m) => m.type === "done" && resolve(m));
    writer.on("error", reject);
  });
  await ready;
  let value: T;
  try {
    value = await action();
  } finally {
    Atomics.store(new Int32Array(stop), 0, 1);
  }
  const result = await done;
  return { value, ok: result.ok, failed: result.failed, maxWait: result.maxWait };
}

describe("大库上删帧：每帧只碰自己的几行", () => {
  it("合成库：30 万帧、2 万段（每段有结果）、7.5 万样本、两万多行网页记录，两次去了排除的网站", () => {
    expect(count("SELECT count(*) AS n FROM screenshots")).toBe(FRAMES);
    expect(count("SELECT count(*) AS n FROM segment_samples")).toBe(FRAMES / 4);
    expect(count("SELECT count(*) AS n FROM segments")).toBe(SEGMENTS);
    expect(bankFrames.length).toBeGreaterThanOrEqual(8);
  });

  it("按 screenshot_id 找样本、删截图行时的外键检查都走索引，不整表扫描 segment_samples", () => {
    const plan = (sql: string) => withDb((db) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join("\n"));
    expect(plan("SELECT segment_id FROM segment_samples WHERE screenshot_id = 1")).not.toMatch(/SCAN segment_samples/);
    expect(plan("SELECT 1 FROM segment_samples WHERE screenshot_id = 1")).toMatch(/USING (COVERING )?INDEX/);
  });

  it("删除应用（10 万帧 Chrome，不带 OCR 文字）：每帧只碰自己的几行、几秒内删完，同时写库的连接一次都没有等到超时；排除网站附近的帧不记成干净的", async () => {
    const chrome = Array.from({ length: FRAMES / 3 }, (_, k) => 1 + 3 * k);
    const started = performance.now();
    const result = await whileWriting(() => mediaCommands.delete_app_frames({ appId: "chrome.exe" }) as Promise<number>);
    const took = performance.now() - started;
    expect(result.value).toBe(FRAMES / 3);
    // 以前每帧 5 ms 上下（样本、外键各整表扫一遍，cleanup 整表扫 segments，readdir 整个缩略图目录）：这里要好几分钟
    expect(took).toBeLessThan(60_000);
    expect(result.failed).toBe(0);
    expect(result.ok).toBeGreaterThan(0);
    expect(result.maxWait).toBeLessThan(1000);
    expect(count("SELECT count(*) AS n FROM screenshots WHERE app_id = 'chrome.exe'")).toBe(0);
    // 删空了的段（没有别的样本）连同结果一起删了；有样本的段都还在
    expect(count(`SELECT count(*) AS n FROM segments s WHERE NOT EXISTS (SELECT 1 FROM segment_samples m WHERE m.segment_id = s.id)`)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM segment_results r WHERE NOT EXISTS (SELECT 1 FROM segments s WHERE s.id = r.segment_id)`)).toBe(0);
    expect(count("SELECT count(*) AS n FROM segment_samples")).toBe(FRAMES / 4 - chrome.filter((id) => (id - 1) % 4 === 0).length);
    // Chrome 帧的缩略图删了，别的帧的还在
    expect(existsSync(join(thumbDir(), "1_480.jpg"))).toBe(false);
    expect(existsSync(join(thumbDir(), "2_480.jpg"))).toBe(true);
    // 删的时候按当时的规则：对上排除网站的帧删了就看不出来，不算干净；别的 Chrome 帧算干净
    const clean = new Set<number>(aiFrameCommands.ai_deleted_frames({ ids: chrome.slice(0, 50_000) }).nonBrowser);
    const bank = new Set(bankFrames);
    expect(chrome.slice(0, 50_000).filter((id) => !clean.has(id))).toEqual(bankFrames.filter((id) => id <= chrome[49_999]));
    expect([...clean].some((id) => bank.has(id))).toBe(false);
  }, 240_000);

  it("第一次开历史过期（删掉 45 天前的十来万帧，不带 OCR 文字）：几秒内删完；删掉的连续帧合成很少几个区间", async () => {
    const settings = { compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 45, keepStarred: true, autoMaintenance: false, lastRunAt: null };
    const cutoff = Date.now() - 45 * DAY;
    const expected = count(`SELECT count(*) AS n FROM screenshots WHERE captured_at < ${cutoff} AND starred = 0`);
    expect(expected).toBeGreaterThan(80_000);
    const started = performance.now();
    const result = await mediaCommands.run_history_maintenance({ settings });
    const took = performance.now() - started;
    expect(result.deletedCount).toBe(expected);
    expect(took).toBeLessThan(60_000);
    // 截止时间之前留下的只有收藏的帧（和以前删掉的 Chrome 帧里排除网站附近的几帧）把区间断开
    const lastExpired = Math.floor((cutoff - BASE) / STEP) + 1;
    const ranges = count(`SELECT count(*) AS n FROM deleted_clean_frames WHERE last_id < ${lastExpired - 3}`);
    const breaks = count(`SELECT count(*) AS n FROM screenshots WHERE id < ${lastExpired}`);
    expect(ranges).toBeLessThanOrEqual(breaks + BANK_DAYS.length * 20 + 1);
    const sample = Array.from({ length: 2000 }, (_, k) => 2 + k * 3).filter((id) => frameAt(id) < cutoff && id % 997 !== 0);
    expect(aiFrameCommands.ai_deleted_frames({ ids: sample }).nonBrowser).toEqual(sample);
  }, 240_000);
});
