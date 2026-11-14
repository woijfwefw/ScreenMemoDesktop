import { describe, expect, it } from "vitest";
import {
  classifyKey,
  createFocusPolicy,
  editableKind,
  keySignalsKeyboard,
  FOCUS_RING_EVENT,
  resolveFocusOptions,
  type FocusPolicyEnv,
} from "./focusPolicy";

describe("按键是否算「在用键盘」", () => {
  it("单独按修饰键、输入法合成不算（Alt+Tab 切回窗口不会触发焦点环）", () => {
    for (const key of ["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph"]) {
      expect(keySignalsKeyboard({ key }, null)).toBe(false);
    }
    expect(keySignalsKeyboard({ key: "Process" }, null)).toBe(false);
    expect(keySignalsKeyboard({ key: "a", isComposing: true }, "single")).toBe(false);
    expect(keySignalsKeyboard({ key: "Enter", isComposing: true }, null)).toBe(false);
  });

  it("文本框外：导航 / 激活键算 nav，翻页 / 首尾 / 字母跳转 / 快捷键只切模式", () => {
    for (const key of ["Tab", "ArrowDown", "ArrowLeft", "Enter", " ", "Escape", "F6", "ContextMenu"]) {
      expect(classifyKey({ key }, null)).toBe("nav");
    }
    for (const key of ["Home", "End", "PageUp", "PageDown", "Delete", "a", "/"]) {
      expect(classifyKey({ key }, null)).toBe("mode");
    }
    expect(classifyKey({ key: "k", ctrlKey: true }, null)).toBe("mode");
    expect(classifyKey({ key: "Tab", ctrlKey: true }, null)).toBe("mode");
    expect(classifyKey({ key: "ArrowLeft", altKey: true }, null)).toBe("mode");
    expect(keySignalsKeyboard({ key: "Tab" }, null)).toBe(true);
  });

  it("媒体键、音量键、F 键（F6 除外）、PrintScreen、复制粘贴快捷键都不算", () => {
    for (const key of [
      "AudioVolumeUp", "AudioVolumeMute", "MediaPlayPause", "MediaTrackNext", "BrowserBack",
      "LaunchMail", "F1", "F5", "F12", "PrintScreen", "Pause", "Insert",
    ]) {
      expect(classifyKey({ key }, null)).toBe("none");
      expect(classifyKey({ key }, "single")).toBe("none");
    }
    for (const key of ["c", "v", "a", "x", "z", "y", "C"]) {
      expect(classifyKey({ key, ctrlKey: true }, null)).toBe("none");
      expect(classifyKey({ key, metaKey: true }, null)).toBe("none");
    }
    expect(classifyKey({ key: "F4", altKey: true }, null)).toBe("none");
  });

  it("文本框里打字、移动光标、Enter 不算", () => {
    for (const key of ["a", " ", "Enter", "Backspace", "ArrowLeft", "ArrowRight", "Home", "End"]) {
      expect(keySignalsKeyboard({ key }, "single")).toBe(false);
      expect(keySignalsKeyboard({ key }, "multi")).toBe(false);
    }
    // 编辑快捷键
    for (const key of ["a", "c", "v", "x", "z", "y", "V"]) {
      expect(keySignalsKeyboard({ key, ctrlKey: true }, "single")).toBe(false);
      expect(keySignalsKeyboard({ key, metaKey: true }, "multi")).toBe(false);
    }
  });

  it("文本框里离开 / 导航的键算：Tab、Esc、F6、其它快捷键", () => {
    for (const key of ["Tab", "Escape", "F6"]) {
      expect(keySignalsKeyboard({ key }, "single")).toBe(true);
      expect(keySignalsKeyboard({ key }, "multi")).toBe(true);
    }
    expect(keySignalsKeyboard({ key: "k", ctrlKey: true }, "single")).toBe(true);
    expect(keySignalsKeyboard({ key: "a", altKey: true }, "multi")).toBe(true);
  });

  it("文本框里按词删除 / 移动、Ctrl+Enter、AltGr 字符只是编辑", () => {
    for (const key of ["Backspace", "Delete", "ArrowLeft", "ArrowRight", "Home", "End", "Enter"]) {
      expect(classifyKey({ key, ctrlKey: true }, "single")).toBe("none");
      expect(classifyKey({ key, ctrlKey: true }, "multi")).toBe("none");
    }
    // AltGr+Q（德语键盘的 @）：Windows 报 ctrlKey + altKey
    expect(classifyKey({ key: "@", ctrlKey: true, altKey: true, altGraph: true }, "single")).toBe("none");
    expect(classifyKey({ key: "€", ctrlKey: true, altKey: true, altGraph: true }, "multi")).toBe("none");
    // Alt+↓ 打开组合框：算在用键盘
    expect(classifyKey({ key: "ArrowDown", altKey: true }, "single")).toBe("mode");
    expect(classifyKey({ key: "ArrowDown" }, "single")).toBe("nav");
  });

  it("单行输入框里 ↑↓ / 翻页（组合框挪选项）算，多行里只是移动光标", () => {
    for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown"]) {
      expect(keySignalsKeyboard({ key }, "single")).toBe(true);
      expect(keySignalsKeyboard({ key }, "multi")).toBe(false);
    }
  });
});

