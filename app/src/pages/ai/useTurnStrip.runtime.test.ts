/**
 * TurnStripProvider（D03 §2.9，react-dom/client 真的挂载，DOM 是 testing/miniDom；assistant-ui 的消息作用域换成可控的假状态）：
 * - 签名选择器只取工具 part（toolCallId + state + 有没有 output）、各条 startedAt / finishedAt 和状态：只改正文 text part（模拟流式 token）时
 *   签名不变、context 值是同一个对象（Object.is）；工具 part 变了才换新值；
 * - 窗口在 [2h, 62 天] 里、还没激活：pending（占位），不发请求；activate() 后取覆盖 → axis（按 setWidth 报上来的宽建）、pending=false；
 * - 运行中的一轮挂载即激活；老后端（未知命令）→ axis null、pending false。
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
const { TurnStripProvider, stripSignature, useTurnStrip } = await import("./useTurnStrip");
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

/** 线程消息（假）：__originals 是背后的 UIMessage */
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

describe("TurnStripProvider", () => {
  it("流式 token（只改 text part）时 context 值是同一个对象；工具 part 变了才换新值", () => {
    seen.length = 0;
    invoke.mockImplementation(async () => conv4Coverage());
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: "本" });
    const view = mount();
    view.render();
    const first = last();
    expect(first).not.toBeNull();
    expect(first.turnId).toBe("turn-1");
    expect(first.startedAt).toBe(CONV4_STARTED);
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: "本周比上周" });
    view.render();
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)], { text: "本周比上周多一些。" });
    view.render();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const value of seen) expect(Object.is(value, first)).toBe(true);
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK), segPage("s3", { start_local: "2026-11-01 00:00", end_local: "2026-11-02" })]);
    view.render();
    expect(last()).not.toBe(first);
    expect(last().timeline.window.start).toBe(new Date(2026, 10, 1).getTime());
    view.unmount();
  });

  it("完成的一轮：没激活时占位（pending）、不发请求；activate() 后取覆盖 → axis（按 setWidth 的宽建），pending=false", async () => {
    seen.length = 0;
    invoke.mockImplementation(async (cmd: string) => (cmd === "ai_time_coverage" ? conv4Coverage() : null));
    fake.message = message([segPage("s1", THIS_WEEK), segPage("s2", LAST_WEEK)]);
    const view = mount();
    view.render();
    await sleep(20);
    expect(last()).toMatchObject({ running: false, pending: true, axis: null, coverage: null });
    expect(invoke).not.toHaveBeenCalled();
    const model = last();
    flushSync(() => {
      model.activate();
      model.setWidth(600);
    });
    await sleep(40);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe("ai_time_coverage");
    expect(last().pending).toBe(false);
    expect(last().axis?.width).toBe(600);
    expect(last().axis?.pieces.some((p: any) => p.kind === "weekDivider")).toBe(true);
    // 幂等；宽度不到半像素的变化不重建
    const settled = last();
    flushSync(() => {
      settled.activate();
      settled.setWidth(600.2);
    });
    expect(last()).toBe(settled);
    view.unmount();
  });

  it("运行中的一轮挂载即激活；窗口 < 2 小时 / 没有带区间的调用：不占位、没有轴", async () => {
    seen.length = 0;
    invoke.mockImplementation(async () => conv4Coverage());
    fake.message = message([segPage("s1", THIS_WEEK, "input-available")], { status: "running" });
    const view = mount();
    view.render();
    await sleep(40);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(last().running).toBe(true);
    expect(last().axis).not.toBeNull();
    view.unmount();

    seen.length = 0;
    invoke.mockClear();
    fake.message = message([segPage("s9", { start_local: "2026-11-17 15:00", end_local: "2026-11-17 16:00" })]);
    const short = mount();
    short.render();
    await sleep(20);
    expect(last()).toMatchObject({ pending: false, axis: null });
    fake.message = message([{ type: "tool-get_frame_text", toolCallId: "f", state: "output-available", input: { ids: [1] }, output: {} }]);
    short.render();
    expect(last()).toMatchObject({ pending: false, axis: null });
    expect(last().timeline.window).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    short.unmount();
  });

  it("老后端（未知命令）：结果回来了（null）→ pending=false、axis=null（时间带收起）", async () => {
    seen.length = 0;
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_time_coverage"));
    fake.message = message([segPage("s1", THIS_WEEK, "input-available")], { status: "running" });
    const view = mount();
    view.render();
    await sleep(40);
    expect(last()).toMatchObject({ pending: false, axis: null, coverage: null });
    view.unmount();
  });
});
