/**
 * D03 · 时间带的格子（规格 §2.8）：每个 run 切成约 3px 的格，格内取主导应用（按停留时长，和 Scrubber 一样按占比着色），
 * 单格平滑、相邻合并；运行中还没读到的格是 ghost，来源聚光之外的格 dim。纯函数。
 *
 * 规则：每个 run 片切成 n = max(1, round(w·k / 3)) 格；格内把各桶的 ms（和帧数）按重叠比例摊进来；
 * Σms < max(30s, COVER_MIN × 格时长) 的格是空格（画底轨）；有格取 ms 最大的应用（ms 全为 0 时按帧数）；
 * ghost = 格内落在 readRanges 外的 ms > 一半；dim = 与 spotlight 重叠 < 40%。
 * 单格平滑：左右两格同应用、同 ghost / dim、本格不同 → 改成两侧的应用。然后相邻同 app / ghost / dim 的格合并成一个矩形
 * （画的时候宽 +0.3 盖缝）。
 */
import type { Coverage } from "./timeCoverage";
import type { TimeAxis } from "./timeAxis";
import type { TimeRange } from "./turnTimeline";

export type StripCell = {
  /** 合并后的矩形（有 view 时是屏幕坐标：(x − x0)·k） */
  x: number;
  w: number;
  /** 主导应用 id；null = 「其他」（-1 或没上色） */
  app: string | null;
  /** 运行中还没读到 */
  ghost: boolean;
  /** 来源聚光之外 */
  dim: boolean;
};
export type CellOptions = {
  /** null / 不给 = 全部读到（完成态） */
  readRanges?: readonly TimeRange[] | null;
  /** 来源模式：引用动态的区间；之外的格 dim */
  spotlight?: readonly TimeRange[] | null;
  /** 来源模式缩放：屏幕 x = (x − x0)·k */
  view?: { x0: number; k: number };
};

export const CELL_W = 3, COVER_MIN = 0.15;
/** 空格的门槛：至少 30 秒 */
const COVER_FLOOR_MS = 30_000;
/** dim：和聚光区间重叠不到格时长的这个比例 */
const SPOT_SHARE = 0.4;
/** 调色板最多给这么多个应用上色（时间线的 16 槽留一个给「其他」） */
const MAX_WINNERS = 15;

/** 一格（合并前），屏幕坐标 */
export type RawCell = { x: number; w: number; start: number; end: number; app: number | null; ghost: boolean; dim: boolean };

/** 桶号 → 这个桶里的 [appIndex, frames, ms]*（稠密数组，桶数 ≤ 几万） */
function bucketTable(coverage: Coverage): { first: number; rows: (number[] | undefined)[] } {
  const cells = coverage.cells;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i + 3 < cells.length; i += 4) {
    if (cells[i] < min) min = cells[i];
    if (cells[i] > max) max = cells[i];
  }
  if (!Number.isFinite(min)) return { first: 0, rows: [] };
  const rows: (number[] | undefined)[] = new Array(max - min + 1);
  for (let i = 0; i + 3 < cells.length; i += 4) {
    const slot = cells[i] - min;
    (rows[slot] ??= []).push(cells[i + 1], cells[i + 2], cells[i + 3]);
  }
  return { first: min, rows };
}

/** [a, b) 与一组区间的重叠总长 */
function overlapWith(a: number, b: number, ranges: readonly TimeRange[]): number {
  let sum = 0;
  for (const r of ranges) {
    const lo = Math.max(a, r.start);
    const hi = Math.min(b, r.end);
    if (hi > lo) sum += hi - lo;
  }
  return sum;
}

/**
 * 合并前的格（屏幕坐标；有 view 时只给落在 [0, width] 里的），空格为 null 的不给。
 * 每个 run 单独切、单独平滑（不同 run 之间有断口，不连着）
 */
