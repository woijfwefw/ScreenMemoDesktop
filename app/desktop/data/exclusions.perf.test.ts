/**
 * 删浏览器记录（deleteBrowserEventsKeepingExclusions）在大库上的工作量和写锁：
 *   - 删前找「删了就认不出是排除网站」的帧，只看敏感事件（排除 / 命中清单 / 无痕）附近的帧，删一个没排除的网站、
 *     清单里的网站很少去时，不再把整段历史的帧对齐两遍（数据 worker 是串行的，以前会被占住十几秒）；
 *   - 删行分批、批与批之间让出写锁：同时写库的连接（引擎、宿主）不会等到 busy_timeout 报 database is locked。
 * 临时数据目录里的合成库，不碰真实数据；不加载 sharp。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
const aligned = vi.hoisted(() => ({ frames: 0 }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));
// 数一数对齐了多少帧次（数据层所有对齐都走 alignFrames）
vi.mock("../shared/browser-align.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/browser-align.js")>();
  return {
    ...actual,
    alignFrames: (...args: Parameters<typeof actual.alignFrames>) => {
      aligned.frames += args[0].length;
      return actual.alignFrames(...args);
    },
  };
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { mediaCommands } from "./media.js";
import { segmentCommands } from "./segments.js";

const DAY = 86_400_000;
const MIN = 60_000;
const DAYS = 30;
/** 三十天前的本地零点起（离历史过期的截止时间很远） */
const BASE = (() => {
  const d = new Date(Date.now() - (DAYS + 5) * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const at = (day: number, h: number, m: number, s = 0) => BASE + day * DAY + h * 3600_000 + m * MIN + s * 1000;

const config = (value: Record<string, unknown>) => writeFileSync(join(tmp.dir, "config.json"), JSON.stringify(value));
const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};
const tombstones = () => withDb((db) => db.prepare("SELECT screenshot_id FROM browser_frame_exclusions ORDER BY screenshot_id").all()
  .map((row) => Number(row.screenshot_id)));
const eventCount = () => withDb((db) => Number(db.prepare("SELECT count(*) AS n FROM browser_events").get()!.n));

/** 两次去 bank.example（第 0 天和最后一天），每次 10 分钟；这些帧的 id */
const bankFrames: number[] = [];
let browserFrameCount = 0;

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-exclusions-perf-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    // 合成数据只读不删帧：去掉全文索引的触发器，插得快一些（之后 openDatabase 会把它建回来）
    db.exec("DROP TRIGGER IF EXISTS screenshots_ai");
    const event = db.prepare(`INSERT INTO browser_events
      (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title)
      VALUES (?, ?, 'd1', 'src', ?, 'chrome', ?, 1, ?, 1, ?, ?, ?)`);
    const frame = db.prepare(`INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id, window_title)
      VALUES ('d1', ?, ?, ?, ?, ?)`);
    const page = (domain: string) => ({ url: `https://${domain}/page`, domain, title: domain.split(".")[0] });
    let n = 0;
    db.exec("BEGIN");
    for (let day = 0; day < DAYS; day++) {
      const session = `s${day}`;
      event.run(at(day, 8, 59), at(day, 8, 59), session, "hello", null, null, null, null);
      const bankFrom = day === 0 ? at(day, 10, 0) : day === DAYS - 1 ? at(day, 15, 0) : Infinity;
      // 每 4 分钟在 news / docs 之间切一次；每 5 分钟一次 checkpoint 重报前台标签
      let current = page("news.example");
      const timeline: { ts: number; kind: string; tab: number; p: ReturnType<typeof page> }[] = [];
      for (let m = 0; m < 8 * 60; m += 4) {
        const ts = at(day, 9, m);
        const p = page(m % 8 === 0 ? "news.example" : "docs.example");
        timeline.push({ ts, kind: "tab_activated", tab: m % 8 === 0 ? 1 : 2, p });
      }
      if (bankFrom !== Infinity) {
        timeline.push({ ts: bankFrom, kind: "tab_activated", tab: 3, p: page("bank.example") });
        timeline.push({ ts: bankFrom + 5 * MIN, kind: "checkpoint", tab: 3, p: page("bank.example") });
        timeline.push({ ts: bankFrom + 10 * MIN, kind: "tab_activated", tab: 1, p: page("news.example") });
      }
      timeline.sort((a, b) => a.ts - b.ts);
      // 去 bank 的 10 分钟里不切别的标签
      const inBank = (ts: number) => ts >= bankFrom && ts < bankFrom + 10 * MIN;
      const kept = timeline.filter((e) => e.p.domain === "bank.example" || !inBank(e.ts));
      let next = 0;
      let tab = 1;
      for (let s = 0; s < 8 * 3600; s += 30) {
        const ts = at(day, 9, 0, s);
        while (next < kept.length && kept[next].ts <= ts) {
          const e = kept[next++];
          event.run(e.ts, e.ts, session, e.kind, e.tab, e.p.url, e.p.domain, e.p.title);
          current = e.p;
          tab = e.tab;
        }
        if (s % 300 === 0) event.run(ts + 1, ts + 1, session, "checkpoint", tab, current.url, current.domain, current.title);
        n += 1;
        const id = Number(frame.run(ts, `f/${n}.webp`, `h${n}`, "chrome.exe", `${current.title} - Google Chrome`).lastInsertRowid);
        browserFrameCount += 1;
        if (current.domain === "bank.example") bankFrames.push(id);
        if (s % 60 === 0) {
          n += 1;
          frame.run(ts + 7000, `f/${n}.webp`, `h${n}`, "code.exe", "main.ts - Visual Studio Code");
        }
      }
    }
    db.exec("COMMIT");
  });
}, 120_000);

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("删浏览器记录前找要记下的帧：只看敏感事件附近", () => {
  it("合成库：一个月、每天八小时的浏览器帧，只有两次去了排除的网站", () => {
    expect(browserFrameCount).toBe(DAYS * 960);
    expect(bankFrames.length).toBe(40);
    expect(eventCount()).toBeGreaterThan(DAYS * 200);
  });

  it("清单是空的、也没有标了排除 / 无痕的行：一帧都不对齐", () => {
    config({});
    aligned.frames = 0;
    expect(mediaCommands.delete_browser_events({ from: at(3, 9, 0), to: at(3, 9, 30) }).deleted).toBeGreaterThan(0);
    expect(aligned.frames).toBe(0);
    expect(tombstones()).toEqual([]);
  });

  it("删一个没排除、天天都去的网站：只对齐两次去排除网站前后的帧，什么都不用记", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(segmentCommands.segment_browser_context({ frameIds: bankFrames }).excludedFrameIds).toEqual(bankFrames);
    aligned.frames = 0;
    const started = performance.now();
    expect(mediaCommands.delete_browser_events({ domain: "docs.example" }).deleted).toBeGreaterThan(DAYS * 50);
    const took = performance.now() - started;
    // 以前每一块都对齐两遍：DAYS × 960 × 2 帧次
    expect(aligned.frames).toBeLessThan(400);
    expect(tombstones()).toEqual([]);
    expect(segmentCommands.segment_browser_context({ frameIds: bankFrames }).excludedFrameIds).toEqual(bankFrames);
    expect(took).toBeLessThan(10_000);
  });

  it("全部清除：只对齐敏感事件附近的帧（删完一条不剩，不用再对齐第二遍），记下的正好是去排除网站时的帧", () => {
    config({ excluded_domains: ["bank.example"] });
    aligned.frames = 0;
    mediaCommands.delete_browser_events({ all: true });
    expect(eventCount()).toBe(0);
    expect(aligned.frames).toBeLessThan(400);
    expect(tombstones()).toEqual(bankFrames);
    expect(segmentCommands.segment_browser_context({ frameIds: bankFrames }).excludedFrameIds).toEqual(bankFrames);
  });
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

describe("删大量记录时分批让出写锁", () => {
  it("十几万行一起删：同时写库的连接一次都没有等到超时", async () => {
    config({});
    const rows = 150_000;
    withDb((db) => {
      db.exec("CREATE TABLE IF NOT EXISTS perf_probe (id INTEGER PRIMARY KEY, at INTEGER)");
      const event = db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, tab_id, url, domain, title)
        VALUES (?, ?, 'd1', 'bulk', 'b1', 'chrome', 'tab_updated', ?, ?, ?, ?)`);
      db.exec("BEGIN");
      for (let i = 0; i < rows; i++) {
        const domain = `site${i % 300}.example`;
        event.run(at(1, 0, 0, i), at(1, 0, 0, i), i % 40, `https://${domain}/path/${i}?ref=x`, domain, `Page ${i} on ${domain}`);
      }
      db.exec("COMMIT");
    });
    const stop = new SharedArrayBuffer(4);
    const writer = new Worker(WRITER, { eval: true, workerData: { path: join(tmp.dir, "screenmemo.db"), stop } });
    const ready = new Promise<void>((resolve) => writer.on("message", (m) => m.type === "ready" && resolve()));
    const done = new Promise<any>((resolve, reject) => {
      writer.on("message", (m) => m.type === "done" && resolve(m));
      writer.on("error", reject);
    });
    await ready;
    let deleted = 0;
    try {
      deleted = mediaCommands.delete_browser_events({ all: true }).deleted;
    } finally {
      Atomics.store(new Int32Array(stop), 0, 1);
    }
    const result = await done;
    expect(deleted).toBe(rows);
    expect(eventCount()).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.ok).toBeGreaterThan(0);
    expect(result.maxWait).toBeLessThan(1000);
  }, 180_000);
});
