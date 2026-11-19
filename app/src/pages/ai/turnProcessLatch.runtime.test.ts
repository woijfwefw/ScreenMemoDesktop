/**
 * 步骤列表的开合（用户反馈 2026-11-19：思考过程默认展开；用户手动开合过的以用户为准，按这条回答记）——真的 TurnProcess + TurnLiveReason
 * 挂在真的 TurnStripProvider 下面（react-dom/client + assistant-ui 的 external store 运行时，DOM 是 testing/miniDom）。覆盖查询永远不回来。
 * - 对话 4 按 part 顺序流进来：失败的调用、带时间段的调用、不带时间段的工具行……列表从第一行起一直开着，推理就地在列表里，
 *   活标题下不重复那一句；
 * - API 模型：参数在流（input-streaming）→ 有窗口（input-available）：一直开着；
 * - 默认开着的：正文开始、写完都不收；
 * - 用户收起过的：之后出现的工具行、正文开始、写完都不替用户再展开；收起时最新一整句推理回到活标题下；
 * - 等你确认（要用户动作）：展开。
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

describe("步骤列表默认展开，用户开合过的以用户为准", () => {
  /** 列表里就地摊开的推理（ReasoningRow）的文字 */
  const inlineReasoning = (container: MiniElement) =>
    (container.querySelector("div.aip-steps")?.querySelectorAll(".aip-reasoning") ?? []).map((el) => el.textContent ?? "");

  it("对话 4：参数不对的调用、带时间段的调用、后面的十几次调用一路流进来，列表从第一行起一直开着；推理就地在列表里，活标题下不重复那一句", async () => {
    const all = conv4Parts().filter((p: any) => p.type !== "data-sm-message-meta");
    const t = mountTurn({ parts: all.slice(0, 3), running: true }, CONV4_STARTED_AT); // step-start、推理、计划
    await settle();
    expect(t.snap()).toMatchObject({ open: true, reason: null });
    expect(inlineReasoning(t.container).join("")).toContain("先按周统计本周和上周的记录。");
    for (const n of [4, 5, 9, 20]) {
      await t.update({ parts: all.slice(0, n), running: true });
      const snap = t.snap();
      expect(snap.open, `前 ${n} 个 part`).toBe(true);
      expect(snap.reason, `前 ${n} 个 part：列表开着，活标题下不出那一句`).toBeNull();
    }
    t.unmount();
  });

  it("API 模型：input-streaming（参数在流）→ input-available（有窗口）→ 不带时间段的工具：一直开着，推理在列表里", async () => {
    const r = { type: "reasoning", text: "先看本周的记录。", state: "done" };
    const base = { type: "tool-search_segments", toolCallId: "call_1" };
    const t = mountTurn({ parts: [r], running: true }, CONV4_STARTED_AT);
    await settle();
    expect(t.snap(), "只有推理：已经展开").toMatchObject({ open: true, reason: null });
    expect(inlineReasoning(t.container)).toEqual(["先看本周的记录。"]);
    await t.update({ parts: [r, { ...base, state: "input-streaming", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-1" } }], running: true });
    expect(t.snap()).toMatchObject({ open: true, reason: null });
    const ranged = { ...base, state: "input-available", input: { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" } };
    await t.update({ parts: [r, ranged], running: true });
    expect(t.snap()).toMatchObject({ open: true, reason: null });
    await t.update({ parts: [r, ranged, { type: "tool-get_frame_text", toolCallId: "c2", state: "input-streaming", input: { ids: [1] } }], running: true });
    expect(t.snap()).toMatchObject({ open: true, reason: null });
    expect(inlineReasoning(t.container)).toEqual(["先看本周的记录。"]);
    t.unmount();
  });

  it("默认开着的：正文开始、写完都不收", async () => {
    const r = { type: "reasoning", text: "先细读这张。", state: "done" };
    const reading = { type: "tool-get_frame_text", toolCallId: "c1", state: "input-available", input: { ids: [1] } };
    const t = mountTurn({ parts: [r, reading], running: true }, CONV4_STARTED_AT);
    await settle();
    expect(t.snap()).toMatchObject({ open: true, reason: null });
    const done = { ...reading, state: "output-available", output: { count: 0, frames: [] } };
    const answer = { type: "text", text: "结论：这张截图里是 Coursera 的线性代数第 3 周测验，得分 8/10。\n\n- 13:05 开始" };
    await t.update({ parts: [r, done, answer], running: true });
    expect(t.snap().open, "正文开始也不收").toBe(true);
    await t.update({ parts: [r, done, answer], running: false });
    expect(t.snap().open, "写完也不收").toBe(true);
    t.unmount();
  });

  it("用户收起过：之后出现的工具行、正文开始、写完都不替用户再展开；收起时最新一整句推理回到活标题下", async () => {
    const r = { type: "reasoning", text: "先细读这张。", state: "done" };
    const reading = { type: "tool-get_frame_text", toolCallId: "c1", state: "input-available", input: { ids: [1] } };
    const t = mountTurn({ parts: [r, reading], running: true }, CONV4_STARTED_AT);
    await settle();
    expect(t.snap().open).toBe(true);
    (t.container.querySelector("button.aip-line-btn") as MiniElement).click();
    await settle();
    expect(t.snap()).toMatchObject({ open: false, reason: "先细读这张。" });
    const more = { type: "tool-search_segments", toolCallId: "c2", state: "input-available", input: { query: "测验" } };
    await t.update({ parts: [r, reading, more], running: true });
    expect(t.snap(), "后来的工具行：不替用户展开").toMatchObject({ open: false, reason: "先细读这张。" });
    const done = { ...reading, state: "output-available", output: { count: 0, frames: [] } };
    const answer = { type: "text", text: "结论：这张截图里是 Coursera 的线性代数第 3 周测验，得分 8/10。\n\n- 13:05 开始" };
    await t.update({ parts: [r, done, more, answer], running: true });
    expect(t.snap(), "正文开始：不展开；活标题下那一句也撤掉").toMatchObject({ open: false, reason: null });
    await t.update({ parts: [r, done, more, answer], running: false });
    expect(t.snap().open, "写完也不展开").toBe(false);
    t.unmount();
  });

  it("等你确认（要用户动作）：展开，第一层写「等你确认 · …」", async () => {
    const approval = { type: "tool-configure_mcp_server", toolCallId: "m1", state: "approval-requested", input: { action: "add", name: "x" }, approval: { id: "ap1" } };
    const t = mountTurn({ parts: [approval], running: false, status: { type: "requires-action", reason: "tool-calls" } }, CONV4_STARTED_AT);
    await settle();
    const snap = t.snap();
    expect(snap.open).toBe(true);
    expect(snap.line).toMatch(/^等你确认/);
    t.unmount();
  });
});
