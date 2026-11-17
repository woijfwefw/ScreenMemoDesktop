/**
 * 对话框式弹层（非模态）：
 *   <Popover open onOpenChange side align sideOffset>
 *     <PopoverTrigger><button …/></PopoverTrigger>
 *     <PopoverContent className ariaLabel|labelledBy>…</PopoverContent>
 *   </Popover>
 *
 * - 面板只在打开时挂载，进顶层（popover="manual"），传送到 layerHost(触发器)；贴着触发器摆，空间不够自动翻面。
 * - 收起：Esc（先让内部的 onKeyDown 处理，没被 preventDefault 才收）、点到外面、
 *   从最后一个可聚焦元素 Tab 出去（或从第一个 Shift+Tab）。
 * - 弹层自己收起（Esc / Tab 出去 / 点到外面 / 触发器看不见了）前，焦点在面板里就先 blur：这时还在普通的事件回调里，
 *   面板里正在编辑的数字框照常收到 onBlur、提交；随后焦点回到触发器。点到外面收起时不挪焦点（点击照常把焦点交给点到的东西）。
 *   焦点早就 Tab 到面板外面去了（弹层开着没收，比如键盘移到列表里的卡片上）时按 Esc 收起，焦点留在原处，不被拽回触发器。
 * - 调用方自己 onOpenChange(false)、或者父组件整个卸掉（比如 Ctrl+K 切走了页面）：面板卸载发生在 React 的提交阶段，
 *   那时 React 不派发事件，blur 了 onBlur 也收不到 —— 数字框靠自己卸载时补提交（NumField），不靠这里。
 *   这里只负责：焦点在面板里 → 交回触发器。
 * - 打开时不自动把焦点挪进面板；要的话传 initialFocus（普通 .focus()，焦点环由 focusPolicy 决定）。
 */
import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type KeyboardEventHandler,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cx } from "./cx";
import { layerHost, useAnchoredPanel } from "./floating";
import { useDismissableLayer } from "./layers";
import { mergeRefs } from "./refs";

type PopoverCtx = {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  contentId: string;
  side: "top" | "bottom";
  align: "start" | "center" | "end";
  sideOffset: number;
};
const Ctx = createContext<PopoverCtx | null>(null);
function usePopover(name: string): PopoverCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error(`<${name}> must be inside <Popover>`);
  return ctx;
}

export type PopoverProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 默认 "bottom"；放不下时自动翻到另一侧 */
  side?: "top" | "bottom";
  /** 默认 "start" */
  align?: "start" | "center" | "end";
  /** 面板与触发器的间距，默认 6 */
  sideOffset?: number;
  children: ReactNode;
};

export function Popover({ open, onOpenChange, side = "bottom", align = "start", sideOffset = 6, children }: PopoverProps) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const contentId = useId();
  const changeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    changeRef.current = onOpenChange;
  });
  const setOpen = useCallback((next: boolean) => changeRef.current(next), []);
  const value = useMemo<PopoverCtx>(
    () => ({ open, setOpen, triggerRef, panelRef, contentId, side, align, sideOffset }),
    [open, setOpen, contentId, side, align, sideOffset],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

type TriggerChildProps = {
  ref?: Ref<HTMLElement>;
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  "aria-haspopup"?: "dialog";
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
  "data-state"?: "open" | "closed";
};

/**
 * 克隆唯一的子元素：合并 ref，补 aria-haspopup / aria-expanded / aria-controls / data-state，点击切换开合。
 * 焦点还在触发器上时按 Esc 也在这里收起（抢在外层对话框之类自己的 Esc 处理之前）。
 */
export function PopoverTrigger({ children }: { children: ReactElement }) {
  const ctx = usePopover("PopoverTrigger");
  const child = children as ReactElement<TriggerChildProps>;
  const childRef = child.props.ref;
  const ref = useMemo(() => mergeRefs<HTMLElement>(childRef, ctx.triggerRef), [childRef, ctx.triggerRef]);
  return cloneElement(child, {
    ref,
    "aria-haspopup": "dialog",
    "aria-expanded": ctx.open,
    "aria-controls": ctx.open ? ctx.contentId : undefined,
    "data-state": ctx.open ? "open" : "closed",
    onClick: (e: MouseEvent<HTMLElement>) => {
      child.props.onClick?.(e);
      if (!e.defaultPrevented) ctx.setOpen(!ctx.open);
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      child.props.onKeyDown?.(e);
      if (!ctx.open || e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      ctx.setOpen(false);
    },
  });
}

export type PopoverContentProps = {
  className?: string;
  ariaLabel?: string;
  labelledBy?: string;
  /** 面板最高多少（还会受可用空间限制） */
  maxHeight?: number;
  /** 打开后聚焦这个元素 */
  initialFocus?: RefObject<HTMLElement | null>;
  /** 先于弹层自己的 Esc / Tab 处理执行；preventDefault 后弹层就不再处理这次按键 */
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
};

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
}

/**
 * 焦点在面板里就先 blur，返回是否真的在里面。
 * 在普通事件回调里调用时，数字框之类会按 onBlur 提交；在 React 提交阶段（卸载清理）里调用时 React 不派发这个 blur。
 */
function blurInside(panel: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!panel || !(active instanceof HTMLElement) || !panel.contains(active)) return false;
  active.blur();
  return true;
}

