/**
 * 应用页第二级：单应用详情。自上而下：
 *   应用头（吸顶）：返回 · 图标 · 名称与标签 · 全部历史摘要（帧数 · 占用 · 首次 · 最近）· 截图设置
 *   概览：今天 / 近 7 天 / 近 30 天的使用时长与帧数 · 占全部记录的比例与占用
 *   使用节律：近 30 天逐日柱（点一天跳到那天的截图）+ 一天中的时段（近 30 天按小时合计）
 *   常用窗口（近 30 天按窗口标题聚合，点一行只看这个窗口的截图）· 相关动态（点一条在动态页打开）
 *   截图：按天分组（日期标题吸在应用头下沿），同一窗口内容几乎相同的连续截图默认折成一叠，点角标展开
 * 柱子沿用时间线活动条的画法（方角、按设备像素取整、1px 基线、悬停时其余柱子淡下去、提示框挂在下面），
 * 颜色是这个应用在活动条里的颜色（appColor），两边一眼对得上。
 * 时长是估算：每帧算到同一设备的下一帧，单次最多 2 分钟（desktop/data/queries.ts USAGE_GAP_CAP_MS）。
 * 样式在 apps.css 的「应用详情」段（.ap-detail / .ap-dh-* / .ap-sec-* …）。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { ChevronLeft, Info, Settings2, X } from "lucide-react";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { Switch } from "../../ui/Switch";
import { NumField } from "../../ui/NumField";
import { invoke } from "../../platform";
import type { AppStatEx, FrameRow } from "../../types";
import { useIncrementalGrid } from "../../hooks";
import { AppIcon, FrameCard } from "../../timeline/FrameCard";
import { useAppPalette } from "../../timeline/appColor";
import { toDaySegment } from "../../timeline/segmentsView";
import { t, tf, useT } from "../../i18n";
import { fmtClock, fmtDayKey, fmtFirst, fmtLast, fmtPct, fmtSize, localDayKey, startOfLocalDay, type Fmt } from "./model";
import {
  columnHeight,
  columnLayout,
  commonTitleSuffix,
  dailySeries,
  displayTitle,
  fmtFrames,
  fmtUsage,
  groupSimilar,
  peakHours,
  relatedAsSegmentRow,
  titleKey,
  type AppDetailData,
  type RelatedSegment,
  type WindowStat,
} from "./detail";

export type AppSettings = {
  useCustom: boolean;
  captureIntervalMs?: number | null;
  imageFormat?: string | null;
  useTargetSize?: boolean | null;
  targetSizeKb?: number | null;
};
type DayStat = { day: string; count: number };

const fmt: Fmt = (zh, vars) => (vars ? tf(zh, vars) : t(zh));
const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad2 = (n: number) => String(n).padStart(2, "0");
const FOLD_KEY = "sm_apps_fold";
/** 一天最多拉多少帧（取最新的这么多帧） */
const DAY_LIMIT = 2000;
/** 常用窗口 / 相关动态默认显示几行 */
const WINDOW_ROWS = 6;
const RELATED_ROWS = 4;

const readFold = () => {
  try {
    return localStorage.getItem(FOLD_KEY) !== "0";
  } catch {
    return true;
  }
};

/** 「今天」「昨天」「11月12日 周三」 */
function dayLabel(day: string, now: number): string {
  const today = localDayKey(now);
  if (day === today) return t("今天");
  if (day === localDayKey(startOfLocalDay(now) - 1)) return t("昨天");
  const d = new Date(`${day}T00:00:00`);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const date = sameYear ? fmtDayKey(day, fmt) : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return `${date} ${t(WD[d.getDay()])}`;
}

