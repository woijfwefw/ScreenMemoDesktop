/**
 * 下拉 / 弹层 / 对话框叠在一起时的运行时行为（真的用 react-dom/client 挂载，DOM 是 testing/miniDom，布局用 setMiniLayout 指定）：
 * - 下拉贴着视口右边、列表滚起来多出滚动条：按摆好之后的实际宽度再夹一次，面板不出视口；
 * - 弹层开着、焦点早就 Tab 到外面去了：Esc（浮层栈）收起弹层，焦点留在原处，不被拽回触发器；焦点在面板里则交回触发器；
 * - 模态对话框打开时，和打开它的元素无关的弹层先收起（不挂在遮罩底下、关掉对话框后也不还开着）。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, setMiniLayout, type MiniElement } from "../testing/miniDom";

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
const { createElement: h, Fragment, StrictMode, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Select } = await import("./Select");
const { Popover, PopoverTrigger, PopoverContent } = await import("./Popover");
const { Dialog } = await import("./Dialog");
const { layerStack } = await import("./layers");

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
const byId = (id: string) => document.getElementById(id) as MiniElement;
const has = (el: MiniElement, cls: string) => el.classList.contains(cls);
/** 默认：每个元素都有一个看得见的盒子（锚点没尺寸会被当成看不见、浮层立刻收起） */
const defaultLayout = () => ({ rect: { left: 100, top: 100, width: 80, height: 30 }, offsetWidth: 200, offsetHeight: 120 });

afterEach(async () => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  for (const node of document.body.childNodes.slice()) document.body.removeChild(node);
  document.activeElement = document.body;
  setMiniLayout(defaultLayout);
  await settle();
});

afterAll(async () => {
  await settle();
  dom.uninstall();
});

setMiniLayout(defaultLayout);

describe("Select：贴着视口右边、列表滚起来多出滚动条", () => {
  it("按写上高度上限之后的实际宽度再水平夹一次：面板右沿不出视口（留 8px）", async () => {
    const NATURAL_H = 360; // 11 项 × 32 + 内边距：比上限 320 高，写上上限后列表就滚
    const NO_BAR_W = 355;
    const BAR = 12;
    setMiniLayout((el) => {
      if (has(el, "ui-select-trigger")) return { rect: { left: 1100, top: 100, width: 160, height: 32 } };
      if (has(el, "ui-select-pop")) {
        const max = parseFloat(el.style.maxHeight || "") || Infinity;
        const scrolls = NATURAL_H > max;
        return { offsetWidth: NO_BAR_W + (scrolls ? BAR : 0), offsetHeight: Math.min(NATURAL_H, max) };
      }
      return null;
    });
    const options = Array.from({ length: 11 }, (_, i) => ({ value: String(i), label: `一个比较长的选项 ${i}` }));
    mount(h(Select, { ariaLabel: "测试下拉", value: "0", options, onChange: () => {} }));
    const trigger = document.querySelector("button") as MiniElement;
    trigger.click();
    await settle();
    const pop = document.querySelectorAll("div").find((e) => has(e, "ui-select-pop")) as MiniElement;
    expect(pop?.matches(":popover-open")).toBe(true);
    expect(pop.style.maxHeight).toBe("320px");
    const left = parseFloat(pop.style.left);
    // 视口 1280：带滚动条的宽度 367 → left = 1280 - 367 - 8 = 905（原来按没滚动条的 355 夹成 917，右沿 1284 出了视口）
    expect(left).toBe(1280 - (NO_BAR_W + BAR) - 8);
    expect(left + pop.offsetWidth).toBeLessThanOrEqual(1280 - 8);
  });
});

describe("Popover：Esc 交给浮层栈收起时的焦点", () => {
  function Page() {
    const [open, setOpen] = useState(false);
    return h(
      Fragment,
      null,
      h(Popover, {
        open,
        onOpenChange: setOpen,
        children: [
          h(PopoverTrigger, { key: "t", children: h("button", { id: "trigger" }, "设置") }),
          h(PopoverContent, { key: "c", ariaLabel: "设置面板", children: h("button", { id: "inside" }, "面板里的按钮") }),
        ],
      }),
      h("button", { id: "card" }, "列表里的卡片"),
    );
  }

  it("焦点早就 Tab 到面板外面（列表里的卡片）：Esc 收起弹层，焦点留在卡片上", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    expect(layerStack.size()).toBe(1);
    const card = byId("card");
    card.focus();
    card.dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(layerStack.size()).toBe(0);
    expect(byId("trigger").getAttribute("aria-expanded")).toBe("false");
    expect(nodeLabel(document.activeElement)).toBe("button#card");
  });

  it("焦点在面板里：Esc 收起后焦点交回触发器", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    const inside = byId("inside");
    inside.focus();
    inside.dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(layerStack.size()).toBe(0);
    expect(nodeLabel(document.activeElement)).toBe("button#trigger");
  });

  it("焦点哪儿都不在（点了面板里不可聚焦的地方）：Esc 收起后焦点交回触发器", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    document.activeElement = document.body;
    document.dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(layerStack.size()).toBe(0);
    expect(nodeLabel(document.activeElement)).toBe("button#trigger");
  });
});

