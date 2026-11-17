/**
 * 正文大图（AnswerFigures.tsx 的 FigureGroup，react-dom/client 真的挂载，DOM 是 testing/miniDom）：
 * 1–5 张的排法（data-n，一组最多 3 张、都在正文栏里）、第 4 张起「还有 n 张」、守卫还没结论时不加载像素也不能点、删了的 / 不显示的计数、
 * 一张都出不了时单独一行的退回成标记、第 9 张起不出大图、点击把 figureList 交给查看器、读屏标签。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const dom = installMiniDom();
const { document, window } = dom;
const invoke = vi.fn(async (command: string, args?: any) => (command === "frame_thumbnail_path" ? `/thumbs/${args?.id}_${args?.maxDim}.jpg` : null));
(window as any).screenmemo = { invoke, mediaUrl: (p: string) => `media://${p}`, subscribe: () => () => {} };
(globalThis as any).screenmemo = (window as any).screenmemo;

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext, createStore } = await import("./context");
const { AnswerTurnContext } = await import("./useEvidence");
const { FigureGroup } = await import("./AnswerFigures");
const { evidenceStamp } = await import("./EvidencePreview");

type Status = "ok" | "deleted" | "hidden" | undefined;
const frame = (id: number) => ({
  id,
  capturedAt: new Date(2026, 10, 14, 17, id % 60).getTime(),
  absPath: `C:/shots/${id}.webp`,
  appId: id % 2 ? "com.claude" : null,
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let root: ReturnType<typeof createRoot> | null = null;
let container: MiniElement;

function mount(ids: number[], statuses: Record<number, Status>, opts: { standalone?: boolean; order?: number[] } = {}) {
  const frames = new Map(Object.keys(statuses).map((k) => [Number(k), frame(Number(k))]));
  const order = opts.order ?? Object.keys(statuses).map(Number).filter((id) => statuses[id] !== "deleted" && statuses[id] !== "hidden");
  const figureList = order.filter((id) => statuses[id] === "ok").map((id) => frames.get(id)!);
  const openViewer = vi.fn();
  const page = {
    evidence: { getFrame: (id: number) => frames.get(id), framesVersion: 0, collectFrames() {}, hover: createStore(null) },
    nav: { openViewer, locateInTimeline: vi.fn(), openSegment: vi.fn() },
    appName: (id: string | null) => (id === "com.claude" ? "Claude" : ""),
    icons: {},
  };
  const turn = {
    messageId: "t1",
    turnId: "t1",
    running: false,
    frames: figureList,
    missingFrameIds: [],
    pendingFrameIds: [],
    segments: [],
    web: [],
    cited: true,
    allFrameIds: Object.keys(statuses).map(Number),
    segmentById: () => undefined,
    webById: () => undefined,
    status: (id: number) => statuses[id],
    figureIds: order,
    figureNo: (id: number) => (order.includes(id) ? order.indexOf(id) + 1 : undefined),
    figureList,
    linkEnabled: true,
    numbered: true,
    highlight: "近7天",
  };
  container = document.createElement("div") as unknown as MiniElement;
  document.body.appendChild(container as any);
  root = createRoot(container as any);
  flushSync(() =>
    root!.render(
      h(AiPageContext.Provider, { value: page as never }, h(AnswerTurnContext.Provider, { value: turn as never }, h(FigureGroup, { ids, standalone: opts.standalone }))),
    ),
  );
  return { openViewer, figureList };
}

const q = (sel: string) => container.querySelector(sel);
const qa = (sel: string) => container.querySelectorAll(sel);

beforeEach(() => invoke.mockClear());
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("排法：data-n 和「还有 n 张」", () => {
  it("1–3 张：data-n 就是张数；单张要更清楚的图，并排的都一样", async () => {
    for (const n of [1, 2, 3]) {
      // 每轮用新的 id：缩略图有模块级缓存，用过的不会再请求
      const ids = Array.from({ length: n }, (_, i) => n * 10 + i + 1);
      mount(ids, Object.fromEntries(ids.map((id) => [id, "ok"])));
      await settle();
      expect(q("div.aim-figs")?.getAttribute("data-n"), `n=${n}`).toBe(String(n));
      expect(qa("figure.aim-fig").length).toBe(n);
      expect(q("div.aim-figs-foot")).toBeNull();
      const dims = invoke.mock.calls.filter(([c]) => c === "frame_thumbnail_path").map(([, a]) => [a.id, a.maxDim]);
      expect(dims, `n=${n}`).toEqual(ids.map((id) => [id, n === 1 ? 1024 : 640]));
      // 单张才带「在时间线中定位」；并排的图注只有编号、时刻、应用
      expect(qa("button.aim-fig-loc").length, `n=${n}`).toBe(n === 1 ? 1 : 0);
      flushSync(() => root!.unmount());
      root = null;
      invoke.mockClear();
    }
  });

  it("4、5 张：前 3 张一行出图，组底「还有 n 张 · 逐张查看」，不在截图上叠 +N", async () => {
    for (const [n, more] of [
      [4, 1],
      [5, 2],
    ]) {
      const ids = Array.from({ length: n }, (_, i) => n * 100 + i + 1);
      mount(ids, Object.fromEntries(ids.map((id) => [id, "ok"])));
      await settle();
      expect(q("div.aim-figs")?.getAttribute("data-n"), `n=${n}`).toBe("3");
      expect(qa("figure.aim-fig").length).toBe(3);
      expect(q("div.aim-figs-foot")?.textContent).toContain(`还有 ${more} 张 · 逐张查看`);
      expect(container.textContent).not.toMatch(/\+\d/);
      flushSync(() => root!.unmount());
      root = null;
    }
  });
});

describe("状态", () => {
  it("守卫还没结论：占位骨架，没有 img、不是按钮、不请求缩略图", async () => {
    mount([1, 2], { 1: undefined, 2: "ok" });
    await settle();
    const pending = q("figure.aim-fig.is-pending");
    expect(pending).toBeTruthy();
    const media = pending!.querySelector(".aim-fig-media")!;
    expect(media.localName).toBe("div");
    expect(media.getAttribute("aria-busy")).toBe("true");
    expect(pending!.querySelector("img")).toBeNull();
    expect(pending!.textContent).toContain("正在确认截图…");
    expect(invoke.mock.calls.filter(([c, a]) => c === "frame_thumbnail_path" && a.id === 1)).toEqual([]);
  });

  it("能显示：button.aim-fig-media > img.frame-thumbnail.aim-fig-img，读屏标签带编号、时刻、应用", async () => {
    mount([1], { 1: "ok" });
    await settle();
    const button = q("button.aim-fig-media")!;
    expect(button).toBeTruthy();
    expect(button.querySelector("img.frame-thumbnail.aim-fig-img")).toBeTruthy();
    expect(button.getAttribute("aria-label")).toBe(`图 1 · 截图 ${evidenceStamp(frame(1).capturedAt)} · Claude`);
    expect(button.getAttribute("data-fig-id")).toBe("1");
    expect(q("figcaption.aim-fig-cap")?.textContent).toContain("图 1");
    // 单张：图注里有「在时间线中定位」
    expect(q("button.aim-fig-loc")).toBeTruthy();
  });

  it("删了的 / 不显示的不出图，组底计数", async () => {
    mount([1, 2, 3], { 1: "ok", 2: "deleted", 3: "hidden" });
    await settle();
    expect(qa("figure.aim-fig").length).toBe(1);
    expect(q("div.aim-figs-foot")?.textContent).toContain("2 张截图已删除或不显示");
  });

  it("一张都出不了：单独一行的退回成标记（「截图已删除」）；其他的什么都不出", async () => {
    mount([7], { 7: "deleted" }, { standalone: true, order: [] });
    await settle();
    expect(q("div.aim-figs")).toBeNull();
    expect(q("p")?.textContent).toContain("截图已删除");
    flushSync(() => root!.unmount());
    root = null;
    mount([7], { 7: "deleted" }, { order: [] });
    await settle();
    expect(container.textContent).toBe("");
  });

  it("第 9 张起不出大图（正文标记和来源块里还在）", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + 1);
    mount([9, 10], Object.fromEntries(ids.map((id) => [id, "ok"])), { order: ids });
    await settle();
    expect(q("div.aim-figs")).toBeNull();
  });
});

describe("交互", () => {
  it("点图：查看器拿到的是 figureList（和图注编号同一份），带检索词高亮", async () => {
    const { openViewer, figureList } = mount([2, 1], { 1: "ok", 2: "ok", 3: "ok" }, { order: [2, 1, 3] });
    await settle();
    const buttons = qa("button.aim-fig-media");
    expect(buttons.map((b) => b.getAttribute("data-fig-id"))).toEqual(["2", "1"]);
    buttons[1].dispatchEvent(miniEvent("click"));
    expect(openViewer).toHaveBeenCalledTimes(1);
    const [opened, list, opts] = openViewer.mock.calls[0];
    expect(opened.id).toBe(1);
    expect(list).toBe(figureList);
    expect(list.map((f: any) => f.id)).toEqual([2, 1, 3]);
    expect(opts).toEqual({ highlight: "近7天" });
  });
});
