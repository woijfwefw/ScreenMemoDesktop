/**
 * 回答里的 ```chart-v1 代码块 → 纯 CSS / SVG 图表（对齐安卓端；刻意不引图表库：图都很小，也避免把包体积拉大）。
 * - line / bar / area / pie / scatter：系列图；
 * - app-share（规格 §5.4「应用使用时长图」）：细线卡，卡头「应用使用时长 · 时段 · 共 N」，每行应用图标 + 名称 + 横条
 *   （颜色 appColor()，和时间线活动条一致）+ 时长，卡底「另外 N 个应用合计 …」；点一行 = 去时间线按这个应用筛选这段时间。
 *   数据只来自模型给出的 JSON（P3 的 activity_overview 之前通常不会出现）；
 *   两段时间对比：每个应用（和 other）带 prev_minutes（也认 prev_ms / prev_seconds / prev_hours），顶层 compare_range
 *   （显示用的字符串，如「上周同期 11/09–11/10」）：每行一粗一细两条横条（同一个比例尺；细条 = 上一段，中性色）+ 增减
 *   （「+1 小时 4 分」「−35 分钟」「新增」「持平」，不用红绿）；只在上一段出现的应用也列出来，本段算 0。没有 prev_* 的旧 JSON 照旧；
 * - stats：几个关键总数（2–4 项，{ label, value, delta?, note? }，值是模型写好的字符串）；
 * - ChartSkeleton：流式输出时围栏还没闭合，显示同尺寸的骨架，不先露出原始 JSON（规格 §15 #22）。
 *
 * 旧的 [app:] 行内标记已改成 remark 节点（pages/ai/remarkEvidence.ts 的 appMark），不在这里渲染。
 * 文案全部走 t()；样式在 pages/ai/answer.css（.aim-share* / .aim-chart-skel）和 ui.css 的 .cv-*。
 */
import { useMemo } from "react";
import { t, tf } from "../i18n";
import { useAppPalette } from "../timeline/appColor";
import { STATS_MAX } from "./renderLimits";

export type SeriesChartSpec = {
  type: "line" | "bar" | "area" | "pie" | "scatter";
  title?: string;
  x?: string[];
  series?: { name?: string; data: number[] }[];
  y?: { label?: string };
  colors?: string[];
  note?: string;
};

export type AppShareRow = {
  name: string;
  appId?: string;
  ms: number;
  /** 上一段的时长（对比图） */
  prevMs?: number;
};

export type AppShareSpec = {
  type: "app-share";
  title?: string;
  /** 卡头的时段文字（模型写的，如「昨天 13:00–17:00」） */
  range?: string;
  /** 时段（本地毫秒）：点一行时去时间线定位 */
  start?: number;
  end?: number;
  apps: AppShareRow[];
  /** 没列出的应用（个数、合计时长、上一段的合计） */
  other?: { count: number; ms: number; prevMs?: number };
  /** 对比的那一段（显示用，如「上周同期 11/09–11/10」）；有任何一行带上一段时长就是对比图 */
  compareRange?: string;
  note?: string;
};

export type StatItem = { label: string; value: string; delta?: string; note?: string };
export type StatsSpec = { type: "stats"; title?: string; items: StatItem[] };

export type ChartSpec = SeriesChartSpec | AppShareSpec | StatsSpec;

const SERIES_TYPES = ["line", "bar", "area", "pie", "scatter"];

/** "YYYY-MM-DD HH:mm(:ss)" 本地时间或毫秒数 → 毫秒 */
function parseTime(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!m) return undefined;
  const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

const num = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** 时长字段：ms / duration_ms / seconds / minutes / hours 任一 */
function durationMs(o: any): number | undefined {
  if (!o || typeof o !== "object") return undefined;
  const ms = num(o.ms) ?? num(o.duration_ms) ?? num(o.durationMs);
  if (ms != null) return ms;
  const s = num(o.seconds) ?? num(o.secs);
  if (s != null) return s * 1000;
  const m = num(o.minutes) ?? num(o.mins);
  if (m != null) return m * 60_000;
  const h = num(o.hours);
  return h != null ? h * 3_600_000 : undefined;
}

