/**
 * M1 Rail：会话栏（规格 §4，替换 assistant-ui 的 ThreadList）。
 *
 * - 顶部一行：「搜索对话内容…」（32 高，--r-2；同时搜标题和消息内容，F 负责请求）+ 右边的「新对话」图标按钮
 *   （同高，中性描边，tooltip「新对话 · Ctrl N」；标题栏不再放「对话」「新对话」）。停靠和浮层都是这一行。Ctrl J 聚焦：
 *   F 在 Ctrl J / 打开浮层时把 layout.railSearchFocusSeq +1，这里在它变化时 focus() 并全选；浮层一打开就聚焦。
 *   ↓ 进列表，Enter 打开第一条结果，Esc 先清空搜索词（停靠时再按一次失焦；浮层里冒泡给 F 关浮层）。
 * - 分组 置顶 / 今天 / 昨天 / 更早（按 updatedAt 的本地日期；置顶组按 pinned），分组标题 32 高、--fs-3、muted。
 * - 行 32 高、--r-2；当前对话 --bg-active（中性，不用珊瑚）；第二行只在需要时出现（「草稿 · 来自时间线」）。
 *   当前对话不显示任何运行标记（运行状态只在消息里）。定时任务产生的对话（source = "automation:…"，P2 才有）前面是 calendar-clock。
 * - 悬停 / 键盘聚焦才出现操作：置顶图标、⋯（重命名 / 导出整段对话… / 删除对话）。双击标题或 F2 行内重命名，Delete 删除。
 * - 删除 = conversations.remove(id)：F 软删除并弹「已删除「…」· 撤销」toast（10 秒），这里不再弹。
 * - 「问 AI」带来的新对话草稿（draftKey("new") 带 origin）在「今天」最上面多一行「新对话 · 草稿 · 来自时间线」。
 * - 滚到底 loadMore()；列表没填满时也会接着取。
 * - P0 不显示底部「记得的事 / 定时任务」入口，也没有后台运行转圈。
 *
 * F 负责停靠 / 浮层的容器和宽度（.ai-rail-dock / .ai-rail-overlay），这里撑满父元素；浮层里选完对话 F 会自动收回。
 * RailReopenButton：会话栏没露出来（窗口太窄只能当浮层、给停靠的右栏让位了、或者用 Ctrl J 收起了）时，Ai.tsx 把它放在中间区左上角，
 * 点它 = Ctrl J（露出会话栏并聚焦搜索），保证总有一个看得见的入口。
 *
 * 另外导出给 TitlebarControls 复用的小件：PopMenu（.sh-pop + .sh-cmd-* 菜单）、exportConversationWithToast、快捷键文字。
 * 导出名 ConversationRail 和 props 是契约。
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  CalendarClock,
  Download,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Search,
  SquarePen,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { useAiPage, useEscapeLayer, type ConversationsApi, type ToastApi } from "./context";
import { draftKey, useDrafts, type Draft } from "./drafts";
import type { ConversationSummary, DraftOrigin } from "./types";
import "./rail.css";

export type ConversationRailProps = {
  /** docked = 停靠在 grid 第 1 列；overlay = 盖在中间区左侧的浮层 */
  mode: "docked" | "overlay";
};

/* =====================================================================
   纯函数（rail.test.ts 覆盖）
   ===================================================================== */

export type RailGroupId = "pinned" | "today" | "yesterday" | "earlier";
export type RailGroup = { id: RailGroupId; items: ConversationSummary[] };

const GROUP_ORDER: readonly RailGroupId[] = ["pinned", "today", "yesterday", "earlier"];

/** 本地时区当天 0 点（跨夏令时也对：按日历日算，不是减 24 小时） */
export function startOfLocalDay(ms: number): number {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/**
 * 分组：置顶的只进「置顶」；其余按 updatedAt 的本地日期进 今天 / 昨天 / 更早（时间在未来的也算今天）。
 * 组内按 updatedAt 倒序（同一时刻按 id 倒序）；空组不返回；同一 id 只出现一次。
 */
export function groupConversations(list: readonly ConversationSummary[], now: number): RailGroup[] {
  const today = startOfLocalDay(now);
  const yesterday = startOfLocalDay(today - 1);
  const buckets: Record<RailGroupId, ConversationSummary[]> = { pinned: [], today: [], yesterday: [], earlier: [] };
  const seen = new Set<number>();
  for (const item of list) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const group: RailGroupId = item.pinned
      ? "pinned"
      : item.updatedAt >= today
        ? "today"
        : item.updatedAt >= yesterday
          ? "yesterday"
          : "earlier";
    buckets[group].push(item);
  }
  const byRecent = (a: ConversationSummary, b: ConversationSummary) => b.updatedAt - a.updatedAt || b.id - a.id;
  return GROUP_ORDER.filter((id) => buckets[id].length > 0).map((id) => ({ id, items: buckets[id].sort(byRecent) }));
}

