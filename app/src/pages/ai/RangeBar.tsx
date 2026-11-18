/**
 * D03 · 范围条（规格 §2.9 / §3.2）：过程步骤行右侧 120×10 的 SVG（class="aip-rb"），用和时间带同一条轴画这一步查的时间段和帧刻度。
 * A 实现、B 摆放（`.aip-step-end`；窄栏时 B 隐藏它）。纯展示，aria-hidden（行文字已经写了范围）。
 * - 缩放 s = width / axis.width；底轨按 axis.weeks 每周一截（y 2、高 6、圆角 2），周与周之间自然留 14·s 的空，不画日段断口
 *   （打磨记录：120px 宽时按日段分段会碎成虚线）；
 * - ranges 每段深色（y 2、高 6、圆角 1、最小宽 1.5）；start 可以是 -Infinity（没写起点的调用，axis.x() 把它夹到 0）；
 * - ticks 每个 1.5×10、圆角 .75，cited（正文引用的帧）用 --pin。
 * 颜色全在 strip.css（rgb(var(--ink) / …)、var(--pin)），暗色自动翻转。
 */
import type { FC } from "react";
import type { TimeAxis } from "./timeAxis";
import type { TimeRange } from "./turnTimeline";
import "./strip.css";

export type RangeBarProps = {
  axis: TimeAxis;
  ranges: readonly TimeRange[];
  ticks: readonly { at: number; cited: boolean }[];
  /** 默认 120 */
  width?: number;
};

const HEIGHT = 10;
const MIN_RANGE_W = 1.5;
const TICK_W = 1.5;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** 120×10 SVG，class="aip-rb"，aria-hidden */
export const RangeBar: FC<RangeBarProps> = ({ axis, ranges, ticks, width = 120 }) => {
  const s = width / axis.width;
  const { start: w0, end: w1 } = axis.window;
  const xs = (ms: number) => axis.x(ms) * s;
  return (
    <svg className="aip-rb" width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true" focusable="false">
      {axis.weeks.map((week, i) => (
        <rect key={`w${i}`} className="aip-rb-trk" x={r2(week.x * s)} y={2} width={r2(Math.max(week.w * s, 0))} height={6} rx={2} />
      ))}
      {ranges.map((range, i) => {
        if (!(range.end > w0) || !(range.start < w1) || !(range.end > range.start)) return null;
        const a = xs(Math.max(range.start, w0));
        const b = xs(Math.min(range.end, w1));
        const w = Math.max(b - a, MIN_RANGE_W);
        const x = Math.min(a, width - w);
        return <rect key={`r${i}`} className="aip-rb-r" x={r2(x)} y={2} width={r2(w)} height={6} rx={1} />;
      })}
      {/* 引用的帧画在最上面（同一处有看过和引用的两根时珊瑚色不被盖住） */}
      {[...ticks.keys()].sort((a, b) => Number(ticks[a].cited) - Number(ticks[b].cited)).map((i) => {
        const tick = ticks[i];
        if (!Number.isFinite(tick.at) || tick.at < w0 || tick.at > w1) return null;
        const x = Math.min(Math.max(xs(tick.at) - TICK_W / 2, 0), width - TICK_W);
        return <rect key={`t${i}`} className={tick.cited ? "aip-rb-t is-cited" : "aip-rb-t"} x={r2(x)} y={0} width={TICK_W} height={HEIGHT} rx={0.75} />;
      })}
    </svg>
  );
};
