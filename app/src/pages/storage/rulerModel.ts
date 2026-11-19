/**
 * 存储刻度（RulerCard）的纯数据层：按范围截取的日历柱子、每周合并、每根柱子自下而上的几段、
 * 设备像素的堆叠、整齐的纵轴刻度、状态带、刻度线标签的避让、月份刻度、像素星、键盘。
 * 不依赖 React / i18n / DOM（rulerModel.test.ts 直接测）。
 *
 * 几条约定（docs/redesign/storage/SPEC.md「Ruler card」）：
 * - 一根柱子 = 一个日历天（没记录的日子也占一格，横轴才是真实的时间）；柱子窄到 3 个设备像素以下时按周合并，
 *   每周一根，从今天往前每 7 天一组（最早那组可能不满 7 天）。
 * - 记录不满 14 天：横轴固定 14 格，从第一天开始，今天以后的是占位格（future）。
 * - 自下而上：已压缩 → 原图 → 下次维护要省的部分（斜线）→ 要删的部分（斜线 + 虚线框）→ ≈压缩前（只有轮廓的帽）。
 *   ≈压缩前 = 已压缩帧数 × 最近原图的单帧大小（估算），帽高 = 它 − 已压缩的实际字节。
 * - 预览（斜线）按 model.ts 的 dayFates 在客户端估；数字（帧数、日期）一律以后端 maintenance.preview 为准。
 */
import {
  addDays,
  dayFates,
  fillDays,
  type DayFate,
  type MaintenancePolicy,
  type StorageDay,
  type StorageFrames,
} from "./model";

/** 记录不满这么多天时横轴固定这么多格 */
export const YOUNG_SLOTS = 14;
/** 柱子窄于这么多设备像素就按周合并 */
export const MIN_COL_DEV = 3;
export const KB = 1024;
export const MB = 1024 * KB;
export const GB = 1024 * MB;

export type RangeKey = "30" | "90" | "all";
export type Mode = "bytes" | "frames";
export type SegKind = "cmp" | "raw" | "save" | "del" | "ghost";

/** 一根柱子自下而上的各段（字节或帧数） */
export type Parts = Record<SegKind, number>;

export type Col = {
  /** 覆盖的日历天（含两端）；每天一根时 from === to */
  from: string;
  to: string;
  days: number;
  count: number;
  bytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
  starredBytes: number;
  /** ≈ 已压缩的那些帧压缩前的大小（估算）；没有原图单帧大小时 = 已压缩的实际字节 */
  original: number;
  /** 下次维护（客户端估算）：压缩几帧、省多少；删几帧、腾出多少 */
  compressFrames: number;
  compressSave: number;
  expireFrames: number;
  expireBytes: number;
  /** 按字节 / 按帧数的各段 */
  b: Parts;
  f: Parts;
  /** 今天以后的占位格（记录不满 14 天） */
  future: boolean;
  /** 含今天 */
  today: boolean;
  /** 这一格里最近有记录的那天（点柱子打开它）；没有记录 = null */
  last: string | null;
};

const ZERO: Parts = Object.freeze({ cmp: 0, raw: 0, save: 0, del: 0, ghost: 0 });
const KINDS: readonly SegKind[] = ["cmp", "raw", "save", "del", "ghost"];

/** 记录天数下有意义的范围：满 45 天才给「30 天」，满 120 天才给「90 天」（差得不多时两个标签几乎一样）；「全部」总在 */
export function rangeOptions(recordedDays: number): RangeKey[] {
  const out: RangeKey[] = [];
  if (recordedDays >= 45) out.push("30");
  if (recordedDays >= 120) out.push("90");
  out.push("all");
  return out;
}

/** 范围的第一天（含） */
export function rangeStart(range: RangeKey, today: string, first: string): string {
  if (range === "30") return addDays(today, -29);
  if (range === "90") return addDays(today, -89);
  return first;
}

