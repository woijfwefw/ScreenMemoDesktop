/**
 * 存储刻度的图区：每天（或每周）一根直角柱子，自下而上 已压缩 → 原图 → 下次维护要省的（斜线 + 2px 实心顶边）→
 * 要删的（斜线 + 虚线框）→ ≈压缩前（只有 1px 轮廓的帽，预览时隐藏）；纵轴 3–4 个整齐刻度，横轴月份 + 「今天」，
 * 压缩线 / 过期线（正文色 1px 竖线 + 两侧 2px 底色描边，标签两行放在图上方，相撞就换边），横轴下面的状态带。
 *
 * 几何同时间线活动条（timeline/Scrubber.tsx 的 useGeom）：一张 SVG，viewBox 用设备像素，所有矩形落在整像素上
 * （crispEdges），CSS 尺寸 = 设备像素 / dpr。文字（刻度、标签、状态带）是 HTML，不进 SVG（ClearType）。
 *
 * 交互：整张图一个 Tab 停靠点；←/→ 换柱子、Home/End 到最早 / 今天、Enter 打开那天（提示框跟着走，焦点环只在键盘时出现）；
 * 悬停其余柱子淡到 .4，点柱子打开那天的时间线；提示框（ChartTip）一律放在图区**上方**，不盖住下面的维护设置。
 */
import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { currentLang, t, tf, useT } from "../../i18n";
import type { AppPalette } from "../../timeline/appColor";
import type { Geom } from "../../timeline/Scrubber";
import { AppIcon } from "../../timeline/TodayAside";
import { ChartTip } from "./ChartTip";
import { addDays, daysBetween, fmtSize, type Savings, type StorageAppDay } from "./model";
import type { MaintenancePreview, MaintenanceSettings } from "./useMaintenance";
import {
  ageParts,
  axisTicks,
  colAt,
  colGeom,
  colLeft,
  colTotal,
  laneRuns,
  md,
  monthStarts,
  placeMarks,
  stackOf,
  stackPx,
  tickLabel,
  type Col,
  type ColGeom,
  type LaneRun,
  type Mode,
  type RangeKey,
  type SegPx,
} from "./rulerModel";

/* 版面（CSS px） */
export const GUTTER_L = 48;
export const GUTTER_R = 12;
const MARK_H = 38; // 刻度线标签（两行）
const HEAD = 12; // 柱子顶上的余量（像素星 / 今天的珊瑚顶）
const PH = 160; // 柱子区
const AXIS_H = 26; // 横轴标签（含和状态带之间的空）
const LANE_H = 16;
const BOTTOM = 4;
const PLACEHOLDER_H = 36;

export type RulerChartProps = {
  cols: readonly Col[];
  weekly: boolean;
  mode: Mode;
  geom: Geom;
  range: RangeKey;
  today: string;
  /** 第一帧那天 */
  firstDay: string;
  previewing: boolean;
  settings: MaintenanceSettings | null;
  preview: MaintenancePreview | null;
  savings: Savings | null;
  compressedPerFrame: number;
  /** 过期范围里收藏、留下来的帧数 */
  starredKept: number;
  /** 最近 90 天每个应用每天的占用（按天分好） */
  appsByDay: Map<string, StorageAppDay[]>;
  appWindowStart: string;
  palette: AppPalette;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
  onOpenDay: (day: string) => void;
};

const locale = () => (currentLang() === "en" ? "en-US" : "zh-CN");
const weekdayOf = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Intl.DateTimeFormat(locale(), { weekday: "short" }).format(new Date(y, m - 1, d));
};
const monthOf = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  if (m === 1) return String(y);
  return new Intl.DateTimeFormat(locale(), { month: "short" }).format(new Date(y, m - 1, 1));
};
const frames = (n: number) => tf("{n} 帧", { n: n.toLocaleString() });
/** 文字宽度的粗估（横轴标签去重叠用）：拉丁 / 数字 6.5px，其他 12px */
const textW = (s: string) => [...s].reduce((w, ch) => w + (/[\x20-\x7e]/.test(ch) ? 6.5 : 12), 0) + 4;