/** 上一段的时长：prev_ms / prev_duration_ms / prev_seconds / prev_minutes / prev_hours 任一 */
export function prevMs(o: any): number | undefined {
  if (!o || typeof o !== "object") return undefined;
  const ms = num(o.prev_ms) ?? num(o.prev_duration_ms) ?? num(o.prevMs);
  if (ms != null) return ms;
  const s = num(o.prev_seconds);
  if (s != null) return s * 1000;
  const m = num(o.prev_minutes) ?? num(o.prev_mins);
  if (m != null) return m * 60_000;
  const h = num(o.prev_hours);
  return h != null ? h * 3_600_000 : undefined;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function parseAppShare(v: any): AppShareSpec | null {
  if (!Array.isArray(v.apps)) return null;
  const apps: AppShareRow[] = [];
  for (const raw of v.apps) {
    const name = String(raw?.name ?? raw?.app ?? raw?.label ?? "").trim();
    const prev = prevMs(raw);
    // 只在上一段出现的应用也列出来（本段算 0）
    const ms = durationMs(raw) ?? (prev != null ? 0 : undefined);
    if (!name || ms == null) continue;
    const appId = raw?.app_id ?? raw?.appId ?? raw?.package ?? raw?.id;
    apps.push({
      name,
      ms,
      ...(typeof appId === "string" && appId.trim() ? { appId: appId.trim() } : {}),
      ...(prev != null ? { prevMs: prev } : {}),
    });
  }
  if (apps.length === 0) return null;
  // 按本段从多到少；一样时按上一段
  apps.sort((a, b) => b.ms - a.ms || (b.prevMs ?? 0) - (a.prevMs ?? 0));
  const otherMs = durationMs(v.other);
  const otherPrev = prevMs(v.other);
  const otherCount = num(v.other?.count);
  const start = parseTime(v.start);
  const end = parseTime(v.end);
  const compareRange = str(v.compare_range) ?? str(v.compareRange);
  return {
    type: "app-share",
    ...(str(v.title) ? { title: str(v.title) } : {}),
    ...(str(v.range) ? { range: str(v.range) } : {}),
    ...(start != null ? { start } : {}),
    ...(end != null ? { end } : {}),
    apps,
    ...((otherMs != null || otherPrev != null) && otherCount
      ? { other: { count: Math.round(otherCount), ms: otherMs ?? 0, ...(otherPrev != null ? { prevMs: otherPrev } : {}) } }
      : {}),
    ...(compareRange ? { compareRange } : {}),
    ...(str(v.note) ? { note: str(v.note) } : {}),
  };
}

/** 一项的值：字符串原样，数字转成字符串，其他不要 */
const statText = (value: unknown): string | undefined =>
  typeof value === "number" && Number.isFinite(value) ? String(value) : str(value);

/** stats：只保留前 4 项；一项都没有返回 null */
function parseStats(v: any): StatsSpec | null {
  if (!Array.isArray(v.items)) return null;
  const items: StatItem[] = [];
  for (const raw of v.items) {
    const label = statText(raw?.label);
    const value = statText(raw?.value);
    if (!label || !value) continue;
    const delta = statText(raw?.delta);
    const note = statText(raw?.note);
    items.push({ label, value, ...(delta ? { delta } : {}), ...(note ? { note } : {}) });
    if (items.length >= STATS_MAX) break;
  }
  if (items.length === 0) return null;
  return { type: "stats", ...(str(v.title) ? { title: str(v.title) } : {}), items };
}

export function parseChart(json: string): ChartSpec | null {
  try {
    const v = JSON.parse(json);
    if (!v || typeof v !== "object") return null;
    if (v.type === "app-share") return parseAppShare(v);
    if (v.type === "stats") return parseStats(v);
    if (!SERIES_TYPES.includes(v.type)) return null;
    if (!Array.isArray(v.series) || v.series.length === 0) return null;
    const series = v.series
      .filter((s: any) => s && Array.isArray(s.data))
      .map((s: any) => ({
        ...(typeof s.name === "string" ? { name: s.name } : {}),
        data: s.data.map(Number).filter(Number.isFinite),
      }))
      .filter((s: any) => s.data.length > 0);
    if (series.length === 0) return null;
    return { ...v, series } as SeriesChartSpec;
  } catch {
    return null;
  }
}

/** 流式输出到一半的 JSON 里先认出图表类型（骨架用同样的尺寸） */
export function sniffChartType(partial: string): ChartSpec["type"] | null {
  const m = /"type"\s*:\s*"([a-z-]+)"/i.exec(partial);
  const type = m?.[1]?.toLowerCase();
  return type === "app-share" || type === "stats" || (type && SERIES_TYPES.includes(type)) ? (type as ChartSpec["type"]) : null;
}

/** 时长按界面语言：「1 小时 15 分」「55 分钟」 */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return tf("{n} 秒", { n: Math.max(1, Math.round(ms / 1000)) });
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return tf("{h} 小时 {m} 分", { h, m });
  if (h) return tf("{h} 小时", { h });
  return tf("{m} 分钟", { m });
}

