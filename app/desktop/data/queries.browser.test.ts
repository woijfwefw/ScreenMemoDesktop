/**
 * 浏览器记录的只读查询：browser_sources（设置里每个浏览器的连接状态）与 browser_events_stats（「共 N 条」、删除前的条数）。
 * 临时数据目录里的新库，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { browserEventScope, queryCommands } from "./queries.js";

const NOW = new Date(2026, 10, 14, 12, 0, 0).getTime();
const MIN = 60_000;

/** 跑 action，记下期间 prepare 过的每条 SQL */
function recordPrepared<T>(action: () => T): { result: T; statements: string[] } {
  const statements: string[] = [];
  const original = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    statements.push(sql);
    return original.call(this, sql);
  });
  try {
    return { result: action(), statements };
  } finally {
    spy.mockRestore();
  }
}

/** 这条 SQL 的查询计划里整表扫描 browser_events 的步骤（参数一律当 NULL） */
function fullScans(sql: string): string[] {
  if (!/^\s*SELECT/i.test(sql)) return [];
  const db = openDatabase();
  try {
    return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
      .map((row) => String(row.detail))
      .filter((detail) => /^SCAN browser_events\b/.test(detail));
  } finally {
    db.close();
  }
}

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-q-browser-"));
  const db = openDatabase();
  const insert = db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, url, domain, title, detail_json)
    VALUES (?, ?, 'd1', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const add = (ts: number, source: string, browser: string | null, kind: string, page: [string, string, string] | null = null, detail: object | null = null, received = ts) =>
    insert.run(ts, received, source, `${source}-session`, browser, kind, page?.[0] ?? null, page?.[1] ?? null, page?.[2] ?? null, detail ? JSON.stringify(detail) : null);

  // Chrome：一次旧的 hello、一次新的 hello（版本更新过），之后 checkpoint 当心跳
  add(NOW - 300 * MIN, "profile-a", "chrome", "hello", null, { protocol: 1, browserVersion: "156.0", extensionVersion: "0.0.9" });
  add(NOW - 60 * MIN, "profile-a", "chrome", "hello", null, { protocol: 1, browserVersion: "157.0", extensionVersion: "0.1.0", incognitoAllowed: true });
  add(NOW - 30 * MIN, "profile-a", "chrome", "tab_activated", ["https://github.com/a", "github.com", "A"]);
  add(NOW - 20 * MIN, "profile-a", "chrome", "checkpoint", ["https://gist.github.com/b", "gist.github.com", "B"]);
  add(NOW - 10 * MIN, "profile-a", "chrome", "download", ["https://cdn.example/x.zip", "cdn.example", "x.zip"], { id: 1, referrerDomain: "github.com" });
  add(NOW - 2 * MIN, "profile-a", "chrome", "checkpoint", ["https://notgithub.com/", "notgithub.com", "C"], null, NOW - 2 * MIN + 400);
  // Edge：连过，后来断开
  add(NOW - 50 * MIN, "profile-b", "edge", "hello", null, { protocol: 1, browserVersion: "157.0", extensionVersion: "0.1.0" });
  add(NOW - 40 * MIN, "profile-b", "edge", "disconnect");
  // 手动冒烟测试留下的匿名来源，没有浏览器名
  add(NOW - 100 * MIN, "anon-1234", null, "hello");
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("browser_sources", () => {
  it("每个来源一行：最近一次 hello 的版本、最近一行的收到时间和类型、行数；最近活动的在前", () => {
    const rows = queryCommands.browser_sources({});
    expect(rows.map((r: { source: string }) => r.source)).toEqual(["profile-a", "profile-b", "anon-1234"]);
    expect(rows[0]).toEqual({
      source: "profile-a",
      browser: "chrome",
      browserVersion: "157.0",
      extensionVersion: "0.1.0",
      incognitoAllowed: true,
      guardOnly: false,
      lastReceivedAt: NOW - 2 * MIN + 400,
      lastKind: "checkpoint",
      rows: 6,
      protocol: 1,
      deviceId: "d1",
      kinds: { hello: 2, tab_activated: 1, checkpoint: 2, download: 1 },
    });
    expect(rows[1]).toMatchObject({ browser: "edge", lastKind: "disconnect", incognitoAllowed: null, rows: 2 });
    expect(rows[2]).toMatchObject({ browser: null, browserVersion: null, extensionVersion: null, lastKind: "hello", rows: 1 });
  });

  it("设置页每 5 秒轮询一次：之后的轮询只读新行（按主键往后读），不再整表 GROUP BY；新行照样算进去", () => {
    queryCommands.browser_sources({});
    const { result: rows, statements } = recordPrepared(() => {
      const db = openDatabase();
      try {
        db.prepare(`INSERT INTO browser_events (ts, received_at, device_id, source, session_id, browser, kind)
          VALUES (?, ?, 'd1', 'profile-b', 'profile-b-session-2', 'edge', 'hello')`).run(NOW - 400 * MIN, NOW - MIN);
      } finally {
        db.close();
      }
      return queryCommands.browser_sources({});
    });
    expect(rows.map((r: { source: string }) => r.source)).toEqual(["profile-b", "profile-a", "anon-1234"]);
    expect(rows[0]).toMatchObject({ lastKind: "hello", rows: 3, kinds: { hello: 2, disconnect: 1 }, lastReceivedAt: NOW - MIN });
    expect(rows[1]).toMatchObject({ rows: 6, kinds: { hello: 2, tab_activated: 1, checkpoint: 2, download: 1 } });
    const scans = statements.filter((sql) => /browser_events/.test(sql)).flatMap((sql) => fullScans(sql));
    expect(scans).toEqual([]);
  });

  it("guardOnly：最近一次 hello 带 guardOnly（宿主说不准这个浏览器是不是「记录范围」里排除的那个，只写守卫要用的行）；之后换回正常记录的会话就是 false", () => {
    const db = openDatabase();
    const hello = (at: number, session: string, detail: object) => db.prepare(`INSERT INTO browser_events
      (ts, received_at, device_id, source, session_id, browser, kind, detail_json) VALUES (?, ?, 'd1', 'profile-g', ?, 'chromium', 'hello', ?)`)
      .run(at, at, session, JSON.stringify(detail));
    const row = () => queryCommands.browser_sources({}).find((r: { source: string }) => r.source === "profile-g");
    try {
      hello(NOW - 5 * MIN, "g-1", { protocol: 1, extensionVersion: "0.2.1", guardOnly: true });
      expect(row()).toMatchObject({ browser: "chromium", guardOnly: true });
      hello(NOW - 4 * MIN, "g-2", { protocol: 1, extensionVersion: "0.2.1" });
      expect(row()).toMatchObject({ guardOnly: false });
    } finally {
      // 不影响下面按条数断言的 browser_events_stats（删过行，下一次 browser_sources 整表重算）
      db.prepare("DELETE FROM browser_events WHERE source = 'profile-g'").run();
      db.close();
    }
  });
});

describe("browser_events_stats", () => {
  it("不带参数：全部条数、最早 / 最晚时间和按类型的条数（诊断里的 events by kind）", () => {
    expect(queryCommands.browser_events_stats({})).toEqual({
      count: 10, earliest: NOW - 400 * MIN, latest: NOW - 2 * MIN,
      byKind: { hello: 5, tab_activated: 1, checkpoint: 2, download: 1, disconnect: 1 },
    });
  });

  it("带范围时 byKind 也只数这个范围", () => {
    expect(queryCommands.browser_events_stats({ from: NOW - 30 * MIN, to: NOW - 10 * MIN })).toEqual({
      count: 3, earliest: NOW - 30 * MIN, latest: NOW - 10 * MIN, byKind: { tab_activated: 1, checkpoint: 1, download: 1 },
    });
  });

  it("按网站：含子域名和来源是它的下载，不含只是名字相近的网站；网址、Unicode 写法都行", () => {
    expect(queryCommands.browser_events_stats({ domain: "https://www.github.com/x" }).count).toBe(3);
    expect(queryCommands.browser_events_stats({ domain: "例子.测试" }).count).toBe(0);
  });

  it("按时间：含两端，只给一端也行", () => {
    expect(queryCommands.browser_events_stats({ from: NOW - 30 * MIN, to: NOW - 10 * MIN }).count).toBe(3);
    expect(queryCommands.browser_events_stats({ from: NOW - 30 * MIN }).count).toBe(4);
  });

  it("空库", () => {
    expect(queryCommands.browser_events_stats({ from: NOW + MIN })).toEqual({ count: 0, earliest: null, latest: null, byKind: {} });
  });
});

describe("browserEventScope", () => {
  it("什么都没给是 null；不是网站的输入报错", () => {
    expect(browserEventScope({})).toBeNull();
    expect(() => browserEventScope({ domain: "not a site" })).toThrow();
    expect(browserEventScope({ all: true })).toEqual({ sql: "1 = 1", params: [] });
  });
});
