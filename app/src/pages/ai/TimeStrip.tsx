/**
 * D03 · 时间带（规格 §2.9 / §3.1）：过程行下面、正文上面一条按应用着色的压缩时间带。
 * - TimeStrip：纯展示（不读 assistant-ui / AiPageContext），harness 的运行中场景直接用它；
 * - TurnTimeStrip：容器，读 useTurnStrip()、useTurnEvidence()、useHoveredAnchor、palette、nav；D 的 TurnAnchor 传 mode 和完成态点带的动作。
 *
 * 结构（自上而下）：周标签行 18 →（钉子道 14 → 带 20 / 来源 48 → 墨线、刻度 22）→ 图例（只在完成态，上距 12 + 固定行高）。
 * 高度只由这几个盒子的 CSS 决定、和内容无关：图例不换行，宽 ≥ 600 一行 18（应用放不下的收成「+N」），< 600 固定两行 38
 * （strip.css 的 @container aim-ts）；覆盖还没回来时的占位（StripPlaceholder）画同样几个空盒子，所以占位和就绪的带在任何语言、栏宽下都一样高。
 * - 带：每个 run 一颗圆角 3 的「日段」（SVG clipPath），底轨 --ts-track，格子按应用色（stripCells）；≥ 24h 的空白是 48px 斜纹块写时长，
 *   6–24h 的是 6px 断口（只有悬停提示），周界 14px；
 * - 钉子（引用的帧，带上方珊瑚竖钉）、墨线（引用的动态，带下）、刻度（每天最长那一截的起点）；悬停双向联动走页面级 evidence.hover；
 * - 运行中：没读到的格是幽灵灰，前沿竖线 +「读到 …」，正在细读的帧画成闪光晕的钉组；
 * - 完成态点带（任意处）= 展开来源（D 传 onOpenSources）；来源模式带加高到 48，聚光、滚轮缩放（1–8×）· 拖动平移，点有记录处跳时间线。
 * 读屏：根 role="img" + 「查询的时间范围：…」；钉子 / 墨线 / 刻度 aria-hidden（正文 chip、页脚「来源 ›」是它们的键盘等价物）。
 * 样式在 strip.css（.aim-ts 前缀，只用 token / 局部变量；没有 transform）。
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FC,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type Ref,
} from "react";
import { currentLang, t, tf, useT } from "../../i18n";
import { useAppPalette } from "../../timeline/appColor";
import { anchorKey, type Anchor } from "./anchors";
import { useAiPage, useHoveredAnchor } from "./context";
import { clockOf, dateRangeText, shortDate } from "./dateFormat";
import { buildCells, cellShares, cellWinners, snapToRecorded, type StripCell } from "./stripCells";
import type { AxisPiece, AxisWeek, TimeAxis } from "./timeAxis";
import { formatDuration } from "./toolPresenter";
import type { EvidenceKey } from "./types";
import { useTurnEvidence } from "./useEvidence";
import { useTurnStrip, type TurnStripModel } from "./useTurnStrip";
import "./strip.css";

export type StripMode = "running" | "done" | "sources";
/** 已按 4px / 15s 合组；组件只负责画。times：组里每一帧的时刻（和 ids 同序，悬停标签写「16:55 · 17:25」用；不给就都按 at） */
export type StripPin = { ids: number[]; at: number; times?: readonly number[] };
export type StripSegMark = { id: number; start: number; end: number };
export type TimeStripProps = {
  turnId: string;
  axis: TimeAxis;
  cells: readonly StripCell[];
  /** palette.color(id) ?? "var(--ts-rest)" */
  color(appId: string | null): string;
  mode: StripMode;
  /** 完成 / 来源：引用的帧 */
  pins: readonly StripPin[];
  /** 完成 / 来源：引用的动态 */
  segMarks: readonly StripSegMark[];
  /** 运行中 */
  front?: number | null;
  /** 运行中正在看的帧 */
  hot?: readonly { id: number; at: number }[];
  /** 来自 useHoveredAnchor */
  hovered?: Anchor | null;
  legend?: { apps: { appId: string; name: string }[]; rest: boolean; gaps: boolean } | null;
  /** 运行中 false */
  linkEnabled: boolean;
  /** 完成态：点带（任意处）= 和页脚「来源 ›」同一个动作 */
  onOpenSources?(): void;
  /** 来源模式：点带上有记录处 → 跳时间线（容器再按覆盖数据 snap 到最近的有帧的桶） */
  onPickTime?(ms: number): void;
  /** 来源模式缩放 / 平移 */
  onView?(view: { x0: number; k: number }): void;
  view?: { x0: number; k: number };
  weekLabel(week: AxisWeek): { name: string | null; range: string };
  /** 钉子 / 墨线的悬停（容器写进页面级 evidence.hover）：进 on=true，出 on=false */
  onHover?(key: EvidenceKey, on: boolean): void;
  /** 这一轮的 startedAt：读屏标签里的日期区间跨年时带年份（不给 = 现在） */
  now?: number | null;
  /** data-ready：覆盖到了、颜色稳定了（harness 等它再截图）；纯展示用时不给 = 就绪 */
  ready?: boolean;
  /** 根节点（容器量宽、懒加载用） */
  rootRef?: Ref<HTMLDivElement>;
};

/* =====================================================================
   几何常量（稿子 + 打磨记录；非栅格值照稿子写 px）
   ===================================================================== */

/** 钉子道高（带顶 = 14） */
const PINS = 14;
const BAND_H: Record<StripMode, number> = { running: 20, done: 20, sources: 48 };
/** 钉组：屏幕 x 相差 < 4px 或时刻相差 ≤ 15 秒合成一组；组内最多画 3 根，间距 3.5px */
const PIN_GROUP_PX = 4;
const PIN_GROUP_MS = 15_000;
const PIN_MAX = 3;
const PIN_GAP = 3.5;
/** 刻度：和上一个间距 < 34px、或离右边不到 28px 的丢掉；字比这宽时（英文「Nov 14」≈ 38px）按估计的字宽 + 6 算，右边也按字宽留 */
const TICK_MIN_GAP = 34;
const TICK_RIGHT_PAD = 28;
const TICK_PAD = 6;
/** 刻度字号（--fs-2）、斜纹块时长 / 图例字号（--fs-3） */
const TICK_PX = 11;
const GAP_TEXT_PX = 12;
/** 墨线最小宽（零长度的动态画成一点） */
const MARK_MIN_W = 3;
/** 点击：按下到抬起移动不到这么多才算点（拖动不算） */
const CLICK_SLOP = 4;
/** 放大时双击复原：两下点击之间最多隔这么久 */
const DOUBLE_CLICK_MS = 260;
/** 来源模式缩放上限（5 分钟桶的分辨率） */
export const MAX_ZOOM = 8;
/** 周标签之间至少留这么宽 */
const LABEL_GAP = 8;
/** 整天都在斜纹块里（容差 1 小时）才在斜纹块下写那一天 */
const MISS_SLACK_MS = 3600_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3600_000;

