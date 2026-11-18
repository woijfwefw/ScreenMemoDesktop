/**
 * AI 放的时间带（```timeline-v1，TimelineBlock；D03 fix2 §2–§3）真的挂载：AnswerMarkdown + TurnAnchor 放在同一棵树里
 * （react-dom/client，DOM 是 testing/miniDom；时间带模型直接用 TurnStripContext 给，时间带本身换成带标记的假组件——它自己的画法、
 * 48px、点击在 timeStrip.test / timeStrip.runtime.test 里测）：
 * - 块画在 AI 写它的位置（第一段后面 → .aim-md 的第二个子元素是 .aim-tlb）；第二个块、推理里的块不画，也不露 JSON；
 * - 流式中围栏没闭合：同尺寸骨架（aria-busy）；结尾写到一半的围栏开头先不显示；
 * - 没有来源时带不可点；点带 → 来源头 + 带（sources）+ 来源列表都在 .aim-tlb 里，.aim-anchor 不渲染；运行中不可点、不展开；
 * - 没有时间带时来源照旧在 .aim-anchor；裸时间只在画了时间带、落在带的范围里时是链接（R10）；
 * - 表格只防极端输出：30 行全显示，超过 100 行才折（R7）；answer.css 的正文元素样式不进 .aim-tlb。
 */
import { readFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

/** TurnAnchor / 来源列表读的消息状态 */
const aui = vi.hoisted(() => ({ state: { message: { id: "m1", status: { type: "complete" } }, optional: { message: null } } as any }));
vi.mock("@assistant-ui/react", async (orig) => ({ ...(await orig<any>()), useAuiState: (selector: (s: any) => unknown) => selector(aui.state) }));
/** 这一轮的证据（正文 chip、来源头 / 列表都读它） */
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
/** 时间带：带标记的假组件（mode、能不能点；点它 = onOpenSources） */
vi.mock("./TimeStrip", async (orig) => {
  const { createElement } = await import("react");
  return {
    ...(await orig<any>()),
    TurnTimeStrip: ({ mode, onOpenSources }: { mode: string; onOpenSources?: () => void }) =>
      createElement("div", { className: "fake-strip", "data-mode": mode, "data-clickable": onOpenSources ? "" : undefined, onClick: onOpenSources }),
  };
});

const dom = installMiniDom();
const { document } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext, createStore } = await import("./context");
const { TurnStripContext } = await import("./useTurnStrip");
const { AnswerMarkdown, TABLE_GUARD } = await import("./AnswerMarkdown");
const { TurnAnchor } = await import("./TurnAnchor");
const { setSourceStripOpen, setSourcesPresent, sourceStripStore } = await import("./AnswerFooter");

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  setSourceStripOpen("m1", false);
  setSourcesPresent("m1", false);
  aui.state = { message: { id: "m1", status: { type: "complete" } }, optional: { message: null } };
});

const at = (m: number, d: number, hh = 0, mm = 0) => new Date(2026, m - 1, d, hh, mm).getTime();
const STARTED = at(11, 17, 16, 24);
const QUERY = { start: at(11, 9), end: STARTED };
const RANGE = { start: at(11, 9), end: at(11, 16) };
const F = "```";
const BODY = '{"start":"2026-11-09","end":"2026-11-15"}';
const ANSWER = [`上周无法可靠统计。`, `${F}timeline-v1\n${BODY}\n${F}`, `11/14 17:25 那次在开会。`, `${F}timeline-v1\n{}\n${F}`].join("\n\n");

