/**
 * 来源一定有地方展开（fix2 复核 F1 / F6）：真的 TurnStripProvider（真的 blockSignature 认块）+ 真的 AnswerMarkdown（真的 remark 管线画块）
 * + TurnAnchor 放在同一棵树里，按真实的消息渲染（react-dom/client，DOM 是 testing/miniDom；时间带本身换成带标记的假组件）。
 * - 漏写闭合行、后面跟着 followups-v1：模型和渲染认的是同一个块 → 时间带画出来，来源在 .aim-tlb 里展开；
 * - 列表标记那一行上的围栏 / 引用块里的块：画出来，来源在块里；
 * - 缩进 4 格的「围栏」（Markdown 里是缩进代码块）：两边都不认 → 没有时间带，来源在 .aim-anchor；
 * - 模型认了块、正文里却没画出来（这里故意给 AnswerMarkdown 一段不同的文字）：TurnAnchor 看的是 TimelineBlock 真的挂上了没有，
 *   来源照样在 .aim-anchor 展开、裸时间不链接。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

/** assistant-ui 的消息作用域：可控的假消息（__originals 是背后的 UIMessage） */
const fake = vi.hoisted(() => ({ message: null as any }));
vi.mock("@assistant-ui/react", async (orig) => ({
  ...(await orig<any>()),
  useAuiState: (selector: (s: any) => unknown) => selector({ message: fake.message, optional: { message: fake.message } }),
  useAui: () => ({ message: () => ({ getState: () => fake.message }) }),
  getExternalStoreMessages: (message: any) => message?.__originals ?? [],
}));
const evidence = vi.hoisted(() => ({ turn: null as any }));
vi.mock("./useEvidence", async (orig) => ({ ...(await orig<any>()), useTurnEvidence: () => evidence.turn, useFrameStatuses: () => () => "ok" }));
vi.mock("./segmentRows", () => ({
  useSegmentRows: () => new Map(),
  useSegmentTitles: () => new Map(),
  useOpenSegment: () => () => {},
  segDrawerStore: { get: () => null, set() {}, subscribe: () => () => {} },
}));
vi.mock("../../ui/FrameThumbnail", async () => {
  const { createElement } = await import("react");
  return { FrameThumbnail: ({ className }: { className?: string }) => createElement("img", { className }) };
});
vi.mock("./TimeStrip", async (orig) => {
  const { createElement } = await import("react");
  return {
    ...(await orig<any>()),
    TurnTimeStrip: ({ mode }: { mode: string }) => createElement("div", { className: "fake-strip", "data-mode": mode }),
  };
});

const dom = installMiniDom();
const { document, window } = dom;
(window as any).screenmemo = { invoke: vi.fn(async () => null), mediaUrl: (p: string) => p, subscribe: () => () => {} };
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext, createStore } = await import("./context");
const { TurnStripProvider, stripMountStore } = await import("./useTurnStrip");
const { AnswerMarkdown } = await import("./AnswerMarkdown");
const { TurnAnchor } = await import("./TurnAnchor");
const { setSourceStripOpen, setSourcesPresent } = await import("./AnswerFooter");

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
const mounted: (() => void)[] = [];
afterEach(() => {
  // 断言失败时也卸掉（不留登记，不连累下一条）
  for (const off of mounted.splice(0)) off();
  setSourceStripOpen("turn-1", false);
  setSourcesPresent("turn-1", false);
});

const F = "```";
const at = (m: number, d: number, hh = 0, mm = 0) => new Date(2026, m - 1, d, hh, mm).getTime();
const STARTED = at(11, 17, 16, 24);

function message(text: string) {
  const original = { id: "m1", role: "assistant", metadata: { startedAt: STARTED, finishedAt: STARTED + 60_000 }, parts: [{ type: "text", text }] };
  return { id: "turn-1", status: { type: "complete" }, parts: original.parts, __originals: [original] };
}

function turn() {
  return {
    turnId: "turn-1",
    messageId: "turn-1",
    running: false,
    cited: true,
    frames: [],
    figureList: [],
    pendingFrameIds: [],
    missingFrameIds: [],
    segments: [{ id: 207, day: "2026-11-12", title: "标题", startTime: at(11, 12, 17, 46), endTime: at(11, 12, 19, 49), appIds: [] }],
    web: [],
    highlight: undefined,
    allFrameIds: [],
    segmentById: () => undefined,
    webById: () => undefined,
    status: () => "ok",
    figureIds: [],
    figureNo: () => undefined,
    startedAt: STARTED,
    window: null,
    queries: [],
    singleDay: null,
    segApps: () => [],
  };
}

