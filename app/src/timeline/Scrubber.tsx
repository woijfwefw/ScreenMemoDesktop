/**
 * 活动条：一天 24 小时 × 每 10 分钟一根柱子，网格的「缩略图」。
 *
 * - 柱高 = 4 + √(帧数 / 当天最大值) × 22px：√ 压缩，早上零星的 1–2 帧不至于被高峰压没
 * - 每根柱子按应用堆叠着色：调色板里的应用按当天应用分布的顺序自下而上（每根柱子顺序一样，颜色横向对得上），
 *   正常每个应用都有自己的颜色（appColor.ts）；没颜色的（还没登记的新应用、一天超过 16 个应用时名次最靠后的）
 *   + 未知应用 + 借不起像素的碎段并成一段退后的浅灰「其他」压在最上。调色板由 App.tsx 按当天应用算一次，
 *   和标题栏「全部应用」弹层里的分布（= 图例）共用，两边颜色永远一致；同一个应用每天都是同一个颜色
 * - 几何全按设备像素算（量宽度 + devicePixelRatio，缩放变了重算）：柱子一样宽，柱边、段界、竖线都落在整像素上；
 *   段间 2 个设备像素的底色空隙；不到 3 个设备像素的碎段先向大段借像素补到 3 个设备像素，借不起（> 可用高度的 1/4）
 *   才并进「其他」，并的时候先并别的、最后并以这根柱子为「锚」的应用（它占比最高的那一格），
 *   所以几帧的应用通常也会在某根柱子里画成自己的颜色（bins.ts stackBin / BORROW / anchorBins）
 * - 正在看的小时（scroll-spy）：浅底带 + 基线下面一道深色短线 + 小时标签加粗；柱子颜色不变（颜色只用来认应用）
 * - 有筛选时：命中的部分从基线长起（仍按应用着色），未命中的部分退成幽灵段
 * - 悬停按横坐标取格子（比瞄准细柱宽容得多）：其余柱子淡下去、悬停那根原样，竖线 + 提示（时间段 · 帧数 ·
 *   和柱子一段一段对应的明细：每个着色应用一行，太少、没单独画出来的给空心色键）；
 *   键盘聚焦时提示框按正在看的小时汇总，←/→ 换小时它跟着走
 * - 点柱子跳到那 10 分钟，点空白 / 下面的小时刻度跳到那个小时；←/→ 在有帧的小时间跳，Home/End 到最早/最新
 * - 「现在」竖线（只属于今天）：细线用正文色、顶上的圆点用珊瑚色，左右各 2 个设备像素的底色描边。
 *   竖线不用珊瑚：Claude 的柱子也是珊瑚色，同色的细线夹在它们中间会被看成一根细柱子
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import type { FrameRow } from "../types";
import { tf, useT } from "../i18n";
import type { AppPalette } from "./appColor";
import {
  BIN_COUNT,
  anchorBins,
  BINS_PER_HOUR,
  SEG_GHOST,
  SEG_OTHER,
  barLayout,
  barPx,
  binRange,
  computeBins,
  dayStartMs,
  hourCounts,
  mergeBins,
  minuteOfDay,
  stackBin,
  tipRows,
  type Bin,
  type StackSeg,
} from "./bins";
import { AppIcon } from "./TodayAside";

export type ScrubberProps = {
  day: string;
  isToday: boolean;
  now: number;
  /** 当天全部帧（未筛选） */
  frames: FrameRow[];
  /** 当前筛选条件；null = 不筛选 */
  matches: ((f: FrameRow) => boolean) | null;
  /** 网格里正在看的小时（scroll-spy） */
  activeHour: number | null;
  appName: (id: string | null) => string;
  /** 当天的应用调色板（App.tsx 算一次，与标题栏应用筛选弹层共用） */
  palette: AppPalette;
  /** minute = 那个 10 分钟格的起始分钟 */
  onJump: (hour: number, minute?: number) => void;
  /** 提示框里的应用图标；没有图标的应用显示首字母 */
  icons: Record<string, string>;
  /** 可选：录制已暂停时「现在」竖线变灰（默认 true） */
  recording?: boolean;
};

