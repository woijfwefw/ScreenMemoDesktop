/**
 * 全局焦点策略：焦点环只在用户「用键盘」时出现。
 *
 * 为什么需要它：Chromium（Electron 44 / Chrome 152）判断 :focus-visible 的启发式对桌面应用不友好 ——
 *   - 页面加载后用户还没碰过鼠标键盘时，脚本 focus()（含 React 的 autoFocus）一律算 :focus-visible，
 *     所以一启动「开始设置」按钮就带一圈焦点环；
 *   - 从一个有焦点环的元素用脚本把焦点挪走，新元素会继承 :focus-visible（弹层开合、焦点归还都中招）；
 *   - <dialog>.showModal() 在没有交互时自动聚焦，同样带环；
 *   - 鼠标点一下已经带环的元素，环不会消失。
 *
 * 做法（集中在这一处，各组件不用改）：
 *   1. 跟踪输入方式：按导航/激活键 → 键盘模式；pointerdown → 指针模式。初始是指针模式。
 *      模式同步到 <html data-input="keyboard|pointer">，给没法用 :focus-visible 表达的样式兜底。
 *   2. 包一层 HTMLElement/SVGElement.prototype.focus：调用方没指定 focusVisible 时，
 *      按当前模式补上 { focusVisible: keyboard }（Chromium 152 支持这个 FocusOptions 字段）。
 *      React autoFocus、自有套件（ui/*）弹层 / 对话框的焦点归还、assistant-ui 的输入框聚焦、菜单、组合框都走这里。
 *   3. 包一层 HTMLDialogElement.prototype.showModal：指针模式下打开对话框，自动聚焦的元素去掉焦点环。
 *   4. 键盘操作当前焦点时（Enter / Esc / 方向键等）补上焦点环 —— Chromium 对「鼠标点过的按钮再按键」不会自己补；
 *      指针按下时：当前焦点元素（非文本框）若还带着键盘留下的环，就静默地去掉；
 *      点进一个被脚本静默聚焦（没画聚焦态）的文本框，则补上聚焦态 —— 和点进普通文本框一致。
 *      「点进文本框」也包括点它外面那层 cursor:text 的外壳（输入框留白 / 内边距，组件在 mousedown 里 focus() 输入框）。
 *   5. 静默切换焦点环时组件收不到 focus/blur，所以在元素上派发冒泡的 FOCUS_RING_EVENT，
 *      要在 JS 里跟踪聚焦态的组件据此重新读取 :focus-visible（ui/Tooltip：键盘聚焦弹出的提示，环被收掉就收起；
 *      其余套件控件的聚焦态都写在 CSS 的 :focus-visible / :has(:focus-visible) 上，浏览器自己会重算）。
 *
 * 键盘导航（Tab、方向键、Enter/空格、Esc、快捷键）照常显示焦点环；鼠标直接点进文本框，
 * Chromium 原生就会给 :focus-visible，所以输入框的聚焦态照常出现。
 * 样式侧的约定：画环/光晕一律写 :focus-visible 或 :has(:focus-visible)，不要写 :focus / :focus-within。
 */
import { FOCUS_RING_EVENT } from "./focusRingEvent";

declare global {
  // TS 5.8 的 lib.dom 还没收录这个字段（HTML 规范已定义，Chromium 已实现）
  interface FocusOptions {
    focusVisible?: boolean;
  }
}

export type InputModality = "keyboard" | "pointer";

/** 焦点策略静默切换某元素的焦点环后，在该元素上派发（冒泡）的事件名（定义在没有副作用的 focusRingEvent.ts） */
export { FOCUS_RING_EVENT };

/** 键盘事件里策略关心的字段（便于纯逻辑测试） */
export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  /** AltGr 按下（欧洲键盘打 @ € 等字符；Windows 上同时报 ctrlKey + altKey） */
  altGraph?: boolean;
}

/** 事件目标的文本编辑类型：single = 单行输入框，multi = 多行（textarea / contenteditable） */
export type EditableKind = "single" | "multi" | null;