export function rawCells(axis: TimeAxis, coverage: Coverage, opts: CellOptions = {}): RawCell[][] {
  const k = opts.view ? Math.max(1, opts.view.k) : 1;
  const x0 = opts.view ? opts.view.x0 : 0;
  const read = opts.readRanges ?? null;
  const spot = opts.spotlight ?? null;
  const { first, rows } = bucketTable(coverage);
  const { start: c0, bucketMs } = coverage;
  const appsN = coverage.apps.length;
  const ms = new Float64Array(appsN + 1);
  const frames = new Float64Array(appsN + 1);
  const out: RawCell[][] = [];
  let anyMs = false;
  for (let i = 3; i < coverage.cells.length; i += 4) {
    if (coverage.cells[i] > 0) {
      anyMs = true;
      break;
    }
  }
  const byFrames = !anyMs;

  for (const piece of axis.pieces) {
    if (piece.kind !== "run" || piece.w <= 0 || piece.end <= piece.start) continue;
    const sx = (piece.x - x0) * k;
    const sw = piece.w * k;
    // 整片都在屏幕外（缩放后）
    if (sx + sw <= 0 || sx >= axis.width) continue;
    const n = Math.max(1, Math.round(sw / CELL_W));
    const cw = sw / n;
    const dur = piece.end - piece.start;
    const runCells: (RawCell | null)[] = [];
    for (let i = 0; i < n; i += 1) {
      const cx = sx + i * cw;
      if (cx + cw <= 0 || cx >= axis.width) {
        runCells.push(null);
        continue;
      }
      const a = piece.start + (i / n) * dur;
      const b = piece.start + ((i + 1) / n) * dur;
      ms.fill(0);
      frames.fill(0);
      let total = 0;
      let weight = 0;
      let outside = 0;
      const bLo = Math.floor((a - c0) / bucketMs);
      const bHi = Math.floor((b - 1e-6 - c0) / bucketMs);
      for (let bucket = Math.max(bLo, first); bucket <= bHi; bucket += 1) {
        const row = rows[bucket - first];
        if (!row) continue;
        const bs = c0 + bucket * bucketMs;
        const lo = Math.max(a, bs);
        const hi = Math.min(b, bs + bucketMs);
        if (hi <= lo) continue;
        const share = (hi - lo) / bucketMs;
        const unread = read ? 1 - overlapWith(lo, hi, read) / (hi - lo) : 0;
        for (let j = 0; j < row.length; j += 3) {
          const slot = row[j] + 1;
          const m = row[j + 2] * share;
          ms[slot] += m;
          frames[slot] += row[j + 1] * share;
          total += m;
          const wgt = byFrames ? row[j + 1] * share : m;
          weight += wgt;
          outside += wgt * unread;
        }
      }
      // 覆盖数据里没有时长（全为 0）时按帧数：有帧就不算空格，帧数多的赢
      const empty = byFrames ? frames.reduce((sum, f) => sum + f, 0) <= 0 : total < Math.max(COVER_FLOOR_MS, COVER_MIN * (b - a));
      if (empty) {
        runCells.push(null);
        continue;
      }
      let best = -1;
      let bestMs = -1;
      let bestFrames = -1;
      for (let slot = 0; slot <= appsN; slot += 1) {
        if (ms[slot] > bestMs || (ms[slot] === bestMs && frames[slot] > bestFrames)) {
          best = slot;
          bestMs = ms[slot];
          bestFrames = frames[slot];
        }
      }
      runCells.push({
        x: cx,
        w: cw,
        start: a,
        end: b,
        app: best === 0 ? null : best - 1,
        ghost: read ? outside > weight / 2 : false,
        dim: spot ? overlapWith(a, b, spot) < SPOT_SHARE * (b - a) : false,
      });
    }
    // 单格平滑（就地改：A B A B A → 全 A，和稿子一样）
    for (let i = 1; i < runCells.length - 1; i += 1) {
      const l = runCells[i - 1];
      const c = runCells[i];
      const r = runCells[i + 1];
      if (!l || !c || !r) continue;
      if (l.app === r.app && c.app !== l.app && l.ghost === r.ghost && l.ghost === c.ghost && l.dim === r.dim && l.dim === c.dim) c.app = l.app;
    }
    out.push(runCells.filter((cell): cell is RawCell => cell != null));
  }
  return out;
}

/** 有 coverage、无 coverage 时给的格：完成态 = buildCells(axis, coverage)；运行中带 readRanges；来源带 spotlight / view */
export function buildCells(axis: TimeAxis, coverage: Coverage, opts?: CellOptions): StripCell[] {
  const out: StripCell[] = [];
  for (const run of rawCells(axis, coverage, opts)) {
    let last: StripCell | null = null;
    let lastEnd = -Infinity;
    for (const cell of run) {
      const app = cell.app == null ? null : coverage.apps[cell.app] ?? null;
      if (last && last.app === app && last.ghost === cell.ghost && last.dim === cell.dim && Math.abs(lastEnd - cell.x) < 0.01) {
        last.w = cell.x + cell.w - last.x;
      } else {
        last = { x: cell.x, w: cell.w, app, ghost: cell.ghost, dim: cell.dim };
        out.push(last);
      }
      lastEnd = cell.x + cell.w;
    }
  }
  return out;
}

/**
 * 至少赢下一格的应用，按帧数降序 → useAppPalette 的 ranked（count = 窗口里的帧数）；最多 15 个，其余的格画「其他」。
 * **只用 `buildCells(axis, coverage)`（不带 readRanges / spotlight / view）的结果算**：运行中变色、来源模式缩放时调色板不变
 */
export function cellWinners(cells: readonly StripCell[], coverage: Coverage): { appId: string; count: number }[] {
  const winners = new Set<string>();
  for (const cell of cells) if (cell.app) winners.add(cell.app);
  if (winners.size === 0) return [];
  const counts = new Map<string, number>();
  const c = coverage.cells;
  for (let i = 0; i + 3 < c.length; i += 4) {
    const app = c[i + 1] >= 0 ? coverage.apps[c[i + 1]] : undefined;
    if (app && winners.has(app)) counts.set(app, (counts.get(app) ?? 0) + c[i + 2]);
  }
  return [...winners]
    .map((appId) => ({ appId, count: Math.round(counts.get(appId) ?? 0) }))
    .sort((a, b) => b.count - a.count || a.appId.localeCompare(b.appId))
    .slice(0, MAX_WINNERS);
}

/** 图例的应用顺序：按赢下的宽（≈ 格数）降序 */
export function cellShares(cells: readonly StripCell[]): { appId: string | null; w: number }[] {
  const width = new Map<string | null, number>();
  for (const cell of cells) width.set(cell.app, (width.get(cell.app) ?? 0) + cell.w);
  return [...width].map(([appId, w]) => ({ appId, w })).sort((a, b) => b.w - a.w);
}

/** 点击跳时间线：最近的有帧的桶中点；没有 → null */
export function snapToRecorded(coverage: Coverage, ms: number): number | null {
  if (!Number.isFinite(ms)) return null;
  const { start, bucketMs } = coverage;
  const cells = coverage.cells;
  let best: number | null = null;
  let bestD = Infinity;
  for (let i = 0; i + 3 < cells.length; i += 4) {
    if (cells[i + 2] <= 0) continue;
    const bs = start + cells[i] * bucketMs;
    const d = ms < bs ? bs - ms : ms >= bs + bucketMs ? ms - (bs + bucketMs) + 1 : 0;
    if (d < bestD) {
      bestD = d;
      best = bs + bucketMs / 2;
      if (d === 0) break;
    }
  }
  return best;
}