/** 下一个本地零点（跨夏令时也对） */
const nextMidnight = (start: number) => {
  const d = new Date(start);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

/* ======================= 柱图（活动条的画法） ======================= */

/** 宽度（CSS px）+ devicePixelRatio；缩放比例变了也重新量（同 Scrubber 的 useGeom） */
function useGeom(ref: RefObject<HTMLElement | null>): { w: number; dpr: number } | null {
  const [geom, setGeom] = useState<{ w: number; dpr: number } | null>(null);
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
    try {
      ro.observe(el, { box: "device-pixel-content-box" });
    } catch {
      ro.observe(el);
    }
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

type BarItem = { value: number; title: string; total: string; sub?: string };
type AxisLabel = { at: number; text: string; strong?: boolean; align?: "start" | "center" | "end" };

/** 柱区高度（CSS px） */
const BAR_H = 52;
const LABEL_W = 56;

/**
 * 一排等宽柱：悬停按横坐标取格子（其余柱子淡下去 + 竖线 + 提示框），键盘 ← → / Home / End 移动、Enter 选中。
 * 只有一个 Tab 停靠点（同活动条）；提示框是 role=tooltip，键盘移动时由 aria-describedby 读出。
 */
const UsageBars = memo(function UsageBars({
  id,
  items,
  axis,
  color,
  ariaLabel,
  gapCss,
  onPick,
}: {
  id: string;
  items: readonly BarItem[];
  axis: readonly AxisLabel[];
  color: string;
  ariaLabel: string;
  gapCss: number;
  /** 点一根有值的柱子（或键盘 Enter） */
  onPick?: (i: number) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const inRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const geom = useGeom(inRef);
  const dpr = geom?.dpr ?? 1;
  const width = geom ? Math.round(geom.w * dpr) : 0;
  const gap = Math.max(1, Math.round(gapCss * dpr));
  const layout = useMemo(() => columnLayout(width, items.length, gap), [width, items.length, gap]);
  const max = items.reduce((m, it) => Math.max(m, it.value), 0);
  const full = Math.round(BAR_H * dpr);
  const min = Math.max(1, Math.round(2 * dpr));
  const [hover, setHover] = useState<number | null>(null);
  const [kbd, setKbd] = useState<number | null>(null);
  const active = hover ?? kbd;

  const idxAt = (clientX: number) => {
    const r = inRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.max(0, Math.min(items.length - 1, Math.floor(((clientX - r.left) / r.width) * items.length)));
  };
  const lastWithValue = () => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].value > 0) return i;
    return items.length - 1;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = kbd ?? lastWithValue();
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = Math.max(0, cur - 1);
    else if (e.key === "ArrowRight") next = Math.min(items.length - 1, cur + 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if ((e.key === "Enter" || e.key === " ") && onPick && kbd !== null && items[kbd].value > 0) {
      e.preventDefault();
      onPick(kbd);
      return;
    } else if (e.key === "Escape" && kbd !== null) {
      e.preventDefault();
      setKbd(null);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    setHover(null);
    setKbd(next);
  };

  /** 柱子中心线（设备像素） */
  const center = (i: number) => (layout.x[i] ?? 0) + Math.floor(layout.w / 2);

  // 提示框：水平居中于柱子、夹在图的两端之内，左上角取整到设备像素（不用 translate，字不发虚）
  useLayoutEffect(() => {
    const tip = tipRef.current;
    const root = rootRef.current;
    const inner = inRef.current;
    if (active === null || !tip || !root || !inner) return;
    const rr = root.getBoundingClientRect();
    const ir = inner.getBoundingClientRect();
    const cx = ir.left - rr.left + center(active) / dpr;
    const w = tip.offsetWidth;
    const left = Math.max(0, Math.min(rr.width - w, cx - w / 2));
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    tip.style.left = `${snap(rr.left + left) - rr.left}px`;
  });

  const tip = active !== null ? items[active] : null;
  const tipId = `${id}-tip`;
  const label = (a: AxisLabel) => {
    const c = center(a.at) / dpr;
    const align = a.align ?? "center";
    const left = align === "start" ? (layout.x[a.at] ?? 0) / dpr : align === "end" ? ((layout.x[a.at] ?? 0) + layout.w) / dpr - LABEL_W : c - LABEL_W / 2;
    return Math.round(left * dpr) / dpr;
  };

  return (
    <div
      ref={rootRef}
      className={`ap-bars${active !== null && tip && tip.value > 0 ? " dim" : ""}`}
      role="group"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-describedby={tip ? tipId : undefined}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) setKbd(lastWithValue());
      }}
      onBlur={() => setKbd(null)}
      style={{ "--c": color } as CSSProperties}
    >
      <div className="ap-bars-in" ref={inRef}>
        {geom &&
          items.map((it, i) => {
            const h = columnHeight(it.value, max, full, min);
            if (!h) return null;
            return (
              <i
                key={i}
                className={`ap-bar${i === active ? " on" : ""}`}
                style={{ left: layout.x[i] / dpr, width: layout.w / dpr, height: h / dpr }}
              />
            );
          })}
        <div className="ap-bars-base" />
        {geom && active !== null && <div className="ap-bars-cursor" style={{ left: center(active) / dpr }} />}
        <div
          className={`ap-bars-hit${onPick && hover !== null && items[hover]?.value > 0 ? " has" : ""}`}
          onMouseMove={(e: MouseEvent<HTMLDivElement>) => {
            setHover(idxAt(e.clientX));
            if (kbd !== null) setKbd(null);
          }}
          onMouseLeave={() => setHover(null)}
          onClick={(e) => {
            const i = idxAt(e.clientX);
            if (onPick && items[i].value > 0) onPick(i);
          }}
        />
      </div>
      <div className="ap-bars-axis" aria-hidden>
        {geom &&
          axis.map((a) => (
            <span
              key={a.at}
              className={`${a.strong ? "on " : ""}${a.align ?? "center"}`}
              style={{ left: label(a), width: LABEL_W }}
            >
              {a.text}
            </span>
          ))}
      </div>
      {tip && (
        <div className="ap-tip" ref={tipRef} role="tooltip" id={tipId}>
          <div className="ap-tip-in">
            <div className="ap-tip-head">
              <span className="ap-tip-t">{tip.title}</span>
              <span className="ap-tip-v">{tip.total}</span>
            </div>
            {tip.sub && <div className="ap-tip-sub">{tip.sub}</div>}
          </div>
        </div>
      )}
    </div>
  );
});

