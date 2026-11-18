/**
 * 渲染端的 ai_segment_rows 包装（segmentRows.ts）：归一化、批量取 + 模块缓存（同一批 id 不再问；"sm-storage-updated" 清空后重问）、
 * 老后端（未知桌面命令）→ 空 Map 且不再问、useOpenSegment 打开页内抽屉 / 老后端退回 nav.openSegment。
 * 真的用 react-dom/client 挂载（DOM 是 testing/miniDom），invoke 打桩。和 desktop/data/segmentRows.test.ts（数据层）不同名。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../../testing/miniDom";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../platform", () => ({ invoke, convertFileSrc: (p: string) => `file:///${p}` }));

const dom = installMiniDom();
const { document, window } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AiPageContext } = await import("./context");
const rowsMod = await import("./segmentRows");
const { normalizeSegRow, useSegmentRows, useOpenSegment, segDrawerStore, clearSegmentRowsCache, segmentRowsUnsupported, fetchSegmentRows, shortSegTitle, useSegmentTitles } = rowsMod;

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
afterAll(async () => {
  await settle();
  dom.uninstall();
});

const wire = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  rootId: id,
  startTime: 1_000 * id,
  endTime: 1_000 * id + 600_000,
  apps: ["Code.exe", "chrome.exe"],
  frameCount: 42,
  thumbId: 9000 + id,
  ...extra,
});

/** 按请求的 ids 回答：库里只有 present 里的那些 */
const answer = (present: Set<number>) => async (cmd: string, args: any) => {
  if (cmd !== "ai_segment_rows") throw new Error(`未知桌面命令：${cmd}`);
  return { rows: (args.ids as number[]).filter((id) => present.has(id)).map((id) => wire(id)) };
};

