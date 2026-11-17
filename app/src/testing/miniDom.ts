/**
 * 测试用的极简 DOM：够 react-dom/client 真的挂载、提交、派发事件（node 环境里没有 jsdom / happy-dom，也不加依赖）。
 *
 * 只为跑「提交顺序 / effect / ref / 事件」这类静态渲染看不出来的运行时行为（比如 <dialog> 到底有没有 showModal）：
 * - 节点树：appendChild / insertBefore / removeChild / textContent / contains / closest（只认「标签名[属性]」这种简单选择器）；
 * - 事件：捕获 → 目标 → 冒泡，支持 stopPropagation / stopImmediatePropagation / preventDefault / once；
 * - 焦点：focus() 改 document.activeElement；聚焦的节点被移出文档时回到 body（和浏览器一样）；
 * - <dialog>：showModal() / close() 记录调用（以及调用那一刻在不在文档上），close() 像浏览器一样把焦点还给打开前的元素，
 *   close 事件排到下一个任务再派发。
 * - popover：showPopover() / hidePopover()，:popover-open 按它匹配。
 * - :focus-visible：焦点元素按 focus({ focusVisible }) 记下的值匹配（不传算 false）；focus() 已聚焦的元素是空操作（同浏览器）。
 * - 可选（installMiniDom 的参数，默认关，老测试不受影响）：
 *   focusEvents —— focus() / blur() 像浏览器一样派发 blur / focusout / focus / focusin（React 的 onFocus / onBlur 靠它）；
 *   dialogAutofocus —— showModal() 像浏览器一样自动聚焦第一个可聚焦元素（不经过 HTMLElement.prototype.focus，focusVisible 按给的值）。
 * - 布局：默认尺寸一律是 0；setMiniLayout(fn) 可以按元素给 getBoundingClientRect / offsetWidth / offsetHeight。
 * 不做样式计算、不做选择器引擎。用 installMiniDom() 装到全局，返回的 uninstall() 还原。
 */

type Listener = { fn: any; capture: boolean; once: boolean };

export type MiniEvent = {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  target: any;
  currentTarget: any;
  eventPhase: number;
  timeStamp: number;
  isTrusted: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
  composedPath(): any[];
  [key: string]: any;
};

/** 造一个事件对象（init 里的其余字段原样挂上去：key、button、isComposing……） */
export function miniEvent(type: string, init: Record<string, any> = {}): MiniEvent {
  const { bubbles = true, cancelable = true, ...rest } = init;
  const event: MiniEvent = {
    type,
    bubbles,
    cancelable,
    defaultPrevented: false,
    target: null,
    currentTarget: null,
    eventPhase: 0,
    timeStamp: Date.now(),
    isTrusted: true,
    _stop: false,
    _stopNow: false,
    _path: [] as any[],
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stop = true;
    },
    stopImmediatePropagation() {
      this._stop = true;
      this._stopNow = true;
    },
    composedPath() {
      return this._path.slice();
    },
    ...rest,
  };
  return event;
}

class Target {
  private listeners = new Map<string, Listener[]>();

  addEventListener(type: string, fn: any, options?: boolean | { capture?: boolean; once?: boolean }) {
    if (!fn) return;
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    const once = typeof options === "object" && !!options?.once;
    const list = this.listeners.get(type) ?? [];
    if (list.some((l) => l.fn === fn && l.capture === capture)) return;
    list.push({ fn, capture, once });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: any, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (i >= 0) list.splice(i, 1);
  }

  /** 在这个节点上调用某一阶段的监听器 */
  _invoke(event: MiniEvent, phase: "capture" | "target" | "bubble") {
    const list = this.listeners.get(event.type);
    if (!list) return;
    event.currentTarget = this;
    for (const l of list.slice()) {
      if (phase === "capture" && !l.capture) continue;
      if (phase === "bubble" && l.capture) continue;
      if (l.once) this.removeEventListener(event.type, l.fn, l.capture);
      if (typeof l.fn === "function") l.fn.call(this, event);
      else l.fn.handleEvent(event);
      if (event._stopNow) return;
    }
  }

