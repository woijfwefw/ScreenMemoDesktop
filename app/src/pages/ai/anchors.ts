/**
 * D03 · 段内悬停联动的锚点（AnchorHover，规格 §2.6）：页面级 `evidence.hover` 里那个 key 的扩展写法 + 匹配规则。
 *
 * key 仍是一个字符串（`EvidenceKey`），老调用方不变：
 * - 单 id：`${turnId}:${kind}:${id}`，和 `evidenceKey(turnId, kind, id)` 完全相同；
 * - 多 id：ids 去重升序用「,」连 `${turnId}:frame:14381,14538`（时间带上一组钉子、多帧 chip）；
 * - 时间段：`${turnId}:time:${start}-${end}`（正文裸时间悬停，毫秒）。
 * 匹配：完全相等；或同一轮同一类、id 有交集；time 与 time 区间相交。不同类一律不匹配
 * （时间带自己把 time 画成细条，不靠这里把 time 和钉子 / 墨线配上）。
 *
 * 纯函数，不 import context（context.tsx 的 useIsEvidenceHovered / useHoveredAnchor 用它，避免循环）。
 */
import type { EvidenceKey } from "./types";

export type AnchorKind = "frame" | "seg" | "web" | "time";
export type Anchor = { turnId: string; kind: AnchorKind; ids: number[]; range?: [number, number] };

/** 去重、升序、只留整数 */
const normIds = (ids: readonly number[]): number[] =>
  [...new Set(ids.filter((id) => Number.isInteger(id)))].sort((a, b) => a - b);

/** 多 id：ids 去重升序，用「,」连；只有一个 id 时 === evidenceKey(turnId, kind, id)（老调用方不变） */
export function anchorKey(turnId: string, kind: "frame" | "seg" | "web", ids: readonly number[]): EvidenceKey {
  return `${turnId}:${kind}:${normIds(ids).join(",")}`;
}

/** 时间段：`${turnId}:time:${start}-${end}`（毫秒取整；end 比 start 早时两头对调） */
export function timeAnchorKey(turnId: string, start: number, end: number): EvidenceKey {
  const a = Math.max(0, Math.round(start));
  const b = Math.max(0, Math.round(end));
  return `${turnId}:time:${Math.min(a, b)}-${Math.max(a, b)}`;
}

// 贪婪的 (.*) 吃到最后一个「:kind:」：turnId 里有「:」也照样从右边拆
const ID_KEY = /^(.*):(frame|seg|web):(-?\d+(?:,-?\d+)*)$/;
const TIME_KEY = /^(.*):time:(\d+)-(\d+)$/;

/**
 * 从右边拆（turnId 里可能有「:」）。id 可以是负数：网页来源（source-url）的 id 是 -1、-2…，
 * 所以 frame / seg / web 的载荷按 `-?\d+(,-?\d+)*` 解析；time 的载荷是 `${start}-${end}`（两个非负毫秒）
 */
export function parseAnchor(key: EvidenceKey | null | undefined): Anchor | null {
  if (typeof key !== "string" || !key) return null;
  const time = TIME_KEY.exec(key);
  if (time) {
    const start = Number(time[2]);
    const end = Number(time[3]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { turnId: time[1], kind: "time", ids: [], range: [Math.min(start, end), Math.max(start, end)] };
  }
  const id = ID_KEY.exec(key);
  if (!id) return null;
  const ids = normIds(id[3].split(",").map(Number));
  if (ids.length === 0) return null;
  return { turnId: id[1], kind: id[2] as AnchorKind, ids };
}

/** 两段 [a0,a1]、[b0,b1] 相交（有一段是零长度的点时，端点碰上也算） */
const rangesMeet = ([a0, a1]: [number, number], [b0, b1]: [number, number]): boolean => {
  const lo = Math.max(a0, b0);
  const hi = Math.min(a1, b1);
  return lo < hi || ((a0 === a1 || b0 === b1) && lo <= hi);
};

/** 相等；或同一轮同一类且 id 有交集；time 与 time 区间相交。不同类一律 false */
export function anchorsMatch(hovered: EvidenceKey | null, mine: EvidenceKey): boolean {
  if (hovered == null) return false;
  if (hovered === mine) return true;
  const a = parseAnchor(hovered);
  if (!a) return false;
  const b = parseAnchor(mine);
  if (!b || a.turnId !== b.turnId || a.kind !== b.kind) return false;
  if (a.kind === "time") return !!a.range && !!b.range && rangesMeet(a.range, b.range);
  if (a.ids.length === 1 && b.ids.length === 1) return a.ids[0] === b.ids[0];
  const set = new Set(a.ids);
  return b.ids.some((id) => set.has(id));
}