function emptyCol(day: string, future: boolean, today: string): Col {
  return {
    from: day,
    to: day,
    days: 1,
    count: 0,
    bytes: 0,
    compressedCount: 0,
    compressedBytes: 0,
    starredCount: 0,
    starredBytes: 0,
    original: 0,
    compressFrames: 0,
    compressSave: 0,
    expireFrames: 0,
    expireBytes: 0,
    b: { ...ZERO },
    f: { ...ZERO },
    future,
    today: day === today,
    last: null,
  };
}

/** 一天 → 一根柱子（fate = 这一天按当前设置下次维护的命运；没有设置时 null） */
export function dayCol(d: StorageDay, fate: DayFate | null, rawPerFrame: number | null, today: string): Col {
  const col = emptyCol(d.day, false, today);
  const rawBytes = Math.max(0, d.bytes - d.compressedBytes);
  const rawCount = Math.max(0, d.count - d.compressedCount);
  const original = rawPerFrame != null ? d.compressedCount * rawPerFrame : d.compressedBytes;
  const ghost = Math.max(0, original - d.compressedBytes);
  Object.assign(col, {
    count: d.count,
    bytes: d.bytes,
    compressedCount: d.compressedCount,
    compressedBytes: d.compressedBytes,
    starredCount: d.starredCount,
    starredBytes: d.starredBytes,
    original,
    last: d.count > 0 ? d.day : null,
  });
  if (fate?.fate === "expire" && fate.frames > 0) {
    // 要删的那部分整段斜线；留下的（收藏）先算原图，再算已压缩
    const del = Math.min(d.bytes, Math.max(0, fate.reclaim));
    const kept = d.bytes - del;
    const keptRaw = Math.min(kept, rawBytes);
    col.b = { cmp: kept - keptRaw, raw: keptRaw, save: 0, del, ghost: 0 };
    const delN = Math.min(d.count, fate.frames);
    const keptN = d.count - delN;
    const keptRawN = Math.min(keptN, rawCount);
    col.f = { cmp: keptN - keptRawN, raw: keptRawN, save: 0, del: delN, ghost: 0 };
    col.expireFrames = delN;
    col.expireBytes = del;
  } else if (fate?.fate === "compress" && fate.frames > 0) {
    const save = Math.min(rawBytes, Math.max(0, fate.reclaim));
    col.b = { cmp: d.compressedBytes, raw: rawBytes - save, save, del: 0, ghost };
    col.f = { cmp: d.compressedCount, raw: rawCount, save: 0, del: 0, ghost: 0 };
    col.compressFrames = fate.frames;
    col.compressSave = save;
  } else {
    col.b = { cmp: d.compressedBytes, raw: rawBytes, save: 0, del: 0, ghost };
    col.f = { cmp: d.compressedCount, raw: rawCount, save: 0, del: 0, ghost: 0 };
  }
  return col;
}

/**
 * 按范围截取的每日柱子。记录不满 14 天（且看「全部」）时补成 14 格：今天以后的是占位格。
 * policy = 当前（已保存的）维护设置；还在读时 null（不画预览）。
 */
export function buildCols(input: {
  days: readonly StorageDay[];
  frames: StorageFrames;
  today: string;
  policy: MaintenancePolicy | null;
  rawPerFrame: number | null;
  range: RangeKey;
  recordedDays: number;
  /** 已压缩的帧当时用的单张目标体积（KB）：传给 dayFates，「单张目标体积」影响预览估算 */
  measuredTargetKb?: number;
}): Col[] {
  const { days, frames, today, policy, rawPerFrame, range, recordedDays, measuredTargetKb } = input;
  const filled = fillDays(days, today);
  if (!filled.length) return [];
  const fates = policy ? dayFates(filled, frames, today, policy, measuredTargetKb) : null;
  const from = rangeStart(range, today, filled[0].day);
  const cols: Col[] = [];
  filled.forEach((d, i) => {
    if (d.day >= from) cols.push(dayCol(d, fates?.[i] ?? null, rawPerFrame, today));
  });
  if (range === "all" && recordedDays < YOUNG_SLOTS) {
    const end = addDays(filled[0].day, YOUNG_SLOTS - 1);
    for (let k = addDays(cols[cols.length - 1].to, 1); k <= end; k = addDays(k, 1)) cols.push(emptyCol(k, true, today));
  }
  return cols;
}

