/**
 * 「按应用」账本的纯数据层：每个应用的占用 / 占比（model.ts 的 appRows）+ 近 30 天每天的帧数（同一个对数刻度）、
 * 折叠、占比与「最近」的写法、键盘游标。不依赖 React / i18n / DOM，方便单测。
 *
 * 近 30 天画帧数、不画字节：开了压缩的人，30 天前那几天的字节会突然矮一截（压缩线造成的假台阶），帧数没有这个问题。
 */
import { addDays, appRows, type AppRow, type StorageOverview } from "./model";
import { fmtClock, fmtDate, startOfLocalDay, zhFmt, type Fmt } from "../apps/model";

/** 近多少天（含今天） */
export const SPARK_DAYS = 30;
/** 默认显示前几行，其余折叠成一行 */
export const FOLD_AT = 12;

export type LedgerRow = AppRow & {
  /** 近 SPARK_DAYS 天逐日帧数（下标 SPARK_DAYS-1 = 今天） */
  frames: number[];
};

export type Ledger = {
  /** 按占用从大到小 */
  rows: LedgerRow[];
  /** 近 SPARK_DAYS 天的日期键，最早 → 今天 */
  keys: string[];
  /** 所有应用、所有天里单日帧数的最大值（全表共用一个刻度） */
  max: number;
  /** 第一天有记录的日期（之前的日子画成「还没开始记录」） */
  firstDay: string | null;
  /** 截图合计（= overview.frames.bytes） */
  totalBytes: number;
};

export function buildLedger(overview: StorageOverview, today: string, n = SPARK_DAYS): Ledger {
  const keys = Array.from({ length: n }, (_, i) => addDays(today, i - (n - 1)));
  const index = new Map(keys.map((k, i) => [k, i]));
  const frames = new Map<string, number[]>();
  for (const r of overview.appDays) {
    const i = index.get(r.day);
    if (i == null) continue;
    let arr = frames.get(r.appId);
    if (!arr) frames.set(r.appId, (arr = new Array<number>(n).fill(0)));
    arr[i] += r.count;
  }
  let max = 0;
  for (const arr of frames.values()) for (const v of arr) if (v > max) max = v;
  const rows = appRows(overview, today, n)
    .map((a) => ({ ...a, frames: frames.get(a.appId) ?? new Array<number>(n).fill(0) }))
    .sort((a, b) => b.bytes - a.bytes || b.count - a.count);
  const first = overview.days.length ? overview.days[0].day : null;
  return { rows, keys, max, firstDay: first, totalBytes: overview.frames.bytes };
}

export type FoldRest = { apps: number; bytes: number; count: number; share: number };

/**
 * 前 limit 行照常显示，其余合成一行。只多出 1 个时不折（「其余 1 个应用」比直接显示它还占地方）。
 */
export function foldRows<T extends { bytes: number; count: number; share: number }>(
  rows: readonly T[],
  limit = FOLD_AT,
): { shown: T[]; rest: FoldRest | null } {
  if (rows.length <= limit + 1) return { shown: rows.slice(), rest: null };
  const tail = rows.slice(limit);
  return {
    shown: rows.slice(0, limit),
    rest: {
      apps: tail.length,
      bytes: tail.reduce((s, r) => s + r.bytes, 0),
      count: tail.reduce((s, r) => s + r.count, 0),
      share: tail.reduce((s, r) => s + r.share, 0),
    },
  };
}

/** 占比：<0.1% / 一位小数（< 10%）/ 整数 */
export function fmtShare(share: number): string {
  const p = share * 100;
  if (!(p > 0)) return "0%";
  if (p < 0.1) return "<0.1%";
  if (p < 9.95) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

/** 最近：今天 HH:mm / 昨天 HH:mm / M月D日 / YYYY/M/D（列里对得齐，不用「3 分钟前」这种会变长短的写法） */
export function fmtSeen(ms: number, now: number, f: Fmt = zhFmt): string {
  const t = Math.min(ms, now);
  const today = startOfLocalDay(now);
  if (t >= today) return f("今天 {time}", { time: fmtClock(t) });
  if (t >= startOfLocalDay(today - 1)) return f("昨天 {time}", { time: fmtClock(t) });
  return fmtDate(t, now, f);
}

/**
 * 迷你柱高（设备像素）：全表共用的对数刻度，满高 = height 的 9/10；有帧的日子至少 minPx，1 帧也看得见。
 */
export function sparkBarPx(n: number, max: number, height: number, minPx: number): number {
  if (n <= 0 || height <= 0) return 0;
  const full = Math.max(minPx, Math.round(height * 0.9));
  if (max <= 1) return full;
  return Math.max(minPx, Math.min(full, Math.round((full * Math.log1p(n)) / Math.log1p(max))));
}

/* ---------------- 键盘游标 ---------------- */

export type Cursor = { row: number; day: number };

/** ←/→ 换日期，↑/↓ 换应用，Home/End 第一天 / 今天；不认识的键 → null */
export function moveCursor(cur: Cursor | null, key: string, rows: number, days: number): Cursor | null {
  if (rows <= 0 || days <= 0) return null;
  const c = cur ?? { row: 0, day: days - 1 };
  const clampRow = (r: number) => Math.max(0, Math.min(rows - 1, r));
  const clampDay = (d: number) => Math.max(0, Math.min(days - 1, d));
  switch (key) {
    case "ArrowLeft":
      return cur ? { row: c.row, day: clampDay(c.day - 1) } : c;
    case "ArrowRight":
      return cur ? { row: c.row, day: clampDay(c.day + 1) } : c;
    case "ArrowUp":
      return cur ? { row: clampRow(c.row - 1), day: c.day } : c;
    case "ArrowDown":
      return cur ? { row: clampRow(c.row + 1), day: c.day } : c;
    case "Home":
      return { row: clampRow(c.row), day: 0 };
    case "End":
      return { row: clampRow(c.row), day: days - 1 };
    default:
      return null;
  }
}
