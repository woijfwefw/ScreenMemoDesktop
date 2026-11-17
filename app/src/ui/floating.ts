/**
 * 浮层定位（下拉列表 / 弹层 / 提示）。
 *
 * - place()：纯函数（floating.test.ts 覆盖）。选上 / 下哪一侧（空间不够就翻面）、水平夹进视口、
 *   高度上限、取整到设备像素（字不发虚：不用 translate 定位，left/top 落在整设备像素上）。
 *   往上开时绝不压进标题栏：topGuard = 48px 标题栏 + 8，Windows 右上角原生按钮永远在最上层。
 * - layerHost()：浮层传送到哪里。模态 <dialog> 打开时它外面的东西全是 inert（点不到），
 *   所以锚点在对话框里时传送进那个对话框，否则进 body。
 * - useAnchoredPanel()：把一个 popover="manual" 的面板放进顶层（top layer）并贴着锚点摆好，
 *   直接写面板的 style，不走 React state。
 * - 锚点「看不见」不只是滚出视口：被它所在的滚动区裁掉（比如页面滚动区顶到 48px 标题栏下沿，
 *   触发器滚到标题栏底下）也算。否则面板会跟着一个看不见的触发器爬进标题栏，压在 Windows 原生按钮下面。
 *   被同一画层里的东西整个盖住（滚动区里 position: sticky 的页头）也算：面板不能悬在页头上、底下没有触发器。
 * - 锚点挪了位置、尺寸没变（Ctrl+B 收起侧栏，内容区整体平移）也要跟着重摆：见 watchMove。
 */
import { useLayoutEffect, useRef, type RefObject } from "react";

export type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

export type PlaceInput = {
  anchor: Rect;
  /** 面板的自然尺寸（不受 max-height 限制时的高度） */
  panel: { width: number; height: number };
  viewport: { width: number; height: number };
  side: "top" | "bottom";
  align: "start" | "center" | "end";
  /** 面板与锚点的间距 */
  offset: number;
  /** 离视口边缘至少留多少，默认 8 */
  edge?: number;
  /** 面板上沿不得高于这条线，默认 56 = 标题栏 48 + 8 */
  topGuard?: number;
  /** 设备像素比，默认 1 */
  dpr?: number;
  /** 面板至少和锚点一样宽 */
  matchWidth?: boolean;
  /** 调用方给的高度上限 */
  maxHeight?: number;
};

export type Placement = { left: number; top: number; side: "top" | "bottom"; maxHeight: number; minWidth?: number };

/**
 * 翻面：首选一侧连 min(面板高, 240) 都放不下、另一侧更宽时翻；
 * 或者首选一侧放不下整块面板（高度算上调用方的上限）、另一侧放得下时也翻 —— 只差几像素也不让列表滚起来、裁掉最后一项。
 */
const FLIP_NEED = 240;
/** 高度下限：空间再小也给 120，列表在里面滚 */
const MIN_HEIGHT = 120;