export function ageText(days: number): string {
  const a = ageParts(days);
  if (a.unit === "year") return a.n === 1 ? t("1 年") : tf("{n} 年", { n: a.n });
  return tf("{n} 天", { n: a.n });
}

/** 预览：下次维护压缩那些帧大约省多少（后端帧数 × 估算的压缩后单帧大小） */
export function previewSave(preview: MaintenancePreview | null, compressedPerFrame: number): number {
  if (!preview || preview.compressCount <= 0) return 0;
  return Math.max(0, preview.compressBytes - preview.compressCount * compressedPerFrame);
}

type Px = {
  dpr: number;
  W: number;
  H: number;
  x0: number;
  plot: number;
  base: number;
  ph: number;
  barsTop: number;
  bw: number;
  g: ColGeom;
};

/** 一根柱子（SVG，设备像素） */
function Column({
  col,
  segs,
  left,
  px,
  hatchId,
  showStar,
}: {
  col: Col;
  segs: readonly SegPx[];
  left: number;
  px: Px;
  hatchId: string;
  showStar: boolean;
}) {
  const { base, bw, dpr, g } = px;
  const cw = g.cw;
  const out: ReactNode[] = [];
  if (col.future) {
    const h = Math.round(PLACEHOLDER_H * dpr);
    const o = bw / 2;
    out.push(
      <rect
        key="ph"
        className="sg-ruler-k-ph"
        x={left + o}
        y={base - h + o}
        width={Math.max(0, cw - bw)}
        height={h - bw}
        strokeWidth={bw}
        strokeDasharray={`${Math.round(3 * dpr)} ${Math.round(2 * dpr)}`}
      />,
    );
    return <g className="sg-ruler-col">{out}</g>;
  }
  let solidTop = 0;
  let top = 0;
  for (const s of segs) {
    const y = base - s.bottom - s.h;
    if (s.kind === "cmp" || s.kind === "raw") {
      out.push(<rect key={s.kind} className={`sg-ruler-k-${s.kind}`} x={left} y={y} width={cw} height={s.h} />);
    } else if (s.kind === "save") {
      const edge = Math.min(s.h, Math.max(1, Math.round(2 * dpr)));
      out.push(
        <rect key="save" x={left} y={y} width={cw} height={s.h} fill={`url(#${hatchId})`} />,
        <rect key="save-edge" className="sg-ruler-k-edge" x={left} y={y} width={cw} height={edge} />,
      );
    } else if (s.kind === "del") {
      const o = bw / 2;
      out.push(
        <rect key="del" x={left} y={y} width={cw} height={s.h} fill={`url(#${hatchId})`} />,
        <rect
          key="del-edge"
          className="sg-ruler-k-dash"
          x={left + o}
          y={y + o}
          width={Math.max(0, cw - bw)}
          height={Math.max(0, s.h - bw)}
          strokeWidth={bw}
          strokeDasharray={`${Math.round(2 * dpr)} ${Math.round(2 * dpr)}`}
        />,
      );
    } else {
      // ≈压缩前：只有轮廓（顶 + 两侧），没有填充；底边就是柱顶
      out.push(<rect key="gh-t" className="sg-ruler-k-ghost" x={left} y={y} width={cw} height={Math.min(bw, s.h)} />);
      if (cw >= 2 * bw + 1) {
        out.push(
          <rect key="gh-l" className="sg-ruler-k-ghost" x={left} y={y} width={bw} height={s.h} />,
          <rect key="gh-r" className="sg-ruler-k-ghost" x={left + cw - bw} y={y} width={bw} height={s.h} />,
        );
      }
    }
    if (s.kind !== "ghost") solidTop = s.bottom + s.h;
    top = s.bottom + s.h;
  }
  if (col.today) {
    // 今天：柱顶 2px 珊瑚（没有记录时压在基线上）
    const cap = Math.max(1, Math.round(2 * dpr));
    out.push(<rect key="today" className="sg-ruler-k-now" x={left} y={base - Math.max(cap, solidTop)} width={cw} height={cap} />);
    top = Math.max(top, cap);
  }
  if (showStar) {
    // 4 格的像素星（十字），在柱顶上方
    const u = Math.max(2, Math.round(2 * dpr));
    const cx = left + Math.floor(cw / 2) - Math.floor((3 * u) / 2);
    const cy = base - top - Math.round(3 * dpr) - 3 * u;
    out.push(
      <g key="star" className="sg-ruler-k-star">
        <rect x={cx + u} y={cy} width={u} height={u} />
        <rect x={cx} y={cy + u} width={u} height={u} />
        <rect x={cx + 2 * u} y={cy + u} width={u} height={u} />
        <rect x={cx + u} y={cy + 2 * u} width={u} height={u} />
      </g>,
    );
  }
  return <g className="sg-ruler-col">{out}</g>;
}