/* 下面几样动态页的动态条（pages/dynamics/EventStrip.tsx）也用：两条横轴同一套几何，外形一致 */
export const pad2 = (n: number) => String(n).padStart(2, "0");
export const fmtHm = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
export const HOURS = Array.from({ length: 24 }, (_, h) => h);
export const TICKS = Array.from({ length: 25 }, (_, h) => h);
/** 柱子区域底边（相对 .sc-in 顶部）：再往下是刻度与小时标签，点那里只跳小时 */
export const AXIS_Y = 38;
/** 段间空隙 / 单段最少高度（CSS px，按设备像素取整）：100% / 125% / 150% 下都是 2 个设备像素的缝、3 个设备像素起的段 */
export const GAP_CSS = 1.6;
export const MIN_CSS = 2.5;
/** 「其他」那行最多点几个应用的名字 */
const REST_NAMES = 2;
const TIP_ID = "sc-tip";

/** 活动条的宽度（CSS px）+ 当前 devicePixelRatio；窗口缩放 / 换显示器 / 改缩放比例时重新量 */
export type Geom = { w: number; dpr: number };

export function useGeom(ref: RefObject<HTMLElement | null>): Geom | null {
  const [geom, setGeom] = useState<Geom | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const w = el.getBoundingClientRect().width;
      const dpr = window.devicePixelRatio || 1;
      setGeom((g) => (g && g.w === w && g.dpr === dpr ? g : { w, dpr }));
    };
    read();
    const ro = new ResizeObserver(read);
    // device-pixel-content-box：只改缩放比例、CSS 宽度不变时也会通知
    try {
      ro.observe(el, { box: "device-pixel-content-box" });
    } catch {
      ro.observe(el);
    }
    // 兜底：分辨率媒体查询（每次变化后按新的 dpr 重新挂）
    let mq: MediaQueryList | null = null;
    const onDpr = () => {
      read();
      listen();
    };
    const listen = () => {
      mq?.removeEventListener("change", onDpr);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener("change", onDpr);
    };
    listen();
    return () => {
      ro.disconnect();
      mq?.removeEventListener("change", onDpr);
    };
  }, [ref]);
  return geom;
}

type Layout = { x: number[]; w: number };

/** 一根柱子（自下而上的几段） */
function Bar({ i, segs, layout, dpr, palette }: { i: number; segs: readonly StackSeg[]; layout: Layout; dpr: number; palette: AppPalette }) {
  return (
    <div className="sc-bar" data-i={i} style={{ left: layout.x[i] / dpr, width: layout.w / dpr }}>
      {segs.map((s) => {
        const color = s.key === SEG_OTHER || s.key === SEG_GHOST ? null : palette.color(s.key);
        const kind = s.key === SEG_GHOST ? " g" : color ? "" : " o";
        return (
          <i
            key={s.key}
            className={`sc-s${kind}`}
            style={{ height: s.px / dpr, ...(color ? ({ "--c": color } as CSSProperties) : null) }}
          />
        );
      })}
    </div>
  );
}

/** 一个小时的 6 根柱子：分段（帧刷新 / 筛选 / 调色板 / 缩放）变了才重渲染，悬停、换「正在看」的小时都不碰它 */
const HourBars = memo(function HourBars({
  hour,
  stacks,
  layout,
  dpr,
  palette,
}: {
  hour: number;
  stacks: readonly StackSeg[][];
  layout: Layout;
  dpr: number;
  palette: AppPalette;
}) {
  const bars = [];
  for (let i = hour * BINS_PER_HOUR; i < (hour + 1) * BINS_PER_HOUR; i++) {
    if (stacks[i].length) bars.push(<Bar key={i} i={i} segs={stacks[i]} layout={layout} dpr={dpr} palette={palette} />);
  }
  return <>{bars}</>;
});