export function groupLabel(id: RailGroupId): string {
  switch (id) {
    case "pinned":
      // 分组标题的「置顶」是 Pinned，菜单里的「置顶」是动作 Pin：用不显示的 {group} 占位符分成两个 key
      return tf("置顶{group}", { group: "" });
    case "today":
      return t("今天");
    case "yesterday":
      return t("昨天");
    default:
      return t("更早");
  }
}

const DRAFT_FROM: Record<DraftOrigin, string> = {
  timeline: "草稿 · 来自时间线",
  dynamics: "草稿 · 来自动态",
  search: "草稿 · 来自搜索",
};

/** 行的第二行草稿标记：带来源的写来源；只有文字的写「草稿」；没有就 null */
export function draftLabel(draft: Draft | null | undefined): string | null {
  if (!draft) return null;
  if (draft.origin) return t(DRAFT_FROM[draft.origin] ?? "草稿");
  return draft.text.trim() ? t("草稿") : null;
}

/**
 * 还没落库的新对话要不要单独列一行「新对话 · 草稿 · …」：
 * - 「问 AI」带来的（有 origin）：总是列出；人就在这个新对话里（activeId == null）时它是当前行；
 * - 自己写了一半就切去别的对话的：列出，点它回来；人还在新对话里时输入框本身就是草稿，不另列；
 * - 正在搜索时不列（它不是搜索结果）。
 */
export function newChatDraftRow(
  drafts: Record<string, Draft>,
  activeId: number | null,
  searching: boolean,
): { draft: Draft; active: boolean } | null {
  if (searching) return null;
  const draft = drafts[draftKey(null)];
  if (!draft) return null;
  if (draft.origin) return { draft, active: activeId == null };
  if (activeId != null && draft.text.trim()) return { draft, active: false };
  return null;
}

/** 定时任务产生的对话（P2 起才会有） */
export const isScheduledSource = (source: string | null | undefined): boolean => !!source && source.startsWith("automation:");

/* =====================================================================
   和 TitlebarControls 共用的小件
   ===================================================================== */

const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent ?? "");
/** 按钮 tooltip / 提示里的快捷键文字：Ctrl N / ⌘N */
export const shortcutLabel = (key: string): string => (IS_MAC ? `⌘${key}` : `Ctrl ${key}`);
/** aria-keyshortcuts 的写法 */
export const ariaShortcut = (key: string): string => (IS_MAC ? `Meta+${key}` : `Control+${key}`);

/** 导出整段对话并按结果弹 toast（取消不弹）。会话栏 ⋯ 和标题栏 ⋯ 共用 */
export async function exportConversationWithToast(conversations: ConversationsApi, toast: ToastApi, id: number): Promise<void> {
  let outcome: Awaited<ReturnType<ConversationsApi["exportConversation"]>>;
  try {
    outcome = await conversations.exportConversation(id);
  } catch (reason) {
    outcome = { status: "failed", error: String((reason as Error)?.message ?? reason) };
  }
  if (outcome.status === "saved") {
    const file = outcome.path?.split(/[\\/]/).filter(Boolean).pop();
    toast.show({ text: file ? tf("已导出：{file}", { file }) : t("已导出整段对话") });
  } else if (outcome.status === "failed") {
    toast.show({ text: tf("导出失败：{e}", { e: outcome.error }), kind: "error" });
  }
}

/** 点外面（mousedown，捕获阶段）就关；refs 里的元素（弹层本身、触发按钮）不算外面 */
export function useOutsideClose(getInside: () => (Node | null | undefined)[], onClose: () => void, enabled = true): void {
  const insideRef = useRef(getInside);
  insideRef.current = getInside;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!enabled) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (insideRef.current().some((node) => node?.contains(target))) return;
      closeRef.current();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [enabled]);
}

