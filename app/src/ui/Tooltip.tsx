/**
 * 悬停 / 键盘聚焦提示。
 *
 * - 挂载后提示元素一直渲染在 layerHost 里（popover="manual"，平时藏着），所以 aria-describedby 总能解析到；
 * - 鼠标悬停 delay 毫秒后出现（触屏不出现）；键盘聚焦（:focus-visible）立刻出现，鼠标点进去不出现；
 * - 指针离开、失焦、按下、任何滚动、Esc 都收起（Esc 不吃掉，照常交给后面的处理）；
 * - 键盘聚焦弹出的提示，焦点环被焦点策略静默收掉时（FOCUS_RING_EVENT，比如指针模式下 showModal 自动聚焦了
 *   对话框里的按钮：先带环聚焦、随即去环，期间的 blur / focus 被吞掉）也收起，不然提示会一直挂着；
 * - pointer-events:none，永远不可聚焦；目标上别再写 title，否则会出两个提示。
 */
import {
  cloneElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefCallback,
} from "react";
import { createPortal } from "react-dom";
import { FOCUS_RING_EVENT } from "../focusRingEvent";
import { cx } from "./cx";
import { layerHost, useAnchoredPanel } from "./floating";
import { mergeRefs } from "./refs";

export type TooltipProps = {
  content: ReactNode;
  children: ReactElement;
  side?: "top" | "bottom";
  /** 挂在提示根元素上的类名（比如 "aui-attachment-tooltip"，隐私遮挡靠它命中） */
  className?: string;
  /** 悬停多久出现，默认 400ms */
  delay?: number;
  /** 把提示当作目标的描述（aria-describedby）；提示文字和目标的名字相同时传 false，免得读两遍 */
  describe?: boolean;
};

type ChildProps = {
  ref?: Ref<HTMLElement>;
  onPointerEnter?: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (e: PointerEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  "aria-describedby"?: string;
};

export function Tooltip({ content, children, side = "top", className, delay = 400, describe = true }: TooltipProps) {
  const id = useId();
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef(0);
  /** 按下之后到指针离开之前不再弹出（点按钮时别冒提示） */
  const suppressed = useRef(false);
  /** 这次是键盘聚焦（:focus-visible）弹出来的：焦点环没了就该收起 */
  const byFocus = useRef(false);

  // 挂载后才知道锚点在不在模态对话框里
  useLayoutEffect(() => {
    setHost(layerHost(anchorRef.current));
  }, []);

  const clear = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = 0;
  };
  const hide = () => {
    clear();
    byFocus.current = false;
    setOpen(false);
  };
  useEffect(() => clear, []);

  // 焦点策略静默去掉锚点的焦点环（不派发 blur）：键盘聚焦弹出的提示跟着收起。
  // 挂在锚点的回调 ref 上：对话框在自己（父组件）的 layout effect 里 showModal、自动聚焦里面的按钮，
  // 那时子孙的 ref 已经挂好、这里已经在听了；锚点元素换了也跟着换。
  const ringRef = useMemo<RefCallback<HTMLElement>>(() => {
    let node: HTMLElement | null = null;
    const onRing = () => {
      if (!byFocus.current || !node || node.matches(":focus-visible")) return;
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = 0;
      byFocus.current = false;
      setOpen(false);
    };
    return (el) => {
      node?.removeEventListener(FOCUS_RING_EVENT, onRing);
      node = el;
      node?.addEventListener(FOCUS_RING_EVENT, onRing);
    };
  }, []);

  useAnchoredPanel({ open: open && !!host, anchor: anchorRef, panel: tipRef, side, align: "center", offset: 6, onAnchorHidden: hide });

  // 打开期间：任何滚动、Esc 都收起
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    const onScroll = () => hide();
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const child = children as ReactElement<ChildProps>;
  const childRef = child.props.ref;
  const ref = useMemo(() => mergeRefs<HTMLElement>(childRef, anchorRef, ringRef), [childRef, ringRef]);

  const canHover = () => typeof window.matchMedia !== "function" || window.matchMedia("(hover: hover)").matches;

  const trigger = cloneElement(child, {
    ref,
    "aria-describedby": describe ? cx(child.props["aria-describedby"], host ? id : undefined) || undefined : child.props["aria-describedby"],
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      child.props.onPointerEnter?.(e);
      if (e.pointerType === "touch" || suppressed.current || !canHover()) return;
      clear();
      timer.current = window.setTimeout(() => {
        timer.current = 0;
        byFocus.current = false;
        setOpen(true);
      }, delay);
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      child.props.onPointerLeave?.(e);
      suppressed.current = false;
      hide();
    },
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      child.props.onPointerDown?.(e);
      suppressed.current = true;
      hide();
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      child.props.onFocus?.(e);
      if (e.currentTarget.matches(":focus-visible")) {
        clear();
        byFocus.current = true;
        setOpen(true);
      }
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      child.props.onBlur?.(e);
      hide();
    },
  });

  return (
    <>
      {trigger}
      {host &&
        createPortal(
          <div ref={tipRef} popover="manual" role="tooltip" id={id} className={cx("ui-tip", className)}>
            <div className="ui-tip-in">{content}</div>
          </div>,
          host,
        )}
    </>
  );
}