describe("Popover：调用方自己 onOpenChange(false) 收起（面板卸载）时的焦点", () => {
  function Page({ strict = false }: { strict?: boolean }) {
    const [open, setOpen] = useState(false);
    const tree = h(
      Fragment,
      null,
      h(Popover, {
        open,
        onOpenChange: setOpen,
        children: [
          h(PopoverTrigger, { key: "t", children: h("button", { id: "trigger" }, "12 个窗口") }),
          h(PopoverContent, {
            key: "c",
            ariaLabel: "窗口列表",
            children: h("button", { id: "pick", onClick: () => setOpen(false) }, "选这个窗口"),
          }),
        ],
      }),
      h("button", { id: "card" }, "列表里的卡片"),
    );
    return strict ? h(StrictMode, null, tree) : tree;
  }

  for (const strict of [false, true]) {
    const tag = strict ? "（StrictMode）" : "";
    it(`焦点在面板里的按钮上、点它收起：焦点交回触发器，不掉到 body${tag}`, async () => {
      mount(h(Page, { strict }));
      byId("trigger").click();
      await settle();
      expect(layerStack.size()).toBe(1);
      const pick = byId("pick");
      pick.focus();
      pick.click();
      await settle();
      expect(layerStack.size()).toBe(0);
      expect(document.getElementById("pick")).toBeNull();
      expect(nodeLabel(document.activeElement)).toBe("button#trigger");
    });
  }

  it("焦点不在面板里时调用方收起：焦点留在原处", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    const card = byId("card");
    card.focus();
    byId("pick").click();
    await settle();
    expect(layerStack.size()).toBe(0);
    expect(nodeLabel(document.activeElement)).toBe("button#card");
  });
});

describe("Dialog：打开时收起和打开它的元素无关的弹层", () => {
  function Page() {
    const [pop, setPop] = useState(false);
    const [dlg, setDlg] = useState(false);
    return h(
      Fragment,
      null,
      h(Popover, {
        open: pop,
        onOpenChange: setPop,
        children: [
          h(PopoverTrigger, { key: "t", children: h("button", { id: "trigger" }, "设置") }),
          h(PopoverContent, {
            key: "c",
            ariaLabel: "设置面板",
            children: h("button", { id: "inside", onClick: () => setDlg(true) }, "在面板里打开对话框"),
          }),
        ],
      }),
      h("button", { id: "fill", onClick: () => setDlg(true) }, "补全"),
      h(Dialog, { open: dlg, onClose: () => setDlg(false), ariaLabel: "补全动态", children: h("button", { id: "ok" }, "开始") }),
    );
  }
  const popOpen = () => byId("trigger").getAttribute("aria-expanded") === "true";

  it("弹层开着、Tab 到「补全」按 Enter 开对话框：弹层先收起，浮层栈里只剩对话框；Esc 关对话框后弹层也不再开着", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    expect(popOpen()).toBe(true);
    const fill = byId("fill");
    fill.focus();
    fill.click();
    await settle();
    const dlg = document.querySelector("dialog");
    expect((dlg as unknown as { open: boolean })?.open).toBe(true);
    expect(popOpen()).toBe(false);
    expect(layerStack.size()).toBe(1);
    (dlg as MiniElement).dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(document.querySelector("dialog")).toBeNull();
    expect(layerStack.size()).toBe(0);
    expect(nodeLabel(document.activeElement)).toBe("button#fill");
  });

  it("从弹层里面打开的对话框：弹层留着（对话框关掉后还能接着用）", async () => {
    mount(h(Page));
    byId("trigger").click();
    await settle();
    const inside = byId("inside");
    inside.focus();
    inside.click();
    await settle();
    expect((document.querySelector("dialog") as unknown as { open: boolean })?.open).toBe(true);
    expect(popOpen()).toBe(true);
    expect(layerStack.size()).toBe(2);
  });
});