export type PopMenuItem = {
  key: string;
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** 在这一项前面画一条分隔线 */
  separated?: boolean;
};

export type PopMenuProps = {
  items: PopMenuItem[];
  /** 菜单的无障碍名 */
  label: string;
  /** 触发按钮：点它不算「点外面」（由按钮自己开合）；fixed 时菜单按它的位置摆 */
  anchor: HTMLElement | null;
  /** true = portal 到 body、position: fixed（会话栏里用，避免被滚动区裁掉）；false = 放在 .sh-popwrap 里（标题栏） */
  fixed?: boolean;
  className?: string;
  /** restoreFocus = 焦点回到触发按钮（Esc / Tab / 键盘选了一项） */
  onClose: (restoreFocus: boolean) => void;
};

/** fixed 菜单：右边和触发按钮对齐，放在它下方；下面放不下就翻到上方；不出窗口 */
function placeFixedMenu(menu: HTMLElement, anchor: HTMLElement) {
  const box = anchor.getBoundingClientRect();
  const gap = 4;
  const margin = 8;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = Math.max(margin, Math.min(box.right - width, window.innerWidth - width - margin));
  let top = box.bottom + gap;
  if (top + height > window.innerHeight - margin && box.top - gap - height >= margin) top = box.top - gap - height;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

/**
 * `.sh-pop` + `.sh-cmd-*` 的动作菜单（规格 §3.1 / §4）。打开即聚焦第一项；↑↓ Home End 移动；Esc / Tab 关并把焦点还给触发按钮；
 * 点外面、缩放窗口（fixed 时还有触发按钮所在的滚动区滚动）就关。用 useEscapeLayer 注册 Esc 层（焦点不在菜单里时 F 的 Esc 也能关它）。
 */
export function PopMenu({ items, label, anchor, fixed = false, className, onClose }: PopMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEscapeLayer(true, () => closeRef.current(true));
  useOutsideClose(() => [ref.current, anchor], () => closeRef.current(false));

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    if (fixed && anchor) placeFixedMenu(menu, anchor);
    menu.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true });
    // 只在打开时摆一次、聚焦一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onResize = () => closeRef.current(false);
    // fixed 菜单只跟着触发按钮所在的滚动区走：那里一滚就关（别处滚动不管，例如回答流式输出时线程自动滚到底）
    const onScroll = (event: Event) => {
      const target = event.target;
      if (anchor && target instanceof Node && target.contains(anchor)) closeRef.current(false);
    };
    window.addEventListener("resize", onResize);
    if (fixed) document.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      if (fixed) document.removeEventListener("scroll", onScroll, true);
    };
  }, [fixed, anchor]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const entries = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case "ArrowDown":
        entries[(index + 1) % entries.length]?.focus();
        break;
      case "ArrowUp":
        entries[(index - 1 + entries.length) % entries.length]?.focus();
        break;
      case "Home":
        entries[0]?.focus();
        break;
      case "End":
        entries[entries.length - 1]?.focus();
        break;
      case "Escape":
      case "Tab":
        closeRef.current(true);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const menu = (
    <div
      ref={ref}
      className={`sh-pop air-menu${fixed ? " air-menu-fixed" : ""}${className ? ` ${className}` : ""}`}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      <div className="sh-cmd-list" role="none">
        {items.map((item) => (
          <Fragment key={item.key}>
            {item.separated && <div className="sh-cmd-sep" role="separator" />}
            <button
              type="button"
              role="menuitem"
              className={`sh-cmd-item${item.danger ? " air-danger" : ""}`}
              aria-disabled={item.disabled || undefined}
              onClick={(event) => {
                if (item.disabled) return;
                // 键盘选的（Enter / 空格：detail = 0）把焦点还给触发按钮，免得焦点掉到 body 上
                closeRef.current(event.detail === 0);
                item.onSelect();
              }}
            >
              <item.icon size={16} strokeWidth={1.75} aria-hidden className="sh-cmd-ic" />
              <span className="sh-cmd-name">{item.label}</span>
            </button>
          </Fragment>
        ))}
      </div>
    </div>
  );
  return fixed ? createPortal(menu, document.body) : menu;
}

/* =====================================================================
   会话栏
   ===================================================================== */

