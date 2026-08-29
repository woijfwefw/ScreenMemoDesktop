/**
 * 数字输入框 —— 由 beUI（beui.dev）的 Input 驱动。
 *
 * ⚠️ 不能直接把原来的 `<input type="number" defaultValue onBlur>` 换成 beUI Input。
 * 原来那些框全是「非受控 + 在 onBlur 里把夹紧后的值写回 e.target.value」：
 *
 *     onBlur={(e) => { const kb = Math.max(50, Number(e.target.value) || 200);
 *                      e.target.value = String(kb);          // ← 直接写 DOM
 *                      saveQuality({ targetSizeKb: kb }); }}
 *
 * beUI Input 内部持有 state，直接写 DOM 不会同步它 —— 结果就是
 * **框里显示 30、实际存了 50**。所以这里改成受控 draft：
 *   输入时只改 draft，onBlur / Enter 提交夹紧值，Escape 回滚。
 * 这套写法照抄 HistoryMaintenance 里本来就正确的那个实现。
 */
import { useEffect, useState } from "react";
import { Input } from "@/components/motion/input";
import { cn } from "@/lib/utils";

export function NumField({
  value,
  onCommit,
  clamp,
  suffix,
  min,
  max,
  step,
  ariaLabel,
  className,
  disabled,
}: {
  value: number;
  /** 收到的是已经夹紧的值 */
  onCommit: (n: number) => void;
  clamp: (raw: number) => number;
  suffix?: string;
  min?: number;
  max?: number;
  step?: number;
  ariaLabel: string;
  className?: string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState(String(value));
  // 外部值变化（比如切换了应用、重新拉了设置）时把草稿同步过来
  useEffect(() => setDraft(String(value)), [value]);

  const commit = () => {
    const next = clamp(Number(draft));
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <span className={cn("beui-scope num-field inline-flex items-center gap-1", className)}>
      <Input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={ariaLabel}
        /* beUI Input 默认 h-11 圆角胶囊，本应用的数字框是紧凑的表单行控件，
           用它自己的 classNames 插槽压回来，而不是在 ui.css 里猜 DOM 层级。 */
        classNames={{
          root: "min-w-0 flex-1 gap-0",
          field: "h-8 rounded-lg border-border bg-transparent",
          input: "px-2 text-right text-[13px] leading-none",
        }}
        value={draft}
        onChange={setDraft}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            setDraft(String(value));
            event.currentTarget.blur();
          }
        }}
      />
      {suffix && <span className="num-field-suffix">{suffix}</span>}
    </span>
  );
}