/** 每周一根：从最后一格（今天）往前每 7 格一组，最早那组可能不满 7 天 */
export function weekly(cols: readonly Col[]): Col[] {
  const out: Col[] = [];
  for (let end = cols.length; end > 0; end -= 7) {
    const group = cols.slice(Math.max(0, end - 7), end);
    out.unshift(mergeCols(group));
  }
  return out;
}

function mergeCols(group: readonly Col[]): Col {
  const first = group[0];
  const lastCol = group[group.length - 1];
  const sum = (pick: (c: Col) => number) => group.reduce((s, c) => s + pick(c), 0);
  const parts = (key: "b" | "f") => {
    const p = { ...ZERO };
    for (const c of group) for (const k of KINDS) p[k] += c[key][k];
    return p;
  };
  let last: string | null = null;
  for (const c of group) if (c.last && (!last || c.last > last)) last = c.last;
  return {
    from: first.from,
    to: lastCol.to,
    days: sum((c) => c.days),
    count: sum((c) => c.count),
    bytes: sum((c) => c.bytes),
    compressedCount: sum((c) => c.compressedCount),
    compressedBytes: sum((c) => c.compressedBytes),
    starredCount: sum((c) => c.starredCount),
    starredBytes: sum((c) => c.starredBytes),
    original: sum((c) => c.original),
    compressFrames: sum((c) => c.compressFrames),
    compressSave: sum((c) => c.compressSave),
    expireFrames: sum((c) => c.expireFrames),
    expireBytes: sum((c) => c.expireBytes),
    b: parts("b"),
    f: parts("f"),
    future: group.every((c) => c.future),
    today: group.some((c) => c.today),
    last,
  };
}

/* ---------------- 几何 ---------------- */

export type ColGeom = {
  /** 柱宽（设备像素，每根一样宽） */
  cw: number;
  /** 柱间空隙（设备像素） */
  gap: number;
  /** 每格的宽度（设备像素，非整数） */
  step: number;
};

/** n 格排进 plot 个设备像素宽：柱宽一样、取整；宽柱子（≥ 8 CSS px 的格）空 2 CSS px，否则 1 个设备像素；最宽 18 CSS px */
export function colGeom(n: number, plot: number, dpr: number): ColGeom {
  const step = n > 0 ? plot / n : plot;
  const gap = step >= 8 * dpr ? Math.max(1, Math.round(2 * dpr)) : 1;
  const cw = Math.max(1, Math.min(Math.floor(step) - gap, Math.round(18 * dpr)));
  return { cw, gap, step };
}

/** 每天一根会不会太窄（< 3 个设备像素）→ 该按周合并 */
export function needsWeekly(n: number, plot: number, dpr: number): boolean {
  if (n <= YOUNG_SLOTS) return false;
  return colGeom(n, plot, dpr).cw < MIN_COL_DEV;
}

/** 第 i 格柱子的左边（设备像素，相对图区左边） */
export function colLeft(i: number, g: ColGeom): number {
  const a = Math.round(i * g.step);
  const b = Math.round((i + 1) * g.step) - g.gap;
  return a + Math.max(0, Math.floor((b - a - g.cw) / 2));
}

/** 横坐标（设备像素，相对图区左边）→ 第几格；越界夹到两端 */
export function colAt(x: number, n: number, g: ColGeom): number {
  if (n <= 0) return -1;
  return Math.max(0, Math.min(n - 1, Math.floor(x / g.step)));
}

/* ---------------- 堆叠 ---------------- */

export type Seg = { kind: SegKind; v: number };

