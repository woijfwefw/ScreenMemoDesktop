/**
 * Tooltip 和焦点策略（focusPolicy）配合的运行时行为：真的用 react-dom/client 挂载，DOM 是 testing/miniDom
 * （打开焦点事件、showModal 自动聚焦第一个可聚焦元素且带 :focus-visible —— Chromium 在页面还没交互过、
 * 或刚从带环的元素用脚本挪焦点时就是这样），焦点策略是真的那份（导入即安装）。
 *
 * 回归：指针模式下点一张不可聚焦的缩略图打开大图，showModal 自动聚焦右上角的关闭按钮，这一下带着焦点环，
 * Tooltip 的 onFocus 看到 :focus-visible 就弹出「关闭」；随后焦点策略静默去掉焦点环（吞掉 blur / focus），
 * Tooltip 收不到 blur，提示就一直挂在大图上。现在它听 FOCUS_RING_EVENT，环没了就收起。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MiniDialog, MiniElement, installMiniDom, miniEvent, nodeLabel, setMiniLayout } from "../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const dom = installMiniDom({ focusEvents: true, dialogAutofocus: { focusVisible: true } });
const { document } = dom;
// 焦点策略导入即安装：会包 MiniElement.prototype.focus 和 MiniDialog.prototype.showModal，测完还原
const origFocus = MiniElement.prototype.focus;
const origShowModal = MiniDialog.prototype.showModal;
const { FOCUS_RING_EVENT } = await import("../focusPolicy");
const { createElement: h, Fragment, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Lightbox } = await import("./Dialog");
const { IconButton } = await import("./IconButton");

// 都给一个看得见的盒子：提示贴着锚点摆，锚点没尺寸会被当成「看不见」立刻收起
setMiniLayout(() => ({ rect: { left: 100, top: 100, width: 40, height: 30 }, offsetWidth: 60, offsetHeight: 24 }));

type Root = ReturnType<typeof createRoot>;
const roots: Root[] = [];
function mount(el: Parameters<Root["render"]>[0]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  roots.push(root);
  flushSync(() => root.render(el));
  return container;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const tips = () => document.querySelectorAll("div").filter((e) => e.getAttribute("role") === "tooltip");
const openTips = () => tips().filter((e) => e.matches(":popover-open"));

afterEach(async () => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  for (const node of document.body.childNodes.slice()) document.body.removeChild(node);
  document.activeElement = document.body;
  document.focusVisible = false;
  // 回到指针模式（焦点策略按 pointerdown 记输入方式）
  document.body.dispatchEvent(miniEvent("pointerdown"));
  await settle();
});

afterAll(async () => {
  await settle();
  MiniElement.prototype.focus = origFocus;
  MiniDialog.prototype.showModal = origShowModal;
  dom.uninstall();
});

describe("Tooltip：焦点环被焦点策略静默收掉就收起", () => {
  it("键盘聚焦弹出的提示：FOCUS_RING_EVENT 时锚点已经没有 :focus-visible → 收起", async () => {
    mount(h(IconButton, { label: "关闭", icon: h("svg") }));
    const btn = document.querySelector("button") as MiniElement;
    btn.focus({ focusVisible: true });
    await settle();
    expect(openTips()).toHaveLength(1);

    // 焦点策略的 swapRing：焦点还在按钮上、环没了，期间的 blur / focus 被吞掉，只派发 FOCUS_RING_EVENT
    document.focusVisible = false;
    btn.dispatchEvent(new Event(FOCUS_RING_EVENT, { bubbles: true }) as never);
    await settle();
    expect(openTips()).toHaveLength(0);
  });

  it("环还在（FOCUS_RING_EVENT 时仍是 :focus-visible）：提示留着", async () => {
    mount(h(IconButton, { label: "关闭", icon: h("svg") }));
    const btn = document.querySelector("button") as MiniElement;
    btn.focus({ focusVisible: true });
    await settle();
    btn.dispatchEvent(new Event(FOCUS_RING_EVENT, { bubbles: true }) as never);
    await settle();
    expect(openTips()).toHaveLength(1);
  });

  it("指针模式下点不可聚焦的缩略图打开大图：showModal 自动聚焦关闭按钮，环被收掉，「关闭」提示不挂在大图上", async () => {
    function Thumb() {
      const [open, setOpen] = useState(false);
      return h(
        Fragment,
        null,
        h("img", { id: "thumb", alt: "", onClick: () => setOpen(true) }),
        h(Lightbox, { open, onClose: () => setOpen(false), src: "data:image/png;base64,AA==", alt: "附件预览" }),
      );
    }
    mount(h(Thumb));
    const thumb = document.getElementById("thumb") as MiniElement;
    thumb.dispatchEvent(miniEvent("pointerdown"));
    thumb.click();
    await settle();
    const dlg = document.querySelector("dialog") as MiniDialog;
    expect(dlg?.open).toBe(true);
    // 自动聚焦落在关闭按钮上，环已经被焦点策略收掉
    expect(nodeLabel(document.activeElement)).toContain("ui-lightbox-close");
    expect((document.activeElement as MiniElement).matches(":focus-visible")).toBe(false);
    expect(openTips()).toHaveLength(0);
    // 过一会儿也不会冒出来
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(openTips()).toHaveLength(0);
  });

  it("键盘打开大图（键盘模式）：自动聚焦带环，「关闭」提示照常出现", async () => {
    function Tile() {
      const [open, setOpen] = useState(false);
      return h(
        Fragment,
        null,
        h("button", { id: "tile", onClick: () => setOpen(true) }, "缩略图"),
        h(Lightbox, { open, onClose: () => setOpen(false), src: "data:image/png;base64,AA==", alt: "附件预览" }),
      );
    }
    mount(h(Tile));
    const tile = document.getElementById("tile") as MiniElement;
    tile.focus({ focusVisible: true });
    tile.dispatchEvent(miniEvent("keydown", { key: "Enter" }));
    tile.click();
    await settle();
    expect((document.querySelector("dialog") as MiniDialog)?.open).toBe(true);
    expect((document.activeElement as MiniElement).matches(":focus-visible")).toBe(true);
    expect(openTips()).toHaveLength(1);
  });
});