const ROW_ICON = { size: 14, strokeWidth: 1.75, "aria-hidden": true } as const;
const ACT_ICON = { size: 14, strokeWidth: 1.75, "aria-hidden": true } as const;
/** 搜索词停这么久再查（按内容搜是 LIKE，不要每个键都打一次库）；清空立即生效 */
const SEARCH_DEBOUNCE_MS = 180;
/** 离底部不到这么多就取下一页 */
const LOAD_MORE_THRESHOLD = 96;

/** 「今天 / 昨天」的分界：过了午夜自己刷新一次 */
function useDayStamp(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const next = new Date(now);
    next.setHours(24, 0, 1, 0);
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(1_000, next.getTime() - Date.now()));
    return () => window.clearTimeout(timer);
  }, [now]);
  return now;
}

/** 行内重命名：Enter 保存、Esc 取消、失焦保存；空标题 / 没改 = 不保存 */
function RenameField({ initial, onDone }: { initial: string; onDone: (title: string | null, viaKeyboard: boolean) => void }) {
  useT();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean, viaKeyboard: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const next = value.trim();
    onDone(save && next && next !== initial.trim() ? next : null, viaKeyboard);
  };
  return (
    <input
      ref={ref}
      className="air-rename"
      value={value}
      maxLength={200}
      spellCheck={false}
      autoComplete="off"
      aria-label={t("对话标题")}
      onChange={(event) => setValue(event.currentTarget.value)}
      onBlur={() => finish(true, false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" || event.key === "Escape") {
          // 自己处理，不冒泡给 F（Esc 会关掉会话栏浮层）和 App
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === "Enter", true);
        }
      }}
    />
  );
}