/**
 * 一根柱子自下而上的段（值 > 0 的）；帧数模式没有「省」的斜线和压缩前的帽；showGhost = false 时不画帽（预览时）；
 * 有斜线（下次维护要省 / 要删）的柱子也不画帽：轮廓叠在斜线上读不出来
 */
export function stackOf(col: Col, mode: Mode, showGhost: boolean): Seg[] {
  const p = mode === "bytes" ? col.b : col.f;
  const hatched = p.save + p.del > 0;
  const out: Seg[] = [];
  for (const kind of KINDS) {
    if (kind === "ghost" && (!showGhost || mode !== "bytes" || hatched)) continue;
    if (p[kind] > 0) out.push({ kind, v: p[kind] });
  }
  return out;
}

/** 纵轴最大值用：总高（字节模式总把帽算进去，预览开关帽时刻度不跳） */
export function colTotal(col: Col, mode: Mode): number {
  const p = mode === "bytes" ? col.b : col.f;
  return p.cmp + p.raw + p.save + p.del + (mode === "bytes" ? p.ghost : 0);
}

export type SegPx = { kind: SegKind; /** 段底离基线多高（设备像素） */ bottom: number; h: number };

/**
 * 段 → 设备像素：按累计值取整（每段的顶 = round(累计 / yMax × ph)），有值的段至少 1 像素；
 * 两段实心之间空 seam 个像素的缝（两段都高过缝 + 2 才空，矮柱子不切碎）；帽贴着柱顶，不空缝。
 */
export function stackPx(segs: readonly Seg[], yMax: number, ph: number, seam: number): SegPx[] {
  const out: SegPx[] = [];
  let cum = 0;
  let prevTop = 0;
  for (const s of segs) {
    if (s.v <= 0) continue;
    cum += s.v;
    let top = Math.round((cum / Math.max(1e-9, yMax)) * ph);
    if (top <= prevTop) top = prevTop + 1;
    let bottom = prevTop;
    const prev = out[out.length - 1];
    if (prev && s.kind !== "ghost" && seam > 0 && top - bottom > seam + 2 && prev.h > seam + 2) bottom += seam;
    out.push({ kind: s.kind, bottom, h: top - bottom });
    prevTop = top;
  }
  return out;
}

/* ---------------- 纵轴 ---------------- */

export type Axis = {
  /** 刻度值（从 0 开始，线性，3–4 个） */
  ticks: number[];
  /** 刻度用的单位（字节模式 GB / MB / KB；帧数模式空） */
  unit: "GB" | "MB" | "KB" | "";
  /** 顶端 = ticks 的最后一个 */
  max: number;
};

function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return ([1, 2, 2.5, 5, 10].find((c) => c >= f - 1e-9) ?? 10) * p;
}

/** 2 或 3 格里挑顶端最贴近最大值的一组（同顶端时多一格）；值在 unit 下 */
function niceTicks(m: number): { n: number; st: number } {
  let best: { n: number; st: number } | null = null;
  for (const k of [3, 2]) {
    const st = niceStep(m / k);
    const n = Math.max(1, Math.ceil(m / st - 1e-9));
    if (!best || n * st < best.n * best.st - 1e-9) best = { n, st };
  }
  return best!;
}

/** 整齐的纵轴：字节按最大值选 GB / MB / KB，一根轴只用一个单位，不出现「1000 MB」（换成 GB） */
export function axisTicks(vmax: number, mode: Mode): Axis {
  if (mode === "frames") {
    const { n, st } = niceTicks(Math.max(vmax, 1));
    return { ticks: Array.from({ length: n + 1 }, (_, k) => k * st), unit: "", max: n * st };
  }
  const v = Math.max(vmax, 1);
  const order = [
    ["KB", KB],
    ["MB", MB],
    ["GB", GB],
  ] as const;
  let u = v >= 0.9 * GB ? 2 : v >= 0.9 * MB ? 1 : 0;
  for (;;) {
    const [unit, size] = order[u];
    const { n, st } = niceTicks(v / size);
    if (u < 2 && n * st >= 1000) {
      u += 1;
      continue;
    }
    return { ticks: Array.from({ length: n + 1 }, (_, k) => k * st * size), unit, max: n * st * size };
  }
}