/* ======================= 概览 ======================= */

function StatTiles({
  data,
  totals,
  note,
}: {
  data: AppDetailData;
  totals: { frames: number; bytes: number } | null;
  note: string;
}) {
  const t = useT();
  const activeDays30 = data.daily.filter((d) => d.frames > 0).length;
  const tile = (key: string, label: string, value: string, sub: string, muted = false) => (
    <div className="ap-stat" key={key} title={note}>
      <div className="ap-stat-l">{label}</div>
      <div className={`ap-stat-v${muted ? " muted" : ""}`}>{value}</div>
      <div className="ap-stat-s">{sub}</div>
    </div>
  );
  const frameShare = totals && totals.frames > 0 ? data.total.frames / totals.frames : null;
  const byteShare = totals && totals.bytes > 0 ? data.total.bytes / totals.bytes : null;
  return (
    <section className="ap-stats" aria-label={t("使用概览")}>
      {tile(
        "today",
        t("今天"),
        fmtUsage(data.today.ms, fmt),
        data.today.frames ? fmtFrames(data.today.frames, fmt) : t("今天还没有使用"),
        !data.today.ms,
      )}
      {tile("week", t("近 7 天"), fmtUsage(data.week.ms, fmt), fmtFrames(data.week.frames, fmt), !data.week.ms)}
      {tile(
        "month",
        t("近 30 天"),
        fmtUsage(data.month.ms, fmt),
        data.month.frames ? `${fmtFrames(data.month.frames, fmt)} · ${tf("{n} 天有记录", { n: activeDays30 })}` : fmtFrames(0, fmt),
        !data.month.ms,
      )}
      <div className="ap-stat" title={t("按帧数计算；占用 = 这个应用的截图文件大小")}>
        <div className="ap-stat-l">{t("占全部记录")}</div>
        <div className="ap-stat-v">{frameShare == null ? "—" : fmtPct(frameShare)}</div>
        <div className="ap-stat-s">
          {byteShare == null
            ? fmtSize(data.total.bytes)
            : tf("{size} · 占用 {pct}", { size: fmtSize(data.total.bytes), pct: fmtPct(byteShare) })}
        </div>
      </div>
    </section>
  );
}

/* ======================= 使用节律 ======================= */

function Rhythm({
  data,
  color,
  note,
  onPickDay,
}: {
  data: AppDetailData;
  color: string;
  note: string;
  onPickDay: (day: string) => void;
}) {
  const t = useT();
  const now = data.now;
  const series = useMemo(() => dailySeries(data.daily, now), [data.daily, now]);
  const activeDays = series.filter((d) => d.frames > 0).length;
  const perDay = activeDays ? data.month.ms / activeDays : 0;
  const peak = useMemo(() => peakHours(data.hours), [data.hours]);

  const dayItems: BarItem[] = useMemo(
    () =>
      series.map((d) => ({
        value: d.ms,
        title: dayLabel(d.day, now),
        total: d.frames ? fmtUsage(d.ms, fmt) : t("无记录"),
        sub: d.frames ? fmtFrames(d.frames, fmt) : undefined,
      })),
    [series, now, t],
  );
  const last = series.length - 1;
  const dayAxis: AxisLabel[] = useMemo(
    () => [
      { at: 0, text: fmtDayKey(series[0].day, fmt), align: "start" },
      { at: 10, text: fmtDayKey(series[10].day, fmt) },
      { at: 20, text: fmtDayKey(series[20].day, fmt) },
      { at: last, text: t("今天"), strong: true, align: "end" },
    ],
    [series, last, t],
  );

  const hourItems: BarItem[] = useMemo(
    () =>
      data.hours.map((h, i) => ({
        value: h.ms,
        title: `${pad2(i)}:00–${pad2((i + 1) % 24)}:00`,
        total: h.frames ? tf("共 {d}", { d: fmtUsage(h.ms, fmt) }) : t("无记录"),
        sub: h.frames && activeDays ? tf("活跃日平均 {d}", { d: fmtUsage(h.ms / activeDays, fmt) }) : undefined,
      })),
    [data.hours, activeDays, t],
  );
  const hourAxis: AxisLabel[] = useMemo(
    () => [0, 3, 6, 9, 12, 15, 18, 21].map((h) => ({ at: h, text: pad2(h), strong: !!peak && inPeak(h, peak) })),
    [peak],
  );

  return (
    <section className="ap-card ap-rhythm" aria-labelledby="ap-rhythm-h">
      <div className="ap-card-head">
        <h2 id="ap-rhythm-h">{t("使用节律")}</h2>
        <span className="ap-hint" title={note} aria-label={note} role="img">
          <Info aria-hidden />
        </span>
      </div>
      <div className="ap-rhythm-body">
        <div className="ap-chart">
          <div className="ap-chart-head">
            <span className="ap-chart-t">{t("近 30 天")}</span>
            <span className="ap-chart-s">
              {activeDays ? tf("活跃日平均 {d} · {n} 天有记录", { d: fmtUsage(perDay, fmt), n: activeDays }) : t("近 30 天没有记录")}
            </span>
          </div>
          <UsageBars
            id="ap-days"
            items={dayItems}
            axis={dayAxis}
            color={color}
            gapCss={3}
            ariaLabel={t("近 30 天每天的使用时长（← → 切换日期，Enter 查看那天的截图）")}
            onPick={(i) => onPickDay(series[i].day)}
          />
        </div>
        <div className="ap-chart">
          <div className="ap-chart-head">
            <span className="ap-chart-t">{t("一天中的时段")}</span>
            <span className="ap-chart-s">
              {peak ? tf("多在 {from}–{to}", { from: `${pad2(peak.from)}:00`, to: `${pad2(peak.to)}:00` }) : t("近 30 天合计")}
            </span>
          </div>
          <UsageBars
            id="ap-hours"
            items={hourItems}
            axis={hourAxis}
            color={color}
            gapCss={3}
            ariaLabel={t("一天中各小时的使用时长，近 30 天合计（← → 切换小时）")}
          />
        </div>
      </div>
    </section>
  );
}