  /** 父节点（window 没有；document 的父是 window，事件要传到 window） */
  _parentTarget(): Target | null {
    return null;
  }

  dispatchEvent(input: MiniEvent | { type: string; bubbles?: boolean; cancelable?: boolean }): boolean {
    // 原生 Event（new Event(...)）的 target 只读：换成同类型的 MiniEvent 派发
    const event: MiniEvent = "_path" in input ? (input as MiniEvent) : miniEvent(input.type, { bubbles: !!input.bubbles, cancelable: !!input.cancelable });
    const path: Target[] = [];
    for (let t: Target | null = this; t; t = t._parentTarget()) path.push(t);
    event.target = this;
    event._path = path;
    for (let i = path.length - 1; i > 0 && !event._stop; i--) {
      event.eventPhase = 1;
      path[i]._invoke(event, "capture");
    }
    if (!event._stop) {
      event.eventPhase = 2;
      this._invoke(event, "target");
    }
    if (event.bubbles) {
      for (let i = 1; i < path.length && !event._stop; i++) {
        event.eventPhase = 3;
        path[i]._invoke(event, "bubble");
      }
    }
    event.eventPhase = 0;
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

export class MiniNode extends Target {
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;
  static DOCUMENT_NODE = 9;
  static DOCUMENT_POSITION_CONTAINED_BY = 16;

  nodeType = 0;
  nodeName = "";
  ownerDocument: MiniDocument | null = null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  /** react-dom 会读 / 写 onclick（给容器补一个空的点击处理） */
  onclick: any = null;

  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes;
    if (!siblings) return null;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get previousSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes;
    if (!siblings) return null;
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement);
  }
  get isConnected(): boolean {
    let n: MiniNode | null = this;
    while (n.parentNode) n = n.parentNode;
    return n.nodeType === MiniNode.DOCUMENT_NODE;
  }

  _parentTarget(): Target | null {
    if (this.parentNode) return this.parentNode;
    if (this.nodeType === MiniNode.DOCUMENT_NODE) return (this as unknown as MiniDocument).defaultView;
    return null;
  }

  appendChild<T extends MiniNode>(child: T): T {
    return this.insertBefore(child, null);
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    if (at < 0) this.childNodes.push(child);
    else this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const at = this.childNodes.indexOf(child);
    if (at < 0) throw new Error("removeChild: not a child");
    const doc = this.ownerDocument ?? (this.nodeType === MiniNode.DOCUMENT_NODE ? (this as unknown as MiniDocument) : null);
    const lostFocus = !!doc?.activeElement && child.contains(doc.activeElement);
    this.childNodes.splice(at, 1);
    child.parentNode = null;
    if (doc && lostFocus) doc.activeElement = doc.body;
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  contains(node: MiniNode | null): boolean {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }

  compareDocumentPosition(other: MiniNode): number {
    return this !== other && this.contains(other) ? MiniNode.DOCUMENT_POSITION_CONTAINED_BY : 0;
  }

  getRootNode(): MiniNode {
    let n: MiniNode = this;
    while (n.parentNode) n = n.parentNode;
    return n;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const c of this.childNodes.slice()) this.removeChild(c);
    if (value) this.appendChild(this.ownerDocument!.createTextNode(String(value)));
  }
}

