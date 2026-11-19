/**
 * 活标题的停止 / Esc、带下那一句推理（真的用 react-dom/client + assistant-ui 的 external store 运行时挂载，DOM 是 testing/miniDom）：
 * - 点活标题右边的「停止」：和输入框停止键同一条路（cancelRun），停下后焦点回到输入框（停止键随即被卸掉，不能掉到 <body> 上）；
 * - Esc 停止（useEscToStop）：监听挂在 window 冒泡阶段——document 上先跑的 Esc 处理（Ai.tsx 关 AI 页浮层、动态抽屉自己关）
 *   preventDefault 了就不停，就算 useEscToStop 比它们先注册也一样；套件浮层开着、焦点在输入框、在 inert 区域里、输入法组字时都不停；
 *   不是正在跑的最后一条回答时不挂监听；
 * - 步骤列表默认展开（用户反馈 2026-11-19）：运行中从第一行起就开着，推理就地摊在列表里；用户收起过的以用户为准；
 * - turnLiveStore：TurnProcess 写这一轮「列表开着没有、最新一整句推理」，卸载时删掉；TurnLiveReason 只在列表收起、有整句时出
 *   （列表开着时推理已经在列表里，活标题下不重复那一句）。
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
// 时间带模型（A 的 TurnStripProvider）：这里直接给（null = 没有时间带）。过程区只读 axis / activate
const strip = vi.hoisted(() => ({
  model: null as null | { axis: null; pending: boolean; block: null; window: null; activate: () => void },
}));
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

describe("步骤列表默认展开 + turnLiveStore", () => {
  /** 列表里就地摊开的推理（ReasoningRow）的文字 */
  const inlineReasoning = (container: MiniElement) =>
    (container.querySelector("div.aip-steps")?.querySelectorAll(".aip-reasoning") ?? []).map((el) => el.textContent ?? "");
  const has = (container: MiniElement, selector: string) => container.querySelector(selector) != null;

  it("有工具行：步骤列表从第一行起就展开；turnLiveStore 记下「开着」；卸载时删掉", async () => {
    const t = mountTurn({ assistant: searching, running: true });
    await settle();
    expect(has(t.container, "div.aip-steps")).toBe(true);
    expect(t.container.querySelector("button.aip-line-btn")?.getAttribute("aria-expanded")).toBe("true");
    expect(turnLiveStore.get().a1).toEqual({ open: true, sentence: null });
    t.unmount();
    expect("a1" in turnLiveStore.get()).toBe(false);
  });

  it("推理就地摊在开着的列表里、活标题下不重复那一句；时间带模型被叫去取覆盖数据；用户收起后最新一整句（半句不出）回到活标题下，再展开又撤掉", async () => {
    strip.model = { axis: null, pending: false, block: null, window: null, activate: vi.fn() };
    const t = mountTurn({
      assistant: [{ type: "reasoning", text: "我会按周一到周日统计。然后对比", state: "done" }, ...searching],
      running: true,
    });
    await settle();
    expect(has(t.container, "div.aip-steps")).toBe(true);
    expect(inlineReasoning(t.container)).toEqual(["我会按周一到周日统计。然后对比"]);
    expect(turnLiveStore.get().a1).toEqual({ open: true, sentence: "我会按周一到周日统计。" });
    expect(has(t.container, ".aip-live-reason"), "列表开着：活标题下不重复推理").toBe(false);
    expect(strip.model!.activate).toHaveBeenCalled();
    // 用户收起：最新一整句回到活标题下（半句「然后对比」不出）
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(has(t.container, "div.aip-steps")).toBe(false);
    expect(turnLiveStore.get().a1?.open).toBe(false);
    expect(t.container.querySelector(".aip-live-reason")?.textContent).toBe("我会按周一到周日统计。");
    // 再展开：那一句又撤掉，只在列表里
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(has(t.container, "div.aip-steps")).toBe(true);
    expect(turnLiveStore.get().a1?.open).toBe(true);
    expect(has(t.container, ".aip-live-reason")).toBe(false);
    t.unmount();
  });

  it("只有推理时就展开、后来出现工具行也开着；用户收起过的，之后出现的工具行和正文都不替用户再展开", async () => {
    const r = { type: "reasoning", text: "先想想。", state: "done" };
    const t = mountTurn({ assistant: [r], running: true });
    await settle();
    expect(has(t.container, "div.aip-steps"), "只有推理：已经展开").toBe(true);
    expect(inlineReasoning(t.container)).toEqual(["先想想。"]);
    expect(has(t.container, ".aip-live-reason")).toBe(false);
    await t.update({ assistant: [r, ...searching], running: true });
    expect(has(t.container, "div.aip-steps"), "第一条工具行出现：仍开着").toBe(true);
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(has(t.container, "div.aip-steps")).toBe(false);
    expect(t.container.querySelector(".aip-live-reason")?.textContent).toBe("先想想。");
    const more = { type: "tool-get_frame_text", toolCallId: "c2", state: "input-available", input: { ids: [1] } };
    await t.update({ assistant: [r, ...searching, more], running: true });
    expect(has(t.container, "div.aip-steps"), "后来的工具行：不替用户展开").toBe(false);
    const done = { ...searching[0], state: "output-available", output: { count: 0, segments: [] } };
    await t.update({ assistant: [r, done, { type: "text", text: "结论：这一周主要在看网课，周三最多。\n\n- 周一 2 小时" }], running: true });
    expect(has(t.container, "div.aip-steps"), "正文开始也不展开").toBe(false);
    t.unmount();
  });
});
