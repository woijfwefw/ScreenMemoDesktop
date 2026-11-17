/**
 * 套件 Dialog / Lightbox 的运行时行为（真的用 react-dom/client 挂载，DOM 是 testing/miniDom 的极简实现）：
 * 静态渲染看不出来的那部分 —— showModal 有没有真的调用、什么时候调用、卸载时 close() 的时机和焦点归还、浮层栈。
 *
 * 回归：showModal 原先放在 <dialog> 里一个子组件的 useLayoutEffect 里。React 提交时先跑子组件的 layout effect、
 * 再挂宿主元素的 ref，那时 ref 还是 null —— 对话框从来没打开过（附件大图、生成图大图、动态页的对话框都看不到），
 * 却照样压了一层进浮层栈，AI 页的快捷键全被这层看不见的浮层挡住。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, type MiniDialog, type MiniElement } from "../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

// layers.ts 在模块求值时就往 document 上挂监听器：DOM 要先装好
const dom = installMiniDom();
const { document } = dom;
const { createElement: h, Fragment, StrictMode, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Dialog, Lightbox } = await import("./Dialog");
const { layerStack } = await import("./layers");

type Root = ReturnType<typeof createRoot>;
const roots: Root[] = [];

function mount(): { root: Root; container: MiniElement } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  roots.push(root);
  return { root, container };
}

const render = (root: Root, el: Parameters<Root["render"]>[0]) => flushSync(() => root.render(el));
const dialogs = () => document.body.querySelectorAll("dialog") as MiniDialog[];
/** 等排队的任务跑完（click 里的状态更新、close 事件都排在后面） */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  for (const node of document.body.childNodes.slice()) document.body.removeChild(node);
  document.activeElement = document.body;
});

afterAll(async () => {
  // React 排在后面的 passive effect 还会读 window：等它们跑完再还原全局
  await settle();
  dom.uninstall();
});