export class MiniText extends MiniNode {
  nodeType = MiniNode.TEXT_NODE;
  nodeName = "#text";
  data: string;
  constructor(doc: MiniDocument, data: string) {
    super();
    this.ownerDocument = doc;
    this.data = data;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(value: string) {
    this.data = value;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value: string) {
    this.data = value;
  }
}

const HTML_NS = "http://www.w3.org/1999/xhtml";

/** 测试给元素指定的布局；没给的字段按 0 */
export type MiniLayout = {
  rect?: { left: number; top: number; width: number; height: number };
  offsetWidth?: number;
  offsetHeight?: number;
};
let layoutHook: ((el: MiniElement) => MiniLayout | null | undefined) | null = null;
/** 按元素给布局（getBoundingClientRect / offsetWidth / offsetHeight）；传 null 撤掉 */
export function setMiniLayout(fn: ((el: MiniElement) => MiniLayout | null | undefined) | null) {
  layoutHook = fn;
}

const FOCUSABLE_TAGS = new Set(["button", "input", "select", "textarea"]);

export class MiniElement extends MiniNode {
  nodeType = MiniNode.ELEMENT_NODE;
  tagName: string;
  localName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, any> = {
    setProperty(this: Record<string, any>, name: string, value: string) {
      this[name] = value;
    },
    removeProperty(this: Record<string, any>, name: string) {
      delete this[name];
    },
  };
  scrollTop = 0;
  scrollLeft = 0;
  /** element.dataset（不回写成 data-* 属性） */
  dataset: Record<string, string | undefined> = {};
  private popoverOpen = false;

