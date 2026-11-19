/**
 * fix2 §8 + S05：每一行工具自己能点开「这一步交给 AI 的内容」，内容是一张三线表（RowTable → StepTable）——
 * 真的 TurnProcess 挂在 assistant-ui 的 external store 运行时下（react-dom/client，DOM 是 testing/miniDom；时间带模型给 null）：
 * - 步骤列表默认展开（运行中、写完都是；用户收起的按这条回答记）：有内容的行头部是 button.aip-step-tog（aria-expanded），
 *   计划行 / 在跑的行是静态的 .aip-step-tog.is-static；
 * - 点一行：表（.aip-step-ctx 里的 table.stb-t，没有 .aip-ctx 灰底）就在这一行的 .aip-step 里，aria-controls 指向它；
 *   再点收起，焦点留在开关上；两行可以同时开；
 * - 表里一行一条（.stb-row），能点开的行带 aria-expanded；点开的行里「打开这段动态」写 segDrawerStore（页内抽屉），截图打开查看器；
 * - 流式中同一行追加了一页：表里多一行，开着的表格行仍开着；还在跑的那一页不列；
 * - 表的状态（排序、视图、展开的行）记在 ToolRow 里：这一步收起再展开还在；并行的两次检索合并时用户在看的视图不变。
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
// 后端：排除策略读不到（指纹 "unknown"），其余命令都返回 null（ai_segment_rows 给不出整行：展开区只放工具输出里有的）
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
const { rememberFullSegment } = await import("./stepDetails");

type FrameRow = import("../../types").FrameRow;

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  segDrawerStore.set(null);
  frameStatusStore.set({ key: null, map: new Map() });
});

const T0 = new Date(2026, 10, 16, 13, 0).getTime();
const frameAt = (id: number, minutes: number, ocrText: string | null = null): FrameRow => ({
  id,
  capturedAt: T0 + minutes * 60_000,
  absPath: `/f/${id}.jpg`,
  appId: "chrome.exe",
  ocrText,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  windowTitle: "Invoices — Chrome",
});
const FRAMES = new Map<number, FrameRow>([
  [5, frameAt(5, 5, "Invoice list receipt total")],
  [6, frameAt(6, 9, "invoice draft")],
]);

type TurnState = { parts: any[]; running: boolean; id?: string };

function mountTurn(initial: TurnState) {
  const nav = { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() };
  const page = {
    integrations: { mcpServers: [] },
    composer: { focus: () => {} },
    evidence: { getFrame: (id: number) => FRAMES.get(id), collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
    appName: (id: string | null) => (id === "chrome.exe" ? "Chrome" : (id ?? "")),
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
  const lineToggle = () => (container.querySelector("button.aip-line") ?? container.querySelector("button.aip-line-btn")) as MiniElement;
  return {
    container,
    nav,
    $$,
    toggles: () => $$("button.aip-step-tog"),
    /** 步骤列表默认展开（运行中、写完都是）：不用点第一层就在；断言它在、第一层的开关写着 aria-expanded=true */
    expectListOpen: () => {
      expect(container.querySelectorAll("div.aip-steps"), "步骤列表默认展开").toHaveLength(1);
      expect(lineToggle().getAttribute("aria-expanded")).toBe("true");
    },
    /** 点第一层（完成行 / 活标题）：开着就收起、收着就展开 */
    toggleList: async () => {
      flushSync(() => lineToggle().click());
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

/** 这一步（.aip-step）里的表格行；按文字找某一行 */
const stepOf = (toggle: MiniElement) => toggle.closest(".aip-step") as MiniElement;
const tableRows = (step: MiniElement) => step.querySelectorAll("tr.stb-row");
const rowWith = (step: MiniElement, text: string) => tableRows(step).find((tr) => (tr.textContent ?? "").includes(text));
const buttonWith = (root: MiniElement, text: string) => root.querySelectorAll("button").find((b) => (b.textContent ?? "").includes(text));
const headerButton = (step: MiniElement, label: string) =>
  step.querySelectorAll("button.stb-sort").find((b) => (b.querySelector(".stb-lbl")?.textContent ?? "") === label);

let seq = 0;
const done = (name: string, input: any, output: any) => ({ type: `tool-${name}`, toolCallId: `c${++seq}`, state: "output-available", input, output });
/** 一段有摘要的动态：第一行是标题；筛查依据的指纹就是现在的（"unknown"）= 发出去的就是干净的 */
const seg = (id: number, title: string, hour: number, minutes = 30) => ({
  segment_id: id,
  start_local: `2026-11-16 ${String(hour).padStart(2, "0")}:00:00`,
  end_local: `2026-11-16 ${String(hour).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`,
  apps: ["Chrome"],
  sample_count: 12,
  summary: `${title}\n在几个页面之间比较了价格。`,
});
const segOutput = (segments: any[], extra: Record<string, unknown> = {}) => ({
  count: segments.length,
  segments,
  exclusion_key: "unknown",
  exclusion_check: Object.fromEntries(segments.map((s) => [String(s.segment_id), [5]])),
  ...extra,
});
const completeTurn = () => [
  { type: "reasoning", text: "先翻本周的动态。", state: "done" },
  done("update_todos", { items: [{ text: "翻动态" }] }, { count: 1, items: [{ text: "翻动态" }] }),
  done("search_segments", { query: "耳机" }, segOutput([seg(1, "耳机比价", 13, 50), seg(2, "预约维修", 14, 20)])),
  done("get_frame_text", { ids: [5] }, { count: 1, frames: [{ id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: "Invoice list" }] }),
  { type: "text", text: "结论：这周找过两次耳机。" },
];
const hasGiven = (root: MiniElement) => root.querySelectorAll("*").some((el) => (el.getAttribute("class") ?? "").includes("aip-given"));
const ready = () => frameStatusStore.set({ key: "unknown", map: new Map([[5, "ok"], [6, "ok"]]) });

describe("每一行「交给 AI 的内容」：行自己是开关，内容是这一行下面的一张表", () => {
  it("列表默认展开：有内容的行是 button.aip-step-tog（aria-expanded=false），计划行是静态的一条；没有聚合入口；用户收起列表时行跟着收起", async () => {
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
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
    // 用户点第一层收起列表：行都不在了；再点展开回来
    await t.toggleList();
    expect(t.$$("div.aip-steps")).toHaveLength(0);
    expect(t.toggles(), "列表收着时没有行").toHaveLength(0);
    await t.toggleList();
    expect(t.toggles()).toHaveLength(2);
    t.unmount();
  });

  it("点一行：表在这一行的 .aip-step 里（真的 <table>、没有灰底板）、aria-controls 指向它；再点收起，焦点留在开关上；两行可以同时开", async () => {
    ready();
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
    const [segToggle, frameToggle] = t.toggles();
    segToggle.focus();
    await t.click(segToggle);
    await settle();
    expect(segToggle.getAttribute("aria-expanded")).toBe("true");
    const ctxs = t.$$(".aip-step-ctx");
    expect(ctxs).toHaveLength(1);
    const ctx = ctxs[0];
    expect(ctx.closest(".aip-step") === stepOf(segToggle)).toBe(true);
    expect(segToggle.getAttribute("aria-controls")).toBe(ctx.id);
    expect(ctx.getAttribute("role")).toBe("group");
    expect(ctx.getAttribute("aria-label")).toBe("交给 AI 的内容");
    // 不再是灰底板；里面一张真的表：<th scope="col">，一段动态一行
    expect(ctx.className.split(/\s+/)).not.toContain("aip-ctx");
    expect(ctx.querySelectorAll(".aip-ctx")).toHaveLength(0);
    expect(ctx.querySelectorAll("table.stb-t")).toHaveLength(1);
    expect(ctx.querySelectorAll("th").every((th) => th.getAttribute("scope") === "col")).toBe(true);
    const rows = tableRows(stepOf(segToggle));
    expect(rows).toHaveLength(2);
    expect(ctx.textContent).toContain("耳机比价");
    expect(ctx.textContent).toContain("预约维修");
    // 整张表一个 Tab 停点
    expect(rows.filter((tr) => tr.getAttribute("tabindex") === "0")).toHaveLength(1);
    // 第二行也开：两行同时开着，各在各的行里
    await t.click(frameToggle);
    expect(t.$$(".aip-step-ctx")).toHaveLength(2);
    expect(frameToggle.getAttribute("aria-expanded")).toBe("true");
    const frameCtx = t.$$(".aip-step-ctx").find((el) => el.closest(".aip-step") === stepOf(frameToggle));
    expect(frameCtx?.querySelectorAll("table.stb-t")).toHaveLength(1);
    expect(tableRows(stepOf(frameToggle))).toHaveLength(1);
    // 再点第一行：收起，焦点还在开关上（按钮没有被换掉）
    await t.click(segToggle);
    expect(segToggle.getAttribute("aria-expanded")).toBe("false");
    expect(segToggle.isConnected).toBe(true);
    expect(document.activeElement === segToggle).toBe(true);
    expect(t.$$(".aip-step-ctx")).toHaveLength(1);
    expect(hasGiven(t.container)).toBe(false);
    t.unmount();
  });

  it("点开表里的一行（aria-expanded / aria-controls）：「打开这段动态」写页内抽屉（segDrawerStore），不离开 AI 页；截图打开查看器", async () => {
    ready();
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
    const [segToggle, frameToggle] = t.toggles();
    await t.click(segToggle);
    await settle();
    const step = stepOf(segToggle);
    const tr = rowWith(step, "耳机比价")!;
    expect(tr).toBeTruthy();
    expect(tr.getAttribute("aria-expanded")).toBe("false");
    await t.click(tr);
    expect(tr.getAttribute("aria-expanded")).toBe("true");
    const detail = step.querySelector("tr.stb-detail")!;
    expect(detail).toBeTruthy();
    expect(tr.getAttribute("aria-controls")).toBe(detail.id);
    await settle(40);
    const open = buttonWith(detail, "打开这段动态")!;
    expect(open, "展开区里有「打开这段动态」").toBeTruthy();
    await t.click(open);
    expect(t.nav.openSegment).not.toHaveBeenCalled();
    expect(segDrawerStore.get()).toMatchObject({ turnId: "a1", segId: 1, day: "2026-11-16" });
    expect(segDrawerStore.get()?.list).toEqual(expect.arrayContaining([1, 2]));
    // 细读那一行：点开那张截图，展开区里的图（或「查看这张截图」）打开查看器
    await t.click(frameToggle);
    const frameStep = stepOf(frameToggle);
    const frameTr = tableRows(frameStep)[0];
    expect(frameTr.getAttribute("aria-expanded")).toBe("false");
    await t.click(frameTr);
    const frameDetail = frameStep.querySelector("tr.stb-detail")!;
    expect(frameDetail).toBeTruthy();
    const viewer = frameDetail.querySelectorAll("button").find((b) => b.querySelector(".frame-thumbnail") != null || (b.textContent ?? "").includes("查看这张截图"));
    expect(viewer, "展开区里能点开查看器").toBeTruthy();
    await t.click(viewer!);
    expect(t.nav.openViewer).toHaveBeenCalledTimes(1);
    expect(t.nav.openViewer.mock.calls[0][0]).toMatchObject({ id: 5 });
    t.unmount();
  });

  it("展开区「全部 N 步」：重点步骤的 ★ 是 role=img + aria-label「重点步骤」（读屏分得出哪几步是重点），不是重点的占位 aria-hidden", async () => {
    ready();
    const at = (h: number, m: number) => new Date(2026, 10, 16, h, m).getTime();
    rememberFullSegment(1, {
      id: 1,
      startTime: at(13, 0),
      endTime: at(13, 50),
      status: "done",
      error: null,
      result: {
        aiProvider: null,
        aiModel: null,
        outputText: null,
        categories: null,
        structuredJson: JSON.stringify({
          v: 2,
          title: "耳机比价",
          steps: [
            { start_ms: at(13, 0), end_ms: at(13, 10), label: "比价格", detail: "", highlight: true },
            { start_ms: at(13, 10), end_ms: at(13, 20), label: "看评测", detail: "", highlight: false },
          ],
        }),
      },
      samples: [],
      samplesTotal: 0,
      merged: false,
      mergeAttempted: false,
      mergePrevId: null,
      mergeDecisionReason: null,
      mergeForced: false,
      apps: [],
    } as any);
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
    const [segToggle] = t.toggles();
    await t.click(segToggle);
    const step = stepOf(segToggle);
    await t.click(rowWith(step, "耳机比价")!);
    const detail = step.querySelector("tr.stb-detail")!;
    await t.click(buttonWith(detail, "全部 2 步")!);
    const marks = detail.querySelectorAll(".stb-dx-s") as MiniElement[];
    expect(marks).toHaveLength(2);
    expect(marks[0].getAttribute("role")).toBe("img");
    expect(marks[0].getAttribute("aria-label")).toBe("重点步骤");
    expect(marks[1].getAttribute("role")).toBeNull();
    expect(marks[1].getAttribute("aria-hidden")).toBe("true");
    t.unmount();
  });

  it("表的状态记在 ToolRow 里：按「时长」排序、点开一行，收起这一步再展开，排序和展开的行都还在", async () => {
    ready();
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
    const [segToggle] = t.toggles();
    await t.click(segToggle);
    const step = stepOf(segToggle);
    expect(tableRows(step)[0].textContent, "默认按开始时间倒序").toContain("预约维修");
    const durButton = headerButton(step, "时长")!;
    expect(durButton, "「时长」表头可点排序").toBeTruthy();
    durButton.focus();
    await t.click(durButton);
    const sortedTh = () => step.querySelectorAll("th").filter((th) => th.getAttribute("aria-sort") != null);
    expect(sortedTh()).toHaveLength(1);
    expect(sortedTh()[0].querySelector(".stb-lbl")?.textContent).toBe("时长");
    expect(sortedTh()[0].getAttribute("aria-sort")).toBe("descending");
    // 默认按开始时间倒序时 14:00 的「预约维修」在前；按时长从长到短：50 分钟的「耳机比价」排第一
    expect(tableRows(step)[0].textContent).toContain("耳机比价");
    expect(tableRows(step)[1].textContent).toContain("预约维修");
    await t.click(rowWith(step, "耳机比价")!);
    expect(rowWith(step, "耳机比价")!.getAttribute("aria-expanded")).toBe("true");
    // 收起这一步、再展开
    await t.click(segToggle);
    expect(t.$$(".aip-step-ctx")).toHaveLength(0);
    await t.click(segToggle);
    const again = stepOf(segToggle);
    const th = again.querySelectorAll("th").filter((cell) => cell.getAttribute("aria-sort") != null);
    expect(th).toHaveLength(1);
    expect(th[0].querySelector(".stb-lbl")?.textContent).toBe("时长");
    expect(tableRows(again)[0].textContent).toContain("耳机比价");
    expect(rowWith(again, "耳机比价")!.getAttribute("aria-expanded")).toBe("true");
    t.unmount();
  });

  it("流式中同一行追加一页：表里多一行，开着的表格行仍开着；还在跑的那一页不列", async () => {
    ready();
    const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };
    const input = (offset: number) => ({ start_local: "2026-11-16 00:00", end_local: "2026-11-17 12:00", limit: 50, offset });
    const p1 = { type: "tool-search_segments", toolCallId: "p1", state: "output-available", input: input(0), output: segOutput([seg(1, "耳机比价", 13)], { total_count: 120, has_more: true }) };
    const p2 = { type: "tool-search_segments", toolCallId: "p2", state: "output-available", input: input(50), output: segOutput([seg(2, "预约维修", 14)], { total_count: 120, has_more: true }) };
    const p3 = { type: "tool-search_segments", toolCallId: "p3", state: "input-available", input: input(100) };
    const t = mountTurn({ parts: [r, p1], running: true });
    await settle();
    t.expectListOpen();
    const [toggle] = t.toggles();
    expect(toggle, "第一页已经完成：是开关").toBeTruthy();
    await t.click(toggle);
    const step = stepOf(toggle);
    expect(tableRows(step)).toHaveLength(1);
    const first = rowWith(step, "耳机比价")!;
    await t.click(first);
    expect(first.getAttribute("aria-expanded")).toBe("true");
    await t.update({ parts: [r, p1, p2, p3], running: true });
    const [same] = t.toggles();
    expect(same === toggle, "同一个开关（行按 row.key 记，没有重挂）").toBe(true);
    expect(same.getAttribute("aria-expanded")).toBe("true");
    expect(t.$$(".aip-step-ctx")).toHaveLength(1);
    const rows = tableRows(stepOf(same));
    expect(rows).toHaveLength(2);
    expect(rowWith(stepOf(same), "耳机比价")!.getAttribute("aria-expanded")).toBe("true");
    expect(rowWith(stepOf(same), "预约维修")!.getAttribute("aria-expanded")).toBe("false");
    t.unmount();
  });
});