const inPeak = (h: number, p: { from: number; to: number }) =>
  p.from < p.to ? h >= p.from && h < p.to : h >= p.from || h < p.to;

/* ======================= 常用窗口 ======================= */

function WindowList({
  windows,
  total,
  filter,
  color,
  now,
  onFilter,
}: {
  windows: readonly WindowStat[];
  total: number;
  filter: string | null;
  color: string;
  now: number;
  onFilter: (key: string | null) => void;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const suffix = useMemo(() => commonTitleSuffix(windows), [windows]);
  const max = windows.reduce((m, w) => Math.max(m, w.ms), 0);
  // 正在筛选的窗口排在折叠线以下时也要看得见
  const filteredAt = filter == null ? -1 : windows.findIndex((w) => w.key === filter);
  const shown = all ? windows : windows.slice(0, Math.max(WINDOW_ROWS, filteredAt + 1));
  return (
    <section className="ap-card ap-windows" aria-labelledby="ap-win-h" style={{ "--c": color } as CSSProperties}>
      <div className="ap-card-head">
        <h2 id="ap-win-h">{t("常用窗口")}</h2>
        <span className="ap-card-s">{tf("近 30 天 · {n} 个", { n: total })}</span>
      </div>
      {windows.length === 0 ? (
        <p className="ap-card-empty">{t("近 30 天没有记录")}</p>
      ) : (
        <ul className="ap-win-list">
          {shown.map((w) => {
            const name = w.key ? displayTitle(w.key, suffix) : t("无窗口标题");
            const on = filter === w.key;
            const pct = max > 0 ? Math.max(2, (w.ms / max) * 100) : 0;
            return (
              <li key={w.key}>
                <button
                  type="button"
                  className={`ap-win${on ? " on" : ""}${w.key ? "" : " untitled"}`}
                  aria-pressed={on}
                  title={tf("{title}\n{d} · {frames} · 最近 {time}\n点击只看这个窗口的截图", {
                    title: w.key || t("无窗口标题"),
                    d: fmtUsage(w.ms, fmt),
                    frames: fmtFrames(w.frames, fmt),
                    time: fmtLast(w.lastAt, now, fmt),
                  })}
                  onClick={() => onFilter(on ? null : w.key)}
                >
                  <span className="ap-win-name">{name}</span>
                  <span className="ap-win-bar" aria-hidden>
                    <i style={{ width: `${pct}%` }} />
                  </span>
                  <span className="ap-win-v">{fmtUsage(w.ms, fmt)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {windows.length > WINDOW_ROWS && (
        <div className="ap-card-foot">
          <button type="button" className="link-quiet" onClick={() => setAll((v) => !v)}>
            {all ? t("收起") : tf("显示全部 {n} 个", { n: windows.length })}
          </button>
          {all && total > windows.length && <span className="ap-card-s">{tf("只列出时长最多的 {n} 个", { n: windows.length })}</span>}
        </div>
      )}
    </section>
  );
}

/* ======================= 相关动态 ======================= */

function RelatedList({
  items,
  color,
  now,
  onOpen,
}: {
  items: readonly RelatedSegment[];
  color: string;
  now: number;
  onOpen?: (day: string, segmentId: number) => void;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const rows = useMemo(
    () =>
      items.flatMap((r) => {
        const seg = toDaySegment(relatedAsSegmentRow(r));
        return seg ? [{ r, seg }] : [];
      }),
    [items],
  );
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, RELATED_ROWS);
  return (
    <section className="ap-card ap-related" aria-labelledby="ap-rel-h" style={{ "--c": color } as CSSProperties}>
      <div className="ap-card-head">
        <h2 id="ap-rel-h">{t("相关动态")}</h2>
        <span className="ap-card-s">{t("这个应用占一成以上画面的动态")}</span>
      </div>
      <ul className="ap-rel-list">
        {shown.map(({ r, seg }) => {
          const share = r.allFrames > 0 ? r.appFrames / r.allFrames : 1;
          const when = `${dayLabel(localDayKey(r.startTime), now)} ${fmtClock(r.startTime)}–${fmtClock(r.endTime)}`;
          const body = (
            <>
              <span className="ap-rel-top">
                <span className="ap-rel-time">{when}</span>
                <span className="ap-rel-share" title={tf("这一段里 {pct} 的截图来自这个应用", { pct: fmtPct(share) })}>
                  <span className="ap-rel-meter" aria-hidden>
                    <i style={{ width: `${Math.max(4, share * 100)}%` }} />
                  </span>
                  {fmtPct(share)}
                </span>
              </span>
              <span className="ap-rel-title">{seg.title}</span>
              {seg.summary && <span className="ap-rel-sum">{seg.summary}</span>}
            </>
          );
          return (
            <li key={r.id}>
              {onOpen ? (
                <button type="button" className="ap-rel" title={t("在动态页打开")} onClick={() => onOpen(localDayKey(r.startTime), r.id)}>
                  {body}
                </button>
              ) : (
                <div className="ap-rel">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      {rows.length > RELATED_ROWS && (
        <div className="ap-card-foot">
          <button type="button" className="link-quiet" onClick={() => setAll((v) => !v)}>
            {all ? t("收起") : tf("显示全部 {n} 条", { n: rows.length })}
          </button>
        </div>
      )}
    </section>
  );
}

/* ======================= 截图：某一天 ======================= */

type GridItem = { frame: FrameRow; group: FrameRow[] | null; lead: boolean; open: boolean };

function DaySection({
  appId,
  day,
  count,
  filter,
  fold,
  now,
  appName,
  icons,
  onOpenFrame,
}: {
  appId: string;
  day: string;
  count: number;
  filter: string | null;
  fold: boolean;
  now: number;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
}) {
  const t = useT();
  const [frames, setFrames] = useState<FrameRow[] | null>(null);
  useEffect(() => {
    let live = true;
    const start = new Date(`${day}T00:00:00`).getTime();
    // 一天超过 DAY_LIMIT 帧时取最新的那些（frames_in_range 是升序）
    invoke<FrameRow[]>("frames_in_range", {
      startMs: start,
      endMs: nextMidnight(start),
      appId,
      limit: DAY_LIMIT,
      offset: Math.max(0, count - DAY_LIMIT),
      ...(filter != null ? { titleKey: filter } : {}),
    })
      .then((rows) => {
        if (!live) return;
        // 还没重启的旧桌面进程不认识 titleKey：前端再筛一遍
        const list = filter != null ? rows.filter((f) => titleKey(f.windowTitle) === filter) : rows;
        setFrames(list.reverse()); // 一天内新帧在前
      })
      .catch(() => live && setFrames([]));
    return () => {
      live = false;
    };
  }, [appId, day, count, filter]);

  const groups = useMemo(() => (frames ? (fold ? groupSimilar(frames) : frames.map((f) => [f])) : []), [frames, fold]);
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const items = useMemo(() => {
    const out: GridItem[] = [];
    for (const g of groups) {
      if (g.length > 1 && !opened.has(g[0].id)) out.push({ frame: g[0], group: g, lead: true, open: false });
      else g.forEach((f, i) => out.push({ frame: f, group: g.length > 1 ? g : null, lead: i === 0, open: g.length > 1 }));
    }
    return out;
  }, [groups, opened]);
  const { count: visibleCount, hasMore, sentinelRef } = useIncrementalGrid(items.length, `${appId}:${day}:${filter}:${fold}`, 48);
  // 查看器里 ← → 在这一天的全部帧之间切换（折叠起来的也在里面）
  const openCard = useCallback((f: FrameRow) => onOpenFrame(f, frames ?? [f]), [onOpenFrame, frames]);
  const toggle = (lead: FrameRow) =>
    setOpened((s) => {
      const next = new Set(s);
      if (next.has(lead.id)) next.delete(lead.id);
      else next.add(lead.id);
      return next;
    });

  const shownCount = frames?.length ?? count;
  const folded = fold && frames ? groups.length : null;
  return (
    <section className="ap-day" id={`ap-day-${day}`}>
      <div className="hm-datehead">
        {dayLabel(day, now)}
        <span className="hm-sub">
          {fmtFrames(shownCount, fmt)}
          {folded !== null && folded < shownCount && ` · ${tf("合并后 {n} 张", { n: folded })}`}
        </span>
      </div>
      <div className="hm-grid">
        {items.slice(0, visibleCount).map((it) => {
          const card = (
            <FrameCard
              frame={it.frame}
              appName={appName}
              icon={it.frame.appId ? icons[it.frame.appId] : undefined}
              onOpen={openCard}
            />
          );
          if (!it.group || !it.lead) return <div key={it.frame.id} className={`ap-cell${it.group ? " in-open" : ""}`}>{card}</div>;
          const g = it.group;
          const range = `${fmtClock(g[g.length - 1].capturedAt, true)}–${fmtClock(g[0].capturedAt, true)}`;
          return (
            <div key={it.frame.id} className={`ap-cell ap-stack${it.open ? " open" : ""}`}>
              {card}
              <button
                type="button"
                className="ap-stack-n"
                aria-expanded={it.open}
                aria-label={it.open ? t("收起相似截图") : tf("展开 {n} 张相似截图", { n: g.length })}
                title={tf("{range} · {n} 张相似截图", { range, n: g.length })}
                onClick={() => toggle(g[0])}
              >
                {it.open ? t("收起") : `+${g.length - 1}`}
              </button>
            </div>
          );
        })}
      </div>
      {hasMore && (
        <div className="hm-more" ref={sentinelRef}>
          {tf("已显示 {x} / {n} 张，继续滚动加载…", { x: Math.min(visibleCount, items.length), n: items.length })}
        </div>
      )}
    </section>
  );
}

/* ======================= 按应用设置面板 ======================= */

const INTERVALS: [number | null, string][] = [
  [null, "跟随全局"],
  [1000, "1 秒"],
  [2000, "2 秒"],
  [3000, "3 秒"],
  [5000, "5 秒"],
  [10000, "10 秒"],
  [30000, "30 秒"],
  [60000, "60 秒"],
];

function AppSettingsPanel({
  appId,
  value,
  onChange,
  onDeleted,
}: {
  appId: string;
  value: AppSettings;
  onChange: (s: AppSettings) => void;
  onDeleted: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = (patch: Partial<AppSettings>) => {
    const next = { ...value, ...patch };
    onChange(next);
    invoke("save_app_settings", { appId, settings: next }).catch(() => {});
  };
  const disabled = !value.useCustom;

  return (
    <section className="card st-card ap-panel">
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">对这个应用使用自定义设置</div>
          <div className="st-row-desc">
            {value.useCustom ? "已自定义——下方未设置的项仍跟随全局" : "跟随全局设置；打开后可单独定制"}
          </div>
        </div>
        <Switch checked={value.useCustom} onChange={(next) => save({ useCustom: next })} ariaLabel="按应用自定义" />
      </div>

      <div className={`ap-panel-body${disabled ? " off" : ""}`}>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">截屏间隔</div>
            <div className="st-row-desc">该应用在前台时的最小采集间隔</div>
          </div>
          <Select
            value={String(value.captureIntervalMs ?? "")}
            onChange={(v) => save({ captureIntervalMs: v ? Number(v) : null })}
            options={INTERVALS.map(([ms, label]) => ({ value: ms == null ? "" : String(ms), label }))}
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">目标大小</div>
            <div className="st-row-desc">限制该应用每帧文件大小（自动质量二分，强制 JPEG）</div>
          </div>
          <Select
            value={value.useTargetSize == null ? "" : value.useTargetSize ? "1" : "0"}
            onChange={(v) => save({ useTargetSize: v === "" ? null : v === "1" })}
            options={[
              { value: "", label: "跟随全局" },
              { value: "1", label: "开启" },
              { value: "0", label: "关闭" },
            ]}
          />
        </div>
        {value.useTargetSize === true && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">目标大小（KB）</div>
              <div className="st-row-desc">最低 50 KB</div>
            </div>
            <NumField
              className="ap-kb"
              ariaLabel="目标大小（KB）"
              min={50}
              value={value.targetSizeKb ?? 200}
              clamp={(raw) => Math.max(50, raw || 200)}
              onCommit={(kb) => save({ targetSizeKb: kb })}
            />
          </div>
        )}
      </div>

      <div className="st-row ap-danger">
        <div className="st-row-main">
          <div className="st-row-title">删除该应用的全部截图</div>
          <div className="st-row-desc">不可恢复；不会把应用从记录范围移除</div>
        </div>
        {confirming ? (
          <span style={{ display: "inline-flex", gap: 8 }}>
            <Button onClick={() => setConfirming(false)}>取消</Button>
            <Button
              variant="danger"
              className="ap-btn-danger"
              disabled={deleting}
              onClick={async () => {
                setDeleting(true);
                try {
                  await invoke<number>("delete_app_frames", { appId });
                  onDeleted();
                } finally {
                  setDeleting(false);
                  setConfirming(false);
                }
              }}
            >
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </span>
        ) : (
          <Button variant="danger" className="ap-btn-danger" onClick={() => setConfirming(true)}>
            删除全部
          </Button>
        )}
      </div>
    </section>
  );
}

/* ======================= 页面 ======================= */

export function AppDetail({
  appId,
  stat,
  totals,
  settings,
  excluded,
  systemLogin,
  initialPanel,
  displayName,
  appName,
  icons,
  onSettingsChange,
  onBack,
  onDeleted,
  onOpenFrame,
  onOpenDynamics,
}: {
  appId: string;
  /** 表格里的这一行（app_overview）；详情没回来之前先用它写头部 */
  stat: AppStatEx | undefined;
  /** 全部应用的帧数与占用（算占比） */
  totals: { frames: number; bytes: number } | null;
  settings: AppSettings;
  /** 用户在表格里取消了截屏 */
  excluded: boolean;
  systemLogin: boolean;
  /** 从表格行的「截图设置」进来：直接展开设置面板 */
  initialPanel: boolean;
  displayName: (id: string | null) => string;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onSettingsChange: (s: AppSettings) => void;
  onBack: () => void;
  onDeleted: () => void;
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
  /** 点相关动态：到动态页那一天并定位到这一段（没有就不可点） */
  onOpenDynamics?: (day: string, segmentId: number) => void;
}) {
  const t = useT();
  const [showPanel, setShowPanel] = useState(initialPanel);
  const [detail, setDetail] = useState<AppDetailData | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [fold, setFold] = useState(readFold);
  const [days, setDays] = useState<DayStat[] | null>(null);
  const [visibleDays, setVisibleDays] = useState(5);
  const [reloadTick, setReloadTick] = useState(0);

  // 详情：进来拉一次，之后页面可见时每分钟刷新（今天的时长在涨）；清理 / 导入 / 删除后（sm-storage-updated）重拉
  const seq = useRef(0);
  const loadDetail = useCallback(() => {
    const mine = ++seq.current;
    invoke<AppDetailData>("app_detail", { appId, now: Date.now() })
      .then((d) => {
        if (mine !== seq.current) return;
        setDetail(d);
        setDetailFailed(false);
      })
      .catch(() => mine === seq.current && setDetailFailed(true));
  }, [appId]);
  useEffect(() => {
    loadDetail();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") loadDetail();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [loadDetail]);
  useEffect(() => {
    const reload = () => {
      loadDetail();
      setReloadTick((x) => x + 1);
    };
    window.addEventListener("sm-storage-updated", reload);
    return () => window.removeEventListener("sm-storage-updated", reload);
  }, [loadDetail]);

  // 日期清单（按窗口筛选时只要有这个窗口的日子）
  useEffect(() => {
    let live = true;
    setDays(null);
    invoke<DayStat[]>("app_days", { appId, ...(filter != null ? { titleKey: filter } : {}) })
      .then((d) => live && setDays(d))
      .catch(() => live && setDays([]));
    return () => {
      live = false;
    };
  }, [appId, filter, reloadTick]);

  const changeFilter = useCallback((key: string | null) => {
    setFilter(key);
    setVisibleDays(5);
    const gallery = document.getElementById("ap-gallery");
    if (gallery && gallery.getBoundingClientRect().top < 0) gallery.scrollIntoView({ block: "start" });
  }, []);
  const changeFold = (next: boolean) => {
    setFold(next);
    try {
      localStorage.setItem(FOLD_KEY, next ? "1" : "0");
    } catch {
      /* 存不下就只在本次会话里生效 */
    }
  };

  // 点 30 天柱图的某一天：放开筛选（那天可能没有这个窗口）、加载到那一天、滚过去
  const pendingDay = useRef<string | null>(null);
  const [jumpTick, setJumpTick] = useState(0);
  const pickDay = useCallback(
    (day: string) => {
      pendingDay.current = day;
      if (filter != null) setFilter(null);
      setJumpTick((x) => x + 1);
    },
    [filter],
  );
  useLayoutEffect(() => {
    const day = pendingDay.current;
    if (!day || !days) return;
    const idx = days.findIndex((d) => d.day === day);
    if (idx < 0) {
      pendingDay.current = null;
      return;
    }
    if (idx >= visibleDays) {
      setVisibleDays(idx + 1);
      return;
    }
    pendingDay.current = null;
    document.getElementById(`ap-day-${day}`)?.scrollIntoView({ block: "start" });
  }, [days, visibleDays, jumpTick]);

  // 应用头吸顶：把它的实际高度写成 --ap-head-h，日期标题吸在它下面
  const rootRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const head = headRef.current;
    const root = rootRef.current;
    if (!head || !root) return;
    const sync = () => root.style.setProperty("--ap-head-h", `${head.offsetHeight}px`);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(head);
    return () => ro.disconnect();
  }, []);

  // 这个应用在活动条里的颜色（没登记 / 还在等图标时用中性灰）
  const frames = Math.max(stat?.count ?? 0, detail?.total.frames ?? 0);
  const ranked = useMemo(() => [{ appId, count: frames }], [appId, frames]);
  const palette = useAppPalette(icons, ranked, detail?.total.lastAt ?? stat?.lastCapturedAt);
  const color = palette.color(appId) ?? "var(--scrub-bar)";

  const now = detail?.now ?? Date.now();
  const name = displayName(appId);
  const total = detail?.total ?? (stat ? { frames: stat.count, bytes: stat.totalSize, firstAt: stat.firstCapturedAt, lastAt: stat.lastCapturedAt } : null);
  const note = tf("使用时长按相邻截图的间隔估算，单次最多计 {m} 分钟；画面不变时不会截图，所以是近似值", {
    m: Math.round((detail?.capMs ?? 120_000) / 60_000),
  });
  const filterTitle = filter == null ? null : filter || t("无窗口标题");
  const empty = days !== null && days.length === 0;

  return (
    <div className="ap-page ap-detail" ref={rootRef}>
      <header className="ap-dh" ref={headRef}>
        <Button size="icon" variant="ghost" className="hm-nav-btn ap-dh-back" onClick={onBack} aria-label={t("返回")} title={t("返回")}>
          <ChevronLeft aria-hidden />
        </Button>
        <AppIcon icon={icons[appId]} name={name} size={40} className="ap-dh-icon" />
        <div className="ap-dh-main">
          <div className="ap-dh-name">
            <h1 title={appId}>{name}</h1>
            {systemLogin && (
              <span className="tag ap-dh-tag" title={t("系统登录窗口已默认排除；这里保留的是此前的历史记录")}>
                {t("已排除")}
              </span>
            )}
            {excluded && !systemLogin && <span className="tag ap-dh-tag">{t("已取消截屏")}</span>}
            {settings.useCustom && <span className="tag ap-dh-tag">{t("已自定义")}</span>}
          </div>
          <div className="ap-dh-sub">
            {total ? (
              <>
                <span>{fmtFrames(total.frames, fmt)}</span>
                <span>{fmtSize(total.bytes)}</span>
                {total.firstAt != null && <span>{tf("首次 {date}", { date: fmtFirst(total.firstAt, now, fmt) })}</span>}
                {total.lastAt != null && <span>{tf("最近 {time}", { time: fmtLast(total.lastAt, now, fmt) })}</span>}
              </>
            ) : (
              <span>…</span>
            )}
          </div>
        </div>
        <button type="button" className={`hm-pill ap-dh-set${showPanel ? " open" : ""}`} aria-expanded={showPanel} onClick={() => setShowPanel((v) => !v)}>
          <Settings2 aria-hidden />
          <span>{t("截图设置")}</span>
        </button>
      </header>

      {showPanel && <AppSettingsPanel appId={appId} value={settings} onChange={onSettingsChange} onDeleted={onDeleted} />}

      {detailFailed && !detail && <p className="ap-detail-note">{t("使用统计暂不可用：重启 ScreenMemo 后显示。")}</p>}

      {detail && detail.total.frames > 0 && (
        <>
          <StatTiles data={detail} totals={totals} note={note} />
          <Rhythm data={detail} color={color} note={note} onPickDay={pickDay} />
          <div className={`ap-pair${detail.related.length ? "" : " single"}`}>
            <WindowList
              windows={detail.windows}
              total={detail.windowCount}
              filter={filter}
              color={color}
              now={now}
              onFilter={changeFilter}
            />
            <RelatedList items={detail.related} color={color} now={now} onOpen={onOpenDynamics} />
          </div>
        </>
      )}

      <section className="ap-gallery" id="ap-gallery" aria-labelledby="ap-gal-h">
        <div className="ap-gal-head">
          <h2 id="ap-gal-h">{t("截图")}</h2>
          {filterTitle !== null && (
            <span className="ap-chip" title={filterTitle}>
              <span className="ap-chip-l">{t("只看")}</span>
              <span className="ap-chip-v">{displayTitle(filterTitle, commonTitleSuffix(detail?.windows ?? []))}</span>
              <button type="button" className="ap-chip-x" aria-label={t("清除窗口筛选")} title={t("清除窗口筛选")} onClick={() => changeFilter(null)}>
                <X aria-hidden />
              </button>
            </span>
          )}
          <span className="ap-flex" />
          <label className="ap-fold">
            <span>{t("合并相似画面")}</span>
            <Switch size="sm" checked={fold} onChange={changeFold} ariaLabel={t("合并相似画面")} title={t("同一窗口里内容几乎一样的连续截图折成一叠")} />
          </label>
        </div>

        {empty && (
          <div className="hm-empty">
            <p style={{ fontWeight: 500 }}>{filter != null ? t("这个窗口没有截图") : t("这个应用还没有截图记录")}</p>
          </div>
        )}
        {(days ?? []).slice(0, visibleDays).map((d) => (
          <DaySection
            key={`${filter ?? "\u0000"}:${d.day}`}
            appId={appId}
            day={d.day}
            count={d.count}
            filter={filter}
            fold={fold}
            now={now}
            appName={appName}
            icons={icons}
            onOpenFrame={onOpenFrame}
          />
        ))}
        {days && days.length > visibleDays && (
          <div className="hm-more">
            <button type="button" className="link-quiet" onClick={() => setVisibleDays((v) => v + 7)}>
              {tf("加载更早的 {x} 天（共 {n} 天）", { x: Math.min(7, days.length - visibleDays), n: days.length })}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
