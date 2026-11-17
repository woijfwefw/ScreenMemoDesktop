/**
 * 单选组：原生 radio。整组只有一个 Tab 停靠点，方向键在组内移动并选中 —— 全是浏览器给的。
 *   <RadioGroup value onValueChange ariaLabel|labelledBy>
 *     <label className="…"><Radio value="a" /> 文字</label>
 *   </RadioGroup>
 * 同组的 radio 共用一个 name（默认 useId 生成）。尺寸由 CSS 变量 --radio-size / --radio-border 决定。
 */
import { createContext, useContext, useId, type ComponentPropsWithRef, type ReactNode } from "react";
import { cx } from "./cx";

type RadioCtx = { name: string; value: string; onValueChange: (v: string) => void; disabled: boolean };
const Ctx = createContext<RadioCtx | null>(null);

export type RadioGroupProps = {
  value: string;
  onValueChange: (v: string) => void;
  /** 默认用 useId 生成 */
  name?: string;
  ariaLabel?: string;
  labelledBy?: string;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
};

export function RadioGroup({ value, onValueChange, name, ariaLabel, labelledBy, disabled, className, children }: RadioGroupProps) {
  const autoName = useId();
  return (
    <div
      role="radiogroup"
      className={cx("ui-radiogroup", className)}
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      aria-disabled={disabled || undefined}
    >
      <Ctx.Provider value={{ name: name ?? autoName, value, onValueChange, disabled: !!disabled }}>{children}</Ctx.Provider>
    </div>
  );
}

export type RadioProps = Omit<ComponentPropsWithRef<"input">, "type" | "name" | "checked" | "onChange" | "value"> & {
  value: string;
  className?: string;
};

export function Radio({ value, className, disabled, ...rest }: RadioProps) {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("<Radio> must be inside <RadioGroup>");
  return (
    <span className={cx("ui-radio", className)}>
      <input
        {...rest}
        type="radio"
        className="ui-radio-input"
        name={ctx.name}
        value={value}
        checked={ctx.value === value}
        disabled={disabled || ctx.disabled}
        onChange={() => ctx.onValueChange(value)}
      />
      <span className="ui-radio-dot" aria-hidden="true" />
    </span>
  );
}