describe("流式中翻页（S05 复核）", () => {
  it("后面一页带来没有摘要的段：视图多出「有摘要」，用户在看的「全部」的排序和开着的行都不变；依赖数组定长（React 不报 useMemo 依赖变长）", async () => {
    ready();
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
    try {
      const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };
      const input = (offset: number) => ({ start_local: "2026-11-16 00:00", end_local: "2026-11-17 12:00", limit: 50, offset });
      const p1 = {
        type: "tool-search_segments",
        toolCallId: "q1",
        state: "output-available",
        input: input(0),
        output: segOutput([seg(1, "耳机比价", 13, 50), seg(2, "预约维修", 14, 20)], { total_count: 120, has_more: true }),
      };
      const pendingSeg = { segment_id: 3, start_local: "2026-11-16 15:00:00", end_local: "2026-11-16 15:10:00", apps: ["Chrome"], sample_count: 4, summary_status: "pending" };
      const p2 = { type: "tool-search_segments", toolCallId: "q2", state: "output-available", input: input(50), output: segOutput([pendingSeg], { total_count: 120, has_more: true }) };
      const t = mountTurn({ parts: [r, p1], running: true });
      await settle();
      t.expectListOpen();
      const [toggle] = t.toggles();
      await t.click(toggle);
      const step = () => stepOf(t.toggles()[0]);
      // 按时长从长到短、点开「耳机比价」
      await t.click(headerButton(step(), "时长")!);
      await t.click(rowWith(step(), "耳机比价")!);
      expect(rowWith(step(), "耳机比价")!.getAttribute("aria-expanded")).toBe("true");
      await t.update({ parts: [r, p1, p2], running: true });
      const seg2 = step().querySelector(".stb-seg") as MiniElement | null;
      expect(seg2, "多出「有摘要｜全部」").toBeTruthy();
      const pressed = seg2!.querySelectorAll("button").find((b) => b.getAttribute("aria-pressed") === "true")!;
      expect(pressed.textContent).toContain("全部");
      const sorted = step().querySelectorAll("th").filter((th) => th.getAttribute("aria-sort") != null);
      expect(sorted[0].querySelector(".stb-lbl")?.textContent).toBe("时长");
      expect(rowWith(step(), "耳机比价")!.getAttribute("aria-expanded")).toBe("true");
      expect(tableRows(step())).toHaveLength(3);
      expect(errors.filter((e) => e.includes("changed size between renders"))).toEqual([]);
      t.unmount();
    } finally {
      spy.mockRestore();
    }
  });

  it("失败那次和之后重试成功合成一行：失败表记下的状态（不排序）不套到结果表上，结果表照默认按开始时间倒序", async () => {
    ready();
    const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };
    const bad = { type: "tool-search_segments", toolCallId: "f1", state: "output-error", input: { limit: 999 }, errorText: "数据库暂时读不了" };
    const t = mountTurn({ parts: [r, bad], running: true });
    await settle();
    t.expectListOpen();
    const [toggle] = t.toggles();
    await t.click(toggle);
    const step = () => stepOf(t.toggles()[0]);
    expect(step().querySelector(".stb")?.getAttribute("data-view")).toBe("fail");
    // 在失败表上点一下（状态写进 ToolRow）
    await t.click(tableRows(step())[0]);
    const okPart = { type: "tool-search_segments", toolCallId: "f2", state: "output-available", input: { limit: 50 }, output: segOutput([seg(1, "耳机比价", 13, 50), seg(2, "预约维修", 14, 20)]) };
    await t.update({ parts: [r, bad, okPart], running: true });
    expect(step().querySelector(".stb")?.getAttribute("data-view")).toBe("all");
    const sorted = step().querySelectorAll("th").filter((th) => th.getAttribute("aria-sort") != null);
    expect(sorted).toHaveLength(1);
    expect(sorted[0].getAttribute("aria-sort")).toBe("descending");
    expect(tableRows(step())[0].textContent).toContain("预约维修");
    t.unmount();
  });
});

