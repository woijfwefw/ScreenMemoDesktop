/**
 * 「在过程里看 ›」的过程列表那一边（TurnProcess 消费 processReveal.ts 的请求，spec 5.4 / F11）——真的 TurnProcess 挂在 assistant-ui 的
 * external store 运行时下（react-dom/client，DOM 是 testing/miniDom）：
 * - 挂着就登记（useCanRevealInProcess 为真，链接才出现），卸载就注销；
 * - 按 toolCallId 找那一行（合并进同一桶的后一次调用也找得到）：展开列表（列表默认开着；用户收起过的也重新展开）、
 *   展开那一行就地的「交给 AI 的内容」，滚进视口、那一行闪一下（data-flash，600ms 后撤掉），请求清掉；焦点丢在 body 上时放到那一行的开关上；
 * - 找不到那一行：请求照样清掉，列表不动（开着的还开着、用户收起的还收着）；别的回答的请求不碰。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../../testing/miniDom";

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
vi.stubGlobal("IntersectionObserver", NoopObserver);
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));
vi.mock("./useTurnStrip", async (importOriginal) => ({ ...(await importOriginal<typeof import("./useTurnStrip")>()), useTurnStrip: () => null }));

const dom = installMiniDom();
const { document, window } = dom;
Object.assign(window as any, { setInterval, clearInterval });

const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { TurnProcess, REVEAL_FLASH_MS } = await import("./TurnProcess");
const { processRevealConsumers, processRevealStore, revealInProcess } = await import("./processReveal");
const { frameStatusStore } = await import("./useEvidence");

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  processRevealStore.set(null);
  frameStatusStore.set({ key: null, map: new Map() });
});

const T0 = new Date(2026, 10, 16, 13, 0).getTime();
const seg = (id: number) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], summary_withheld: true });
const parts = () => [
  { type: "reasoning", text: "先翻本周的动态。", state: "done" },
  { type: "tool-search_segments", toolCallId: "s1", state: "output-available", input: { query: "耳机" }, output: { count: 2, segments: [seg(1), seg(2)] } },
  {
    type: "tool-get_frame_text",
    toolCallId: "f1",
    state: "output-available",
    input: { ids: [5] },
    output: { count: 1, frames: [{ id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: "Invoice list" }] },
  },
  { type: "text", text: "结论：这周找过两次耳机。" },
];

function mount(id = "a1") {
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus: () => {} },
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (x: string | null) => x ?? "",
    icons: {},
    nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
    registerEscapeLayer: () => () => {},
  } as any;
  const Message = () => {
    const role = useAuiState((s: any) => s.message.role);
    return role === "assistant" ? h("div", { className: "msg" }, h(TurnProcess)) : null;
  };
  function Harness() {
    const [list] = useState(() => [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      { id, role: "assistant", parts: parts(), metadata: { startedAt: T0, finishedAt: T0 + 60_000 } },
    ]);
    const runtime = useExternalStoreRuntime({
      messages: list,
      isRunning: false,
      convertMessage: (m: any) => ({ id: m.id, role: m.role, content: [{ type: "text" as const, text: m.role === "user" ? "q" : "" }] }),
      onNew: async () => {},
    });
    return h(AiPageContext.Provider, { value: page }, h(AssistantRuntimeProvider, { runtime, children: h(ThreadPrimitive.Messages, { children: () => h(Message) }) }));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(Harness)));
  const $$ = (selector: string) => container.querySelectorAll(selector) as MiniElement[];
  const rowOf = (toolCallLabel: string) => $$(".aip-tool").find((el) => (el.textContent ?? "").includes(toolCallLabel));
  return { container, $$, rowOf, unmount: () => flushSync(() => root.unmount()) };
}

describe("过程列表接「在过程里看 ›」", () => {
  it("挂着就登记、卸载就注销（链接只在有人接的时候出现）", async () => {
    const t = mount("a1");
    await settle();
    expect(processRevealConsumers.get()).toEqual({ a1: 1 });
    t.unmount();
    expect(processRevealConsumers.get()).toEqual({});
  });

  it("按 toolCallId：用户收起过的列表重新展开、展开那一行的「交给 AI 的内容」，滚进视口、闪一下，请求清掉；焦点丢在 body 上时放到那一行的开关上", async () => {
    frameStatusStore.set({ key: "unknown", map: new Map([[5, "ok"]]) });
    const proto = Object.getPrototypeOf(document.createElement("div"));
    const scrolled = vi.spyOn(proto, "scrollIntoView");
    const t = mount("a1");
    await settle();
    expect(t.$$(".aip-steps"), "列表默认开着").toHaveLength(1);
    expect(t.$$(".aip-step-ctx"), "没有哪一行的内容开着").toHaveLength(0);
    // 用户把列表收起：「在过程里看」要能把它重新展开
    flushSync(() => (t.container.querySelector("button.aip-line") as MiniElement).click());
    await settle();
    expect(t.$$(".aip-steps")).toHaveLength(0);
    (document.activeElement as MiniElement | null)?.blur?.();

    const closeAside = vi.fn();
    revealInProcess({ asideMode: "overlay", closeAside }, "a1", "f1");
    expect(closeAside).toHaveBeenCalledTimes(1);
    await settle();
    expect(processRevealStore.get(), "处理完清掉").toBeNull();
    expect(t.$$(".aip-steps")).toHaveLength(1);
    // 第二行是细读（f1）；第一行是搜索动态（s1）
    const [other, row] = t.$$(".aip-tool");
    expect(row.querySelector(".aip-step-label")?.textContent).toContain("细读");
    const toggle = row.querySelector("button.aip-step-tog")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(row.querySelectorAll(".aip-step-ctx")).toHaveLength(1);
    // S05：展开的是那一步的表（.stb），不是旧的灰底面板
    const ctx = row.querySelectorAll(".aip-step-ctx")[0];
    expect(ctx.className.split(/\s+/)).not.toContain("aip-ctx");
    expect(ctx.querySelectorAll(".stb")).toHaveLength(1);
    expect(row.getAttribute("data-flash")).toBe("true");
    // 另一行（搜索动态）没被打开、不闪
    expect(other.querySelector("button.aip-step-tog")?.getAttribute("aria-expanded")).toBe("false");
    expect(other.getAttribute("data-flash")).toBeNull();
    // 两帧之后滚进视口；焦点原来在 body 上（覆盖式右栏关了），放到这一行的开关上
    await settle(60);
    expect(scrolled.mock.contexts).toContain(row);
    expect(document.activeElement === toggle).toBe(true);
    // 600ms 后不闪了，行还开着
    await settle(REVEAL_FLASH_MS + 80);
    expect(row.getAttribute("data-flash")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    scrolled.mockRestore();
    t.unmount();
  });

  it("找不到那一行：请求照样清掉，列表不动（默认开着的还开着、没有哪一行被展开或闪；用户收起的还收着）；别的回答的请求不碰", async () => {
    const t = mount("a1");
    await settle();
    expect(t.$$(".aip-steps"), "列表默认开着").toHaveLength(1);
    revealInProcess({ asideMode: "docked", closeAside: () => {} }, "a1", "nope");
    await settle();
    expect(processRevealStore.get()).toBeNull();
    expect(t.$$(".aip-steps")).toHaveLength(1);
    expect(t.$$(".aip-step-ctx")).toHaveLength(0);
    expect(t.$$(".aip-tool").filter((row) => row.getAttribute("data-flash") != null)).toHaveLength(0);
    // 用户收起之后：找不到的请求也不把它展开
    flushSync(() => (t.container.querySelector("button.aip-line") as MiniElement).click());
    await settle();
    expect(t.$$(".aip-steps")).toHaveLength(0);
    revealInProcess({ asideMode: "docked", closeAside: () => {} }, "a1", "nope");
    await settle();
    expect(processRevealStore.get()).toBeNull();
    expect(t.$$(".aip-steps")).toHaveLength(0);
    // 别的回答的请求：不碰（不清、不展开）
    revealInProcess({ asideMode: "docked", closeAside: () => {} }, "other-turn", "f1");
    await settle();
    expect(processRevealStore.get()?.turnId).toBe("other-turn");
    expect(t.$$(".aip-steps")).toHaveLength(0);
    t.unmount();
  });
});
