/**
 * 一条回答的结构（AiAssistantMessage，D03 §2.1）：TurnProcess → .aim-anchor（TurnAnchor：没有时间带时原地展开的来源；fix2 起时间带在正文里 AI 放的位置）→ TurnLiveReason
 * → .aip-answer（正文）→ 页脚。各块换成带标记的假组件（§4.4），真的用 react-dom/client + assistant-ui 的 external store
 * 运行时挂载（DOM 是 testing/miniDom）。另外：data-slot / tabIndex 契约不变；焦点在回答上按 Space 调过程的 toggle()、
 * S 开合来源（键盘打开的焦点移到来源头）；AiAssistantMessage 自己不订阅整个 s.message（F32：每个 token 都会重渲染整条回答）。
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");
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

const spies = vi.hoisted(() => ({ toggle: vi.fn(), open: vi.fn(), sources: vi.fn(), present: true }));
vi.mock("./TurnProcess", async () => {
  const { createContext, createElement, useContext, useLayoutEffect } = await import("react");
  const ProcessControlContext = createContext<any>(null);
  const TurnProcess = () => {
    const control = useContext(ProcessControlContext);
    useLayoutEffect(() => {
      if (control) control.current = { toggle: spies.toggle, open: spies.open };
    });
    return createElement("div", { "data-fake": "process" });
  };
  return { ProcessControlContext, TurnProcess };
});
vi.mock("./TurnAnchor", async () => {
  const { createElement } = await import("react");
  return { TurnAnchor: () => createElement("div", { className: "aim-anchor", "data-fake": "anchor" }) };
});
vi.mock("./LiveTitle", async () => {
  const { createElement } = await import("react");
  return { TurnLiveReason: () => createElement("div", { "data-fake": "live-reason" }) };
});
vi.mock("./AnswerMarkdown", async () => {
  const { createElement } = await import("react");
  return { AnswerText: ({ text }: { text: string }) => createElement("div", { className: "aim-md" }, text) };
});
vi.mock("./AnswerFooter", async () => {
  const { createElement } = await import("react");
  return {
    AnswerFooter: () => createElement("div", { "data-fake": "footer" }),
    useToggleAnswerSources: () => spies.sources,
    // 页脚发布的「这一轮有没有来源」
    useHasSources: () => spies.present,
    isTurnBusy: (type: string | undefined) => type === "running" || type === "requires-action",
  };
});
vi.mock("./useTurnStrip", async () => {
  const { createElement, Fragment } = await import("react");
  return { TurnStripProvider: ({ children }: { children: any }) => createElement(Fragment, null, children) };
});
vi.mock("./MessageCards", () => ({ CompactionDivider: () => null, ErrorCard: () => null, useCompactionPosition: () => null }));
vi.mock("./ApprovalCard", () => ({ ApprovalCard: () => null }));
vi.mock("./FilePart", () => ({ FilePart: () => null }));

const dom = installMiniDom();
const { document } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { Thread } = await import("./Thread");
const { AiAssistantMessage } = await import("./AiAssistantMessage");

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
const Nothing = () => null;

function mount() {
  const messages = [
    { id: "u1", role: "user", content: [{ type: "text", text: "这周我在各个应用上分别花了多少时间？" }] },
    { id: "a1", role: "assistant", content: [{ type: "text", text: "本周 Code 用了 5 小时。" }] },
  ];
  function Harness() {
    const runtime = useExternalStoreRuntime({ messages, isRunning: false, convertMessage: (m: any) => m, onNew: async () => {} });
    return h(AssistantRuntimeProvider, { runtime, children: h(Thread, { components: { AssistantMessage: AiAssistantMessage, UserMessage: Nothing }, autoFocus: false }) });
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  flushSync(() => root.render(h(Harness)));
  return { container: container as MiniElement, unmount: () => flushSync(() => root.unmount()) };
}

const byAttr = (scope: MiniElement, attr: string, value: string) => scope.querySelectorAll("*").find((el) => el.getAttribute(attr) === value) ?? null;
const label = (el: MiniElement) => el.getAttribute("data-fake") ?? (el.className || el.localName);

describe("AiAssistantMessage", () => {
  it("顺序：TurnProcess → .aim-anchor → TurnLiveReason → .aip-answer → 页脚；根节点的 data-slot / data-role / tabIndex 契约不变", async () => {
    const view = mount();
    await settle();
    const root = byAttr(view.container, "data-slot", "aui_assistant-message-root")!;
    expect(root, "回答根节点").toBeTruthy();
    expect(root.getAttribute("data-role")).toBe("assistant");
    expect(root.getAttribute("tabindex")).toBe("-1");
    expect(root.className).toContain("aip-message");
    const body = byAttr(root, "data-slot", "aui_assistant-message-content")!;
    expect(body.className).toBe("aip-message-body");
    expect(body.children.map(label)).toEqual(["process", "anchor", "live-reason", "aip-answer", "footer"]);
    expect(body.children[3].textContent).toBe("本周 Code 用了 5 小时。");
    view.unmount();
  });

  it("焦点在回答本身上：Space 调过程的 toggle()；S 开合本轮来源（键盘打开：焦点移到来源头）；里面的元素上的按键不处理", async () => {
    const view = mount();
    await settle();
    const root = byAttr(view.container, "data-slot", "aui_assistant-message-root")!;
    root.dispatchEvent(miniEvent("keydown", { key: " ", code: "Space" }));
    expect(spies.toggle).toHaveBeenCalledTimes(1);
    expect(spies.open).not.toHaveBeenCalled();
    root.dispatchEvent(miniEvent("keydown", { key: "s", code: "KeyS" }));
    expect(spies.sources).toHaveBeenCalledWith("a1", { focus: true });
    // 子元素（比如页脚里的按钮）上的按键：照常，不当成快捷键
    const inner = byAttr(root, "data-fake", "footer")!;
    inner.dispatchEvent(miniEvent("keydown", { key: " ", code: "Space" }));
    inner.dispatchEvent(miniEvent("keydown", { key: "s", code: "KeyS" }));
    expect(spies.toggle).toHaveBeenCalledTimes(1);
    expect(spies.sources).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("这一轮没有来源（页脚不出「来源 ›」）：S 不响应、不 preventDefault，不展开一个空的来源区", async () => {
    spies.present = false;
    spies.sources.mockClear();
    try {
      const view = mount();
      await settle();
      const root = byAttr(view.container, "data-slot", "aui_assistant-message-root")!;
      const event = miniEvent("keydown", { key: "s", code: "KeyS" });
      root.dispatchEvent(event);
      expect(spies.sources).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
      view.unmount();
    } finally {
      spies.present = true;
    }
  });

  it("源码：不订阅整个 s.message（只取 id / 状态 / part 签名）；TurnAnchor 在 TurnProcess 和 TurnLiveReason 之间", () => {
    const src = readFileSync(new URL("./AiAssistantMessage.tsx", import.meta.url), "utf8");
    expect(src).not.toMatch(/useAuiState\(\(\s*s[^)]*\)\s*=>\s*s\.message\s*\)/);
    expect(src).not.toMatch(/useAuiState\(\(\s*s[^)]*\)\s*=>\s*s\.message\.parts\s*\)/);
    const order = ["<TurnProcess />", "<TurnAnchor />", "<TurnLiveReason />", 'className="aip-answer"', "<AnswerFooter />"].map((s) => src.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(src).toContain("<TurnStripProvider>");
  });
});
