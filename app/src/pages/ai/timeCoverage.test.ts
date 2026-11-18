/**
 * timeCoverage.ts（D03 §2.5 渲染端）：选桶、归一化（坏四元组丢掉、tooMany → null）、老后端 / 范围不对 → null 不抛、
 * 请求按桶取整、模块缓存（同一个 key 只取一次、"sm-storage-updated" 清空、出错不缓存）、
 * useTimeCoverage（enabled=false 不发请求、resolved、窗口变了 500ms 防抖且期间给上一次的结果、缓存清空后同一窗口马上重取）。
 * react-dom/client 真的挂载，DOM 是 testing/miniDom。
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent } from "../../testing/miniDom";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const dom = installMiniDom();
const { document, window } = dom;
const invoke = vi.fn();
(window as any).screenmemo = { invoke, mediaUrl: (p: string) => p, subscribe: () => () => {} };

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { COVERAGE_BUCKETS, cachedTimeCoverage, clearTimeCoverageCache, coverageRequestOf, getTimeCoverage, loadTimeCoverage, normalizeCoverage, pickBucket, useTimeCoverage } =
  await import("./timeCoverage");

afterAll(async () => {
  // React 收尾的任务跑完再拆 DOM
  await new Promise((resolve) => setTimeout(resolve, 30));
  dom.uninstall();
});
beforeEach(() => {
  invoke.mockReset();
  clearTimeCoverageCache();
});

const at = (m: number, d: number, h = 0, min = 0) => new Date(2026, m - 1, d, h, min).getTime();
const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 后端：照请求回一个有两格的覆盖 */
const wireFor = (args: any) => ({ start: args.start, end: args.end, bucketMs: args.bucketMs, apps: ["app.a"], cells: [0, 0, 3, 90_000, 1, -1, 1, 20_000], firstAt: args.start, lastAt: args.start + 2 * args.bucketMs - 1 });

describe("pickBucket", () => {
  it("≥ (end − start) / 4096 的最小档；对话 4（8.7 天）→ 5 分钟", () => {
    expect(COVERAGE_BUCKETS).toEqual([10_000, 15_000, 30_000, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, 60 * MIN]);
    expect(pickBucket({ start: at(11, 9), end: at(11, 17, 16, 24) })).toBe(5 * MIN);
    expect(pickBucket({ start: 0, end: 2 * HOUR })).toBe(10_000);
    expect(pickBucket({ start: 0, end: DAY })).toBe(30_000);
    expect(pickBucket({ start: 0, end: 14 * DAY })).toBe(5 * MIN);
    expect(pickBucket({ start: 0, end: 62 * DAY })).toBe(30 * MIN);
    expect(pickBucket({ start: 0, end: 400 * DAY })).toBe(60 * MIN);
  });
});

