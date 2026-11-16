/**
 * 删浏览器记录（deleteBrowserEventsKeepingExclusions）在大库上的工作量和写锁：
 *   - 删前找「删了就认不出是排除网站」的帧，只看敏感事件（排除 / 命中清单 / 无痕）附近的帧，删一个没排除的网站、
 *     清单里的网站很少去时，不再把整段历史的帧对齐两遍（数据 worker 是串行的，以前会被占住十几秒）；
 *     后台窗口里一直开着排除网站或无痕页（每 5 分钟的 checkpoint 都报一遍）也一样，只有切到那个窗口附近才算；
 *   - 删行分批、按明确的 id 删、批与批之间让出写锁：同时写库的连接（引擎、宿主）不会等到 busy_timeout 报 database is locked，
 *     要删的几十行稀疏地散在上百万行里时，也不会有一条 DELETE 持着写锁扫整张表。
 * 临时数据目录里的合成库，不碰真实数据；不加载 sharp。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
const aligned = vi.hoisted(() => ({ frames: 0 }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));
// 数一数对齐了多少帧次（数据层所有对齐都走 alignFrames；判断能不能发给 AI、删记录 / 删帧时走 alignFramesGuarded）
vi.mock("../shared/browser-align.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/browser-align.js")>();
  return {
    ...actual,
    alignFrames: (...args: Parameters<typeof actual.alignFrames>) => {
      aligned.frames += args[0].length;
      return actual.alignFrames(...args);
    },
    alignFramesGuarded: (...args: Parameters<typeof actual.alignFramesGuarded>) => {
      aligned.frames += args[0].length;
      return actual.alignFramesGuarded(...args);
    },
  };
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { StatementSync, type DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { mediaCommands } from "./media.js";
import { browserEventScope } from "./queries.js";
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
/**
 * 后台一直开着两个窗口：窗口 2 停在排除的网站上、窗口 3 是无痕窗口。扩展每 5 分钟的 checkpoint 把它们也报一遍
 * （excluded / incognito、focused = 0、没有标题）。只有两次切过去：第 FOCUS_INCOGNITO_DAY 天切到无痕窗口（window_focus 带着标签），
 * 第 FOCUS_EXCLUDED_DAY 天切到窗口 2（window_focus 查不到标签，只带 windowId），各看了 2 分钟；这些帧（标题只是浏览器名，按焦点认）
 */
