/**
 * 「每一个字节」的纯逻辑（不依赖 React / i18n / DOM，方便单测）：
 * - 逐项的行：截图拆成原图 / 已压缩（两行挨着），数据目录里的其他东西各一行，按大小排序；
 * - 占比用最大余数法取整到 0.1%：各行看得见的数加起来正好 100.0%；分到 0 个千分位的写「<0.1%」；
 * - 清理时行的次序钉住（pinOrder）、列表的键盘（listKey）；
 * - 可以马上腾出多少（缩略图缓存 + 应用缓存 + 旧数据库备份）、旧备份的个数和最早日期。
 */
import type { StorageFootprint, StorageFrames } from "./model";

export type FpKey = "raw" | "compressed" | "database" | "databaseWal" | "thumbnails" | "backups" | "appCache" | "models" | "other";

export type FpRow = {
  key: FpKey;
  bytes: number;
  /** 截图两行：帧数 */
  count?: number;
  /** 截图两行一组（排序时当成一块，组内按大小） */
  group: "shots" | "dir";
};

/** 数据目录各项的固定次序：大小相同时按这个排，界面不会来回跳 */
const DIR_ORDER = ["database", "databaseWal", "thumbnails", "backups", "appCache", "models", "other"] as const;

/** 能在这张卡里直接清掉的几项 */
export const CLEARABLE = ["thumbnails", "appCache", "backups"] as const;
export type ClearableKey = (typeof CLEARABLE)[number];

type FramesLike = Pick<StorageFrames, "count" | "bytes" | "compressedCount" | "compressedBytes">;

/** 截图两行：原图（总量减已压缩）+ 已压缩（只有压过才有这一行），大的在前 */
export function shotRows(frames: FramesLike | null): FpRow[] {
  if (!frames) return [];
  const compressedBytes = Math.max(0, Math.min(frames.bytes, frames.compressedBytes));
  const compressedCount = Math.max(0, Math.min(frames.count, frames.compressedCount));
  const rows: FpRow[] = [
    { key: "raw", bytes: Math.max(0, frames.bytes - compressedBytes), count: Math.max(0, frames.count - compressedCount), group: "shots" },
  ];
  if (compressedBytes > 0 || compressedCount > 0)
    rows.push({ key: "compressed", bytes: compressedBytes, count: compressedCount, group: "shots" });
  return rows.sort((a, b) => b.bytes - a.bytes);
}

/**
 * 全部的行，按大小从大到小；截图两行当成一块（按两行之和排），保证挨在一起。
 * fp 为 null（目录还没扫完）时只有截图两行。
 */
export function footprintRows(frames: FramesLike | null, fp: StorageFootprint | null): FpRow[] {
  const shots = shotRows(frames);
  const blocks: { bytes: number; order: number; rows: FpRow[] }[] = [];
  if (shots.length) blocks.push({ bytes: shots.reduce((s, r) => s + r.bytes, 0), order: -1, rows: shots });
  if (fp) {
    DIR_ORDER.forEach((key, order) => {
      const bytes = Math.max(0, Number(fp[key]) || 0);
      blocks.push({ bytes, order, rows: [{ key, bytes, group: "dir" }] });
    });
  }
  blocks.sort((a, b) => b.bytes - a.bytes || a.order - b.order);
  return blocks.flatMap((b) => b.rows);
}

/**
 * 最大余数法：把各项占比取整到 1/unitsTotal（默认 1000 = 0.1%），加起来正好 unitsTotal。
 * 合计为 0 时全是 0。余数一样大时先给前面的（输入次序 = 界面次序，稳定）。
 */
export function largestRemainder(values: readonly number[], unitsTotal = 1000): number[] {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = clean.reduce((s, v) => s + v, 0);
  if (total <= 0) return clean.map(() => 0);
  const exact = clean.map((v) => (v / total) * unitsTotal);
  const floor = exact.map(Math.floor);
  let left = unitsTotal - floor.reduce((s, v) => s + v, 0);
  const order = exact
    .map((v, i) => ({ i, rem: v - floor[i] }))
    .filter((x) => clean[x.i] > 0)
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) floor[order[k].i] += 1;
  return floor;
}