describe("Dialog：打开就真的 showModal", () => {
  it("open=true 挂载后 <dialog> 是打开的（showModal 时它已经在文档上）；压一层浮层", () => {
    const { root } = mount();
    render(root, h(Dialog, { open: true, onClose: () => {}, ariaLabel: "测试对话框", children: h("p", null, "内容") }));
    const [dlg] = dialogs();
    expect(dlg, "对话框传送进 body").toBeTruthy();
    expect(dlg.open).toBe(true);
    expect(dlg.calls).toEqual([{ method: "showModal", connected: true }]);
    expect(dlg.getAttribute("aria-label")).toBe("测试对话框");
    expect(layerStack.size()).toBe(1);
  });

  it("关掉（open=false）：先 close() 再移出文档，焦点回到打开前的元素；浮层出栈；不算用户关闭", async () => {
    const trigger = document.createElement("button");
    trigger.setAttribute("id", "trigger");
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { root } = mount();
    const el = (open: boolean) => h(Dialog, { open, onClose, ariaLabel: "测试对话框", children: h("button", null, "确定") });
    render(root, el(true));
    const [dlg] = dialogs();
    expect(dlg.open).toBe(true);

    render(root, el(false));
    expect(dlg.calls).toEqual([
      { method: "showModal", connected: true },
      { method: "close", connected: true },
    ]);
    expect(dlg.isConnected).toBe(false);
    expect(nodeLabel(document.activeElement)).toBe("button#trigger");
    expect(document.activeElement === trigger).toBe(true);
    expect(layerStack.size()).toBe(0);
    await settle();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("StrictMode：模拟卸载再挂载之后仍是打开的，自己那次 close 不报给 onClose", async () => {
    const onClose = vi.fn();
    const { root } = mount();
    render(root, h(StrictMode, null, h(Dialog, { open: true, onClose, ariaLabel: "测试对话框", children: "内容" })));
    const [dlg] = dialogs();
    expect(dlg.open).toBe(true);
    expect(dlg.calls.map((c) => c.method)).toEqual(["showModal", "close", "showModal"]);
    expect(dlg.calls.every((c) => c.connected)).toBe(true);
    expect(layerStack.size()).toBe(1);
    await settle();
    expect(dlg.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("initialFocus：showModal 之后聚焦到指定元素", () => {
    function WithFocus() {
      const ref = useRef<HTMLButtonElement>(null);
      return h(Dialog, {
        open: true,
        onClose: () => {},
        ariaLabel: "测试对话框",
        initialFocus: ref,
        children: [h("button", { key: "a", id: "a" }, "第一个"), h("button", { key: "b", id: "b", ref }, "第二个")],
      });
    }
    const { root } = mount();
    render(root, h(WithFocus));
    const [dlg] = dialogs();
    expect(dlg.open).toBe(true);
    expect(nodeLabel(document.activeElement)).toBe("button#b");
  });

  it("Esc（对话框自己处理，不再往 document 传）和点遮罩（按下、抬起都在 <dialog> 本身）报给 onClose", () => {
    const onClose = vi.fn();
    const { root } = mount();
    render(root, h(Dialog, { open: true, onClose, ariaLabel: "测试对话框", children: h("button", { id: "in" }, "里面") }));
    const [dlg] = dialogs();
    expect(dlg.open).toBe(true);
    const onDocKey = vi.fn();
    document.addEventListener("keydown", onDocKey);
    try {
      dlg.dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    } finally {
      document.removeEventListener("keydown", onDocKey);
    }
    expect(onClose).toHaveBeenLastCalledWith("escape");
    expect(onDocKey).not.toHaveBeenCalled();

    // 按在面板里、抬起在遮罩上：不算
    const inside = dlg.querySelector("button") as MiniElement;
    inside.dispatchEvent(miniEvent("pointerdown"));
    dlg.dispatchEvent(miniEvent("pointerup"));
    expect(onClose).toHaveBeenCalledTimes(1);
    dlg.dispatchEvent(miniEvent("pointerdown"));
    dlg.dispatchEvent(miniEvent("pointerup"));
    expect(onClose).toHaveBeenLastCalledWith("backdrop");
  });
});

describe("Lightbox：点缩略图看大图（附件预览、生成图预览的用法）", () => {
  function Tile() {
    const [open, setOpen] = useState(false);
    return h(
      Fragment,
      null,
      h("button", { id: "tile", "aria-haspopup": "dialog", onClick: () => setOpen(true) }, "缩略图"),
      h(Lightbox, { open, onClose: () => setOpen(false), src: "data:image/png;base64,AA==", alt: "附件预览" }),
    );
  }

  it("点开：大图真的显示出来；Esc 关掉后焦点回到缩略图，浮层栈清空；再点还能打开", async () => {
    const { root } = mount();
    render(root, h(Tile));
    const tile = document.getElementById("tile") as MiniElement;
    tile.focus();
    tile.click();
    await settle();
    let [dlg] = dialogs();
    expect(dlg?.open).toBe(true);
    expect(dlg.className).toContain("ui-lightbox");
    expect(dlg.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(layerStack.size()).toBe(1);

    dlg.dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(dialogs()).toEqual([]);
    expect(nodeLabel(document.activeElement)).toBe("button#tile");
    expect(document.activeElement === tile).toBe(true);
    expect(layerStack.size()).toBe(0);

    tile.click();
    await settle();
    [dlg] = dialogs();
    expect(dlg?.open).toBe(true);
  });

  it("右上角的关闭按钮关掉大图", async () => {
    const { root } = mount();
    render(root, h(Tile));
    (document.getElementById("tile") as MiniElement).click();
    await settle();
    const [dlg] = dialogs();
    expect(dlg.open).toBe(true);
    const close = dlg.querySelector("button.ui-lightbox-close") as MiniElement;
    expect(close.getAttribute("aria-label")).toBe("关闭");
    close.click();
    await settle();
    expect(dialogs()).toEqual([]);
    expect(layerStack.size()).toBe(0);
  });
});