export function Scrubber({
  day,
  isToday,
  now,
  frames,
  matches,
  activeHour,
  appName,
  palette,
  onJump,
  icons,
  recording = true,
}: ScrubberProps) {
  const t = useT();
  const dayStart = useMemo(() => dayStartMs(day), [day]);
  const all = useMemo(() => computeBins(frames, dayStart), [frames, dayStart]);
  const hit = useMemo(
    () => (matches ? computeBins(frames.filter(matches), dayStart) : all),
    [frames, matches, dayStart, all],
  );
  const max = useMemo(() => all.reduce((m, b) => Math.max(m, b.count), 1), [all]);
  // 小时刻度「有数据」跟着筛选走：被筛掉的小时点了也没处跳
  const hourHas = useMemo(() => hourCounts(hit).map((n) => n > 0), [hit]);

  const nowMin = isToday ? Math.min(1440, minuteOfDay(now)) : null;
  const nowBin = nowMin === null ? BIN_COUNT - 1 : Math.min(BIN_COUNT - 1, Math.floor(nowMin / 10));
  const nowHour = nowMin === null ? null : Math.min(23, Math.floor(nowMin / 60));

  const rootRef = useRef<HTMLElement>(null);
  const inRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  /** 键盘在操作活动条（聚焦后按过 ← → Home End，或 Tab 进来）：提示框按正在看的小时汇总 */
  const [kbd, setKbd] = useState(false);

  // 键盘汇总提示：点别处 / 滚轮滚网格时收起（焦点可能还留在活动条上）
  useEffect(() => {
    if (!kbd) return;
    const off = () => setKbd(false);
    window.addEventListener("pointerdown", off, true);
    window.addEventListener("wheel", off, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", off, true);
      window.removeEventListener("wheel", off, { capture: true });
    };
  }, [kbd]);

  const geom = useGeom(inRef);
  const dpr = geom?.dpr ?? 1;
  /** 活动条宽度（设备像素） */
  const width = geom ? Math.round(geom.w * dpr) : 0;
  const layout = useMemo(() => barLayout(width), [width]);
  /** 设备像素 → CSS px */
  const px = (dev: number) => dev / dpr;
  /** 一天里的位置（0–1）→ 取整到设备像素的 CSS px */
  const at = (frac: number) => px(Math.round(frac * width));
  const gapDev = Math.max(1, Math.round(GAP_CSS * dpr));

  const colored = palette.colored;
  // 每个着色应用的「锚」（它占比最高的那一格）：那根柱子并碎段时最后才并它，几帧的应用也在活动条里出现一次自己的颜色
  const anchors = useMemo(() => anchorBins(hit, colored), [hit, colored]);
  const stacks = useMemo(() => {
    const opts = { gap: gapDev, min: Math.max(1, Math.round(MIN_CSS * dpr)) };
    return all.map((b, i) => stackBin(b, hit[i], colored, { ...opts, height: barPx(b.count, max, dpr), keep: anchors.get(i) }));
  }, [all, hit, colored, anchors, max, dpr, gapDev]);

  const binAt = (clientX: number) => {
    const r = inRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.max(0, Math.min(BIN_COUNT - 1, Math.floor(((clientX - r.left) / r.width) * BIN_COUNT)));
  };
  /** 未来的格子不能悬停也不能点 */
  const live = (i: number) => i <= nowBin;
  const clickable = (i: number) => live(i) && hourHas[Math.floor(i / BINS_PER_HOUR)];

  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const i = binAt(e.clientX);
    setHover(live(i) ? i : null);
    if (kbd) setKbd(false);
  };
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const i = binAt(e.clientX);
    if (!clickable(i)) return;
    const hour = Math.floor(i / BINS_PER_HOUR);
    const top = inRef.current?.getBoundingClientRect().top ?? 0;
    const onAxis = e.clientY - top > AXIS_Y;
    if (!onAxis && hit[i].count) onJump(hour, (i % BINS_PER_HOUR) * 10);
    else onJump(hour);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const hrs = HOURS.filter((h) => hourHas[h]);
    if (!hrs.length) return;
    e.preventDefault();
    setKbd(true);
    let target: number;
    if (e.key === "Home") target = hrs[0];
    else if (e.key === "End") target = hrs[hrs.length - 1];
    else if (e.key === "ArrowLeft") target = [...hrs].reverse().find((h) => h < (activeHour ?? 24)) ?? hrs[0];
    else target = hrs.find((h) => h > (activeHour ?? -1)) ?? hrs[hrs.length - 1];
    onJump(target);
  };

  /** 悬停格子的中心线（设备像素）：柱宽是奇数时取左半，竖线正好压在柱子正中那一列 */
  const hoverX = hover === null ? 0 : layout.x[hover] + Math.floor(layout.w / 2);
  /** 键盘汇总的小时（悬停优先） */
  const kbdHour = hover === null && kbd && activeHour !== null ? activeHour : null;
  const tipX = hover !== null ? hoverX : kbdHour !== null ? Math.round(((kbdHour + 0.5) / 24) * width) : 0;

  // 提示框：水平居中于格子 / 小时，但不越出活动条两端；左上角取整到设备像素（布局阶段做，不闪；位置不整字会发虚）
  useLayoutEffect(() => {
    const tip = tipRef.current;
    const root = rootRef.current;
    const inner = inRef.current;
    if ((hover === null && kbdHour === null) || !tip || !root || !inner) return;
    const sr = root.getBoundingClientRect();
    const ir = inner.getBoundingClientRect();
    const cx = ir.left - sr.left + tipX / dpr;
    const w = tip.offsetWidth;
    const left = Math.max(8, Math.min(sr.width - w - 8, cx - w / 2));
    const snap = (abs: number) => Math.round(abs * dpr) / dpr;
    tip.style.left = `${snap(sr.left + left) - sr.left}px`;
    tip.style.top = `${snap(sr.bottom + 2) - sr.top}px`;
  });

  // 提示内容：和柱子一段一段对应（只列画实的命中部分）；键盘时按小时汇总
  /** key：solid = 实心色键（画成了自己的一段）、hollow = 空心（太少，没单独画出来）、none = 不给色键 */
  type Row = { id: string | null; name: string; n: number; color: string | null; key: "solid" | "hollow" | "none" };
  let tip: { range: string; total: string; rows: Row[]; folded: boolean } | null = null;
  const fmtFrames = (n: number) => (n === 1 ? t("1 帧") : tf("{n} 帧", { n: n.toLocaleString("en-US") }));
  const tipFor = (range: string, a: Bin, h: Bin, segs: readonly StackSeg[] | null) => {
    const total = !a.count ? t("无记录") : h.count === a.count ? fmtFrames(a.count) : tf("命中 {h} / {n} 帧", { h: h.count, n: a.count });
    const { rows, rest, restApps, restDrawn } = tipRows(h, colored, segs);
    const out: Row[] = rows.map((r) => ({
      id: r.appId,
      name: appName(r.appId),
      n: r.n,
      color: palette.color(r.appId),
      key: r.drawn ? "solid" : "hollow",
    }));
    if (rest > 0) {
      const names = restApps.slice(0, REST_NAMES).map((x) => appName(x.appId));
      const name = !names.length
        ? t("其他")
        : tf(restApps.length > REST_NAMES ? "其他 · {apps} 等" : "其他 · {apps}", { apps: names.join(t("、")) });
      out.push({ id: null, name, n: rest, color: null, key: restDrawn ? "solid" : "none" });
    }
    return { range, total, rows: out, folded: rows.some((r) => !r.drawn) };
  };
  if (hover !== null) {
    const r = binRange(hover);
    // 正在录的这一格只到「现在」，不写成 14:40
    const to = isToday && hover === nowBin ? fmtHm(now) : r.to;
    tip = tipFor(`${r.from}–${to}`, all[hover], hit[hover], stacks[hover]);
  } else if (kbdHour !== null) {
    const from = kbdHour * BINS_PER_HOUR;
    const slice = (bins: readonly Bin[]) => mergeBins(bins.slice(from, from + BINS_PER_HOUR));
    const to = isToday && kbdHour === nowHour ? fmtHm(now) : `${pad2(kbdHour + 1)}:00`;
    tip = tipFor(`${pad2(kbdHour)}:00–${to}`, slice(all), slice(hit), null);
  }
  const dim = hover !== null && stacks[hover].length > 0;

  const band =
    activeHour !== null && geom
      ? { left: at(activeHour / 24), width: at((activeHour + 1) / 24) - at(activeHour / 24) }
      : null;
  const nowX = nowMin === null ? width : Math.round((nowMin / 1440) * width);

  return (
    <section
      ref={rootRef}
      className={`sc${isToday ? "" : " past"}`}
      tabIndex={0}
      aria-label={t("当日活动 · 每 10 分钟帧数，按应用着色（← → 切换小时，Home / End 到最早 / 最新）")}
      aria-describedby={tip ? TIP_ID : undefined}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) setKbd(true);
      }}
      onBlur={() => setKbd(false)}
    >
      <div className="sc-in" ref={inRef} style={{ "--dp": `${1 / dpr}px`, "--sc-gap": `${px(gapDev)}px` } as CSSProperties}>
        {band && <div className="sc-band" style={band} />}
        {geom && (
          <div className={`sc-bars${dim ? " dim" : ""}${matches ? " filtered" : ""}`}>
            {HOURS.map((h) => (
              <HourBars key={h} hour={h} stacks={stacks} layout={layout} dpr={dpr} palette={palette} />
            ))}
          </div>
        )}
        {geom && dim && hover !== null && (
          <div className={`sc-bars sc-hv${matches ? " filtered" : ""}`} aria-hidden>
            <Bar i={hover} segs={stacks[hover]} layout={layout} dpr={dpr} palette={palette} />
          </div>
        )}
        <div className="sc-base" style={{ left: 0, width: px(nowX) }} />
        {nowMin !== null && <div className="sc-base future" style={{ left: px(nowX), right: 0 }} />}
        {band && <div className="sc-seg" style={band} />}
        <div className="sc-ticks" aria-hidden>
          {TICKS.map((h) => (
            <i key={h} className={h % 6 === 0 ? "major" : undefined} style={{ left: h === 24 ? at(1) - px(1) : at(h / 24) }} />
          ))}
        </div>
        <div className="sc-axis" aria-hidden>
          {HOURS.map((h) => (
            <span
              key={h}
              className={[hourHas[h] ? "on" : "", h === activeHour ? "in" : "", h === nowHour && recording ? "cur" : ""]
                .filter(Boolean)
                .join(" ") || undefined}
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
        {hover !== null && geom && <div className="sc-cursor" style={{ left: px(hoverX) }} />}
        <div
          className={`sc-hit${hover !== null && clickable(hover) ? " has" : ""}`}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          onClick={onClick}
        />
      </div>
      {tip && (
        <div className="sc-tip" ref={tipRef} role="tooltip" id={TIP_ID}>
          <div className="sc-tip-in">
            <div className="sc-tip-head">
              <span className="sc-tip-t1">{tip.range}</span>
              <span className="sc-tip-total">{tip.total}</span>
            </div>
            {tip.rows.length > 0 && (
              <ul className="sc-tip-rows">
                {tip.rows.map((r) => (
                  <li key={r.id ?? "\u0000rest"}>
                    <i
                      className={`sc-tip-key${r.key === "none" ? " none" : r.color ? (r.key === "hollow" ? " hollow" : "") : " o"}`}
                      style={r.color ? ({ "--c": r.color } as CSSProperties) : undefined}
                    />
                    {r.id ? <AppIcon id={r.id} icons={icons} name={r.name} size={14} /> : <span className="sc-tip-noicon" />}
                    <span className="sc-tip-name">{r.name}</span>
                    <span className="sc-tip-n">{r.n.toLocaleString("en-US")}</span>
                  </li>
                ))}
              </ul>
            )}
            {tip.folded && <div className="sc-tip-note">{t("空心色键：帧太少，没单独画出来")}</div>}
          </div>
        </div>
      )}
    </section>
  );
}

