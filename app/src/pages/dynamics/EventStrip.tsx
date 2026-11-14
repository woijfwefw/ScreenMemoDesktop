/**
 * 动态页顶部的「当天动态条」。外形和用法照着时间线的活动条（timeline/Scrubber.tsx，同一套 .sc-* 样式和几何）：
 * 24 小时横轴、整点刻度和小时标签、过去实线 / 未来虚线的基线、「现在」竖线、列表正在看的小时浅底带、悬停提示、
 * 点了跳过去、← → 在有动态的小时间切换。
 *
 * 但这里画的是动态，不是截图：
 * - 每段动态一块（列表里的一张卡片；合并出来的事件就是一块），从开始画到结束，宽 = 时长，相邻两块之间留一道缝；
 * - 每块一样高：这条数的是「事」，不是截了多少张图；
 * - 块里按应用自下而上堆叠着色——和时间线同一份调色板、同一套堆叠规则（bins.ts 的 stackBin），一眼看出这段主要在用什么；
 * - 「全部」时已归纳的实心，待归纳 / 排队中 / 归纳中 / 失败是淡的（还不是一条写好的动态）；
 *   选了状态 tab 时，符合的块一律实心、不符合的退成幽灵灰（同时间线按应用筛选）；
 * - 基线下面一道短线只标例外：失败红、归纳中蓝（呼吸）；右侧详情正在看的那一段是深色（同时间线「正在看」的那道线）。
 *
 * 横轴按本地钟面时间算（同时间线 bins.ts 的 minuteOfDay），夏令时那天不错位；从前一天跨过来的段夹到 00:00。
 */
