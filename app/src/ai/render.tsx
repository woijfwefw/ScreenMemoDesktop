/**
 * 回答里的两个渲染协议（对齐安卓端）：
 * 1. ```chart-v1 代码块 → 纯 CSS 图表（line/bar/area/pie/scatter 的简化实现）
 * 2. [app: 名称] / [app: 名称|包名] → 应用图标 + 名称的行内标记
 *
 * 刻意不引图表库：这些图表都很小，CSS 足够，也避免把包体积拉大。
 */
import type { ReactNode } from "react";

export type ChartSpec = {
  type: "line" | "bar" | "area" | "pie" | "scatter";
  title?: string;
  x?: string[];
  series?: { name?: string; data: number[] }[];
  y?: { label?: string };
  colors?: string[];
  note?: string;
};

export function parseChart(json: string): ChartSpec | null {
  try {
    const v = JSON.parse(json);
    if (!v || typeof v !== "object" || !["line", "bar", "area", "pie", "scatter"].includes(v.type)) return null;
    if (!Array.isArray(v.series) || v.series.length === 0) return null;
    const series = v.series
      .filter((s: any) => s && Array.isArray(s.data))
      .map((s: any) => ({
        ...(typeof s.name === "string" ? { name: s.name } : {}),
        data: s.data.map(Number).filter(Number.isFinite),
      }))
      .filter((s: any) => s.data.length > 0);
    if (series.length === 0) return null;
    return { ...v, series } as ChartSpec;
  } catch {
    return null;
  }
}

const PALETTE = ["var(--accent-fill)", "#5b8def", "#4caf82", "#e6a23c", "#9a6ad4", "#e07a7a"];

export function Chart({ spec }: { spec: ChartSpec }) {
  const series = spec.series ?? [];
  const colorOf = (i: number) => spec.colors?.[i] ?? PALETTE[i % PALETTE.length];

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
          <svg className="cv-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={spec.title || `${spec.type} 图表`}>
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
                        <title>{`${s.name ?? `系列 ${si + 1}`} · ${spec.x?.[i] ?? i + 1}: ${value}`}</title>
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
                      <title>{`${s.name ?? `系列 ${si + 1}`} · ${spec.x?.[i] ?? i + 1}: ${value}`}</title>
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
              <li key={i}><i style={{ background: colorOf(i) }} />{s.name ?? `系列 ${i + 1}`}</li>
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
              {s.name ?? `系列 ${i + 1}`}
            </li>
          ))}
        </ul>
      )}
      {spec.note && <p className="cv-note">{spec.note}</p>}
    </figure>
  );
}

/** 把 [app: 名称] / [app: 名称|包名] 渲染成图标 + 名称 */
export function renderAppMarkers(text: string, icons: Record<string, string>): ReactNode[] {
  const parts = text.split(/(\[app:\s*[^\]]+\])/g);
  return parts.map((seg, i) => {
    const m = seg.match(/^\[app:\s*([^|\]]+?)(?:\|([^\]]+))?\]$/);
    if (!m) return seg;
    const name = m[1].trim();
    const pkg = m[2]?.trim();
    const icon = pkg ? icons[pkg] : undefined;
    return (
      <span className="ai-appmark" key={i}>
        {icon ? (
          <img src={`data:image/png;base64,${icon}`} alt="" />
        ) : (
          <span className="ai-appmark-letter">{name.charAt(0)}</span>
        )}
        {name}
      </span>
    );
  });
}