/**
 * 面板节点的回调 ref：挂上时写进 panelRef；摘下时（React 19 的 ref 清理函数）焦点还在面板里就交回触发器。
 * 用 ref 清理而不用子组件的 layout effect：子组件的 layout effect 跑在父级 div 的 ref 挂上之前（拿不到面板），
 * 卸载时 ref 又先于子组件的清理被摘掉；而 ref 清理跑在面板节点从文档里摘掉之前，这时焦点还在面板里、看得出来。
 * 这里的 blur 发生在 React 提交阶段，React 不会把它派发给 onBlur：没提交的数字框输入由 NumField 自己卸载时提交。
 */
function usePanelRef(panelRef: RefObject<HTMLDivElement | null>, triggerRef: RefObject<HTMLElement | null>) {
  return useCallback(
    (el: HTMLDivElement | null) => {
      panelRef.current = el;
      if (!el) return;
      return () => {
        panelRef.current = null;
        if (blurInside(el)) triggerRef.current?.focus();
      };
    },
    [panelRef, triggerRef],
  );
}

export function PopoverContent({ className, ariaLabel, labelledBy, maxHeight, initialFocus, onKeyDown, children }: PopoverContentProps) {
  const ctx = usePopover("PopoverContent");
  const { open, panelRef, triggerRef, setOpen } = ctx;
  const panelCallbackRef = usePanelRef(panelRef, triggerRef);
  // 打开那一刻触发器已经挂好了；在模态对话框里就传送进那个对话框
  const host = open ? layerHost(triggerRef.current) : null;

  const close = useCallback(
    (reason: "escape" | "outside" | "tab") => {
      const active = document.activeElement;
      // 焦点没落在任何东西上（点了面板里不可聚焦的地方）也算在面板里：收起后交回触发器
      const nowhere = !active || active === document.body;
      const inside = blurInside(panelRef.current);
      setOpen(false);
      if (reason !== "outside" && (inside || nowhere)) triggerRef.current?.focus();
    },
    [panelRef, setOpen, triggerRef],
  );

  useAnchoredPanel({
    open: open && !!host,
    anchor: triggerRef,
    panel: panelRef,
    side: ctx.side,
    align: ctx.align,
    offset: ctx.sideOffset,
    maxHeight,
    onAnchorHidden: () => close("outside"),
  });
  useDismissableLayer({
    open,
    onDismiss: (reason) => close(reason),
    refs: [triggerRef, panelRef],
    host: () => (host && host !== document.body ? host : null),
  });

  useLayoutEffect(() => {
    if (open) initialFocus?.current?.focus();
  }, [open, initialFocus]);

  if (!open || !host) return null;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close("escape");
      return;
    }
    if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const panel = panelRef.current;
      if (!panel) return;
      const items = focusables(panel);
      const active = document.activeElement;
      if (items.length === 0) return;
      const edge = e.shiftKey ? items[0] : items[items.length - 1];
      if (active === edge) {
        e.preventDefault();
        close("tab");
      }
    }
  };

  return createPortal(
    <div
      ref={panelCallbackRef}
      popover="manual"
      role="dialog"
      id={ctx.contentId}
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      className={cx("ui-pop", className)}
      onKeyDown={handleKeyDown}
    >
      <div className="ui-pop-body">
        {children}
      </div>
    </div>,
    host,
  );
}
