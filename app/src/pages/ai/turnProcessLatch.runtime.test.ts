/**
 * 运行中自动展开的「锁」（§3.3：有时间带时不自动展开步骤）——真的 TurnProcess + TurnLiveReason 挂在真的 TurnStripProvider 下面
 * （react-dom/client + assistant-ui 的 external store 运行时，DOM 是 testing/miniDom）。覆盖查询永远不回来：一有窗口时间带就是「占位」。
 * - 对话 4 按 part 顺序流进来：#3 search_segments 参数不对（output-error，没有区间）那一刻不能锁开列表，#4 带出窗口后列表照样收着、推理句在带下；
 * - API 模型：search_segments 先是 input-streaming（参数在流，还没有区间）、再 input-available（有窗口）：同上；
 * - 没有时间带的工具行（不带时间段的工具）照常自动展开。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom } from "../../testing/miniDom";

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
// 覆盖查询（ai_time_coverage）永远不回来：有窗口时时间带一直是占位（pending）
vi.mock("../../platform", () => ({ invoke: vi.fn(() => new Promise(() => {})), convertFileSrc: (p: string) => p, Channel: class {} }));

const dom = installMiniDom();
const { document, window } = dom;
Object.assign(window as any, { setInterval, clearInterval });

const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { TurnProcess } = await import("./TurnProcess");
const { TurnLiveReason } = await import("./LiveTitle");
const { TurnStripProvider, useTurnStrip } = await import("./useTurnStrip");
const { conv4Parts, CONV4_STARTED_AT } = await import("./__fixtures__/conv4Shape");

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
afterAll(async () => {
  await settle();
  dom.uninstall();
});

let lastStrip: ReturnType<typeof useTurnStrip> = null;
const StripSpy = () => {
  lastStrip = useTurnStrip();
  return null;
};

function mountTurn(initial: any[], startedAt: number) {
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus: () => {} },
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => id ?? "",
    icons: {},
    nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
    registerEscapeLayer: () => () => {},
  } as any;
  let setParts: (next: any[]) => void = () => {};
  const Message = () => {
    const role = useAuiState((s: any) => s.message.role);
    if (role !== "assistant") return null;
    return h(TurnStripProvider, null, h("div", { className: "msg" }, h(TurnProcess), h(StripSpy), h(TurnLiveReason)));
  };
  function Harness() {
    const [parts, set] = useState(initial);
    setParts = set;
    const messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      { id: "a1", role: "assistant", parts, metadata: { startedAt } },
    ];
    const runtime = useExternalStoreRuntime({
      messages,
      isRunning: true,
      convertMessage: (m: any) => ({ id: m.id, role: m.role, content: [{ type: "text" as const, text: m.role === "user" ? "q" : "" }] }),
      onNew: async () => {},
    });
    return h(AiPageContext.Provider, { value: page }, h(AssistantRuntimeProvider, { runtime, children: h(ThreadPrimitive.Messages, { children: () => h(Message) }) }));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(Harness)));
  return {
    snap: () => ({
      open: !!container.querySelector("div.aip-steps"),
      reason: container.querySelector(".aip-live-reason")?.textContent ?? null,
      window: lastStrip?.timeline.window ?? null,
      pending: lastStrip?.pending ?? false,
    }),
    update: async (next: any[]) => {
      flushSync(() => setParts(next));
      await settle();
    },
    unmount: () => flushSync(() => root.unmount()),
  };
}

describe("运行中自动展开：区间还没定下来的带时间段调用不锁开列表", () => {
  it("对话 4：#3 参数不对（output-error、没有区间）时不展开；#4 带出窗口后时间带占位、列表收着、推理句在带下", async () => {
    const all = conv4Parts().filter((p: any) => p.type !== "data-sm-message-meta");
    const t = mountTurn(all.slice(0, 3), CONV4_STARTED_AT); // step-start、推理、计划
    await settle();
    expect(t.snap().open).toBe(false);
    await t.update(all.slice(0, 4)); // + #3 search_segments（INVALID_INPUT）
    const failed = t.snap();
    expect(failed.window).toBeNull();
    expect(failed.open, "失败的带时间段调用不算「没有时间带的工具行」").toBe(false);
    expect(failed.reason).not.toBeNull();
    await t.update(all.slice(0, 5)); // + #4 search_segments THIS_WEEK
    const ranged = t.snap();
    expect(ranged.window).not.toBeNull();
    expect(ranged.pending).toBe(true);
    expect(ranged.open).toBe(false);
    expect(ranged.reason).not.toBeNull();
    await t.update(all.slice(0, 9));
    expect(t.snap().open).toBe(false);
    t.unmount();
  });

  it("API 模型：input-streaming（参数在流）→ input-available（有窗口）：一直不展开，推理句一直在带下", async () => {
    const r = { type: "reasoning", text: "先看本周的记录。", state: "done" };
    const base = { type: "tool-search_segments", toolCallId: "call_1" };
    const t = mountTurn([r], CONV4_STARTED_AT);
    await settle();
    expect(t.snap()).toMatchObject({ open: false, reason: "先看本周的记录。" });
    // 参数流了一半：end_local 还是半截的
    await t.update([r, { ...base, state: "input-streaming", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-1" } }]);
    expect(t.snap()).toMatchObject({ open: false, window: null, reason: "先看本周的记录。" });
    // 「读到」的前沿不按半截参数开串
    expect(lastStrip?.timeline.front).toBeNull();
    await t.update([r, { ...base, state: "input-available", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" } }]);
    const snap = t.snap();
    expect(snap.window).not.toBeNull();
    expect(snap.pending).toBe(true);
    expect(snap).toMatchObject({ open: false, reason: "先看本周的记录。" });
    t.unmount();
  });

  it("不带时间段的工具行、没有时间带：照常自动展开（之后不因别的变化收起）", async () => {
    const r = { type: "reasoning", text: "先细读这张。", state: "done" };
    const t = mountTurn([r], CONV4_STARTED_AT);
    await settle();
    expect(t.snap().open).toBe(false);
    await t.update([r, { type: "tool-get_frame_text", toolCallId: "c1", state: "input-streaming", input: { ids: [1] } }]);
    expect(t.snap().open).toBe(true);
    await t.update([r, { type: "tool-get_frame_text", toolCallId: "c1", state: "input-available", input: { ids: [1] } }]);
    expect(t.snap().open).toBe(true);
    t.unmount();
  });
});