describe("normalizeCoverage / getTimeCoverage", () => {
  it("坏的四元组丢掉（桶号非整数 / 负数、应用下标越界、帧数或时长为负、不是数字）；空的应用 id 当其他；tooMany / 坏范围 → null", () => {
    const wire = {
      start: 1000,
      end: 9000,
      bucketMs: 1000,
      apps: ["app.a", ""],
      cells: [0, 0, 2, 500, 1.5, 0, 1, 1, -1, 0, 1, 1, 2, 2, 1, 1, 3, 0, -1, 1, 4, 0, "x", 1, 5, 1, 1, 100, 6, -1, 1, 100, 7, 0],
      firstAt: 1000,
      lastAt: "7000",
    };
    expect(normalizeCoverage(wire)).toEqual({
      start: 1000,
      end: 9000,
      bucketMs: 1000,
      apps: ["app.a", ""],
      cells: [0, 0, 2, 500, 5, -1, 1, 100, 6, -1, 1, 100],
      firstAt: 1000,
      lastAt: 7000,
    });
    expect(normalizeCoverage({ ...wire, tooMany: true })).toBeNull();
    expect(normalizeCoverage({ ...wire, end: 1000 })).toBeNull();
    expect(normalizeCoverage({ ...wire, bucketMs: 0 })).toBeNull();
    expect(normalizeCoverage(null)).toBeNull();
    expect(normalizeCoverage({ ...wire, firstAt: null, lastAt: undefined })?.firstAt).toBeNull();
  });

  it("老后端（未知命令）、范围不对、太长、tooMany → null 不抛；别的错误照常抛；参数不对不发请求", async () => {
    invoke.mockImplementation(async (_cmd: string, args: any) => wireFor(args));
    const ok = await getTimeCoverage({ start: at(11, 14, 10), end: at(11, 14, 14), bucketMs: MIN });
    expect(invoke).toHaveBeenCalledWith("ai_time_coverage", { start: at(11, 14, 10), end: at(11, 14, 14), bucketMs: MIN });
    expect(ok?.cells).toEqual([0, 0, 3, 90_000, 1, -1, 1, 20_000]);
    invoke.mockRejectedValueOnce(new Error("未知桌面命令：ai_time_coverage"));
    expect(await getTimeCoverage({ start: 0, end: HOUR })).toBeNull();
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'screenmemo:invoke': Error: 时间范围太长"));
    expect(await getTimeCoverage({ start: 0, end: HOUR })).toBeNull();
    invoke.mockRejectedValueOnce(new Error("时间范围不对"));
    expect(await getTimeCoverage({ start: 0, end: HOUR })).toBeNull();
    invoke.mockResolvedValueOnce({ start: 0, end: HOUR, bucketMs: 10_000, apps: [], cells: [], firstAt: null, lastAt: null, tooMany: true });
    expect(await getTimeCoverage({ start: 0, end: HOUR })).toBeNull();
    invoke.mockRejectedValueOnce(new Error("database is locked"));
    await expect(getTimeCoverage({ start: 0, end: HOUR })).rejects.toThrow("database is locked");
    invoke.mockClear();
    expect(await getTimeCoverage({ start: HOUR, end: 0 })).toBeNull();
    expect(await getTimeCoverage({ start: NaN, end: 0 })).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("缓存", () => {
  it("请求按桶取整（start 向下、end 向上），key = start|end|bucketMs", () => {
    const req = coverageRequestOf({ start: at(11, 9) + 70_000, end: at(11, 17, 16, 24) + 1000 });
    expect(req.bucketMs).toBe(5 * MIN);
    expect(req.start % req.bucketMs).toBe(0);
    expect(req.end % req.bucketMs).toBe(0);
    expect(req.start).toBeLessThanOrEqual(at(11, 9) + 70_000);
    expect(req.end).toBeGreaterThanOrEqual(at(11, 17, 16, 24) + 1000);
    expect(req.key).toBe(`${req.start}|${req.end}|${req.bucketMs}`);
  });

  it("同一个 key 只取一次（并发也合成一次）；sm-storage-updated 清空后重取；出错的不缓存", async () => {
    invoke.mockImplementation(async (_cmd: string, args: any) => wireFor(args));
    const req = coverageRequestOf({ start: at(11, 14, 10), end: at(11, 14, 14) });
    const [a, b] = await Promise.all([loadTimeCoverage(req), loadTimeCoverage(req)]);
    expect(a).toBe(b);
    await loadTimeCoverage(req);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(cachedTimeCoverage(req)).toBe(a);
    window.dispatchEvent(miniEvent("sm-storage-updated", { bubbles: false }) as any);
    expect(cachedTimeCoverage(req)).toBeUndefined();
    await loadTimeCoverage(req);
    expect(invoke).toHaveBeenCalledTimes(2);

    const other = coverageRequestOf({ start: at(11, 15, 10), end: at(11, 15, 14) });
    invoke.mockRejectedValueOnce(new Error("database is locked"));
    await expect(loadTimeCoverage(other)).rejects.toThrow();
    expect(cachedTimeCoverage(other)).toBeUndefined();
    expect(await loadTimeCoverage(other)).not.toBeNull();
  });
});

describe("useTimeCoverage", () => {
  type State = ReturnType<typeof useTimeCoverage>;
  const seen: State[] = [];
  const Probe = ({ range, enabled }: { range: { start: number; end: number } | null; enabled: boolean }) => {
    seen.push(useTimeCoverage(range, { enabled }));
    return null;
  };
  const mount = () => {
    const container = document.createElement("div");
    const root = createRoot(container as unknown as Element);
    return {
      render: (range: { start: number; end: number } | null, enabled: boolean) => flushSync(() => root.render(h(Probe, { range, enabled }))),
      unmount: () => flushSync(() => root.unmount()),
    };
  };
  const last = () => seen[seen.length - 1];

  it("enabled=false 不发请求（resolved=false，时间带占位）；激活后取到 → resolved", async () => {
    seen.length = 0;
    invoke.mockImplementation(async (_cmd: string, args: any) => wireFor(args));
    const view = mount();
    const range = { start: at(11, 14, 10), end: at(11, 14, 14) };
    view.render(range, false);
    await sleep(20);
    expect(invoke).not.toHaveBeenCalled();
    expect(last()).toEqual({ coverage: null, loading: false, resolved: false, range: null });
    view.render(range, true);
    expect(last().resolved).toBe(false);
    await sleep(30);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(last().resolved).toBe(true);
    expect(last().coverage?.apps).toEqual(["app.a"]);
    expect(last().range).toEqual(range);
    view.render(null, true);
    expect(last()).toEqual({ coverage: null, loading: false, resolved: false, range: null });
    view.unmount();
  });

  it("老后端：结果是 null 也算 resolved（不占位）", async () => {
    seen.length = 0;
    invoke.mockRejectedValue(new Error("未知桌面命令：ai_time_coverage"));
    const view = mount();
    view.render({ start: at(11, 14, 10), end: at(11, 14, 14) }, true);
    await sleep(30);
    expect(last()).toMatchObject({ coverage: null, resolved: true });
    view.unmount();
  });

  it("窗口变宽（运行中）：500ms 防抖后重取，期间给上一次的覆盖和它的窗口；缓存清空后同一窗口马上重取、照样不闪", async () => {
    seen.length = 0;
    invoke.mockImplementation(async (_cmd: string, args: any) => wireFor(args));
    const view = mount();
    const first = { start: at(11, 16), end: at(11, 17, 16, 24) };
    view.render(first, true);
    await sleep(30);
    const firstCoverage = last().coverage;
    expect(firstCoverage).not.toBeNull();
    const wider = { start: at(11, 9), end: at(11, 17, 16, 24) };
    view.render(wider, true);
    await sleep(200);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject({ coverage: firstCoverage, resolved: true, loading: true, range: first });
    await sleep(450);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(last().range).toEqual(wider);
    expect(last().coverage).not.toBe(firstCoverage);
    const widerCoverage = last().coverage;

    flushSync(() => clearTimeCoverageCache());
    expect(last()).toMatchObject({ coverage: widerCoverage, resolved: true });
    await sleep(30);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(last().resolved).toBe(true);
    view.unmount();
  });

  it("换了一轮（owner 变了：assistant-ui 按下标复用消息组件，往上加载更早的消息时）：不拿上一轮的覆盖和窗口先画、不防抖，占位并马上取", async () => {
    seen.length = 0;
    invoke.mockImplementation(async (_cmd: string, args: any) => wireFor(args));
    const OwnedProbe = ({ range, owner }: { range: { start: number; end: number }; owner: string }) => {
      seen.push(useTimeCoverage(range, { enabled: true, owner }));
      return null;
    };
    const container = document.createElement("div");
    const root = createRoot(container as unknown as Element);
    const x = { start: at(11, 14, 10), end: at(11, 14, 14) };
    flushSync(() => root.render(h(OwnedProbe, { range: x, owner: "msg-x" })));
    await sleep(30);
    expect(last()).toMatchObject({ resolved: true, range: x });
    const y = { start: at(10, 2, 9), end: at(10, 2, 18) };
    flushSync(() => root.render(h(OwnedProbe, { range: y, owner: "msg-y" })));
    // 同一个实例换成了另一条消息：不是 X 的覆盖、不是 X 的窗口
    expect(last()).toEqual({ coverage: null, loading: true, resolved: false, range: null });
    await sleep(30);
    // 没等 500ms 防抖
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(last()).toMatchObject({ resolved: true, range: y });
    flushSync(() => root.unmount());
  });
});