const backgroundFocusFrames: number[] = [];
const FOCUS_INCOGNITO_DAY = 7;
const FOCUS_EXCLUDED_DAY = 12;
let browserFrameCount = 0;
/** 删记录前算排除的全部浏览器帧（升序） */
const excludedFrames = () => [...bankFrames, ...backgroundFocusFrames].sort((a, b) => a - b);

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-exclusions-perf-"));
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    // 合成数据只读不删帧：去掉全文索引的触发器，插得快一些（之后 openDatabase 会把它建回来）
    db.exec("DROP TRIGGER IF EXISTS screenshots_ai");
    const event = db.prepare(`INSERT INTO browser_events
      (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title)
      VALUES (?, ?, 'd1', 'src', ?, 'chrome', ?, 1, ?, 1, ?, ?, ?)`);
    /** 后台窗口 / 切换焦点的行（和宿主写的一样：排除、无痕的行没有网址、域名、标题） */
    const raw = db.prepare(`INSERT INTO browser_events
      (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, excluded, incognito)
      VALUES (?, ?, 'd1', 'src', ?, 'chrome', ?, ?, ?, ?, ?, ?)`);
    const frame = db.prepare(`INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id, window_title)
      VALUES ('d1', ?, ?, ?, ?, ?)`);
    const page = (domain: string) => ({ url: `https://${domain}/page`, domain, title: domain.split(".")[0] });
    let n = 0;
    db.exec("BEGIN");
    for (let day = 0; day < DAYS; day++) {
      const session = `s${day}`;
      event.run(at(day, 8, 59), at(day, 8, 59), session, "hello", null, null, null, null);
      const bankFrom = day === 0 ? at(day, 10, 0) : day === DAYS - 1 ? at(day, 15, 0) : Infinity;
      // 切到后台窗口的 2 分钟：11:01 切过去，11:03 切回窗口 1（这段时间里窗口 1 没有别的事件）
      const awayWindow = day === FOCUS_INCOGNITO_DAY ? 3 : day === FOCUS_EXCLUDED_DAY ? 2 : null;
      const awayFrom = awayWindow === null ? Infinity : at(day, 11, 1);
      const away = (ts: number) => ts >= awayFrom && ts < awayFrom + 2 * MIN;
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
      let wentAway = false;
      let cameBack = false;
      for (let s = 0; s < 8 * 3600; s += 30) {
        const ts = at(day, 9, 0, s);
        while (next < kept.length && kept[next].ts <= ts) {
          const e = kept[next++];
          event.run(e.ts, e.ts, session, e.kind, e.tab, e.p.url, e.p.domain, e.p.title);
          current = e.p;
          tab = e.tab;
        }
        if (!wentAway && awayFrom <= ts) {
          wentAway = true;
          if (awayWindow === 3) raw.run(awayFrom, awayFrom, session, "window_focus", 3, 8, 1, 0, 1);
          else raw.run(awayFrom, awayFrom, session, "window_focus", 2, null, 1, 0, 0);
        }
        if (!cameBack && awayFrom + 2 * MIN <= ts) {
          cameBack = true;
          event.run(awayFrom + 2 * MIN, awayFrom + 2 * MIN, session, "window_focus", tab, current.url, current.domain, current.title);
        }
        if (s % 300 === 0) {
          event.run(ts + 1, ts + 1, session, "checkpoint", tab, current.url, current.domain, current.title);
          raw.run(ts + 1, ts + 1, session, "checkpoint", 2, 9, 0, 1, 0);
          raw.run(ts + 1, ts + 1, session, "checkpoint", 3, 8, 0, 0, 1);
        }
        n += 1;
        const title = away(ts) ? "Google Chrome" : `${current.title} - Google Chrome`;
        const id = Number(frame.run(ts, `f/${n}.webp`, `h${n}`, "chrome.exe", title).lastInsertRowid);
        browserFrameCount += 1;
        if (away(ts)) backgroundFocusFrames.push(id);
        else if (current.domain === "bank.example") bankFrames.push(id);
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

/** 删记录时对齐的帧次上限：两次去排除网站、两次切到后台窗口，每次前后各几十分钟（以前是 DAYS × 960 起） */
const ALIGNED_MAX = 1000;

describe("删浏览器记录前找要记下的帧：只看敏感事件附近", () => {
  it("合成库：一个月、每天八小时的浏览器帧，只有两次去了排除的网站，后台一直开着排除网站和无痕窗口、只切过去两次", () => {
    expect(browserFrameCount).toBe(DAYS * 960);
    expect(bankFrames.length).toBe(40);
    expect(backgroundFocusFrames.length).toBe(8);
    expect(eventCount()).toBeGreaterThan(DAYS * 200);
    // 后台窗口每 5 分钟一行 excluded、一行 incognito（focused = 0、没有标题）
    expect(withDb((db) => Number(db.prepare("SELECT count(*) AS n FROM browser_events WHERE excluded <> 0").get()!.n))).toBeGreaterThan(DAYS * 90);
    // 后台窗口切到前台的那几帧按焦点认得出来
    config({ excluded_domains: ["bank.example"] });
    expect(segmentCommands.segment_browser_context({ frameIds: backgroundFocusFrames }).excludedFrameIds).toEqual(backgroundFocusFrames);
  });

  it("查后台窗口附近有没有过焦点，走的是只收有焦点的行的部分索引（不按时间扫整段）", () => {
    const plan = withDb((db) => db.prepare(`EXPLAIN QUERY PLAN SELECT ts FROM browser_events
      WHERE session_id = ? AND window_id = ? AND ts >= ? AND ts <= ? AND (focused <> 0 OR kind = 'window_focus') ORDER BY ts`)
      .all("s1", 2, 0, 1).map((row) => String(row.detail)).join("\n"));
    expect(plan).toContain("idx_browser_events_focus");
  });

  it("清单是空的：后台窗口里的排除 / 无痕行只在切过去的那两天附近才算，删别的日子的记录一帧都不对齐", () => {
    config({});
    aligned.frames = 0;
    expect(mediaCommands.delete_browser_events({ from: at(3, 9, 0), to: at(3, 9, 30) }).deleted).toBeGreaterThan(0);
    expect(aligned.frames).toBe(0);
    expect(tombstones()).toEqual([]);
  });

  it("删一个没排除、天天都去的网站：只对齐去排除网站、切到后台窗口前后的帧，什么都不用记", () => {
    config({ excluded_domains: ["bank.example"] });
    expect(segmentCommands.segment_browser_context({ frameIds: excludedFrames() }).excludedFrameIds).toEqual(excludedFrames());
    aligned.frames = 0;
    const started = performance.now();
    expect(mediaCommands.delete_browser_events({ domain: "docs.example" }).deleted).toBeGreaterThan(DAYS * 50);
    const took = performance.now() - started;
    // 以前每一块都对齐两遍：DAYS × 960 × 2 帧次（后台窗口每 5 分钟的 checkpoint 让每一块都成了候选）
    expect(aligned.frames).toBeLessThan(ALIGNED_MAX);
    expect(tombstones()).toEqual([]);
    expect(segmentCommands.segment_browser_context({ frameIds: excludedFrames() }).excludedFrameIds).toEqual(excludedFrames());
    expect(took).toBeLessThan(10_000);
  });

  it("全部清除：只对齐敏感事件附近的帧（删完一条不剩，不用再对齐第二遍），记下的正好是去排除网站、切到后台窗口时的帧", () => {
    config({ excluded_domains: ["bank.example"] });
    aligned.frames = 0;
    mediaCommands.delete_browser_events({ all: true });
    expect(eventCount()).toBe(0);
    expect(aligned.frames).toBeLessThan(ALIGNED_MAX);
    expect(tombstones()).toEqual(excludedFrames());
    expect(segmentCommands.segment_browser_context({ frameIds: excludedFrames() }).excludedFrameIds).toEqual(excludedFrames());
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

/** 一边让另一个线程隔 40 ms 写一次库，一边执行 action；返回那个连接的成功 / 失败次数和最长一次等了多久 */
async function whileWriting<T>(action: () => T): Promise<{ value: T; ok: number; failed: number; maxWait: number }> {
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
    value = action();
  } finally {
    Atomics.store(new Int32Array(stop), 0, 1);
  }
  const result = await done;
  return { value, ok: result.ok, failed: result.failed, maxWait: result.maxWait };
}

describe("删大量记录时分批让出写锁", () => {
  it("十几万行一起删：同时写库的连接一次都没有等到超时", async () => {
    config({});
    const rows = 150_000;
    withDb((db) => {
      const event = db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, tab_id, url, domain, title)
        VALUES (?, ?, 'd1', 'bulk', 'b1', 'chrome', 'tab_updated', ?, ?, ?, ?)`);
      db.exec("BEGIN");
      for (let i = 0; i < rows; i++) {
        const domain = `site${i % 300}.example`;
        event.run(at(1, 0, 0, i), at(1, 0, 0, i), i % 40, `https://${domain}/path/${i}?ref=x`, domain, `Page ${i} on ${domain}`);
      }
      db.exec("COMMIT");
    });
    const result = await whileWriting(() => mediaCommands.delete_browser_events({ all: true }).deleted);
    expect(result.value).toBe(rows);
    expect(eventCount()).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.ok).toBeGreaterThan(0);
    expect(result.maxWait).toBeLessThan(1000);
  }, 180_000);

  it("按网站删一个很少去的网站（几十行稀疏地散在上百万行里）：每条 DELETE 只碰要删的行，不会持着写锁扫整张表", async () => {
    config({});
    const rows = 1_000_000;
    const every = 20_000;
    withDb((db) => {
      // 一条语句在 SQLite 里生成，插得快；rare.example 每 every 行一行，散在整张表里。偶尔一条下载（来源网站在 detail_json 里）
      db.exec("PRAGMA cache_size = -262144");
      db.prepare(`WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < ?)
        INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, url, domain, title, detail_json)
        SELECT ? + i * 500, ? + i * 500, 'd1', 'sparse', 'sp1', 'chrome', CASE WHEN i % 500 = 3 THEN 'download' ELSE 'tab_updated' END, 1, i % 40,
          CASE WHEN i % ? = 7 THEN 'https://rare.example/p' ELSE 'https://site' || (i % 300) || '.example/path/' || i END,
          CASE WHEN i % ? = 7 THEN 'rare.example' ELSE 'site' || (i % 300) || '.example' END,
          'Page ' || i,
          CASE WHEN i % 500 = 3 THEN '{"id":' || i || ',"referrerDomain":"site' || (i % 300) || '.example"}' END
        FROM c`).run(rows - 1, at(2, 0, 0), at(2, 0, 0), every, every);
    });
    expect(eventCount()).toBe(rows);
    // 每条 DELETE FROM browser_events 跑了多久（这段时间里它持着写锁）
    const deleteMs: number[] = [];
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (this: StatementSync, ...args: Parameters<typeof run>) {
      if (!/^\s*DELETE FROM browser_events\b/.test(this.sourceSQL)) return run.apply(this, args);
      const began = performance.now();
      try {
        return run.apply(this, args);
      } finally {
        deleteMs.push(performance.now() - began);
      }
    };
    let result: Awaited<ReturnType<typeof whileWriting<number>>>;
    try {
      result = await whileWriting(() => mediaCommands.delete_browser_events({ domain: "rare.example" }).deleted);
    } finally {
      StatementSync.prototype.run = run;
    }
    expect(result.value).toBe(rows / every);
    expect(eventCount()).toBe(rows - rows / every);
    expect(result.failed).toBe(0);
    expect(result.ok).toBeGreaterThan(0);
    expect(result.maxWait).toBeLessThan(1000);
    // 同样的条件把整张表扫一遍要多久（同一台机器、同样的负载下量，和机器快慢无关）
    const scope = browserEventScope({ domain: "rare.example" })!;
    const scanMs = withDb((db) => {
      const began = performance.now();
      db.prepare(`SELECT count(*) AS n FROM browser_events WHERE ${scope.sql}`).get(...scope.params);
      return performance.now() - began;
    });
    // 以前第一批的 id 就横跨整张表：一条 DELETE 在写锁下把上百万行逐行比一遍，和扫一遍整张表一样久
    expect(deleteMs.length).toBeGreaterThan(0);
    expect(Math.max(...deleteMs) * 5).toBeLessThan(scanMs);
  }, 240_000);
});