describe("流式中用户开着的不被打乱（复核 F7 / F8 / F10）", () => {
  const r = { type: "reasoning", text: "先翻本周的动态。", state: "done" };

  it("并行的两次截图文字检索：后发的先跑完、用户点开了它的一行；先发的跑完插到前面时，用户在看的视图和开着的那一行不变", async () => {
    ready();
    const ocr = (id: string, query: string, frame: number, out: boolean) => ({
      type: "tool-search_screenshots_ocr",
      toolCallId: id,
      state: out ? "output-available" : "input-available",
      input: { query },
      ...(out ? { output: { count: 1, total_count: 1, frames: [{ id: frame, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: `${query} text` }] } } : {}),
    });
    const t = mountTurn({ parts: [r, ocr("o1", "invoice", 6, false), ocr("o2", "receipt", 5, true)], running: true });
    await settle();
    t.expectListOpen();
    const [toggle] = t.toggles();
    await t.click(toggle);
    const step = () => stepOf(t.toggles()[0]);
    const pressedTab = () => step().querySelector(".stb-seg")?.querySelectorAll("button").find((b) => b.getAttribute("aria-pressed") === "true");
    // 两次已经并成整轮一行（一次还在跑）：「按词 / 按截图」两种看法，默认按词；用户切到「按截图」、点开那张截图
    expect(pressedTab()?.textContent).toContain("按词");
    await t.click(buttonWith(step().querySelector(".stb-seg")!, "按截图")!);
    expect(pressedTab()?.textContent).toContain("按截图");
    expect(tableRows(step())).toHaveLength(1);
    await t.click(tableRows(step())[0]);
    expect(tableRows(step())[0].getAttribute("aria-expanded")).toBe("true");
    const openKey = tableRows(step())[0].getAttribute("data-key");
    await t.update({ parts: [r, ocr("o1", "invoice", 6, true), ocr("o2", "receipt", 5, true)], running: true });
    // 先发的那次跑完、插到前面：用户在看的「按截图」不被切回默认，多了一张截图，开着的那一行仍开着
    expect(pressedTab()?.textContent).toContain("按截图");
    expect(tableRows(step())).toHaveLength(2);
    const still = tableRows(step()).find((tr) => tr.getAttribute("data-key") === openKey);
    expect(still?.getAttribute("aria-expanded")).toBe("true");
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
    const ok = (id: string) => ({ type: "tool-search_segments", toolCallId: id, state: "output-available", input: { query: "耳机" }, output: segOutput([seg(1, "耳机比价", 13)]) });
    const before = rows([r, ok("s1"), fail]);
    const after = rows([r, ok("s1"), fail, { ...ok("s3"), state: "input-available", output: undefined }]);
    const failRow = before.find((row) => row.members.some((m: any) => m.part.toolCallId === "f2"));
    const merged = after.find((row) => row.members.some((m: any) => m.part.toolCallId === "f2"));
    expect(failRow && merged).toBeTruthy();
    expect(merged.key).not.toBe(failRow.key);
    expect(rowOpen(merged, new Set([failRow.key, ...failRow.members.map((m: any) => m.key)]))).toBe(true);
  });

  it("步骤列表的开合按回答记：用户收起的不带到组件按下标复用的另一条回答上（重答 / 载入更早的消息），那一条照默认展开", async () => {
    const t = mountTurn({ parts: completeTurn(), running: false });
    await settle();
    t.expectListOpen();
    await t.toggleList();
    expect(t.$$(".aip-steps"), "用户收起了这一条").toHaveLength(0);
    await t.update({ parts: completeTurn(), running: false, id: "a2" });
    expect(t.$$(".aip-steps"), "另一条回答：照默认展开，不带用户在 a1 上的收起").toHaveLength(1);
    t.unmount();
  });
});