const Columns = memo(function Columns({
  cols,
  stacks,
  px,
  hatchId,
  starOk,
}: {
  cols: readonly Col[];
  stacks: readonly SegPx[][];
  px: Px;
  hatchId: string;
  starOk: boolean;
}) {
  return (
    <>
      {cols.map((c, i) => (
        <Column
          key={c.from}
          col={c}
          segs={stacks[i]}
          left={px.x0 + colLeft(i, px.g)}
          px={px}
          hatchId={hatchId}
          showStar={starOk && c.starredCount > 0 && (c.count - c.expireFrames > 0)}
        />
      ))}
    </>
  );
});

type Mark = { key: string; x: number | null; line1: string; line2: ReactNode };

export function RulerChart(props: RulerChartProps) {
  const t = useT();
  const {
    cols,
    weekly,
    mode,
    geom,
    range,
    today,
    firstDay,
    previewing,
    settings,
    preview,
    savings,
    compressedPerFrame,
    starredKept,
    appsByDay,
    appWindowStart,
    palette,
    icons,
    appName,
    onOpenDay,
  } = props;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const hatchId = `sg-ruler-h-${uid}`;
  const tipId = `sg-ruler-tip-${uid}`;
  const [hover, setHover] = useState<number | null>(null);
  const [kbd, setKbd] = useState<number | null>(null);
  const [laneHover, setLaneHover] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const dpr = geom.dpr;
  const px: Px = useMemo(() => {
    const W = Math.round(geom.w * dpr);
    const x0 = Math.round(GUTTER_L * dpr);
    const plot = Math.max(1, W - x0 - Math.round(GUTTER_R * dpr));
    const ph = Math.round(PH * dpr);
    const base = Math.round((MARK_H + HEAD + PH) * dpr);
    const H = Math.round((MARK_H + HEAD + PH + AXIS_H + LANE_H + BOTTOM) * dpr);
    return { dpr, W, H, x0, plot, base, ph, barsTop: base - ph, bw: Math.max(1, Math.round(dpr)), g: colGeom(cols.length, plot, dpr) };
  }, [geom.w, dpr, cols.length]);
  const toCss = (dev: number) => dev / dpr;

  const showGhost = !previewing;
  const axis = useMemo(() => axisTicks(cols.reduce((m, c) => Math.max(m, colTotal(c, mode)), 0), mode), [cols, mode]);
  const stacks = useMemo(() => {
    const seam = Math.max(1, Math.round(dpr * 0.8));
    return cols.map((c) => (c.future ? [] : stackPx(stackOf(c, mode, showGhost), axis.max, px.ph, seam)));
  }, [cols, mode, showGhost, axis.max, px.ph, dpr]);
  const starOk = px.g.cw / dpr >= 8;
  const real = useMemo(() => cols.reduce((n, c) => n + (c.future ? 0 : 1), 0), [cols]);
  const lastReal = real - 1;

  const colX = (i: number) => px.x0 + colLeft(i, px.g);
  const colCenterCss = (i: number) => toCss(colX(i) + Math.floor(px.g.cw / 2));

  /* ---------- 刻度线 ---------- */
  const lineX = (age: number): number | "before" | "outside" | null => {
    const day = addDays(today, -age);
    if (day < firstDay) return "before";
    if (!cols.length || day < cols[0].from) return "outside";
    const i = cols.findIndex((c) => c.from <= day && day <= c.to);
    if (i < 0) return null;
    const c = cols[i];
    if (weekly && c.to !== day) {
      // 线落在一周中间：按天数比例
      const frac = (daysBetween(c.from, day) + 1) / c.days;
      return px.x0 + Math.round((i + frac) * px.g.step) - Math.ceil(px.g.gap / 2);
    }
    const right = colX(i) + px.g.cw;
    const next = i + 1 < cols.length ? colX(i + 1) : right + px.g.gap;
    return right + Math.max(0, Math.floor((next - right - px.bw) / 2));
  };
  const marks: Mark[] = [];
  const lines: number[] = [];
  if (settings) {
    const C = settings.compressAfterDays;
    const E = settings.expireAfterDays;
    if (E > 0) {
      const x = lineX(E);
      const line1 = tf("过期 · {age}前", { age: ageText(E) });
      let line2: ReactNode;
      if (x === "before") line2 = <i>{t("过期线在最早的记录之前")}</i>;
      else if (preview && preview.expireCount > 0) {
        line2 = (
          <>
            <em>{tf("→ 下次释放 {size}", { size: fmtSize(preview.expireBytes) })}</em>
            {starredKept > 0 && <i>{" · " + tf("留 {n} 帧收藏", { n: starredKept.toLocaleString() })}</i>}
          </>
        );
      } else line2 = <i>{preview ? t("没有到期的记录") : t("正在计算…")}</i>;
      if (typeof x === "number") lines.push(x);
      marks.push({ key: "exp", x: typeof x === "number" ? x : null, line1: (x === "outside" ? "← " : "") + line1, line2 });
    }
    if (C > 0) {
      const x = lineX(C);
      const line1 = tf("压缩 · {age}前", { age: ageText(C) });
      const next = previewSave(preview, compressedPerFrame);
      const done = savings?.savedBytes ?? 0;
      let line2: ReactNode;
      if (x === "before") line2 = <i>{t("压缩线在最早的记录之前")}</i>;
      else if (next > 0 || done > 0) {
        line2 = (
          <>
            {next > 0 && <em>{tf("→ 下次省 ≈ {size}", { size: fmtSize(next) })}</em>}
            {next > 0 && done > 0 && <i>{" · "}</i>}
            {done > 0 && <i>{tf("已省 ≈ {size}", { size: fmtSize(done) })}</i>}
          </>
        );
      } else line2 = <i>{preview ? t("没有要压缩的截图") : t("正在计算…")}</i>;
      if (typeof x === "number") lines.push(x);
      marks.push({ key: "cmp", x: typeof x === "number" ? x : null, line1: (x === "outside" ? "← " : "") + line1, line2 });
    }
    if (E <= 0) marks.push({ key: "keep", x: null, line1: t("永不过期"), line2: <i>{t("全部记录都会留着")}</i> });
  }

  // 标签量完宽度再摆（贴线左边；放不下 / 相撞换右边）
  const markRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [markPos, setMarkPos] = useState<string>("");
  const markSig = marks.map((m) => `${m.key}:${m.x}:${m.line1}`).join("|") + `|${geom.w}`;
  useLayoutEffect(() => {
    const boxes = marks.map((m, i) => ({ x: m.x == null ? null : toCss(m.x), w: markRefs.current[i]?.offsetWidth ?? 0 }));
    const placed = placeMarks(boxes, GUTTER_L - 4, geom.w, 6, 16, lines.map(toCss));
    const sig = JSON.stringify(placed);
    if (sig !== markPos) setMarkPos(sig);
  });
  const placedMarks: { left: number; side: string }[] = markPos ? JSON.parse(markPos) : [];
  void markSig;

  /* ---------- 横轴标签 ---------- */
  const xLabels = useMemo(() => {
    if (!cols.length) return [];
    const out: { x: number; text: string; cls: string; align: "l" | "c" | "r" }[] = [];
    const taken: [number, number][] = [];
    const put = (x: number, text: string, cls: string, align: "l" | "c" | "r") => {
      const w = textW(text);
      const l = align === "l" ? x : align === "r" ? x - w : x - w / 2;
      if (taken.some(([a, b]) => !(l + w + 8 <= a || l - 8 >= b))) return;
      taken.push([l, l + w]);
      out.push({ x: l, text, cls, align });
    };
    const lastI = Math.max(0, lastReal);
    const todayCol = cols[lastI];
    put(colCenterCss(lastI) + toCss(Math.ceil(px.g.cw / 2)) + 1, todayCol?.today ? t("今天") : md(todayCol.to, today), "now", "r");
    put(toCss(colX(0)), md(cols[0].from, today), "", "l");
    const stepCss = toCss(px.g.step);
    if (!weekly && stepCss >= 14) {
      const every = Math.max(1, Math.ceil(44 / stepCss));
      for (let i = lastI - every; i > 0; i -= every) put(colCenterCss(i), md(cols[i].from, today), "", "c");
    } else {
      for (const [i, key] of monthStarts(cols)) {
        if (i === 0 || i > lastI) continue;
        put(colCenterCss(i), monthOf(key), key.endsWith("-01-01") ? "yr" : "", "c");
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cols, px, weekly, today, lastReal]);
  const monthTicks = useMemo(() => (weekly || toCss(px.g.step) < 14 ? monthStarts(cols).map(([i]) => i) : []), [cols, px, weekly]);

  /* ---------- 状态带 ---------- */
  const runs = useMemo(() => laneRuns(cols, previewing), [cols, previewing]);
  const runText = (r: LaneRun) => {
    const single = (state: LaneRun["state"]) => runs.filter((x) => x.state === state).length === 1 && range === "all";
    if (r.state === "compressed") return tf("已压缩 · {n} 天 · {size}", { n: r.days.toLocaleString(), size: fmtSize(r.bytes) });
    if (r.state === "raw") return tf("原图 · {n} 天 · {size}", { n: r.days.toLocaleString(), size: fmtSize(r.bytes) });
    if (r.state === "compress") {
      // 帧数以后端为准（整段都在图上时）；省多少是估算
      const n = single("compress") && preview ? preview.compressCount : r.frames;
      const save = single("compress") && preview ? previewSave(preview, compressedPerFrame) : r.save;
      return tf("将压缩 · {n} 帧 · 省 ≈ {size}", { n: n.toLocaleString(), size: fmtSize(save) });
    }
    const n = single("expire") && preview ? preview.expireCount : r.frames;
    const size = single("expire") && preview ? preview.expireBytes : r.bytes;
    return tf("将删除 · {n} 帧 · {size}", { n: n.toLocaleString(), size: fmtSize(size) });
  };

  /* ---------- 交互 ---------- */
  const active = hover ?? kbd;
  const move = (e: MouseEvent<HTMLDivElement>) => {
    // 命中层比图区左边多出 4px（见下面的 style.left）
    const r = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - r.left - 4) * dpr;
    const i = colAt(x, cols.length, px.g);
    setHover(i >= 0 && i <= lastReal ? i : null);
    if (kbd !== null) setKbd(null);
  };
  const open = (i: number | null) => {
    const day = i == null ? null : cols[i]?.last;
    if (day) onOpenDay(day);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (lastReal < 0) return;
    const cur = kbd ?? hover ?? lastReal;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = Math.max(0, cur - 1);
    else if (e.key === "ArrowRight") next = Math.min(lastReal, cur + 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = lastReal;
    else if (e.key === "Enter") {
      e.preventDefault();
      open(kbd ?? hover);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    setHover(null);
    setKbd(next);
  };

  /* ---------- 提示框 ---------- */
  let tip: ReactNode = null;
  let tipX = 0;
  let tipY = toCss(px.barsTop) - 4;
  if (active !== null && cols[active] && !cols[active].future) {
    const c = cols[active];
    tipX = colCenterCss(active);
    tip = <ColTip col={c} weekly={weekly} today={today} mode={mode} appsByDay={appsByDay} appWindowStart={appWindowStart} palette={palette} icons={icons} appName={appName} />;
  } else if (laneHover !== null && runs[laneHover]) {
    const r = runs[laneHover];
    tipX = toCss((colX(r.from) + colX(r.to) + px.g.cw) / 2);
    tipY = toCss(px.base) + AXIS_H - 2;
    tip = (
      <div className="sc-tip-head">
        <span className="sc-tip-t1">{runText(r)}</span>
        <span className="sc-tip-total">
          {cols[r.from].from === cols[r.to].to ? md(cols[r.from].from, today) : `${md(cols[r.from].from, today)}–${md(cols[r.to].to, today)}`}
        </span>
      </div>
    );
  }

  const laneTop = toCss(px.base) + AXIS_H;
  const youngCaption = cols.some((c) => c.future);
  const futureFrom = cols.findIndex((c) => c.future);
  const youngW = futureFrom > 0 ? toCss(colX(cols.length - 1) + px.g.cw - colX(futureFrom)) : 0;
  const youngWide = youngW >= 200;
  const height = toCss(px.H) + (youngCaption && !youngWide ? 22 : 0);

  return (
    <div
      ref={rootRef}
      className="sg-ruler-chart"
      style={{ height }}
      tabIndex={0}
      role="group"
      aria-label={t("存储刻度：每天一根柱子（← → 换一天，Home / End 到最早 / 今天，Enter 打开那天）")}
      aria-describedby={tip ? tipId : undefined}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && lastReal >= 0) setKbd(lastReal);
      }}
      onBlur={() => setKbd(null)}
    >
      <svg
        className="sg-ruler-svg"
        width={toCss(px.W)}
        height={toCss(px.H)}
        viewBox={`0 0 ${px.W} ${px.H}`}
        shapeRendering="crispEdges"
        aria-hidden
      >
        <defs>
          <HatchPattern id={hatchId} dpr={dpr} />
        </defs>
        {axis.ticks.map((v) =>
          v > 0 ? (
            <rect
              key={v}
              className="sg-ruler-k-grid"
              x={px.x0}
              y={px.base - Math.round((v / axis.max) * px.ph)}
              width={px.plot}
              height={1}
            />
          ) : null,
        )}
        {/* 悬停 / 键盘选中：其余柱子淡到 .4，选中的那根在上面原样再画一遍 */}
        <g className={`sg-ruler-cols${active !== null ? " dim" : ""}`}>
          <Columns cols={cols} stacks={stacks} px={px} hatchId={hatchId} starOk={starOk} />
        </g>
        {active !== null && cols[active] && (
          <Column
            col={cols[active]}
            segs={stacks[active]}
            left={colX(active)}
            px={px}
            hatchId={hatchId}
            showStar={starOk && cols[active].starredCount > 0 && cols[active].count - cols[active].expireFrames > 0}
          />
        )}
        <rect className="sg-ruler-k-base" x={px.x0} y={px.base} width={px.plot} height={px.bw} />
        {monthTicks.map((i) => (
          <rect key={i} className="sg-ruler-k-tick" x={colX(i)} y={px.base + px.bw} width={px.bw} height={Math.round(4 * dpr)} />
        ))}
        {lines.map((x) => {
          const halo = Math.max(1, Math.round(2 * dpr));
          const top = Math.round(2 * dpr);
          return (
            <g key={x}>
              <rect className="sg-ruler-k-halo" x={x - halo} y={top} width={halo * 2 + px.bw} height={px.base - top} />
              <rect className="sg-ruler-k-mark" x={x} y={top} width={px.bw} height={px.base - top} />
            </g>
          );
        })}
      </svg>

      {axis.ticks.map((v) => (
        <span key={v} className="sg-ruler-yl" style={{ top: toCss(px.base - Math.round((v / axis.max) * px.ph)) - 7, width: GUTTER_L - 8 }}>
          {tickLabel(v, axis)}
        </span>
      ))}
      {xLabels.map((l) => (
        <span key={`${l.x}-${l.text}`} className={`sg-ruler-xl${l.cls ? ` ${l.cls}` : ""}`} style={{ left: l.x, top: toCss(px.base) + 5 }}>
          {l.text}
        </span>
      ))}

      {marks.map((m, i) => {
        const p = placedMarks[i];
        return (
          <div
            key={m.key}
            ref={(el) => {
              markRefs.current[i] = el;
            }}
            className={`sg-ruler-mark${p ? ` ${p.side}` : ""}`}
            style={{ left: p?.left ?? 0, visibility: p ? "visible" : "hidden" }}
          >
            <b>{m.line1}</b>
            <span>{m.line2}</span>
          </div>
        );
      })}

      {youngCaption && futureFrom > 0 && (
        // 占位格够宽就写在占位格上方；只剩一两格时写在状态带下面，不挤成竖排
        <div
          className={`sg-ruler-young${youngWide ? "" : " below"}`}
          style={
            youngWide
              ? { left: toCss(colX(futureFrom)), width: youngW, top: toCss(px.base) - PLACEHOLDER_H - 44 }
              : { left: GUTTER_L, right: GUTTER_R, top: laneTop + LANE_H + 4 }
          }
        >
          {t("记录满 14 天后显示完整的刻度和估算")}
        </div>
      )}

      <div
        className={`sg-ruler-hit${hover !== null && cols[hover]?.last ? " has" : ""}`}
        style={{ left: GUTTER_L - 4, right: GUTTER_R - 4, top: toCss(px.barsTop) - HEAD, height: PH + HEAD + AXIS_H - 2 }}
        onMouseMove={move}
        onMouseLeave={() => setHover(null)}
        onClick={() => open(hover)}
      />

      {runs.map((r, i) => {
        const left = toCss(colX(r.from));
        const width = toCss(colX(r.to) + px.g.cw) - left;
        return (
          <div
            key={`${r.state}-${r.from}`}
            className={`sg-ruler-lane ${r.state}`}
            style={{ left, width, top: laneTop, height: LANE_H }}
            onMouseEnter={() => setLaneHover(i)}
            onMouseLeave={() => setLaneHover((h) => (h === i ? null : h))}
          >
            {width >= 28 && <span>{runText(r)}</span>}
          </div>
        );
      })}

      {tip && (
        <TipLayer chartRef={rootRef}>
          {(lift) => (
            <ChartTip id={tipId} x={tipX} y={tipY + lift} width={geom.w}>
              {tip}
            </ChartTip>
          )}
        </TipLayer>
      )}
    </div>
  );
}