describe("文本编辑区域识别", () => {
  it("区分单行 / 多行 / 非文本", () => {
    expect(editableKind({ tagName: "INPUT", type: "text" })).toBe("single");
    expect(editableKind({ tagName: "input", type: "search" })).toBe("single");
    expect(editableKind({ tagName: "INPUT", type: "" })).toBe("single");
    expect(editableKind({ tagName: "INPUT", type: "checkbox" })).toBe(null);
    expect(editableKind({ tagName: "INPUT", type: "range" })).toBe(null);
    expect(editableKind({ tagName: "TEXTAREA" })).toBe("multi");
    expect(editableKind({ tagName: "DIV", isContentEditable: true })).toBe("multi");
    expect(editableKind({ tagName: "BUTTON" })).toBe(null);
    expect(editableKind({ tagName: "SELECT" })).toBe(null);
    expect(editableKind(null)).toBe(null);
    expect(editableKind({})).toBe(null);
  });
});

describe("focus() 选项补全", () => {
  it("没指定 focusVisible 时按模式补上，保留其它选项", () => {
    expect(resolveFocusOptions(undefined, false)).toEqual({ focusVisible: false });
    expect(resolveFocusOptions({ preventScroll: true }, true)).toEqual({ preventScroll: true, focusVisible: true });
  });
  it("调用方明确指定的 focusVisible 原样尊重", () => {
    const opts = { preventScroll: true, focusVisible: true };
    expect(resolveFocusOptions(opts, false)).toBe(opts);
    expect(resolveFocusOptions({ focusVisible: false }, true)).toEqual({ focusVisible: false });
  });
});

/* ---------- 假 DOM：window 捕获监听先于组件自己的监听执行 ---------- */

type Listener = { fn: (e: Event) => void; capture: boolean };
class FakeWindow {
  listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((l) => !(l.fn === fn && l.capture === capture)));
  }
  dispatch(type: string, props: Record<string, unknown> = {}) {
    let stopped = false;
    const e = { type, ...props, stopImmediatePropagation: () => { stopped = true; } } as unknown as Event;
    const list = [...(this.listeners.get(type) ?? [])];
    for (const l of [...list.filter((x) => x.capture), ...list.filter((x) => !x.capture)]) {
      if (stopped) break;
      l.fn(e);
    }
  }
}

