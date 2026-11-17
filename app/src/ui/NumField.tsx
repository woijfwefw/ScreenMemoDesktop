/**
 * 数字输入框（套件 Input + type=number，数字右对齐，单位在框外）。
 *
 * 受控草稿：输入时只改草稿；失焦 / Enter（Enter 会让它失焦）提交夹紧后的值，值真的变了才调 onCommit；
 * Esc 回滚并失焦，而且**不拦截**这次按键 —— 放在弹层里时一次 Esc 既回滚又收起弹层。
 *
 * 提交读的是失焦那一刻 <input> 里的实际文字，回滚用 reverting 标记：
 * Esc 里先 setDraft 再 blur()，blur 是同步触发的，那时组件还没重渲染，
 * 闭包里的草稿还是刚敲的值 —— 照旧按草稿提交就成了「按 Esc 反而保存」。
 *
 * 卸载时还有没提交的改动（敲了字、还没失焦）就在卸载时提交：
 * 调用方 / 父组件把框卸掉（比如弹层里正在输入时按 Ctrl+K 切走了页面）发生在 React 的提交阶段，
 * 那时 React 不派发任何事件 —— 原生 blur 照样触发，onBlur 却收不到，只靠失焦提交会把输入丢掉。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "./cx";
import { Input } from "./Input";

type EditorDeps = {
  /** 每次调用时取最新的 value / clamp / onCommit */
  get: () => { value: number; clamp: (raw: number) => number; onCommit: (n: number) => void };
  setDraft: (draft: string) => void;
};

/** NumField 的按键 / 输入 / 失焦 / 卸载逻辑（不依赖 React，NumField 的测试直接驱动它） */
export function createNumFieldEditor({ get, setDraft }: EditorDeps) {
  let reverting = false;
  /** 敲过字、还没提交 / 回滚：只有这时卸载才需要补提交（失焦已经提交过的不再提交第二遍） */
  let dirty = false;
  return {
    change(raw: string) {
      dirty = true;
      setDraft(raw);
    },
    keyDown(key: string, input: { blur(): void }) {
      if (key === "Enter") input.blur();
      else if (key === "Escape") {
        reverting = true;
        setDraft(String(get().value));
        input.blur();
      }
    },
    /** raw = 失焦时框里的实际文字 */
    blur(raw: string) {
      const { value, clamp, onCommit } = get();
      dirty = false;
      if (reverting) {
        reverting = false;
        setDraft(String(value));
        return;
      }
      const next = clamp(Number(raw));
      setDraft(String(next));
      if (next !== value) onCommit(next);
    },
    /** 卸载：raw = 框里的实际文字。没改过 / 正在回滚就什么都不做；不再 setDraft（组件已经没了） */
    unmount(raw: string) {
      const pending = dirty && !reverting;
      dirty = false;
      reverting = false;
      if (!pending) return;
      const { value, clamp, onCommit } = get();
      const next = clamp(Number(raw));
      if (next !== value) onCommit(next);
    },
  };
}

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

  const latest = useRef({ value, clamp, onCommit });
  useLayoutEffect(() => {
    latest.current = { value, clamp, onCommit };
  });
  const editor = useMemo(() => createNumFieldEditor({ get: () => latest.current, setDraft }), []);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 卸载时补提交：清理函数是普通函数调用，不经过 React 的事件系统（见文件头）
  useLayoutEffect(() => {
    const input = inputRef.current;
    return () => {
      if (input) editor.unmount(input.value);
    };
  }, [editor]);

  return (
    <Input
      ref={inputRef}
      className={cx("num-field", className)}
      type="number"
      inputMode="numeric"
      align="end"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      aria-label={ariaLabel}
      suffix={suffix}
      value={draft}
      onChange={(e) => editor.change(e.currentTarget.value)}
      onBlur={(e) => editor.blur(e.currentTarget.value)}
      onKeyDown={(e) => editor.keyDown(e.key, e.currentTarget)}
    />
  );
}