/** 系列图配色（珊瑚 --accent-fill 只做指示，不当数据色） */
const PALETTE = ["var(--info)", "#4caf82", "#e6a23c", "#9a6ad4", "#e07a7a", "#5b8def"];

export type ChartProps = {
  spec: ChartSpec;
  /** 应用图标（base64 PNG，按应用 id） */
  icons?: Record<string, string>;
  /** app-share：点一行 → 去时间线按这个应用筛选这段时间 */
  onPickApp?: (appId: string, start: number, end?: number) => void;
};

export function Chart({ spec, icons, onPickApp }: ChartProps) {
  if (spec.type === "app-share") return <AppShareChart spec={spec} icons={icons ?? {}} onPickApp={onPickApp} />;
  if (spec.type === "stats") return <StatsBlock spec={spec} />;
  return <SeriesChart spec={spec} />;
}

export type Delta = { text: string; kind: "new" | "same" | "up" | "down"; abs: string };

/** 增减的写法：「+1 小时 4 分」「−35 分钟」（减号 U+2212）；上一段是 0 写「新增」；差别不到 1 分钟写「持平」 */
export function deltaText(ms: number, prev: number): Delta {
  if (prev <= 0 && ms > 0) return { text: t("新增"), kind: "new", abs: formatDuration(ms) };
  const diff = ms - prev;
  if (Math.abs(diff) < 60_000) return { text: t("持平"), kind: "same", abs: "" };
  const abs = formatDuration(Math.abs(diff));
  return diff > 0 ? { text: `+${abs}`, kind: "up", abs } : { text: `\u2212${abs}`, kind: "down", abs };
}

/** 读屏：「比 上周同期 多 1 小时 4 分」 */
export function deltaLabel(d: Delta, range: string): string {
  if (d.kind === "up" || d.kind === "new") return tf("比 {range} 多 {d}", { range, d: d.abs });
  if (d.kind === "down") return tf("比 {range} 少 {d}", { range, d: d.abs });
  return tf("和 {range} 持平", { range });
}