  constructor(doc: MiniDocument, tag: string, ns = HTML_NS) {
    super();
    this.ownerDocument = doc;
    this.localName = ns === HTML_NS ? tag.toLowerCase() : tag;
    this.tagName = ns === HTML_NS ? tag.toUpperCase() : tag;
    this.nodeName = this.tagName;
    this.namespaceURI = ns;
  }

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: unknown) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }
  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase());
  }
  removeAttributeNS(_ns: string | null, name: string) {
    this.removeAttribute(name);
  }
  /** 测试失败时 vitest 打印元素要用 */
  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  get className() {
    return this.getAttribute("class") ?? "";
  }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return { contains: (token: string) => tokens().includes(token) };
  }

  /**
   * 只认单个复合选择器：「*」「tag」「[attr]」「.class」及其组合，后面可跟伪类（够浮层宿主那种 closest("dialog[open]") 用）。
   * 伪类里只有 :focus 按 activeElement 算；:hover、:focus-visible 之类没有交互状态可言，一律不匹配。
   */
  matches(selector: string): boolean {
    return selector.split(",").some((one) => {
      if (one.trim() === "*") return true;
      const m = /^\s*([a-z0-9-]*)((?:\[[a-z-]+\])*)((?:\.[\w-]+)*)((?::[\w-]+)*)\s*$/i.exec(one);
      if (!m) throw new Error(`miniDom: unsupported selector ${one}`);
      const [, tag, attrs, classes, pseudos] = m;
      if (tag && tag.toLowerCase() !== this.localName) return false;
      for (const a of attrs.match(/[a-z-]+/gi) ?? []) if (!this.hasAttribute(a)) return false;
      for (const c of classes.split(".").filter(Boolean)) if (!this.classList.contains(c)) return false;
      for (const p of pseudos.split(":").filter(Boolean)) {
        const doc = this.ownerDocument;
        if (p === "focus") {
          if (doc?.activeElement !== this) return false;
        } else if (p === "focus-visible") {
          if (doc?.activeElement !== this || !doc.focusVisible) return false;
        } else if (p === "popover-open") {
          if (!this.popoverOpen) return false;
        } else {
          return false;
        }
      }
      return true;
    });
  }
  closest(selector: string): MiniElement | null {
    for (let n: MiniNode | null = this; n; n = n.parentNode) if (n instanceof MiniElement && n.matches(selector)) return n;
    return null;
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const c of node.childNodes) {
        if (c instanceof MiniElement) {
          if (c.matches(selector)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(options?: { focusVisible?: boolean }) {
    this._focus(options);
  }
  /** 真正的聚焦（showModal 的自动聚焦直接走这里，不经过可能被包了一层的 prototype.focus） */
  _focus(options?: { focusVisible?: boolean }) {
    const doc = this.ownerDocument;
    if (!doc || !this.isConnected) return;
    const prev = doc.activeElement;
    if (prev === this) return;
    if (doc.focusEvents && prev && prev !== doc.body) {
      prev.dispatchEvent(miniEvent("blur", { bubbles: false, cancelable: false, relatedTarget: this }));
      prev.dispatchEvent(miniEvent("focusout", { bubbles: true, cancelable: false, relatedTarget: this }));
    }
    doc.activeElement = this;
    doc.focusVisible = !!options?.focusVisible;
    if (doc.focusEvents) {
      this.dispatchEvent(miniEvent("focus", { bubbles: false, cancelable: false, relatedTarget: prev }));
      this.dispatchEvent(miniEvent("focusin", { bubbles: true, cancelable: false, relatedTarget: prev }));
    }
  }
  blur() {
    const doc = this.ownerDocument;
    if (doc?.activeElement !== this) return;
    doc.activeElement = doc.body;
    doc.focusVisible = false;
    if (doc.focusEvents) {
      this.dispatchEvent(miniEvent("blur", { bubbles: false, cancelable: false, relatedTarget: null }));
      this.dispatchEvent(miniEvent("focusout", { bubbles: true, cancelable: false, relatedTarget: null }));
    }
  }
  /** 能不能被 Tab / 自动聚焦（够 showModal 找第一个可聚焦元素用） */
  get _focusable(): boolean {
    if (this.hasAttribute("disabled")) return false;
    if (this.hasAttribute("tabindex")) return this.getAttribute("tabindex") !== "-1";
    if (this.localName === "a") return this.hasAttribute("href");
    return FOCUSABLE_TAGS.has(this.localName);
  }
  showPopover() {
    this.popoverOpen = true;
  }
  hidePopover() {
    this.popoverOpen = false;
  }
  click() {
    this.dispatchEvent(miniEvent("click", { button: 0 }));
  }
  getBoundingClientRect() {
    const r = layoutHook?.(this)?.rect;
    if (!r) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    return { ...r, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top };
  }
  scrollHeight = 0;
  scrollWidth = 0;
  clientHeight = 0;
  clientWidth = 0;
  private ownOffsetHeight = 0;
  private ownOffsetWidth = 0;
  get offsetHeight(): number {
    return layoutHook?.(this)?.offsetHeight ?? this.ownOffsetHeight;
  }
  set offsetHeight(v: number) {
    this.ownOffsetHeight = v;
  }
  get offsetWidth(): number {
    return layoutHook?.(this)?.offsetWidth ?? this.ownOffsetWidth;
  }
  set offsetWidth(v: number) {
    this.ownOffsetWidth = v;
  }
  scrollTo(options?: { top?: number; left?: number } | number, y?: number) {
    if (typeof options === "number") {
      this.scrollLeft = options;
      this.scrollTop = y ?? this.scrollTop;
    } else if (options) {
      if (options.top != null) this.scrollTop = options.top;
      if (options.left != null) this.scrollLeft = options.left;
    }
  }
  scrollIntoView() {}
}

/** <dialog>：showModal / close 的调用都记在 calls 里（connected = 调用那一刻在不在文档上） */
export class MiniDialog extends MiniElement {
  calls: Array<{ method: "showModal" | "close"; connected: boolean }> = [];
  private returnFocusTo: MiniElement | null = null;

  get open(): boolean {
    return this.hasAttribute("open");
  }
  set open(value: boolean) {
    if (value) this.setAttribute("open", "");
    else this.removeAttribute("open");
  }

  showModal() {
    this.calls.push({ method: "showModal", connected: this.isConnected });
    if (!this.isConnected) throw new Error("InvalidStateError: showModal on a disconnected <dialog>");
    if (this.open) return;
    this.returnFocusTo = (this.ownerDocument?.activeElement as MiniElement | null) ?? null;
    this.open = true;
    const auto = this.ownerDocument?.dialogAutofocus;
    if (auto) this.querySelectorAll("*").find((e) => e._focusable)?._focus({ focusVisible: auto.focusVisible });
  }

  close() {
    this.calls.push({ method: "close", connected: this.isConnected });
    if (!this.open) return;
    this.open = false;
    const back = this.returnFocusTo;
    this.returnFocusTo = null;
    if (back && back.isConnected) back.focus();
    setTimeout(() => this.dispatchEvent(miniEvent("close", { bubbles: false, cancelable: false })), 0);
  }
}

export class MiniDocument extends MiniNode {
  nodeType = MiniNode.DOCUMENT_NODE;
  nodeName = "#document";
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null;
  /** 当前焦点元素是不是 :focus-visible（focus({ focusVisible }) 记下的） */
  focusVisible = false;
  /** focus() / blur() 派发焦点事件（installMiniDom({ focusEvents: true })） */
  focusEvents = false;
  /** showModal() 自动聚焦第一个可聚焦元素（installMiniDom({ dialogAutofocus })） */
  dialogAutofocus: { focusVisible: boolean } | null = null;
  defaultView: any = null;
  /** 标准模式（KaTeX 之类会查） */
  compatMode = "CSS1Compat";
  /** react-dom 靠 "oninput" in document 判断支不支持 input 事件（不支持就退回老 IE 的模拟，onChange 收不到 input） */
  oninput: unknown = null;

  constructor() {
    super();
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string): MiniElement {
    return tag.toLowerCase() === "dialog" ? new MiniDialog(this, tag) : new MiniElement(this, tag);
  }
  createElementNS(ns: string | null, tag: string): MiniElement {
    return new MiniElement(this, tag, ns ?? HTML_NS);
  }
  createTextNode(data: string): MiniText {
    return new MiniText(this, data);
  }
  createComment(data: string): MiniText {
    const node = new MiniText(this, data);
    node.nodeType = 8;
    node.nodeName = "#comment";
    return node;
  }
  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelectorAll("*").find((e) => e.id === id) ?? null;
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
}

class MiniWindow extends Target {
  document: MiniDocument;
  event: unknown = undefined;
  navigator = { userAgent: "miniDom", language: "zh-CN" };
  location = { protocol: "about:", href: "about:blank" };
  devicePixelRatio = 1;
  innerWidth = 1280;
  innerHeight = 800;
  HTMLIFrameElement = class {};
  HTMLElement = MiniElement;
  HTMLDialogElement = MiniDialog;
  Node = MiniNode;
  Element = MiniElement;
  constructor(doc: MiniDocument) {
    super();
    this.document = doc;
  }
  get top() {
    return this;
  }
  get self() {
    return this;
  }
  getComputedStyle() {
    return { position: "static", display: "block", overflowX: "visible", overflowY: "visible", getPropertyValue: () => "" };
  }
  matchMedia() {
    return { matches: false, addEventListener() {}, removeEventListener() {} };
  }
  requestAnimationFrame(fn: (t: number) => void) {
    return setTimeout(() => fn(Date.now()), 16) as unknown as number;
  }
  cancelAnimationFrame(id: number) {
    clearTimeout(id);
  }
  setTimeout = setTimeout;
  clearTimeout = clearTimeout;
}

/** 元素的简短名字（「button#tile」「textarea.aui-composer-input」），断言焦点在哪时用（直接比元素，失败时打印不出来） */
export function nodeLabel(node: unknown): string {
  if (!(node instanceof MiniElement)) return String(node);
  const id = node.id ? `#${node.id}` : "";
  const cls = node.className ? `.${node.className.trim().split(/\s+/).join(".")}` : "";
  return `${node.localName}${id}${cls}`;
}

/** 装到全局（window / document / Node / HTMLElement……）；返回 document 和还原函数。要在 import 用到 DOM 的模块之前调用 */
export function installMiniDom(
  options: { focusEvents?: boolean; dialogAutofocus?: { focusVisible: boolean } } = {},
): { window: MiniWindow; document: MiniDocument; uninstall(): void } {
  const document = new MiniDocument();
  document.focusEvents = !!options.focusEvents;
  document.dialogAutofocus = options.dialogAutofocus ?? null;
  const window = new MiniWindow(document);
  document.defaultView = window;
  const g = globalThis as Record<string, unknown>;
  const globals: Record<string, unknown> = {
    window,
    document,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLDialogElement: MiniDialog,
    HTMLIFrameElement: window.HTMLIFrameElement,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(g, key, { value, configurable: true, writable: true });
  }
  return {
    window,
    document,
    uninstall() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
      layoutHook = null;
    },
  };
}
