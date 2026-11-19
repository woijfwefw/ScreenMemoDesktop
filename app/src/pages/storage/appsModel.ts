/**
 * 「按应用」账本的纯数据层：每个应用的占用 / 占比（model.ts 的 appRows）+ 近 30 天每天的帧数（同一个对数刻度）、
 * 折叠、「最近」的写法、键盘游标。不依赖 React / i18n / DOM，方便单测。占比的写法用 model.ts 的 fmtShare（同头条 / 占用卡）。
 *
 * 近 30 天画帧数、不画字节：开了压缩的人，30 天前那几天的字节会突然矮一截（压缩线造成的假台阶），帧数没有这个问题。
 */
import { addDays, appRows, whenParts, type AppRow, type StorageOverview } from "./model";
import { zhFmt, type Fmt } from "../apps/model";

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
  /** 有名有姓的应用个数（不算 appId 为空的「未知」那一行；副标题用） */
  apps: number;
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
  const apps = rows.reduce((c, r) => c + (r.appId ? 1 : 0), 0);
  return { rows, keys, max, firstDay: first, totalBytes: overview.frames.bytes, apps };
}

export type FoldRest = { apps: number; bytes: number; count: number; share: number };

/**
 * 前 limit 行照常显示，其余合成一行。只多出 1 个时不折（「其余 1 个应用」比直接显示它还占地方）。
 */
export function foldRows<T extends { bytes: number; count: number; share: number; appId?: string }>(
  rows: readonly T[],
  limit = FOLD_AT,
): { shown: T[]; rest: FoldRest | null } {
  if (rows.length <= limit + 1) return { shown: rows.slice(), rest: null };
  const tail = rows.slice(limit);
  return {
    shown: rows.slice(0, limit),
    rest: {
      // 只数有名有姓的应用（「未知」那一行的占用照样算进合计）：和副标题的「N 个应用」加得起来
      apps: tail.filter((r) => r.appId !== "").length,
      bytes: tail.reduce((s, r) => s + r.bytes, 0),
      count: tail.reduce((s, r) => s + r.count, 0),
      share: tail.reduce((s, r) => s + r.share, 0),
    },
  };
}

/**
 * 最近：今天 HH:mm / 昨天 HH:mm / M/D（今年）/ YYYY/M/D —— 同 model.ts 的 whenParts，和头条、刻度卡写法一致；
 * 列里对得齐，不用「3 分钟前」这种会变长短的写法。f 只翻「今天 / 昨天」两句。
 */
export function fmtSeen(ms: number, now: number, f: Fmt = zhFmt): string {
  const w = whenParts(Math.min(ms, now), now);
  if (w.kind === "today") return f("今天 {time}", { time: w.text });
  if (w.kind === "yesterday") return f("昨天 {time}", { time: w.text });
  return w.text;
}

/**
 * 表头文字：核心词典里「占比 → share」「最近 → last」是句中用的小写，表头要自己的词条（「占比（表头）」→ Share）。
 * 中文没有译文时 t() 原样返回 key，这里去掉「（表头）」这个语境后缀；英文缺词时同样回退成中文表头。
 */
export const HEAD_CTX = "（表头）";
export function headText(key: string, t: (zh: string) => string): string {
  const s = t(key);
  return s === key ? key.replace(HEAD_CTX, "") : s;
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
