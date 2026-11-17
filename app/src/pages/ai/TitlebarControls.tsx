/**
 * M1 Rail：标题栏里 AI 页的控件（规格 §3.1，拖动区之后、右栏开关之前；F 用 portal 渲染进 Titlebar 的页面插槽 .sh-page-controls，
 * portal 保留 React context，所以这里能直接用 useAiPage() 和 assistant-ui 的 useAuiState）。
 *
 * AI 页标题栏只剩面包屑、这里的 ⋯、右栏开关和窗口按钮：「对话」开关和「新对话」不放标题栏了——「新对话」在会话栏搜索框右边，
 * 会话栏收起时中间区左上角有「对话列表」按钮（都在 ConversationRail.tsx）；AI 页也不显示全局搜索框（Ctrl K 照旧能用）。
 *
 * - [⋯] 本对话（有消息时才出现，图标按钮 28）：重命名 · 置顶 / 取消置顶 · 导出整段对话… · 本对话详情 · 分隔线 · 删除对话。
 *   新对话的第一轮还没落库时（没有 id）只有「本对话详情」可用，其余项置灰。重命名在同一个位置换成一个小输入弹层。
 * - P0 不显示「待确认」。不能有计时器 / 运行文字；不进右上 138px（Titlebar 已经留了 padding）。
 *
 * 导出名 TitlebarControls（无 props）是契约。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Download, Info, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { t, useT } from "../../i18n";
import { useAiPage, useEscapeLayer } from "./context";
import { PopMenu, exportConversationWithToast, useOutsideClose, type PopMenuItem } from "./ConversationRail";
import "./rail.css";

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

/** ⋯ →「重命名」：同一个位置的小弹层，Enter 保存、Esc / 点外面取消 */
function RenamePopover({
  initial,
  anchor,
  onDone,
}: {
  initial: string;
  anchor: HTMLElement | null;
  /** title = null：不改；restoreFocus：焦点回到 ⋯ */
  onDone: (title: string | null, restoreFocus: boolean) => void;
}) {
  useT();
  const fieldId = useId();
  const ref = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEscapeLayer(true, () => doneRef.current(null, true));
  useOutsideClose(() => [ref.current, anchor], () => doneRef.current(null, false));
  useLayoutEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const next = value.trim();
  return (
    <form
      ref={ref}
      className="sh-pop sh-pop-end air-rename-pop"
      role="dialog"
      aria-label={t("重命名")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!next) return;
        onDone(next !== initial.trim() ? next : null, true);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onDone(null, true);
      }}
    >
      <label className="sh-pop-label" htmlFor={fieldId}>
        {t("对话标题")}
      </label>
      <input
        id={fieldId}
        ref={inputRef}
        className="air-field"
        value={value}
        maxLength={200}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setValue(event.currentTarget.value)}
      />
      <div className="air-rename-acts">
        <button type="button" className="sh-btn sh-btn-ghost air-btn-sm" onClick={() => onDone(null, true)}>
          {t("取消")}
        </button>
        <button type="submit" className="sh-btn sh-btn-outline air-btn-sm" disabled={!next}>
          {t("保存")}
        </button>
      </div>
    </form>
  );
}

export const TitlebarControls: FC = () => {
  useT();
  const { layout, conversations: c, toast } = useAiPage();
  // 只在「有没有消息」变化时重渲染（不订阅流式的 AiChatContext）
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const id = c.activeId;
  const showMore = hasMessages || id != null;
  const [open, setOpen] = useState<null | "menu" | "rename">(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  // 换了对话 / ⋯ 不该出现时，收起菜单
  useEffect(() => setOpen(null), [id]);
  useEffect(() => {
    if (!showMore) setOpen(null);
  }, [showMore]);

  const close = (restoreFocus: boolean) => {
    setOpen(null);
    if (restoreFocus) moreRef.current?.focus({ preventScroll: true });
  };

  const pinned = !!c.active?.pinned;
  const noId = id == null;
  const items: PopMenuItem[] = [
    { key: "rename", label: t("重命名"), icon: Pencil, disabled: noId, onSelect: () => setOpen("rename") },
    {
      key: "pin",
      label: pinned ? t("取消置顶") : t("置顶"),
      icon: pinned ? PinOff : Pin,
      disabled: noId,
      onSelect: () => {
        if (id != null) void c.setPinned(id, !pinned);
      },
    },
    {
      key: "export",
      label: t("导出整段对话…"),
      icon: Download,
      disabled: noId,
      onSelect: () => {
        if (id != null) void exportConversationWithToast(c, toast, id);
      },
    },
    { key: "details", label: t("本对话详情"), icon: Info, onSelect: layout.showDetails },
    {
      key: "delete",
      label: t("删除对话"),
      icon: Trash2,
      danger: true,
      separated: true,
      disabled: noId,
      onSelect: () => {
        if (id != null) void c.remove(id);
      },
    },
  ];

  // 空的新对话：标题栏插槽里什么都没有（.sh-page-controls:empty 不占位）
  if (!showMore) return null;
  return (
    <div className="sh-popwrap air-more-wrap">
      <button
        ref={moreRef}
        type="button"
        className={`sh-btn-icon sm air-more${open ? " open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open === "menu"}
        aria-label={t("本对话")}
        title={t("本对话")}
        onClick={() => setOpen(open ? null : "menu")}
      >
        <MoreHorizontal {...ICON} />
      </button>
      {open === "menu" && (
        <PopMenu items={items} label={t("本对话")} anchor={moreRef.current} className="sh-pop-end air-tb-menu" onClose={close} />
      )}
      {open === "rename" && id != null && (
        <RenamePopover
          initial={c.active?.title ?? ""}
          anchor={moreRef.current}
          onDone={(title, restoreFocus) => {
            close(restoreFocus);
            if (title) void c.rename(id, title);
          }}
        />
      )}
    </div>
  );
};