/** 刻度文字：最多两位小数、去掉多余的 0；帧数用千分位 */
export function tickLabel(v: number, axis: Axis): string {
  if (v === 0) return "0";
  if (!axis.unit) return Math.round(v).toLocaleString("en-US");
  const size = axis.unit === "GB" ? GB : axis.unit === "MB" ? MB : KB;
  return `${+(v / size).toFixed(2)} ${axis.unit}`;
}

/* ---------------- 状态带 ---------------- */

export type LaneState = "compressed" | "raw" | "compress" | "expire";
export type LaneRun = {
  state: LaneState;
  /** 第几格到第几格（含） */
  from: number;
  to: number;
  /** 覆盖的日历天 */
  days: number;
  bytes: number;
  /** 将压缩 / 将删除：帧数、省多少 / 腾出多少（客户端估算） */
  frames: number;
  save: number;
};

/**
 * 横轴下面的状态带：一段一段的「已压缩 / 原图」，预览时再分出「将压缩 / 将删除」。
 * 没记录的日子跟前一段（开头的跟后一段）；占位格不进状态带。
 * cols 一律是**每天一根**的柱子（每周合并之前）：段的天数、大小不随窗口宽度变；每周一根时由 dayEdge 把段的边界
 * 按天数比例落到周柱子里（和刻度线同一个位置）。
 * 大小按状态加：「已压缩」段加已压缩的字节，「原图」段加原图的字节；已压缩的日子里剩下的原图（收藏等）记到最近的
 * 「原图」段上，反过来也一样 —— 各段加起来 = 同一范围的图例。
 */
export function laneRuns(cols: readonly Col[], previewing: boolean): LaneRun[] {
  const states: (LaneState | null)[] = cols.map((c) => {
    if (c.future) return null;
    if (previewing && c.expireFrames > 0) return "expire";
    if (previewing && c.compressFrames > 0) return "compress";
    if (c.count <= 0) return null;
    return c.compressedCount * 2 >= c.count ? "compressed" : "raw";
  });
  const real = cols.filter((c) => !c.future).length;
  if (!real) return [];
  const firstState = states.find((s) => s !== null) ?? "raw";
  let prev: LaneState = firstState;
  const filled = states.slice(0, real).map((s) => (prev = s ?? prev));
  const runs: LaneRun[] = [];
  /** 别的状态那一半：[第几段, 记到哪种状态, 帧, 字节] */
  const rest: [number, LaneState, number, number][] = [];
  filled.forEach((state, i) => {
    const c = cols[i];
    let run = runs[runs.length - 1];
    if (!run || run.state !== state) {
      run = { state, from: i, to: i, days: 0, bytes: 0, frames: 0, save: 0 };
      runs.push(run);
    }
    run.to = i;
    run.days += c.days;
    const rawN = c.count - c.compressedCount;
    const rawB = c.bytes - c.compressedBytes;
    if (state === "expire") {
      run.frames += c.expireFrames;
      run.bytes += c.expireBytes;
    } else if (state === "compress") {
      run.frames += c.compressFrames;
      run.save += c.compressSave;
      run.bytes += c.bytes;
    } else if (state === "compressed") {
      run.frames += c.compressedCount;
      run.bytes += c.compressedBytes;
      if (rawB > 0) rest.push([runs.length - 1, "raw", rawN, rawB]);
    } else {
      run.frames += rawN;
      run.bytes += rawB;
      if (c.compressedBytes > 0) rest.push([runs.length - 1, "compressed", c.compressedCount, c.compressedBytes]);
    }
  });
  for (const [at, state, n, b] of rest) {
    let best = -1;
    runs.forEach((r, j) => {
      if (r.state === state && (best < 0 || Math.abs(j - at) < Math.abs(best - at))) best = j;
    });
    if (best >= 0) {
      runs[best].frames += n;
      runs[best].bytes += b;
    }
  }
  return runs;
}

