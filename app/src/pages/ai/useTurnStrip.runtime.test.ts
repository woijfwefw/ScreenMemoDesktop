/**
 * TurnStripProvider（D03 §2.9；fix2 §3.1，react-dom/client 真的挂载，DOM 是 testing/miniDom；assistant-ui 的消息作用域换成可控的假状态）：
 * - 签名选择器只取工具 part（toolCallId + state + 有没有 output）、各条 startedAt / finishedAt 和状态：只改正文 text part（模拟流式 token）时
 *   签名不变、context 值是同一个对象（Object.is）；工具 part 变了才换新值；
 * - 时间带由 AI 决定：正文里没有 ```timeline-v1 块 → 不发覆盖请求、axis 为 null（哪怕查询窗口 ≥ 2h —— 用户报的「你对我了解如何？」）；
 * - 块闭合 → 按块写的范围取覆盖（激活之后）；写 {} → 按查询窗口；围栏没闭合 + 运行中 → pending、不请求，JSON 一个字一个字流进来时
 *   签名不变（provider 不随 token 重渲染）；运行中不再挂载即激活；老后端（未知命令）→ axis null、pending false。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom } from "../../testing/miniDom";

const fake = vi.hoisted(() => ({ message: null as any }));
vi.mock("@assistant-ui/react", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    useAuiState: (selector: (state: any) => unknown) => selector({ message: fake.message }),
    useAui: () => ({ message: () => ({ getState: () => fake.message }) }),
    getExternalStoreMessages: (message: any) => message?.__originals ?? [],
  };
});

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
const dom = installMiniDom();
const { document, window } = dom;
const invoke = vi.fn();
(window as any).screenmemo = { invoke, mediaUrl: (p: string) => p, subscribe: () => () => {} };

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { TurnStripProvider, blockSignature, stripSignature, stripVisible, useTurnStrip } = await import("./useTurnStrip");
const { clearTimeCoverageCache } = await import("./timeCoverage");
const { CONV4_STARTED, conv4Coverage } = await import("./__fixtures__/coverageShape");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(async () => {
  await sleep(30);
  dom.uninstall();
});
beforeEach(() => {
  invoke.mockReset();
  clearTimeCoverageCache();
});

const THIS_WEEK = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };
const LAST_WEEK = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };
const segPage = (id: string, range: Record<string, string>, state = "output-available") => ({
  type: "tool-search_segments",
  toolCallId: id,
  state,
  input: { ...range, limit: 50, offset: 0 },
  output: state === "output-available" ? { count: 0, has_more: false, segments: [] } : undefined,
});
const local = (y: number, m: number, d: number, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime();
const FENCE = "```";
const BLOCK = `上周无法可靠统计。\n\n${FENCE}timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n${FENCE}\n\n后面的正文。`;

/** 线程消息（假）：__originals 是背后的 UIMessage；正文 text part 在最后一个工具之后 */
function message(parts: any[], opts: { status?: string; text?: string } = {}) {
  const original = { id: "m1", role: "assistant", metadata: { startedAt: CONV4_STARTED }, parts: [...parts, { type: "text", text: opts.text ?? "" }] };
  return { id: "turn-1", status: { type: opts.status ?? "complete" }, parts: original.parts, __originals: [original] };
}

const seen: any[] = [];
const Consumer = () => {
  seen.push(useTurnStrip());
  return null;
};
function mount() {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const render = () => flushSync(() => root.render(h(TurnStripProvider, null, h(Consumer))));
  return { render, unmount: () => flushSync(() => root.unmount()) };
}
const last = () => seen[seen.length - 1];

describe("stripSignature", () => {
  it("只看工具 part、metadata 的起止和状态：正文文字变了签名不变", () => {
    const a = stripSignature(message([segPage("s1", THIS_WEEK)], { text: "本周" }));
    const b = stripSignature(message([segPage("s1", THIS_WEEK)], { text: "本周比上周多一些。" }));
    expect(a).toBe(b);
    expect(stripSignature(message([segPage("s1", THIS_WEEK, "input-available")]))).not.toBe(a);
    expect(stripSignature(message([segPage("s1", THIS_WEEK)], { status: "running" }))).not.toBe(a);
    expect(stripSignature(null)).toBe("");
  });
});

