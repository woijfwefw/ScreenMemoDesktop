/**
 * 纯 CSS 的转圈（.ui-spin，同 shell.css 的 .sh-spin：2px 圈 + 一段主文字色的弧，0.7s 一圈）。
 * 有 label 时是 role="status" 并带名字；没有 label（旁边已经有文字）时对读屏隐藏。
 * 系统「减少动态效果」打开时 theme.css 把它停成一段静止的弧。
 */
import type { CSSProperties } from "react";
import { cx } from "./cx";

export function Spinner({ size = 14, label, className }: { size?: number; label?: string; className?: string }) {
  return (
    <span
      className={cx("ui-spin", className)}
      style={{ "--spin-size": `${size}px`, ...(size <= 12 ? { "--spin-w": "1.5px" } : null) } as CSSProperties}
      role={label ? "status" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    />
  );
}