function mount(ids: number[]) {
  const seen: { map: ReadonlyMap<number, any> }[] = [];
  function Probe({ list }: { list: number[] }) {
    const map = useSegmentRows(list);
    seen.push({ map });
    return h("div", { id: "probe" }, [...map.keys()].join(","));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  flushSync(() => root.render(h(Probe, { list: ids })));
  return {
    text: () => (container as MiniElement).textContent,
    rerender: (list: number[]) => flushSync(() => root.render(h(Probe, { list }))),
    unmount: () => flushSync(() => root.unmount()),
    last: () => seen[seen.length - 1].map,
  };
}

beforeEach(() => {
  invoke.mockReset();
  clearSegmentRowsCache();
  segDrawerStore.set(null);
});

describe("normalizeSegRow", () => {
  it("好行原样（apps 去重去空、rootId 缺省 = id、帧数取整、坏 thumbId → null），full 的 row 透传", () => {
    expect(normalizeSegRow({ ...wire(5), rootId: undefined, apps: ["A", "A", "", 3, "B"], frameCount: 7.4, thumbId: -1 })).toEqual({
      id: 5,
      rootId: 5,
      startTime: 5000,
      endTime: 605_000,
      apps: ["A", "B"],
      frameCount: 7,
      thumbId: null,
    });
    const row = { id: 2, startTime: 1, endTime: 2, samples: [] };
    expect(normalizeSegRow({ ...wire(3), rootId: 2, row })?.row).toBe(row);
    // 结束早于开始：夹到开始（零长度）
    expect(normalizeSegRow({ ...wire(4), endTime: 10 })?.endTime).toBe(4000);
  });
  it("缺 id / 起止、id 不是正整数的坏行 → null", () => {
    for (const bad of [null, 1, "x", {}, { id: 0, startTime: 1, endTime: 2 }, { id: -3, startTime: 1, endTime: 2 }, { id: 1.5, startTime: 1, endTime: 2 }, { id: 1, startTime: "?", endTime: 2 }, { id: 1, startTime: 1 }]) {
      expect(normalizeSegRow(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("useSegmentRows", () => {
  it("缺的 id 一次批量问（去重），回来后只给库里有的；同一批不再问", async () => {
    invoke.mockImplementation(answer(new Set([1, 2])));
    const view = mount([2, 1, 2, 3]);
    expect(view.text()).toBe("");
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("ai_segment_rows", { ids: [2, 1, 3] });
    expect(view.text()).toBe("2,1");
    expect(view.last().get(2)).toMatchObject({ id: 2, apps: ["Code.exe", "chrome.exe"], frameCount: 42, thumbId: 9002 });
    // 3 问过了（库里没有）：再渲染不再问
    view.rerender([1, 2, 3]);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("超过 50 个分批问", async () => {
    invoke.mockImplementation(answer(new Set([1, 60])));
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    const view = mount(ids);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect((invoke.mock.calls[0][1] as any).ids).toHaveLength(50);
    expect((invoke.mock.calls[1][1] as any).ids).toEqual(ids.slice(50));
    expect(view.text()).toBe("1,60");
    view.unmount();
  });

  it("\"sm-storage-updated\" 清掉缓存：重新问", async () => {
    invoke.mockImplementation(answer(new Set([1])));
    const view = mount([1]);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    window.dispatchEvent(miniEvent("sm-storage-updated"));
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.text()).toBe("1");
    view.unmount();
  });

  it("老后端（未知桌面命令）：空 Map，记下来不再问", async () => {
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_segment_rows"));
    const view = mount([1, 2]);
    await settle();
    expect(view.text()).toBe("");
    expect(view.last().size).toBe(0);
    expect(segmentRowsUnsupported()).toBe(true);
    view.rerender([1, 2, 5]);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(await fetchSegmentRows([1])).toBeNull();
    view.unmount();
  });

  it("别的错误：这次不再问（不刷屏），存储变化后再试", async () => {
    invoke.mockRejectedValueOnce(new Error("database is locked"));
    invoke.mockImplementation(answer(new Set([1])));
    const view = mount([1]);
    await settle();
    expect(view.text()).toBe("");
    view.rerender([1]);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    window.dispatchEvent(miniEvent("sm-storage-updated"));
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.text()).toBe("1");
    view.unmount();
  });
});

/* ---------- 短标题（来源 Day One 行：和动态抽屉头部同一个） ---------- */

/** daySegments({ activity: true }) 形状的完整行（只填标题要用的） */
const fullRow = (id: number, result: { outputText?: string | null; structuredJson?: string | null }, extra: Record<string, unknown> = {}) =>
  ({
    id,
    startTime: 1_000 * id,
    endTime: 1_000 * id + 600_000,
    status: "completed",
    error: null,
    result: { aiProvider: null, aiModel: null, categories: null, outputText: null, structuredJson: null, ...result },
    samples: [],
    samplesTotal: 0,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
    ...extra,
  }) as any;
/** 对话 4 的 207 段（老格式：第一行是「时间段，主要跟进 X，反复…」） */
const LEGACY_207 =
  "17:46:36-19:49:48，主要跟进 AI 逆向防护研究与桌面应用开发，反复检查 ScreenMemo、流迹 FlowTrace 的设置和运行状态，穿插浏览商务交流、技术讨论及公司通知。\n\n## 关键操作\n- 17:46:36-17:59:02：查看并复看微信中的供货优惠。";
const V2_375 = JSON.stringify({ v: 2, title: "观看《奥德赛》讲解，穿插查看开发进度", overall_summary: "主要在 Google Chrome 的哔哩哔哩观看讲解。\n\n随后查看开发进度。" });

describe("shortSegTitle", () => {
  it("老格式：去掉开头的时间段、取第一句的标题部分（= 动态抽屉头部）；v2：structured 的 title", () => {
    expect(shortSegTitle({ id: 207, rootId: 207, row: fullRow(207, { outputText: LEGACY_207, structuredJson: JSON.stringify({ overall_summary: LEGACY_207 }) }) })).toBe(
      "主要跟进 AI 逆向防护研究与桌面应用开发",
    );
    expect(shortSegTitle({ id: 375, rootId: 375, row: fullRow(375, { outputText: "整段正文", structuredJson: V2_375 }) })).toBe("观看《奥德赛》讲解，穿插查看开发进度");
  });

  it("被合并进了别的段（rootId ≠ id，full 给的是根段）、没有行、没归纳完：\"\"（调用方用自己的标题）", () => {
    expect(shortSegTitle({ id: 7, rootId: 3, row: fullRow(3, { structuredJson: V2_375 }) })).toBe("");
    expect(shortSegTitle({ id: 7, rootId: 7 })).toBe("");
    expect(shortSegTitle({ id: 7, rootId: 7, row: fullRow(7, { structuredJson: V2_375 }, { status: "pending" }) })).toBe("");
    expect(shortSegTitle({ id: 7, rootId: 7, row: fullRow(7, {}, { result: null }) })).toBe("");
  });
});

describe("useSegmentTitles", () => {
  /** full=true：带这一段自己的完整行；库里只有 present 里的 */
  /** 数据层的 titles 模式：只回轻量行（这里用 fullRow 的形状，标题只看 status / result）；短标题永远不用 full（只给页内抽屉） */
  const answerFull = (present: Set<number>) => async (cmd: string, args: any) => {
    if (cmd !== "ai_segment_rows") throw new Error(`未知桌面命令：${cmd}`);
    expect(args.full).toBeUndefined();
    expect(args.titles).toBe(true);
    return { rows: (args.ids as number[]).filter((id) => present.has(id)).map((id) => ({ ...wire(id), row: fullRow(id, { outputText: LEGACY_207 }) })) };
  };
  function mountTitles(ids: number[]) {
    const seen: ReadonlyMap<number, string>[] = [];
    function Probe({ list }: { list: number[] }) {
      const map = useSegmentTitles(list);
      seen.push(map);
      return h("div", null, [...map].map(([id, title]) => `${id}=${title}`).join("|"));
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    flushSync(() => root.render(h(Probe, { list: ids })));
    return {
      text: () => (container as MiniElement).textContent,
      rerender: (list: number[]) => flushSync(() => root.render(h(Probe, { list }))),
      unmount: () => flushSync(() => root.unmount()),
      last: () => seen[seen.length - 1],
    };
  }

  it("问完之前不在 Map 里（调用方留空行）；一次 titles 批量问（轻量行，不用 full）；库里没有的 → \"\"；同一批不再问", async () => {
    invoke.mockImplementation(answerFull(new Set([207])));
    const view = mountTitles([207, 9]);
    expect(view.last().size).toBe(0);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("ai_segment_rows", { ids: [207, 9], titles: true });
    expect(view.text()).toBe("207=主要跟进 AI 逆向防护研究与桌面应用开发|9=");
    view.rerender([9, 207]);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("老后端 / 出错：\"\"（用自己的标题），不卡在「还在问」；\"sm-storage-updated\" 后重问", async () => {
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_segment_rows"));
    const old = mountTitles([1]);
    await settle();
    expect(old.text()).toBe("1=");
    old.unmount();

    clearSegmentRowsCache();
    invoke.mockReset();
    invoke.mockRejectedValueOnce(new Error("database is locked"));
    invoke.mockImplementation(answerFull(new Set([207])));
    const view = mountTitles([207]);
    await settle();
    expect(view.text()).toBe("207=");
    expect(invoke).toHaveBeenCalledTimes(1);
    window.dispatchEvent(miniEvent("sm-storage-updated"));
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.text()).toBe("207=主要跟进 AI 逆向防护研究与桌面应用开发");
    view.unmount();
  });

  it("「显示全部」几百段：每批回来就先填上那一批，前面的行不等最后一批", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    invoke.mockImplementation(async (_cmd: string, args: any) => {
      expect(args.titles).toBe(true);
      // 第二批卡住
      if ((args.ids as number[])[0] !== 1) await gate;
      return { rows: (args.ids as number[]).map((id) => ({ ...wire(id), row: fullRow(id, { outputText: LEGACY_207 }) })) };
    });
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    const view = mountTitles(ids);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.last().size).toBe(50);
    release();
    await settle();
    expect(view.last().size).toBe(60);
    view.unmount();
  });

  it("问的途中清了缓存（重新归纳）：丢掉这次的结果、重问", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    invoke.mockImplementation(async (_cmd: string, args: any) => {
      calls += 1;
      const text = calls === 1 ? "旧标题。后面的。" : LEGACY_207;
      if (calls === 1) await gate;
      return { rows: (args.ids as number[]).map((id) => ({ ...wire(id), row: fullRow(id, { outputText: text }) })) };
    });
    const view = mountTitles([207]);
    await settle();
    expect(calls).toBe(1);
    window.dispatchEvent(miniEvent("sm-storage-updated"));
    release();
    await settle();
    await settle();
    expect(calls).toBe(2);
    expect(view.text()).toBe("207=主要跟进 AI 逆向防护研究与桌面应用开发");
    view.unmount();
  });
});

describe("useOpenSegment", () => {
  const nav ={ openSegment: vi.fn(), openViewer: vi.fn(), locateInTimeline: vi.fn() };
  function openWith(seg: { id: number; day: string }, list?: number[]) {
    let open: ((s: { id: number; day: string }, l?: readonly number[]) => void) | null = null;
    function Probe() {
      open = useOpenSegment("turn-1");
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    flushSync(() => root.render(h(AiPageContext.Provider, { value: { nav } as any }, h(Probe))));
    open!(seg, list);
    flushSync(() => root.unmount());
  }

  beforeEach(() => nav.openSegment.mockReset());

  it("打开页内抽屉：写 segDrawerStore（列表里没有这段时只放它自己；抽屉按 segId 取根段的完整行，不另记 rootId）", async () => {
    invoke.mockImplementation(async () => ({ rows: [wire(7, { rootId: 3 })] }));
    const view = mount([7]);
    await settle();
    view.unmount();
    openWith({ id: 7, day: "2026-11-12" }, [5, 7, 7, 9]);
    expect(nav.openSegment).not.toHaveBeenCalled();
    expect(segDrawerStore.get()).toMatchObject({ turnId: "turn-1", segId: 7, day: "2026-11-12", list: [5, 7, 9] });
    expect(segDrawerStore.get()).not.toHaveProperty("rootId");
    openWith({ id: 11, day: "2026-11-13" }, [5, 7]);
    expect(segDrawerStore.get()).toMatchObject({ segId: 11, list: [11] });
  });

  it("老后端：直接退回 nav.openSegment(day, id)（去动态页定位），不开抽屉", async () => {
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_segment_rows"));
    expect(await fetchSegmentRows([1])).toBeNull();
    openWith({ id: 7, day: "2026-11-12" }, [7]);
    expect(nav.openSegment).toHaveBeenCalledWith("2026-11-12", 7);
    expect(segDrawerStore.get()).toBeNull();
  });
});