describe("blockSignature", () => {
  it("正文没有块 → \"\"；闭合 → \"c:\" + 原文；没闭合 + 运行中 → \"open\"（JSON 流进来时不变）；跑完了没闭合 → 当作闭合", () => {
    expect(blockSignature(message([segPage("s1", THIS_WEEK)], { text: "你在这台电脑上主要做三件事。" }))).toBe("");
    expect(blockSignature(message([segPage("s1", THIS_WEEK)], { text: BLOCK }))).toBe('c:{"start":"2026-11-09","end":"2026-11-15"}');
    const partial = (text: string) => blockSignature(message([segPage("s1", THIS_WEEK)], { status: "running", text }));
    expect(partial(`开头。\n\n${FENCE}timeline-v1\n`)).toBe("open");
    expect(partial(`开头。\n\n${FENCE}timeline-v1\n{"sta`)).toBe("open");
    expect(partial(`开头。\n\n${FENCE}timeline-v1\n{"start":"2026-11-09","end":"2026-11`)).toBe("open");
    // 等确认（requires-action）也算还在跑
    expect(blockSignature(message([], { status: "requires-action", text: `${FENCE}timeline-v1\n{` }))).toBe("open");
    // 这一轮结束了、模型漏写闭合行：按里面写的解析
    expect(blockSignature(message([], { text: `${FENCE}timeline-v1\n{}` }))).toBe("c:{}");
    expect(blockSignature(null)).toBe("");
  });

  it("只看正文（最后一个工具 / 推理之后的文字）：步骤说明里写的块不算", () => {
    const note = { type: "text", text: `${FENCE}timeline-v1\n{}\n${FENCE}` };
    expect(blockSignature(message([note, segPage("s1", THIS_WEEK)], { text: "结论。" }))).toBe("");
  });
});

