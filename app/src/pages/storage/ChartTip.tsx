/**
 * 存储页图表共用的悬停提示：外观就是时间线活动条的 .sc-tip（timeline.css，全局加载）——
 * 6px 圆角细线框 + 投影，字放在直角的不透明内块 .sc-tip-in 上（ClearType），内容用 .sc-tip-head / .sc-tip-rows 那一套。
 *
 * 位置：挂在图表容器（position: relative）里，默认放在锚点**上方**（placement="above"），永远不会盖住图表下面的设置行。
 * 上方够不够放，看的是**可见的滚动区**（最近的 .page-canvas 或别的会滚的祖先），不是容器自己：
 * 图表画在容器顶端时，提示框可以伸到容器上面（盖住卡片标题），只有真的顶到可见区域上沿才翻到下方。
 * 所以容器（以及它的祖先卡片）不能 overflow: hidden，否则伸出去的部分被裁掉。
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
  /**
   * 可选：提示框顶边不能高过容器里的这条线（CSS px，相对容器顶部）。上方放不下时改放到锚点**旁边**
   * （右侧，放不下就左侧，顶边对齐这条线），不往上伸去盖住卡片头部的切换按钮和图例。
   */
  avoidAbove?: number;
  /** 放到旁边时离锚点多远（柱宽的一半 + 间距） */
  sideGap?: number;
  children: ReactNode;
};

/** 最近的会滚动的祖先（找不到就是视口） */
function scrollTop(el: HTMLElement): number {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p.getBoundingClientRect().top;
  }
  return 0;
}

export function ChartTip({ id, x, y, width, placement = "above", gap = 8, avoidAbove, sideGap = 8, children }: ChartTipProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.offsetParent as HTMLElement | null;
    if (!el || !box) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const dpr = window.devicePixelRatio || 1;
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    let left = Math.max(0, Math.min(Math.max(0, width - w), x - w / 2));
    let top = placement === "above" ? y - gap - h : y + gap;
    if (placement === "above" && avoidAbove != null && top < avoidAbove) {
      // 上方放不下：放到锚点旁边（先右后左），顶边对齐 avoidAbove
      const right = x + sideGap;
      const leftSide = x - sideGap - w;
      if (right + w <= width || leftSide >= 0) {
        left = right + w <= width ? right : leftSide;
        top = avoidAbove;
        setPos({ left: snap(left), top: snap(top) });
        return;
      }
    }
    if (placement === "above") {
      // 容器顶边在屏幕上的位置 + top = 提示框顶边；高出可见滚动区上沿 4px 以上才翻到下面
      const boxTop = box.getBoundingClientRect().top;
      if (boxTop + top < scrollTop(box) + 4) top = y + gap;
    }
    setPos({ left: snap(left), top: snap(top) });
  }, [x, y, width, placement, gap, avoidAbove, sideGap, children]);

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
