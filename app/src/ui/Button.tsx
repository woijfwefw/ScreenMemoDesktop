/**
 * 全站按钮 —— 由 beUI（beui.dev）的 Button 驱动。
 *
 * 换过来拿到的是：按压缩放、点击涟漪、统一的 focus ring 与 disabled 处理。
 *
 * 两处刻意不跟组件走：
 *
 * 1. 几何尺度。beUI 的 size 全是 `rounded-full` 胶囊（sm/md/lg 分别 h-8/h-10/h-12），
 *    而本应用照 AppKit 用 `--r-3`(8px) 圆角、`--ctl-lg`(32px) 高。这是 theme.css
 *    里定死的控件档位，胶囊会把整个界面的性格改掉。所以尺寸走下面的 .btn-native。
 *
 * 2. `.btn` 这个类名保留。它已经不带皮肤了，纯粹是布局钩子 —— 各页面有
 *    `.dy-toolbar .btn { white-space: nowrap }`、`.st-row > .btn { margin-left: auto }`
 *    这类规则靠它命中，删了会散架。
 *
 * 颜色不用另配：beui.css 已经把 shadcn 的 primary/card/border 桥接到我们的 token，
 * 所以 variant="secondary" 出来就是原来 .btn 的奶油底 + 发丝描边。
 */
import type { ComponentProps, ReactNode } from "react";
import { Button as BeButton } from "@/components/motion/button";
import { cn } from "@/lib/utils";

type BeButtonProps = ComponentProps<typeof BeButton>;

export function Button({
  variant = "secondary",
  size = "md",
  className,
  children,
  ...rest
}: Omit<BeButtonProps, "variant" | "size"> & {
  variant?: "primary" | "secondary" | "ghost" | "outline" | "danger";
  size?: "sm" | "md" | "icon";
  children?: ReactNode;
}) {
  const danger = variant === "danger";
  return (
    <BeButton
      {...rest}
      variant={danger ? "outline" : variant}
      size={size === "icon" ? "icon" : size}
      className={cn(
        "beui-scope btn btn-native",
        size === "sm" && "btn-native-sm",
        danger && "btn-native-danger",
        className,
      )}
    >
      {children}
    </BeButton>
  );
}