const r2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 来源模式的视图（屏幕 x = (x − x0)·k）夹好：k ∈ [1, 8]，x0 ∈ [0, width·(1 − 1/k)] */
export function clampView(view: { x0: number; k: number }, width: number): { x0: number; k: number } {
  const k = clamp(Number.isFinite(view.k) ? view.k : 1, 1, MAX_ZOOM);
  const x0 = clamp(Number.isFinite(view.x0) ? view.x0 : 0, 0, Math.max(0, width * (1 - 1 / k)));
  return { x0, k };
}

/** 引用帧 → 钉组：按时刻排序，屏幕 x 相差 < 4px 或时刻相差 ≤ 15 秒的并成一组（at = 组的中间时刻） */
export function groupPins(items: readonly { id: number; at: number }[], x: (ms: number) => number): StripPin[] {
  const sorted = [...items].filter((item) => Number.isFinite(item.at)).sort((a, b) => a.at - b.at || a.id - b.id);
  const groups: { ids: number[]; times: number[] }[] = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    const prevAt = last?.times[last.times.length - 1];
    if (last && prevAt != null && (Math.abs(x(item.at) - x(prevAt)) < PIN_GROUP_PX || item.at - prevAt <= PIN_GROUP_MS)) {
      if (!last.ids.includes(item.id)) {
        last.ids.push(item.id);
        last.times.push(item.at);
      }
    } else {
      groups.push({ ids: [item.id], times: [item.at] });
    }
  }
  return groups.map((g) => ({ ids: g.ids, times: g.times, at: (g.times[0] + g.times[g.times.length - 1]) / 2 }));
}

/**
 * 钉组悬停标签：一根写「16:55」，多根写「16:55 · 17:25」（同一分钟的只写一次）。
 * only：悬停来自正文的某一颗 chip 时只写它引用的那几根（稿子 hover.png：悬停 17:25 的 chip，11/14 那组双钉一起长高、
 * 标签只写「17:25」）；悬停钉组本身时 only 就是整组
 */
export function pinLabel(pin: StripPin, only?: readonly number[] | null): string {
  const all = pin.times?.length ? pin.times : [pin.at];
  const picked = only && pin.times?.length === pin.ids.length ? all.filter((_, i) => only.includes(pin.ids[i])) : [];
  const clocks: string[] = [];
  for (const ms of picked.length ? picked : all) {
    const clock = clockOf(ms);
    if (!clocks.includes(clock)) clocks.push(clock);
  }
  return clocks.join(" · ");
}

/**
 * 墨线 / 裸时间细条的横向范围：夹在带里（来源模式放大后一段动态会伸出两边，伸出去的部分会让线程视口横向滚动），
 * 不足 3px 的画成以中点为心的 3px 一点（也夹在带里）
 */
export function markSpan(a: number, b: number, width: number): { left: number; w: number } {
  const lo = clamp(Math.min(a, b), 0, width);
  const hi = clamp(Math.max(a, b), 0, width);
  if (hi - lo >= MARK_MIN_W) return { left: lo, w: hi - lo };
  return { left: clamp((lo + hi) / 2 - MARK_MIN_W / 2, 0, Math.max(0, width - MARK_MIN_W)), w: MARK_MIN_W };
}

/** 斜纹块里写的时长放得下吗：估计的字宽 ≤ 块宽 − 4（窄栏里块缩到 28px 时「38 小时」不写，悬停提示里有） */
export function gapTextFits(text: string, w: number): boolean {
  return textWidth(text, GAP_TEXT_PX) <= w - 4;
}

/** 斜纹块里写的时长：< 72 小时写「{n} 小时」，否则「{n} 天」（四舍五入） */
export function gapLabel(ms: number): string {
  const hours = ms / HOUR_MS;
  return hours < 72 ? tf("{n} 小时", { n: Math.round(hours) }) : tf("{n} 天", { n: Math.round(ms / DAY_MS) });
}

/** 「11/10 23:10–11/11 09:30」：同一天只写一次日期 */
function spanText(start: number, end: number): string {
  const a = new Date(start);
  const b = new Date(end);
  const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  return sameDay ? `${shortDate(start)} ${clockOf(start)}–${clockOf(end)}` : `${shortDate(start)} ${clockOf(start)}–${shortDate(end)} ${clockOf(end)}`;
}

const dayStart = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const nextDay = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

export type StripTick = { x: number; text: string; miss: boolean };

/**
 * 刻度：窗口里每个本地日，写在当天最长那一截 run 的起点；整天都在一个斜纹块里 → 斜纹块左边 +1，淡色（is-miss）。
 * 从左到右过一遍，和上一个间距 < max(34, 上一个的字宽 + 6) 或 x > width − max(28, 字宽) 的丢掉（字宽按 textWidth 估，英文日期比
 * 「11/14」宽，窄栏里不能挨上、不能伸出右边）。sx = 屏幕坐标变换（来源模式缩放）
 */
export function stripTicks(axis: TimeAxis, sx: (x: number) => number = (x) => x): StripTick[] {
  const { start: w0, end: w1 } = axis.window;
  const raw: StripTick[] = [];
  for (let day = dayStart(w0), guard = 0; day < w1 && guard < 400; day = nextDay(day), guard += 1) {
    const da = Math.max(day, w0);
    const db = Math.min(nextDay(day), w1);
    let best: AxisPiece | null = null;
    let bestLen = 0;
    for (const piece of axis.pieces) {
      if (piece.kind !== "run") continue;
      const len = Math.min(piece.end, db) - Math.max(piece.start, da);
      if (len > bestLen) {
        bestLen = len;
        best = piece;
      }
    }
    if (best) {
      raw.push({ x: sx(axis.x(Math.max(best.start, da))), text: shortDate(day), miss: false });
      continue;
    }
    const gap = axis.pieces.find((p) => p.kind === "gap" && p.start <= day + MISS_SLACK_MS && p.end >= nextDay(day) - MISS_SLACK_MS);
    if (gap) raw.push({ x: sx(gap.x + 1), text: shortDate(day), miss: true });
  }
  const out: StripTick[] = [];
  let lastX = -Infinity;
  let lastW = 0;
  for (const tick of raw.sort((a, b) => a.x - b.x)) {
    const w = textWidth(tick.text, TICK_PX);
    if (tick.x < 0 || tick.x - lastX < Math.max(TICK_MIN_GAP, lastW + TICK_PAD) || tick.x > axis.width - Math.max(TICK_RIGHT_PAD, w)) continue;
    out.push({ ...tick, x: r2(tick.x) });
    lastX = tick.x;
    lastW = w;
  }
  return out;
}

