/**
 * 全站按钮（样式见 ui/kit.css 的 .ui-btn）。
 *
 * - 几何：高 --ctl-lg（sm = --ctl-md，icon = 32 见方），圆角 --r-3，13px 中等字重 —— AppKit 档位；
 * - 配色：primary 珊瑚实心 · secondary 卡片底 + 发丝描边（默认）· ghost 弱化字 · outline 透明底描边 ·
 *   danger 红字描边（删除类按钮在设置行里成片出现，实心红太吵）；
 * - 没有按压缩放之类的 transform（字在变换层里会丢 ClearType）；焦点环用全局的 button:focus-visible；
 * - 默认 type="button"（可覆盖）；`.btn` 类名保留成布局钩子（`.st-row > .btn { margin-left: auto }` 等）。
 */
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "outline" | "danger";
export type ButtonSize = "sm" | "md" | "icon";

export type ButtonProps = Omit<ComponentPropsWithRef<"button">, "children"> & {
  /** 默认 "secondary" */
  variant?: ButtonVariant;
  /** 默认 "md" */
  size?: ButtonSize;
  children?: ReactNode;
};

export function Button({ variant = "secondary", size = "md", type = "button", className, children, ...rest }: ButtonProps) {
  return (
    <button type={type} {...rest} className={cx("btn ui-btn", className)} data-variant={variant} data-size={size}>
      {children}
    </button>
  );
}
