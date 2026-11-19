/**
 * 存储刻度（存储页的招牌卡片，方案 a「刻度尺」，规格 docs/redesign/storage/SPEC.md「Ruler card」）：
 *
 *   标题行：存储刻度 · 每天一根柱子 · {首日} 第一帧到现在 · {帧} 帧 ……… [30 天 | 90 天 | 全部]  [占用 | 帧数]
 *   图例（带数值）：原图 · 已压缩 · 压缩前 ≈ X（估算）· 下次维护处理（当前纵轴下真有斜线时）· 收藏
 *   图区（RulerChart）：柱子、刻度线、状态带、提示
 *   维护（RulerMaintenance）：当前设置一句话 + 撤销、控件行、预览、上次维护、立即维护、行内确认
 *
 * 预览（图上隐藏 ≈压缩前 的帽、状态带分出「将压缩 / 将删除」）：有要处理的记录，并且刚改过设置 / 正在确认 /
 * 焦点在维护区里 / 鼠标停在预览那句话或图例的「下次维护处理」上。斜线（下次维护会处理的部分）有就一直画。
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { tf, useT } from "../../i18n";
import { useGeom } from "../../timeline/Scrubber";
import { addDays, fmtCount, fmtSize, roughDuration, type StorageAppDay } from "./model";
import type { RulerCardProps } from "./types";
import { GUTTER_L, GUTTER_R, RulerChart } from "./RulerChart";
import { RulerMaintenance } from "./RulerMaintenance";
import { buildCols, needsWeekly, rangeOptions, rangeStart, weekly as toWeekly, ymd, type Mode, type RangeKey } from "./rulerModel";
import "./ruler.css";

export function durationText(days: number): string {
  const d = roughDuration(days);
  if (d.unit === "year") return tf("{n} 年", { n: d.n });
  if (d.unit === "month") return tf("{n} 个月", { n: d.n });
  return tf("{n} 天", { n: d.n });
}

export function RulerCard({
  overview,
  today,
  recordedDays,
  maintenance,
  rawPerFrame,
  compressedPerFrame,
  savings,
  measuredTargetKb,
  now,
  palette,
  icons,
  appName,
  onOpenDay,
}: RulerCardProps) {
  const t = useT();
  const [rangePick, setRange] = useState<RangeKey>("all");
  const [mode, setMode] = useState<Mode>("bytes");
  const [engaged, setEngaged] = useState(false);
  const onEngage = useCallback((on: boolean) => setEngaged(on), []);
  const chartRef = useRef<HTMLDivElement>(null);
  const geom = useGeom(chartRef);

  const days = overview?.days ?? [];
  const firstDay = days.length ? days[0].day : null;
  const ranges = rangeOptions(recordedDays);
  const range: RangeKey = ranges.includes(rangePick) ? rangePick : "all";
  const settings = maintenance.settings;
  const policy = useMemo(
    () =>
      settings
        ? {
            compressAfterDays: settings.compressAfterDays,
            compressTargetKb: settings.compressTargetKb,
            expireAfterDays: settings.expireAfterDays,
            keepStarred: settings.keepStarred,
          }
        : null,
    [settings],
  );

  const daily = useMemo(
    () =>
      overview
        ? buildCols({ days: overview.days, frames: overview.frames, today, policy, rawPerFrame, range, recordedDays, measuredTargetKb })
        : [],
    [overview, today, policy, rawPerFrame, range, recordedDays, measuredTargetKb],
  );
  const dpr = geom?.dpr ?? 1;
  const plotDev = geom ? Math.round(geom.w * dpr) - Math.round(GUTTER_L * dpr) - Math.round(GUTTER_R * dpr) : 0;
  const isWeekly = !!geom && needsWeekly(daily.length, plotDev, dpr);
  const cols = useMemo(() => (isWeekly ? toWeekly(daily) : daily), [isWeekly, daily]);

  // 每个范围的总占用（标签里的数字）
  const rangeSize = useMemo(() => {
    const out: Record<RangeKey, number> = { "30": 0, "90": 0, all: 0 };
    if (!firstDay) return out;
    for (const r of ["30", "90", "all"] as RangeKey[]) {
      const from = rangeStart(r, today, firstDay);
      out[r] = days.reduce((s, d) => (d.day >= from ? s + d.bytes : s), 0);
    }
    return out;
  }, [days, firstDay, today]);

  // 图例：当前范围里的合计；「下次维护处理」只在当前纵轴下真画了斜线时出现（帧数模式只有过期那段有斜线）
  const legend = useMemo(() => {
    let raw = 0;
    let rawN = 0;
    let cmp = 0;
    let cmpN = 0;
    let original = 0;
    let star = 0;
    for (const c of daily) {
      if (c.future) continue;
      raw += c.bytes - c.compressedBytes;
      rawN += c.count - c.compressedCount;
      cmp += c.compressedBytes;
      cmpN += c.compressedCount;
      original += c.original;
      star += c.starredCount;
    }
    const hatch = daily.some((c) => (mode === "bytes" ? c.b.save + c.b.del : c.f.save + c.f.del) > 0);
    return { raw, rawN, cmp, cmpN, original, star, hatch };
  }, [daily, mode]);

  const appWindowStart = addDays(today, -89);
  const appsByDay = useMemo(() => {
    const m = new Map<string, StorageAppDay[]>();
    for (const r of overview?.appDays ?? []) {
      let arr = m.get(r.day);
      if (!arr) m.set(r.day, (arr = []));
      arr.push(r);
    }
    return m;
  }, [overview]);

  const preview = maintenance.preview;
  const hasWork = !!preview && preview.compressCount + preview.expireCount > 0;
  const [legendHover, setLegendHover] = useState(false);
  /** 图上画没画像素星（RulerChart 报上来）：没画时图例不带星形 */
  const [starsDrawn, setStarsDrawn] = useState(false);
  const previewing = hasWork && (maintenance.previous !== null || maintenance.confirming || engaged || legendHover);
  const bytes = mode === "bytes";

  const sub = overview
    ? tf(isWeekly ? "每周一根柱子 · {first} 第一帧到现在 · {n} 帧" : "每天一根柱子 · {first} 第一帧到现在 · {n} 帧", {
        first: firstDay ? ymd(firstDay) : "—",
        n: fmtCount(overview.frames.count),
      })
    : "";

  return (
    <section className="card st-card sg-ruler" aria-busy={!overview}>
      <header className="sg-card-head sg-ruler-head">
        <h2 className="sg-card-title">{t("存储刻度")}</h2>
        {overview ? <span className="sg-card-sub">{sub}</span> : <span className="sg-skel" style={{ width: 220, height: 12 }} />}
        <div className="sg-card-aside sg-ruler-switches">
          {overview && days.length > 0 && (
            <div className="tp-tabs sg-ruler-tabs" role="tablist" aria-label={t("刻度范围")}>
              {ranges.map((r) => (
                <button
                  key={r}
                  type="button"
                  role="tab"
                  aria-selected={range === r}
                  className={`tp-tab${range === r ? " active" : ""}`}
                  onClick={() => setRange(r)}
                >
                  {r === "all" ? `${t("全部")} ${durationText(recordedDays)}` : tf("{n} 天", { n: r })}
                  <span className="n">{fmtSize(rangeSize[r])}</span>
                </button>
              ))}
            </div>
          )}
          <div className="tp-tabs sg-ruler-tabs" role="tablist" aria-label={t("纵轴")}>
            {(["bytes", "frames"] as Mode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={`tp-tab${mode === m ? " active" : ""}`}
                onClick={() => setMode(m)}
              >
                {m === "bytes" ? t("占用") : t("帧数")}
              </button>
            ))}
          </div>
        </div>
      </header>

      {overview && days.length > 0 ? (
        <div className="sg-ruler-legend">
          <span>
            <i className="sg-ruler-key raw" />
            {t("原图")}
            <b>{bytes ? fmtSize(legend.raw) : tf("{n} 帧", { n: fmtCount(legend.rawN) })}</b>
          </span>
          {legend.cmpN > 0 && (
            <span>
              <i className="sg-ruler-key cmp" />
              {t("已压缩")}
              <b>{bytes ? fmtSize(legend.cmp) : tf("{n} 帧", { n: fmtCount(legend.cmpN) })}</b>
            </span>
          )}
          {bytes && legend.cmpN > 0 && rawPerFrame != null && (
            // 预览时图上不画这顶帽：图例跟着淡下去
            <span className={previewing ? "off" : undefined}>
              <i className="sg-ruler-key ghost" />
              {t("压缩前")}
              <span className="v">
                <b>≈ {fmtSize(legend.original)}</b>
                {t("（估算）")}
              </span>
            </span>
          )}
          {legend.hatch && (
            <span onMouseEnter={() => setLegendHover(true)} onMouseLeave={() => setLegendHover(false)}>
              <i className="sg-ruler-key hatch" />
              {t("下次维护处理")}
            </span>
          )}
          {legend.star > 0 && (
            <span>
              {starsDrawn && <i className="sg-ruler-star" aria-hidden />}
              {tf(settings?.keepStarred ? "收藏 {n} 帧（不压缩也不删除）" : "收藏 {n} 帧", { n: fmtCount(legend.star) })}
            </span>
          )}
        </div>
      ) : null}

      <div className="sg-ruler-plot" ref={chartRef}>
        {!overview ? (
          <span className="sg-skel" style={{ height: 230 }} />
        ) : !days.length ? (
          <p className="sg-ruler-empty">{t("还没有记录。开始录制后，这里每天会长出一根柱子。")}</p>
        ) : geom && geom.w > 0 ? (
          <RulerChart
            cols={cols}
            daily={daily}
            weekly={isWeekly}
            mode={mode}
            geom={geom}
            range={range}
            today={today}
            firstDay={firstDay!}
            previewing={previewing}
            settings={settings}
            preview={preview}
            previewError={maintenance.previewError}
            savings={savings}
            compressedPerFrame={compressedPerFrame}
            appsByDay={appsByDay}
            appWindowStart={appWindowStart}
            palette={palette}
            icons={icons}
            appName={appName}
            onOpenDay={onOpenDay}
            onStarsShown={setStarsDrawn}
          />
        ) : null}
      </div>

      <RulerMaintenance
        maintenance={maintenance}
        today={today}
        now={now}
        firstDay={firstDay}
        compressedPerFrame={compressedPerFrame}
        onEngage={onEngage}
      />
    </section>
  );
}
