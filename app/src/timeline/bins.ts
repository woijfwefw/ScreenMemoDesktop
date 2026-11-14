/**
 * 活动条（Scrubber）与右栏共用的「一天的帧怎么分桶」纯函数。
 *
 * 一天 = 144 个 10 分钟格。格子按**本地钟面时间**算（getHours / getMinutes），
 * 而不是「距午夜多少毫秒」：夏令时切换那天一天只有 23/25 小时，按毫秒算会让
 * 整段错位一小时，和网格里按 getHours 分出来的小时段对不上。
 */
import type { FrameRow } from "../types";

/** 一个应用在某一格里的帧数 */
export type BinApp = { appId: string; count: number };

/** 一个 10 分钟格：帧数 + 每个应用的帧数 */
export type Bin = {
  count: number;
  /** 每个应用的帧数，降序（并列时先出现的在前）；appId 为空的帧不在这里：count − Σ = 未知应用的帧数 */
  apps: readonly BinApp[];
};

const NO_APPS: readonly BinApp[] = Object.freeze([]);

export const BIN_COUNT = 144;
export const BIN_MINUTES = 10;
export const BINS_PER_HOUR = 60 / BIN_MINUTES;

/** YYYY-MM-DD 的本地午夜（毫秒） */
export function dayStartMs(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime();
}