/**
 * 提示框的定位层：从图区顶边往上伸到视口顶边（lift = 伸出去多少），ChartTip 在这一层里算位置。
 * ChartTip 只在「锚点上方放不下」时才翻到下面 —— 以图区为容器时锚点离容器顶太近，总会翻下去盖住柱子；
 * 换成这一层，只有图区真的贴着视口顶、上面确实放不下时才翻。
 */
function TipLayer({ chartRef, children }: { chartRef: RefObject<HTMLDivElement | null>; children: (lift: number) => ReactNode }) {
  const [lift, setLift] = useState(0);
  useLayoutEffect(() => {
    const el = chartRef.current;
    if (!el) return;
    // 可见区的顶边 = 最近的滚动容器的顶边（标题栏下面），没有就是视口顶
    let edge = 0;
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if (o === "auto" || o === "scroll") {
        edge = p.getBoundingClientRect().top;
        break;
      }
    }
    const next = Math.max(0, Math.round(el.getBoundingClientRect().top - edge));
    if (next !== lift) setLift(next);
  });
  return (
    <div className="sg-ruler-tiplayer" style={{ top: -lift }}>
      {children(lift)}
    </div>
  );
}

/**
 * 斜线（135°）：周期 3 CSS px、线宽 1 CSS px，都取整到设备像素；每行画一段横向的 lw 像素，拼成一条斜带，
 * 越过图块右边的那截从左边补回来（图块会裁掉负坐标的部分）
 */
