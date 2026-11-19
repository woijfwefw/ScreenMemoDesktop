/**
 * storage_overview：存储页的帧统计。用临时数据目录里的新库（不碰真实的 %APPDATA%）。
 * 核对：合计（已压缩 / 收藏 / 最早最近 / 今天）、按天（全部历史，含已压缩 / 收藏的拆分）、按应用（按字节降序）、
 * 近 90 天按应用按天、星期 × 小时（本地时间）、空库。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { storageCommands } from "./storage.js";

const T = (m: number, d: number, h: number, min = 0) => new Date(2026, m - 1, d, h, min).getTime();
const NOW = T(11, 19, 14, 26);

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-storage-test-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  const shot = db.prepare(`
    INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, file_size, starred, history_compressed)
    VALUES (?, 'd1', ?, ?, ?, ?, ?, ?, ?)
  `);
  let id = 1;
  const add = (at: number, app: string | null, size: number, starred = 0, compressed = 0) => {
    shot.run(id, at, `screenshots/${id}.webp`, `h${id}`, app, size, starred, compressed);
    id += 1;
  };
  // 半年前（周一 2026-05-18）：两帧已压缩、两帧收藏
  add(T(5, 18, 9), "chrome.exe", 100, 0, 1);
  add(T(5, 18, 10), "chrome.exe", 120, 1, 1);
  add(T(5, 18, 23), "code.exe", 300, 1);
  // 昨天（周三 11-18）
  add(T(11, 18, 9), "chrome.exe", 400);
  add(T(11, 18, 9, 30), "figma.exe", 900);
  // 今天（周四 11-19）
  add(T(11, 19, 8), "figma.exe", 1000);
  add(T(11, 19, 14), null, 50);
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着：临时目录系统会清 */
  }
});

const overview = (args: Record<string, unknown> = {}) => storageCommands.storage_overview({ now: NOW, ...args }) as any;

describe("storage_overview", () => {
  it("合计、已压缩、收藏、最早 / 最近、今天", () => {
    const { frames, generatedAt } = overview();
    expect(generatedAt).toBe(NOW);
    expect(frames).toEqual({
      count: 7,
      bytes: 2870,
      compressedCount: 2,
      compressedBytes: 220,
      starredCount: 2,
      starredBytes: 420,
      first: T(5, 18, 9),
      last: T(11, 19, 14),
      today: 2,
    });
  });

  it("按天覆盖全部历史（不止 30 天），旧 → 新，带已压缩 / 收藏的拆分", () => {
    expect(overview().days).toEqual([
      { day: "2026-05-18", count: 3, bytes: 520, compressedCount: 2, compressedBytes: 220, starredCount: 2, starredBytes: 420 },
      { day: "2026-11-18", count: 2, bytes: 1300, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 },
      { day: "2026-11-19", count: 2, bytes: 1050, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 },
    ]);
  });

  it("按应用按字节降序；没有应用的帧记作空字符串", () => {
    const { apps } = overview();
    expect(apps.map((a: any) => [a.appId, a.count, a.bytes])).toEqual([
      ["figma.exe", 2, 1900],
      ["chrome.exe", 3, 620],
      ["code.exe", 1, 300],
      ["", 1, 50],
    ]);
    expect(apps[1]).toMatchObject({ first: T(5, 18, 9), last: T(11, 18, 9) });
  });

  it("按应用按天默认只要最近 90 天；appDaysSince 可以改", () => {
    const rows = (r: any[]) => r.map((x) => `${x.appId}@${x.day}=${x.bytes}`).sort();
    expect(rows(overview().appDays)).toEqual([
      "@2026-11-19=50",
      "chrome.exe@2026-11-18=400",
      "figma.exe@2026-11-18=900",
      "figma.exe@2026-11-19=1000",
    ]);
    expect(overview({ appDaysSince: T(11, 19, 0) }).appDays).toHaveLength(2);
    expect(overview({ appDaysSince: 0 }).appDays).toHaveLength(6);
  });

  it("星期 × 小时用本地时间（0 = 周日）", () => {
    const { hours } = overview();
    const at = (w: number, h: number) => hours.find((r: any) => r.weekday === w && r.hour === h);
    expect(at(1, 9)).toEqual({ weekday: 1, hour: 9, count: 1, bytes: 100 });
    expect(at(1, 23)).toEqual({ weekday: 1, hour: 23, count: 1, bytes: 300 });
    expect(at(3, 9)).toEqual({ weekday: 3, hour: 9, count: 2, bytes: 1300 });
    expect(at(4, 8)).toEqual({ weekday: 4, hour: 8, count: 1, bytes: 1000 });
    expect(hours.reduce((s: number, r: any) => s + r.count, 0)).toBe(7);
  });

  it("空库：合计为 0，最早 / 最近为 null，列表为空", () => {
    const fresh = mkdtempSync(join(tmpdir(), "sm-storage-empty-"));
    const prev = tmp.dir;
    tmp.dir = fresh;
    try {
      const empty = storageCommands.storage_overview({ now: NOW }) as any;
      expect(empty.frames).toEqual({
        count: 0, bytes: 0, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, first: null, last: null, today: 0,
      });
      expect(empty.days).toEqual([]);
      expect(empty.apps).toEqual([]);
      expect(empty.appDays).toEqual([]);
      expect(empty.hours).toEqual([]);
    } finally {
      tmp.dir = prev;
      try {
        rmSync(fresh, { recursive: true, force: true });
      } catch {
        /* 同上 */
      }
    }
  });
});