function setup() {
  const win = new FakeWindow();
  const root = { dataset: {} as Record<string, string | undefined> };
  const body = { tagName: "BODY" };
  const calls: { el: FakeEl; opts: FocusOptions | undefined }[] = [];
  const pending: (() => void)[] = [];
  const flush = () => { for (const fn of pending.splice(0)) fn(); };
  let active: FakeEl | null = null;
  interface FakeEl {
    tagName: string;
    type?: string;
    fv: boolean;
    kids: FakeEl[];
    parentElement: FakeEl | null;
    textCursor?: boolean;
    interactive?: boolean;
    events: string[];
    closest(sel: string): FakeEl | null;
    dispatchEvent(e: Event): boolean;
    ownerDocument: { body: unknown };
    matches(sel: string): boolean;
    contains(x: unknown): boolean;
    blur(): void;
    focus(opts?: FocusOptions): void;
  }
  const proto = {
    focus(this: FakeEl, opts?: FocusOptions) {
      calls.push({ el: this, opts });
      if (active === this) return; // 已聚焦时 focus() 是空操作（和 Chromium 一致）
      active = this;
      this.fv = opts?.focusVisible ?? true; // 没给选项时模拟 Chromium「无交互即带环」
      win.dispatch("focus", { target: this });
    },
  };
  // 和真实 DOM 一样：HTMLDialogElement 继承 HTMLElement.prototype.focus
  const dialogProto = Object.assign(Object.create(proto) as typeof proto, {
    showModal(this: FakeEl) {
      // 模拟原生 showModal：自动聚焦第一个子元素，没交互时带环
      const first = this.kids[0] ?? this; // 没有可聚焦子元素时聚焦对话框自身
      active = first;
      first.fv = true;
    },
  });
  const make = (tagName: string, extra: Partial<FakeEl> = {}, p: object = proto): FakeEl => {
    const el = Object.create(p) as FakeEl;
    Object.assign(el, {
      tagName, fv: false, kids: [], ownerDocument: { body },
      matches(this: FakeEl, sel: string) { return sel === ":focus-visible" && active === this && this.fv; },
      parentElement: null, events: [],
      contains(this: FakeEl, x: unknown): boolean { return x === this || this.kids.some((k) => k.contains(x)); },
      closest(this: FakeEl) {
        for (let e: FakeEl | null = this; e; e = e.parentElement) if (e.interactive || e.tagName === "BUTTON") return e;
        return null;
      },
      dispatchEvent(this: FakeEl, e: Event) { this.events.push(e.type); return true; },
      blur(this: FakeEl) { if (active === this) { active = null; this.fv = false; win.dispatch("blur", { target: this }); } },
      ...extra,
    });
    for (const k of el.kids) k.parentElement = el;
    return el;
  };
  const env: FocusPolicyEnv = {
    target: win,
    root,
    focusProtos: [proto as never],
    dialogProto: dialogProto as never,
    activeElement: () => active as unknown as Element | null,
    isTextCursor: (el) => !!(el as unknown as FakeEl).textCursor,
    schedule: (fn) => { pending.push(fn); },
  };
  const policy = createFocusPolicy(env);
  return { win, root, calls, policy, make, dialogProto, proto, flush, getActive: () => active };
}

