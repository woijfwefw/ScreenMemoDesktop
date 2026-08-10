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
    if (!v || typeof v !== "object" || !v.type) return null;
    return v as ChartSpec;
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

  // line/area/scatter 统一按柱状呈现（小图表里差别不大，避免引图表库）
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
