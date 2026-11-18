/**
 * D03 · 时间带的压缩轴（规格 §2.7）：有记录的日段（run）、6px 断口（brk）、48px 斜纹空白（gap）、14px 周界（weekDivider）、窗口首尾（edge）。
 * 时间带、过程行的范围条、来源模式的 48px 带共用同一条轴（按时间带实测宽建；范围条按 120 / width 缩放）。纯函数。
 *
 * 算法（稿子 + 打磨记录）：
 * 0. 画的窗口不超过这一轮那一天的结束（now = startedAt；模型把结束写成本周 / 本月最后一天时，还没发生的时间不画成「没有记录」）。
 * 1. 有帧的桶；相邻有记录桶之间的空白 < 6h 的并成一个 run（run 里不到 6h 的空白按真实比例留着，画成底轨色）。
 *    run 两端：首桶起点（firstAt 落在首桶里就用 firstAt）到末桶终点（lastAt 在末桶里用 min(lastAt + 120s, 桶终点)）。
 * 2. 窗口起点到终点依次排空白片、run、空白片…；在每个落在窗口内部的周界把跨界的片切开，中间插 weekDivider。
 * 3. 空白分级（切开之后再分）：≥ 24h → gap；紧挨 weekDivider 或在窗口首 / 尾、且 < 24h → edge（0px）；其余（6h–24h）→ brk。
 * 4. 宽度：固定宽 = Σ(gap 48 + brk 6 + weekDivider 14)；超过 45% 的 width 时 gap、brk 等比缩（gap ≥ 28、brk ≥ 3）。
 *    剩下的按各 run 时长等比分；不足 3px 的 run 补到 3px（从其它 run 里按比例扣）。
 * 5. weeks：每两个 weekDivider 之间一周；preset 用 rangePreset({周起点, min(周终点, 窗口终点)}, now = 这一轮 startedAt)。
 */
import { STRIP_MAX_DAYS } from "../../ai/renderLimits";
import { dayStartOf, rangePreset } from "./dateFormat";
import { addDays, weekStartOf } from "./scopeResolver";
import type { Coverage } from "./timeCoverage";
import type { TimeRange } from "./turnTimeline";

export type AxisPieceKind = "run" | "brk" | "gap" | "weekDivider" | "edge";
export type AxisPiece = {
  kind: AxisPieceKind;
  /** ms；weekDivider 的 start === end === 周界 */
  start: number;
  end: number;
  /** px */
  x: number;
  w: number;
};
export type AxisWeek = {
  /** 这一周落在窗口里的部分 */
  start: number;
  end: number;
  /** 它在带上的起点与宽（不含两侧周界） */
  x: number;
  w: number;
  /** rangePreset 判定（now = 这一轮 startedAt） */
  preset: "thisWeek" | "lastWeek" | null;
};
export type TimeAxis = {
  width: number;
  window: TimeRange;
  pieces: readonly AxisPiece[];
  /** ≥ 1 */
  weeks: readonly AxisWeek[];
  /** ms → px，夹在 [0, width]；落在 brk / edge 里取该片起点；落在 gap 里按比例 */
  x(ms: number): number;
  /** px → ms：run / gap 内反算；落在 brk / weekDivider 上取最近的 run 边 */
  msAt(px: number): number;
};

export const GAP_MS = 24 * 3600_000, BRK_MS = 6 * 3600_000;
export const GAP_W = 48, BRK_W = 6, WEEK_W = 14;
/** 窗口超过这么长不画（覆盖查询的上限；timeline-v1 块写得更长时 timelineFence.clampStripWindow 只留最后 62 天；提示词按同一个常量写） */
export const MAX_WINDOW_MS = STRIP_MAX_DAYS * 86_400_000;
/** 固定宽（斜纹块、断口、周界）最多占带宽的这个比例，再多就等比缩 */
const FIXED_SHARE = 0.45;
const GAP_MIN_W = 28, BRK_MIN_W = 3, RUN_MIN_W = 3;
/** 末帧之后算到这么久（同数据层一帧最多记的时长） */
const TAIL_MS = 120_000;