/**
 * 一次按键的含义：
 * - none：和界面导航无关（修饰键、媒体 / 音量 / 功能键、打字、文本编辑、复制粘贴）；
 * - mode：用户在用键盘（切到键盘模式，之后的脚本聚焦带环），但不碰当前焦点的环（快捷键、翻页、字母跳转）；
 * - nav：用户在用键盘操作当前焦点（Tab / Enter / 空格 / Esc / 方向键…）：切到键盘模式，并给当前焦点补上环。
 */
export type KeyIntent = "none" | "mode" | "nav";

const MODIFIER_KEYS = new Set([
  "Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "Fn", "FnLock", "Hyper", "Super",
  "CapsLock", "NumLock", "ScrollLock", "Symbol", "SymbolLock",
]);
/** 不是真实按键的 key 值（输入法合成、死键等） */
const NON_KEYS = new Set(["Process", "Unidentified", "Dead", ""]);
/** 操作当前焦点的导航 / 激活键 */
const NAV_KEYS = new Set([
  "Tab", "Enter", " ", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "F6", "ContextMenu",
]);
/** 说明在用键盘、但不针对当前焦点的键（翻页 / 跳到首尾 / 删除） */
const MODE_KEYS = new Set(["Home", "End", "PageUp", "PageDown", "Backspace", "Delete"]);
/** 文本框里这些键会把焦点带走或离开文本框，算「在用键盘导航」 */
const FIELD_NAV_KEYS = new Set(["Tab", "Escape", "F6"]);
/** 单行输入框里的上下键 / 翻页键通常是在组合框、搜索框里挪选项 */
const SINGLE_LINE_NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown"]);
/** 文本编辑快捷键（Ctrl/⌘ + 字母）：只是编辑 / 复制粘贴，不算导航 */
const EDIT_CHORD_KEYS = new Set(["a", "c", "v", "x", "z", "y"]);
/** 文本框里 Ctrl/⌘ + 这些键是按词删除、按词 / 到首尾移动光标、Ctrl+Enter 提交，仍是编辑 */
const FIELD_EDIT_CHORD_KEYS = new Set([
  "Backspace", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter",
]);

const TEXT_INPUT_TYPES = new Set([
  "", "text", "search", "url", "tel", "email", "password", "number",
  "date", "datetime-local", "month", "time", "week",
]);

/** 点在这些元素（或其内部）上是在操作它们本身，不是「点文本框的外壳」 */
const INTERACTIVE_SELECTOR = [
  "button", "a[href]", "input", "select", "textarea", "label", "summary", "[contenteditable]", "[tabindex]",
  "[role=button]", "[role=link]", "[role=menuitem]", "[role=option]", "[role=tab]", "[role=checkbox]",
  "[role=switch]", "[role=radio]",
].join(",");

/** 判断事件目标是不是文本编辑区域（鸭子类型，不依赖 instanceof，方便测试也不怕跨 realm） */
export function editableKind(target: unknown): EditableKind {
  if (!target || typeof target !== "object") return null;
  const el = target as { tagName?: string; type?: string; isContentEditable?: boolean; readOnly?: boolean };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return "multi";
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has(String(el.type ?? "").toLowerCase()) ? "single" : null;
  if (el.isContentEditable) return "multi";
  return null;
}

const isPrintable = (key: string) => [...key].length === 1;
const isEditChord = (e: KeyLike, cmd: boolean) =>
  cmd && !e.altKey && isPrintable(e.key) && EDIT_CHORD_KEYS.has(e.key.toLowerCase());

