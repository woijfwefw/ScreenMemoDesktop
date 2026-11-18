/**
 * 步骤列表的开合（fix2 §4 / R21：默认收起、用户点开才开）——真的 TurnProcess + TurnLiveReason 挂在真的 TurnStripProvider 下面
 * （react-dom/client + assistant-ui 的 external store 运行时，DOM 是 testing/miniDom）。覆盖查询永远不回来。
 * - 对话 4 按 part 顺序流进来：失败的调用、带时间段的调用、不带时间段的工具行……一直收着，最新一整句推理在活标题下；
 * - API 模型：参数在流（input-streaming）→ 有窗口（input-available）：一直收着；
 * - 用户点开过的，正文开始也不收；
 * - 等你确认（要用户动作）：自动展开。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../../testing/miniDom";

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
vi.stubGlobal("IntersectionObserver", NoopObserver);
// 覆盖查询（ai_time_coverage）永远不回来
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
const { TurnStripProvider } = await import("./useTurnStrip");
const { conv4Parts, CONV4_STARTED_AT } = await import("./__fixtures__/conv4Shape");

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
afterAll(async () => {
  await settle();
  dom.uninstall();
});

type TurnState = { parts: any[]; running: boolean; status?: { type: string; reason?: string } };

function mountTurn(initial: TurnState, startedAt: number) {
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus: () => {} },
    evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => id ?? "",
    icons: {},
    nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
    registerEscapeLayer: () => () => {},
  } as any;
  let setTurn: (next: TurnState) => void = () => {};
  const Message = () => {
    const role = useAuiState((s: any) => s.message.role);
    if (role !== "assistant") return null;
    return h(TurnStripProvider, null, h("div", { className: "msg" }, h(TurnProcess), h(TurnLiveReason)));
  };
  function Harness() {
    const [turn, set] = useState(initial);
    setTurn = set;
    const messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      { id: "a1", role: "assistant", parts: turn.parts, metadata: { startedAt }, status: turn.status },
    ];
    const runtime = useExternalStoreRuntime({
      messages,
      isRunning: turn.running,
      convertMessage: (m: any) => ({
        id: m.id,
        role: m.role,
        content: [{ type: "text" as const, text: m.role === "user" ? "q" : "" }],
        ...(m.status ? { status: m.status } : {}),
      }),
      onNew: async () => {},
    });
    return h(AiPageContext.Provider, { value: page }, h(AssistantRuntimeProvider, { runtime, children: h(ThreadPrimitive.Messages, { children: () => h(Message) }) }));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(Harness)));
  return {
    container,
    snap: () => ({
      open: !!container.querySelector("div.aip-steps"),
      reason: container.querySelector(".aip-live-reason")?.textContent ?? null,
      line: container.querySelector(".aip-line-text")?.textContent ?? null,
    }),
    update: async (next: TurnState) => {
      flushSync(() => setTurn(next));
      await settle();
    },
    unmount: () => flushSync(() => root.unmount()),
  };
}

describe("运行中不替用户展开步骤列表", () => {
  it("对话 4：参数不对的调用、带时间段的调用、后面的十几次调用一路流进来，列表一直收着，推理句一直在活标题下", async () => {
    const all = conv4Parts().filter((p: any) => p.type !== "data-sm-message-meta");
    const t = mountTurn({ parts: all.slice(0, 3), running: true }, CONV4_STARTED_AT); // step-start、推理、计划
    await settle();
    expect(t.snap().open).toBe(false);
    for (const n of [4, 5, 9, 20]) {
      await t.update({ parts: all.slice(0, n), running: true });
      const snap = t.snap();
      expect(snap.open, `前 ${n} 个 part`).toBe(false);
      expect(snap.reason, `前 ${n} 个 part`).not.toBeNull();
    }
    t.unmount();
  });

  it("API 模型：input-streaming（参数在流）→ input-available（有窗口）→ 不带时间段的工具：一直收着", async () => {
    const r = { type: "reasoning", text: "先看本周的记录。", state: "done" };
    const base = { type: "tool-search_segments", toolCallId: "call_1" };
    const t = mountTurn({ parts: [r], running: true }, CONV4_STARTED_AT);
    await settle();
    expect(t.snap()).toMatchObject({ open: false, reason: "先看本周的记录。" });
    await t.update({ parts: [r, { ...base, state: "input-streaming", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-1" } }], running: true });
    expect(t.snap()).toMatchObject({ open: false, reason: "先看本周的记录。" });
    const ranged = { ...base, state: "input-available", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" } };
    await t.update({ parts: [r, ranged], running: true });
    expect(t.snap()).toMatchObject({ open: false, reason: "先看本周的记录。" });
    await t.update({ parts: [r, ranged, { type: "tool-get_frame_text", toolCallId: "c2", state: "input-streaming", input: { ids: [1] } }], running: true });
    expect(t.snap()).toMatchObject({ open: false, reason: "先看本周的记录。" });
    t.unmount();
  });

  it("用户点开过：之后出现的工具行、正文开始都不把它收起", async () => {
    const r = { type: "reasoning", text: "先细读这张。", state: "done" };
    const reading = { type: "tool-get_frame_text", toolCallId: "c1", state: "input-available", input: { ids: [1] } };
    const t = mountTurn({ parts: [r, reading], running: true }, CONV4_STARTED_AT);
    await settle();
    expect(t.snap().open).toBe(false);
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(t.snap().open).toBe(true);
    expect(t.snap().reason, "列表开着：活标题下不出那一句").toBeNull();
    const done = { ...reading, state: "output-available", output: { count: 0, frames: [] } };
    await t.update({ parts: [r, done, { type: "text", text: "结论：这张截图里是 Coursera 的线性代数第 3 周测验，得分 8/10。\n\n- 13:05 开始" }], running: true });
    expect(t.snap().open, "正文开始也不收").toBe(true);
    await t.update({ parts: [r, done, { type: "text", text: "结论：这张截图里是 Coursera 的线性代数第 3 周测验，得分 8/10。\n\n- 13:05 开始" }], running: false });
    expect(t.snap().open, "写完也不收").toBe(true);
    t.unmount();
  });

  it("等你确认（要用户动作）：自动展开，第一层写「等你确认 · …」", async () => {
    const approval = { type: "tool-configure_mcp_server", toolCallId: "m1", state: "approval-requested", input: { action: "add", name: "x" }, approval: { id: "ap1" } };
    const t = mountTurn({ parts: [approval], running: false, status: { type: "requires-action", reason: "tool-calls" } }, CONV4_STARTED_AT);
    await settle();
    const snap = t.snap();
    expect(snap.open).toBe(true);
    expect(snap.line).toMatch(/^等你确认/);
    t.unmount();
  });
});