export const ConversationRail: FC<ConversationRailProps> = ({ mode }) => {
  useT();
  const { conversations: c, layout, toast } = useAiPage();
  const drafts = useDrafts();
  const now = useDayStamp();
  const baseId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  /* ---------- 搜索：输入框即时显示，停一下再交给 F 去查 ---------- */
  const { setQuery } = c;
  const [text, setText] = useState(c.query);
  const sentQuery = useRef(c.query);
  useEffect(() => {
    // F 那边的搜索词变了（不是这里发出去的）：跟上
    if (c.query === sentQuery.current) return;
    sentQuery.current = c.query;
    setText(c.query);
  }, [c.query]);
  useEffect(() => {
    if (text === sentQuery.current) return;
    const timer = window.setTimeout(
      () => {
        sentQuery.current = text;
        setQuery(text);
      },
      text.trim() ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [text, setQuery]);
  const flushQuery = () => {
    if (text === sentQuery.current) return false;
    sentQuery.current = text;
    setQuery(text);
    return true;
  };
  const searching = c.query.trim() !== "" || text.trim() !== "";
  const pendingQuery = text.trim() !== c.query.trim();

  /* ---------- Ctrl J / 打开浮层：聚焦搜索框（停靠时只在序号变化时；浮层一挂上就聚焦） ---------- */
  const seenFocusSeq = useRef(mode === "overlay" ? -1 : layout.railSearchFocusSeq);
  useEffect(() => {
    if (layout.railSearchFocusSeq === seenFocusSeq.current) return;
    seenFocusSeq.current = layout.railSearchFocusSeq;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [layout.railSearchFocusSeq]);

  /* ---------- 行内重命名 / 行菜单 ---------- */
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [menuFor, setMenuFor] = useState<{ id: number; anchor: HTMLElement } | null>(null);
  useEffect(() => {
    // 行没了（删了、搜索换了结果）：收起它的菜单 / 重命名框
    const ids = new Set(c.list.map((item) => item.id));
    if (menuFor && !ids.has(menuFor.id)) setMenuFor(null);
    if (renamingId != null && !ids.has(renamingId)) setRenamingId(null);
  }, [c.list, menuFor, renamingId]);

  const rowButtons = () => [...(listRef.current?.querySelectorAll<HTMLElement>(".air-row-main") ?? [])];
  const focusRow = (id: number) => {
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`.air-row-main[data-id="${id}"]`)?.focus({ preventScroll: true }));
  };

  /* ---------- 分页：滚到底（或列表没填满）就取下一页 ---------- */
  const { hasMore, loading, loadMore } = c;
  const maybeLoadMore = useCallback(() => {
    const list = listRef.current;
    if (!list || !hasMore || loading) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight < LOAD_MORE_THRESHOLD) loadMore();
  }, [hasMore, loading, loadMore]);
  useEffect(() => {
    maybeLoadMore();
  }, [maybeLoadMore, c.list.length]);

  /* ---------- 键盘 ---------- */
  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      const first = rowButtons()[0];
      if (first) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      // 结果还没跟上输入：先查；已经是这次的结果：打开第一条
      if (flushQuery() || !text.trim()) return;
      rowButtons()[0]?.click();
      return;
    }
    if (event.key === "Escape") {
      if (text) {
        event.preventDefault();
        event.stopPropagation();
        setText("");
        return;
      }
      if (mode === "docked") {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.blur();
      }
      // 浮层：冒泡给 F，关掉浮层
    }
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (!target.classList?.contains("air-row-main")) return;
    const entries = rowButtons();
    const index = entries.indexOf(target);
    const id = Number(target.dataset.id);
    const isConversation = Number.isFinite(id);
    switch (event.key) {
      case "ArrowDown":
        entries[index + 1]?.focus();
        break;
      case "ArrowUp":
        if (index <= 0) inputRef.current?.focus();
        else entries[index - 1]?.focus();
        break;
      case "Home":
        entries[0]?.focus();
        break;
      case "End":
        entries[entries.length - 1]?.focus();
        break;
      case "F2":
        if (!isConversation) return;
        setRenamingId(id);
        break;
      case "Delete": {
        if (!isConversation) return;
        const next = entries[index + 1] ?? entries[index - 1];
        void c.remove(id);
        next?.focus();
        break;
      }
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  /* ---------- 行 ---------- */
  const renderRow = (conv: ConversationSummary): ReactNode => {
    const active = conv.id === c.activeId;
    if (renamingId === conv.id) {
      return (
        <li key={conv.id} className={`air-row is-renaming${active ? " on" : ""}`}>
          <RenameField
            initial={conv.title}
            onDone={(title, viaKeyboard) => {
              setRenamingId(null);
              if (title) void c.rename(conv.id, title);
              if (viaKeyboard) focusRow(conv.id);
            }}
          />
        </li>
      );
    }
    const title = conv.title.trim() || t("新对话");
    // 当前对话的草稿就在输入框里，不另外标
    const subtitle = active ? null : draftLabel(drafts[draftKey(conv.id)]);
    const pinned = !!conv.pinned;
    const menuOpen = menuFor?.id === conv.id;
    return (
      <li key={conv.id} className={`air-row${active ? " on" : ""}${menuOpen ? " menu-open" : ""}`}>
        <button
          type="button"
          className="air-row-main"
          data-id={conv.id}
          aria-current={active ? "page" : undefined}
          title={title}
          onClick={(event) => {
            // 双击的第二下不再切一次（切换是异步的，连着切两次会把草稿存乱）；双击 = 重命名
            if (event.detail > 1) return;
            void c.select(conv.id);
          }}
          onDoubleClick={() => setRenamingId(conv.id)}
        >
          {isScheduledSource(conv.source) && <CalendarClock {...ROW_ICON} className="air-row-ic" />}
          <span className="air-row-tx">
            <span className="air-row-t">{title}</span>
            {subtitle && <span className="air-row-s">{subtitle}</span>}
          </span>
        </button>
        <span className="air-row-acts">
          <button
            type="button"
            className="air-act"
            aria-label={pinned ? t("取消置顶") : t("置顶")}
            title={pinned ? t("取消置顶") : t("置顶")}
            onClick={() => void c.setPinned(conv.id, !pinned)}
          >
            {pinned ? <PinOff {...ACT_ICON} /> : <Pin {...ACT_ICON} />}
          </button>
          <button
            type="button"
            className={`air-act${menuOpen ? " open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("更多")}
            title={t("更多")}
            onClick={(event) => {
              const anchor = event.currentTarget;
              setMenuFor(menuOpen ? null : { id: conv.id, anchor });
            }}
          >
            <MoreHorizontal {...ACT_ICON} />
          </button>
        </span>
      </li>
    );
  };

  const newRow = newChatDraftRow(drafts, c.activeId, searching);
  const newRowNode = newRow && (
    <li key="new" className={`air-row${newRow.active ? " on" : ""}`}>
      <button
        type="button"
        className="air-row-main"
        data-id="new"
        aria-current={newRow.active ? "page" : undefined}
        onClick={() => {
          if (newRow.active) layout.closeRailOverlay();
          else void c.newChat();
        }}
      >
        <SquarePen {...ROW_ICON} className="air-row-ic" />
        <span className="air-row-tx">
          <span className="air-row-t">{t("新对话")}</span>
          <span className="air-row-s">{draftLabel(newRow.draft)}</span>
        </span>
      </button>
    </li>
  );

  const groups = useMemo(() => groupConversations(c.list, now), [c.list, now]);
  const sections: { id: RailGroupId; rows: ReactNode[] }[] = groups.map((group) => ({
    id: group.id,
    rows: group.items.map(renderRow),
  }));
  if (newRowNode) {
    // 「新对话 · 草稿」放在「今天」最上面（没有「今天」组就在置顶后面补一个）
    let today = sections.find((section) => section.id === "today");
    if (!today) {
      today = { id: "today", rows: [] };
      const at = sections.findIndex((section) => section.id !== "pinned");
      sections.splice(at < 0 ? sections.length : at, 0, today);
    }
    today.rows.unshift(newRowNode);
  }
  const noMatch = searching && !pendingQuery && !c.loading && sections.length === 0;

  const menuConv = menuFor ? c.list.find((item) => item.id === menuFor.id) : undefined;

  return (
    <nav className="air-rail" data-mode={mode} aria-label={t("对话")}>
      <div className="air-top">
        <label className="air-search">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <input
            ref={inputRef}
            type="text"
            value={text}
            placeholder={t("搜索对话内容…")}
            aria-label={t("搜索对话内容…")}
            aria-keyshortcuts={ariaShortcut("J")}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setText(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
          />
          {text && (
            <button
              type="button"
              className="air-search-x"
              aria-label={t("清空搜索")}
              title={t("清空搜索")}
              onClick={() => {
                setText("");
                inputRef.current?.focus();
              }}
            >
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          )}
        </label>
        <button
          type="button"
          className="air-new"
          aria-label={t("新对话")}
          aria-keyshortcuts={ariaShortcut("N")}
          title={`${t("新对话")} · ${shortcutLabel("N")}`}
          onClick={() => void c.newChat()}
        >
          <SquarePen size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      <div className="air-list" ref={listRef} onScroll={maybeLoadMore} onKeyDown={onListKeyDown}>
        {sections.map((section) => {
          const headingId = `${baseId}-${section.id}`;
          return (
            <section key={section.id} className="air-group" aria-labelledby={headingId}>
              <h2 className="air-grp" id={headingId}>
                {groupLabel(section.id)}
              </h2>
              <ul className="air-rows">{section.rows}</ul>
            </section>
          );
        })}
        {noMatch && <p className="air-empty">{t("没有匹配的对话")}</p>}
        {c.loading && (
          <div role="status" className="air-loading">
            {t("正在加载…")}
          </div>
        )}
      </div>
      {menuFor && menuConv && (
        <PopMenu
          fixed
          anchor={menuFor.anchor}
          label={t("更多")}
          className="air-row-menu"
          onClose={(restoreFocus) => {
            setMenuFor(null);
            if (restoreFocus && menuFor.anchor.isConnected) menuFor.anchor.focus({ preventScroll: true });
          }}
          items={[
            { key: "rename", label: t("重命名"), icon: Pencil, onSelect: () => setRenamingId(menuConv.id) },
            {
              key: "export",
              label: t("导出整段对话…"),
              icon: Download,
              onSelect: () => void exportConversationWithToast(c, toast, menuConv.id),
            },
            { key: "delete", label: t("删除对话"), icon: Trash2, danger: true, separated: true, onSelect: () => void c.remove(menuConv.id) },
          ]}
        />
      )}
    </nav>
  );
};

/**
 * 会话栏没露出来时（railMode = hidden：窗口窄到会话栏 + 480 的中间区都放不下，右栏停靠着、再放会话栏中间区就不到 560，
 * 或者用 Ctrl J 收起了），
 * 中间区左上角的小图标按钮：点它和按 Ctrl J 一样——放得下就停靠回来，放不下就盖出浮层，并聚焦搜索框。
 */
export const RailReopenButton: FC = () => {
  useT();
  const { layout } = useAiPage();
  const label = `${t("对话列表")} · ${shortcutLabel("J")}`;
  return (
    <button
      type="button"
      className="air-reopen"
      aria-label={t("对话列表")}
      aria-keyshortcuts={ariaShortcut("J")}
      title={label}
      onClick={layout.focusRailSearch}
    >
      <MessagesSquare size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
};