import { memo, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { t, tf, useT } from "../../i18n";
import type { AppPalette } from "../../timeline/appColor";
import { SEG_GHOST, SEG_OTHER, dayEndMs, dayStartMs, minuteOfDay, stackBin, type StackSeg } from "../../timeline/bins";
import { AXIS_Y, GAP_CSS, HOURS, MIN_CSS, TICKS, fmtHm, pad2, useGeom } from "../../timeline/Scrubber";
import { AppIcon } from "../../timeline/TodayAside";
import { durLabel, stateWord } from "./Row";
import { fmtPct, matchesFilter, type AppShare, type SegState, type StatusFilter } from "./model";

/** 列表里露出来的那几段：最早开始 / 最晚结束 / 最晚开始（lead：最上面那张卡片，列表新的在上） */
export type Band = { from: number; to: number; lead: number };
/** 列表里正在看的时间范围：滚动时由页面的 IntersectionObserver 写入，只有动态条订阅（列表本身不跟着重画） */
export type BandSource = { get: () => Band | null; subscribe: (fn: () => void) => () => void };

/** 一段动态（= 列表里的一张卡片） */
export type StripEvent = {
  id: number;
  start: number;
  end: number;
  state: SegState;
  /** 已归纳的标题；还没有时用窗口标题兜底（可空） */
  title: string;
  /** 由几段合并而来（0 = 没合并） */
  merged: number;
  /** 各应用占比（降序） */
  shares: readonly AppShare[];
};

/** 块高（CSS px）：动态条数的是「事」，每块一样高 */
const BLOCK_CSS = 18;
/** 相邻两块之间的缝（CSS px，按设备像素取整）；块窄到留了缝就剩不到 2 个设备像素时不留 */
const SPLIT_CSS = 1;
/** 悬停 / 点击时离块多近算点中（CSS px）：5 分钟一块在整天的横轴上只有几个像素宽 */
const HIT_SLOP = 3;
/** 提示里最多列几个应用 */
const TIP_APPS = 4;
const TIP_ID = "ev-tip";

const isPale = (s: SegState) => s !== "done" && s !== "merging";
const markOf = (s: SegState): "fail" | "run" | null =>
  s === "failed" || s === "empty" ? "fail" : s === "running" || s === "merging" ? "run" : null;

type Block = { ev: StripEvent; x0: number; w: number; segs: StackSeg[]; on: boolean; pale: boolean };

function BlockEl({ b, dpr, palette, bare }: { b: Block; dpr: number; palette: AppPalette; bare?: boolean }) {
  const cls = `sc-bar ev-b${!b.on ? " g" : !bare && b.pale ? " pale" : ""}`;
  return (
    <div className={cls} style={{ left: b.x0 / dpr, width: b.w / dpr }}>
      {b.segs.map((s) => {
        const color = s.key === SEG_OTHER || s.key === SEG_GHOST ? null : palette.color(s.key);
        const kind = s.key === SEG_GHOST ? " g" : color ? "" : " o";
        return <i key={s.key} className={`sc-s${kind}`} style={{ height: s.px / dpr, ...(color ? ({ "--c": color } as CSSProperties) : null) }} />;
      })}
    </div>
  );
}

export const EventStrip = memo(function EventStrip({
  day,
  isToday,
  now,
  events,
  filter,
  selected,
  palette,
  appName,
  icons,
  recording = true,
  band,
  onPick,
  onHour,
}: {
  day: string;
  isToday: boolean;
  now: number;
  events: readonly StripEvent[];
  filter: StatusFilter;
  /** 右侧详情正在看的那一段 */
  selected: number | null;
  palette: AppPalette;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  recording?: boolean;
  band: BandSource;
  /** 点了某一块：跳到那一段 */
  onPick: (id: number) => void;
  /** 点小时刻度 / 键盘 ← →：跳到那个小时（fromKeyboard：焦点留在动态条上，好继续按 ← →） */
  onHour: (hour: number, fromKeyboard: boolean) => void;
}) {
  useT();
  const dayStart = useMemo(() => dayStartMs(day), [day]);
  const dayEnd = useMemo(() => dayEndMs(dayStart), [dayStart]);
  /** 钟面分钟（0–1440），夹在这一天之内：前一天跨过来的段从 00:00 画起，跨到明天的画到 24:00 */
  const minOf = (ms: number) => (ms <= dayStart ? 0 : ms >= dayEnd ? 1440 : minuteOfDay(ms));
  const hourOf = (ms: number) => Math.min(23, Math.floor(minOf(ms) / 60));
  const lead = useSyncExternalStore(band.subscribe, () => band.get()?.lead ?? null, () => null);
  const activeHour = lead == null ? null : hourOf(lead);

  const rootRef = useRef<HTMLElement>(null);
  const inRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const geom = useGeom(inRef);
  const dpr = geom?.dpr ?? 1;
  /** 横轴宽度（设备像素） */
  const width = geom ? Math.round(geom.w * dpr) : 0;
  const px = (dev: number) => dev / dpr;
  const at = (frac: number) => px(Math.round(frac * width));
  const gapDev = Math.max(1, Math.round(GAP_CSS * dpr));
  const filtered = filter !== "all";

  const blocks = useMemo<Block[]>(() => {
    if (!width) return [];
    const split = Math.max(1, Math.round(SPLIT_CSS * dpr));
    const height = Math.round(BLOCK_CSS * dpr);
    const min = Math.max(1, Math.round(MIN_CSS * dpr));
    const mOf = (ms: number) => (ms <= dayStart ? 0 : ms >= dayEnd ? 1440 : minuteOfDay(ms));
    const xOf = (ms: number) => Math.round((mOf(ms) / 1440) * width);
    const sorted = [...events].sort((a, b) => a.start - b.start);
    return sorted.map((ev, i) => {
      const x0 = xOf(ev.start);
      let x1 = xOf(ev.end);
      const next = sorted[i + 1];
      if (next && xOf(next.start) <= x1 && x1 - x0 - split >= 2) x1 -= split;
      const w = Math.max(1, x1 - x0);
      const on = matchesFilter(ev.state, filter);
      let segs: StackSeg[];
      const total = ev.shares.reduce((n, s) => n + s.frames, 0);
      if (!on) segs = [{ key: SEG_GHOST, px: height, n: total }];
      else if (!total) segs = [{ key: SEG_OTHER, px: height, n: 0 }];
      else {
        const bin = { count: total, apps: ev.shares.flatMap((s) => (s.appId ? [{ appId: s.appId, count: s.frames }] : [])) };
        segs = stackBin(bin, bin, palette.colored, { height, gap: gapDev, min });
      }
      // 选了状态 tab：符合的块就是要看的，一律实心（不然「待归纳」tab 下符合的反而比幽灵灰还淡）
      return { ev, x0, w, segs, on, pale: filter === "all" && isPale(ev.state) };
    });
  }, [events, width, dpr, dayStart, dayEnd, filter, palette, gapDev]);

  // 有（符合筛选的）动态的小时：
  // - covers：动态覆盖到的小时 → 标签用前景色，点那个小时的刻度能跳；
  // - starts：动态开始的小时（= 列表里的小时分组）→ 键盘 ← → 只停在这些小时，跳过去一定落在那个小时的第一张卡片上
  const { covers, starts } = useMemo(() => {
    const c = HOURS.map(() => false);
    const s = HOURS.map(() => false);
    const mOf = (ms: number) => (ms <= dayStart ? 0 : ms >= dayEnd ? 1440 : minuteOfDay(ms));
    for (const b of blocks) {
      if (!b.on) continue;
      const m0 = mOf(b.ev.start);
      const m1 = mOf(b.ev.end);
      const h0 = Math.min(23, Math.floor(m0 / 60));
      const h1 = Math.min(23, Math.max(h0, Math.ceil(m1 / 60) - 1));
      for (let h = h0; h <= h1; h++) c[h] = true;
      s[h0] = true;
    }
    return { covers: c, starts: s };
  }, [blocks, dayStart, dayEnd]);

  const nowMin = isToday ? Math.min(1440, Math.max(0, minOf(now))) : null;
  const nowHour = nowMin === null ? null : Math.min(23, Math.floor(nowMin / 60));
  const nowX = nowMin === null ? width : Math.round((nowMin / 1440) * width);

  // 悬停记的是哪一段（不是第几块）：列表每 20 秒刷新一次，块的顺序可能变，提示不能跳到别的段上
  const [hoverId, setHoverId] = useState<number | null>(null);
  /** 指针下面能点（一块，或有动态的小时）：给手形光标 */
  const [canClick, setCanClick] = useState(false);
  /** 键盘上一次跳到的小时：跳过去不一定让那个小时变成「正在看」（比如列表到底了），下一次 ← → 从这里接着走 */
  const kbdHour = useRef<number | null>(null);

  /** 鼠标下面（或离得最近、不超过 HIT_SLOP）的那一块；重叠时后开始的那块在上面，优先 */
  const blockAt = (clientX: number) => {
    const r = inRef.current?.getBoundingClientRect();
    if (!r) return null;
    const x = (clientX - r.left) * dpr;
    let best: Block | null = null;
    let bestD = HIT_SLOP * dpr;
    for (const b of blocks) {
      const d = x < b.x0 ? b.x0 - x : x > b.x0 + b.w ? x - (b.x0 + b.w) : 0;
      if (d <= bestD) {
        best = b;
        bestD = d;
      }
    }
    return best;
  };
  const hourAt = (clientX: number) => {
    const r = inRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.max(0, Math.min(23, Math.floor(((clientX - r.left) / r.width) * 24)));
  };
  const onAxis = (clientY: number) => clientY - (inRef.current?.getBoundingClientRect().top ?? 0) > AXIS_Y;
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const b = onAxis(e.clientY) ? null : blockAt(e.clientX);
    setHoverId(b ? b.ev.id : null);
    setCanClick(!!b || covers[hourAt(e.clientX)]);
  };
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    kbdHour.current = null;
    const b = onAxis(e.clientY) ? null : blockAt(e.clientX);
    if (b) return onPick(b.ev.id);
    const h = hourAt(e.clientX);
    if (covers[h]) onHour(h, false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const hrs = HOURS.filter((h) => starts[h]);
    if (!hrs.length) return;
    e.preventDefault();
    const from = kbdHour.current ?? activeHour;
    let target: number;
    if (e.key === "Home") target = hrs[0];
    else if (e.key === "End") target = hrs[hrs.length - 1];
    else if (e.key === "ArrowLeft") target = [...hrs].reverse().find((h) => h < (from ?? 24)) ?? hrs[0];
    else target = hrs.find((h) => h > (from ?? -1)) ?? hrs[hrs.length - 1];
    kbdHour.current = target;
    onHour(target, true);
  };

  const hb = hoverId !== null ? blocks.find((b) => b.ev.id === hoverId) ?? null : null;
  // 提示框：水平居中于悬停的那一块，但不越出动态条两端；左上角取整到设备像素（布局阶段做，不闪；位置不整字会发虚）
  useLayoutEffect(() => {
    const tip = tipRef.current;
    const root = rootRef.current;
    const inner = inRef.current;
    if (!hb || !tip || !root || !inner) return;
    const sr = root.getBoundingClientRect();
    const ir = inner.getBoundingClientRect();
    const cx = ir.left - sr.left + (hb.x0 + hb.w / 2) / dpr;
    const w = tip.offsetWidth;
    const left = Math.max(8, Math.min(sr.width - w - 8, cx - w / 2));
    const snap = (abs: number) => Math.round(abs * dpr) / dpr;
    tip.style.left = `${snap(sr.left + left) - sr.left}px`;
    tip.style.top = `${snap(sr.bottom + 2) - sr.top}px`;
  });

  const bandStyle =
    activeHour !== null && geom ? { left: at(activeHour / 24), width: at((activeHour + 1) / 24) - at(activeHour / 24) } : null;
  // 基线下面的短线：右侧详情正在看的那一段（深色）优先，其余只标失败 / 归纳中；太窄的块短线至少 6 个设备像素
  const marks = blocks.flatMap((b) => {
    const kind = b.ev.id === selected ? "sel" : b.on ? markOf(b.ev.state) : null;
    if (!kind) return [];
    const w = Math.max(b.w, Math.round(6 * dpr));
    const x = Math.max(0, Math.min(width - w, b.x0 + Math.round((b.w - w) / 2)));
    return [<span key={b.ev.id} className={`ev-mark ${kind}`} style={{ left: px(x), width: px(w) }} aria-hidden />];
  });

  let tip: { range: string; meta: string; title: string; rows: { id: string | null; name: string; pct: string; color: string | null }[]; more: number } | null = null;
  if (hb) {
    const ev = hb.ev;
    const shown = ev.shares.slice(0, TIP_APPS);
    tip = {
      range: `${fmtHm(ev.start)}–${fmtHm(ev.end)}`,
      meta: [durLabel({ startTime: ev.start, endTime: ev.end }), stateWord(ev.state), ev.merged > 0 ? tf("合并 {n} 段", { n: ev.merged }) : ""]
        .filter(Boolean)
        .join(" · "),
      title: ev.title,
      rows: shown.map((s) => ({ id: s.appId, name: appName(s.appId), pct: fmtPct(s.pct), color: s.appId ? palette.color(s.appId) : null })),
      more: ev.shares.length - shown.length,
    };
  }

  return (
    <section
      ref={rootRef}
      className={`sc ev-strip${isToday ? "" : " past"}`}
      tabIndex={0}
      aria-label={t("当天动态 · 每段一块，按应用着色（← → 切换小时，Home / End 到最早 / 最新）")}
      aria-describedby={tip ? TIP_ID : undefined}
      onKeyDown={onKeyDown}
      onBlur={() => (kbdHour.current = null)}
    >
      <div className="sc-in" ref={inRef} style={{ "--dp": `${1 / dpr}px`, "--sc-gap": `${px(gapDev)}px` } as CSSProperties}>
        {bandStyle && <div className="sc-band" style={bandStyle} />}
        {geom && (
          <div className={`sc-bars ev-bars${hb ? " dim" : ""}${filtered ? " filtered" : ""}`}>
            {blocks.map((b) => (
              <BlockEl key={b.ev.id} b={b} dpr={dpr} palette={palette} />
            ))}
          </div>
        )}
        {geom && hb && (
          <div className={`sc-bars sc-hv ev-bars${filtered ? " filtered" : ""}`} aria-hidden>
            <BlockEl b={hb} dpr={dpr} palette={palette} bare />
          </div>
        )}
        <div className="sc-base" style={{ left: 0, width: px(nowX) }} />
        {nowMin !== null && <div className="sc-base future" style={{ left: px(nowX), right: 0 }} />}
        {geom && marks}
        <div className="sc-ticks" aria-hidden>
          {TICKS.map((h) => (
            <i key={h} className={h % 6 === 0 ? "major" : undefined} style={{ left: h === 24 ? at(1) - px(1) : at(h / 24) }} />
          ))}
        </div>
        <div className="sc-axis" aria-hidden>
          {HOURS.map((h) => (
            <span
              key={h}
              className={[covers[h] ? "on" : "", h === activeHour ? "in" : "", h === nowHour && recording ? "cur" : ""].filter(Boolean).join(" ") || undefined}
            >
              {pad2(h)}
            </span>
          ))}
        </div>
        {nowMin !== null && geom && (
          <div
            className={`sc-now${activeHour !== null && activeHour === nowHour ? " on-band" : ""}${recording ? "" : " paused"}`}
            style={{ left: px(nowX) }}
            title={tf("现在 {t}", { t: fmtHm(now) })}
          />
        )}
        <div
          className={`sc-hit${canClick ? " has" : ""}`}
          onMouseMove={onMove}
          onMouseLeave={() => {
            setHoverId(null);
            setCanClick(false);
          }}
          onClick={onClick}
        />
      </div>
      {tip && (
        <div className="sc-tip ev-tip" ref={tipRef} role="tooltip" id={TIP_ID}>
          <div className="sc-tip-in">
            <div className="sc-tip-head">
              <span className="sc-tip-t1">{tip.range}</span>
              <span className="sc-tip-total">{tip.meta}</span>
            </div>
            {tip.title && <div className="ev-tip-title">{tip.title}</div>}
            {tip.rows.length > 0 && (
              <ul className="sc-tip-rows">
                {tip.rows.map((r) => (
                  <li key={r.id ?? "\u0000none"}>
                    <i className={`sc-tip-key${r.color ? "" : " o"}`} style={r.color ? ({ "--c": r.color } as CSSProperties) : undefined} />
                    {r.id ? <AppIcon id={r.id} icons={icons} name={r.name} size={14} /> : <span className="sc-tip-noicon" />}
                    <span className="sc-tip-name">{r.name}</span>
                    <span className="sc-tip-n">{r.pct}</span>
                  </li>
                ))}
              </ul>
            )}
            {tip.more > 0 && <div className="sc-tip-note">{tf("还有 {n} 个应用", { n: tip.more })}</div>}
          </div>
        </div>
      )}
    </section>
  );
});