/** 每日格 → 它落在当前哪根柱子里、是那根的第几天（共几天）；每天一根时就是自己 */
export type DaySlot = { col: number; k: number; n: number };
export function daySlots(cols: readonly Col[]): DaySlot[] {
  const out: DaySlot[] = [];
  cols.forEach((c, j) => {
    for (let k = 0; k < c.days; k++) out.push({ col: j, k, n: c.days });
  });
  return out;
}

/**
 * 一个每日格的左 / 右边（设备像素，相对图区左边）：在柱子的边上就是柱子的边；在一周中间时按天数比例落在格里，
 * 位置和刻度线（RulerChart 的 lineX）一样 —— 右边 = 线的左边，左边 = 线的右边（线宽 bw）。
 */
export function dayEdge(s: DaySlot, side: "l" | "r", g: ColGeom, bw: number): number {
  if (side === "l" && s.k === 0) return colLeft(s.col, g);
  if (side === "r" && s.k === s.n - 1) return colLeft(s.col, g) + g.cw;
  const x = Math.round((s.col + (side === "l" ? s.k : s.k + 1) / s.n) * g.step) - Math.ceil(g.gap / 2);
  return side === "l" ? x + bw : x;
}

/**
 * 文字宽度的粗估（CSS px，12px 字），按页面字体实测校准：空格 ≈ 3.5、「·」≈ 4、拉丁 / 数字 / ≈ – ≈ 6.6、中文 12，另加 4。
 * 以前空格和「·」都按 6.5 算，「原图 · 32 天 · 12.25 GB」实际约 125px 却估成 150px，最常见的宽度下就退成了不带大小的短句。
 */
export const textW = (s: string) =>
  [...s].reduce((w, ch) => w + (ch === " " ? 3.5 : ch === "·" ? 4 : /[!-~≈–]/.test(ch) ? 6.6 : 12), 0) + 4;

/** 从长到短挑第一个放得下的（状态带的字：完整 → 去掉大小 → 只剩状态 → 不写），都放不下 = null */
export function fitText(variants: readonly string[], avail: number): string | null {
  return variants.find((v) => textW(v) <= avail) ?? null;
}

/* ---------------- 像素星 ---------------- */

/** 这根柱子有没有资格画星：有收藏、而且不是整根都要删 */
export const starGlyph = (c: Col) => c.starredCount > 0 && c.count - c.expireFrames > 0;

/**
 * 像素星只在每天一根、柱子够宽、而且稀少时画（≤ 5 个，或不超过可见柱子的 10%）；
 * 每周一根 / 30、90 天里几乎每格都有收藏时星星就成了一排珊瑚点，这时收藏只写在图例和提示里
 */
export function starsShown(cols: readonly Col[], weekly: boolean, wide: boolean): boolean {
  if (weekly || !wide) return false;
  let real = 0;
  let n = 0;
  for (const c of cols) {
    if (c.future) continue;
    real += 1;
    if (starGlyph(c)) n += 1;
  }
  return n <= Math.max(5, real * 0.1);
}

/* ---------------- 键盘 ---------------- */

export type KeyAct = { kind: "move"; i: number } | { kind: "open"; i: number | null } | { kind: "close" } | null;

/**
 * 图区的键盘：←/→ 换一格、Home / End 到最早 / 今天、Enter 打开那天、Esc 关掉提示（没有提示时不管，让上层处理）。
 * kbd / hover = 现在键盘 / 鼠标选中的格；lastReal = 最后一个有数据的格（之后是占位格）。
 */
