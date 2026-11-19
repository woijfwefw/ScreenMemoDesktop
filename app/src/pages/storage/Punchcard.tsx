/**
 * 存储页右栏 ·「一周里的记录时段」：星期 × 小时的打卡格（全部历史合计，按帧数）。
 * 规格：docs/redesign/storage/SPEC.md「Recording-time punchcard」。
 *
 * - 7 × 24 个正方格，边长按卡片宽度在 8–16px 之间取整到设备像素；非零按分位分 5 档墨色，0 = 空心格；
 * - 一周从哪天开始跟界面语言 + 系统区域（Intl.Locale week info），星期名用 Intl 的短写；
 * - 格子上方一排细柱 = 每个小时全周合计（帧数）；
 * - 现在这个小时的格子描 1px 珊瑚边（这张图唯一的珊瑚）；
 * - 一个 Tab 停靠点：← → 换小时（到头接上一天 / 下一天），↑ ↓ 换天，Home / End 到这一天的头尾；提示框跟着走，
 *   Esc 收起；每一步在视觉隐藏的 aria-live 里念一遍这一格（焦点一直在图上，读屏不会重念 describedby）。
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { currentLang, tf, useT } from "../../i18n";
import { useGeom } from "../../timeline/Scrubber";
import { ChartTip } from "./ChartTip";
import { fmtCount, fmtSize } from "./model";
import {
  firstWeekday,
  hourTotals,
  peakSlot,
  punchGrid,
  punchKey,
  punchShades,
  weekLocale,
  weekOrder,
  weekdayNames,
  type PunchCell,
  type Weekday,
} from "./sideModel";
import type { PunchcardProps } from "./types";
import "./side.css";

/** 星期名那一列（CSS px）：「周一」「Mon」「週一」都放得下 */
const LABEL_CSS = 30;
const GAP_CSS = 2;
const MIN_CELL = 8;
const MAX_CELL = 16;
/** 上方「每小时合计」细柱的最高高度 */
const BAR_CSS = 16;
const HOUR_TICKS = [0, 6, 12, 18];

const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;

type Active = { kind: "cell"; row: number; hour: number } | { kind: "bar"; hour: number };

