/**
 * 来源列表（SourcesBody）真的挂载（react-dom/client，DOM 是 testing/miniDom）：
 * - 截图网格按拍摄时间排，点开的查看器用的就是网格这份列表（「3 / 5」和 ← → 跟着网格走，不跳回 figureList 的引用顺序）；
 * - 正文没引用（cited = false，列的是工具用到的，对话 4 是 409 段）：ai_segment_rows / 代表帧守卫只问列出来的 8 段，
 *   点「显示全部」再问其余的；抽屉的上一段 / 下一段照旧在整份列表里走。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const spy = vi.hoisted(() => ({ rows: [] as number[][], statuses: [] as number[][], titles: [] as number[][], open: vi.fn() }));
vi.mock("./segmentRows", () => ({
  useSegmentRows: (ids: readonly number[]) => {
    spy.rows.push([...ids]);
    // 每段一个代表帧（id = 段 id + 10000）
    return new Map(ids.map((id) => [id, { id, rootId: id, startTime: 0, endTime: 0, apps: [], frameCount: 1, thumbId: id + 10_000 }]));
  },
  useSegmentTitles: (ids: readonly number[]) => {
    spy.titles.push([...ids]);
    return new Map();
  },
  useOpenSegment: () => spy.open,
}));
vi.mock("./useEvidence", async (orig) => ({
  ...(await orig<any>()),
  useFrameStatuses: (ids: readonly number[]) => {
    spy.statuses.push([...ids]);
    return () => "ok";
  },
}));
vi.mock("../../ui/FrameThumbnail", async () => {
  const { createElement } = await import("react");
  return { FrameThumbnail: ({ className }: { className?: string }) => createElement("img", { className }) };
});

const dom = installMiniDom();
const { document } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext, createStore } = await import("./context");
const { SourcesBody, SRC_SEGS_SHOWN } = await import("./SourcesSection");

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});

const T = (d: number, hh: number, mm: number) => new Date(2026, 10, d, hh, mm).getTime();
const frame = (id: number, at: number) => ({ id, capturedAt: at, absPath: `C:/s/${id}.webp`, appId: "Code.exe", ocrText: null, deviceId: "d1", starred: false, note: null, ocrRegions: null, fileSize: 1, windowTitle: null }) as any;
const seg = (id: number, start: number) => ({ id, day: "2026-11-12", title: `标题 ${id}`, startTime: start, endTime: start + 60_000, appIds: [] }) as any;

function mount(turn: any) {
  const openViewer = vi.fn();
  const page = {
    nav: { openSegment: vi.fn(), openViewer, locateInTimeline: vi.fn() },
    icons: {},
    appName: (id: string | null) => id ?? "",
    requestIcons: () => {},
    evidence: { hover: createStore(null), getFrame: (id: number) => frame(id, T(12, 9, 0)), framesVersion: 0, collectFrames: () => {} },
  } as any;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(AiPageContext.Provider, { value: page }, h(SourcesBody, { turn, elapsedMs: 1000, onOpenProcess: () => {} }))));
  return { container: container as unknown as MiniElement, openViewer, unmount: () => flushSync(() => root.unmount()) };
}

const baseTurn = (extra: Record<string, unknown> = {}) => ({
  turnId: "m1",
  messageId: "m1",
  running: false,
  cited: true,
  frames: [],
  figureList: [],
  pendingFrameIds: [],
  missingFrameIds: [],
  segments: [],
  web: [],
  highlight: undefined,
  ...extra,
});

describe("截图网格 → 查看器", () => {
  it("网格按拍摄时间排；点哪一张，查看器的列表就是网格这一份（不是 figureList 的引用顺序）", async () => {
    // figureList（引用顺序）17:25、16:55、13:55 → 网格 13:55、16:55、17:25
    const figureList = [frame(14538, T(14, 17, 25)), frame(14381, T(14, 16, 55)), frame(2317, T(10, 13, 55))];
    const view = mount(baseTurn({ frames: figureList, figureList }));
    await settle();
    const tiles = view.container.querySelectorAll("button.aim-src-shot");
    expect(tiles.map((b) => Number(b.getAttribute("data-frame")))).toEqual([2317, 14381, 14538]);
    tiles[0].click();
    expect(view.openViewer).toHaveBeenCalledTimes(1);
    const [opened, list] = view.openViewer.mock.calls[0];
    expect(opened.id).toBe(2317);
    expect(list.map((f: any) => f.id)).toEqual([2317, 14381, 14538]);
    view.unmount();
  });
});

describe("正文没引用、工具用到了 409 段", () => {
  it("动态行 / 代表帧守卫 / 短标题只问列出来的 8 段；「显示全部」之后才问其余的；抽屉的列表是整份", async () => {
    spy.rows.length = 0;
    spy.statuses.length = 0;
    spy.titles.length = 0;
    const segments = Array.from({ length: 409 }, (_, i) => seg(1000 + i, T(12, 9, 0) + i * 120_000));
    const view = mount(baseTurn({ cited: false, segments }));
    await settle();
    const maxRows = Math.max(...spy.rows.map((ids) => ids.length));
    expect(maxRows).toBe(SRC_SEGS_SHOWN);
    expect(Math.max(...spy.statuses.map((ids) => ids.length))).toBeLessThanOrEqual(SRC_SEGS_SHOWN);
    expect(Math.max(...spy.titles.map((ids) => ids.length))).toBeLessThanOrEqual(SRC_SEGS_SHOWN);
    // 点一行：抽屉的上一段 / 下一段在整份 409 段里走
    (view.container.querySelector("button.aim-src-seg") as MiniElement).click();
    expect(spy.open.mock.calls[0][1]).toHaveLength(409);
    // 显示全部：这时才问其余的
    (view.container.querySelector("button.aim-src-all") as MiniElement).click();
    await settle();
    expect(spy.rows[spy.rows.length - 1]).toHaveLength(409);
    view.unmount();
  });
});