export function chartKey(key: string, kbd: number | null, hover: number | null, lastReal: number): KeyAct {
  if (lastReal < 0) return null;
  const cur = kbd ?? hover ?? lastReal;
  if (key === "ArrowLeft") return { kind: "move", i: Math.max(0, cur - 1) };
  if (key === "ArrowRight") return { kind: "move", i: Math.min(lastReal, cur + 1) };
  if (key === "Home") return { kind: "move", i: 0 };
  if (key === "End") return { kind: "move", i: lastReal };
  if (key === "Enter") return { kind: "open", i: kbd ?? hover };
  if (key === "Escape") return kbd !== null || hover !== null ? { kind: "close" } : null;
  return null;
}

/* ---------------- 刻度线标签 ---------------- */

export type MarkBox = { x: number | null; w: number };
export type MarkPlace = { left: number; side: "l" | "r" | "edge" };

/**
 * 刻度线上的标签：默认贴在线左边（受影响的是线左边、更早的数据）；左边放不下或和已放的标签 / 别的竖线相撞就换到右边，
 * 右边也撞就继续往右挪到空处。x = null 的（线在图外：比最早的记录还早 / 不过期的说明）最后放，从最左找第一个空处。
 * 坐标都是 CSS px，相对图区容器；lines = 图上所有竖线的位置（标签不压线）。
 */
export function placeMarks(
  marks: readonly MarkBox[],
  left: number,
  right: number,
  pad = 6,
  space = 12,
  lines: readonly number[] = [],
): MarkPlace[] {
  type Box = { l: number; r: number; m: number };
  const boxes: Box[] = lines.map((x) => ({ l: x, r: x, m: pad }));
  const out: MarkPlace[] = new Array(marks.length);
  const hit = (l: number, w: number) => boxes.filter((b) => !(l + w + b.m <= b.l || l - b.m >= b.r));
  /** 从 l 往右找第一个不撞的位置 */
  const slide = (l: number, w: number) => {
    for (let guard = 0; guard < 64; guard++) {
      const hs = hit(l, w);
      if (!hs.length) break;
      l = Math.max(...hs.map((b) => b.r + b.m));
    }
    return Math.max(left, Math.min(l, right - w));
  };
  const order = marks
    .map((_, i) => i)
    .filter((i) => marks[i].x != null)
    .sort((a, b) => marks[a].x! - marks[b].x!);
  for (const i of order) {
    const { w } = marks[i];
    const x = marks[i].x!;
    let l = x - pad - w;
    let side: "l" | "r" = "l";
    if (l < left || hit(l, w).length) {
      side = "r";
      l = slide(x + pad, w);
    }
    out[i] = { left: l, side };
    boxes.push({ l, r: l + w, m: space });
  }
  marks.forEach((m, i) => {
    if (m.x != null) return;
    const l = slide(left, m.w);
    out[i] = { left: l, side: "edge" };
    boxes.push({ l, r: l + m.w, m: space });
  });
  return out;
}

/* ---------------- 横轴 ---------------- */

/** 哪几格里有某个月的 1 号（月份刻度）：返回 [格, 那个 1 号的日期键] */
export function monthStarts(cols: readonly Col[]): [number, string][] {
  const out: [number, string][] = [];
  cols.forEach((c, i) => {
    if (c.from.endsWith("-01")) out.push([i, c.from]);
    else if (c.to.slice(0, 7) !== c.from.slice(0, 7)) out.push([i, `${c.to.slice(0, 7)}-01`]);
  });
  return out;
}

/* ---------------- 文案用的小工具 ---------------- */

/** 天数 → { n, unit }：365 的整数倍按年，否则按天（刻度线标签、当前设置那句话用） */
export function ageParts(days: number): { n: number; unit: "day" | "year" } {
  if (days >= 365 && days % 365 === 0) return { n: days / 365, unit: "year" };
  return { n: days, unit: "day" };
}

/** 日期键 → 2026/4/20 */
export function ymd(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return `${y}/${m}/${d}`;
}

/** 日期键 → 4/20（不同年份时 2025/4/20） */
export function md(key: string, today: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return key.slice(0, 4) === today.slice(0, 4) ? `${m}/${d}` : `${y}/${m}/${d}`;
}
