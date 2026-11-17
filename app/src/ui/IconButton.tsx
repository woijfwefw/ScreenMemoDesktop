/**
 * 只有图标的按钮。label 是它的名字（aria-label），默认也当提示文字；从不写 title（否则会出两个提示）。
 * 其余属性和 ref 原样落到 <button> 上，所以能放进 assistant-ui 原语的 asChild 里。
 */
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "./cx";
import { Tooltip } from "./Tooltip";

export type IconButtonProps = Omit<ComponentPropsWithRef<"button">, "children" | "title" | "aria-label"> & {
  /** 名字：aria-label，也是默认的提示文字 */
  label: string;
  icon: ReactNode;
  /** 24 / 28 / 32（--ctl-sm / md / lg），默认 md */
  size?: "sm" | "md" | "lg";
  /** solid = 珊瑚实心（--accent-solid / --on-accent）；outline = 不透明底 + 描边；默认 ghost */
  variant?: "ghost" | "outline" | "solid";
  /** 圆形（--r-full），否则 --r-2 */
  round?: boolean;
  /** 提示出现在哪一侧；false = 不要提示。默认 "top" */
  tooltip?: false | "top" | "bottom";
  /** 提示里显示的文字，默认就是 label。和 label 不同时会作为描述读出（比如「会删除此后的对话」这类提醒） */
  hint?: ReactNode;
  /** 切换按钮的按下态（aria-pressed） */
  pressed?: boolean;
};

export function IconButton({
  label,
  icon,
  size = "md",
  variant = "ghost",
  round = false,
  tooltip = "top",
  hint,
  pressed,
  className,
  type = "button",
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      {...rest}
      className={cx("ui-iconbtn", className)}
      data-size={size}
      data-variant={variant}
      data-round={round || undefined}
      aria-label={label}
      aria-pressed={pressed}
    >
      {icon}
    </button>
  );
  if (tooltip === false) return button;
  const text = hint ?? label;
  return (
    <Tooltip content={text} side={tooltip} describe={hint != null && hint !== label}>
      {button}
    </Tooltip>
  );
}