export function place(i: PlaceInput): Placement {
  const edge = i.edge ?? 8;
  const topGuard = Math.max(i.topGuard ?? 56, edge);
  const dpr = i.dpr && i.dpr > 0 ? i.dpr : 1;
  const snap = (v: number) => Math.round(v * dpr) / dpr;
  const vw = i.viewport.width;
  const vh = i.viewport.height;

  const below = vh - i.anchor.bottom - i.offset - edge;
  const above = i.anchor.top - i.offset - topGuard;
  const need = Math.min(i.panel.height, FLIP_NEED);
  const whole = Math.min(i.panel.height, i.maxHeight ?? Infinity);
  let side = i.side;
  const preferred = side === "bottom" ? below : above;
  const other = side === "bottom" ? above : below;
  const flip = preferred < need || (preferred < whole && other >= whole);
  if (flip && other > preferred) side = side === "bottom" ? "top" : "bottom";

  const room = side === "bottom" ? below : above;
  let maxHeight = Math.max(MIN_HEIGHT, room);
  if (i.maxHeight != null) maxHeight = Math.min(maxHeight, i.maxHeight);
  // 往上开：下限 120 也不能把面板顶进标题栏，空间不够就只给到 topGuard 为止
  if (side === "top") maxHeight = Math.min(maxHeight, Math.max(1, above));
  maxHeight = Math.max(1, Math.floor(maxHeight * dpr) / dpr);

  const height = Math.min(i.panel.height, maxHeight);
  const top = side === "bottom" ? i.anchor.bottom + i.offset : i.anchor.top - i.offset - height;

  const width = Math.max(i.panel.width, i.matchWidth ? i.anchor.width : 0);
  let left =
    i.align === "start"
      ? i.anchor.left
      : i.align === "end"
        ? i.anchor.right - width
        : i.anchor.left + (i.anchor.width - width) / 2;
  const maxLeft = vw - width - edge;
  left = maxLeft < edge ? edge : Math.min(Math.max(left, edge), maxLeft);

  const out: Placement = { left: snap(left), top: snap(top), side, maxHeight };
  if (i.matchWidth) out.minWidth = i.anchor.width;
  return out;
}

/** 浮层的宿主：锚点所在的已打开 <dialog>（模态对话框外面全是 inert），否则 document.body */
export function layerHost(anchor: Element | null): HTMLElement {
  const dialog = anchor?.closest?.("dialog[open]") as HTMLElement | null | undefined;
  return dialog ?? document.body;
}

/* ---------------- 锚点露没露在外面 ---------------- */

export type Box = { left: number; top: number; right: number; bottom: number };

/** 一个会裁剪锚点的祖先（overflow 不是 visible）；x / y：哪个方向上裁（overflow-x: clip 只裁横向） */
export type ClipAncestor = { el: Element; x: boolean; y: boolean };

type ClipStyle = Pick<CSSStyleDeclaration, "position" | "display" | "overflowX" | "overflowY">;

/**
 * 锚点往上、真的会裁剪它的祖先（打开时算一次）。
 * - 只看包含块链：绝对定位的盒子跳过 position: static 的祖先（它们的 overflow 裁不到它）；
 *   碰到 position: fixed（包括顶层里的模态对话框）就停，再往上只有视口。
 *   transform 之类造出来的包含块不认 —— 少认一个裁剪祖先只会让面板多留一会儿，不会误关。
 * - 到 body 为止：body / html 的 overflow 作用在视口上，视口另外判断。
 * - display: contents 的祖先没有盒子，行内元素上 overflow 不生效：都不算裁剪。
 */
export function clipAncestors(el: Element, style: (e: Element) => ClipStyle = (e) => getComputedStyle(e)): ClipAncestor[] {
  const out: ClipAncestor[] = [];
  const doc = el.ownerDocument;
  let pos = style(el).position;
  for (let cur = el.parentElement; cur && pos !== "fixed"; cur = cur.parentElement) {
    if (doc && (cur === doc.body || cur === doc.documentElement)) break;
    const s = style(cur);
    if (pos === "absolute" && s.position === "static") continue;
    if (s.display !== "contents" && s.display !== "inline") {
      const x = s.overflowX !== "visible";
      const y = s.overflowY !== "visible";
      if (x || y) out.push({ el: cur, x, y });
    }
    pos = s.position;
  }
  return out;
}

/** 裁剪祖先的内边距盒（不含边框和滚动条）；不裁的方向放开成无穷大 */
function clipBox(c: ClipAncestor): Box {
  const r = c.el.getBoundingClientRect();
  const left = r.left + c.el.clientLeft;
  const top = r.top + c.el.clientTop;
  return {
    left: c.x ? left : -Infinity,
    right: c.x ? left + c.el.clientWidth : Infinity,
    top: c.y ? top : -Infinity,
    bottom: c.y ? top + c.el.clientHeight : Infinity,
  };
}

