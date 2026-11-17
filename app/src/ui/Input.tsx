/**
 * 单行输入框。描边画在 <input> 自己身上（--border-control），单位后缀在描边外面隔 4px。
 * 聚焦：边框换成 --ring + 3px 柔光（只在 :focus-visible 时画）。type=number 的步进器一律隐藏。
 */
import type { ComponentPropsWithRef, ReactNode } from "react";
import { cx } from "./cx";

export type InputProps = Omit<ComponentPropsWithRef<"input">, "size" | "className"> & {
  /** 框外的单位，比如「KB」「分钟」 */
  suffix?: ReactNode;
  /** 文字对齐，数字框用 "end"；默认 "start" */
  align?: "start" | "end";
  /** 32 / 28 高（--ctl-lg / --ctl-md），默认 md */
  size?: "sm" | "md";
  /** 挂在外层 span 上 */
  className?: string;
  /** 挂在 <input> 上 */
  inputClassName?: string;
};

export function Input({ suffix, align = "start", size = "md", className, inputClassName, ...rest }: InputProps) {
  return (
    <span className={cx("ui-field", className)} data-size={size} data-align={align}>
      <input {...rest} className={cx("ui-field-input", inputClassName)} />
      {suffix != null && suffix !== false && suffix !== "" && <span className="ui-field-suffix num-field-suffix">{suffix}</span>}
    </span>
  );
}
