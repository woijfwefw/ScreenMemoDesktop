/**
 * 数据 worker 的常驻连接（data/connection.ts）：只开一次库、只迁移一次；换数据目录拿新连接；
 * 命令不会把事务留在常驻连接上；别的连接（引擎）写的帧下一条命令就看得到。
 * 用临时数据目录（SCREENMEMO_DATA_DIR），不碰真实的 %APPDATA%。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ paths: [] as string[] }));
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
import { closeSharedConnection, enableSharedConnection, sharedConnectionPath, withDatabase } from "./connection.js";
import { queryCommands } from "./queries.js";

const savedDataDir = process.env.SCREENMEMO_DATA_DIR;
const dirs: string[] = [];

function freshDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sm-conn-test-"));
  dirs.push(dir);
  process.env.SCREENMEMO_DATA_DIR = dir;
  return dir;
}

/** 像引擎那样另开一条连接写一帧 */
function engineWrites(dir: string, id: number, capturedAt: number) {
  const db = new DatabaseSync(join(dir, "screenmemo.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    db.prepare(
      "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, file_size) VALUES (?, 'd1', ?, ?, ?, 'a.exe', 10)",
    ).run(id, capturedAt, `f/${id}.webp`, `h${id}`);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  opened.paths.length = 0;
});

afterEach(() => {
  enableSharedConnection(false);
});

afterAll(() => {
  closeSharedConnection();
  if (savedDataDir === undefined) delete process.env.SCREENMEMO_DATA_DIR;
  else process.env.SCREENMEMO_DATA_DIR = savedDataDir;
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 上库文件可能还被占着：临时目录系统会清 */
    }
  }
});

describe("常驻连接", () => {
  it("开了常驻：多条命令只开一次库（只迁移一次）", () => {
    const dir = freshDataDir();
    enableSharedConnection();
    for (let i = 0; i < 20; i += 1) {
      queryCommands.home_stats();
      queryCommands.day_frames({ day: "2026-11-20", all: true, regions: false });
    }
    expect(opened.paths).toEqual([join(dir, "screenmemo.db")]);
    expect(sharedConnectionPath()).toBe(join(dir, "screenmemo.db"));
  });

  it("没开常驻（测试直接调命令、主进程里调）：跟原来一样每次开、用完关", () => {
    freshDataDir();
    queryCommands.home_stats();
    queryCommands.home_stats();
    expect(opened.paths).toHaveLength(2);
    expect(sharedConnectionPath()).toBeNull();
  });

  it("SCREENMEMO_DATA_DIR 换了：关掉旧的、对新目录开新连接；换回去再开", () => {
    const a = freshDataDir();
    enableSharedConnection();
    expect(queryCommands.home_stats().totalCount).toBe(0);
    engineWrites(a, 1, Date.now());
    expect(queryCommands.home_stats().totalCount).toBe(1);
    const b = freshDataDir();
    expect(queryCommands.home_stats().totalCount).toBe(0);
    expect(sharedConnectionPath()).toBe(join(b, "screenmemo.db"));
    process.env.SCREENMEMO_DATA_DIR = a;
    expect(queryCommands.home_stats().totalCount).toBe(1);
    expect(opened.paths).toEqual([join(a, "screenmemo.db"), join(b, "screenmemo.db"), join(a, "screenmemo.db")]);
  });

  it("别的连接（引擎）写的帧，下一条命令就看得到（常驻连接不留旧快照）", () => {
    const dir = freshDataDir();
    enableSharedConnection();
    const day = new Date(2026, 10, 20, 9, 0).getTime();
    expect(queryCommands.day_frames({ day: "2026-11-20", all: true })).toEqual([]);
    engineWrites(dir, 1, day);
    expect(queryCommands.day_frames({ day: "2026-11-20", all: true }).map((f: { id: number }) => f.id)).toEqual([1]);
    engineWrites(dir, 2, day + 5000);
    expect(queryCommands.home_stats().totalCount).toBe(2);
    expect(opened.paths).toHaveLength(1);
  });

  it("命令把事务留在连接上（出错没收尾）：收尾时回滚，之后的命令不受影响", () => {
    const dir = freshDataDir();
    enableSharedConnection();
    expect(() =>
      withDatabase((db) => {
        db.exec("BEGIN IMMEDIATE");
        db.exec("INSERT INTO devices (id, name, platform) VALUES ('x', 'x', 'x')");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    withDatabase((db) => {
      db.exec("BEGIN");
      db.prepare("SELECT count(*) FROM screenshots").get();
      // 忘了 COMMIT
    });
    expect(withDatabase((db) => db.isTransaction)).toBe(false);
    expect(withDatabase((db) => db.prepare("SELECT count(*) AS n FROM devices WHERE id = 'x'").get()!.n)).toBe(0);
    // 写锁也放掉了：别的连接马上能写
    engineWrites(dir, 7, Date.now());
    expect(queryCommands.home_stats().totalCount).toBe(1);
    expect(opened.paths).toHaveLength(1);
  });

  it("嵌套的 withDatabase 用同一条连接，里层收尾不会回滚外层的事务", () => {
    freshDataDir();
    enableSharedConnection();
    const count = withDatabase((outer) => {
      outer.exec("BEGIN IMMEDIATE");
      outer.exec("INSERT INTO devices (id, name, platform) VALUES ('n', 'n', 'n')");
      const inner = withDatabase((db) => {
        expect(db).toBe(outer);
        return Number(db.prepare("SELECT count(*) AS n FROM devices").get()!.n);
      });
      expect(outer.isTransaction).toBe(true);
      outer.exec("COMMIT");
      return inner;
    });
    expect(count).toBe(1);
    expect(withDatabase((db) => db.prepare("SELECT count(*) AS n FROM devices").get()!.n)).toBe(1);
  });

  it("closeSharedConnection 之后下一条命令重开；关掉常驻后回到每次开库", () => {
    freshDataDir();
    enableSharedConnection();
    queryCommands.home_stats();
    closeSharedConnection();
    expect(sharedConnectionPath()).toBeNull();
    queryCommands.home_stats();
    expect(opened.paths).toHaveLength(2);
    enableSharedConnection(false);
    expect(sharedConnectionPath()).toBeNull();
    queryCommands.home_stats();
    queryCommands.home_stats();
    expect(opened.paths).toHaveLength(4);
  });

  it.skipIf(process.platform === "win32")("库文件被删掉重建：发现文件换了就重开，不对着删掉的旧文件读", () => {
    const dir = freshDataDir();
    enableSharedConnection();
    queryCommands.home_stats();
    engineWrites(dir, 1, Date.now());
    expect(queryCommands.home_stats().totalCount).toBe(1);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `screenmemo.db${suffix}`), { force: true });
    openDatabase(join(dir, "screenmemo.db")).close();
    expect(queryCommands.home_stats().totalCount).toBe(0);
  });
});