type Span = { start: number; end: number };

/** 窗口里有帧的桶 → 合并成 run（空白 < 6h 的并在一起），端点按 firstAt / lastAt 收紧，夹在窗口里 */
export function recordedRuns(window: TimeRange, coverage: Coverage): Span[] {
  const { start: c0, bucketMs } = coverage;
  const recorded = new Set<number>();
  const cells = coverage.cells;
  for (let i = 0; i + 3 < cells.length; i += 4) {
    if (cells[i + 2] <= 0) continue;
    const b = cells[i];
    const bs = c0 + b * bucketMs;
    if (bs + bucketMs <= window.start || bs >= window.end) continue;
    recorded.add(b);
  }
  const buckets = [...recorded].sort((a, b) => a - b);
  if (buckets.length === 0) return [];
  const runs: Span[] = [];
  for (const b of buckets) {
    const bs = c0 + b * bucketMs;
    const be = bs + bucketMs;
    const last = runs[runs.length - 1];
    if (last && bs - last.end < BRK_MS) last.end = be;
    else runs.push({ start: bs, end: be });
  }
  const first = runs[0];
  if (coverage.firstAt != null && coverage.firstAt >= first.start && coverage.firstAt < first.start + bucketMs) first.start = coverage.firstAt;
  const tail = runs[runs.length - 1];
  if (coverage.lastAt != null && coverage.lastAt >= tail.end - bucketMs && coverage.lastAt < tail.end) {
    tail.end = Math.max(tail.start + 1, Math.min(coverage.lastAt + TAIL_MS, tail.end));
  }
  return runs
    .map((run) => ({ start: Math.max(run.start, window.start), end: Math.min(run.end, window.end) }))
    .filter((run) => run.end > run.start);
}

type Draft = { kind: AxisPieceKind; start: number; end: number };

/** 窗口内部的周界（本地零点，周起始日 weekStart：0 = 周日 … 6 = 周六） */
function weekBoundaries(window: TimeRange, weekStart: number): number[] {
  const out: number[] = [];
  let b = addDays(weekStartOf(window.start, weekStart), 7);
  for (let guard = 0; b < window.end && guard < 1000; guard += 1) {
    if (b > window.start) out.push(b);
    b = addDays(b, 7);
  }
  return out;
}

/** 片序列（还没有宽度）：空白 / run 交替，周界切开，空白分级 */
function draftPieces(window: TimeRange, runs: readonly Span[], weekStart: number): Draft[] {
  const seq: Draft[] = [];
  let cursor = window.start;
  for (const run of runs) {
    if (run.start > cursor) seq.push({ kind: "gap", start: cursor, end: run.start });
    seq.push({ kind: "run", start: run.start, end: run.end });
    cursor = run.end;
  }
  if (cursor < window.end) seq.push({ kind: "gap", start: cursor, end: window.end });

  // 周界切开
  const split: Draft[] = [];
  const bounds = weekBoundaries(window, weekStart);
  for (const piece of seq) {
    let start = piece.start;
    for (const b of bounds) {
      // 片铺满整个窗口，每个周界只落在一片的 [start, end) 里；正好落在片头时只插周界、不切
      if (b < piece.start || b >= piece.end) continue;
      if (b > start) split.push({ kind: piece.kind, start, end: b });
      split.push({ kind: "weekDivider", start: b, end: b });
      start = b;
    }
    split.push({ kind: piece.kind, start, end: piece.end });
  }

  // 空白分级（这时 kind === "gap" 的都还是「空白」）
  return split.map((piece, i) => {
    if (piece.kind !== "gap") return piece;
    const dur = piece.end - piece.start;
    if (dur >= GAP_MS) return piece;
    const prev = split[i - 1];
    const next = split[i + 1];
    const atEdge = i === 0 || i === split.length - 1 || prev?.kind === "weekDivider" || next?.kind === "weekDivider";
    return { ...piece, kind: atEdge ? "edge" : "brk" };
  });
}