function StatsBlock({ spec }: { spec: StatsSpec }) {
  return (
    <div className="aim-stats" role="group" aria-label={spec.title || undefined}>
      {spec.items.map((item, i) => (
        <div key={`${item.label}-${i}`} className="aim-stat">
          <div className="aim-stat-l">{item.label}</div>
          <div className="aim-stat-v">{item.value}</div>
          {(item.delta || item.note) && (
            <div className="aim-stat-d">
              {item.delta}
              {item.delta && item.note ? " " : ""}
              {item.note && <span className="aim-stat-n">{item.note}</span>}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function AppIconGlyph({ icon, name }: { icon?: string; name: string }) {
  return icon ? (
    <img className="aim-share-ic" src={`data:image/png;base64,${icon}`} alt="" draggable={false} />
  ) : (
    <span className="aim-share-ic aim-share-letter" aria-hidden>
      {(name.trim().charAt(0) || "?").toUpperCase()}
    </span>
  );
}

function AppShareChart({ spec, icons, onPickApp }: { spec: AppShareSpec; icons: Record<string, string>; onPickApp?: ChartProps["onPickApp"] }) {
  // 颜色跟时间线活动条同一套（appColor）：只给本机认识的应用（有图标的）上色；帧数记 1 = 当过客，不在登记表里占槽
  const ranked = useMemo(
    () => spec.apps.filter((row) => row.appId && icons[row.appId]).map((row) => ({ appId: row.appId!, count: 1 })),
    [spec.apps, icons],
  );
  const palette = useAppPalette(icons, ranked, spec.start);
  // 对比图：有任何一行（或 other）带了上一段的时长；两条横条用同一个比例尺
  const compare = spec.apps.some((row) => row.prevMs != null) || spec.other?.prevMs != null;
  const max = Math.max(1, ...spec.apps.map((row) => Math.max(row.ms, compare ? row.prevMs ?? 0 : 0)));
  const total = spec.apps.reduce((sum, row) => sum + row.ms, 0) + (spec.other?.ms ?? 0);
  const prevTotal = spec.apps.reduce((sum, row) => sum + (row.prevMs ?? 0), 0) + (spec.other?.prevMs ?? 0);
  const compareRange = spec.compareRange || t("上一段时间");
  const title = spec.title || t("应用使用时长");
  return (
    <figure className={`aim-share${compare ? " is-compare" : ""}`} aria-label={title}>
      <figcaption className="aim-share-hd">
        <span className="aim-share-t">{title}</span>
        {spec.range && <span className="aim-share-s">{spec.range}</span>}
        <span className="aim-share-tot">{tf("共 {d}", { d: formatDuration(total) })}</span>
        {compare && <span className="aim-share-prev">{tf("{range}：{d}", { range: compareRange, d: formatDuration(prevTotal) })}</span>}
      </figcaption>
      <div className="aim-share-rows">
        {spec.apps.map((row, i) => {
          const color = (row.appId && palette.color(row.appId)) || "var(--text-faint)";
          const delta = compare ? deltaText(row.ms, row.prevMs ?? 0) : null;
          const body = (
            <>
              <span className="aim-share-nm">
                <AppIconGlyph icon={row.appId ? icons[row.appId] : undefined} name={row.name} />
                <span>{row.name}</span>
              </span>
              <span className="aim-share-track" aria-hidden>
                <span className="aim-share-bar" style={{ width: row.ms > 0 ? `${Math.max(2, (row.ms / max) * 100)}%` : 0, background: color }} />
                {compare && (
                  <span className="aim-share-bar is-prev" style={{ width: row.prevMs ? `${Math.max(2, (row.prevMs / max) * 100)}%` : 0 }} />
                )}
              </span>
              {/* 只在上一段出现的应用：本段写「—」（不写成「1 秒」） */}
              <span className="aim-share-v">{row.ms > 0 ? formatDuration(row.ms) : "—"}</span>
              {delta && (
                <span className="aim-share-d" aria-label={deltaLabel(delta, compareRange)}>
                  {delta.text}
                </span>
              )}
            </>
          );
          const pick = onPickApp && row.appId && spec.start != null ? () => onPickApp(row.appId!, spec.start!, spec.end) : undefined;
          return pick ? (
            <button
              key={`${row.name}-${i}`}
              type="button"
              className="aim-share-row"
              title={tf("点一下：去时间线，只看 {app} 在这段时间", { app: row.name })}
              onClick={pick}
            >
              {body}
            </button>
          ) : (
            <div key={`${row.name}-${i}`} className="aim-share-row">
              {body}
            </div>
          );
        })}
      </div>
      {spec.other && spec.other.count > 0 && (
        <div className="aim-share-ft">
          {tf("另外 {n} 个应用合计 {d}", { n: spec.other.count, d: formatDuration(spec.other.ms) })}
          {compare && spec.other.prevMs != null ? ` · ${tf("{range}：{d}", { range: compareRange, d: formatDuration(spec.other.prevMs) })}` : ""}
        </div>
      )}
      {compare && <div className="aim-share-ft">{tf("细条 = {range}", { range: compareRange })}</div>}
      {spec.note && <p className="aim-share-ft">{spec.note}</p>}
    </figure>
  );
}

/** 流式骨架：和成品同尺寸，不露出原始 JSON */
export function ChartSkeleton({ type }: { type?: ChartSpec["type"] | null }) {
  if (type === "stats") {
    return (
      <div className="aim-chart-skel is-stats" role="img" aria-busy="true" aria-label={t("正在生成图表…")}>
        {[0, 1, 2].map((i) => (
          <span key={i} className="aim-skel-block aim-skel-stat" />
        ))}
      </div>
    );
  }
  const rows = type === "app-share" ? 4 : 0;
  return (
    <div className={`aim-chart-skel${rows ? " is-share" : ""}`} role="img" aria-busy="true" aria-label={t("正在生成图表…")}>
      <span className="aim-skel-line aim-skel-head" />
      {rows ? (
        Array.from({ length: rows }, (_, i) => (
          <span key={i} className="aim-skel-row">
            <span className="aim-skel-line" />
            <span className="aim-skel-line" style={{ width: `${88 - i * 18}%` }} />
            <span className="aim-skel-line" />
          </span>
        ))
      ) : (
        <span className="aim-skel-block" />
      )}
    </div>
  );
}

function SeriesChart({ spec }: { spec: SeriesChartSpec }) {
  const series = spec.series ?? [];
  const colorOf = (i: number) => spec.colors?.[i] ?? PALETTE[i % PALETTE.length];
  const seriesName = (name: string | undefined, i: number) => name ?? tf("系列 {n}", { n: i + 1 });

  if (spec.type === "pie") {
    const data = series[0]?.data ?? [];
    const total = data.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    const stops = data.map((v, i) => {
      const from = (acc / total) * 100;
      acc += v;
      const to = (acc / total) * 100;
      return `${colorOf(i)} ${from}% ${to}%`;
    });
    return (
      <figure className="cv">
        {spec.title && <figcaption className="cv-title">{spec.title}</figcaption>}
        <div className="cv-pie-wrap">
          <div className="cv-pie" style={{ background: `conic-gradient(${stops.join(",")})` }} />
          <ul className="cv-legend">
            {data.map((v, i) => (
              <li key={i}>
                <i style={{ background: colorOf(i) }} />
                {spec.x?.[i] ?? `#${i + 1}`} · {v}
              </li>
            ))}
          </ul>
        </div>
        {spec.note && <p className="cv-note">{spec.note}</p>}
      </figure>
    );
  }

  if (spec.type === "line" || spec.type === "area" || spec.type === "scatter") {
    const width = 640;
    const height = 230;
    const pad = { left: 42, right: 16, top: 12, bottom: 34 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const values = series.flatMap((s) => s.data).filter(Number.isFinite);
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const min = Math.min(0, rawMin);
    const max = Math.max(0, rawMax);
    const span = max - min || 1;
    const cols = Math.max(spec.x?.length ?? 0, ...series.map((s) => s.data.length));
    const xOf = (index: number) => pad.left + (cols <= 1 ? plotW / 2 : (index / (cols - 1)) * plotW);
    const yOf = (value: number) => pad.top + ((max - value) / span) * plotH;
    const baseline = yOf(Math.max(min, Math.min(max, 0)));
    const points = (data: number[]) => data.map((value, i) => `${xOf(i)},${yOf(value)}`).join(" ");
    const tickIndices = Array.from(new Set([0, Math.floor((cols - 1) / 2), cols - 1])).filter((i) => i >= 0);
    return (
      <figure className="cv">
        {spec.title && <figcaption className="cv-title">{spec.title}</figcaption>}
        <div className="cv-svg-wrap">
          <svg className="cv-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={spec.title || tf("{type} 图表", { type: spec.type })}>
            {[0, 0.5, 1].map((ratio) => {
              const y = pad.top + ratio * plotH;
              const value = max - ratio * span;
              return (
                <g key={ratio}>
                  <line className="cv-grid" x1={pad.left} x2={width - pad.right} y1={y} y2={y} />
                  <text className="cv-axis-label" x={pad.left - 7} y={y + 4} textAnchor="end">{Number(value.toFixed(2))}</text>
                </g>
              );
            })}
            <line className="cv-axis" x1={pad.left} x2={width - pad.right} y1={baseline} y2={baseline} />
            {series.map((s, si) => {
              const pathPoints = points(s.data);
              if (spec.type === "scatter") {
                return (
                  <g key={si}>
                    {s.data.map((value, i) => (
                      <circle key={i} cx={xOf(i)} cy={yOf(value)} r="4.5" fill={colorOf(si)}>
                        <title>{`${seriesName(s.name, si)} · ${spec.x?.[i] ?? i + 1}: ${value}`}</title>
                      </circle>
                    ))}
                  </g>
                );
              }
              return (
                <g key={si}>
                  {spec.type === "area" && (
                    <polygon
                      points={`${xOf(0)},${baseline} ${pathPoints} ${xOf(s.data.length - 1)},${baseline}`}
                      fill={colorOf(si)}
                      opacity="0.16"
                    />
                  )}
                  <polyline points={pathPoints} fill="none" stroke={colorOf(si)} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
                  {s.data.map((value, i) => (
                    <circle key={i} cx={xOf(i)} cy={yOf(value)} r="3" fill={colorOf(si)}>
                      <title>{`${seriesName(s.name, si)} · ${spec.x?.[i] ?? i + 1}: ${value}`}</title>
                    </circle>
                  ))}
                </g>
              );
            })}
            {tickIndices.map((i) => (
              <text className="cv-x-axis-label" key={i} x={xOf(i)} y={height - 10} textAnchor={i === 0 ? "start" : i === cols - 1 ? "end" : "middle"}>
                {spec.x?.[i] ?? i + 1}
              </text>
            ))}
            {spec.y?.label && (
              <text className="cv-y-title" transform={`translate(12 ${pad.top + plotH / 2}) rotate(-90)`} textAnchor="middle">
                {spec.y.label}
              </text>
            )}
          </svg>
        </div>
        {series.length > 1 && (
          <ul className="cv-legend">
            {series.map((s, i) => (
              <li key={i}><i style={{ background: colorOf(i) }} />{seriesName(s.name, i)}</li>
            ))}
          </ul>
        )}
        {spec.note && <p className="cv-note">{spec.note}</p>}
      </figure>
    );
  }

  // 柱状图保留轻量的 CSS 布局。
  const max = Math.max(1, ...series.flatMap((s) => s.data));
  const cols = spec.x?.length ?? series[0]?.data.length ?? 0;
  return (
    <figure className="cv">
      {spec.title && <figcaption className="cv-title">{spec.title}</figcaption>}
      <div className="cv-bars" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
        {Array.from({ length: cols }, (_, c) => (
          <div className="cv-col" key={c} title={series.map((s) => `${s.name ?? ""} ${s.data[c] ?? 0}`).join("\n")}>
            <div className="cv-stack">
              {series.map((s, si) => (
                <i
                  key={si}
                  style={{ height: `${((s.data[c] ?? 0) / max) * 100}%`, background: colorOf(si) }}
                />
              ))}
            </div>
            <span className="cv-xlabel">{spec.x?.[c] ?? c + 1}</span>
          </div>
        ))}
      </div>
      {series.length > 1 && (
        <ul className="cv-legend">
          {series.map((s, i) => (
            <li key={i}>
              <i style={{ background: colorOf(i) }} />
              {seriesName(s.name, i)}
            </li>
          ))}
        </ul>
      )}
      {spec.note && <p className="cv-note">{spec.note}</p>}
    </figure>
  );
}