function HatchPattern({ id, dpr }: { id: string; dpr: number }) {
  const p = Math.max(3, Math.round(3 * dpr));
  const lw = Math.max(1, Math.round(dpr));
  const rects: ReactNode[] = [];
  for (let k = 0; k < p; k++) {
    const x = p - 1 - k;
    rects.push(<rect key={k} className="sg-ruler-k-hl" x={x} y={k} width={lw} height={1} />);
    if (x + lw > p) rects.push(<rect key={`w${k}`} className="sg-ruler-k-hl" x={x - p} y={k} width={lw} height={1} />);
  }
  return (
    <pattern id={id} patternUnits="userSpaceOnUse" width={p} height={p}>
      <rect className="sg-ruler-k-hb" width={p} height={p} />
      {rects}
    </pattern>
  );
}

/** 柱子的提示：日期 · 星期，「{n} 帧 · {size}」；原图 / 已压缩 / ≈压缩前（估算）/ 收藏；下次维护；那天占用最多的 3 个应用 */
function ColTip({
  col,
  weekly,
  today,
  mode,
  appsByDay,
  appWindowStart,
  palette,
  icons,
  appName,
}: {
  col: Col;
  weekly: boolean;
  today: string;
  mode: Mode;
  appsByDay: Map<string, StorageAppDay[]>;
  appWindowStart: string;
  palette: AppPalette;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
}) {
  const title =
    col.from === col.to
      ? `${md(col.from, today)} ${weekdayOf(col.from)}${col.today ? ` · ${t("今天")}` : ""}`
      : `${md(col.from, today)}–${md(col.to, today)}`;
  const rawCount = col.count - col.compressedCount;
  const rawBytes = col.bytes - col.compressedBytes;
  const apps = useMemo(() => {
    if (col.to < appWindowStart) return [];
    const sum = new Map<string, number>();
    for (let k = col.from; k <= col.to; k = addDays(k, 1)) {
      for (const r of appsByDay.get(k) ?? []) sum.set(r.appId, (sum.get(r.appId) ?? 0) + r.bytes);
    }
    return [...sum.entries()]
      .filter(([, b]) => b > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
  }, [col, appsByDay, appWindowStart]);
  void mode;

  const notes: string[] = [];
  if (col.compressFrames > 0)
    notes.push(tf("下次维护：压缩 {n} 帧，省 ≈ {size}", { n: col.compressFrames.toLocaleString(), size: fmtSize(col.compressSave) }));
  if (col.expireFrames > 0) notes.push(tf("下次维护：删除 {n} 帧", { n: col.expireFrames.toLocaleString() }));

  return (
    <div className="sg-ruler-tip">
      <div className="sc-tip-head">
        <span className="sc-tip-t1">{title}</span>
        <span className="sc-tip-total">{col.count ? `${frames(col.count)} · ${fmtSize(col.bytes)}` : t("无记录")}</span>
      </div>
      {col.count > 0 && (
        <ul className="sg-ruler-tip-rows">
          {rawCount > 0 && (
            <li>
              <i className="sg-ruler-key raw" />
              <span className="nm">{t("原图")}</span>
              <span className="m">{frames(rawCount)}</span>
              <span className="v">{fmtSize(rawBytes)}</span>
            </li>
          )}
          {col.compressedCount > 0 && (
            <li>
              <i className="sg-ruler-key cmp" />
              <span className="nm">{t("已压缩")}</span>
              <span className="m">{frames(col.compressedCount)}</span>
              <span className="v">{fmtSize(col.compressedBytes)}</span>
            </li>
          )}
          {col.compressedCount > 0 && col.original > col.compressedBytes && (
            <li>
              <i className="sg-ruler-key ghost" />
              <span className="nm">{t("≈压缩前（估算）")}</span>
              <span className="m" />
              <span className="v">≈ {fmtSize(col.original)}</span>
            </li>
          )}
          {col.starredCount > 0 && (
            <li>
              <i className="sg-ruler-star" aria-hidden />
              <span className="nm">{t("收藏")}</span>
              <span className="m">{frames(col.starredCount)}</span>
              <span className="v">{fmtSize(col.starredBytes)}</span>
            </li>
          )}
        </ul>
      )}
      {notes.map((n) => (
        <div key={n} className="sg-ruler-tip-note">
          <i className="sg-ruler-key hatch" />
          {n}
        </div>
      ))}
      {apps.length > 0 && (
        <ul className="sg-ruler-tip-rows apps">
          {apps.map(([id, b]) => {
            const c = palette.color(id);
            return (
              <li key={id}>
                <i className={`sg-ruler-key app${c ? "" : " o"}`} style={c ? ({ "--c": c } as CSSProperties) : undefined} />
                <span className="nm">
                  <AppIcon id={id} icons={icons} name={appName(id)} size={14} />
                  <span>{appName(id)}</span>
                </span>
                <span className="m" />
                <span className="v">{fmtSize(b)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {weekly && <div className="sc-tip-note">{t("每周一根：这一周合在一起")}</div>}
    </div>
  );
}