/** 固定宽：gap / brk 的宽和周界宽（超过 45% 时等比缩，gap ≥ 28、brk ≥ 3；放不下 run 的最小宽时连周界一起缩） */
function fixedWidths(drafts: readonly Draft[], width: number): { gap: number; brk: number; week: number } {
  const nGap = drafts.filter((p) => p.kind === "gap").length;
  const nBrk = drafts.filter((p) => p.kind === "brk").length;
  const nWeek = drafts.filter((p) => p.kind === "weekDivider").length;
  const nRun = drafts.filter((p) => p.kind === "run").length;
  const total = (s: number) => nGap * Math.max(GAP_MIN_W, GAP_W * s) + nBrk * Math.max(BRK_MIN_W, BRK_W * s) + nWeek * WEEK_W;
  let scale = 1;
  const budget = FIXED_SHARE * width;
  if (total(1) > budget) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 30; i += 1) {
      const mid = (lo + hi) / 2;
      if (total(mid) > budget) hi = mid;
      else lo = mid;
    }
    scale = lo;
  }
  let gap = Math.max(GAP_MIN_W, GAP_W * scale);
  let brk = Math.max(BRK_MIN_W, BRK_W * scale);
  let week = WEEK_W;
  // 极窄：最小宽都放不下 run 的 3px → 固定宽整体按比例缩
  const fixed = nGap * gap + nBrk * brk + nWeek * week;
  const room = width - nRun * RUN_MIN_W;
  if (fixed > 0 && fixed > room) {
    const k = Math.max(0, room) / fixed;
    gap *= k;
    brk *= k;
    week *= k;
  }
  return { gap, brk, week };
}