function page() {
  return {
    nav: { openSegment: vi.fn(), openViewer: vi.fn(), locateInTimeline: vi.fn() },
    icons: {},
    appName: (id: string | null) => id ?? "",
    requestIcons: () => {},
    layout: { asideOpen: false, openAside: vi.fn(), requestFocusSources: vi.fn() },
    evidence: { hover: createStore(null), getFrame: () => undefined, framesVersion: 0, collectFrames: () => {} },
  } as any;
}

/** 按真实消息渲染；shown = 正文实际画出来的文字（默认就是消息的正文） */
function mount(text: string, shown = text) {
  fake.message = message(text);
  evidence.turn = turn();
  setSourcesPresent("turn-1", true);
  setSourceStripOpen("turn-1", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() =>
    root.render(
      h(AiPageContext.Provider, { value: page() }, h(TurnStripProvider, null, h("div", null, h(TurnAnchor), h(AnswerMarkdown, { text: shown, running: false, figures: true })))),
    ),
  );
  const c = container as unknown as MiniElement;
  let done = false;
  mounted.push(() => {
    if (done) return;
    done = true;
    flushSync(() => root.unmount());
  });
  return {
    c,
    tlb: () => c.querySelector(".aim-tlb"),
    anchor: () => c.querySelector(".aim-anchor"),
    unmount: () => {
      if (done) return;
      done = true;
      flushSync(() => root.unmount());
    },
  };
}

/** 来源开着时只在一个地方展开：时间带里（.aim-tlb[data-mode=sources]）或正文上方（.aim-anchor），不会两边都没有 */
function sourcesPlace(view: ReturnType<typeof mount>): "strip" | "anchor" | "nowhere" | "both" {
  const inStrip = view.tlb()?.getAttribute("data-mode") === "sources" && !!view.tlb()?.querySelector(".aim-src-h");
  const inAnchor = !!view.anchor()?.querySelector(".aim-src-h");
  return inStrip && inAnchor ? "both" : inStrip ? "strip" : inAnchor ? "anchor" : "nowhere";
}

describe("来源一定有地方展开（真的认块 + 真的画块）", () => {
  it("漏写闭合行、后面跟着 followups-v1：时间带画出来（不露 JSON），来源在时间带里", () => {
    const view = mount(`结论。\n\n11/14 17:25 那次在开会。\n\n${F}timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n\n${F}followups-v1\n["再看看上周?"]\n${F}`);
    expect(view.tlb()).not.toBeNull();
    expect(sourcesPlace(view)).toBe("strip");
    expect(view.c.textContent).not.toContain('"start"');
    // 时间带真的画了：落在带里的裸时间是链接
    expect(view.c.querySelector(".aim-md")!.querySelectorAll("button.aim-bt").map((el) => el.textContent)).toContain("11/14 17:25");
    expect(stripMountStore.get()["turn-1"]).toBe(1);
    view.unmount();
    expect(stripMountStore.get()["turn-1"]).toBeUndefined();
  });

  it("列表标记那一行上的围栏、引用块里的块：画出来，来源在时间带里", () => {
    for (const text of [
      `- ${F}timeline-v1\n  {"start":"2026-11-09","end":"2026-11-15"}\n  ${F}\n\n后文。`,
      `> ${F}timeline-v1\n> {"start":"2026-11-09","end":"2026-11-15"}\n> ${F}\n\n后文。`,
    ]) {
      const view = mount(text);
      expect(view.tlb(), text).not.toBeNull();
      expect(sourcesPlace(view), text).toBe("strip");
      view.unmount();
    }
  });

  it("缩进 4 格的「围栏」是缩进代码块：没有时间带，来源在正文上方", () => {
    const view = mount(`结论。\n\n    ${F}timeline-v1\n    {"start":"2026-11-09","end":"2026-11-15"}\n    ${F}`);
    expect(view.tlb()).toBeNull();
    expect(sourcesPlace(view)).toBe("anchor");
    view.unmount();
  });

  it("模型认了块、正文里却没画出来：来源照样在正文上方展开，裸时间不链到看不见的带", () => {
    const view = mount(`结论。\n\n${F}timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n${F}`, "结论。\n\n11/14 17:25 那次在开会。");
    expect(view.tlb()).toBeNull();
    expect(sourcesPlace(view)).toBe("anchor");
    expect(view.c.querySelector(".aim-md")!.querySelectorAll("button.aim-bt")).toEqual([]);
    expect(view.c.querySelector(".aim-md")!.textContent).toContain("11/14 17:25 那次在开会。");
    view.unmount();
  });

  it("没有块：来源在正文上方", () => {
    const view = mount("你在这台电脑上主要做三件事。");
    expect(sourcesPlace(view)).toBe("anchor");
    view.unmount();
  });
});