const frame = (id: number, ms: number) => ({ id, capturedAt: ms, absPath: `C:/s/${id}.webp`, appId: "Code.exe", ocrText: null, deviceId: "d1", starred: false, note: null, ocrRegions: null, fileSize: 1, windowTitle: null });
function turn(extra: Record<string, unknown> = {}) {
  const frames = [frame(14538, at(11, 14, 17, 25))];
  return {
    turnId: "m1",
    messageId: "m1",
    running: false,
    cited: true,
    frames,
    figureList: frames,
    pendingFrameIds: [],
    missingFrameIds: [],
    segments: [{ id: 207, day: "2026-11-12", title: "标题", startTime: at(11, 12, 17, 46), endTime: at(11, 12, 19, 49), appIds: [] }],
    web: [],
    highlight: undefined,
    allFrameIds: [14538],
    segmentById: () => undefined,
    webById: () => undefined,
    status: () => "ok",
    figureIds: [],
    figureNo: () => undefined,
    startedAt: STARTED,
    window: QUERY,
    queries: [],
    singleDay: null,
    segApps: () => [],
    ...extra,
  };
}
const strip = (extra: Record<string, unknown> = {}) => ({
  turnId: "m1",
  running: false,
  startedAt: STARTED,
  timeline: { window: QUERY, frameTimes: new Map() },
  block: { key: BODY, open: false, range: RANGE },
  window: RANGE,
  coverage: null,
  axis: { width: 704 },
  pending: false,
  activate() {},
  setWidth() {},
  ...extra,
});
function page(extra: Record<string, unknown> = {}) {
  return {
    nav: { openSegment: vi.fn(), openViewer: vi.fn(), locateInTimeline: vi.fn() },
    icons: {},
    appName: (id: string | null) => id ?? "",
    requestIcons: () => {},
    layout: { asideOpen: false, openAside: vi.fn(), requestFocusSources: vi.fn() },
    evidence: { hover: createStore(null), getFrame: () => undefined, framesVersion: 0, collectFrames: () => {} },
    ...extra,
  } as any;
}

function mount(text: string, opts: { model?: any; running?: boolean; figures?: boolean } = {}) {
  evidence.turn = turn({ running: !!opts.running });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  const value = page();
  const model = opts.model === undefined ? strip() : opts.model;
  flushSync(() =>
    root.render(
      h(
        AiPageContext.Provider,
        { value },
        h(TurnStripContext.Provider, { value: model }, h("div", null, h(TurnAnchor), h(AnswerMarkdown, { text, running: !!opts.running, figures: opts.figures ?? true }))),
      ),
    ),
  );
  const c = container as unknown as MiniElement;
  return { c, md: () => c.querySelector(".aim-md")!, tlb: () => c.querySelector(".aim-tlb"), unmount: () => flushSync(() => root.unmount()) };
}

describe("timeline-v1 块的位置与降级", () => {
  it("画在 AI 写它的位置：第一段后面 → .aim-md 的第二个子元素是 .aim-tlb；第二个块什么都不画；不露 JSON、没有代码块", () => {
    const view = mount(ANSWER);
    const kids = view.md().children;
    expect(kids.length).toBe(3);
    expect(kids[1].className).toBe("aim-tlb");
    expect(kids[1].getAttribute("data-mode")).toBe("done");
    expect(view.c.querySelectorAll(".aim-tlb").length).toBe(1);
    expect(view.c.querySelectorAll(".fake-strip").length).toBe(1);
    expect(view.c.querySelector("pre")).toBeNull();
    expect(view.c.textContent).not.toContain('"start"');
    expect(view.c.textContent).not.toContain("timeline-v1");
    // 来源没展开：正文上方的 .aim-anchor 不渲染
    expect(view.c.querySelector(".aim-anchor")).toBeNull();
    view.unmount();
  });

  it("推理 / 摘要（figures 关）里的块不画；没有时间带（模型 block 为 null / 画不出来）也不画", () => {
    for (const [opts, label] of [
      [{ figures: false }, "推理"],
      [{ model: strip({ block: null, axis: null }) }, "没有块"],
      [{ model: strip({ axis: null, pending: false }) }, "画不出来"],
      [{ model: null }, "不在回答里"],
    ] as const) {
      const view = mount(ANSWER, opts as any);
      expect(view.tlb(), label).toBeNull();
      expect(view.c.querySelector("pre"), label).toBeNull();
      expect(view.c.textContent, label).not.toContain('"start"');
      view.unmount();
    }
  });

  it("流式中围栏没闭合：同尺寸骨架（aria-busy、读屏「正在画时间带…」），不露半截 JSON；结尾写到一半的围栏开头先不显示", () => {
    aui.state = { message: { id: "m1", status: { type: "running" } }, optional: { message: null } };
    const model = strip({ running: true, block: { key: "open", open: true, range: null }, window: null, axis: null, pending: true });
    const view = mount(`上周无法可靠统计。\n\n${F}timeline-v1\n{"start":"2026-11`, { model, running: true });
    const tlb = view.tlb()!;
    expect(tlb).not.toBeNull();
    expect(tlb.getAttribute("aria-busy")).toBe("true");
    expect(tlb.getAttribute("aria-label")).toBe("正在画时间带…");
    expect(view.c.textContent).not.toContain('{"start"');
    view.unmount();
    // 闭合行刚写出来（显示时它还被当成半截围栏藏着，Markdown 里这一块仍是没闭合的）：模型已经按原文认了这一块 → 照样画，不闪掉一下
    const closing = mount(`上周无法可靠统计。\n\n${F}timeline-v1\n${BODY}\n${F}`, { model: strip({ running: true }), running: true });
    expect(closing.tlb()).not.toBeNull();
    expect(closing.tlb()!.hasAttribute("aria-busy")).toBe(false);
    closing.unmount();
    const partial = mount(`上周无法可靠统计。\n\n${F}timel`, { model: strip({ running: true, block: null, axis: null }), running: true });
    expect(partial.c.querySelector("pre")).toBeNull();
    expect(partial.c.textContent).not.toContain("timel");
    partial.unmount();
  });
});