/* ---------------- 周标签 ---------------- */

/**
 * 文字宽的估计（实测之前、静态渲染时用；宁宽勿窄，按 Windows 微软雅黑实测校过：11px「Nov 14」37.9、「11/14」30.5）：
 * 中日韩字 1em、大写 .75em、空格（含窄空格）.3em、/ . : , · .4em、其它（数字、小写）.6em
 */
export function textWidth(text: string, px: number): number {
  let w = 0;
  for (const ch of text) {
    if (/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) w += px;
    else if (/[\s\u00a0\u2009\u202f]/.test(ch)) w += px * 0.3;
    else if (/[A-Z]/.test(ch)) w += px * 0.75;
    else if (/[/.:,\u00b7]/.test(ch)) w += px * 0.4;
    else w += px * 0.6;
  }
  return w;
}

export type WeekLabel = { key: string; name: string | null; range: string; left: number; showRange: boolean };

/**
 * 周标签的摆法：左标签 x = 该周起点；之后的 left = min(week.x, width − 实测宽)；和前一个重叠时前一个只留名字不写日期（没有名字就不出）。
 * 窗口 ≤ 1 天：只写一项 dateRangeText（name 为 null）
 */
export function layoutWeekLabels(
  labels: readonly { key: string; x: number; name: string | null; range: string }[],
  width: number,
  measure: (label: { key: string; name: string | null; range: string }, part: "name" | "full") => number,
): WeekLabel[] {
  const out: (WeekLabel & { full: number; nameW: number })[] = [];
  labels.forEach((label, i) => {
    const full = measure(label, "full");
    const nameW = label.name ? measure(label, "name") : 0;
    const left = Math.max(0, i === 0 ? label.x : Math.min(label.x, width - full));
    out.push({ ...label, left, showRange: true, full, nameW });
  });
  for (let i = 1; i < out.length; i += 1) {
    const prev = out[i - 1];
    if (prev.left + prev.full + LABEL_GAP > out[i].left) {
      prev.showRange = false;
      prev.full = prev.nameW;
    }
  }
  return out
    .filter((label) => label.showRange || label.name)
    .map(({ key, name, range, left, showRange }) => ({ key, name, range, left: r2(left), showRange }));
}

/* =====================================================================
   纯展示
   ===================================================================== */

