/**
 * 全站开关：<button role="switch" aria-checked>（样式见 ui/kit.css 的 .ui-switch）。
 *
 * - 尺寸：md 38×22 / 旋钮 16，sm 32×18 / 旋钮 14（theme.css 的 --switch-*）；页面可在外层 .sw 上用
 *   --sw-w / --sw-h / --sw-knob 统一改（设置页就这样收成 32×18）。
 * - 配色同侧栏录制开关 .sh-switch：开 = --accent-solid，关 = 弱化字 60% 的轨道。
 * - 首屏不播滑动动画：挂载一帧后才加 data-ready，过渡只挂在 [data-ready] 上（key 重挂也不会动）。
 * - 禁用时是原生 disabled：不在 Tab 顺序里，点了没反应（不抖）。
 * - 名字：ariaLabel，没有就用 title；或者 labelledBy 指向行标题。外层 .sw 保留成布局钩子。
 */
import { useEffect, useState } from "react";
import { cx } from "./cx";

export type SwitchProps = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** 没给就用 title */
  ariaLabel?: string;
  labelledBy?: string;
  /** 外层 span 的悬停提示 */
  title?: string;
  size?: "md" | "sm";
  id?: string;
  /** 挂在外层 .sw 上 */
  className?: string;
};

export function Switch({ checked, onChange, disabled, ariaLabel, labelledBy, title, size = "md", id, className }: SwitchProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span className={cx("sw", className)} title={title}>
      <button
        type="button"
        role="switch"
        id={id}
        className="ui-switch"
        aria-checked={checked}
        aria-label={labelledBy ? undefined : (ariaLabel ?? title)}
        aria-labelledby={labelledBy}
        disabled={disabled}
        data-size={size}
        data-ready={ready || undefined}
        onClick={() => onChange(!checked)}
      >
        <span className="ui-switch-knob" aria-hidden="true" />
      </button>
    </span>
  );
}
