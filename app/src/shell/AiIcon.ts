import { createElement, forwardRef, useId } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";
import "./ai-icon.css";

/**
 * 「AI 助手」导航图标：圆角方框 + 描边「AI」。lucide 24 栅格，描边粗细跟 props
 * （侧栏 / 设置页都传 16px · 1.75，和旁边的 History、LayoutGrid、Star、Activity 同重）。
 *
 * 一套形状、两种画法，切换规则全在 ai-icon.css：
 *   线性（未选中：常态 / 悬停）—— 方框 .ai-frame + 字母 .ai-glyph，只描边；
 *   面性（选中）—— 只画 .ai-tile：一块实心圆角方块，正好是线性方框描边的外轮廓（选中时不跳），
 *   上面挂着字母形状的 mask，字母处镂空，透出胶囊 / 选中行的底色（不用猜底色，半透明色也不会叠出深边）。
 *
 * 字形：Tabler Icons 3.51.0 `ai`（M8 16v-6a2 2 0 1 1 4 0v6 · M8 13h4 · M16 8v8），
 *   https://cdn.jsdelivr.net/npm/@tabler/icons@3.51.0/icons/outline/ai.svg — MIT © Paweł Kuna。
 *   按 125% 屏上的 16px 重排（20 设备像素，1 设备像素 = 1.2 单位，1.75 描边 ≈ 1.46 设备像素）：
 *   每一笔都整盖一列 / 一行设备像素，只在一侧留 0.46 的过渡；A 的字怀与 A、I 之间各留 2 个干净像素，
 *   字身墨迹 8.9 × 8.9 单位，正居中于 (12, 12)。方框外缘落在设备像素边界上（2 → 18），
 *   选中时的实心方块因此是边缘清楚的 16 × 16 设备像素。
 */
const FRAME = { at: 3.275, size: 17.45, rx: 4 };
const GLYPH = "M7.525 16.475V9.6a2.075 2.075 0 0 1 4.15 0v6.875M7.525 12.875h4.15M16.475 7.525v8.95";

// 与 lucide 一致：没有任何无障碍属性时默认 aria-hidden
const hasA11yProp = (props: object) =>
  Object.keys(props).some((k) => k.startsWith("aria-") || k === "role" || k === "title");
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export const AiAssistantIcon = forwardRef<SVGSVGElement, LucideProps>(function AiAssistantIcon(
  { size = 24, color = "currentColor", strokeWidth = 1.75, absoluteStrokeWidth, className, children, ...rest },
  ref,
) {
  const maskId = `ai-ico${useId()}`;
  const sw = absoluteStrokeWidth ? (Number(strokeWidth) * 24) / Number(size) : Number(strokeWidth);
  const h = sw / 2; // 实心方块 = 方框中线外扩半个描边
  return createElement(
    "svg",
    {
      ref,
      xmlns: "http://www.w3.org/2000/svg",
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: color,
      strokeWidth: sw,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      className: ["lucide", "ai-ico", className].filter(Boolean).join(" "),
      ...(children || hasA11yProp(rest) ? {} : { "aria-hidden": "true" }),
      ...rest,
    },
    // 亮度蒙版：white = 保留，black = 挖掉（蒙版取值，不是界面颜色）
    createElement(
      "mask",
      { id: maskId, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: 24, height: 24 },
      createElement("rect", { width: 24, height: 24, fill: "white", stroke: "none" }),
      createElement("path", { d: GLYPH, stroke: "black" }),
    ),
    createElement("rect", { className: "ai-frame", x: FRAME.at, y: FRAME.at, width: FRAME.size, height: FRAME.size, rx: FRAME.rx }),
    createElement("path", { className: "ai-glyph", d: GLYPH }),
    createElement("rect", {
      className: "ai-tile",
      x: r3(FRAME.at - h),
      y: r3(FRAME.at - h),
      width: r3(FRAME.size + sw),
      height: r3(FRAME.size + sw),
      rx: r3(FRAME.rx + h),
      stroke: "none",
      mask: `url(#${maskId})`,
    }),
    children,
  );
}) as LucideIcon;
