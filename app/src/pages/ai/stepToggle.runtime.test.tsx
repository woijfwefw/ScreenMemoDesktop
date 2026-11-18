/**
 * fix2 §8：每一行工具自己能点开「这一步交给 AI 的内容」——真的 TurnProcess 挂在 assistant-ui 的 external store 运行时下
 * （react-dom/client，DOM 是 testing/miniDom；时间带模型给 null = 这条回答没有时间带）：
 * - 展开列表后，有内容的行头部是 button.aip-step-tog（aria-expanded），计划行 / 在跑的行是静态的 .aip-step-tog.is-static；
 * - 点一行：内容（.aip-step-ctx）就在这一行的 .aip-step 里，aria-controls 指向它；再点收起，焦点留在开关上；两行可以同时开；
 * - 列表末尾没有聚合的「看交给 AI 的内容」（没有任何 .aip-given*）；
 * - 流式中同一行追加了一页：开着的行仍开着，第一页那一节仍开着，新来的一节收着；
 * - 动态点开页内只读抽屉（useOpenSegment 写 segDrawerStore），不是离开 AI 页的 nav.openSegment；截图缩略图打开查看器。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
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
// 后端：排除策略读不到（指纹 "unknown"），其余命令都返回 null
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));
// 时间带模型（A 的 TurnStripProvider）：null = 这条回答没有时间带（不画范围条）
vi.mock("./useTurnStrip", async (importOriginal) => ({ ...(await importOriginal<typeof import("./useTurnStrip")>()), useTurnStrip: () => null }));

const dom = installMiniDom();
const { document, window } = dom;
Object.assign(window as any, { setInterval, clearInterval });

const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { TurnProcess } = await import("./TurnProcess");
const { frameStatusStore } = await import("./useEvidence");
const { segDrawerStore } = await import("./segmentRows");

type FrameRow = import("../../types").FrameRow;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  segDrawerStore.set(null);
  frameStatusStore.set({ key: null, map: new Map() });
});

const T0 = new Date(2026, 10, 16, 13, 0).getTime();
const frame5: FrameRow = {
  id: 5,
  capturedAt: T0 + 5 * 60_000,
  absPath: "/f/5.jpg",
  appId: "chrome.exe",
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
};

type TurnState = { parts: any[]; running: boolean; id?: string };

function mountTurn(initial: TurnState) {
  const nav = { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() };
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus: () => {} },
    evidence: { getFrame: (id: number) => (id === 5 ? frame5 : undefined), collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => id ?? "",
    icons: {},
    nav,
    registerEscapeLayer: () => () => {},
  } as any;
  let setTurn: (next: TurnState) => void = () => {};
  const Message = () => {
    const role = useAuiState((s: any) => s.message.role);
    if (role !== "assistant") return null;
    return h("div", { className: "msg" }, h(TurnProcess));
  };
  function Harness() {
    const [turn, set] = useState(initial);
    setTurn = set;
    const messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] },
      { id: turn.id ?? "a1", role: "assistant", parts: turn.parts, metadata: { startedAt: T0 + 3_600_000, ...(turn.running ? {} : { finishedAt: T0 + 3_660_000 }) } },
    ];
    const runtime = useExternalStoreRuntime({
      messages,
      isRunning: turn.running,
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
  return {
    container,
    nav,
    $$,
    toggles: () => $$("button.aip-step-tog"),
    /** 点第一层（完成行 / 活标题）展开步骤列表 */
    openList: async () => {
      const line = (container.querySelector("button.aip-line") ?? container.querySelector("button.aip-line-btn")) as MiniElement;
      flushSync(() => line.click());
      await settle();
    },
    click: async (el: MiniElement) => {
      flushSync(() => el.click());
      await settle();
    },
    update: async (next: TurnState) => {
      flushSync(() => setTurn(next));
      await settle();
    },
    unmount: () => flushSync(() => root.unmount()),
  };
}

