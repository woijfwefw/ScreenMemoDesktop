/**
 * 带 OCR 全文的帧删起来的真实开销：真实的库每帧都有 OCR 文字（这里每帧约 2.5 KB，同一个界面连着几十帧大同小异，
 * 混着中文），screenshots_ad 触发器要把这些文字逐个三字组从 FTS5 trigram 索引里删掉，这才是删帧的主要开销，
 * 一帧 1 ms 多（media.perf.test.ts 的合成帧没有 OCR 文字，只量每帧碰的那几行，约 0.1 ms）。
 * 所以几十万帧要好几分钟，这期间：
 *   - 数据 worker 不能整段被占着：两批之间排着的命令先跑（dispatch.ts），查询在删除中途就有回复；
 *   - 同时写库的连接（引擎、宿主，busy_timeout 5 秒）一次都不超时。FTS5 合并索引段时个别批会持锁一两秒，不到 5 秒。
 * 临时数据目录里的合成库（1.5 万帧，删其中 5000 帧 Chrome），不碰真实数据；不加载 sharp。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { createDispatcher, setTurnYielder, type DataReply } from "./dispatch.js";
import { mediaCommands, mediaJobCommands } from "./media.js";

const FRAMES = 15_000;
const STEP = 5_000;
const BASE = Date.now() - 20 * 86_400_000;
const isChrome = (id: number) => (id - 1) % 3 === 0;

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};
const count = (sql: string) => withDb((db) => Number(db.prepare(sql).get()!.n));

/** 固定种子的伪随机数：每次跑出来的库一样 */
function random(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff;
}