/**
 * 判断这次按键的含义（见 KeyIntent）。
 * - 单独按修饰键（含 Alt+Tab 切窗口留下的 Alt）、输入法合成中的按键、媒体键 / 音量键 / F 键（F6 除外）/ PrintScreen：none。
 * - 文本框外：Tab / Enter / 空格 / Esc / 方向键 / F6 / 菜单键 → nav；Home / End / 翻页 / 删除、字母跳转 → mode；
 *   快捷键（Ctrl+K 等）→ mode，但 Ctrl/⌘ + A/C/V/X/Z/Y（复制粘贴）→ none。
 * - 文本框内：打字（含 AltGr 字符）、光标移动、Enter 提交 / 换行、按词删除 / 移动 → none；
 *   Tab / Esc / F6 → nav；单行输入框里的 ↑↓ / 翻页（挪组合框选项）→ nav；其它快捷键（Ctrl+K、Alt+↓）→ mode。
 */
export function classifyKey(e: KeyLike, editable: EditableKind): KeyIntent {
  const { key } = e;
  if (e.isComposing || NON_KEYS.has(key) || MODIFIER_KEYS.has(key)) return "none";
  // AltGr 字符是打字，不是 Ctrl+Alt 快捷键
  const chord = !e.altGraph && !!(e.ctrlKey || e.metaKey || e.altKey);
  const cmd = !e.altGraph && !!(e.ctrlKey || e.metaKey);
  const known = NAV_KEYS.has(key) || MODE_KEYS.has(key) || isPrintable(key);
  if (!editable) {
    if (!known) return "none"; // 媒体键、音量键、F1–F12（F6 除外）、PrintScreen……
    if (chord) return isEditChord(e, cmd) ? "none" : "mode";
    return NAV_KEYS.has(key) ? "nav" : "mode";
  }
  if (FIELD_NAV_KEYS.has(key)) return "nav";
  if (chord) {
    if (!known || isEditChord(e, cmd)) return "none";
    if (cmd && FIELD_EDIT_CHORD_KEYS.has(key)) return "none";
    return "mode";
  }
  return editable === "single" && SINGLE_LINE_NAV_KEYS.has(key) ? "nav" : "none";
}

/** 这次按键是否说明用户在用键盘操作界面（classifyKey 不是 none） */
export function keySignalsKeyboard(e: KeyLike, editable: EditableKind): boolean {
  return classifyKey(e, editable) !== "none";
}

/** 调用方没有明确指定 focusVisible 时，按输入方式补上 */
export function resolveFocusOptions(opts: FocusOptions | undefined, keyboard: boolean): FocusOptions {
  if (opts && typeof opts === "object" && "focusVisible" in opts) return opts;
  return { ...(opts ?? {}), focusVisible: keyboard };
}

type FocusFn = (this: Element, options?: FocusOptions) => void;
interface FocusableProto { focus: FocusFn }
interface DialogProto { showModal: (this: Element) => void }
interface Listenable {
  addEventListener(type: string, listener: (e: Event) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (e: Event) => void, options?: boolean | EventListenerOptions): void;
}

/** 安装环境（真实环境由 installFocusPolicy 从 window 组装，测试里传假的） */
export interface FocusPolicyEnv {
  target: Listenable;
  root: { dataset: Record<string, string | undefined> } | null;
  focusProtos: FocusableProto[];
  dialogProto?: DialogProto | null;
  activeElement: () => Element | null;
  /** 元素是否显示文本光标（cursor: text）——用来认出「输入框外壳」 */
  isTextCursor?: (el: Element) => boolean;
  /** 排到当前任务之后执行（默认 setTimeout 0）：界定「这次按下」的范围 */
  schedule?: (fn: () => void) => void;
}

export interface FocusPolicy {
  readonly modality: InputModality;
  setModality(m: InputModality): void;
}

const FOCUS_EVENTS = ["focus", "blur", "focusin", "focusout"] as const;

