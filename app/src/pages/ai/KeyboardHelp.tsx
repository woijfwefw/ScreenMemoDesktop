/**
 * 键盘帮助弹层（规格 §10 / 附录 A.9）：AI 页上焦点不在输入框里时按 `?` 打开，Esc / 点外面 / 再按 `?` 关。
 * 只列 P0 已有的快捷键（Alt 2「记得的事」是 P1，不写）。空态正文里不放快捷键提示，tooltip 和这里写全。
 * AI 页标题栏没有「对话」开关和搜索框了：Ctrl J 连按一次收起会话栏、Ctrl K 去时间线搜索，都写在这里。
 */
import { useEffect, useRef, type FC } from "react";
import { X } from "lucide-react";
import { t, useT } from "../../i18n";
import { useEscapeLayer } from "./context";

const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent ?? "");
const mod = IS_MAC ? "⌘" : "Ctrl";
const alt = IS_MAC ? "⌥" : "Alt";

/** 键 → 作用（作用是中文 key，渲染时 t()） */
const ROWS: { keys: string[]; label: string }[] = [
  { keys: [mod, "N"], label: "新对话" },
  { keys: [mod, "J"], label: "找对话（再按一次收起）" },
  { keys: [mod, "K"], label: "搜索屏幕记忆" },
  { keys: [mod, alt, "B"], label: "右栏" },
  { keys: [alt, "1"], label: "右栏 · 来源" },
  { keys: [mod, "Shift", "↑", "↓"], label: "上一条 / 下一条回答" },
  { keys: ["/"], label: "快捷任务" },
  { keys: ["@"], label: "范围" },
];

export const KeyboardHelp: FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  useT();
  const ref = useRef<HTMLDivElement>(null);
  useEscapeLayer(open, onClose);

  useEffect(() => {
    if (!open) return;
    ref.current?.focus();
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div ref={ref} className="sh-pop ai-keys" role="dialog" aria-modal="false" aria-labelledby="ai-keys-title" tabIndex={-1}>
      <div className="ai-keys-head">
        <span id="ai-keys-title">{t("键盘快捷键")}</span>
        <button type="button" className="ai-keys-close" aria-label={t("关闭")} title={t("关闭")} onClick={onClose}>
          <X size={14} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      <dl className="ai-keys-list">
        {ROWS.map((row) => (
          <div className="ai-keys-row" key={row.label}>
            <dt>
              {row.keys.map((key) => (
                <kbd className="kbd" key={key}>
                  {key}
                </kbd>
              ))}
            </dt>
            <dd>{t(row.label)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
};
