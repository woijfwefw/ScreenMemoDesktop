/**
 * 浮层栈：全应用唯一一份，管「Esc 收起最上面那层」和「点到外面收起」。
 *
 * - 监听器在本模块第一次求值时就挂上（document 的 keydown 冒泡阶段 + pointerdown 捕获阶段），
 *   而不是第一次有浮层时才挂：同一节点上的监听器按注册顺序执行，挂得晚了，AI 页自己挂在 document 上的
 *   Esc 处理（收起会话栏 / 右栏覆盖层）就会抢在前面，把浮层底下的东西先关掉。
 *   页面自己的 Esc 处理应先看 layerStack.size() > 0（还有浮层开着）再决定要不要动手。
 * - React 的 onKeyDown 在 #root 上先跑：组件自己处理掉 Esc（preventDefault + stopPropagation）时这里不再管。
 * - Esc：没被处理过、不在输入法合成中 → 收起最上面一层，并 preventDefault + 停止传播
 *   （同一节点上后注册的监听器也不再收到）。
 * - 点到外面：从栈顶往下找第一个「包含点击目标」的层，它上面的层全部以 "outside" 收起；点击照常穿透。
 *   层被传送进模态 <dialog> 时（host），按在那个对话框的遮罩 / 留白上只收起浮层，这一下不再交给
 *   对话框自己的「点遮罩关闭」—— 否则一次点击会把下拉和对话框一起关掉。
 * - 模态对话框打开时（dismissAbove(打开它的元素)）：和打开它的元素无关的下拉 / 弹层以 "outside" 收起，
 *   不留在遮罩底下（键盘 Tab 出弹层再按按钮开对话框时，弹层原来会一直挂在遮罩下面）。
 * - 栈不挪焦点：焦点归还由各组件自己负责。
 * - 另记「一次按压」（pointerdown 到这一下的 click 派发完）：触发器据此认出「刚被这一下按压收起，
 *   同一下按压又转来的 click」（点在触发器的 <label for> 上），不再重新打开（createPressGuard）。
 */
import { useLayoutEffect, useRef, type RefObject } from "react";

export type DismissReason = "escape" | "outside";

export type LayerEntry = {
  contains(node: Node): boolean;
  dismiss(reason: DismissReason): void;
  /** 浮层传送进的模态 <dialog>（传送进 body 时为空）：按在它本身上（遮罩 / 留白）的那一下由浮层吃掉 */
  readonly host?: Element | null;
};

type KeyLike = {
  key: string;
  defaultPrevented: boolean;
  isComposing?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
};

export function createLayerStack(): {
  /** 压入一层；返回的函数把它移出（顺序无关，按引用删除） */
  push(l: LayerEntry): () => void;
  onKeyDown(e: KeyLike): void;
  /** 返回 true 表示这一下按压该被吃掉（停止传播 + preventDefault） */
  onPointerDown(target: Node | null): boolean;
  /** 从栈顶往下找第一个包含 target 的层，它上面的层全部以 "outside" 收起（不吃掉任何事件） */
  dismissAbove(target: Node): void;
  size(): number;
} {
  const stack: LayerEntry[] = [];
  /** 栈顶往下第一个包含 target 的层之上的那些层（从下往上） */
  const above = (target: Node) => {
    let keep = stack.length - 1;
    while (keep >= 0 && !stack[keep].contains(target)) keep--;
    return stack.slice(keep + 1);
  };
  return {
    push(l) {
      stack.push(l);
      return () => {
        const i = stack.lastIndexOf(l);
        if (i >= 0) stack.splice(i, 1);
      };
    },
    onKeyDown(e) {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || stack.length === 0) return;
      const top = stack[stack.length - 1];
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      top.dismiss("escape");
    },
    onPointerDown(target) {
      if (!target || stack.length === 0) return false;
      const layers = above(target);
      let consume = false;
      for (let i = layers.length - 1; i >= 0; i--) {
        const layer = layers[i];
        if (layer.host && layer.host === target) consume = true;
        layer.dismiss("outside");
      }
      return consume;
    },
    dismissAbove(target) {
      const layers = above(target);
      for (let i = layers.length - 1; i >= 0; i--) layers[i].dismiss("outside");
    },
    size: () => stack.length,
  };
}

/** 全应用唯一的浮层栈。页面的 Esc 处理用 layerStack.size() > 0 判断「还有浮层开着，先别动」。 */
export const layerStack = createLayerStack();

/** 还有套件浮层（下拉 / 弹层 / 对话框）开着 */
export const hasOpenLayer = (): boolean => layerStack.size() > 0;