/** 各 run 的宽：按时长等比分 total，不足 3px 的补到 3px、从其它 run 里按比例扣 */
function runWidths(durations: readonly number[], total: number): number[] {
  const n = durations.length;
  if (n === 0) return [];
  const floor = Math.min(RUN_MIN_W, total / n);
  const fixed = new Array<boolean>(n).fill(false);
  const widths = new Array<number>(n).fill(0);
  for (let round = 0; round <= n; round += 1) {
    const rest = total - fixed.reduce((sum, f) => sum + (f ? floor : 0), 0);
    const free = durations.reduce((sum, d, i) => sum + (fixed[i] ? 0 : d), 0);
    let changed = false;
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) {
        widths[i] = floor;
        continue;
      }
      widths[i] = free > 0 ? (durations[i] / free) * rest : rest / (n - fixed.filter(Boolean).length);
      if (widths[i] < floor - 1e-9) {
        fixed[i] = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return widths.map((w, i) => (fixed[i] ? floor : w));
}

/**
 * 画在带上的窗口：查询窗口的结束不超过这一轮那一天的结束（now = startedAt）。模型常把结束写成本周 / 本月的最后一天
 * （「2026-11-22」），之后的时间还没发生，不能画成 48px 的「没有记录」斜纹块、也不能多出一周（周标签停在这一轮那天）。
 * 帧落在那之后（时钟不准之类）就放到最后一段记录的结束。now 不知道时原样
 */
function displayWindow(window: TimeRange, coverage: Coverage, now: number | null): TimeRange {
  if (now == null || !Number.isFinite(now)) return window;
  const runs = recordedRuns(window, coverage);
  const lastEnd = runs.length > 0 ? runs[runs.length - 1].end : window.start;
  const stop = Math.max(addDays(dayStartOf(now), 1), lastEnd);
  return stop < window.end ? { start: window.start, end: stop } : window;
}

/**
 * null：窗口为空、超过 62 天、coverage 在窗口里没有任何帧（或 width 不对）。不设最短跨度（几分钟的窗口照样画，桶宽自动变小）。
 * now = 这一轮的 startedAt（周标签「本周 / 上周」按它判，重开历史时不变）；窗口在 now 那一天之后的部分不画（displayWindow），
 * 返回的 axis.window 是画出来的那一段
 */
export function buildAxis(queryWindow: TimeRange, coverage: Coverage, opts: { width: number; weekStart: number; now: number | null }): TimeAxis | null {
  const width = opts.width;
  if (!Number.isFinite(width) || width <= 0) return null;
  const querySpan = queryWindow.end - queryWindow.start;
  if (!Number.isFinite(querySpan) || querySpan <= 0 || querySpan > MAX_WINDOW_MS) return null;
  const window = displayWindow(queryWindow, coverage, opts.now);
  const span = window.end - window.start;
  if (!Number.isFinite(span) || span <= 0 || span > MAX_WINDOW_MS) return null;
  const runs = recordedRuns(window, coverage);
  if (runs.length === 0) return null;

  const drafts = draftPieces(window, runs, opts.weekStart);
  const fixed = fixedWidths(drafts, width);
  const fixedTotal = drafts.reduce((sum, p) => sum + (p.kind === "gap" ? fixed.gap : p.kind === "brk" ? fixed.brk : p.kind === "weekDivider" ? fixed.week : 0), 0);
  const runDrafts = drafts.filter((p) => p.kind === "run");
  const runW = runWidths(runDrafts.map((p) => p.end - p.start), Math.max(0, width - fixedTotal));

  const pieces: AxisPiece[] = [];
  let x = 0;
  let r = 0;
  for (const draft of drafts) {
    const w =
      draft.kind === "run" ? runW[r++] : draft.kind === "gap" ? fixed.gap : draft.kind === "brk" ? fixed.brk : draft.kind === "weekDivider" ? fixed.week : 0;
    pieces.push({ kind: draft.kind, start: draft.start, end: draft.end, x, w });
    x += w;
  }
  // 浮点累加的误差收在最后一片（总宽 = width）
  const last = pieces[pieces.length - 1];
  last.w = Math.max(0, width - last.x);

  const xOf = (ms: number): number => {
    if (Number.isNaN(ms)) return 0;
    if (ms <= window.start) return 0;
    if (ms >= window.end) return width;
    for (const piece of pieces) {
      if (piece.kind === "weekDivider" || ms < piece.start || ms >= piece.end) continue;
      if (piece.kind === "run" || piece.kind === "gap") return piece.x + ((ms - piece.start) / (piece.end - piece.start)) * piece.w;
      return piece.x;
    }
    return width;
  };

  const runPieces = pieces.filter((p) => p.kind === "run");
  const msAt = (px: number): number => {
    if (!(px > 0)) return window.start;
    if (px >= width) return window.end;
    for (const piece of pieces) {
      if (piece.w <= 0 || px < piece.x || px >= piece.x + piece.w) continue;
      if (piece.kind === "run" || piece.kind === "gap") return piece.start + ((px - piece.x) / piece.w) * (piece.end - piece.start);
      break;
    }
    // brk / 周界 / edge：最近的 run 边
    let best = window.start;
    let bestD = Infinity;
    for (const run of runPieces) {
      const dl = Math.abs(px - run.x);
      const dr = Math.abs(px - (run.x + run.w));
      if (dl < bestD) {
        bestD = dl;
        best = run.start;
      }
      if (dr < bestD) {
        bestD = dr;
        best = run.end;
      }
    }
    return best;
  };

  const weeks: AxisWeek[] = [];
  let weekX = 0;
  let weekStartMs = window.start;
  const closeWeek = (endMs: number, endX: number) => {
    const ws = weekStartOf(weekStartMs, opts.weekStart);
    const preset = rangePreset({ start: ws, end: Math.min(addDays(ws, 7), window.end) }, opts.now);
    weeks.push({
      start: weekStartMs,
      end: endMs,
      x: weekX,
      w: Math.max(0, endX - weekX),
      preset: preset === "thisWeek" || preset === "today" ? "thisWeek" : preset === "lastWeek" ? "lastWeek" : null,
    });
  };
  for (const piece of pieces) {
    if (piece.kind !== "weekDivider") continue;
    closeWeek(piece.start, piece.x);
    weekX = piece.x + piece.w;
    weekStartMs = piece.start;
  }
  closeWeek(window.end, width);

  return { width, window: { start: window.start, end: window.end }, pieces, weeks, x: xOf, msAt };
}
