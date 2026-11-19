/**
 * 存储页 ·「按应用」账本（SPEC.md「By app」）。
 *
 * 列：应用（16px 图标 + 名称）· 占用 · 占比（应用色的 4px 条，从 0 开始 + 百分比）· 帧数 · 近 30 天 · 最近。
 * - 近 30 天画**帧数**（不画字节：压缩线会在字节上造出假台阶），30 根 crispEdges 柱，全表共用一个对数刻度，今天那根是珊瑚色；
 *   几何按设备像素取整（同应用页的 Spark：每天整数个设备像素，125% 下也一样宽）。
 * - 前 12 行照常显示，其余折成「其余 N 个应用」一行，可展开 / 收起；只给看得见的行要图标。
 * - 整张表是一个 Tab 停靠点：←/→ 换日期、↑/↓ 换应用、Home/End 第一天 / 今天，提示框（ChartTip，锚在柱子上方）跟着走。
 *   焦点环只在键盘操作时出现（全局 [tabindex]:focus-visible）。
 * - 行只有悬停底色，没有任何删除类操作（删应用的历史在应用页）。
 * - 每行是 memo 的 <Row>：悬停换日期只重画游标所在（离开 / 进入）的那一两行。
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
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { ChevronRight } from "lucide-react";
import { currentLang, tf, useT } from "../../i18n";
import { Button } from "../../ui/Button";
import { AppIcon } from "../../timeline/TodayAside";
import { useGeom } from "../../timeline/Scrubber";
import { sparkGeometry, type SparkGeometry } from "../apps/model";
import { ChartTip } from "./ChartTip";
import { fmtCount, fmtShare, fmtShortDate, fmtSize } from "./model";
import { FOLD_AT, SPARK_DAYS, buildLedger, fmtSeen, foldRows, headText, moveCursor, sparkBarPx, type Cursor, type LedgerRow } from "./appsModel";
import type { AppLedgerProps } from "./types";
import "./apps.css";

type Active = Cursor & { src: "hover" | "key" };
type TipPos = { x: number; y: number; w: number };

const fmt = (zh: string, vars: Record<string, string | number> = {}) => tf(zh, vars);

/** 卡片宽度 → 每天几个 CSS 像素（窄卡片缩一档） */
const dayCssFor = (w: number) => (w > 0 && w < 760 ? 4 : 5);

