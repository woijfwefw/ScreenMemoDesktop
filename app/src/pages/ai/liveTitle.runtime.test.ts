/**
 * 活标题的停止 / Esc、带下那一句推理（真的用 react-dom/client + assistant-ui 的 external store 运行时挂载，DOM 是 testing/miniDom）：
 * - 点活标题右边的「停止」：和输入框停止键同一条路（cancelRun），停下后焦点回到输入框（停止键随即被卸掉，不能掉到 <body> 上）；
 * - Esc 停止（useEscToStop）：监听挂在 window 冒泡阶段——document 上先跑的 Esc 处理（Ai.tsx 关 AI 页浮层、动态抽屉自己关）
 *   preventDefault 了就不停，就算 useEscToStop 比它们先注册也一样；套件浮层开着、焦点在输入框、在 inert 区域里、输入法组字时都不停；
 *   不是正在跑的最后一条回答时不挂监听；
 * - 有时间带时运行中不自动展开步骤；没有时间带、出现工具行才展开；
 * - turnLiveStore：TurnProcess 写这一轮「列表开着没有、最新一整句推理」，卸载时删掉；TurnLiveReason 只在列表收起、有整句时出。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, type MiniElement } from "../../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("ResizeObserver", NoopObserver);
vi.stubGlobal("MutationObserver", NoopObserver);
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));
// 时间带模型（A 的 TurnStripProvider）：这里直接给（null = 没有时间带）
const strip = vi.hoisted(() => ({ model: null as null | { axis: null; pending: boolean; activate: () => void } }));
vi.mock("./useTurnStrip", async (importOriginal) => ({ ...(await importOriginal<typeof import("./useTurnStrip")>()), useTurnStrip: () => strip.model }));

const dom = installMiniDom();
const { document, window } = dom;
// useNow 每秒刷新用 window.setInterval（miniDom 的 window 只有 setTimeout）
Object.assign(window as any, { setInterval, clearInterval });

const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { TurnProcess } = await import("./TurnProcess");
const { TurnLiveReason, turnLiveStore, useEscToStop } = await import("./LiveTitle");
const { layerStack } = await import("../../ui/layers");
const { GivenEntry } = await import("./GivenPanel");
const { buildTurnModel } = await import("./toolPresenter");

type AiPageValue = import("./context").AiPageValue;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** 等到条件成立（全量并行跑时 cancelRun → 不在跑 → 卸监听要经过几次异步，20ms 不一定够）；超时不抛，交给后面的断言 */
async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await settle();
}

afterAll(async () => {
  await settle();
  dom.uninstall();
});

beforeEach(() => {
  strip.model = null;
});

/* ---------------- useEscToStop（钩子本身） ---------------- */

