import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveDayCount, startVisiblePolling, type VisibilitySource } from "./refreshPolicy";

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