describe("TurnStripProvider", () => {
  it("流式 token（只改 text part、没有块或块的围栏还没闭合）时 context 值是同一个对象；工具 part 变了才换新值", () => {
    seen.length = 0;
    invoke.mockImplementation(async () => conv4Coverage());
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: "本", status: "running" });
    const view = mount();
    view.render();
    const first = last();
    expect(first).not.toBeNull();
    expect(first.turnId).toBe("turn-1");
    expect(first.startedAt).toBe(CONV4_STARTED);
    expect(first.block).toBeNull();
    for (const text of ["本周比上周", "本周比上周多一些。", `本周比上周多一些。\n\n${FENCE}timeline-v1\n`, `本周比上周多一些。\n\n${FENCE}timeline-v1\n{"start":"2026-11`]) {
      fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text, status: "running" });
      view.render();
    }
    // 围栏开头出现那一下换了一次值（block: null → open），之后 JSON 一个字一个字流进来不再换
    const opened = last();
    expect(opened.block).toEqual({ key: "open", open: true, range: null });
    expect(opened.pending).toBe(true);
    const values = new Set(seen);
    expect(values.size).toBe(2);
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK), segPage("s3", { start_local: "2026-11-01 00:00", end_local: "2026-11-02" })], {
      text: "x",
      status: "running",
    });
    view.render();
    expect(last()).not.toBe(opened);
    expect(last().timeline.window.start).toBe(local(2026, 11, 1));
    view.unmount();
  });

  it("正文没有 timeline-v1 块：不发覆盖请求、axis 为 null、不占位——哪怕查询窗口 ≥ 2h、过程列表展开过（activate）", async () => {
    seen.length = 0;
    invoke.mockImplementation(async () => conv4Coverage());
    // 对话 7「你对我了解如何？」的形状：两次翻动态（本周 / 11/9–11/16），正文和时间无关
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: "你在这台电脑上主要做三件事。" });
    const view = mount();
    view.render();
    expect(last().timeline.window).not.toBeNull();
    const model = last();
    flushSync(() => model.activate());
    await sleep(40);
    expect(invoke).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ block: null, window: null, axis: null, pending: false });
    expect(stripVisible(last())).toBe(false);
    view.unmount();
  });

  it("块闭合：没激活时占位（pending）、不发请求；activate() 后按块写的范围取覆盖 → axis（按 setWidth 的宽建），pending=false", async () => {
    seen.length = 0;
    invoke.mockImplementation(async (cmd: string) => (cmd === "ai_time_coverage" ? conv4Coverage() : null));
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: BLOCK });
    const view = mount();
    view.render();
    await sleep(20);
    // 只写日期的 end = 那天结束（次日 0 点）
    expect(last()).toMatchObject({ running: false, pending: true, axis: null, coverage: null, window: { start: local(2026, 11, 9), end: local(2026, 11, 16) } });
    expect(last().block).toMatchObject({ open: false, range: { start: local(2026, 11, 9), end: local(2026, 11, 16) } });
    expect(stripVisible(last())).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    const model = last();
    flushSync(() => {
      model.activate();
      model.setWidth(600);
    });
    await sleep(40);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe("ai_time_coverage");
    const args = invoke.mock.calls[0][1];
    expect(args.start).toBeLessThanOrEqual(local(2026, 11, 9));
    expect(args.end).toBeGreaterThanOrEqual(local(2026, 11, 16));
    expect(args.end - args.start).toBeLessThan(8 * 86_400_000);
    expect(last().pending).toBe(false);
    expect(last().axis?.width).toBe(600);
    expect(last().axis?.window).toEqual({ start: local(2026, 11, 9), end: local(2026, 11, 16) });
    // 幂等；宽度不到半像素的变化不重建
    const settled = last();
    flushSync(() => {
      settled.activate();
      settled.setWidth(600.2);
    });
    expect(last()).toBe(settled);
    view.unmount();
  });

  it("写 {}：用这一轮查过的时间段（查询窗口）；写错的 JSON 也退回查询窗口", async () => {
    for (const body of ["{}", "{not json"]) {
      seen.length = 0;
      invoke.mockReset();
      clearTimeCoverageCache();
      invoke.mockImplementation(async () => conv4Coverage());
      fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: `前文。\n\n${FENCE}timeline-v1\n${body}\n${FENCE}` });
      const view = mount();
      view.render();
      expect(last().window, body).toEqual({ start: local(2026, 11, 9), end: local(2026, 11, 17, 16, 24) });
      flushSync(() => last().activate());
      await sleep(40);
      expect(invoke, body).toHaveBeenCalledTimes(1);
      expect(last().axis, body).not.toBeNull();
      view.unmount();
    }
  });

  it("运行中不再挂载即激活：块闭合、正文还在流时也要等进视口；围栏没闭合时激活了也不请求", async () => {
    seen.length = 0;
    invoke.mockImplementation(async () => conv4Coverage());
    fake.message = message([segPage("s1", THIS_WEEK)], { status: "running", text: `开头。\n\n${FENCE}timeline-v1\n{"start":"2026-11` });
    const view = mount();
    view.render();
    flushSync(() => last().activate());
    await sleep(40);
    expect(invoke).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ running: true, pending: true, axis: null, window: null });
    view.unmount();

    seen.length = 0;
    fake.message = message([segPage("s1", THIS_WEEK)], { status: "running", text: BLOCK });
    const closed = mount();
    closed.render();
    await sleep(40);
    expect(invoke).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ running: true, pending: true, axis: null });
    flushSync(() => last().activate());
    await sleep(40);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(last().axis).not.toBeNull();
    closed.unmount();
  });

  it("块的范围和查询窗口都没有 → 不画（不占位）；老后端（未知命令）→ 结果回来（null）后 pending=false、axis=null", async () => {
    seen.length = 0;
    fake.message = message([{ type: "tool-get_frame_text", toolCallId: "f", state: "output-available", input: { ids: [1] }, output: {} }], { text: `${FENCE}timeline-v1\n{}\n${FENCE}` });
    const none = mount();
    none.render();
    expect(last()).toMatchObject({ window: null, pending: false, axis: null });
    expect(last().block).not.toBeNull();
    expect(stripVisible(last())).toBe(false);
    none.unmount();

    seen.length = 0;
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_time_coverage"));
    fake.message = message([segPage("s1", THIS_WEEK)], { text: BLOCK });
    const view = mount();
    view.render();
    flushSync(() => last().activate());
    await sleep(40);
    expect(last()).toMatchObject({ pending: false, axis: null, coverage: null });
    expect(stripVisible(last())).toBe(false);
    view.unmount();
  });
});