/** 锚点真正露在外面的部分：和视口、每个裁剪框逐个求交；一点都没露出来返回 null */
export function visiblePart(anchor: Box, clips: readonly Box[], viewport: { width: number; height: number }): Box | null {
  let { left, top, right, bottom } = anchor;
  for (const c of [{ left: 0, top: 0, right: viewport.width, bottom: viewport.height }, ...clips]) {
    left = Math.max(left, c.left);
    top = Math.max(top, c.top);
    right = Math.min(right, c.right);
    bottom = Math.min(bottom, c.bottom);
  }
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

/** 元素所在的顶层画层（打开着的弹层面板 / 模态对话框）；在页面里是 null */
function topLayerOf(el: Element): Element | null {
  try {
    return el.closest(":popover-open, dialog[open]");
  } catch {
    return null;
  }
}

/** 露出部分里取样的点（相对位置）：中心 + 四个四分点 */
const PROBES: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
];

/**
 * 锚点露出来的那部分被同一画层里的东西整个盖住了（比如滚动区里 position: sticky 的页头：它不裁剪，clipAncestors 看不到）。
 * 在露出部分里取几个点做命中测试，只要有一个点命中锚点（或它里面的元素）就算还看得见。
 * 命中的是别的画层（自己的面板、别的弹层 / 对话框）说明不了锚点被页面内容盖住：也算看得见。
 * 命中锚点的祖先（锚点自己 pointer-events: none）同样算看得见。hit 一般是 document.elementFromPoint。
 */
export function anchorCovered(el: Element, part: Box, hit: (x: number, y: number) => Element | null): boolean {
  const layer = topLayerOf(el);
  for (const [fx, fy] of PROBES) {
    const h = hit(part.left + (part.right - part.left) * fx, part.top + (part.bottom - part.top) * fy);
    if (!h || el.contains(h) || h.contains(el) || topLayerOf(h) !== layer) return false;
  }
  return true;
}

/** 锚点已经不在页面上 / 被 display:none 藏起来 / 滚出视口 / 被所在的滚动区整个裁掉 / 被同一画层里的东西整个盖住 */
function anchorGone(el: Element, r: DOMRect, clips: readonly ClipAncestor[], vw: number, vh: number): boolean {
  if (!el.isConnected) return true;
  if (r.width === 0 && r.height === 0) return true;
  const part = visiblePart(r, clips.map(clipBox), { width: vw, height: vh });
  if (part === null) return true;
  const doc = el.ownerDocument;
  if (!doc || typeof doc.elementFromPoint !== "function") return false;
  return anchorCovered(el, part, (x, y) => doc.elementFromPoint(x, y));
}

/* ---------------- 锚点挪没挪 ---------------- */

type IOLike = { observe(el: Element): void; disconnect(): void };
export type IOCtor = new (
  cb: (entries: ReadonlyArray<{ intersectionRatio: number }>) => void,
  opts: { rootMargin: string; threshold: number },
) => IOLike;

/**
 * 锚点挪了位置（尺寸不变：resize / scroll / ResizeObserver 都不会响）时调用 onMove。
 * 做法：IntersectionObserver 的根用负的 rootMargin 收成锚点当前的矩形，阈值是现在的相交比例；
 * 锚点一挪，和这块矩形的相交比例就变，回调里通知、再按新位置重新挂。平时没有任何开销（不轮询）。
 * - 每次回调都先和挂的时候的位置比：挪了（≥ 0.5px）就通知、按新位置重挂；
 * - 锚点没挪、本来就被滚动区裁掉一截：第一次回调报的比例不是 1，以它为基准重挂一次（只重挂一次，免得小数误差来回挂）；
 * - 锚点没有尺寸时不挂：那种情况由 anchorGone 收起。
 * - 取整往里收（floor）：留不到 1px 的余量，亚像素的抖动不算挪。
 */