describe("useEscToStop：window 冒泡阶段，别的 Esc 处理先跑", () => {
  function mount(active: boolean) {
    const stop = vi.fn();
    function Harness() {
      useEscToStop(active, stop);
      return h(
        "div",
        null,
        h("textarea", { className: "ta" }),
        h("button", { type: "button", className: "b" }),
        h("div", { className: "zone", inert: true }, h("button", { type: "button", className: "ib" })),
        // 外壳弹层的锚点容器（侧栏设备菜单：Sidebar.tsx 的 .sh-team-wrap）
        h("div", { className: "menu", "data-menu-root": "device" }, h("button", { type: "button", className: "mb" })),
      );
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    flushSync(() => root.render(h(Harness)));
    const press = (target: MiniElement | typeof window, init: Record<string, unknown> = {}) => {
      const event = miniEvent("keydown", { key: "Escape", ...init });
      target.dispatchEvent(event);
      return event;
    };
    const $ = (selector: string) => container.querySelector(selector) as MiniElement;
    return { stop, press, $, unmount: () => flushSync(() => root.unmount()), container };
  }

  it("没有浮层、焦点在普通按钮上：Esc 停止并 preventDefault", () => {
    const m = mount(true);
    const event = m.press(m.$("button.b"));
    expect(m.stop).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    m.unmount();
    // 卸载后监听摘掉
    m.press(document.body as unknown as MiniElement);
    expect(m.stop).toHaveBeenCalledTimes(1);
  });

  it("document 上的 Esc 处理（模拟 Ai.tsx 关了一层浮层）preventDefault 了：不停——哪怕 useEscToStop 先注册", () => {
    const m = mount(true);
    // useEscToStop 已经挂上之后才注册的 document 监听：冒泡到 document 一定在 window 之前
    const closeLayer = (event: any) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", closeLayer);
    try {
      m.press(m.$("button.b"));
      expect(m.stop).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", closeLayer);
    }
    m.press(m.$("button.b"));
    expect(m.stop).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it("套件浮层开着 / 焦点在输入框 / 在 inert 区域里 / 输入法组字：不停", () => {
    const m = mount(true);
    const pop = layerStack.push({ contains: () => false, dismiss: () => {} });
    try {
      // 直接派发到 window（绕过浮层栈在 document 上的处理）：看的是自己的 layerStack 判断
      m.press(window);
      expect(m.stop).not.toHaveBeenCalled();
    } finally {
      pop();
    }
    m.press(m.$("textarea.ta"));
    m.press(m.$("button.ib"));
    m.press(m.$("button.b"), { isComposing: true });
    expect(m.stop).not.toHaveBeenCalled();
    m.press(m.$("button.b"));
    expect(m.stop).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it("外壳弹层（App.tsx 的侧栏设备菜单，window 上关、不 preventDefault）：焦点在它的锚点里、或它开着时，Esc 只关菜单、不停这一轮", () => {
    const m = mount(true);
    // 焦点在菜单按钮 / 菜单项上（菜单开没开都一样：这次 Esc 归菜单）
    m.press(m.$("button.mb"));
    expect(m.stop).not.toHaveBeenCalled();
    // 菜单开着、焦点在别处
    const pop = document.createElement("div");
    pop.setAttribute("class", "sh-pop sh-pop-device");
    m.$("div.menu").appendChild(pop);
    m.press(m.$("button.b"));
    m.press(document.body as unknown as MiniElement);
    expect(m.stop).not.toHaveBeenCalled();
    // 菜单关了：照常停
    pop.remove();
    m.press(m.$("button.b"));
    expect(m.stop).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it("不在跑 / 不是最后一条回答（active = false）：不挂监听", () => {
    const m = mount(false);
    m.press(m.$("button.b"));
    expect(m.stop).not.toHaveBeenCalled();
    m.unmount();
  });
});

/* ---------------- 挂真的 TurnProcess ---------------- */

type Original = { id: string; role: "user" | "assistant"; parts: any[]; metadata?: Record<string, unknown> };

function mountTurn(initial: { assistant: any[]; running: boolean }) {
  const onCancel = vi.fn();
  const composerInput = document.createElement("textarea");
  composerInput.setAttribute("class", "composer");
  document.body.appendChild(composerInput);
  const focus = vi.fn(() => composerInput.focus());
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus },
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => id ?? "",
    icons: {},
    nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
    registerEscapeLayer: () => () => {},
  } as unknown as AiPageValue;
  let setState: (next: { assistant: any[]; running: boolean }) => void = () => {};
  const Message = () => {
    const role = useAuiState((s) => s.message.role);
    if (role !== "assistant") return null;
    return h("div", { className: "msg" }, h(TurnProcess), h(TurnLiveReason));
  };
  function Harness() {
    const [state, set] = useState(initial);
    setState = set;
    const messages: Original[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "这周怎么样" }] },
      { id: "a1", role: "assistant", parts: state.assistant, metadata: { startedAt: Date.now() - 41_000 } },
    ];
    const runtime = useExternalStoreRuntime({
      messages,
      isRunning: state.running,
      convertMessage: (m: Original) => ({ id: m.id, role: m.role, content: [{ type: "text" as const, text: m.role === "user" ? "这周怎么样" : "" }] }),
      onNew: async () => {},
      onCancel: async () => {
        onCancel();
        set((prev) => ({ ...prev, running: false }));
      },
    });
    return h(
      AiPageContext.Provider,
      { value: page },
      h(AssistantRuntimeProvider, { runtime, children: h(ThreadPrimitive.Messages, { children: () => h(Message) }) }),
    );
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  flushSync(() => root.render(h(Harness)));
  return {
    container,
    onCancel,
    focus,
    composerInput,
    update: async (next: { assistant: any[]; running: boolean }) => {
      flushSync(() => setState(next));
      await settle();
    },
    unmount: () => {
      flushSync(() => root.unmount());
      composerInput.remove();
    },
  };
}

const searching = [{ type: "tool-search_segments", toolCallId: "c1", state: "input-available", input: { query: "耳机" } }];

describe("活标题的停止键", () => {
  it("点停止：cancelRun（和输入框停止键同一条路），焦点回到输入框，没有掉到 <body> 上", async () => {
    const t = mountTurn({ assistant: searching, running: true });
    await settle();
    const stop = t.container.querySelector("button.aip-stop") as MiniElement;
    expect(stop, "运行中、最后一条回答：有停止键").toBeTruthy();
    expect(t.container.querySelector(".aip-line-text")?.textContent).toBe("正在搜索动态「耳机」");
    stop.focus();
    stop.click();
    await until(() => !stop.isConnected);
    expect(t.onCancel).toHaveBeenCalledTimes(1);
    expect(t.focus).toHaveBeenCalled();
    expect(stop.isConnected, "停下来后停止键卸掉了").toBe(false);
    expect(nodeLabel(document.activeElement)).toBe("textarea.composer");
    t.unmount();
  });

  it("Esc（焦点不在输入框里、没有浮层）停止这一轮", async () => {
    const t = mountTurn({ assistant: searching, running: true });
    await settle();
    (document.body as unknown as MiniElement).dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await until(() => t.container.querySelector("button.aip-stop") == null);
    await settle(); // 停止键卸掉之后，被动 effect（摘 window 监听）还要再排一拍
    expect(t.onCancel).toHaveBeenCalledTimes(1);
    // 停了之后（不在跑）不再挂监听
    (document.body as unknown as MiniElement).dispatchEvent(miniEvent("keydown", { key: "Escape" }));
    await settle();
    expect(t.onCancel).toHaveBeenCalledTimes(1);
    t.unmount();
  });
});

describe("运行中自动展开 + turnLiveStore", () => {
  it("没有时间带、有工具行：步骤列表自动展开；turnLiveStore 记下「开着」", async () => {
    const t = mountTurn({ assistant: searching, running: true });
    await settle();
    expect(t.container.querySelector("div.aip-steps")).toBeTruthy();
    expect(turnLiveStore.get().a1).toEqual({ open: true, sentence: null });
    // 列表开着：带下不出那一句
    expect(t.container.querySelector(".aip-live-reason")).toBeNull();
    t.unmount();
    expect("a1" in turnLiveStore.get()).toBe(false);
  });

  it("有时间带（占位中）：不自动展开，最新一整句推理在带下（TurnLiveReason）；半句不出", async () => {
    strip.model = { axis: null, pending: true, activate: vi.fn() };
    const t = mountTurn({
      assistant: [{ type: "reasoning", text: "我会按周一到周日统计。然后对比", state: "done" }, ...searching],
      running: true,
    });
    await settle();
    expect(t.container.querySelector("div.aip-steps")).toBeNull();
    expect(turnLiveStore.get().a1).toEqual({ open: false, sentence: "我会按周一到周日统计。" });
    expect(t.container.querySelector(".aip-live-reason")?.textContent).toBe("我会按周一到周日统计。");
    // 点活标题展开列表：那一句收起来，时间带模型被叫去取覆盖数据
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(t.container.querySelector("div.aip-steps")).toBeTruthy();
    expect(t.container.querySelector(".aip-live-reason")).toBeNull();
    expect(strip.model!.activate).toHaveBeenCalled();
    t.unmount();
  });

  it("只有推理、还没有工具行：不展开（没有时间带也一样）；自动展开过之后出现时间带也不收起", async () => {
    const t = mountTurn({ assistant: [{ type: "reasoning", text: "先想想。", state: "done" }], running: true });
    await settle();
    expect(t.container.querySelector("div.aip-steps")).toBeNull();
    expect(t.container.querySelector(".aip-live-reason")?.textContent).toBe("先想想。");
    await t.update({ assistant: [{ type: "reasoning", text: "先想想。", state: "done" }, ...searching], running: true });
    expect(t.container.querySelector("div.aip-steps"), "第一条工具行出现、没有时间带：展开").toBeTruthy();
    strip.model = { axis: null, pending: true, activate: vi.fn() };
    await t.update({ assistant: [{ type: "reasoning", text: "先想想。", state: "done" }, ...searching], running: true });
    expect(t.container.querySelector("div.aip-steps"), "后来出现时间带也不收起").toBeTruthy();
    t.unmount();
  });
});

describe("看交给 AI 的内容：入口按钮开合就地面板", () => {
  it("点开：面板 id 是按钮的 aria-controls；面板最后的「收起」把焦点还给入口按钮", async () => {
    const page = {
      evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
      appName: (id: string | null) => id ?? "",
      nav: { openViewer: vi.fn(), openSegment: vi.fn() },
    } as unknown as AiPageValue;
    const model = buildTurnModel(
      [{ type: "tool-search_segments", toolCallId: "g1", state: "output-available", input: { query: "耳机" }, output: { count: 0, segments: [] } }],
      { running: false },
    );
    const rows = model.items.filter((item) => item.type === "row") as any[];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    flushSync(() => root.render(h(GivenEntry, { rows, summary: model.given, page })));
    const button = container.querySelector("button.aip-given-btn") as MiniElement;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".aip-given-panel")).toBeNull();
    flushSync(() => button.click());
    await settle();
    const panel = container.querySelector(".aip-given-panel") as MiniElement;
    expect(panel).toBeTruthy();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.querySelector(".aip-given-h")?.textContent).toBe("搜索动态「耳机」");
    const close = panel.querySelector("button.aip-given-close") as MiniElement;
    close.focus();
    flushSync(() => close.click());
    await settle();
    expect(container.querySelector(".aip-given-panel")).toBeNull();
    expect(document.activeElement === button).toBe(true);
    flushSync(() => root.unmount());
  });
});