export function Punchcard({ overview, now }: PunchcardProps) {
  const t = useT();
  const lang = currentLang();
  const tipId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);

  const locale = weekLocale(lang, typeof navigator !== "undefined" ? navigator.language : "");
  const first = useMemo(() => firstWeekday(locale, lang), [locale, lang]);
  const order = useMemo(() => weekOrder(first), [first]);
  const names = useMemo(() => weekdayNames(locale), [locale]);

  const loading = !overview;
  const grid = useMemo(() => punchGrid(overview?.hours ?? []), [overview]);
  const shades = useMemo(() => punchShades(grid), [grid]);
  const peak = useMemo(() => peakSlot(grid, first), [grid, first]);
  const totals = useMemo(() => hourTotals(grid), [grid]);
  const maxTotal = useMemo(() => Math.max(1, ...totals.map((x) => x.count)), [totals]);

  const nowDate = new Date(now);
  const nowW = nowDate.getDay();
  const nowH = nowDate.getHours();

  // 几何：格子边长、间隙、星期列宽都取整到设备像素（同时间线活动条的 useGeom）
  const geom = useGeom(bodyRef);
  const dpr = geom?.dpr ?? 1;
  const g = useMemo(() => {
    const labelDev = Math.round(LABEL_CSS * dpr);
    const gapDev = Math.max(1, Math.round(GAP_CSS * dpr));
    const wDev = Math.floor((geom?.w ?? 0) * dpr);
    const fit = Math.floor((wDev - labelDev - 23 * gapDev) / 24);
    const cellDev = geom ? Math.max(Math.round(MIN_CELL * dpr), Math.min(Math.round(MAX_CELL * dpr), fit)) : Math.round(12 * dpr);
    const barDev = Math.round(BAR_CSS * dpr);
    return { label: labelDev / dpr, gap: gapDev / dpr, cell: cellDev / dpr, bar: barDev / dpr, barDev, dpr };
  }, [geom, dpr]);

  const [hover, setHover] = useState<Active | null>(null);
  /** 键盘在格子里走：提示框跟着 cursor（显示顺序里的第几行 + 小时） */
  const [cursor, setCursor] = useState<{ row: number; hour: number } | null>(null);
  const [kbd, setKbd] = useState(false);
  /** 读屏播报：只在键盘挪动时写（悬停、聚焦不写） */
  const [live, setLive] = useState("");

  // 键盘提示：点别处 / 滚轮时收起（焦点可能还在图上）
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

  const startCursor = () => {
    if (peak) return { row: order.indexOf(peak.weekday), hour: peak.hour };
    return { row: Math.max(0, order.indexOf(nowW as Weekday)), hour: nowH };
  };

  const active: Active | null = hover ?? (kbd && cursor ? { kind: "cell", ...cursor } : null);

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-h]");
    if (kbd) setKbd(false);
    if (!el || loading) {
      if (hover) setHover(null);
      return;
    }
    const hour = Number(el.dataset.h);
    const next: Active = el.dataset.r != null ? { kind: "cell", row: Number(el.dataset.r), hour } : { kind: "bar", hour };
    if (!hover || hover.kind !== next.kind || hover.hour !== next.hour || (next.kind === "cell" && hover.kind === "cell" && hover.row !== next.row)) {
      setHover(next);
    }
  };

  /** 一格的纯文字说明（读屏播报）：「周二 10:00–11:00 · 900 帧 · 9.00 MB」 */
  const cellText = (pos: { row: number; hour: number }) => {
    const c = grid[order[pos.row]][pos.hour];
    const what = c.count > 0 ? `${tf("{n} 帧", { n: fmtCount(c.count) })} · ${fmtSize(c.bytes)}` : t("没有记录");
    return `${names[order[pos.row]]} ${hh(pos.hour)}–${hh(pos.hour + 1)} · ${what}`;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (loading) return;
    const r = punchKey({ cursor, kbd, tip: kbd || hover != null }, startCursor(), e.key, e.ctrlKey || e.metaKey);
    if (!r) return;
    e.preventDefault();
    setHover(null);
    setCursor(r.cursor);
    setKbd(r.kbd);
    setLive(r.kbd && r.cursor ? cellText(r.cursor) : "");
  };

  // 提示框的锚点（相对 .sg-pc-body 左上角）：格子 / 细柱的水平中点、上沿
  const tip = (() => {
    if (!active || !geom || loading) return null;
    const pitch = g.cell + g.gap;
    const x = g.label + g.gap + active.hour * pitch + g.cell / 2;
    if (active.kind === "bar") {
      const total = totals[active.hour];
      const hDev = total.count > 0 ? Math.max(1, Math.round((total.count / maxTotal) * g.barDev)) : 0;
      return {
        x,
        y: g.bar - hDev / dpr,
        body: (
          <>
            <div className="sc-tip-head">
              <span className="sc-tip-t1">
                {hh(active.hour)}–{hh(active.hour + 1)}
              </span>
              <span className="sc-tip-total">{total.count > 0 ? `${tf("{n} 帧", { n: fmtCount(total.count) })} · ${fmtSize(total.bytes)}` : t("没有记录")}</span>
            </div>
            <div className="sc-tip-note">{t("一周七天合计")}</div>
          </>
        ),
      };
    }
    const w = order[active.row];
    const c: PunchCell = grid[w][active.hour];
    return {
      x,
      y: g.bar + g.gap + active.row * pitch,
      body: (
        <>
          <div className="sc-tip-head">
            <span className="sc-tip-t1">
              {names[w]} {hh(active.hour)}–{hh(active.hour + 1)}
            </span>
            <span className="sc-tip-total">{c.count > 0 ? `${tf("{n} 帧", { n: fmtCount(c.count) })} · ${fmtSize(c.bytes)}` : t("没有记录")}</span>
          </div>
          {/* 数是全部历史的合计，不是某一周：写明，免得读成「上周二」 */}
          {c.count > 0 && <div className="sc-tip-note">{tf("全部历史里每个{day}的这一小时合计", { day: names[w] })}</div>}
        </>
      ),
    };
  })();

  const sub = loading ? null : peak ? tf("最集中：{day} {from}–{to} 时", { day: names[peak.weekday], from: peak.hour, to: peak.hour + 1 }) : t("没有记录");

  const plotStyle = {
    gridTemplateColumns: `${g.label}px repeat(24, ${g.cell}px)`,
    gridTemplateRows: `${g.bar}px repeat(7, ${g.cell}px) auto`,
    columnGap: `${g.gap}px`,
    rowGap: `${g.gap}px`,
  } as CSSProperties;

  return (
    <section className="card st-card sg-pc" aria-labelledby={`${tipId}-title`}>
      <div className="sg-card-head">
        <h2 className="sg-card-title" id={`${tipId}-title`}>
          {t("一周里的记录时段")}
        </h2>
        {loading ? <span className="sg-skel sg-pc-subskel" aria-hidden /> : <span className="sg-card-sub">{sub}</span>}
      </div>
      <div className="sg-pc-body" ref={bodyRef}>
        <div
          ref={plotRef}
          className={`sg-pc-plot${loading ? " loading" : ""}`}
          style={plotStyle}
          tabIndex={loading ? -1 : 0}
          role="group"
          aria-label={t("一周里的记录时段：每格一小时，按帧数分 5 档（← → ↑ ↓ 移动，Home / End 到一天的头尾）")}
          aria-describedby={tip ? tipId : undefined}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKeyDown}
          onFocus={(e) => {
            if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && !loading) {
              if (!cursor) setCursor(startCursor());
              setKbd(true);
            }
          }}
          onBlur={() => {
            setKbd(false);
            setLive("");
          }}
        >
          {/* 第一行：每小时全周合计的细柱 */}
          <span className="sg-pc-corner" aria-hidden />
          {totals.map((x, h) => {
            const hDev = !loading && x.count > 0 ? Math.max(1, Math.round((x.count / maxTotal) * g.barDev)) : 0;
            const on = active?.hour === h && active.kind === "bar";
            return (
              <span key={`b${h}`} className={`sg-pc-bar${on ? " on" : ""}`} data-h={h} aria-hidden>
                {hDev > 0 && <i style={{ height: `${hDev / dpr}px` }} />}
              </span>
            );
          })}

          {order.map((w, row) => (
            <Row
              key={w}
              row={row}
              name={names[w]}
              cells={grid[w]}
              shades={shades[w]}
              loading={loading}
              nowHour={w === nowW ? nowH : -1}
              activeHour={active?.kind === "cell" && active.row === row ? active.hour : -1}
            />
          ))}

          {/* 最后一行：小时刻度 0 / 6 / 12 / 18 */}
          <span aria-hidden />
          {Array.from({ length: 24 }, (_, h) => (
            <span key={`t${h}`} className="sg-pc-tick" aria-hidden>
              {HOUR_TICKS.includes(h) ? h : ""}
            </span>
          ))}
        </div>
        {tip && geom && (
          <ChartTip id={tipId} x={tip.x} y={tip.y} width={geom.w}>
            {tip.body}
          </ChartTip>
        )}
      </div>
      <div className="sg-sr" aria-live="polite">
        {live}
      </div>
      <div className="sg-pc-legend" style={{ paddingLeft: `calc(var(--sp-4) + ${g.label + g.gap}px)` }}>
        {/* 两组：「少 ■■■■■ 多」和说明；窄的时候说明整组折到下一行、和「少」左对齐 */}
        <span className="sg-pc-scale">
          <span>{t("少")}</span>
          <span className="sg-pc-swatches" aria-hidden>
            {[1, 2, 3, 4, 5].map((k) => (
              <i key={k} className={`q${k}`} />
            ))}
          </span>
          <span>{t("多")}</span>
        </span>
        <span className="sg-pc-legend-note">
          {t("按帧数分 5 档")}
          <span className="sg-pc-sep"> · </span>
          <i className="sg-pc-hollow" aria-hidden />
          {t("空格 = 没有记录")}
        </span>
      </div>
    </section>
  );
}

function Row({
  row,
  name,
  cells,
  shades,
  loading,
  nowHour,
  activeHour,
}: {
  row: number;
  name: string;
  cells: readonly PunchCell[];
  shades: readonly number[];
  loading: boolean;
  nowHour: number;
  activeHour: number;
}) {
  return (
    <>
      <span className="sg-pc-wd" aria-hidden>
        {name}
      </span>
      {cells.map((_, h) => (
        <i
          key={h}
          className={`sg-pc-cell ${loading ? "sk" : `q${shades[h]}`}${!loading && h === nowHour ? " now" : ""}${h === activeHour ? " on" : ""}`}
          data-r={row}
          data-h={h}
          aria-hidden
        />
      ))}
    </>
  );
}