export function createFocusPolicy(env: FocusPolicyEnv): FocusPolicy {
  let keyboard = false;
  /** 当前这次指针按下的目标（只在 pointerdown 到同一任务结束之间有值，覆盖紧随其后的 mousedown） */
  let pressTarget: Element | null = null;
  const originals = new Map<FocusableProto, FocusFn>();
  const schedule = env.schedule ?? ((fn: () => void) => { setTimeout(fn, 0); });
  const setModality = (m: InputModality) => {
    keyboard = m === "keyboard";
    if (env.root) env.root.dataset.input = m;
  };
  setModality("pointer");

  const rawFocus = (el: Element, opts: FocusOptions) => {
    for (const [proto, orig] of originals) if (proto.isPrototypeOf(el)) return orig.call(el, opts);
    (el as HTMLElement).focus(opts);
  };

  const matchesFocusVisible = (el: Element) => {
    try { return el.matches(":focus-visible"); } catch { return false; }
  };

  const notify = (el: Element) => {
    const d = el as Partial<EventTarget>;
    if (typeof d.dispatchEvent !== "function" || typeof Event !== "function") return;
    try { d.dispatchEvent(new Event(FOCUS_RING_EVENT, { bubbles: true })); } catch { /* 忽略 */ }
  };

  /**
   * 不改变焦点归属、只切换焦点环：blur 再以指定的 focusVisible 聚焦回来（已聚焦时 focus() 是空操作，只能这样）。
   * 期间在 window 捕获阶段拦掉 focus/blur 事件，组件看不到这次「失焦」（不会误关弹层、不会误标 touched）；
   * 完成后派发 FOCUS_RING_EVENT，让跟踪聚焦态的组件刷新。
   */
  const swapRing = (el: Element, focusVisible: boolean) => {
    const swallow = (e: Event) => e.stopImmediatePropagation();
    for (const t of FOCUS_EVENTS) env.target.addEventListener(t, swallow, true);
    try {
      (el as HTMLElement).blur();
      rawFocus(el, { preventScroll: true, focusVisible });
    } finally {
      for (const t of FOCUS_EVENTS) env.target.removeEventListener(t, swallow, true);
    }
    notify(el);
  };

  /**
   * 用户点的是不是文本框 field 的「外壳」：点击目标显示文本光标，且从它到包住 field 的那层祖先之间没有别的可交互元素
   * （例如 AI 输入区的留白 / 内边距：组件在 mousedown 里 preventDefault 再 focus() 输入框）。
   */
  const pressedFieldShell = (t: Element, field: Element): boolean => {
    if (!env.isTextCursor || t === field) return false;
    let w: Element | null = t;
    while (w && !w.contains(field)) w = w.parentElement;
    if (!w) return false;
    let hit: Element | null = null;
    try { hit = t.closest(INTERACTIVE_SELECTOR); } catch { /* 忽略 */ }
    if (hit && w.contains(hit)) return false;
    try { return env.isTextCursor(t); } catch { return false; }
  };

  // 只认真实输入：脚本派发的合成 pointerdown（isTrusted=false，例如手势库在 Enter 时模拟一次按压）不能当成鼠标
  const synthetic = (ev: Event) => ev.isTrusted === false;

  const intentOf = (ev: Event): KeyIntent => {
    const e = ev as KeyboardEvent;
    let altGraph = false;
    try { altGraph = typeof e.getModifierState === "function" && e.getModifierState("AltGraph"); } catch { /* 忽略 */ }
    return classifyKey(
      { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, isComposing: e.isComposing, altGraph },
      editableKind(e.target),
    );
  };

  /**
   * 有些和界面无关的键（如音量键）Chromium 也会算作「键盘交互」，给当前焦点补上 :focus-visible ——
   * 时机不固定（keydown 之后、或 keyup 时才补）。指针模式下非文本元素本不该带环，排到这次按键之后撤掉。
   * 指针模式下非文本元素的环只可能是这样来的：点击会收起环、脚本聚焦按指针模式不带环。
   */
  const undoStrayRing = () => {
    const ae = env.activeElement();
    if (keyboard || !ae || editableKind(ae)) return;
    schedule(() => {
      if (!keyboard && env.activeElement() === ae && matchesFocusVisible(ae)) swapRing(ae, false);
    });
  };

  env.target.addEventListener("keyup", (ev) => {
    if (synthetic(ev) || keyboard) return;
    if (intentOf(ev) === "none") undoStrayRing();
  }, true);

  env.target.addEventListener("keydown", (ev) => {
    if (synthetic(ev)) return;
    const intent = intentOf(ev);
    if (intent === "none") {
      undoStrayRing();
      return;
    }
    setModality("keyboard");
    // 用户开始用键盘操作当前焦点（比如鼠标点过的按钮上按 Enter / Esc / 方向键）：让它显示焦点环。
    // 快捷键、翻页、字母跳转不在此列 —— 它们要么不碰当前焦点，要么自己 focus() 到别处（届时已是键盘模式）。
    if (intent !== "nav") return;
    const ae = env.activeElement();
    if (ae && ae !== (ae.ownerDocument?.body ?? null) && !matchesFocusVisible(ae)) swapRing(ae, true);
  }, true);

  env.target.addEventListener("pointerdown", (ev) => {
    if (synthetic(ev)) return;
    setModality("pointer");
    const t = (ev.target ?? null) as Element | null;
    const primary = ((ev as PointerEvent).button ?? 0) === 0;
    if (primary && t) {
      pressTarget = t;
      schedule(() => { if (pressTarget === t) pressTarget = null; });
    }
    const ae = env.activeElement();
    if (!ae || ae === (ae.ownerDocument?.body ?? null)) return;
    const fv = matchesFocusVisible(ae);
    if (!editableKind(ae)) {
      // 鼠标一按下就收起键盘留下的环（按钮、行等非文本元素）
      if (fv) swapRing(ae, false);
    } else if (!fv && t && (ae.contains(t as Node) || (primary && pressedFieldShell(t, ae)))) {
      // 点进（或点到外壳上）一个「被脚本静默聚焦」的文本框：和点进普通文本框一样显示聚焦态
      swapRing(ae, true);
    }
  }, true);

  for (const proto of env.focusProtos) {
    const orig = proto.focus;
    originals.set(proto, orig);
    proto.focus = function (this: Element, opts?: FocusOptions) {
      let o = resolveFocusOptions(opts, keyboard);
      // 用户按在文本框（或它的外壳）上、组件随即 focus() 输入框：等同点进文本框，照常显示聚焦态
      if (
        !o.focusVisible && o !== opts && pressTarget && editableKind(this) &&
        (this.contains(pressTarget) || pressedFieldShell(pressTarget, this))
      ) {
        o = { ...o, focusVisible: true };
      }
      return orig.call(this, o);
    };
  }

  if (env.dialogProto) {
    const showModal = env.dialogProto.showModal;
    env.dialogProto.showModal = function (this: Element) {
      const r = showModal.call(this);
      const ae = env.activeElement();
      // 包括对话框没有可聚焦子元素、聚焦到自身的情况
      if (!keyboard && ae && this.contains(ae) && matchesFocusVisible(ae)) swapRing(ae, false);
      return r;
    };
  }

  return {
    get modality() { return keyboard ? "keyboard" : "pointer"; },
    setModality,
  };
}

const INSTALLED = Symbol.for("screenmemo.focusPolicy");

/** 在当前窗口安装（幂等：HMR 重新执行模块也只装一次） */
export function installFocusPolicy(): FocusPolicy | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const w = window as unknown as Record<symbol, FocusPolicy | undefined>;
  const existing = w[INSTALLED];
  if (existing) return existing;
  const protos: FocusableProto[] = [HTMLElement.prototype as unknown as FocusableProto];
  if (typeof SVGElement !== "undefined") protos.push(SVGElement.prototype as unknown as FocusableProto);
  const policy = createFocusPolicy({
    target: window,
    root: document.documentElement,
    focusProtos: protos,
    dialogProto: typeof HTMLDialogElement !== "undefined" ? (HTMLDialogElement.prototype as unknown as DialogProto) : null,
    activeElement: () => document.activeElement,
    isTextCursor: (el) => getComputedStyle(el).cursor === "text",
  });
  w[INSTALLED] = policy;
  return policy;
}

installFocusPolicy();