/** 像 OCR 的文字：4000 个英文样的词加 1500 个中文词，一屏约 2.5 KB；同一个应用的界面每 15 帧换一屏，帧与帧之间改一成的词 */
function ocrTexts(): (id: number) => string {
  const rnd = random(20261116);
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const words = Array.from({ length: 4000 }, () => Array.from({ length: 3 + Math.floor(rnd() * 8) }, () => letters[Math.floor(rnd() * 26)]).join(""));
  const han = () => String.fromCharCode(0x4e00 + Math.floor(rnd() * 3000));
  const chinese = Array.from({ length: 1500 }, () => han() + han());
  const word = () => (rnd() < 0.2 ? chinese[Math.floor(rnd() * chinese.length)] : words[Math.floor(rnd() * words.length)]);
  const screen = () => {
    const out: string[] = [];
    for (let length = 0; length < 2500;) {
      const w = word();
      out.push(w);
      length += w.length + 1;
    }
    return out;
  };
  const screens = [screen(), screen(), screen()];
  return (id: number) => {
    const app = (id - 1) % 3;
    if (Math.floor((id - 1) / 3) % 15 === 0) screens[app] = screen();
    const marker = isChrome(id) ? "chromepagemarker" : "editorpagemarker";
    return `${marker} ${screens[app].map((w) => (rnd() < 0.1 ? word() : w)).join(" ")}`;
  };
}

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-media-ocr-perf-"));
  writeFileSync(join(tmp.dir, "config.json"), "{}");
  const text = ocrTexts();
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
      VALUES (?, 'd1', ?, ?, ?, ?, ?, ?)`);
    db.exec("BEGIN");
    for (let id = 1; id <= FRAMES; id++) {
      const app = ["chrome.exe", "code.exe", "slack.exe"][(id - 1) % 3];
      frame.run(id, BASE + id * STEP, `f/${id}.webp`, `h${id}`, app, isChrome(id) ? "News - Google Chrome" : null, text(id));
    }
    db.exec("COMMIT");
  });
}, 300_000);

afterAll(() => {
  setTurnYielder(null);
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

/** 另一个线程像引擎、宿主一样隔一会儿写一次库，busy_timeout 和它们一样是 5 秒 */
const WRITER = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 5000");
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

describe("带 OCR 全文的帧：删帧主要花在 FTS5 索引上", () => {
  it("合成库：1.5 万帧，每帧约 2.5 KB OCR 文字，全文索引里查得到", () => {
    expect(count("SELECT count(*) AS n FROM screenshots")).toBe(FRAMES);
    expect(count("SELECT avg(length(CAST(ocr_text AS BLOB))) AS n FROM screenshots")).toBeGreaterThan(2400);
    expect(count("SELECT count(*) AS n FROM screenshots_fts WHERE screenshots_fts MATCH 'chromepagemarker'")).toBe(FRAMES / 3);
  });

  it("删 5000 帧 Chrome：每帧 1 ms 上下；数据 worker 里排着的查询在删除中途照常回复，同时写库的连接一次都不超时", async () => {
    withDb((db) => db.exec("CREATE TABLE IF NOT EXISTS perf_probe (id INTEGER PRIMARY KEY, at INTEGER)"));
    const stop = new SharedArrayBuffer(4);
    const writer = new Worker(WRITER, { eval: true, workerData: { path: join(tmp.dir, "screenmemo.db"), stop } });
    await new Promise<void>((resolve) => writer.on("message", (m) => m.type === "ready" && resolve()));
    const writerDone = new Promise<any>((resolve, reject) => {
      writer.on("message", (m) => m.type === "done" && resolve(m));
      writer.on("error", reject);
    });

    // 像时间线、动态页一样每 50 ms 发一条查询
    const replies: (DataReply & { at: number })[] = [];
    const commands = { ...mediaCommands, probe: () => count("SELECT count(*) AS n FROM screenshots WHERE app_id = 'chrome.exe'") };
    const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => replies.push({ ...reply, at: performance.now() }));
    setTurnYielder(dispatcher.yieldTurn);
    let n = 0;
    const started = performance.now();
    dispatcher.receive({ id: "delete", command: "delete_app_frames", args: { appId: "chrome.exe" } });
    const poll = setInterval(() => dispatcher.receive({ id: `probe${++n}`, command: "probe", args: {} }), 50);
    try {
      while (!replies.some((r) => r.id === "delete")) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      clearInterval(poll);
      Atomics.store(new Int32Array(stop), 0, 1);
    }
    const took = replies.find((r) => r.id === "delete")!.at - started;
    const writes = await writerDone;

    const deleted = replies.find((r) => r.id === "delete")!;
    expect(deleted.error).toBeUndefined();
    expect(deleted.result).toBe(FRAMES / 3);
    const perFrame = took / (FRAMES / 3);
    // 实测约 1.1–1.4 ms 一帧（没有 OCR 文字时约 0.1 ms）：几十万帧要好几分钟
    console.info(`删 ${FRAMES / 3} 帧带 OCR 的 Chrome：${(took / 1000).toFixed(1)} s，${perFrame.toFixed(2)} ms/帧；写库最长等 ${Math.round(writes.maxWait)} ms`);
    expect(perFrame).toBeLessThan(6);
    // 删除中途就有查询的回复（以前整个删除占着队列，查询都排在删除后面）：回复的间隔不超过一两批
    const during = replies.filter((r) => r.id !== "delete" && r.at < deleted.at);
    expect(during.length).toBeGreaterThanOrEqual(5);
    const gaps = [during[0].at - started, ...during.slice(1).map((r, i) => r.at - during[i].at)];
    console.info(`删除期间查询回复 ${during.length} 次，最长间隔 ${Math.round(Math.max(...gaps))} ms`);
    expect(new Set(during.map((r) => Number(r.result))).size).toBeGreaterThan(1);
    // 写库的连接（busy_timeout 5 秒）一次都没有报 database is locked
    expect(writes.failed).toBe(0);
    expect(writes.ok).toBeGreaterThan(0);
    // 全文索引跟着删干净：删掉的帧的文字查不到，别的帧的照旧查得到
    expect(count("SELECT count(*) AS n FROM screenshots_fts WHERE screenshots_fts MATCH 'chromepagemarker'")).toBe(0);
    expect(count("SELECT count(*) AS n FROM screenshots_fts WHERE screenshots_fts MATCH 'editorpagemarker'")).toBe(FRAMES - FRAMES / 3);
  }, 300_000);
});