/**
 * 一行的占比文字：tenths 是最大余数法给的千分数，写出来的就是它——整列看得见的数加起来正好 100.0%
 * （别处的占比用 model.ts 的 fmtShare；只有这一列要求加起来对得上）。
 * 0 字节 → 「—」；有字节但分到 0 个千分位 → 「<0.1%」；其余一律一位小数（61.3%、5.4%、0.1%）。
 */
export function fmtTenths(bytes: number, tenths: number): string {
  if (!(bytes > 0)) return "—";
  if (!(tenths > 0)) return "<0.1%";
  return `${(tenths / 10).toFixed(1)}%`;
}

/**
 * 清理时行不跳走：动作开始时记下的次序（order），之后来的行照它摆；
 * 记下时还没有的行（只可能是「截图 · 已压缩」）挨着同组的另一行放，记下时有、现在没有的行自然消失。
 */
export function pinOrder(rows: readonly FpRow[], order: readonly FpKey[]): FpRow[] {
  const rank = (r: FpRow): number => {
    const i = order.indexOf(r.key);
    if (i >= 0) return i;
    const sibling = rows.find((o) => o !== r && o.group === r.group && order.includes(o.key));
    return sibling ? order.indexOf(sibling.key) + 0.5 : order.length;
  };
  return rows
    .map((r, i) => ({ r, i, k: rank(r) }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.r);
}

/**
 * 列表的键盘：↓/→ 下一行、↑/← 上一行（还没选过时从头 / 从尾开始）、Home / End 第一行 / 最后一行，
 * Escape 收起提示框（"dismiss"）；别的键不管（null）。
 */
export function listKey(key: string, active: number | null, count: number): number | "dismiss" | null {
  if (key === "Escape") return "dismiss";
  if (count <= 0) return null;
  const last = count - 1;
  if (key === "ArrowDown" || key === "ArrowRight") return active === null ? 0 : Math.min(last, active + 1);
  if (key === "ArrowUp" || key === "ArrowLeft") return active === null ? last : Math.max(0, Math.min(last, active - 1));
  if (key === "Home") return 0;
  if (key === "End") return last;
  return null;
}

/** 条的宽度（占合计的百分比，从 0 开始，线性）；非零的至少给一点点，由 CSS 的 max(2px, …) 兜底 */
export const barPercent = (bytes: number, total: number) => (bytes > 0 && total > 0 ? Math.min(100, (bytes / total) * 100) : 0);

/** 可以马上腾出的：缩略图缓存 + 应用缓存 + 旧数据库备份 */
export function freeable(fp: StorageFootprint | null): number {
  if (!fp) return 0;
  return CLEARABLE.reduce((s, k) => s + Math.max(0, Number(fp[k]) || 0), 0);
}

export type BackupLike = { name: string; bytes: number; modifiedAt: number };

/** 旧备份：个数、合计、最早一份的时间（没有时间的不算） */
export function backupSummary(files: readonly BackupLike[]): { count: number; bytes: number; earliest: number | null } {
  let bytes = 0;
  let earliest: number | null = null;
  for (const f of files) {
    bytes += Math.max(0, Number(f.bytes) || 0);
    if (Number.isFinite(f.modifiedAt) && f.modifiedAt > 0 && (earliest === null || f.modifiedAt < earliest)) earliest = f.modifiedAt;
  }
  return { count: files.length, bytes, earliest };
}

/** 确认框里的列表：旧的在前 */
export const sortBackups = <T extends BackupLike>(files: readonly T[]): T[] =>
  [...files].sort((a, b) => a.modifiedAt - b.modifiedAt || a.name.localeCompare(b.name));

/** 页脚「可以马上腾出」后面列的动作：两种缓存都有时合成一句 */
export function freeableActions(fp: StorageFootprint | null): ("caches" | "thumbnails" | "appCache" | "backups")[] {
  if (!fp) return [];
  const out: ("caches" | "thumbnails" | "appCache" | "backups")[] = [];
  if (fp.thumbnails > 0 && fp.appCache > 0) out.push("caches");
  else if (fp.thumbnails > 0) out.push("thumbnails");
  else if (fp.appCache > 0) out.push("appCache");
  if (fp.backups > 0) out.push("backups");
  return out;
}