describe("焦点策略（安装后）", () => {
  it("初始是指针模式：启动时 autoFocus / focus() 不带焦点环", () => {
    const { root, policy, make } = setup();
    expect(policy.modality).toBe("pointer");
    expect(root.dataset.input).toBe("pointer");
    const btn = make("BUTTON");
    btn.focus();
    expect(btn.matches(":focus-visible")).toBe(false);
  });

  it("按 Tab 后进入键盘模式，脚本聚焦带环；鼠标按下回到指针模式", () => {
    const { win, root, policy, make } = setup();
    win.dispatch("keydown", { key: "Tab", target: null });
    expect(policy.modality).toBe("keyboard");
    expect(root.dataset.input).toBe("keyboard");
    const a = make("BUTTON");
    a.focus();
    expect(a.matches(":focus-visible")).toBe(true);

    win.dispatch("pointerdown", { target: a });
    expect(policy.modality).toBe("pointer");
    const b = make("BUTTON");
    b.focus({ preventScroll: true });
    expect(b.matches(":focus-visible")).toBe(false);
  });

  it("忽略合成事件：motion 在 Enter 时派发的 pointerdown 不会切回指针模式", () => {
    const { win, policy } = setup();
    win.dispatch("keydown", { key: "Enter", target: null });
    win.dispatch("pointerdown", { target: null, isTrusted: false });
    expect(policy.modality).toBe("keyboard");
    win.dispatch("keydown", { key: "Tab", target: null });
    win.dispatch("pointerdown", { target: null, isTrusted: true });
    expect(policy.modality).toBe("pointer");
    win.dispatch("keydown", { key: "Tab", target: null, isTrusted: false });
    expect(policy.modality).toBe("pointer");
  });

  it("单独按修饰键不切换模式", () => {
    const { win, policy } = setup();
    win.dispatch("keydown", { key: "Alt", target: null });
    win.dispatch("keydown", { key: "Shift", target: null });
    expect(policy.modality).toBe("pointer");
  });

  it("在文本框里打字不切换模式，Tab 才切换", () => {
    const { win, policy, make } = setup();
    const input = make("INPUT", { type: "text" });
    win.dispatch("keydown", { key: "a", target: input });
    win.dispatch("keydown", { key: "Enter", target: input });
    expect(policy.modality).toBe("pointer");
    win.dispatch("keydown", { key: "Tab", target: input });
    expect(policy.modality).toBe("keyboard");
  });

  it("调用方明确传 focusVisible 时不覆盖", () => {
    const { calls, make } = setup();
    const el = make("INPUT", { type: "text" });
    el.focus({ focusVisible: true });
    expect(calls.at(-1)?.opts).toEqual({ focusVisible: true });
    expect(el.matches(":focus-visible")).toBe(true);
  });

  it("鼠标按下时静默去掉键盘留下的环，组件收不到 blur/focus", () => {
    const { win, make, getActive } = setup();
    const seen: string[] = [];
    win.addEventListener("blur", () => seen.push("blur"));
    win.addEventListener("focus", () => seen.push("focus"));
    win.dispatch("keydown", { key: "Tab", target: null });
    const btn = make("BUTTON");
    btn.focus();
    seen.length = 0;
    expect(btn.matches(":focus-visible")).toBe(true);

    win.dispatch("pointerdown", { target: btn });
    expect(getActive()).toBe(btn);
    expect(btn.matches(":focus-visible")).toBe(false);
    expect(seen).toEqual([]);
    // 拦截监听用完即撤：之后正常的焦点事件照常送达
    make("BUTTON").focus();
    expect(seen).toEqual(["focus"]);
  });

  it("鼠标按下不动文本框的聚焦态", () => {
    const { win, make } = setup();
    win.dispatch("keydown", { key: "Tab", target: null });
    const input = make("INPUT", { type: "text" });
    input.focus();
    win.dispatch("pointerdown", { target: input });
    expect(input.matches(":focus-visible")).toBe(true);
  });

  it("在鼠标聚焦的按钮上按 Enter / Esc：补上焦点环（组件收不到 blur/focus）；组合快捷键不补", () => {
    const { win, make } = setup();
    const seen: string[] = [];
    win.addEventListener("blur", () => seen.push("blur"));
    win.addEventListener("focus", () => seen.push("focus"));
    const btn = make("BUTTON");
    btn.focus();
    seen.length = 0;
    win.dispatch("keydown", { key: "c", ctrlKey: true, target: btn });
    expect(btn.matches(":focus-visible")).toBe(false);
    win.dispatch("keydown", { key: "Escape", target: btn });
    expect(btn.matches(":focus-visible")).toBe(true);
    expect(seen).toEqual([]);
  });

  it("点进被脚本静默聚焦的文本框：补上聚焦态，组件同样收不到 blur/focus", () => {
    const { win, make } = setup();
    const seen: string[] = [];
    win.addEventListener("blur", () => seen.push("blur"));
    win.addEventListener("focus", () => seen.push("focus"));
    const input = make("INPUT", { type: "search" });
    input.focus(); // 挂载时 autoFocus（指针模式）
    expect(input.matches(":focus-visible")).toBe(false);
    seen.length = 0;
    win.dispatch("pointerdown", { target: make("SPAN") }); // 点在别处：不动它
    expect(input.matches(":focus-visible")).toBe(false);
    win.dispatch("pointerdown", { target: input });
    expect(input.matches(":focus-visible")).toBe(true);
    expect(seen).toEqual([]);
  });

  it("指针模式下 showModal 自动聚焦的元素去掉环；键盘模式保留", () => {
    const { win, make, dialogProto } = setup();
    const inner = make("BUTTON");
    const dlg = make("DIALOG", { kids: [inner] }, dialogProto);
    (dlg as unknown as { showModal(): void }).showModal();
    expect(inner.matches(":focus-visible")).toBe(false);

    inner.blur();
    win.dispatch("keydown", { key: "Enter", target: null });
    const inner2 = make("BUTTON");
    const dlg2 = make("DIALOG", { kids: [inner2] }, dialogProto);
    (dlg2 as unknown as { showModal(): void }).showModal();
    expect(inner2.matches(":focus-visible")).toBe(true);
  });

  it("showModal 聚焦到对话框自身（没有可聚焦子元素）时同样去掉环", () => {
    const { make, dialogProto, getActive } = setup();
    const dlg = make("DIALOG", { kids: [] }, dialogProto);
    (dlg as unknown as { showModal(): void }).showModal();
    expect(getActive()).toBe(dlg);
    expect(dlg.matches(":focus-visible")).toBe(false);
  });

  it("媒体键 / F 键不给鼠标点过的按钮补环，也不切到键盘模式", () => {
    const { win, policy, make } = setup();
    const btn = make("BUTTON");
    btn.focus();
    for (const key of ["AudioVolumeUp", "MediaPlayPause", "F5", "PrintScreen"]) {
      win.dispatch("keydown", { key, target: btn });
    }
    win.dispatch("keydown", { key: "c", ctrlKey: true, target: btn });
    expect(policy.modality).toBe("pointer");
    expect(btn.matches(":focus-visible")).toBe(false);
  });

  it("音量键松开时 Chromium 才补上的环：排到按键之后撤掉（keydown / keyup 都兜）", () => {
    const { win, policy, make, flush, getActive } = setup();
    const btn = make("BUTTON");
    btn.focus();
    win.dispatch("keydown", { key: "AudioVolumeUp", target: btn });
    flush(); // keydown 之后还没有环：什么都不做
    expect(btn.matches(":focus-visible")).toBe(false);
    btn.fv = true; // 模拟 Chromium 在 keyup 时补环
    win.dispatch("keyup", { key: "AudioVolumeUp", target: btn });
    flush();
    expect(policy.modality).toBe("pointer");
    expect(btn.matches(":focus-visible")).toBe(false);
    expect(getActive()).toBe(btn); // 只撤环，焦点不挪走
  });

  it("键盘模式下的 keyup 不撤环", () => {
    const { win, make, flush } = setup();
    const btn = make("BUTTON");
    btn.focus();
    win.dispatch("keydown", { key: "Tab", target: null });
    btn.focus();
    expect(btn.matches(":focus-visible")).toBe(true);
    win.dispatch("keyup", { key: "AudioVolumeUp", target: btn });
    flush();
    expect(btn.matches(":focus-visible")).toBe(true);
  });

  it("翻页 / 快捷键切到键盘模式但不给当前焦点补环；方向键补环", () => {
    const { win, policy, make } = setup();
    const btn = make("BUTTON");
    btn.focus();
    win.dispatch("keydown", { key: "PageDown", target: btn });
    expect(policy.modality).toBe("keyboard");
    expect(btn.matches(":focus-visible")).toBe(false);
    win.dispatch("keydown", { key: "ArrowDown", target: btn });
    expect(btn.matches(":focus-visible")).toBe(true);
  });

  it("文本框里 AltGr 打字、Ctrl+Backspace 不切到键盘模式", () => {
    const { win, policy, make } = setup();
    const input = make("INPUT", { type: "text" });
    win.dispatch("keydown", { key: "@", ctrlKey: true, altKey: true, target: input, getModifierState: (k: string) => k === "AltGraph" });
    win.dispatch("keydown", { key: "Backspace", ctrlKey: true, target: input });
    expect(policy.modality).toBe("pointer");
  });

  it("静默切换焦点环后在元素上派发 FOCUS_RING_EVENT", () => {
    const { win, make } = setup();
    const input = make("INPUT", { type: "text" });
    input.focus();
    expect(input.events).toEqual([]);
    win.dispatch("keydown", { key: "ArrowUp", target: input });
    expect(input.matches(":focus-visible")).toBe(true);
    expect(input.events).toEqual([FOCUS_RING_EVENT]);
  });

  it("按在文本框的 cursor:text 外壳上：组件随即 focus() 输入框时显示聚焦态", () => {
    const { win, make, flush } = setup();
    const textarea = make("TEXTAREA");
    const shell = make("DIV", { kids: [textarea], textCursor: true });
    win.dispatch("pointerdown", { target: shell, button: 0 });
    textarea.focus(); // ComposerRoot 在 mousedown 里 preventDefault + input.focus()
    expect(textarea.matches(":focus-visible")).toBe(true);
    flush();

    // 按下结束后的脚本聚焦（比如 rAF 里自动聚焦）照旧不带环
    textarea.blur();
    textarea.focus();
    expect(textarea.matches(":focus-visible")).toBe(false);
  });

  it("文本框已被静默聚焦时，按在外壳上补上聚焦态；按在外壳里的按钮上不补", () => {
    const { win, make } = setup();
    const textarea = make("TEXTAREA");
    const send = make("BUTTON", { textCursor: true });
    const shell = make("DIV", { kids: [textarea, send], textCursor: true });
    textarea.focus();
    expect(textarea.matches(":focus-visible")).toBe(false);
    win.dispatch("pointerdown", { target: send, button: 0 });
    expect(textarea.matches(":focus-visible")).toBe(false);
    win.dispatch("pointerdown", { target: shell, button: 0 });
    expect(textarea.matches(":focus-visible")).toBe(true);
  });

  it("按在不显示文本光标的容器上、或按下的是按钮时，随后的 focus() 不带环", () => {
    const { win, make, flush } = setup();
    const input = make("INPUT", { type: "search" });
    const panel = make("DIV", { kids: [input] });
    win.dispatch("pointerdown", { target: panel, button: 0 });
    input.focus();
    expect(input.matches(":focus-visible")).toBe(false);
    flush();
    input.blur();

    const opener = make("BUTTON");
    make("DIV", { kids: [opener, input], textCursor: true });
    win.dispatch("pointerdown", { target: opener, button: 0 });
    input.focus(); // 点按钮打开弹层后自动聚焦搜索框
    expect(input.matches(":focus-visible")).toBe(false);
  });
});
