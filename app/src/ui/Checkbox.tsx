/**
 * 复选框：原生 <input type="checkbox">（appearance:none 自绘），键盘、表单语义、点 <label> 勾选全是浏览器给的。
 * checked="mixed" 时走原生 indeterminate（读屏读「部分选中」）。
 * 不传 label 时不包 <label>（调用方常常自己用一整行 <label> 包着它，嵌套 label 是无效的）；
 * 传了 label 就是 <label class="ui-check-row">框 + 文字</label>。
 * 尺寸 / 描边粗细由 CSS 变量 --cb-size / --cb-border 决定。
 */
import { useLayoutEffect, useMemo, useRef, type ComponentPropsWithRef, type ReactNode } from "react";
import { cx } from "./cx";
import { mergeRefs } from "./refs";

export type CheckboxProps = Omit<
  ComponentPropsWithRef<"input">,
  "type" | "checked" | "defaultChecked" | "onChange" | "size" | "children"
> & {
  checked: boolean | "mixed";
  onCheckedChange: (checked: boolean) => void;
  /** 跟在框后面的文字；给了就整行可点 */
  label?: ReactNode;
  /** 挂在最外层元素上（有 label 时是 <label>，否则是框外面那层 span） */
  className?: string;
};

export function Checkbox({ checked, onCheckedChange, label, className, ref, ...rest }: CheckboxProps) {
  const inner = useRef<HTMLInputElement | null>(null);
  const merged = useMemo(() => mergeRefs<HTMLInputElement>(ref, inner), [ref]);
  useLayoutEffect(() => {
    if (inner.current) inner.current.indeterminate = checked === "mixed";
  }, [checked]);

  const box = (
    <span className={cx("ui-checkbox", label == null && className)}>
      <input
        {...rest}
        ref={merged}
        type="checkbox"
        className="ui-checkbox-input"
        checked={checked === true}
        onChange={(e) => onCheckedChange(e.currentTarget.checked)}
      />
      <svg className="ui-checkbox-mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path className="ck" d="M4 8.5l2.5 2.5L12 5.5" />
        <path className="mx" d="M4.5 8h7" />
      </svg>
    </span>
  );
  if (label == null) return box;
  return (
    <label className={cx("ui-check-row", className)}>
      {box}
      <span className="ui-check-text">{label}</span>
    </label>
  );
}