describe("来源跟着时间带走", () => {
  it("没有来源时带不可点；有来源时点带 → 来源头 + 带（sources）+ 来源列表都在 .aim-tlb 里，.aim-anchor 不渲染", () => {
    const view = mount(ANSWER);
    expect(view.c.querySelector(".fake-strip")!.hasAttribute("data-clickable")).toBe(false);
    view.unmount();

    setSourcesPresent("m1", true);
    const open = mount(ANSWER);
    const band = open.c.querySelector(".fake-strip")!;
    expect(band.hasAttribute("data-clickable")).toBe(true);
    flushSync(() => (band as any).click());
    expect(sourceStripStore.get().m1).toBe(true);
    const tlb = open.tlb()!;
    expect(tlb.getAttribute("data-mode")).toBe("sources");
    expect(tlb.getAttribute("role")).toBe("region");
    const kids = tlb.children.map((el) => el.className);
    const head = kids.indexOf("aim-src-h");
    const strip = kids.indexOf("fake-strip");
    const list = kids.indexOf("aim-src");
    expect(head).toBeGreaterThanOrEqual(0);
    expect(strip).toBeGreaterThan(head);
    expect(list).toBeGreaterThan(strip);
    expect(tlb.querySelector(".fake-strip")!.getAttribute("data-mode")).toBe("sources");
    // 有轴：来源头写「滚轮缩放 · 拖动平移」
    expect(tlb.querySelector(".aim-src-hint")).not.toBeNull();
    expect(open.c.querySelector(".aim-anchor")).toBeNull();
    // 块还在正文里原来的位置
    expect(open.md().children[1]).toBe(tlb);
    open.unmount();
  });

  it("没有时间带时来源照旧在 .aim-anchor（来源头 + 列表，没有带、没有滚轮提示）", () => {
    setSourcesPresent("m1", true);
    setSourceStripOpen("m1", true);
    const view = mount("你在这台电脑上主要做三件事。", { model: strip({ block: null, window: null, axis: null }) });
    const anchor = view.c.querySelector(".aim-anchor")!;
    expect(anchor).not.toBeNull();
    expect(anchor.querySelector(".aim-src-h")).not.toBeNull();
    expect(anchor.querySelector(".aim-src")).not.toBeNull();
    expect(anchor.querySelector(".aim-src-hint")).toBeNull();
    expect(view.c.querySelector(".fake-strip")).toBeNull();
    expect(view.tlb()).toBeNull();
    view.unmount();
  });

  it("运行中（正文还在流）：带不可点；来源开着也不展开", () => {
    setSourcesPresent("m1", true);
    setSourceStripOpen("m1", true);
    aui.state = { message: { id: "m1", status: { type: "running" } }, optional: { message: null } };
    const view = mount(ANSWER, { model: strip({ running: true }), running: true });
    const tlb = view.tlb()!;
    expect(tlb.getAttribute("data-mode")).toBe("done");
    expect(tlb.querySelector(".aim-src-h")).toBeNull();
    expect(view.c.querySelector(".fake-strip")!.hasAttribute("data-clickable")).toBe(false);
    expect(view.c.querySelector(".aim-anchor")).toBeNull();
    view.unmount();
  });
});