export function watchMove(
  el: Element,
  onMove: () => void,
  env: { IO?: IOCtor; viewport?: () => { width: number; height: number } } = {},
): () => void {
  const IO = env.IO ?? (typeof IntersectionObserver === "function" ? (IntersectionObserver as unknown as IOCtor) : undefined);
  if (!IO) return () => {};
  const viewport =
    env.viewport ??
    (() => ({
      width: document.documentElement.clientWidth || window.innerWidth,
      height: document.documentElement.clientHeight || window.innerHeight,
    }));
  let io: IOLike | null = null;
  let stopped = false;
  const off = () => {
    io?.disconnect();
    io = null;
  };
  const arm = (threshold: number, rebased: boolean) => {
    off();
    if (stopped) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const vp = viewport();
    const inset = (v: number) => `${-Math.floor(v)}px`;
    const rootMargin = `${inset(r.top)} ${inset(vp.width - r.right)} ${inset(vp.height - r.bottom)} ${inset(r.left)}`;
    let first = true;
    io = new IO(
      (entries) => {
        const ratio = entries[entries.length - 1]?.intersectionRatio ?? 0;
        const wasFirst = first;
        first = false;
        // 和挂的时候比真的挪了（动画里一帧一帧地挪，重挂之后第一次报到时可能已经又挪了一截）：通知并重挂。
        // 不能当成「本来就被裁掉一截」拿去当基准，否则之后小于那点差值的挪动都看不出来（侧栏收起的过渡最后停在差 2px 的地方）
        const now = el.getBoundingClientRect();
        const moved = Math.abs(now.left - r.left) >= 0.5 || Math.abs(now.top - r.top) >= 0.5;
        if (moved) {
          onMove();
          arm(1, false);
          return;
        }
        if (ratio === threshold) return;
        if (wasFirst) {
          // 第一次回调只是报到：锚点没挪、本来就被裁掉一截（比例 < 1）时以它为基准重挂一次
          if (ratio > 0 && !rebased) arm(ratio, true);
          return;
        }
        // 没挪但比例越过了阈值：裁剪变了（所在滚动区缩放之类），也重摆一次
        onMove();
        arm(1, false);
      },
      { rootMargin, threshold: Math.min(1, Math.max(threshold, 0)) || 1 },
    );
    io.observe(el);
  };
  arm(1, false);
  return () => {
    stopped = true;
    off();
  };
}

/* ---------------- 量面板 ---------------- */

/**
 * 撤掉上一轮写的 max-height、量面板的自然尺寸。
 * 撤掉上限那次强制布局会让面板里滚着的元素（下拉列表、自己滚的弹层）一下子不溢出，scrollTop 被夹回 0 ——
 * 所以先记下面板和面板里所有滚过的元素的位置，调用方写好新上限之后调 restore() 写回去（同一个任务里，不会闪）。
 */
export function measurePanel(el: HTMLElement): { width: number; height: number; restore: () => void } {
  const saved: Array<[Element, number, number]> = [];
  const note = (e: Element) => {
    if (e.scrollTop !== 0 || e.scrollLeft !== 0) saved.push([e, e.scrollTop, e.scrollLeft]);
  };
  note(el);
  for (const e of el.querySelectorAll("*")) note(e);
  el.style.maxHeight = "";
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  return {
    width,
    height,
    restore: () => {
      for (const [e, top, left] of saved) {
        if (e.scrollTop !== top) e.scrollTop = top;
        if (e.scrollLeft !== left) e.scrollLeft = left;
      }
    },
  };
}

