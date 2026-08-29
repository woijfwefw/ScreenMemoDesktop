/**
 * 全站开关 —— 由 beUI（beui.dev）的 Switch 驱动。
 *
 * 原来是 `<label class="sw"><input type=checkbox><i/></label>` 的纯 CSS 开关：
 * 能用，但没有 role="switch"，屏幕阅读器读成普通复选框，也没有按压反馈。
 * 换过来后 role/aria-checked、键盘、旋钮弹簧、禁用态抖动都是 beUI 的。
 *
 * 尺寸仍按 theme.css 里那条「原生固定尺寸豁免」：开关 38×22、旋钮 16
 * （beUI 默认是 48×28 / 20）。这是本应用照抄 AppKit 的既定决定，
 * 不跟着组件走 —— 只覆盖尺寸，动效与 a11y 一律不动。见 ui.css 的 .sw-native。
 */
import { Switch as BeSwitch } from "@/components/motion/switch";
import { cn } from "@/lib/utils";

export function Switch({
  checked,
  onChange,
  disabled,
  ariaLabel,
  title,
  size = "md",
  className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  size?: "md" | "sm";
  className?: string;
}) {
  return (
    // 外层保留 .sw 这个类名：它已经没有皮肤了，纯粹是布局钩子 ——
    // ui.css 里 `.st-row > .sw { margin-left: auto }` 这类规则还靠它命中。
    <span title={title} className={cn("sw beui-scope inline-flex", className)}>
      <BeSwitch
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        ariaLabel={ariaLabel ?? title}
        className={cn("sw-native", size === "sm" && "sw-native-sm")}
      />
    </span>
  );
}