export function AppLedger({ overview, today, palette, icons, appName, requestIcons, onOpenApps }: AppLedgerProps) {
  const t = useT();
  const tipId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const geom = useGeom(cardRef);
  const dpr = geom?.dpr ?? (window.devicePixelRatio || 1);
  const geo = useMemo(() => sparkGeometry(dayCssFor(geom?.w ?? 0), dpr), [geom?.w, dpr]);

  const ledger = useMemo(() => (overview ? buildLedger(overview, today) : null), [overview, today]);
  /** 开始记录之前的日子（迷你图里空着）；跟着 ledger 走，每行拿到的是同一个数组，memo 的行才不会白重画 */
  const pre = useMemo(() => {
    const first = ledger?.firstDay;
    return first ? ledger.keys.map((k) => k < first) : null;
  }, [ledger]);
  const fold = useMemo(() => (ledger ? foldRows(ledger.rows, FOLD_AT) : null), [ledger]);
  const [open, setOpen] = useState(false);
  const rows: LedgerRow[] = useMemo(() => (!ledger || !fold ? [] : open ? ledger.rows : fold.shown), [ledger, fold, open]);
  const now = overview?.generatedAt ?? Date.now();
  const nameOf = useCallback((id: string) => appName(id || null), [appName]);

  // 只给看得见的行要图标（App 那边去重：已经要过的不会再要）
  const visibleIds = rows.map((r) => r.appId).filter((id) => id && !icons[id]);
  const idsKey = visibleIds.join("\u0000");
  useEffect(() => {
    if (idsKey) requestIcons(idsKey.split("\u0000"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, requestIcons]);

  /* ---------- 悬停 / 键盘游标 + 提示框位置 ---------- */
  const [active, setActive] = useState<Active | null>(null);
  const [tip, setTip] = useState<TipPos | null>(null);
  const shown = active && active.row < rows.length ? active : null;

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!shown || !card) {
      setTip(null);
      return;
    }
    const svg = card.querySelector<SVGSVGElement>(`.sg-apps-tr[data-row="${shown.row}"] .sg-apps-spark`);
    if (!svg) {
      setTip(null);
      return;
    }
    const c = card.getBoundingClientRect();
    const s = svg.getBoundingClientRect();
    setTip({ x: s.left - c.left + (shown.day * geo.pitch + geo.bar / 2) / geo.dpr, y: s.top - c.top, w: c.width });
    // geom.w：卡片宽度变了（窗口缩放、侧栏收起）柱子跟着挪，提示框也要重新对齐
  }, [shown?.row, shown?.day, geo, geom?.w, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // 展开 / 收起、数据刷新：游标夹回范围内
  useEffect(() => {
    setActive((a) => (a && a.row >= rows.length ? null : a));
  }, [rows.length]);

  const dayAt = (svg: Element, clientX: number) => {
    const r = svg.getBoundingClientRect();
    return Math.max(0, Math.min(SPARK_DAYS - 1, Math.floor(((clientX - r.left) * geo.dpr) / geo.pitch)));
  };

  const onMouseMove = (e: MouseEvent) => {
    const cell = (e.target as Element).closest(".c-spark");
    const tr = cell?.closest<HTMLElement>(".sg-apps-tr[data-row]");
    const svg = cell?.querySelector(".sg-apps-spark");
    if (!cell || !tr || !svg) {
      if (active?.src === "hover") setActive(null);
      return;
    }
    const row = Number(tr.dataset.row);
    const day = dayAt(svg, e.clientX);
    if (active?.row !== row || active.day !== day || active.src !== "hover") setActive({ row, day, src: "hover" });
  };
  const onMouseLeave = () => setActive((a) => (a?.src === "hover" ? null : a));

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Escape") {
      if (active) {
        e.preventDefault();
        setActive(null);
      }
      return;
    }
    const next = moveCursor(shown, e.key, rows.length, SPARK_DAYS);
    if (!next) return;
    e.preventDefault();
    setActive({ ...next, src: "key" });
    tableRef.current
      ?.querySelector<HTMLElement>(`.sg-apps-tr[data-row="${next.row}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    // 只有键盘带进来的焦点才把游标放到第一行的今天；鼠标点进来不弹提示
    if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && !active && rows.length) {
      setActive({ row: 0, day: SPARK_DAYS - 1, src: "key" });
    }
  };
  const onBlur = () => setActive((a) => (a?.src === "key" ? null : a));

  /* ---------- 渲染 ---------- */
  const head = (
    <div className="sg-card-head">
      <h2 className="sg-card-title">{t("按应用")}</h2>
      {ledger ? (
        <span className="sg-card-sub">
          {fmt("{n} 个应用 · 截图共 {size} · 颜色同时间线", {
            n: fmtCount(ledger.apps),
            size: fmtSize(ledger.totalBytes),
          })}
        </span>
      ) : (
        <span className="sg-skel sg-apps-skel-sub" />
      )}
      <Button variant="ghost" size="sm" className="sg-card-aside sg-apps-link" onClick={onOpenApps}>
        {t("在应用页查看 →")}
      </Button>
    </div>
  );

  if (!ledger) {
    return (
      <section className="card st-card sg-apps" ref={cardRef} aria-busy>
        {head}
        <div className="sg-apps-body sg-apps-table">
          <ColumnHeads t={t} />
          {Array.from({ length: 6 }, (_, i) => (
            <div className="sg-apps-tr sg-apps-skel" key={i} aria-hidden>
              <span className="sg-apps-c c-app">
                <span className="sg-skel" style={{ width: 16, height: 16 }} />
                <span className="sg-skel" style={{ width: 72 + ((i * 37) % 60), height: 12 }} />
              </span>
              <span className="sg-apps-c c-size"><span className="sg-skel" style={{ width: 56, height: 12, marginLeft: "auto" }} /></span>
              <span className="sg-apps-c c-share"><span className="sg-skel" style={{ width: "100%", height: 4 }} /></span>
              <span className="sg-apps-c c-frames"><span className="sg-skel" style={{ width: 44, height: 12, marginLeft: "auto" }} /></span>
              <span className="sg-apps-c c-spark"><span className="sg-skel" style={{ width: geo.cssWidth, height: 12 }} /></span>
              <span className="sg-apps-c c-last"><span className="sg-skel" style={{ width: 64, height: 12, marginLeft: "auto" }} /></span>
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (!ledger.rows.length) {
    return (
      <section className="card st-card sg-apps" ref={cardRef}>
        {head}
        <div className="sg-apps-empty">{t("还没有任何记录")}</div>
      </section>
    );
  }

  const rest = fold?.rest ?? null;
  const lang = currentLang();
  const tipRow = shown ? rows[shown.row] : null;

  return (
    <section className="card st-card sg-apps" ref={cardRef}>
      {head}
      <div className="sg-apps-body">
        <div
          ref={tableRef}
          className="sg-apps-table"
          role="table"
          tabIndex={0}
          aria-label={t("按应用：↑↓ 换应用，←→ 换日期")}
          aria-describedby={shown && tip ? tipId : undefined}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          onKeyDown={onKeyDown}
          onFocus={onFocus}
          onBlur={onBlur}
        >
          <ColumnHeads t={t} />
          <div role="rowgroup">
            {rows.map((r, i) => (
              <Row
                key={r.appId || "\u0000unknown"}
                row={r}
                index={i}
                name={nameOf(r.appId)}
                color={r.appId ? palette.color(r.appId) : null}
                icons={icons}
                total={ledger.totalBytes}
                max={ledger.max}
                geo={geo}
                pre={pre}
                cursor={shown && shown.row === i ? shown.day : -1}
                now={now}
                lang={lang}
              />
            ))}
          </div>
        </div>
        {rest && (
          <button
            type="button"
            className={`sg-apps-tr sg-apps-more${open ? " open" : ""}`}
            aria-expanded={open}
            aria-label={
              open
                ? t("收起")
                : fmt("其余 {n} 个应用 · {size}", { n: fmtCount(rest.apps), size: fmtSize(rest.bytes) })
            }
            onClick={() => setOpen((v) => !v)}
          >
            <span className="sg-apps-c c-app">
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="sg-apps-chev" />
              <span className="sg-apps-name">
                {open ? t("收起") : fmt("其余 {n} 个应用", { n: fmtCount(rest.apps) })}
              </span>
            </span>
            {open ? null : (
              <>
                <span className="sg-apps-c c-size">{fmtSize(rest.bytes)}</span>
                <span className="sg-apps-c c-share">
                  <ShareBar share={rest.share} color={null} />
                  <em>{fmtShare(rest.bytes, ledger.totalBytes)}</em>
                </span>
                <span className="sg-apps-c c-frames">{fmtCount(rest.count)}</span>
                <span className="sg-apps-c c-spark" />
                <span className="sg-apps-c c-last">{t("展开")}</span>
              </>
            )}
          </button>
        )}
      </div>
      {/* 读屏：焦点一直在表格上，describedby 变了也不会重念；键盘移动时在这里念一遍（应用 · 日期 · 帧数 · 大小） */}
      <span className="sg-sr" aria-live="polite">
        {shown?.src === "key" && tipRow
          ? `${nameOf(tipRow.appId)} · ${fmtShortDate(ledger.keys[shown.day], now)} · ${fmt("{n} 帧", { n: fmtCount(tipRow.frames[shown.day] ?? 0) })} · ${fmtSize(tipRow.trend[shown.day] ?? 0)}`
          : ""}
      </span>
      {shown && tip && tipRow && (
        <ChartTip id={tipId} x={tip.x} y={tip.y} width={tip.w}>
          <SparkTip
            row={tipRow}
            day={ledger.keys[shown.day]}
            now={now}
            isToday={shown.day === SPARK_DAYS - 1}
            pre={!!ledger.firstDay && ledger.keys[shown.day] < ledger.firstDay}
            count={tipRow.frames[shown.day]}
            bytes={tipRow.trend[shown.day] ?? 0}
            color={tipRow.appId ? palette.color(tipRow.appId) : null}
            name={nameOf(tipRow.appId)}
            icons={icons}
            t={t}
          />
        </ChartTip>
      )}
    </section>
  );
}

/** 一行应用。memo：悬停 / 键盘换日期时只有 cursor 变了的行重画；lang 跟着传，换语言时整表重画 */
const Row = memo(function Row({
  row: r,
  index,
  name,
  color,
  icons,
  total,
  max,
  geo,
  pre,
  cursor,
  now,
}: {
  row: LedgerRow;
  index: number;
  name: string;
  color: string | null;
  icons: Record<string, string>;
  total: number;
  max: number;
  geo: SparkGeometry;
  pre: boolean[] | null;
  cursor: number;
  now: number;
  lang: string;
}) {
  return (
    <div className="sg-apps-tr" role="row" data-row={index}>
      <span className="sg-apps-c c-app" role="cell">
        <AppIcon id={r.appId || null} icons={icons} name={name} size={16} />
        <span className="sg-apps-name">{name}</span>
      </span>
      <span className="sg-apps-c c-size" role="cell">{fmtSize(r.bytes)}</span>
      <span className="sg-apps-c c-share" role="cell">
        <ShareBar share={r.share} color={color} />
        <em>{fmtShare(r.bytes, total)}</em>
      </span>
      <span className="sg-apps-c c-frames" role="cell">{fmtCount(r.count)}</span>
      <span className="sg-apps-c c-spark" role="cell">
        <Spark
          frames={r.frames}
          max={max}
          geo={geo}
          pre={pre}
          cursor={cursor}
          label={fmt("近 30 天 {d} 天有记录，共 {n} 帧", {
            d: r.frames.filter((n) => n > 0).length,
            n: fmtCount(r.frames.reduce((a, n) => a + n, 0)),
          })}
        />
      </span>
      <span className="sg-apps-c c-last" role="cell">{fmtSeen(r.last, now, fmt)}</span>
    </div>
  );
});

function ColumnHeads({ t }: { t: (zh: string) => string }) {
  return (
    <div className="sg-apps-tr sg-apps-th" role="row">
      <span className="sg-apps-c c-app" role="columnheader">{t("应用")}</span>
      <span className="sg-apps-c c-size" role="columnheader">{t("占用")}</span>
      <span className="sg-apps-c c-share" role="columnheader">{headText("占比（表头）", t)}</span>
      <span className="sg-apps-c c-frames" role="columnheader">{t("帧数")}</span>
      <span className="sg-apps-c c-spark" role="columnheader">{t("近 30 天")}</span>
      <span className="sg-apps-c c-last" role="columnheader">{headText("最近（表头）", t)}</span>
    </div>
  );
}

/** 占比条：4px，从 0 开始（宽度 = 占全部截图的比例），应用色；没上色的应用用 --scrub-rest */
function ShareBar({ share, color }: { share: number; color: string | null }) {
  const pct = Math.max(0, Math.min(100, share * 100));
  return (
    <span className="sg-apps-bar" aria-hidden>
      {share > 0 && (
        <i
          className={color ? undefined : "o"}
          style={{ width: `max(2px, ${pct.toFixed(3)}%)`, "--c": color ?? "var(--scrub-rest)" } as CSSProperties}
        />
      )}
    </span>
  );
}

/**
 * 近 30 天：一行一个 SVG，坐标单位是设备像素（geo：每天整数个像素、柱宽与间隔也是整数），CSS 尺寸 = 设备像素 / dpr。
 * 有帧的日子画柱（今天珊瑚色）；记录范围内没帧的日子画一道 1px 的底；开始记录之前的日子空着。
 */
function Spark({
  frames,
  max,
  geo,
  pre,
  cursor,
  label,
}: {
  frames: number[];
  max: number;
  geo: SparkGeometry;
  pre: boolean[] | null;
  cursor: number;
  label: string;
}) {
  const { pitch, bar, gap, width, height } = geo;
  const minPx = Math.max(2, Math.round(2 * geo.dpr));
  return (
    <svg
      className="sg-apps-spark"
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: geo.cssWidth, height: geo.cssHeight }}
      preserveAspectRatio="none"
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
    >
      {cursor >= 0 && <rect className="cur" x={cursor * pitch} y={0} width={bar} height={height} />}
      {frames.map((n, i) => {
        if (pre?.[i]) return null;
        const h = sparkBarPx(n, max, height, minPx);
        if (h <= 0) return <rect key={i} className="z" x={i * pitch} y={height - gap} width={bar} height={gap} />;
        const cls = i === frames.length - 1 ? "t" : i === cursor ? "on a" : "on";
        return <rect key={i} className={cls} x={i * pitch} y={height - h} width={bar} height={h} />;
      })}
    </svg>
  );
}

function SparkTip({
  row,
  day,
  now,
  isToday,
  pre,
  count,
  bytes,
  color,
  name,
  icons,
  t,
}: {
  row: LedgerRow;
  day: string;
  now: number;
  isToday: boolean;
  pre: boolean;
  count: number;
  bytes: number;
  color: string | null;
  name: string;
  icons: Record<string, string>;
  t: (zh: string) => string;
}) {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = new Intl.DateTimeFormat(currentLang() === "zh" ? "zh-CN" : "en", { weekday: "short" }).format(new Date(y, m - 1, d));
  return (
    <>
      <div className="sc-tip-head">
        <span className="sc-tip-t1">
          {fmtShortDate(day, now)} {weekday}
        </span>
        {isToday && <span className="sc-tip-total">{t("今天")}</span>}
      </div>
      <ul className="sc-tip-rows">
        <li>
          <span
            className={`sc-tip-key sg-apps-key${color ? "" : " o"}`}
            style={color ? ({ "--c": color } as CSSProperties) : undefined}
          />
          <AppIcon id={row.appId || null} icons={icons} name={name} size={14} />
          <span className="sc-tip-name">{name}</span>
          <span className="sc-tip-n">
            {count > 0 ? fmt("{n} 帧 · {size}", { n: fmtCount(count), size: fmtSize(bytes) }) : pre ? t("还没开始记录") : t("没有记录")}
          </span>
        </li>
      </ul>
    </>
  );
}