/**
 * 把 popover="manual" 的面板放进顶层，并贴着锚点摆。
 * - 显示 / 隐藏只跟着 open（挂载时 showPopover、卸载时 hidePopover），和摆位分成两个 effect：
 *   摆位参数变了（比如调用方打开后才算出 side / maxHeight）只会重摆，不会把入场淡入重放一遍。
 * - 摆位直接写 left / top / max-height / min-width，首次摆好之前 visibility:hidden。
 *   重摆不丢面板里的滚动位置（见 measurePanel）；每次摆好后调 onPlaced（下拉用它在高度上限变了时把高亮行滚回可见）。
 * - resize、任何祖先滚动（捕获阶段）、锚点或面板尺寸变化、锚点挪了位置（watchMove）时按帧节流重摆；面板自己内部滚动不算。
 * - 写上高度上限后列表可能开始滚、多出一条滚动条，面板（width: max-content）随之变宽：按摆好之后的实际宽度再水平夹一次，
 *   免得贴着视口右边的面板被滚动条撑出视口。
 * - 锚点没了（卸载 / 滚出视口 / 被所在滚动区裁掉 / 被同一画层里的东西盖住 / 被藏起来）时调用 onAnchorHidden（一般是收起这一层）。
 */
export function useAnchoredPanel(o: {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  panel: RefObject<HTMLElement | null>;
  side: "top" | "bottom";
  align: "start" | "center" | "end";
  offset: number;
  matchWidth?: boolean;
  maxHeight?: number;
  topGuard?: number;
  onAnchorHidden?: () => void;
  onPlaced?: (p: Placement) => void;
}): void {
  const { open, anchor, panel, side, align, offset, matchWidth, maxHeight, topGuard } = o;
  const hiddenRef = useRef(o.onAnchorHidden);
  const placedRef = useRef(o.onPlaced);
  useLayoutEffect(() => {
    hiddenRef.current = o.onAnchorHidden;
    placedRef.current = o.onPlaced;
  });

  // ① 显示 / 隐藏：只跟 open 走
  useLayoutEffect(() => {
    if (!open) return;
    const el = panel.current;
    if (!el) return;
    el.style.visibility = "hidden";
    if (!el.matches(":popover-open")) el.showPopover();
    return () => {
      if (el.isConnected && el.matches(":popover-open")) el.hidePopover();
    };
  }, [open, panel]);

  // ② 摆位：参数变了只重摆
  useLayoutEffect(() => {
    if (!open) return;
    const el = panel.current;
    const a = anchor.current;
    if (!el || !a) return;
    const clips = clipAncestors(a);
    let raf = 0;
    const run = () => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const r = a.getBoundingClientRect();
      if (anchorGone(a, r, clips, vw, vh)) {
        hiddenRef.current?.();
        return;
      }
      const size = measurePanel(el);
      const input: PlaceInput = {
        anchor: r,
        panel: size,
        viewport: { width: vw, height: vh },
        side,
        align,
        offset,
        matchWidth,
        maxHeight,
        topGuard,
        dpr: window.devicePixelRatio || 1,
      };
      let p = place(input);
      el.style.left = `${p.left}px`;
      el.style.top = `${p.top}px`;
      el.style.maxHeight = `${p.maxHeight}px`;
      el.style.minWidth = p.minWidth != null ? `${p.minWidth}px` : "";
      // 量的时候撤掉了高度上限、没有滚动条；写回上限后列表滚起来多出滚动条，面板变宽：按实际宽度再水平夹一次
      const width = el.offsetWidth;
      if (width && width !== size.width) {
        p = { ...p, left: place({ ...input, panel: { width, height: size.height } }).left };
        el.style.left = `${p.left}px`;
      }
      el.dataset.side = p.side;
      el.style.visibility = "";
      size.restore();
      placedRef.current?.(p);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        run();
      });
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && el.contains(e.target)) return;
      schedule();
    };
    run();
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", onScroll, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(a);
    ro?.observe(el);
    const unwatch = watchMove(a, schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
      unwatch();
    };
  }, [open, anchor, panel, side, align, offset, matchWidth, maxHeight, topGuard]);
}