describe("裸时间（R10）、表格（R7）、正文元素样式", () => {
  it("裸时间只在画了时间带、落在带的范围里时是链接；没有时间带 → 原样文字", () => {
    const linked = mount(ANSWER);
    expect(linked.c.querySelectorAll("button.aim-bt").map((el) => el.textContent)).toEqual(["11/14 17:25"]);
    linked.unmount();
    const plain = mount(ANSWER, { model: strip({ block: null, window: null, axis: null }) });
    expect(plain.c.querySelector(".aim-bt")).toBeNull();
    expect(plain.c.textContent).toContain("11/14 17:25 那次在开会。");
    plain.unmount();
    // 带的范围不含这一刻：不链接
    const narrow = mount(ANSWER, { model: strip({ window: { start: at(11, 9), end: at(11, 10) } }) });
    expect(narrow.c.querySelector(".aim-bt")).toBeNull();
    narrow.unmount();
  });

  it("表格只防极端输出：30 行全显示（不折）；超过 100 行才折，按钮「显示全部 {n} 行」", () => {
    const table = (n: number) => ["| 应用 | 时长 |", "|---|---:|", ...Array.from({ length: n }, (_, i) => `| App ${i + 1} | ${i + 1} 分钟 |`)].join("\n");
    expect(TABLE_GUARD).toBe(100);
    const thirty = mount(table(30), { model: null });
    expect(thirty.c.querySelector(".aim-table")!.hasAttribute("data-clamped")).toBe(false);
    expect(thirty.c.querySelector(".aim-table-more")).toBeNull();
    expect(thirty.c.querySelectorAll("tr").length).toBe(31);
    thirty.unmount();
    const hundred = mount(table(100), { model: null });
    expect(hundred.c.querySelector(".aim-table-more")).toBeNull();
    hundred.unmount();
    const big = mount(table(101), { model: null });
    expect(big.c.querySelector(".aim-table")!.hasAttribute("data-clamped")).toBe(true);
    expect(big.c.querySelector(".aim-table-more")!.textContent).toBe("显示全部 101 行");
    big.unmount();
    const css = readFileSync(new URL("./answer.css", import.meta.url), "utf8");
    expect(css).toContain(".aim-table[data-clamped] tbody tr:nth-child(n + 101) { display: none; }");
    expect(css).not.toContain("nth-child(n + 11)");
  });

  it("answer.css：.aim-md 的元素选择器都排除 .aim-tlb 里的子树（来源区的 h3 / p / ul / li / a 不吃正文样式）；块本身有自己的字号 / 边距", () => {
    const css = readFileSync(new URL("./answer.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // 按顶层的逗号切（:is(h1, h2) 里的逗号不切）
    const split = (list: string) => {
      const out: string[] = [];
      let depth = 0;
      let cur = "";
      for (const ch of list) {
        if (ch === "(") depth += 1;
        if (ch === ")") depth -= 1;
        if (ch === "," && depth === 0) {
          out.push(cur.trim());
          cur = "";
        } else cur += ch;
      }
      return [...out, cur.trim()];
    };
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) => split(m[1]));
    // 只看「.aim-md 元素」这种裸元素规则（ul.aim-tl、li.aim-ag 这类带类名的是议程自己的规则，不在里面）
    const elementRules = selectors.filter((sel) => /^\.aim-md\s+(?::not\(pre\)\s*>\s*)?(?::is\()?(?:p|strong|b|h[1-4]|ul|ol|li|hr|blockquote|code|a)(?![\w.-])/.test(sel));
    expect(elementRules.length).toBeGreaterThanOrEqual(15);
    for (const sel of elementRules) expect(sel, sel).toContain(":where(:not(.aim-tlb *))");
    expect(css).toMatch(/\.aim-md \.aim-tlb \{[^}]*font-size: var\(--fs-4\);[^}]*\}/);
  });
});