/** pointerup 之后最多再等多久这一下的 click（触屏的 click 可能晚一个任务才到；拖走了没有 click 也会到点结束） */
const PRESS_UP_GRACE_MS = 500;

/**
 * 「一次按压」：从 pointerdown 到这一下的 click 派发完。鼠标的 pointerup → mouseup → click 在同一个任务里依次派发，
 * <label for> 把 click 转给它的控件也在这个任务里，所以 click 之后延到下一个任务再结束。
 * current() 是进行中的按压编号，没有按压时是 0（键盘、读屏软件发来的 click 都不带按压）。
 */
export function createPressTracker(defer: (fn: () => void, ms: number) => unknown) {
  let seq = 0;
  let current = 0;
  const endAfter = (ms: number) => {
    const id = current;
    if (!id) return;
    defer(() => {
      if (current === id) current = 0;
    }, ms);
  };
  return {
    down() {
      current = ++seq;
    },
    /** pointerup：等这一下的 click */
    up() {
      endAfter(PRESS_UP_GRACE_MS);
    },
    /** click / pointercancel：派发完就结束 */
    end() {
      endAfter(0);
    },
    current: () => current,
  };
}

/** 全应用唯一的按压记录（监听器和浮层栈一起挂，排在浮层栈前面：浮层被这一下收起时已经记上了编号） */
export const pressTracker = createPressTracker((fn, ms) => setTimeout(fn, ms));

/**
 * 触发器用：浮层被一下按压收起（点到外面、点到触发器的 <label for>）之后，同一下按压转发到触发器上的 click 不再把它打开。
 * 点标签时：pointerdown 落在标签上 → 算点到外面、收起；标签的激活行为再把 click 转给触发器 →
 * 不拦的话触发器一看「没开着」又打开了（闪一下、关不掉）。键盘 / 读屏软件的 click 不带按压，照常打开。
 */
export function createPressGuard(tracker: { current(): number } = pressTracker) {
  let closedBy = 0;
  return {
    /** 浮层被收起时调用：记下当前按压（没有按压时是 0，什么都不拦） */
    dismissed() {
      closedBy = tracker.current();
    },
    /** 触发器收到 click（浮层是关着的）：是不是收起它的那一下按压转发来的。读一次就清掉 */
    swallowClick(): boolean {
      const by = closedBy;
      closedBy = 0;
      return by !== 0 && by === tracker.current();
    },
  };
}

if (typeof document !== "undefined") {
  const onPressDown = () => pressTracker.down();
  const onPressUp = () => pressTracker.up();
  const onPressEnd = () => pressTracker.end();
  const onKeyDown = (e: KeyboardEvent) => layerStack.onKeyDown(e);
  const onPointerDown = (e: PointerEvent) => {
    if (layerStack.onPointerDown(e.target instanceof Node ? e.target : null)) {
      e.stopPropagation();
      e.preventDefault();
    }
  };
  // 按压记录必须先于浮层栈的 pointerdown（同一节点同一阶段按注册顺序执行）
  document.addEventListener("pointerdown", onPressDown, true);
  document.addEventListener("pointerup", onPressUp, true);
  document.addEventListener("pointercancel", onPressEnd, true);
  document.addEventListener("click", onPressEnd, true);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("pointerdown", onPointerDown, true);
  import.meta.hot?.dispose(() => {
    document.removeEventListener("pointerdown", onPressDown, true);
    document.removeEventListener("pointerup", onPressUp, true);
    document.removeEventListener("pointercancel", onPressEnd, true);
    document.removeEventListener("click", onPressEnd, true);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("pointerdown", onPointerDown, true);
  });
}

/**
 * 打开期间把一层压进浮层栈。refs 里的元素都算「里面」（一般是触发器 + 面板）；
 * host 返回浮层所在的模态 <dialog>（在 body 里时返回 null）。
 */
export function useDismissableLayer(o: {
  open: boolean;
  onDismiss: (reason: DismissReason) => void;
  refs: ReadonlyArray<RefObject<HTMLElement | null>>;
  host?: () => Element | null;
}): void {
  const latest = useRef(o);
  useLayoutEffect(() => {
    latest.current = o;
  });
  useLayoutEffect(() => {
    if (!o.open) return;
    return layerStack.push({
      contains: (node) => latest.current.refs.some((r) => !!r.current && r.current.contains(node)),
      dismiss: (reason) => latest.current.onDismiss(reason),
      get host() {
        return latest.current.host?.() ?? null;
      },
    });
  }, [o.open]);
}
