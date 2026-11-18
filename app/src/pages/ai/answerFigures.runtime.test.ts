/**
 * 正文引用的截图（AnswerFigures.tsx 的 FigureGroup，react-dom/client 真的挂载，DOM 是 testing/miniDom）——D03 焦点裁切：
 * 一组最多 2 张（data-n）、第 3 张起「还有 n 张」、要裁的图走原图（convertFileSrc(absPath)，不走缩略图队列）、整张图读够用的缩略图、没有「图 N」和
 * 「在时间线中定位」、放大键是图的兄弟节点（不在 button.aim-fig-media 里面）、图注有当天位置刻度、没有应用 id 的帧不写「未知」；
 * 有 OCR 命中时按 left / top / width 定位到焦点（不用 transform）。守卫还没结论时不加载像素也不能点、删了的 / 不显示的计数、
 * 一张都出不了时单独一行的退回成 chip、第 9 张起不出图、点击把 figureList 交给查看器。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../../testing/miniDom";
import { FOCUS_IMG, REGIONS_14538, REGIONS_2755 } from "./__fixtures__/focusRegions";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
// 动态行（D 的 ai_segment_rows）在这里用不到
vi.mock("./segmentRows", () => ({
  useSegmentRows: () => new Map(),
  useOpenSegment: () => () => {},
  segDrawerStore: { get: () => null, set() {}, subscribe: () => () => {} },
}));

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
const { FIGS_SHOWN, FigureGroup, figureBudget } = await import("./AnswerFigures");
const { frameStamp } = await import("./EvidencePreview");

type Status = "ok" | "deleted" | "hidden" | undefined;
const frame = (id: number, regions: unknown = null, absPath = `C:/shots/${id}.webp`) => ({
  id,
  capturedAt: new Date(2026, 10, 14, 17, id % 60).getTime(),
  absPath,
  appId: id % 2 ? "com.claude" : null,
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: regions ? JSON.stringify(regions) : null,
  fileSize: 1,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let root: ReturnType<typeof createRoot> | null = null;
let container: MiniElement;

function mount(
  ids: number[],
  statuses: Record<number, Status>,
  opts: {
    standalone?: boolean;
    order?: number[];
    regions?: Record<number, unknown>;
    anchors?: Record<string, string[]>;
    paths?: Record<number, string>;
    queries?: string[];
    before?: number[][];
  } = {},
) {
  const frames = new Map(Object.keys(statuses).map((k) => [Number(k), frame(Number(k), opts.regions?.[Number(k)], opts.paths?.[Number(k)])]));
  const order = opts.order ?? Object.keys(statuses).map(Number).filter((id) => statuses[id] !== "deleted" && statuses[id] !== "hidden");
  const figureList = order.filter((id) => statuses[id] === "ok").map((id) => frames.get(id)!);
  const openViewer = vi.fn();
  const page = {
    evidence: { getFrame: (id: number) => frames.get(id), framesVersion: 0, collectFrames() {}, hover: createStore(null) },
    nav: { openViewer, locateInTimeline: vi.fn(), openSegment: vi.fn() },
    // 没有应用 id 时 appName(null) 会给未翻译的「未知」：组件不该去问
    appName: (id: string | null) => (id === "com.claude" ? "Claude" : "未知"),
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
    startedAt: null,
    window: null,
    queries: opts.queries ?? [],
    singleDay: null,
    segApps: () => [],
    linkEnabled: true,
    numbered: true,
    highlight: "近7天",
  };
  container = document.createElement("div") as unknown as MiniElement;
  document.body.appendChild(container as any);
  root = createRoot(container as any);
  flushSync(() =>
    root!.render(
      h(
        AiPageContext.Provider,
        { value: page as never },
        h(AnswerTurnContext.Provider, { value: turn as never }, h(FigureGroup, { ids, standalone: opts.standalone, anchors: opts.anchors, before: opts.before })),
      ),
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
  it("一组最多 2 张", () => {
    expect(FIGS_SHOWN).toBe(2);
  });

  it("1–2 张：data-n 就是张数；整张图（没有强命中，不裁）读够用的缩略图（单张 1024、并排 640），不解码整张原图；没有「图 N」和「在时间线中定位」", async () => {
    for (const n of [1, 2]) {
      const ids = Array.from({ length: n }, (_, i) => n * 10 + i + 1);
      const dim = n === 1 ? 1024 : 640;
      invoke.mockClear();
      mount(ids, Object.fromEntries(ids.map((id) => [id, "ok"])));
      await settle();
      expect(q("div.aim-figs")?.getAttribute("data-n"), `n=${n}`).toBe(String(n));
      expect(qa("figure.aim-fig").length).toBe(n);
      expect(q("div.aim-figs-foot")).toBeNull();
      expect(invoke.mock.calls.filter(([c]) => c === "frame_thumbnail_path").map(([, a]) => [a.id, a.maxDim])).toEqual(ids.map((id) => [id, dim]));
      expect(qa("img.frame-thumbnail").map((img) => img.getAttribute("src"))).toEqual(ids.map((id) => `media:///thumbs/${id}_${dim}.jpg`));
      expect(qa("button.aim-fig-loc").length).toBe(0);
      expect(container.textContent).not.toMatch(/图 \d/);
      flushSync(() => root!.unmount());
      root = null;
    }
  });

  it("3、4 张：前 2 张出图，组底「还有 n 张 · 逐张查看」，不在截图上叠 +N", async () => {
    for (const [n, more] of [
      [3, 1],
      [4, 2],
    ]) {
      const ids = Array.from({ length: n }, (_, i) => n * 100 + i + 1);
      mount(ids, Object.fromEntries(ids.map((id) => [id, "ok"])));
      await settle();
      expect(q("div.aim-figs")?.getAttribute("data-n"), `n=${n}`).toBe("2");
      expect(qa("figure.aim-fig").length).toBe(2);
      expect(q("div.aim-figs-foot")?.textContent).toContain(`还有 ${more} 张 · 逐张查看`);
      expect(container.textContent).not.toMatch(/\+\d/);
      flushSync(() => root!.unmount());
      root = null;
    }
  });
});

describe("状态", () => {
  it("守卫还没结论：占位骨架，没有 img、不是按钮、不请求图", async () => {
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

  it("能显示：button.aim-fig-media > img.frame-thumbnail.aim-fig-img.ai-shot；放大键是兄弟节点；图注有当天位置刻度、时刻、应用", async () => {
    mount([1], { 1: "ok" });
    await settle();
    const button = q("button.aim-fig-media")!;
    expect(button).toBeTruthy();
    expect(button.querySelector("img.frame-thumbnail.aim-fig-img")).toBeTruthy();
    expect(button.querySelector("img.ai-shot.aim-crop-img")).toBeTruthy();
    expect(button.getAttribute("aria-label")).toBe(`截图 ${frameStamp(frame(1).capturedAt)} · Claude`);
    expect(button.getAttribute("data-fig-id")).toBe("1");
    // 放大键：在 .aim-fig-box 里、和图同级；不在按钮里面，只给指针
    const zoom = q("button.aim-fig-zoom")!;
    expect(zoom).toBeTruthy();
    expect(button.querySelector(".aim-fig-zoom")).toBeNull();
    expect(zoom.closest("button.aim-fig-media")).toBeNull();
    expect(zoom.getAttribute("tabindex")).toBe("-1");
    expect(zoom.getAttribute("aria-hidden")).toBe("true");
    const cap = q("figcaption.aim-fig-cap")!;
    expect(cap.querySelector(".aim-fig-pos")).toBeTruthy();
    expect(cap.textContent).not.toContain("图 1");
    expect(cap.textContent).toContain("Claude");
    expect(q("button.aim-fig-loc")).toBeNull();
  });

  it("没有应用 id 的帧：读屏「截图 {time}」、图注只写时间，不出现「未知」", async () => {
    mount([2], { 2: "ok" });
    await settle();
    expect(q("button.aim-fig-media")?.getAttribute("aria-label")).toBe(`截图 ${frameStamp(frame(2).capturedAt)}`);
    expect(container.textContent).not.toContain("未知");
    expect(q(".aim-fig-app")).toBeNull();
  });

  it("有 OCR 命中：按裁切排（is-crop），原图加载后按 left / top / width 定位到焦点（不用 transform）", async () => {
    mount([14538], { 14538: "ok" }, { regions: { 14538: REGIONS_14538 }, anchors: { 14538: ["24 分钟", "5 小时 54 分"] } });
    await settle();
    expect(q("figure.aim-fig.is-crop")).toBeTruthy();
    const img = q("img.aim-crop-img")! as any;
    expect(img.getAttribute("class")).toContain("is-contain");
    // 要裁：读原图（OCR 框是原图像素坐标），不走缩略图队列
    expect(img.getAttribute("src")).toBe("media://C:/shots/14538.webp");
    expect(invoke.mock.calls.filter(([c]) => c === "frame_thumbnail_path")).toEqual([]);
    img.naturalWidth = FOCUS_IMG.w;
    img.naturalHeight = FOCUS_IMG.h;
    flushSync(() => img.dispatchEvent(miniEvent("load", { bubbles: false })));
    await settle();
    expect(img.getAttribute("class")).toContain("is-cropped");
    expect(img.getAttribute("class")).toContain("is-loaded");
    expect(String(img.style.left)).toMatch(/^-\d+(\.\d+)?px$/);
    expect(String(img.style.top)).toMatch(/^-\d+(\.\d+)?px$/);
    expect(String(img.style.width)).toMatch(/^\d+(\.\d+)?px$/);
    expect(img.style.transform).toBeUndefined();
  });

  it("原图不进缩略图的内存缓存：重挂载时照样等进视口才读（不挤掉时间线的缩略图、视口外的原图不一挂上就读进来）", async () => {
    const opts = { regions: { 14538: REGIONS_14538 }, anchors: { 14538: ["24 分钟", "5 小时 54 分"] } };
    mount([14538], { 14538: "ok" }, opts);
    await settle();
    expect(q("img.aim-crop-img")?.getAttribute("src")).toBe("media://C:/shots/14538.webp");
    flushSync(() => root!.unmount());
    root = null;
    // 再挂一次，这次一直不进视口
    class NeverVisible {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const g = globalThis as any;
    const prev = g.IntersectionObserver;
    g.IntersectionObserver = NeverVisible;
    try {
      mount([14538], { 14538: "ok" }, opts);
      await settle();
      expect(q("img.aim-crop-img")?.getAttribute("src")).toBeNull();
    } finally {
      g.IntersectionObserver = prev;
    }
  });

  it("压缩过的文件（*.history.jpg）、锚点没有强命中（本轮检索词不算）：整张图（is-whole，object-fit: contain）", async () => {
    mount([3], { 3: "ok" }, { regions: { 3: REGIONS_14538 }, anchors: { 3: ["24 分钟"] }, paths: { 3: "C:/shots/3.history.jpg" } });
    await settle();
    expect(q("figure.aim-fig.is-whole")).toBeTruthy();
    expect(q("figure.aim-fig.is-crop")).toBeNull();
    expect(q("img.aim-crop-img")?.getAttribute("class")).toContain("is-contain");
    flushSync(() => root!.unmount());
    root = null;
    mount([5], { 5: "ok" }, { regions: { 5: REGIONS_14538 }, anchors: { 5: ["没有这个词"] }, queries: ["24 分钟"] });
    await settle();
    expect(q("figure.aim-fig.is-whole")).toBeTruthy();
    flushSync(() => root!.unmount());
    root = null;
    // 对话 4 末段的 Telegram 截图：句子只提到 Telegram / Claude，本轮检索词「小时」字面上命中角落的「14小时前」——照样整张图
    mount([2755], { 2755: "ok" }, { regions: { 2755: REGIONS_2755 }, anchors: { 2755: ["Claude", "Telegram"] }, queries: ["近7天", "小时"] });
    await settle();
    expect(q("figure.aim-fig.is-whole")).toBeTruthy();
    const img = q("img.aim-crop-img")! as any;
    img.naturalWidth = FOCUS_IMG.w;
    img.naturalHeight = FOCUS_IMG.h;
    flushSync(() => img.dispatchEvent(miniEvent("load", { bubbles: false })));
    await settle();
    expect(img.getAttribute("class")).toContain("is-contain");
    expect(img.getAttribute("class")).not.toContain("is-cropped");
  });

  it("删了的 / 不显示的不出图，组底计数", async () => {
    mount([1, 2, 3], { 1: "ok", 2: "deleted", 3: "hidden" });
    await settle();
    expect(qa("figure.aim-fig").length).toBe(1);
    expect(q("div.aim-figs-foot")?.textContent).toContain("2 张截图已删除或不显示");
  });

  it("一张都出不了：单独一行的退回成 chip（「截图已删除」）；其他的什么都不出", async () => {
    mount([7], { 7: "deleted" }, { standalone: true, order: [] });
    await settle();
    expect(q("div.aim-figs")).toBeNull();
    expect(q("p")?.textContent).toContain("截图已删除");
    expect(q("p")?.querySelector(".aim-tc.is-gone")).toBeTruthy();
    flushSync(() => root!.unmount());
    root = null;
    mount([7], { 7: "deleted" }, { order: [] });
    await settle();
    expect(container.textContent).toBe("");
  });

  it("整条回答最多 FIG_MAX 张大图，只数单独一行的引用：前面几组画满了 → 这一组退回成 chip（正文 chip 和来源块里还在）", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const ok = Object.fromEntries(ids.map((id) => [id, "ok" as Status]));
    // 前面 4 组各画 2 张 = 8 张：名额用完，单独一行的退回成 chip
    mount([9, 10], ok, { order: ids, standalone: true, before: [[1, 2], [3, 4], [5, 6], [7, 8]] });
    await settle();
    expect(q("div.aim-figs")).toBeNull();
    expect(q("p")?.querySelector(".aim-tc")).toBeTruthy();
  });

  it("句子 / 表格里的 chip 不占大图名额：正文先在表格里引用了 9 张，单独一行的第 9 张照样出大图（F3）", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => i + 1);
    mount([9], Object.fromEntries(ids.map((id) => [id, "ok" as Status])), { order: ids, standalone: true, before: [] });
    await settle();
    expect(qa("figure.aim-fig").length).toBe(1);
  });

  it("名额只剩一张：这一组画一张，其余折成「还有 n 张」；前面删了的 / 不显示的不占名额", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const ok = Object.fromEntries(ids.map((id) => [id, "ok" as Status]));
    mount([9, 10], ok, { order: ids, before: [[1, 2], [3, 4], [5, 6], [7]] });
    await settle();
    expect(qa("figure.aim-fig").length).toBe(1);
    expect(q("div.aim-figs-foot")?.textContent).toContain("还有 1 张");
    flushSync(() => root!.unmount());
    root = null;
    mount([9, 10], { ...ok, 1: "deleted", 2: "hidden" }, { order: ids, before: [[1, 2], [3, 4], [5, 6], [7, 8]] });
    await settle();
    expect(qa("figure.aim-fig").length).toBe(2);
    expect(figureBudget([[1, 2], [3, 4], [5, 6], [7, 8]], () => "ok")).toBe(0);
    expect(figureBudget([[1, 2, 3], [4]], () => "ok")).toBe(FIGS_SHOWN);
    expect(figureBudget([[1, 2], [3, 4], [5, 6], [7]], () => "ok")).toBe(1);
  });
});

describe("交互", () => {
  it("点图 / 点放大键：查看器拿到的是 figureList，带检索词高亮", async () => {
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
    qa("button.aim-fig-zoom")[0].dispatchEvent(miniEvent("click"));
    expect(openViewer).toHaveBeenCalledTimes(2);
    expect(openViewer.mock.calls[1][0].id).toBe(2);
  });
});
