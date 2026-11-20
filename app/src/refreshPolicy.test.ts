import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveDayCount, startVisiblePolling, syncOcrText, watchDayOcr, type VisibilitySource } from "./refreshPolicy";

/** 假的 document：hidden 可改，setHidden 时像浏览器一样派发 visibilitychange */
function fakeDocument(hidden: boolean) {
  const listeners = new Set<() => void>();
  const source = {
    hidden,
    addEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.delete(listener),
  } satisfies VisibilitySource;
  return {
    source,
    listeners,
    setHidden(value: boolean) {
      source.hidden = value;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("startVisiblePolling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("可见时先跑一次，再按间隔轮询", () => {
    const doc = fakeDocument(false);
    const load = vi.fn();
    const stop = startVisiblePolling(load, 5000, doc.source);
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000);
    expect(load).toHaveBeenCalledTimes(4);
    stop();
  });

  it("窗口隐藏时不轮询；变回可见立刻刷新一次再接着轮询", () => {
    const doc = fakeDocument(false);
    const load = vi.fn();
    const stop = startVisiblePolling(load, 5000, doc.source);
    vi.advanceTimersByTime(5000);
    expect(load).toHaveBeenCalledTimes(2);

    doc.setHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(2);

    doc.setHidden(false);
    expect(load).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(5000);
    expect(load).toHaveBeenCalledTimes(4);
    stop();
  });

  it("一开始就是隐藏的：只取一次初值，不起定时器", () => {
    const doc = fakeDocument(true);
    const load = vi.fn();
    const stop = startVisiblePolling(load, 15_000, doc.source);
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10 * 60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    doc.setHidden(false);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    stop();
  });

  it("可见时重复收到 visibilitychange 不会多跑、不会叠定时器", () => {
    const doc = fakeDocument(false);
    const load = vi.fn();
    const stop = startVisiblePolling(load, 5000, doc.source);
    doc.setHidden(false);
    doc.setHidden(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    stop();
  });

  it("停止后清掉定时器和监听", () => {
    const doc = fakeDocument(false);
    const load = vi.fn();
    const stop = startVisiblePolling(load, 5000, doc.source);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(doc.listeners.size).toBe(0);
    doc.setHidden(false);
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("liveDayCount（时间线按天拉帧的重拉依赖）", () => {
  it("选中今天：跟着 todayCount 变", () => {
    expect(liveDayCount("2026-11-20", "2026-11-20", 10)).toBe(10);
    expect(liveDayCount("2026-11-20", "2026-11-20", 11)).toBe(11);
    expect(liveDayCount("2026-11-20", "2026-11-20", undefined)).toBeNull();
  });

  it("选中过去某天：todayCount 怎么变都不变，不触发 day_frames 重拉", () => {
    const keys = [10, 11, 500, undefined, null].map((count) => liveDayCount("2026-11-18", "2026-11-20", count));
    expect(new Set(keys)).toEqual(new Set([null]));
  });
});

describe("watchDayOcr（过去某天的 OCR 进度变了才重拉）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 假的 day_ocr_progress：signature 可改，每次调用记一笔 */
  function fakeProgress(initial: string) {
    const state = { signature: initial, calls: 0, fail: false };
    const fetch = () => {
      state.calls += 1;
      return state.fail ? Promise.reject(new Error("worker gone")) : Promise.resolve(state.signature);
    };
    return { state, fetch };
  }

  /** 跑完一轮轮询（推进定时器 + 等 then 回调） */
  async function tick(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
  }

  it("第一次的签名只当基线；签名没变不重拉，变了重拉一次", async () => {
    const doc = fakeDocument(false);
    const progress = fakeProgress("-:30|ppocr-v5:90");
    const onChange = vi.fn();
    const stop = watchDayOcr(progress.fetch, onChange, 15_000, doc.source);
    await tick(0);
    expect(progress.state.calls).toBe(1);
    expect(onChange).not.toHaveBeenCalled();

    await tick(45_000);
    expect(progress.state.calls).toBe(4);
    expect(onChange).not.toHaveBeenCalled();

    progress.state.signature = "-:29|ppocr-v5:91";
    await tick(15_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    await tick(30_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it("选中过去某天时只有 OCR 进度变了才触发 day_frames 重拉，todayCount 变了不触发", async () => {
    // 照 App.tsx 的写法：day_frames 的依赖 = [selectedDay, liveDayCount(...), storageRevision, ocrRevision]
    const doc = fakeDocument(false);
    const progress = fakeProgress("-:12");
    let ocrRevision = 0;
    let todayCount = 100;
    const deps = () => JSON.stringify(["2026-11-18", liveDayCount("2026-11-18", "2026-11-20", todayCount), 0, ocrRevision]);
    const stop = watchDayOcr(progress.fetch, () => (ocrRevision += 1), 15_000, doc.source);
    await tick(0);
    const loaded = deps();

    // 录制中：今天的帧数一直在涨，过去那天的 OCR 没动
    for (let i = 0; i < 4; i += 1) {
      todayCount += 3;
      await tick(15_000);
      expect(deps()).toBe(loaded);
    }

    // OCR worker 补上了那天积压的一帧
    progress.state.signature = "-:11|ppocr-v5:1";
    await tick(15_000);
    expect(deps()).not.toBe(loaded);
    expect(ocrRevision).toBe(1);
    stop();
  });

  it("取签名失败的那次跳过、基线不动；窗口隐藏时不轮询", async () => {
    const doc = fakeDocument(false);
    const progress = fakeProgress("a");
    const onChange = vi.fn();
    const stop = watchDayOcr(progress.fetch, onChange, 15_000, doc.source);
    await tick(0);
    progress.state.fail = true;
    await tick(15_000);
    expect(onChange).not.toHaveBeenCalled();
    progress.state.fail = false;
    await tick(15_000);
    expect(onChange).not.toHaveBeenCalled();

    doc.setHidden(true);
    const calls = progress.state.calls;
    progress.state.signature = "b";
    await tick(5 * 60_000);
    expect(progress.state.calls).toBe(calls);
    doc.setHidden(false);
    await tick(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
  });

  it("syncOcrText：开着的查看器补上最新的 OCR 文字，只换 ocrText，frame 和 list 里是同一个新对象", () => {
    type F = { id: number; ocrText: string | null; ocrRegions: string | null };
    const a: F = { id: 1, ocrText: null, ocrRegions: "[[0,0,1,1]]" };
    const b: F = { id: 2, ocrText: "旧", ocrRegions: null };
    const c: F = { id: 3, ocrText: "不变", ocrRegions: null };
    const state = { frame: a, list: [c, b, a], highlight: "x" };

    const next = syncOcrText(state, [
      { id: 1, ocrText: "补上了" },
      { id: 2, ocrText: "新" },
      { id: 3, ocrText: "不变" },
      { id: 9, ocrText: "别的帧" },
    ]);
    expect(next).not.toBe(state);
    expect(next.highlight).toBe("x");
    expect(next.frame).toEqual({ id: 1, ocrText: "补上了", ocrRegions: "[[0,0,1,1]]" });
    expect(next.list[2]).toBe(next.frame);
    expect(next.list[1]).toEqual({ id: 2, ocrText: "新", ocrRegions: null });
    expect(next.list[0]).toBe(c);

    // 什么都没变（或重拉的是别的天）：原样返回，不触发重画
    expect(syncOcrText(next, [{ id: 1, ocrText: "补上了" }, { id: 3, ocrText: "不变" }])).toBe(next);
    expect(syncOcrText(next, [{ id: 7, ocrText: "x" }])).toBe(next);
    expect(syncOcrText(next, [])).toBe(next);
  });

  it("停止后不再轮询，迟到的结果也不回调", async () => {
    const doc = fakeDocument(false);
    let resolveLate: (value: string) => void = () => {};
    let calls = 0;
    const fetch = () => {
      calls += 1;
      return calls === 1 ? Promise.resolve("a") : new Promise<string>((resolve) => (resolveLate = resolve));
    };
    const onChange = vi.fn();
    const stop = watchDayOcr(fetch, onChange, 15_000, doc.source);
    await tick(15_000);
    expect(calls).toBe(2);
    stop();
    resolveLate("b");
    await tick(60_000);
    expect(onChange).not.toHaveBeenCalled();
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