let seq = 0;
const done = (name: string, input: any, output: any) => ({ type: `tool-${name}`, toolCallId: `c${++seq}`, state: "output-available", input, output });
const seg = (id: number) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], summary_withheld: true });
const completeTurn = () => [
  { type: "reasoning", text: "先翻本周的动态。", state: "done" },
  done("update_todos", { items: [{ text: "翻动态" }] }, { count: 1, items: [{ text: "翻动态" }] }),
  done("search_segments", { query: "耳机" }, { count: 2, segments: [seg(1), seg(2)] }),
  done("get_frame_text", { ids: [5] }, { count: 1, frames: [{ id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: "Invoice list" }] }),
  { type: "text", text: "结论：这周找过两次耳机。" },
];
const hasGiven = (root: MiniElement) => root.querySelectorAll("*").some((el) => (el.getAttribute("class") ?? "").includes("aip-given"));

describe("每一行「交给 AI 的内容」：行自己是开关，内容就在这一行下面", () => {
  it("展开列表：有内容的行是 button.aip-step-tog（aria-expanded=false），计划行是静态的一条；没有聚合入口", async () => {
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    expect(t.toggles(), "列表收着时没有行").toHaveLength(0);
    await t.openList();
    const toggles = t.toggles();
    expect(toggles).toHaveLength(2);
    for (const button of toggles) {
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(button.getAttribute("aria-controls")).toBeNull();
      expect(button.getAttribute("title")).toBe("查看这次交给 AI 的内容");
    }
    const statics = t.$$(".aip-step-tog.is-static");
    expect(statics).toHaveLength(1);
    expect(statics[0].textContent).toContain("定了 1 步计划");
    expect(t.$$(".aip-step-ctx")).toHaveLength(0);
    expect(hasGiven(t.container)).toBe(false);
    t.unmount();
  });

  it("点一行：内容在这一行的 .aip-step 里、aria-controls 指向它；再点收起，焦点留在开关上；两行可以同时开", async () => {
    frameStatusStore.set({ key: "unknown", map: new Map([[5, "ok"]]) });
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    await t.openList();
    const [segRow, frameRow] = t.toggles();
    segRow.focus();
    await t.click(segRow);
    expect(segRow.getAttribute("aria-expanded")).toBe("true");
    const ctxs = t.$$(".aip-step-ctx");
    expect(ctxs).toHaveLength(1);
    const ctx = ctxs[0];
    expect(ctx.closest(".aip-step") === segRow.closest(".aip-step")).toBe(true);
    expect(segRow.getAttribute("aria-controls")).toBe(ctx.id);
    expect(ctx.getAttribute("role")).toBe("group");
    expect(ctx.getAttribute("aria-label")).toBe("交给 AI 的内容");
    // 这一次的两段动态（摘要没发：只有时间和应用）
    expect(ctx.querySelectorAll(".aip-ctx-item")).toHaveLength(2);
    expect(ctx.textContent).toContain("摘要没有发给 AI，只发了时间和应用");
    // 第二行也开：两行同时开着，各在各的行里
    await t.click(frameRow);
    expect(t.$$(".aip-step-ctx")).toHaveLength(2);
    expect(frameRow.getAttribute("aria-expanded")).toBe("true");
    const frameCtx = t.$$(".aip-step-ctx").find((el) => el.closest(".aip-step") === frameRow.closest(".aip-step"));
    expect(frameCtx?.textContent).toContain("Invoice list");
    // 再点第一行：收起，焦点还在开关上（按钮没有被换掉）
    await t.click(segRow);
    expect(segRow.getAttribute("aria-expanded")).toBe("false");
    expect(segRow.isConnected).toBe(true);
    expect(document.activeElement === segRow).toBe(true);
    expect(t.$$(".aip-step-ctx")).toHaveLength(1);
    expect(hasGiven(t.container)).toBe(false);
    t.unmount();
  });

  it("动态点开页内只读抽屉（useOpenSegment → segDrawerStore，上一段 / 下一段在这次结果的动态里走），不离开 AI 页；截图缩略图打开查看器", async () => {
    frameStatusStore.set({ key: "unknown", map: new Map([[5, "ok"]]) });
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    await t.openList();
    const [segRow, frameRow] = t.toggles();
    await t.click(segRow);
    const open = t.$$(".aip-step-ctx")[0].querySelectorAll("button.aip-ctx-open")[0];
    expect(open?.getAttribute("title")).toBe("打开这段动态");
    await t.click(open);
    expect(t.nav.openSegment).not.toHaveBeenCalled();
    expect(segDrawerStore.get()).toMatchObject({ turnId: "a1", segId: 1, day: "2026-11-16", list: [1, 2] });
    await t.click(frameRow);
    const thumb = t.$$("button.aip-ctx-thumb")[0];
    expect(thumb).toBeTruthy();
    await t.click(thumb);
    expect(t.nav.openViewer).toHaveBeenCalledTimes(1);
    expect(t.nav.openViewer.mock.calls[0][0]).toMatchObject({ id: 5 });
    t.unmount();
  });

  it("流式中同一行追加一页：开着的行仍开着，第一页那一节仍开着，新来的一节收着；还在跑的那一页不列", async () => {
    const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };
    const input = (offset: number) => ({ start_local: "2026-11-16 00:00", end_local: "2026-11-17 12:00", limit: 50, offset });
    const p1 = { type: "tool-search_segments", toolCallId: "p1", state: "output-available", input: input(0), output: { count: 50, total_count: 120, has_more: true, segments: [seg(1)] } };
    const p2 = { type: "tool-search_segments", toolCallId: "p2", state: "output-available", input: input(50), output: { count: 50, total_count: 120, has_more: true, segments: [seg(2)] } };
    const p3 = { type: "tool-search_segments", toolCallId: "p3", state: "input-available", input: input(100) };
    const t = mountTurn({ parts: [r, p1], running: true });
    await settle();
    await t.openList();
    const [row] = t.toggles();
    expect(row, "第一页已经完成：是开关").toBeTruthy();
    await t.click(row);
    expect(t.$$(".aip-step-ctx")).toHaveLength(1);
    await t.update({ parts: [r, p1, p2, p3], running: true });
    const [same] = t.toggles();
    expect(same === row, "同一个开关（行按 row.key 记，没有重挂）").toBe(true);
    expect(same.getAttribute("aria-expanded")).toBe("true");
    const ctx = t.$$(".aip-step-ctx");
    expect(ctx).toHaveLength(1);
    const pages = ctx[0].querySelectorAll("button.aip-ctx-page-h");
    expect(pages.map((b) => b.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    expect(pages.map((b) => b.textContent)).toEqual(["第 1 页 · 50 段", "第 2 页 · 50 段"]);
    t.unmount();
  });
});

describe("流式中用户开着的不被打乱（复核 F7 / F8 / F10）", () => {
  const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };

  it("第一页「再显示 N 条」展开着、焦点在「少显示一些」上：第二页跑完时第一页那一节不重挂（展开和焦点都留着）", async () => {
    const input = (offset: number) => ({ start_local: "2026-11-16 00:00", end_local: "2026-11-17 12:00", limit: 50, offset });
    const many = Array.from({ length: 12 }, (_, i) => seg(i + 1));
    const p1 = { type: "tool-search_segments", toolCallId: "q1", state: "output-available", input: input(0), output: { count: 50, total_count: 62, has_more: true, segments: many } };
    const p2run = { type: "tool-search_segments", toolCallId: "q2", state: "input-available", input: input(50) };
    const p2 = { ...p2run, state: "output-available", output: { count: 12, total_count: 62, has_more: false, segments: [seg(20)] } };
    const t = mountTurn({ parts: [r, p1, p2run], running: true });
    await settle();
    await t.openList();
    await t.click(t.toggles()[0]);
    const more = t.$$("button.aip-ctx-more")[0];
    expect(more.textContent).toBe("再显示 4 条");
    more.focus();
    await t.click(more);
    expect(more.textContent).toBe("少显示一些");
    expect(t.$$(".aip-step-ctx")[0].querySelectorAll(".aip-ctx-item")).toHaveLength(12);
    await t.update({ parts: [r, p1, p2], running: true });
    // 同一个按钮（第一页的 CtxBody 没有重挂）：还是「少显示一些」、焦点还在它上面
    expect(more.isConnected).toBe(true);
    expect(more.textContent).toBe("少显示一些");
    expect(document.activeElement === more).toBe(true);
    const pages = t.$$(".aip-step-ctx")[0].querySelectorAll("button.aip-ctx-page-h");
    expect(pages.map((b) => b.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    t.unmount();
  });

  it("并行的两次截图文字检索：后发的先跑完、用户在看它；先发的跑完插到前面时，开着的还是后发的那一节", async () => {
    const ocr = (id: string, query: string, out: boolean) => ({
      type: "tool-search_screenshots_ocr",
      toolCallId: id,
      state: out ? "output-available" : "input-available",
      input: { query },
      ...(out ? { output: { count: 1, frames: [{ id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: `${query} text` }] } } : {}),
    });
    const t = mountTurn({ parts: [r, ocr("o1", "invoice", false), ocr("o2", "receipt", true)], running: true });
    await settle();
    await t.openList();
    await t.click(t.toggles()[0]);
    expect(t.$$(".aip-step-ctx")[0].querySelectorAll("button.aip-ctx-page-h")).toHaveLength(0);
    await t.update({ parts: [r, ocr("o1", "invoice", true), ocr("o2", "receipt", true)], running: true });
    const heads = t.$$(".aip-step-ctx")[0].querySelectorAll("button.aip-ctx-page-h");
    expect(heads).toHaveLength(2);
    expect(heads[0].textContent).toContain("invoice");
    expect(heads.map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    t.unmount();
  });

  it("桶重新合并（第 3 次同名调用把前两行并成一行）：用户开着第 2 行，合并后的那一行仍开着", async () => {
    // 外部 / 其它工具：同名连续 ≥ 3 次才合成一桶
    const call = (id: string, n: number, out = true) => ({
      type: "tool-lookup_weather",
      toolCallId: id,
      state: out ? "output-available" : "input-available",
      input: { city: "c" + n },
      ...(out ? { output: { ok: n } } : {}),
    });
    const { buildTurnModel } = await import("./toolPresenter");
    const { rowOpen } = await import("./TurnProcess");
    const rows = (parts: any[]) => buildTurnModel(parts, { running: true, keyPrefix: "a1" }).items.filter((item: any) => item.type === "row") as any[];
    const two = rows([r, call("g1", 1), call("g2", 2)]);
    const three = rows([r, call("g1", 1), call("g2", 2), call("g3", 3, false)]);
    // 两次时是两行、第 3 次一来并成一行（row.key 换成第一次调用的，不再是用户点开的第 2 行的 key）
    expect(two).toHaveLength(2);
    expect(three).toHaveLength(1);
    expect(three[0].key).not.toBe(two[1].key);
    const opened = new Set([two[1].key, ...two[1].members.map((m: any) => m.key)]);
    expect(rowOpen(three[0], opened)).toBe(true);
    expect(rowOpen(three[0], new Set())).toBe(false);
    // 失败的调用并进后来成功的那一桶（row.key 换成那一桶第一次的）：开着的失败行合并后仍开着
    const fail = { type: "tool-search_segments", toolCallId: "f2", state: "output-error", input: { query: "耳机" }, errorText: "boom" };
    const ok = (id: string) => ({ type: "tool-search_segments", toolCallId: id, state: "output-available", input: { query: "耳机" }, output: { count: 1, segments: [seg(1)] } });
    const before = rows([r, ok("s1"), fail]);
    const after = rows([r, ok("s1"), fail, { ...ok("s3"), state: "input-available", output: undefined }]);
    const failRow = before.find((row) => row.members.some((m: any) => m.part.toolCallId === "f2"));
    const merged = after.find((row) => row.members.some((m: any) => m.part.toolCallId === "f2"));
    expect(failRow && merged).toBeTruthy();
    expect(merged.key).not.toBe(failRow.key);
    expect(rowOpen(merged, new Set([failRow.key, ...failRow.members.map((m: any) => m.key)]))).toBe(true);
  });

  it("步骤列表的开合按回答记：组件按下标复用到另一条回答时不带过去（重答 / 载入更早的消息）", async () => {
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    await t.openList();
    expect(t.$$(".aip-steps")).toHaveLength(1);
    await t.update({ parts: completeTurn(), running: false, id: "a2" });
    expect(t.$$(".aip-steps"), "另一条回答：默认收着").toHaveLength(0);
    t.unmount();
  });
});