/** 纯展示：harness 的运行中场景直接用它 */
export const TimeStrip: FC<TimeStripProps> = (props) => {
  useT();
  const { turnId, axis, cells, color, mode, pins, segMarks, hovered, legend, linkEnabled, weekLabel } = props;
  const width = axis.width;
  const bandH = BAND_H[mode];
  const view = mode === "sources" && props.view ? clampView(props.view, width) : { x0: 0, k: 1 };
  const sx = (x: number) => (x - view.x0) * view.k;
  const xs = (ms: number) => sx(axis.x(ms));
  // SVG 里的 clipPath / pattern 按 id 引用：带上这一轮的 id 和模式，几颗时间带分别渲染（harness、静态渲染）时也不会撞
  const uid = `ts-${turnId}-${mode}-${useId()}`.replace(/[^a-zA-Z0-9_-]/g, "");
  const clickable = mode === "done" && linkEnabled && !!props.onOpenSources;

  /* ---------- 周标签（先估宽，挂上以后按实测宽重排） ---------- */
  const dayWindow = axis.window.end - axis.window.start <= DAY_MS;
  const labelSpecs = useMemo(() => {
    if (dayWindow) {
      const range = weekLabel({ start: axis.window.start, end: axis.window.end, x: 0, w: width, preset: null }).range;
      return [{ key: "w0", x: 0, name: null, range }];
    }
    // 来源模式放大后：只写看得见的那几周，左边被推出去的那一周贴着左边写
    return axis.weeks.flatMap((week, i) => {
      const a = sx(week.x);
      const b = sx(week.x + week.w);
      if (b <= 0 || a >= width) return [];
      return [{ key: `w${i}`, x: Math.max(0, a), ...weekLabel(week) }];
    });
    // sx 由 view 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, weekLabel, dayWindow, width, view.x0, view.k]);
  const weeksRef = useRef<HTMLDivElement>(null);
  /** 实测宽（按「名字|日期」记，和第几周无关）：名字（含右距 6）、日期 */
  const [measured, setMeasured] = useState<Record<string, { name?: number; range?: number }>>({});
  const labels = layoutWeekLabels(labelSpecs, width, (label, part) => {
    const real = measured[`${label.name ?? ""}|${label.range}`];
    const nameW = label.name ? (real?.name ?? textWidth(label.name, 12) + 6) : 0;
    return part === "name" ? nameW : nameW + (real?.range ?? textWidth(label.range, 12));
  });
  useLayoutEffect(() => {
    const root = weeksRef.current;
    if (!root || typeof root.querySelectorAll !== "function") return;
    const next: Record<string, { name?: number; range?: number }> = {};
    root.querySelectorAll<HTMLElement>(".aim-ts-wk").forEach((el) => {
      const id = el.dataset.sig ?? "";
      const prev = measured[id] ?? {};
      const entry = { ...prev };
      const nameW = el.querySelector("b")?.getBoundingClientRect?.().width ?? 0;
      const rangeW = el.querySelector(".aim-ts-wkr")?.getBoundingClientRect?.().width ?? 0;
      if (nameW > 0) entry.name = nameW + 6;
      if (rangeW > 0) entry.range = rangeW;
      if (Math.abs((entry.name ?? 0) - (prev.name ?? 0)) > 0.5 || Math.abs((entry.range ?? 0) - (prev.range ?? 0)) > 0.5) next[id] = entry;
    });
    if (Object.keys(next).length) setMeasured((current) => ({ ...current, ...next }));
  });

  /* ---------- 钉子、墨线、悬停 ---------- */
  const hoverFrames = hovered?.kind === "frame" ? hovered.ids : null;
  const hoverSegs = hovered?.kind === "seg" ? hovered.ids : null;
  const pinGroups: { pin: StripPin; hot: boolean; live: boolean }[] = [];
  if (mode !== "running") {
    for (const pin of pins) pinGroups.push({ pin, hot: !!hoverFrames && pin.ids.some((id) => hoverFrames.includes(id)), live: false });
  } else if (props.hot?.length) {
    for (const pin of groupPins(props.hot, (ms) => xs(ms))) pinGroups.push({ pin, hot: true, live: true });
  }
  const hoverEnter = (key: EvidenceKey) => () => {
    if (linkEnabled) props.onHover?.(key, true);
  };
  const hoverLeave = (key: EvidenceKey) => () => props.onHover?.(key, false);

  const inView = (x: number) => x >= -2 && x <= width + 2;
  const pinEls: ReactElement[] = [];
  const labelEls: ReactElement[] = [];
  pinGroups.forEach(({ pin, hot, live }, gi) => {
    const cx = xs(pin.at);
    if (!inView(cx)) return;
    const shown = pin.ids.slice(0, PIN_MAX);
    const key = anchorKey(turnId, "frame", pin.ids);
    shown.forEach((id, i) => {
      const left = cx + (i - (shown.length - 1) / 2) * PIN_GAP - 1;
      pinEls.push(
        <span
          key={`p${gi}-${id}`}
          className={`aim-ts-pin${hot ? " is-hot" : ""}${live ? " is-live" : ""}`}
          style={{ left: r2(left) }}
          onMouseEnter={live ? undefined : hoverEnter(key)}
          onMouseLeave={live ? undefined : hoverLeave(key)}
          aria-hidden="true"
        />,
      );
    });
    if (hot) labelEls.push(<PinLabel key={`pl${gi}`} x={cx} width={width} text={pinLabel(pin, live ? null : hoverFrames)} />);
  });

  const markEls: ReactElement[] = [];
  for (const mark of segMarks) {
    const a = xs(mark.start);
    const b = mark.end > mark.start ? xs(mark.end) : a;
    if (b < -2 || a > width + 2) continue;
    const { left, w } = markSpan(a, b, width);
    const hot = !!hoverSegs && hoverSegs.includes(mark.id);
    const key = anchorKey(turnId, "seg", [mark.id]);
    markEls.push(
      <span
        key={`m${mark.id}`}
        className={`aim-ts-mark${hot ? " is-hot" : ""}`}
        style={{ left: r2(left), width: r2(w) }}
        onMouseEnter={hoverEnter(key)}
        onMouseLeave={hoverLeave(key)}
        aria-hidden="true"
      />,
    );
    if (hot && mode === "sources") labelEls.push(<PinLabel key={`ml${mark.id}`} x={left + w / 2} width={width} text={spanText(mark.start, mark.end)} kind="seg" />);
  }
  // 正文裸时间悬停（timeAnchorKey）：带下那一段画成一根加粗的细条
  if (hovered?.kind === "time" && hovered.range) {
    const [s, e] = hovered.range;
    if (e > axis.window.start && s < axis.window.end) {
      const a = xs(Math.max(s, axis.window.start));
      const b = xs(Math.min(e, axis.window.end));
      if (b >= -2 && a <= width + 2) {
        const { left, w } = markSpan(a, b, width);
        markEls.push(<span key="time" className="aim-ts-mark is-hot is-time" style={{ left: r2(left), width: r2(w) }} aria-hidden="true" />);
      }
    }
  }

  /* ---------- 前沿（运行中） ---------- */
  let frontEls: ReactElement | null = null;
  if (mode === "running" && props.front != null && props.front > axis.window.start && props.front <= axis.window.end) {
    const fx = xs(props.front);
    frontEls = (
      <>
        <span className="aim-ts-front" style={{ left: r2(fx - 1) }} aria-hidden="true" />
        <PinLabel x={fx} width={width} text={tf("读到 {time}", { time: `${shortDate(props.front)} ${clockOf(props.front)}` })} kind="front" />
      </>
    );
  }

  /* ---------- 刻度 ---------- */
  const ticks = stripTicks(axis, sx);

  /* ---------- 交互：点 / 拖 / 滚轮 ---------- */
  const bodyRef = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number; x0: number; moved: boolean; id: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const onViewRef = useRef(props.onView);
  onViewRef.current = props.onView;

  const localX = (clientX: number) => clientX - (bodyRef.current?.getBoundingClientRect?.().left ?? 0);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    press.current = { x: event.clientX, y: event.clientY, x0: viewRef.current.x0, moved: false, id: event.pointerId };
    if (mode === "sources" && props.onView && viewRef.current.k > 1) {
      try {
        (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      } catch {
        /* 指针已经没了 */
      }
    }
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.id !== event.pointerId) return;
    const dx = event.clientX - p.x;
    if (!p.moved && Math.hypot(dx, event.clientY - p.y) >= CLICK_SLOP) p.moved = true;
    if (mode === "sources" && p.moved && viewRef.current.k > 1) {
      if (!dragging) setDragging(true);
      onViewRef.current?.(clampView({ x0: p.x0 - dx / viewRef.current.k, k: viewRef.current.k }, width));
    }
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    press.current = null;
    if (dragging) setDragging(false);
    if (!p || p.id !== event.pointerId || p.moved || !linkEnabled) return;
    if (mode === "done") {
      props.onOpenSources?.();
      return;
    }
    if (mode !== "sources") return;
    // 放大了的时候双击复原：第一下先等一等（跳到时间线会离开 AI 页），等不到第二下才跳
    if (pendingPick.current) {
      clearTimeout(pendingPick.current);
      pendingPick.current = 0;
      onViewRef.current?.({ x0: 0, k: 1 });
      return;
    }
    const pick = props.onPickTime;
    if (!pick) return;
    const ax = viewRef.current.x0 + localX(event.clientX) / viewRef.current.k;
    const piece = axis.pieces.find((q) => q.kind === "run" && ax >= q.x && ax <= q.x + q.w);
    const ms = piece ? axis.msAt(ax) : null;
    if (viewRef.current.k <= 1) {
      if (ms != null) pick(ms);
      return;
    }
    pendingPick.current = setTimeout(() => {
      pendingPick.current = 0;
      if (ms != null) pick(ms);
    }, DOUBLE_CLICK_MS) as unknown as number;
  };
  const onPointerCancel = () => {
    press.current = null;
    if (dragging) setDragging(false);
  };
  const pendingPick = useRef(0);
  useEffect(
    () => () => {
      if (pendingPick.current) clearTimeout(pendingPick.current);
    },
    [],
  );

  // 滚轮缩放：只在指针在带上时（非被动监听才能 preventDefault），以指针 x 为中心
  useEffect(() => {
    const el = bodyRef.current;
    if (mode !== "sources" || !el || typeof el.addEventListener !== "function") return;
    const onWheel = (event: WheelEvent) => {
      if (!onViewRef.current || event.ctrlKey) return;
      const current = viewRef.current;
      const k = clamp(current.k * Math.pow(1.15, -event.deltaY / 100), 1, MAX_ZOOM);
      // 已经缩到头（1× 再缩小、8× 再放大）：不拦，让页面照常滚动
      if (Math.abs(k - current.k) < 1e-6) return;
      event.preventDefault();
      const px = event.clientX - el.getBoundingClientRect().left;
      const ax = current.x0 + px / current.k;
      onViewRef.current(clampView({ x0: ax - px / k, k }, width));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [mode, width]);

  /* ---------- 带（SVG） ---------- */
  // 带只在轴、格子、颜色、视图变化时重画（悬停只动钉子 / 墨线，不重排几百个格子）
  const lang = currentLang();
  const band = useMemo(() => (
    <svg className="aim-ts-band" width={width} height={bandH} aria-hidden="true" focusable="false">
      <defs>
        <pattern id={`${uid}h`} width={5} height={5} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect className="aim-ts-hatchline" width={1.1} height={5} />
        </pattern>
        {axis.pieces.map((piece, i) =>
          piece.kind === "run" ? (
            <clipPath key={i} id={`${uid}c${i}`}>
              <rect x={r2(sx(piece.x))} y={0} width={r2(piece.w * view.k)} height="100%" rx={3} />
            </clipPath>
          ) : null,
        )}
      </defs>
      {axis.pieces.map((piece, i) => {
        const x = sx(piece.x);
        const w = piece.w * view.k;
        if (x + w < -1 || x > width + 1) return null;
        if (piece.kind === "run") {
          const inRun = cells.filter((cell) => cell.x < x + w - 0.01 && cell.x + cell.w > x + 0.01);
          return (
            <g key={i} className="aim-ts-run">
              <g clipPath={`url(#${uid}c${i})`}>
                <rect className="aim-ts-trk" x={r2(x)} y={0} width={r2(w)} height="100%" />
                {inRun.map((cell, j) => (
                  <rect
                    key={j}
                    className={`aim-ts-c${cell.ghost ? " is-ghost" : ""}${cell.dim ? " is-dim" : ""}`}
                    x={r2(cell.x)}
                    y={0}
                    width={r2(cell.w + 0.3)}
                    height="100%"
                    style={cell.ghost ? undefined : ({ fill: color(cell.app) } as CSSProperties)}
                  />
                ))}
              </g>
              <rect className="aim-ts-ring" x={r2(x + 0.5)} y={0.5} width={r2(Math.max(w - 1, 0))} height={bandH - 1} rx={2.5} />
            </g>
          );
        }
        if (piece.kind === "gap") {
          const title = tf("{range} 没有记录（{dur}）", { range: spanText(piece.start, piece.end), dur: formatDuration(piece.end - piece.start) });
          const label = gapLabel(piece.end - piece.start);
          return (
            <g key={i} className="aim-ts-gap">
              <title>{title}</title>
              <rect className="aim-ts-gapbg" x={r2(x + 1)} y={0} width={r2(Math.max(w - 2, 0))} height="100%" rx={3} />
              <rect x={r2(x + 1)} y={0} width={r2(Math.max(w - 2, 0))} height="100%" rx={3} style={{ fill: `url(#${uid}h)` }} />
              <rect className="aim-ts-ring" x={r2(x + 1.5)} y={0.5} width={r2(Math.max(w - 3, 0))} height={bandH - 1} rx={2.5} />
              {gapTextFits(label, w) ? (
                <text className="aim-ts-gapt" x={r2(x + w / 2)} y="50%" textAnchor="middle" dominantBaseline="central">
                  {label}
                </text>
              ) : null}
            </g>
          );
        }
        if (piece.kind === "brk" && w > 0) {
          const title = tf("{range} 没有记录（{dur}）", { range: spanText(piece.start, piece.end), dur: formatDuration(piece.end - piece.start) });
          return (
            <rect key={i} className="aim-ts-brk" x={r2(x)} y={0} width={r2(w)} height="100%">
              <title>{title}</title>
            </rect>
          );
        }
        return null;
      })}
    </svg>
    // sx 由 view 决定；lang：斜纹块里的时长和悬停提示按界面语言写
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [axis, cells, color, view.x0, view.k, uid, bandH, width, lang]);

  // 图例只在完成态（§3.1；稿子 sources.png 的 48px 带下面直接是来源列表）
  const showLegend = mode === "done" && !!legend;
  const ariaRange = dateRangeText(axis.window.start, axis.window.end, props.now ?? undefined);
  const rootStyle = { "--ts-h": `${bandH}px`, "--ts-pins": `${PINS}px` } as CSSProperties;

  return (
    <div
      ref={props.rootRef}
      className="aim-ts"
      data-mode={mode}
      data-ready={props.ready === false ? undefined : ""}
      data-clickable={clickable ? "" : undefined}
      data-zoom={mode === "sources" && view.k > 1 ? "" : undefined}
      data-dragging={dragging ? "" : undefined}
      role="img"
      aria-label={tf("查询的时间范围：{range}", { range: ariaRange })}
      style={rootStyle}
      onPointerDown={mode === "done" ? onPointerDown : undefined}
      onPointerMove={mode === "done" ? onPointerMove : undefined}
      onPointerUp={mode === "done" ? onPointerUp : undefined}
      onPointerCancel={mode === "done" ? onPointerCancel : undefined}
    >
      <div className="aim-ts-weeks" ref={weeksRef} aria-hidden="true">
        {labels.map((label) => (
          <span key={label.key} className="aim-ts-wk" data-sig={`${label.name ?? ""}|${label.range}`} style={{ left: label.left }}>
            {label.name ? <b>{label.name}</b> : null}
            {label.showRange ? <span className="aim-ts-wkr">{label.range}</span> : null}
          </span>
        ))}
      </div>
      <div
        ref={bodyRef}
        className="aim-ts-body"
        onPointerDown={mode === "sources" ? onPointerDown : undefined}
        onPointerMove={mode === "sources" ? onPointerMove : undefined}
        onPointerUp={mode === "sources" ? onPointerUp : undefined}
        onPointerCancel={mode === "sources" ? onPointerCancel : undefined}
      >
        {band}
        {pinEls}
        {markEls}
        {frontEls}
        {labelEls}
        {ticks.map((tick, i) => (
          <span key={`t${i}`} className={`aim-ts-tick${tick.miss ? " is-miss" : ""}`} style={{ left: tick.x }} aria-hidden="true">
            {tick.text}
          </span>
        ))}
      </div>
      {showLegend ? <Legend legend={legend!} color={color} pins={pins.length > 0} marks={segMarks.length > 0} /> : null}
    </div>
  );
};

/** 带上方的小标签（钉组时刻、来源模式悬停的时段、运行中「读到 …」）：以 x 为中心，左右不出带 */
const PinLabel: FC<{ x: number; width: number; text: string; kind?: "pin" | "seg" | "front" }> = ({ x, width, text, kind = "pin" }) => {
  // 估宽夹边（不用 transform 居中：零宽的 flex 盒子让文字两边等量溢出）
  const half = textWidth(text, kind === "front" ? 12 : 11) / 2 + 4;
  const cx = clamp(x, Math.min(half, width / 2), Math.max(width - half, width / 2));
  return (
    <span className={`aim-ts-pinlab${kind === "front" ? " is-front" : kind === "seg" ? " is-seg" : ""}`} style={{ left: r2(cx) }} aria-hidden="true">
      <span>{text}</span>
    </span>
  );
};

/** 图例应用项之间的间距（strip.css .aim-ts-lg-apps 的 column-gap；量不到计算样式时用） */
const LEGEND_GAP = 12;

/**
 * 图例的应用那一格放得下几项。widths = 每项的自然宽（隐藏量尺里量），avail = 应用那一格的宽，gap = 项间距，moreW =「+N」的宽。
 * 全放得下 → 全部；否则「前 k 项 +「+N」」放得下的最大 k；至少留 1 项（再放不下它自己省略号）。量不到（宽为 0，静态渲染）→ 全部（CSS 裁掉）
 */
export function legendFit(widths: readonly number[], avail: number, gap: number, moreW: number): number {
  const n = widths.length;
  if (n === 0 || !(avail > 0) || widths.some((w) => !(w > 0))) return n;
  const ends: number[] = [];
  let used = 0;
  for (let i = 0; i < n; i += 1) {
    used += (i ? gap : 0) + widths[i];
    ends.push(used);
  }
  if (ends[n - 1] <= avail + 0.5) return n;
  for (let k = n - 1; k >= 1; k -= 1) if (ends[k - 1] + gap + moreW <= avail + 0.5) return k;
  return 1;
}

type LegendProps = { legend: NonNullable<TimeStripProps["legend"]>; color: TimeStripProps["color"]; pins: boolean; marks: boolean };

/**
 * 图例（只在完成态）：左边应用（前 5 个 + 其他），右边三种标记。**不换行、高度固定**（strip.css：宽 ≥ 600 一行 18，< 600 两行 38），
 * 所以和占位一样高、不随语言 / 应用名长短变。应用那一格放不下时只列前几项，剩下的收成「+N」（悬停提示写全名）：
 * 每项的自然宽在一把隐藏的量尺（.aim-ts-lg-ruler，绝对定位、visibility: hidden）里量，应用那一格的宽和内容无关（flex 0 基准），
 * 挂上 / 每次重渲染时在 useLayoutEffect 里量（画之前），格子变宽变窄（ResizeObserver）再量。三种标记不收（窄到极限时各自省略号）
 */
const Legend = memo(function Legend({ legend, color, pins, marks }: LegendProps) {
  useT();
  const entries = [
    ...legend.apps.map((app) => ({ key: `a:${app.appId}`, name: app.name, bg: color(app.appId) as string | null })),
    ...(legend.rest ? [{ key: "rest", name: t("其他"), bg: null as string | null }] : []),
  ];
  const n = entries.length;
  const appsRef = useRef<HTMLSpanElement>(null);
  const rulerRef = useRef<HTMLSpanElement>(null);
  /** 列几项（null = 还没量：全列，CSS 裁掉） */
  const [fit, setFit] = useState<number | null>(null);
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const measure = useCallback(() => {
    const apps = appsRef.current;
    const ruler = rulerRef.current;
    if (!apps || !ruler || typeof ruler.querySelectorAll !== "function") return;
    const items = Array.from(ruler.querySelectorAll<HTMLElement>(".aim-ts-lgm"));
    if (items.length < 2) return;
    const widths = items.slice(0, -1).map((el) => el.getBoundingClientRect?.().width ?? 0);
    const moreW = items[items.length - 1].getBoundingClientRect?.().width ?? 0;
    const avail = apps.getBoundingClientRect?.().width ?? 0;
    const gap = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(apps).columnGap) : NaN;
    const k = legendFit(widths, avail, Number.isFinite(gap) ? gap : LEGEND_GAP, moreW);
    if (k !== fitRef.current) {
      fitRef.current = k;
      setFit(k);
    }
  }, []);
  useLayoutEffect(() => measure());
  useEffect(() => {
    const apps = appsRef.current;
    const ruler = rulerRef.current;
    if (!apps || !ruler || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(apps);
    ro.observe(ruler);
    return () => ro.disconnect();
  }, [measure, n]);

  const shown = fit == null ? n : Math.min(Math.max(fit, 1), n);
  const hidden = entries.slice(shown);
  return (
    <div className="aim-ts-legend" aria-hidden="true">
      <span className="aim-ts-lg-apps" ref={appsRef}>
        {entries.slice(0, shown).map((entry) => (
          <span key={entry.key} className="aim-ts-lg">
            <span className={entry.bg == null ? "aim-ts-sw is-rest" : "aim-ts-sw"} style={entry.bg == null ? undefined : { background: entry.bg }} />
            <span className="aim-ts-lgn">{entry.name}</span>
          </span>
        ))}
        {hidden.length ? (
          <span className="aim-ts-lgmore" title={hidden.map((entry) => entry.name).join(" · ")}>
            {`+${hidden.length}`}
          </span>
        ) : null}
      </span>
      {legend.gaps || pins || marks ? (
        <span className="aim-ts-lg-keys">
          {legend.gaps ? (
            <span className="aim-ts-lg">
              <span className="aim-ts-sw is-gap" />
              <span className="aim-ts-lgn">{t("没有记录")}</span>
            </span>
          ) : null}
          {pins ? (
            <span className="aim-ts-lg">
              <span className="aim-ts-sw is-pin" />
              <span className="aim-ts-lgn">{t("引用的截图")}</span>
            </span>
          ) : null}
          {marks ? (
            <span className="aim-ts-lg">
              <span className="aim-ts-sw is-mark" />
              <span className="aim-ts-lgn">{t("引用的动态")}</span>
            </span>
          ) : null}
        </span>
      ) : null}
      {n > 1 ? (
        <span className="aim-ts-lg-ruler" ref={rulerRef}>
          {entries.map((entry) => (
            <span key={entry.key} className="aim-ts-lgm">
              <span className="aim-ts-sw" />
              <span className="aim-ts-lgn">{entry.name}</span>
            </span>
          ))}
          <span className="aim-ts-lgm aim-ts-lgmore">{`+${n - 1}`}</span>
        </span>
      ) : null}
    </div>
  );
});

/* =====================================================================
   容器
   ===================================================================== */

/** 图标还在解码（应用先并进「其他」）时最多等这么久再算颜色稳定 */
const READY_GRACE_MS = 1500;
/** 来源模式的聚光：零长度的动态按 ±2.5 分钟算 */
const SPOT_PAD_MS = 150_000;
/** 图例最多列几个应用 */
const LEGEND_APPS = 5;

/**
 * 根节点：量宽（ResizeObserver → setWidth）、进视口（rootMargin 200px）激活。
 * 挂上时在 useLayoutEffect 里先量一次（画之前）：窄栏里第一帧不按默认 704 画带（SVG 会伸出栏外、刻度 / 标签按错的宽摆）
 */
function useStripRoot(model: TurnStripModel): (el: HTMLDivElement | null) => void {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const { setWidth, activate } = model;
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect?.().width ?? 0;
      if (w > 0) setWidth(w);
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver((entries) => {
        const w = entries[entries.length - 1]?.contentRect.width ?? 0;
        if (w > 0) setWidth(w);
      });
      ro.observe(el);
    }
    return () => ro?.disconnect();
  }, [el, setWidth]);
  useEffect(() => {
    if (!el) return;
    if (typeof IntersectionObserver !== "function") {
      activate();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          activate();
          io.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [el, activate]);
  return setEl;
}

/** 钉子 / 墨线的悬停写进页面级 evidence.hover（同一帧里的多次变化合成一次写入，移到相邻钉组时不先清空再设上） */
function useStripHover(): (key: EvidenceKey, on: boolean) => void {
  const { evidence } = useAiPage();
  const pending = useRef<{ key: EvidenceKey; on: boolean }[]>([]);
  const frame = useRef(0);
  useEffect(
    () => () => {
      if (frame.current && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame.current);
    },
    [],
  );
  return useCallback(
    (key: EvidenceKey, on: boolean) => {
      pending.current.push({ key, on });
      if (frame.current) return;
      const flush = () => {
        frame.current = 0;
        const ops = pending.current.splice(0);
        evidence.hover.set((current) => ops.reduce<EvidenceKey | null>((value, op) => (op.on ? op.key : value === op.key ? null : value), current));
      };
      frame.current = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flush) : (setTimeout(flush, 16) as unknown as number);
    },
    [evidence.hover],
  );
}

/** 周标签：「上周 / 本周」+ 落在窗口里的日期区间（now = 这一轮 startedAt） */
function useWeekLabel(startedAt: number | null): (week: AxisWeek) => { name: string | null; range: string } {
  useT();
  const lang = currentLang();
  return useCallback(
    (week: AxisWeek) => ({
      name: week.preset === "thisWeek" ? t("本周") : week.preset === "lastWeek" ? t("上周") : null,
      range: dateRangeText(week.start, week.end, startedAt),
    }),
    // lang：语言切换后重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [startedAt, lang],
  );
}

/** 容器：读 useTurnStrip()、useTurnEvidence()、useHoveredAnchor、palette、nav；运行中由 model.running 自己切到 running */
export const TurnTimeStrip: FC<{ mode: "done" | "sources"; onOpenSources?(): void }> = (props) => {
  const model = useTurnStrip();
  if (!model) return null;
  if (!model.axis && !model.pending) return null;
  return model.running ? <RunningTimeStrip model={model} /> : <DoneTimeStrip model={model} {...props} />;
};

/**
 * 覆盖还没回来：保持最终高度的空壳（同一个 .aim-ts 根，进视口时激活）。不写死高度，画和就绪的带同样的几个盒子
 * （周标签行、带体、完成态的图例），高度全由 strip.css 里这几个盒子的固定尺寸决定——任何语言、栏宽（含窄栏图例两行）下都和就绪的带一样高
 */
export const StripPlaceholder: FC<{ mode: StripMode; rootRef?: Ref<HTMLDivElement> }> = ({ mode, rootRef }) => (
  <div ref={rootRef} className="aim-ts" data-mode={mode} data-pending="" aria-hidden="true">
    <div className="aim-ts-weeks" />
    <div className="aim-ts-body" />
    {mode === "done" ? <div className="aim-ts-legend" /> : null}
  </div>
);

/** 调色板：只用完成态格子的胜出应用（运行中变色、来源缩放时颜色不变）；颜色稳定了才 data-ready */
function useStripPalette(model: TurnStripModel) {
  const page = useAiPage();
  const { axis, coverage } = model;
  const doneCells = useMemo(() => (axis && coverage ? buildCells(axis, coverage) : []), [axis, coverage]);
  const winners = useMemo(() => (coverage ? cellWinners(doneCells, coverage) : []), [doneCells, coverage]);
  const day = coverage?.lastAt ?? (axis ? axis.window.end - 1 : undefined);
  const palette = useAppPalette(page.icons, winners, day);
  const { requestIcons } = page;
  const missingKey = winners
    .map((w) => w.appId)
    .filter((id) => !page.icons[id])
    .join("\u0000");
  useEffect(() => {
    if (missingKey) requestIcons?.(missingKey.split("\u0000"));
  }, [missingKey, requestIcons]);
  const color = useCallback((appId: string | null) => (appId ? palette.color(appId) ?? "var(--ts-rest)" : "var(--ts-rest)"), [palette]);
  const allColored = winners.every((w) => palette.colored.includes(w.appId));
  const [graceOver, setGraceOver] = useState(false);
  // 覆盖换了才重新等（量宽重建轴不算）
  const hasAxis = !!axis;
  useEffect(() => {
    if (!hasAxis) return;
    setGraceOver(false);
    const timer = setTimeout(() => setGraceOver(true), READY_GRACE_MS);
    return () => clearTimeout(timer);
  }, [hasAxis, coverage]);
  return { doneCells, palette, color, ready: !!axis && (allColored || graceOver) };
}

const RunningTimeStrip: FC<{ model: TurnStripModel }> = ({ model }) => {
  useT();
  const page = useAiPage();
  const rootRef = useStripRoot(model);
  const { axis, coverage, timeline } = model;
  const { color, ready } = useStripPalette(model);
  const weekLabel = useWeekLabel(model.startedAt);
  const cells = useMemo(() => (axis && coverage ? buildCells(axis, coverage, { readRanges: timeline.readRanges }) : []), [axis, coverage, timeline.readRanges]);
  const hot = useMemo(() => {
    const out: { id: number; at: number }[] = [];
    for (const item of timeline.hot) {
      const at = item.at ?? page.evidence.getFrame(item.id)?.capturedAt ?? null;
      if (at != null && axis && at >= axis.window.start && at <= axis.window.end) out.push({ id: item.id, at });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- framesVersion：帧缓存补水后重算
  }, [timeline.hot, axis, page.evidence.framesVersion]);
  if (!axis || !coverage) return <StripPlaceholder mode="running" rootRef={rootRef} />;
  return (
    <TimeStrip
      rootRef={rootRef}
      turnId={model.turnId}
      axis={axis}
      cells={cells}
      color={color}
      mode="running"
      pins={[]}
      segMarks={[]}
      front={timeline.front}
      hot={hot}
      hovered={null}
      legend={null}
      linkEnabled={false}
      weekLabel={weekLabel}
      now={model.startedAt}
      ready={ready}
    />
  );
};

const DoneTimeStrip: FC<{ model: TurnStripModel; mode: "done" | "sources"; onOpenSources?(): void }> = ({ model, mode, onOpenSources }) => {
  useT();
  const page = useAiPage();
  const turn = useTurnEvidence();
  const rootRef = useStripRoot(model);
  const hovered = useHoveredAnchor(model.turnId);
  const onHover = useStripHover();
  const { axis, coverage, timeline } = model;
  const { doneCells, palette, color, ready } = useStripPalette(model);
  const weekLabel = useWeekLabel(model.startedAt);

  /* ---------- 来源模式的缩放 / 平移（rAF 节流；离开来源模式复原） ---------- */
  const [view, setView] = useState<{ x0: number; k: number }>({ x0: 0, k: 1 });
  const nextView = useRef<{ x0: number; k: number } | null>(null);
  const viewFrame = useRef(0);
  const onView = useCallback((v: { x0: number; k: number }) => {
    nextView.current = v;
    if (viewFrame.current) return;
    const flush = () => {
      viewFrame.current = 0;
      if (nextView.current) setView(nextView.current);
      nextView.current = null;
    };
    viewFrame.current = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flush) : (setTimeout(flush, 16) as unknown as number);
  }, []);
  useEffect(() => {
    if (mode !== "sources") setView((v) => (v.k === 1 && v.x0 === 0 ? v : { x0: 0, k: 1 }));
  }, [mode]);
  useEffect(
    () => () => {
      if (viewFrame.current && typeof cancelAnimationFrame === "function") cancelAnimationFrame(viewFrame.current);
    },
    [],
  );
  const activeView = mode === "sources" && axis ? clampView(view, axis.width) : { x0: 0, k: 1 };

  /* ---------- 引用：只在正文引用了证据时画（没引用时 turn.frames / segments 是工具用到的，可能几百个）；窗口外的不画 ---------- */
  const inWindow = (ms: number) => !!axis && ms >= axis.window.start && ms <= axis.window.end;
  const pinItems = useMemo(() => {
    if (!turn.cited || !axis) return [];
    const items: { id: number; at: number }[] = turn.frames.map((frame) => ({ id: frame.id, at: frame.capturedAt }));
    for (const id of turn.pendingFrameIds) {
      const at = timeline.frameTimes.get(id) ?? page.evidence.getFrame(id)?.capturedAt;
      if (at != null) items.push({ id, at });
    }
    return items.filter((item) => inWindow(item.at));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn.cited, turn.frames, turn.pendingFrameIds, timeline.frameTimes, axis]);
  const pins = useMemo(
    () => (axis ? groupPins(pinItems, (ms) => (axis.x(ms) - activeView.x0) * activeView.k) : []),
    [pinItems, axis, activeView.x0, activeView.k],
  );
  const segMarks = useMemo<StripSegMark[]>(() => {
    if (!turn.cited || !axis) return [];
    return turn.segments
      .filter((seg) => Math.max(seg.endTime, seg.startTime) >= axis.window.start && seg.startTime <= axis.window.end)
      .map((seg) => ({ id: seg.id, start: seg.startTime, end: seg.endTime }));
  }, [turn.cited, turn.segments, axis]);
  const spotlight = useMemo(
    () =>
      segMarks.length
        ? segMarks.map((mark) => (mark.end > mark.start ? { start: mark.start, end: mark.end } : { start: mark.start - SPOT_PAD_MS, end: mark.start + SPOT_PAD_MS }))
        : null,
    [segMarks],
  );
  const cells = useMemo(() => {
    if (!axis || !coverage) return [];
    if (mode !== "sources") return doneCells;
    return buildCells(axis, coverage, { spotlight, view: activeView });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, coverage, mode, doneCells, spotlight, activeView.x0, activeView.k]);

  /* ---------- 图例：前 5 个上了色的应用（按赢下的格数）+ 其他；斜纹块有才出「没有记录」 ---------- */
  const legend = useMemo(() => {
    if (!axis) return null;
    const apps: { appId: string; name: string }[] = [];
    let rest = false;
    for (const share of cellShares(doneCells)) {
      if (share.appId && palette.color(share.appId) != null) {
        if (apps.length < LEGEND_APPS) apps.push({ appId: share.appId, name: page.appName(share.appId) });
      } else {
        rest = true;
      }
    }
    return { apps, rest, gaps: axis.pieces.some((p) => p.kind === "gap") };
  }, [axis, doneCells, palette, page.appName]);

  const onPickTime = useCallback(
    (ms: number) => {
      if (!coverage) return;
      const snapped = snapToRecorded(coverage, ms);
      if (snapped != null) page.nav.locateInTimeline(snapped);
    },
    [coverage, page.nav],
  );

  if (!axis || !coverage) return <StripPlaceholder mode={mode} rootRef={rootRef} />;
  return (
    <TimeStrip
      rootRef={rootRef}
      turnId={model.turnId}
      axis={axis}
      cells={cells}
      color={color}
      mode={mode}
      pins={pins}
      segMarks={segMarks}
      hovered={hovered}
      legend={legend}
      linkEnabled
      onOpenSources={onOpenSources}
      onPickTime={onPickTime}
      onView={onView}
      view={activeView}
      weekLabel={weekLabel}
      onHover={onHover}
      now={model.startedAt}
      ready={ready}
    />
  );
};
