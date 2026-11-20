/**
 * 存储页的帧统计（storage_overview，数据 worker）。数据目录里其他东西各占多少、磁盘容量在主进程量（desktop/storage-footprint.ts 的
 * storage_footprint）：那要扫几万个文件，放在这里会占着数据 worker 的命令队列好几秒（时间线、动态都得等）。
 *
 * 返回（形状见 docs/redesign/storage/README.md 的数据契约）：
 * - frames：总帧数 / 字节、已压缩的、收藏的、最早 / 最近一帧、今天的帧数；
 * - days：**全部历史**每天的帧数、字节、其中已压缩的、收藏的（本地日期，旧 → 新）；
 * - apps：每个应用的帧数、字节、首次 / 最近一帧（按字节降序）；
 * - appDays：appDaysSince 起（默认最近 90 天）每个应用每天的帧数、字节；
 * - hours：星期 × 小时的帧数、字节（0 = 周日，本地时间）。
 *
 * 全部放进同一个读事务（同一份快照）。按天 / 按应用 / 星期 × 小时都走覆盖索引 idx_screenshots_app_time
 * (app_id, captured_at, file_size)，不回表；「已压缩」按天要读 history_compressed（整表扫一遍，30 万帧约 150 ms），
 * 收藏走部分索引 idx_screenshots_starred。真实库 2 万帧 / 6 GB：热缓存约 140 ms。
 * 经 withDatabase：数据 worker 里用常驻连接；读事务在 frameStats 里开、在 frameStats 里提交，不留在连接上。
 */
import type { DatabaseSync } from "node:sqlite";
import { withDatabase } from "./connection.js";

export type StorageDay = {
  day: string;
  count: number;
  bytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
  starredBytes: number;
};

export type StorageOverview = {
  generatedAt: number;
  frames: {
    count: number;
    bytes: number;
    compressedCount: number;
    compressedBytes: number;
    starredCount: number;
    starredBytes: number;
    first: number | null;
    last: number | null;
    today: number;
  };
  days: StorageDay[];
  apps: { appId: string; count: number; bytes: number; first: number; last: number }[];
  appDays: { appId: string; day: string; count: number; bytes: number }[];
  hours: { weekday: number; hour: number; count: number; bytes: number }[];
};

const DAY_SQL = "date(captured_at/1000, 'unixepoch', 'localtime')";
const APP_DAYS_DEFAULT = 90;

function startOfDay(ms: number, minusDays = 0): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - minusDays);
  return d.getTime();
}

export function frameStats(db: DatabaseSync, now: number, appDaysSince: number): Omit<StorageOverview, "generatedAt"> {
  db.exec("BEGIN");
  try {
    const totals = db.prepare(`
      SELECT count(*) AS count, coalesce(sum(file_size), 0) AS bytes, min(captured_at) AS first, max(captured_at) AS last
      FROM screenshots INDEXED BY idx_screenshots_app_time
    `).get()!;
    const starred = db.prepare(
      "SELECT count(*) AS count, coalesce(sum(file_size), 0) AS bytes FROM screenshots WHERE starred = 1",
    ).get()!;
    const todayCount = db.prepare(
      "SELECT count(*) AS count FROM screenshots INDEXED BY idx_screenshots_app_time WHERE captured_at >= ?",
    ).get(startOfDay(now))!;

    // 每天：总量走覆盖索引；已压缩、收藏的各一条（大多数天是 0，只出现在有的那几天）
    const byDay = new Map<string, StorageDay>();
    const day = (key: string): StorageDay => {
      let row = byDay.get(key);
      if (!row) {
        row = { day: key, count: 0, bytes: 0, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 };
        byDay.set(key, row);
      }
      return row;
    };
    for (const row of db.prepare(`
      SELECT ${DAY_SQL} AS day, count(*) AS count, coalesce(sum(file_size), 0) AS bytes
      FROM screenshots INDEXED BY idx_screenshots_app_time GROUP BY day
    `).all()) {
      const d = day(String(row.day));
      d.count = Number(row.count);
      d.bytes = Number(row.bytes);
    }
    let compressedCount = 0;
    let compressedBytes = 0;
    for (const row of db.prepare(`
      SELECT ${DAY_SQL} AS day, count(*) AS count, coalesce(sum(file_size), 0) AS bytes
      FROM screenshots WHERE history_compressed = 1 GROUP BY day
    `).all()) {
      const d = day(String(row.day));
      d.compressedCount = Number(row.count);
      d.compressedBytes = Number(row.bytes);
      compressedCount += d.compressedCount;
      compressedBytes += d.compressedBytes;
    }
    for (const row of db.prepare(`
      SELECT ${DAY_SQL} AS day, count(*) AS count, coalesce(sum(file_size), 0) AS bytes
      FROM screenshots WHERE starred = 1 GROUP BY day
    `).all()) {
      const d = day(String(row.day));
      d.starredCount = Number(row.count);
      d.starredBytes = Number(row.bytes);
    }
    const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

    const apps = db.prepare(`
      SELECT coalesce(app_id, '') AS app_id, count(*) AS count, coalesce(sum(file_size), 0) AS bytes,
             min(captured_at) AS first, max(captured_at) AS last
      FROM screenshots INDEXED BY idx_screenshots_app_time GROUP BY app_id
    `).all().map((row) => ({
      appId: String(row.app_id),
      count: Number(row.count),
      bytes: Number(row.bytes),
      first: Number(row.first),
      last: Number(row.last),
    })).sort((a, b) => b.bytes - a.bytes || b.count - a.count);

    const appDays = db.prepare(`
      SELECT coalesce(app_id, '') AS app_id, ${DAY_SQL} AS day, count(*) AS count, coalesce(sum(file_size), 0) AS bytes
      FROM screenshots INDEXED BY idx_screenshots_app_time WHERE captured_at >= ? GROUP BY app_id, day
    `).all(appDaysSince).map((row) => ({
      appId: String(row.app_id),
      day: String(row.day),
      count: Number(row.count),
      bytes: Number(row.bytes),
    }));

    const hours = db.prepare(`
      SELECT CAST(strftime('%w', captured_at/1000, 'unixepoch', 'localtime') AS INTEGER) AS weekday,
             CAST(strftime('%H', captured_at/1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
             count(*) AS count, coalesce(sum(file_size), 0) AS bytes
      FROM screenshots INDEXED BY idx_screenshots_app_time GROUP BY weekday, hour
    `).all().map((row) => ({
      weekday: Number(row.weekday),
      hour: Number(row.hour),
      count: Number(row.count),
      bytes: Number(row.bytes),
    }));

    return {
      frames: {
        count: Number(totals.count),
        bytes: Number(totals.bytes),
        compressedCount,
        compressedBytes,
        starredCount: Number(starred.count),
        starredBytes: Number(starred.bytes),
        first: totals.first == null ? null : Number(totals.first),
        last: totals.last == null ? null : Number(totals.last),
        today: Number(todayCount.count),
      },
      days,
      apps,
      appDays,
      hours,
    };
  } finally {
    db.exec("COMMIT");
  }
}

export function storageOverview(args: { now?: number; appDaysSince?: number } = {}): StorageOverview {
  const now = Number(args.now) || Date.now();
  const since = Number.isFinite(Number(args.appDaysSince)) && args.appDaysSince != null
    ? Number(args.appDaysSince)
    : startOfDay(now, APP_DAYS_DEFAULT - 1);
  return withDatabase((db) => ({ generatedAt: now, ...frameStats(db, now, since) }));
}

export const storageCommands: Record<string, (args: any) => unknown> = {
  storage_overview: (args = {}) => storageOverview(args),
};
