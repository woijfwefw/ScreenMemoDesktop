/**
 * 应用页第二级：单应用详情。截图是主角，统计只是旁边的添头：
 *   应用头（吸顶）：返回 · 图标 · 名称与标签 · 一行摘要（今天用了多久 · 帧数 · 占用 · 首次 · 最近）· 概况开关 · 截图设置
 *   主列：工具行（按窗口筛选的分段 tabs + 「更多窗口」弹层 · 合并相似画面）→ 按天分组的截图网格
 *         （日期标题吸在应用头下沿；同一窗口内容几乎相同的连续截图默认折成一叠，点角标展开）
 *   右栏（同时间线的右栏宽度，吸顶、自己滚；可收起）：
 *     使用概况：今天 / 近 7 天 / 近 30 天的时长与帧数 · 近 30 天逐日小柱（点一天跳到那天）· 一天中的时段 · 占全部记录
 *     相关动态：这个应用占了一成以上画面的动态，样子同时间线右栏的「今日动态」，点一条在动态页打开
 *   窄窗口（本页宽度 < 800）：右栏默认收起，点「概况」以浮层盖在网格右侧，网格永远保持整列宽度。
 * 柱子沿用时间线活动条的画法（方角、按设备像素取整、1px 基线、悬停时其余柱子淡下去、提示框挂在下面），
 * 颜色是这个应用在活动条里的颜色（appColor），两边一眼对得上。
 * 时长是估算：每帧算到同一设备的下一帧，单次最多 2 分钟（desktop/data/queries.ts USAGE_GAP_CAP_MS）。
 * 样式在 apps.css 的「应用详情」段；工具行的分段 tabs 直接用时间线的 .tp-tabs / .tp-tab。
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
import { ChevronDown, ChevronLeft, Info, PanelRightClose, PanelRightOpen, Settings2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/Popover";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { Select } from "../../ui/Select";
import { Switch } from "../../ui/Switch";
import { NumField } from "../../ui/NumField";
import { invoke } from "../../platform";
import type { AppStatEx, FrameRow } from "../../types";
import { useIncrementalGrid } from "../../hooks";
import { AppIcon, FrameCard } from "../../timeline/FrameCard";
import { useAppPalette } from "../../timeline/appColor";
import { toDaySegment } from "../../timeline/segmentsView";
import { BrowserExtensionHint } from "../dynamics/WebEntry";
import { t, tf, useT } from "../../i18n";
import { browserFamily } from "../../settings/browserModel";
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
  windowTabs,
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
const ASIDE_KEY = "sm_apps_aside";
/**
 * 详情页整块（主列滚动区 + 右栏，= 原来的画布宽）低于这个（CSS px）时右栏改成浮层：
 * 主列左右各有 24 的内边距，相当于内容宽 < 800，再窄网格就只剩一列
 */
const NARROW_PX = 848;
/** 一天最多拉多少帧（取最新的这么多帧） */
const DAY_LIMIT = 2000;
/** 工具行上直接列出的窗口数（其余收进「更多窗口」） */
const WINDOW_TABS = 3;
/** 相关动态默认显示几条 */
const RELATED_ROWS = 5;

