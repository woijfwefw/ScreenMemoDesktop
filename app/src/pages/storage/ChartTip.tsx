/**
 * 存储页图表共用的悬停提示：外观就是时间线活动条的 .sc-tip（timeline.css，全局加载）——
 * 6px 圆角细线框 + 投影，字放在直角的不透明内块 .sc-tip-in 上（ClearType），内容用 .sc-tip-head / .sc-tip-rows 那一套。
 *
 * 位置：挂在图表容器（position: relative）里，默认放在锚点**上方**（placement="above"），
 * 所以永远不会盖住图表下面的设置行（评审的硬性要求）；上方放不下（锚点离容器顶部太近）才翻到下方。
 * 横向以锚点为中心，夹在容器左右边之内；left / top 取整到设备像素，不用 transform（字不发虚）。
 * role="tooltip" + id：图表本身用 aria-describedby 指过来，键盘移到哪一格提示跟到哪一格。
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export type ChartTipProps = {
  id: string;
  /** 锚点，相对容器左上角（CSS px） */
  x: number;
  y: number;
  /** 容器宽度（夹边用） */
  width: number;
  /** above：提示框底边在 y 上方 gap；below：顶边在 y 下方 gap */
  placement?: "above" | "below";
  gap?: number;
  children: ReactNode;
};

export function ChartTip({ id, x, y, width, placement = "above", gap = 8, children }: ChartTipProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const dpr = window.devicePixelRatio || 1;
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    const left = Math.max(0, Math.min(Math.max(0, width - w), x - w / 2));
    let top = placement === "above" ? y - gap - h : y + gap;
    if (placement === "above" && top < -h / 2) top = y + gap; // 上面放不下才翻到下面
    setPos({ left: snap(left), top: snap(top) });
  }, [x, y, width, placement, gap, children]);

  return (
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="sc-tip sg-tip"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
    >
      <div className="sc-tip-in">{children}</div>
    </div>
  );
}