/** 次日本地午夜：不能用 dayStart + 24h（夏令时那天不是 24 小时） */
export function dayEndMs(dayStart: number): number {
  const d = new Date(dayStart);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/** 本地小时 0–23 */
export function hourOf(ms: number): number {
  return new Date(ms).getHours();
}

/** 本地分钟数 0–1439（含秒的小数部分，给「现在」竖线定位用） */
export function minuteOfDay(ms: number): number {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}

/** 时间戳落在哪个 10 分钟格（0–143） */
export function binIndexOf(ms: number): number {
  const d = new Date(ms);
  return d.getHours() * BINS_PER_HOUR + Math.floor(d.getMinutes() / BIN_MINUTES);
}

/** 某一天里 hour 点整的时间戳（按本地钟面，夏令时安全） */
export function hourStartMs(dayStart: number, hour: number): number {
  const d = new Date(dayStart);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime();
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 格子 i 的起止钟面文字：14:20 / 14:30；最后一格止于 24:00 */
export function binRange(i: number): { hour: number; minute: number; from: string; to: string } {
  const hour = Math.floor(i / BINS_PER_HOUR);
  const minute = (i % BINS_PER_HOUR) * BIN_MINUTES;
  const endMin = hour * 60 + minute + BIN_MINUTES;
  return {
    hour,
    minute,
    from: `${pad2(hour)}:${pad2(minute)}`,
    to: `${pad2(Math.floor(endMin / 60))}:${pad2(endMin % 60)}`,
  };
}

/**
 * 把当天的帧分进 144 个 10 分钟格。
 * 不属于这一天（[dayStart, 次日午夜)）的帧直接忽略，所以传入跨天的列表也安全。
 * apps：格内每个应用的帧数，降序；并列时先出现的在前（Map 保留插入顺序 + 稳定排序）；appId 为空的帧只计数。
 */
export function computeBins(frames: FrameRow[], dayStart: number): Bin[] {
  const end = dayEndMs(dayStart);
  const counts = new Array<number>(BIN_COUNT).fill(0);
  const apps: (Map<string, number> | null)[] = new Array(BIN_COUNT).fill(null);
  for (const f of frames) {
    const t = f.capturedAt;
    if (!(t >= dayStart && t < end)) continue;
    const i = binIndexOf(t);
    if (i < 0 || i >= BIN_COUNT) continue;
    counts[i] += 1;
    if (f.appId) {
      const m = apps[i] ?? (apps[i] = new Map());
      m.set(f.appId, (m.get(f.appId) ?? 0) + 1);
    }
  }
  return counts.map((count, i) => {
    const m = apps[i];
    if (!m) return { count, apps: NO_APPS };
    return { count, apps: [...m.entries()].map(([appId, n]) => ({ appId, count: n })).sort((a, b) => b.count - a.count) };
  });
}

/** 几个格子合成一个（键盘聚焦时按小时汇总提示）：帧数相加，应用帧数相加后降序 */
export function mergeBins(bins: readonly Bin[]): Bin {
  let count = 0;
  const m = new Map<string, number>();
  for (const b of bins) {
    count += b.count;
    for (const a of b.apps) m.set(a.appId, (m.get(a.appId) ?? 0) + a.count);
  }
  if (!m.size) return { count, apps: NO_APPS };
  return { count, apps: [...m.entries()].map(([appId, n]) => ({ appId, count: n })).sort((a, b) => b.count - a.count) };
}

/** 144 格折成 24 小时的帧数 */
export function hourCounts(bins: Bin[]): number[] {
  const out = new Array<number>(24).fill(0);
  bins.forEach((b, i) => {
    out[Math.floor(i / BINS_PER_HOUR)] += b.count;
  });
  return out;
}

/** 当天按帧数降序的应用榜（appId 为空的帧不计）；并列时先出现的在前 */
export function rankApps(frames: FrameRow[]): { appId: string; count: number }[] {
  const m = new Map<string, number>();
  for (const f of frames) if (f.appId) m.set(f.appId, (m.get(f.appId) ?? 0) + 1);
  return [...m.entries()].map(([appId, count]) => ({ appId, count })).sort((a, b) => b.count - a.count);
}

/* ---------------- 堆叠柱：一根柱子怎么切成按应用着色的几段 ---------------- */

/** 堆叠段的 key：着色应用 = 它的 appId；下面两个是保留值（appId 不可能以 NUL 开头） */
export const SEG_OTHER = "\u0000other";
/** 筛选未命中的那部分（幽灵段） */
export const SEG_GHOST = "\u0000ghost";

/** 柱高（设备像素）：4 + √(帧数 / 当天最大值) × 22 CSS px —— √ 压缩，早上零星的 1–2 帧不至于被高峰压没 */
export function barPx(count: number, max: number, dpr: number): number {
  if (count <= 0) return 0;
  return Math.max(1, Math.round((4 + Math.sqrt(Math.min(1, count / Math.max(1, max))) * 22) * dpr));
}

/**
 * 144 根柱子的横向位置（设备像素，整数）：width = 活动条宽度（设备像素）。
 * 柱宽 = 格宽的 58%（至少 2px），所有柱子一样宽，左边沿落在整像素上、居中于各自的格子。
 */
export function barLayout(width: number): { x: number[]; w: number } {
  const cell = width / BIN_COUNT;
  const w = Math.max(2, Math.round(cell * 0.58));
  const x = Array.from({ length: BIN_COUNT }, (_, i) => Math.round((i + 0.5) * cell - w / 2));
  return { x, w };
}

/** 一段：key + 高度（设备像素，整数）+ 这一段代表的帧数 */
export type StackSeg = { key: string; px: number; n: number };

/**
 * 都是设备像素：柱子总高、段间空隙、单段最少多高（不到先借像素，借不起才并进「其他」）。
 * keep = 以这一格为「锚」的应用（anchorBins）：要并碎段时最后才并它们——每个应用至少在一根柱子里画成自己的颜色。
 */
export type StackOpts = { height: number; gap: number; min: number; keep?: ReadonlySet<string> };

/**
 * 一根柱子自下而上的分段（设备像素，段高 + 段间空隙 = height，一个像素不差）：
 *   命中的帧：着色应用按 order（调色板顺序，每根柱子都一样，颜色才能横向对齐）
 *            → 其余（未着色的应用 + 未知应用 + 碎段）并成一段中性灰「其他」放在最上；
 *   未命中的帧（有筛选时）：一段幽灵段压在最顶上，命中的部分始终从基线长起。
 * 碎段：不到 min 像素的段（着色段和「其他」都算）先向大段借像素补到 min，几帧的应用也画成一小截自己的颜色；
 * 要借的太多（> BORROW）才把帧数最少的着色段并进「其他」——灰色老老实实表示「太少 / 别的」，不拿邻居的颜色冒名顶替。
 * 柱子矮到只放得下一段时，整根用帧数最多的那一组（某个应用，或「其他」）。
 * 命中部分整体至少 min 像素，不会因为占比小被幽灵段吞掉（筛选命中了就一定看得见）。
 */
export function stackBin(all: Bin, hit: Bin, order: readonly string[], { height, gap, min, keep }: StackOpts): StackSeg[] {
  if (!all.count || height <= 0) return [];
  const parts: { key: string; n: number }[] = [];
  if (hit.count) {
    let colored = 0;
    for (const id of order) {
      const n = hit.apps.find((a) => a.appId === id)?.count ?? 0;
      if (n > 0) {
        parts.push({ key: id, n });
        colored += n;
      }
    }
    if (hit.count > colored) parts.push({ key: SEG_OTHER, n: hit.count - colored });
  }
  const ghost = Math.max(0, all.count - hit.count);
  let hitPx = 0;
  let ghostPx = 0;
  if (!parts.length) ghostPx = height;
  else if (!ghost || height - gap < 2 * min) hitPx = height;
  else {
    const avail = height - gap;
    hitPx = Math.min(avail - min, Math.max(min, Math.round((avail * hit.count) / all.count)));
    ghostPx = avail - hitPx;
  }
  const out = hitPx > 0 ? splitStack(parts, hitPx, gap, min, keep) : [];
  if (ghostPx > 0) out.push({ key: SEG_GHOST, px: ghostPx, n: ghost });
  return out;
}

/**
 * 每个着色应用的「锚」：它占比最高的那一格（同样高时取帧数多的那一格，再取早的）。
 * 那根柱子要并碎段时最后才并它（stackBin 的 keep），几帧的应用也尽量在活动条里出现一次自己的颜色。
 */
export function anchorBins(bins: readonly Bin[], order: readonly string[]): Map<number, Set<string>> {
  const want = new Set(order);
  const best = new Map<string, { i: number; share: number; n: number }>();
  bins.forEach((b, i) => {
    if (!b.count) return;
    for (const a of b.apps) {
      if (!want.has(a.appId)) continue;
      const share = a.count / b.count;
      const cur = best.get(a.appId);
      if (!cur || share > cur.share + 1e-12 || (Math.abs(share - cur.share) <= 1e-12 && b.count > cur.n)) best.set(a.appId, { i, share, n: b.count });
    }
  });
  const out = new Map<number, Set<string>>();
  for (const [id, { i }] of best) (out.get(i) ?? out.set(i, new Set()).get(i)!).add(id);
  return out;
}

/** 按帧数把 total 像素分给各段：累计取整，边界都落在整像素上，总和不变 */
function apportion(ns: readonly number[], total: number): number[] {
  const sum = ns.reduce((a, n) => a + n, 0) || 1;
  const px: number[] = [];
  let cum = 0;
  let prev = 0;
  for (const n of ns) {
    cum += n;
    const edge = Math.round((total * cum) / sum);
    px.push(edge - prev);
    prev = edge;
  }
  return px;
}

/**
 * 碎段最多能向大段「借」多少像素（占命中部分可用高度的比例）。
 * 不到 min 的段先补到 min（借来的像素按超出 min 的部分从大段里匀出来）——几帧的应用也画成一小截自己的颜色，
 * 而不是并进灰色「其他」；要借的超过这个比例（大段被压得太失真）才把帧数最少的着色段并进「其他」。
 * 段高因此最多偏离按帧数的比例 1–2 段 min，确切的帧数在提示框里。
 */
export const BORROW = 0.25;

/** 命中部分切段：碎段先借像素补到 min，借不起的并进「其他」（见 stackBin、BORROW） */
function splitStack(
  parts: readonly { key: string; n: number }[],
  height: number,
  gap: number,
  min: number,
  keep?: ReadonlySet<string>,
): StackSeg[] {
  const total = parts.reduce((a, p) => a + p.n, 0);
  // 只放得下一段：整根用帧数最多的那一组
  if (parts.length <= 1 || height < 2 * min + gap) {
    const top = parts.reduce((a, p) => (p.n > a.n ? p : a), parts[0]);
    return [{ key: top.key, px: height, n: total }];
  }
  const colored = parts.filter((p) => p.key !== SEG_OTHER).map((p) => ({ ...p }));
  let other = parts.find((p) => p.key === SEG_OTHER)?.n ?? 0;
  const maxSegs = Math.floor((height + gap) / (min + gap));
  /**
   * 并一个着色段进「其他」：只在要借像素的段（按帧数分不到 min 的）里挑，大段从不为了留下碎段被并掉；
   * 先并不以这一格为锚的，再并帧数少的（并列时并排在后面的）
   */
  const fold = (ideal: readonly number[]) => {
    const anchored = (i: number) => (keep?.has(colored[i].key) ? 1 : 0);
    const before = (i: number, j: number) => (anchored(i) !== anchored(j) ? anchored(i) < anchored(j) : colored[i].n <= colored[j].n);
    let k = -1;
    for (let i = 0; i < colored.length; i++) if (ideal[i] < min && (k < 0 || before(i, k))) k = i;
    if (k < 0) for (let i = 0; i < colored.length; i++) if (k < 0 || colored[i].n <= colored[k].n) k = i;
    other += colored[k].n;
    colored.splice(k, 1);
  };
  for (;;) {
    const segs = colored.length + (other > 0 ? 1 : 0);
    if (segs <= 1) {
      const key = colored.length ? colored[0].key : SEG_OTHER;
      return [{ key, px: height, n: total }];
    }
    const avail = height - gap * (segs - 1);
    const ns = other > 0 ? [...colored.map((p) => p.n), other] : colored.map((p) => p.n);
    const ideal = apportion(ns, Math.max(0, avail));
    if (segs > maxSegs) {
      fold(ideal);
      continue;
    }
    const borrow = ideal.reduce((a, p) => a + Math.max(0, min - p), 0);
    if (borrow > BORROW * avail) {
      fold(ideal);
      continue;
    }
    // 每段先给 min，剩下的（segs ≤ maxSegs，一定 ≥ 0）按各段超出 min 的部分分
    const px = apportion(
      ideal.map((p) => Math.max(0, p - min)),
      avail - segs * min,
    ).map((p) => p + min);
    const out: StackSeg[] = colored.map((p, i) => ({ key: p.key, px: px[i], n: p.n }));
    if (other > 0) out.push({ key: SEG_OTHER, px: px[px.length - 1], n: other });
    return out;
  }
}

/** 提示框的一行：着色应用（色键 = 它的颜色）。drawn = 柱子里画成了它自己的一段（false = 太少，并进了灰色那段 / 矮柱子整根用了别的颜色） */
export type TipRow = { appId: string; n: number; drawn: boolean };

/**
 * 提示框里的明细，和柱子自下而上的顺序一致：
 *   rows = 这一格里有帧的每个着色应用（调色板顺序），帧数是它自己的；drawn 标出有没有画成自己的一段（没画的给空心色键）；
 *   rest = 其余命中的帧（未着色的应用 + 未知应用），restApps = 其中有名字的应用（降序，给「其他」那行列名字）；
 *   restDrawn = 柱子里有没有画出灰色「其他」段（没画 = 矮柱子整根用了某个应用的颜色，「其他」那行不给色键）。
 * segs = null（键盘按小时汇总，没有具体哪根柱子）：着色应用都算画出来了，「其他」照常给灰色色键。
 */
export function tipRows(
  hit: Bin,
  order: readonly string[],
  segs: readonly StackSeg[] | null,
): { rows: TipRow[]; rest: number; restApps: BinApp[]; restDrawn: boolean } {
  const drawn = segs ? new Set(segs.map((s) => s.key)) : null;
  const rows: TipRow[] = [];
  const listed = new Set<string>();
  for (const id of order) {
    const n = hit.apps.find((a) => a.appId === id)?.count ?? 0;
    if (n > 0) {
      rows.push({ appId: id, n, drawn: !drawn || drawn.has(id) });
      listed.add(id);
    }
  }
  const rest = hit.count - rows.reduce((a, r) => a + r.n, 0);
  const restApps = hit.apps.filter((a) => !listed.has(a.appId));
  return { rows, rest, restApps, restDrawn: drawn ? drawn.has(SEG_OTHER) : rest > 0 };
}