const readFlag = (key: string, fallback: boolean) => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v !== "0";
  } catch {
    return fallback;
  }
};
const writeFlag = (key: string, on: boolean) => {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* 存不下就只在本次会话里生效 */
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

/* ======================= 小柱图（活动条的画法） ======================= */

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
  barH,
  gapCss,
  onPick,
}: {
  id: string;
  items: readonly BarItem[];
  axis: readonly AxisLabel[];
  color: string;
  ariaLabel: string;
  /** 柱区高度（CSS px，不含 1px 基线） */
  barH: number;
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
  const full = Math.round(barH * dpr);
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
      e.stopPropagation();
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
    const left =
      align === "start"
        ? (layout.x[a.at] ?? 0) / dpr
        : align === "end"
          ? ((layout.x[a.at] ?? 0) + layout.w) / dpr - LABEL_W
          : c - LABEL_W / 2;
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
      <div className="ap-bars-in" ref={inRef} style={{ height: barH + 1 }}>
        {geom &&
          items.map((it, i) => {
            const h = columnHeight(it.value, max, full, min);
            if (!h) return null;
            return (
              <i
                key={i}
                className={`ap-col${i === active ? " on" : ""}`}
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

const inPeak = (h: number, p: { from: number; to: number }) =>
  p.from < p.to ? h >= p.from && h < p.to : h >= p.from || h < p.to;

/* ======================= 右栏 · 使用概况 ======================= */

function OverviewCard({
  data,
  totals,
  color,
  note,
  onPickDay,
}: {
  data: AppDetailData;
  totals: { frames: number; bytes: number } | null;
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
  const dayAxis: AxisLabel[] = useMemo(
    () => [
      { at: 0, text: fmtDayKey(series[0].day, fmt), align: "start" },
      { at: series.length - 1, text: t("今天"), strong: true, align: "end" },
    ],
    [series, t],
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
    () =>
      [0, 6, 12, 18].map((h) => ({
        at: h,
        text: pad2(h),
        strong: !!peak && inPeak(h, peak),
        align: h === 0 ? ("start" as const) : ("center" as const),
      })),
    [peak],
  );

  const rows: [string, { frames: number; ms: number }][] = [
    [t("今天"), data.today],
    [t("近 7 天"), data.week],
    [t("近 30 天"), data.month],
  ];
  const frameShare = totals && totals.frames > 0 ? data.total.frames / totals.frames : null;
  const byteShare = totals && totals.bytes > 0 ? data.total.bytes / totals.bytes : null;

  return (
    <section className="ap-acard" aria-labelledby="ap-ov-h">
      <div className="ap-acard-head">
        <h2 id="ap-ov-h">{t("使用概况")}</h2>
        <span className="ap-hint" title={note} aria-label={note} role="img">
          <Info aria-hidden />
        </span>
      </div>
      <div className="ap-acard-body">
        <dl className="ap-ov">
          {rows.map(([label, u]) => (
            <div key={label} className="ap-ov-row" title={note}>
              <dt>{label}</dt>
              <dd className={`ap-ov-v${u.ms ? "" : " none"}`}>{fmtUsage(u.ms, fmt)}</dd>
              <dd className="ap-ov-n">{fmtFrames(u.frames, fmt)}</dd>
            </div>
          ))}
        </dl>

        <div className="ap-mini">
          <div className="ap-mini-head">
            <span className="ap-mini-t">{t("每天")}</span>
            <span className="ap-mini-s">{activeDays ? tf("活跃日平均 {d}", { d: fmtUsage(perDay, fmt) }) : t("没有记录")}</span>
          </div>
          <UsageBars
            id="ap-days"
            items={dayItems}
            axis={dayAxis}
            color={color}
            barH={36}
            gapCss={2}
            ariaLabel={t("近 30 天每天的使用时长（← → 切换日期，Enter 查看那天的截图）")}
            onPick={(i) => onPickDay(series[i].day)}
          />
        </div>

        <div className="ap-mini">
          <div className="ap-mini-head">
            <span className="ap-mini-t">{t("一天中的时段")}</span>
            <span className="ap-mini-s">
              {peak ? tf("多在 {from}–{to}", { from: `${pad2(peak.from)}:00`, to: `${pad2(peak.to)}:00` }) : t("近 30 天合计")}
            </span>
          </div>
          <UsageBars
            id="ap-hours"
            items={hourItems}
            axis={hourAxis}
            color={color}
            barH={36}
            gapCss={2}
            ariaLabel={t("一天中各小时的使用时长，近 30 天合计（← → 切换小时）")}
          />
        </div>

        <div className="ap-ov-foot" title={t("按帧数计算；占用 = 这个应用的截图文件大小")}>
          {frameShare == null
            ? fmtSize(data.total.bytes)
            : tf("占全部记录 {pct} · 占用 {size}", { pct: fmtPct(frameShare), size: fmtSize(data.total.bytes) })}
          {byteShare != null && <span className="ap-ov-foot-s">{` (${fmtPct(byteShare)})`}</span>}
        </div>
      </div>
    </section>
  );
}

/* ======================= 右栏 · 相关动态（同时间线右栏「今日动态」） ======================= */

function RelatedCard({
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
    <section className="ap-acard" aria-labelledby="ap-rel-h" style={{ "--c": color } as CSSProperties}>
      <div className="ap-acard-head">
        <h2 id="ap-rel-h">{t("相关动态")}</h2>
        <span className="ap-acard-badge">{rows.length}</span>
      </div>
      <ol className="ap-ev-list">
        {shown.map(({ r, seg }) => {
          const share = r.allFrames > 0 ? r.appFrames / r.allFrames : 1;
          const when = `${dayLabel(localDayKey(r.startTime), now)} ${fmtClock(r.startTime)}–${fmtClock(r.endTime)}`;
          const body = (
            <>
              <span className="ap-ev-pt" aria-hidden />
              <span className="ap-ev-row">
                <time className="ap-ev-when">{when}</time>
                <span className="ap-ev-share" title={tf("这一段里 {pct} 的截图来自这个应用", { pct: fmtPct(share) })}>
                  {fmtPct(share)}
                </span>
              </span>
              <span className="ap-ev-title">{seg.title}</span>
              {seg.summary && <span className="ap-ev-sum">{seg.summary}</span>}
            </>
          );
          return (
            <li key={r.id}>
              {onOpen ? (
                <button
                  type="button"
                  className="ap-ev"
                  title={`${seg.title}\n${t("在动态页打开")}`}
                  onClick={() => onOpen(localDayKey(r.startTime), r.id)}
                >
                  {body}
                </button>
              ) : (
                <div className="ap-ev">{body}</div>
              )}
            </li>
          );
        })}
      </ol>
      {rows.length > RELATED_ROWS && (
        <div className="ap-acard-foot">
          <button type="button" className="link-quiet" onClick={() => setAll((v) => !v)}>
            {all ? t("收起") : tf("显示全部 {n} 条", { n: rows.length })}
          </button>
        </div>
      )}
    </section>
  );
}

/* ======================= 工具行 · 按窗口筛选 ======================= */

function WindowTabs({
  windows,
  total,
  allFrames,
  monthMs,
  filter,
  color,
  now,
  onFilter,
}: {
  windows: readonly WindowStat[];
  total: number;
  allFrames: number;
  /** 近 30 天这个应用的总时长（定哪些窗口值得列成 tab） */
  monthMs: number;
  filter: string | null;
  color: string;
  now: number;
  onFilter: (key: string | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const suffix = useMemo(() => commonTitleSuffix(windows), [windows]);
  const nameOf = (key: string) => (key ? displayTitle(key, suffix) : t("无窗口标题"));
  // 直接列出时长占得多的几个；正在筛选的窗口不在里面时也列出来，选中的永远看得见
  const { tabs: top, more } = windowTabs(windows, monthMs, WINDOW_TABS);
  const tabs = filter != null && !top.some((w) => w.key === filter) ? [...top, { key: filter } as WindowStat] : top;
  const max = windows.reduce((m, w) => Math.max(m, w.ms), 0);
  const tab = (key: string | null, label: string, n?: string, title?: string) => (
    <button
      key={key ?? "\u0000all"}
      type="button"
      role="tab"
      aria-selected={filter === key}
      className={`tp-tab ap-tab ${key === null ? "all" : "win"}${filter === key ? " active" : ""}`}
      title={title ?? label}
      onClick={() => onFilter(key)}
    >
      <span className="ap-tab-l">{label}</span>
      {n && <span className="n">{n}</span>}
    </button>
  );
  return (
    <>
      <div className="tp-tabs ap-tabs" role="tablist" aria-label={t("按窗口筛选")}>
        {tab(null, t("全部"), allFrames.toLocaleString("en-US"))}
        {tabs.map((w) => tab(w.key, nameOf(w.key), undefined, w.key || t("无窗口标题")))}
      </div>
      {more && (
        <Popover open={open} onOpenChange={setOpen} side="bottom" align="end">
          <PopoverTrigger>
            <button type="button" className="ap-winmore">
              {tf("{n} 个窗口", { n: total })}
              <ChevronDown aria-hidden />
            </button>
          </PopoverTrigger>
          <PopoverContent className="ap-win-pop" ariaLabel={t("常用窗口")}>
            <div className="ap-win-pop-head">
              <span>{t("常用窗口")}</span>
              <span className="ap-win-pop-s">{t("近 30 天")}</span>
            </div>
            <ul className="ap-win-list" style={{ "--c": color } as CSSProperties}>
              {windows.map((w) => {
                const on = filter === w.key;
                return (
                  <li key={w.key}>
                    <button
                      type="button"
                      className={`ap-win${on ? " on" : ""}${w.key ? "" : " untitled"}`}
                      aria-pressed={on}
                      title={tf("{title}\n{d} · {frames} · 最近 {time}", {
                        title: w.key || t("无窗口标题"),
                        d: fmtUsage(w.ms, fmt),
                        frames: fmtFrames(w.frames, fmt),
                        time: fmtLast(w.lastAt, now, fmt),
                      })}
                      onClick={() => {
                        onFilter(on ? null : w.key);
                        setOpen(false);
                      }}
                    >
                      <span className="ap-win-name">{nameOf(w.key)}</span>
                      <span className="ap-win-bar" aria-hidden>
                        <i style={{ width: `${max > 0 ? Math.max(2, (w.ms / max) * 100) : 0}%` }} />
                      </span>
                      <span className="ap-win-v">{fmtUsage(w.ms, fmt)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {total > windows.length && <div className="ap-win-pop-foot">{tf("只列出时长最多的 {n} 个", { n: windows.length })}</div>}
          </PopoverContent>
        </Popover>
      )}
    </>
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
          if (!it.group || !it.lead) return <div key={it.frame.id} className="ap-cell">{card}</div>;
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

/** null = 跟随全局 */
const INTERVALS: (number | null)[] = [null, 1000, 2000, 3000, 5000, 10000, 30000, 60000];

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
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = (patch: Partial<AppSettings>) => {
    const next = { ...value, ...patch };
    onChange(next);
    invoke("save_app_settings", { appId, settings: next }).catch(() => {});
  };
  // 关着「自定义」时下面几项是原生 disabled：既点不动，也不在 Tab 顺序里（光靠 .off 的 pointer-events 挡不住键盘）
  const disabled = !value.useCustom;
  const secs = (ms: number) => tf("{n} 秒", { n: ms / 1000 });

  return (
    <section className="card st-card ap-panel">
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">{t("对这个应用使用自定义设置")}</div>
          <div className="st-row-desc">
            {value.useCustom ? t("已自定义——下方未设置的项仍跟随全局") : t("跟随全局设置；打开后可单独定制")}
          </div>
        </div>
        <Switch checked={value.useCustom} onChange={(next) => save({ useCustom: next })} ariaLabel={t("按应用自定义")} />
      </div>

      <div className={`ap-panel-body${disabled ? " off" : ""}`}>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">{t("截屏间隔")}</div>
            <div className="st-row-desc">{t("该应用在前台时的最小采集间隔")}</div>
          </div>
          <Select
            ariaLabel={t("截屏间隔")}
            disabled={disabled}
            value={String(value.captureIntervalMs ?? "")}
            onChange={(v) => save({ captureIntervalMs: v ? Number(v) : null })}
            options={INTERVALS.map((ms) => ({ value: ms == null ? "" : String(ms), label: ms == null ? t("跟随全局") : secs(ms) }))}
            // 不在列表里的旧值（比如 15 秒）照样读成「N 秒」，不露出毫秒数
            placeholder={value.captureIntervalMs != null ? secs(value.captureIntervalMs) : undefined}
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">{t("目标大小")}</div>
            <div className="st-row-desc">{t("限制该应用每帧文件大小（自动质量二分，强制 JPEG）")}</div>
          </div>
          <Select
            ariaLabel={t("目标大小")}
            disabled={disabled}
            value={value.useTargetSize == null ? "" : value.useTargetSize ? "1" : "0"}
            onChange={(v) => save({ useTargetSize: v === "" ? null : v === "1" })}
            options={[
              { value: "", label: t("跟随全局") },
              { value: "1", label: t("始终开启") },
              { value: "0", label: t("始终关闭") },
            ]}
          />
        </div>
        {value.useTargetSize === true && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">{t("目标大小（KB）")}</div>
              <div className="st-row-desc">{t("最低 50 KB")}</div>
            </div>
            <NumField
              className="ap-kb"
              ariaLabel={t("目标大小（KB）")}
              disabled={disabled}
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
          <div className="st-row-title">{t("删除该应用的全部截图")}</div>
          <div className="st-row-desc">
            {/* 浏览器：delete_app_frames 连这个浏览器的网页记录一起删（desktop/data/media.ts） */}
            {browserFamily(appId) !== null
              ? t("不可恢复；同时删除这个浏览器的全部网页记录；不会把应用从记录范围移除")
              : t("不可恢复；不会把应用从记录范围移除")}
          </div>
        </div>
        {confirming ? (
          <span style={{ display: "inline-flex", gap: 8 }}>
            <Button onClick={() => setConfirming(false)}>{t("取消")}</Button>
            <Button
              variant="danger"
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
              {deleting ? t("删除中…") : t("确认删除")}
            </Button>
          </span>
        ) : (
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {t("删除全部")}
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
  onOpenSettings,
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
  /** 切到设置页（分类由调用前的 openSettingsSection 选好）；没有就不显示浏览器扩展的提示 */
  onOpenSettings?: () => void;
}) {
  const t = useT();
  const [showPanel, setShowPanel] = useState(initialPanel);
  const [detail, setDetail] = useState<AppDetailData | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [fold, setFold] = useState(() => readFlag(FOLD_KEY, true));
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

  /** 外壳：主列滚动区 | 右栏（贴边整高，同时间线右栏）。窄 / 宽、--ap-head-h 都量它 */
  const shellRef = useRef<HTMLDivElement>(null);
  /** 主列的滚动容器（应用头、日期标题吸在它顶上） */
  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);

  const changeFilter = useCallback((key: string | null) => {
    setFilter(key);
    setVisibleDays(5);
    // 已经往下翻过：回到网格开头（工具行留在视野里）
    const main = mainRef.current;
    const top = scrollRef.current?.getBoundingClientRect().top ?? 0;
    if (main && main.getBoundingClientRect().top < top) main.scrollIntoView({ block: "start" });
  }, []);
  const changeFold = (next: boolean) => {
    setFold(next);
    writeFlag(FOLD_KEY, next);
  };

  // 右栏：宽的时候是一列（偏好记住），窄的时候是浮层（默认收起，Esc / 点外面收起）
  const [asidePref, setAsidePref] = useState(() => readFlag(ASIDE_KEY, true));
  const [narrow, setNarrow] = useState(false);
  const [overlay, setOverlay] = useState(false);
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const read = () => setNarrow(shell.clientWidth < NARROW_PX);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(shell);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!narrow) setOverlay(false);
  }, [narrow]);
  const asideShown = narrow ? overlay : asidePref;
  const asideRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const toggleAside = () => {
    if (narrow) setOverlay((v) => !v);
    else
      setAsidePref((v) => {
        writeFlag(ASIDE_KEY, !v);
        return !v;
      });
  };
  useEffect(() => {
    if (!narrow || !overlay) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (asideRef.current?.contains(target) || toggleRef.current?.contains(target)) return;
      setOverlay(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOverlay(false);
      toggleRef.current?.focus();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [narrow, overlay]);

  // 点右栏 30 天小柱的某一天：放开筛选（那天可能没有这个窗口）、加载到那一天、滚过去
  const pendingDay = useRef<string | null>(null);
  const [jumpTick, setJumpTick] = useState(0);
  const pickDay = useCallback(
    (day: string) => {
      pendingDay.current = day;
      if (filter != null) setFilter(null);
      if (narrow) setOverlay(false);
      setJumpTick((x) => x + 1);
    },
    [filter, narrow],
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

  // 应用头吸顶：把它的实际高度写成 --ap-head-h（写在外壳上）：日期标题吸在它下面，右栏第一节的标题分隔线和它的下沿对齐
  useLayoutEffect(() => {
    const head = headRef.current;
    const root = shellRef.current;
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
  const total =
    detail?.total ??
    (stat ? { frames: stat.count, bytes: stat.totalSize, firstAt: stat.firstCapturedAt, lastAt: stat.lastCapturedAt } : null);
  const note = tf("使用时长按相邻截图的间隔估算，单次最多计 {m} 分钟；画面不变时不会截图，所以是近似值", {
    m: Math.round((detail?.capMs ?? 120_000) / 60_000),
  });
  const empty = days !== null && days.length === 0;
  const hasAside = !!detail && detail.total.frames > 0;

  const asideOn = hasAside && asideShown;
  return (
    <div className={`ap-dshell${asideOn ? " has-aside" : ""}${narrow ? " narrow" : ""}`} ref={shellRef}>
    <div className="ap-dscroll" ref={scrollRef}>
    <div className="ap-page ap-detail">
      <header className="ap-dh" ref={headRef}>
        <IconButton
          className="hm-nav-btn ap-dh-back"
          label={t("返回")}
          icon={<ChevronLeft aria-hidden />}
          tooltip="bottom"
          onClick={onBack}
        />
        <AppIcon icon={icons[appId]} name={name} size={36} className="ap-dh-icon" />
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
            {detail && detail.today.ms > 0 && (
              <span className="ap-dh-today" title={note}>
                {tf("今天 {d}", { d: fmtUsage(detail.today.ms, fmt) })}
              </span>
            )}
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
        {hasAside && (
          <button
            ref={toggleRef}
            type="button"
            className={`hm-pill ap-dh-btn${asideShown ? " open" : ""}`}
            aria-pressed={asideShown}
            title={t(asideShown ? "收起概况" : "展开概况")}
            onClick={toggleAside}
          >
            {asideShown ? <PanelRightClose aria-hidden /> : <PanelRightOpen aria-hidden />}
            <span>{t("概况")}</span>
          </button>
        )}
        <button
          type="button"
          className={`hm-pill ap-dh-btn${showPanel ? " open" : ""}`}
          aria-expanded={showPanel}
          onClick={() => setShowPanel((v) => !v)}
        >
          <Settings2 aria-hidden />
          <span>{t("截图设置")}</span>
        </button>
      </header>

      {showPanel && <AppSettingsPanel appId={appId} value={settings} onChange={onSettingsChange} onDeleted={onDeleted} />}

      <div className="ap-body">
        <div className="ap-main" ref={mainRef}>
          <div className="ap-tools">
            {detail && windowTabs(detail.windows, detail.month.ms, WINDOW_TABS).row && (
              <WindowTabs
                windows={detail.windows}
                total={detail.windowCount}
                allFrames={detail.total.frames}
                monthMs={detail.month.ms}
                filter={filter}
                color={color}
                now={now}
                onFilter={changeFilter}
              />
            )}
            {detailFailed && !detail && <span className="ap-tools-note">{t("使用统计暂不可用：重启 ScreenMemo 后显示。")}</span>}
            <span className="ap-flex" />
            <label className="ap-fold">
              <span className="ap-fold-l">{t("合并相似画面")}</span>
              <Switch
                size="sm"
                checked={fold}
                onChange={changeFold}
                ariaLabel={t("合并相似画面")}
                title={t("同一窗口里内容几乎一样的连续截图折成一叠")}
              />
            </label>
          </div>
          {onOpenSettings && <BrowserExtensionHint appId={appId} onOpen={onOpenSettings} />}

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
        </div>
      </div>
    </div>
    </div>

      {/* 右栏：宽时是贴边的整高一列（同时间线右栏），窄时是贴在右边、从应用头下沿到底的浮层；自己滚 */}
      {asideOn && (
        <aside className="ap-aside" ref={asideRef} aria-label={t("概况")}>
          <OverviewCard data={detail} totals={totals} color={color} note={note} onPickDay={pickDay} />
          <RelatedCard items={detail.related} color={color} now={now} onOpen={onOpenDynamics} />
        </aside>
      )}
    </div>
  );
}
