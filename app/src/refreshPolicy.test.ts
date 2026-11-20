import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_STALE_MS,
  engineRecording,
  startVisiblePolling,
  syncOcrText,
  watchDayOcr,
  watchScreenPermission,
  type VisibilitySource,
} from "./refreshPolicy";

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

describe("watchDayOcr（选中那天的帧或 OCR 进度变了才重拉）", () => {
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

  it("选中过去某天时只有 OCR 进度变了才触发 day_frames 重拉，今天的帧数涨了不触发", async () => {
    // 照 App.tsx 的写法：day_frames 的依赖 = [selectedDay, storageRevision, ocrRevision]，todayCount 不在里面
    const doc = fakeDocument(false);
    const progress = fakeProgress("-:12");
    let ocrRevision = 0;
    let todayCount = 100;
    const deps = () => JSON.stringify(["2026-11-18", 0, ocrRevision]);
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

  it("选中今天：新帧进来、OCR 补上文字都会让签名变，各重拉一次（不另外跟 todayCount）", async () => {
    const doc = fakeDocument(false);
    const progress = fakeProgress("-:1|ppocr-v5:40");
    const onChange = vi.fn();
    const stop = watchDayOcr(progress.fetch, onChange, 15_000, doc.source);
    await tick(0);

    // ScreenMemo 在前台：不存新帧，OCR worker 补上切过来之前最后一帧的文字
    progress.state.signature = "ppocr-v5:41";
    await tick(15_000);
    expect(onChange).toHaveBeenCalledTimes(1);

    // 回到别的应用，又存了两帧（还没 OCR）
    progress.state.signature = "-:2|ppocr-v5:41";
    await tick(15_000);
    expect(onChange).toHaveBeenCalledTimes(2);
    await tick(30_000);
    expect(onChange).toHaveBeenCalledTimes(2);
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

describe("engineRecording（「录制中」按取到状态时的心跳判断）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("引擎在跑、取到状态时心跳不旧：录制中；超过 90 秒：不再声称录制中", () => {
    const at = 1_000_000;
    expect(engineRecording({ status: { running: true, lastHeartbeatMs: at - 5_000 }, at })).toBe(true);
    expect(engineRecording({ status: { running: true, lastHeartbeatMs: at - HEARTBEAT_STALE_MS }, at })).toBe(true);
    expect(engineRecording({ status: { running: true, lastHeartbeatMs: at - HEARTBEAT_STALE_MS - 1 }, at })).toBe(false);
    expect(engineRecording({ status: { running: true, lastHeartbeatMs: null }, at })).toBe(true);
    expect(engineRecording({ status: { running: false, lastHeartbeatMs: at }, at })).toBe(false);
    expect(engineRecording(null)).toBe(false);
  });

  it("窗口隐藏期间状态不再更新：渲染时的现在走多远都不影响判定", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const snapshot = { status: { running: true, lastHeartbeatMs: Date.now() - 3_000 }, at: Date.now() };
    // 最小化 2 分钟、10 分钟后再渲染（30 秒一跳的「现在」照样让主界面重渲染）
    vi.setSystemTime(10_000_000 + 2 * 60_000);
    expect(engineRecording(snapshot)).toBe(true);
    vi.setSystemTime(10_000_000 + 10 * 60_000);
    expect(engineRecording(snapshot)).toBe(true);
  });
});

describe("watchScreenPermission（设置页的屏幕录制权限）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 假的 window：只派发 focus */
  function fakeWindow() {
    const listeners = new Set<() => void>();
    return {
      source: {
        addEventListener: (_type: "focus", listener: () => void) => void listeners.add(listener),
        removeEventListener: (_type: "focus", listener: () => void) => void listeners.delete(listener),
      },
      listeners,
      focus() {
        for (const listener of [...listeners]) listener();
      },
    };
  }
  function fakeCheck(initial: boolean) {
    const state = { granted: initial, calls: 0, fail: false };
    const check = () => {
      state.calls += 1;
      return state.fail ? Promise.reject(new Error("helper gone")) : Promise.resolve(state.granted);
    };
    return { state, check };
  }

  it("Windows（不轮询）：开始时、重新获得焦点、变回可见时各问一次；不起定时器，隐藏时不问", async () => {
    const doc = fakeDocument(false);
    const win = fakeWindow();
    const perm = fakeCheck(true);
    const onValue = vi.fn();
    const stop = watchScreenPermission(perm.check, onValue, { poll: false, intervalMs: 3000, source: doc.source, focusSource: win.source });
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(1);
    expect(onValue).toHaveBeenLastCalledWith(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(perm.state.calls, "开着设置页也不轮询（原生助手能空闲释放）").toBe(1);

    win.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(2);

    doc.setHidden(true);
    win.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls, "隐藏时不问").toBe(2);
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(3);
    stop();
    expect(win.listeners.size).toBe(0);
    expect(doc.listeners.size).toBe(0);
  });

  it("macOS（轮询）：没授权时每 3 秒问；授权了就停掉定时器；回到窗口时再问，被撤销了接着轮询", async () => {
    const doc = fakeDocument(false);
    const win = fakeWindow();
    const perm = fakeCheck(false);
    const onValue = vi.fn();
    const stop = watchScreenPermission(perm.check, onValue, { poll: true, intervalMs: 3000, source: doc.source, focusSource: win.source });
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(9000);
    expect(perm.state.calls).toBe(4);
    expect(onValue).toHaveBeenLastCalledWith(false);

    // 用户在系统设置里授权了（窗口没失焦）
    perm.state.granted = true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(onValue).toHaveBeenLastCalledWith(true);
    const granted = perm.state.calls;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(perm.state.calls).toBe(granted);

    // 去系统设置里撤销了，回到窗口：问一次，是 false 就接着轮询
    perm.state.granted = false;
    win.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(granted + 1);
    expect(onValue).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(perm.state.calls).toBe(granted + 2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("macOS：窗口隐藏时不轮询，变回可见立刻问一次再接着轮询；问失败了不回调、接着轮询", async () => {
    const doc = fakeDocument(false);
    const win = fakeWindow();
    const perm = fakeCheck(false);
    const onValue = vi.fn();
    const stop = watchScreenPermission(perm.check, onValue, { poll: true, intervalMs: 3000, source: doc.source, focusSource: win.source });
    await vi.advanceTimersByTimeAsync(0);
    doc.setHidden(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(perm.state.calls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    perm.state.fail = true;
    doc.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(perm.state.calls).toBe(2);
    expect(onValue).toHaveBeenCalledTimes(1);
    perm.state.fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(perm.state.calls).toBe(3);
    expect(onValue).toHaveBeenCalledTimes(2);
    stop();
  });

  it("焦点和可见事件一起来：同一时间只有一个请求；停止后迟到的结果不回调", async () => {
    const doc = fakeDocument(false);
    const win = fakeWindow();
    let resolve: (value: boolean) => void = () => {};
    let calls = 0;
    const check = () => {
      calls += 1;
      return new Promise<boolean>((r) => (resolve = r));
    };
    const onValue = vi.fn();
    const stop = watchScreenPermission(check, onValue, { poll: false, intervalMs: 3000, source: doc.source, focusSource: win.source });
    win.focus();
    doc.setHidden(false);
    expect(calls).toBe(1);
    stop();
    resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onValue).not.toHaveBeenCalled();
  });
});
