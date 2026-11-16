/**
 * AI 对话发截图 / 文字前的排除网站筛查（browserExclusion.ts）：和归纳同一道数据层判断（segment_browser_context 的
 * excludedFrameIds），按时间分簇问（同时最多问 CHECK_CONCURRENCY 簇）、判断读不到时一律不发、关了接收也照样排除、
 * 策略指纹没变时历史结果不必再问；指纹变了重筛过一次的帧记下结论，之后每一轮不再问数据层。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  policy: null as unknown,
  policyFails: false,
  ctxFails: false,
  ctxNull: false,
  /** ai_frame_times 返回的不是数组 */
  timesBroken: false,
  /** 已经删掉、删的时候数据层记下了不是浏览器的帧 */
  deletedNonBrowser: new Set<number>(),
  /** ai_deleted_frames 命令失败 */
  deletedFails: false,
  /** 数据层判定为排除网站的帧 */
  excluded: new Set<number>(),
  frames: [] as { id: number; capturedAt: number; appId: string }[],
  invoke: [] as { cmd: string; args: Record<string, any> }[],
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    switch (cmd) {
      case "browser_settings":
        if (host.policyFails) throw new Error("unknown command browser_settings");
        return host.policy;
      case "segment_browser_context":
        if (host.ctxFails) throw new Error("data worker busy");
        if (host.ctxNull) return null;
        return {
          pages: [],
          searches: [],
          downloads: [],
          excludedFrameIds: (args.frameIds as number[]).filter((id) => host.excluded.has(id)),
        };
      case "frames_by_ids":
        return host.frames.filter((f) => (args.ids as number[]).includes(f.id));
      case "ai_frame_times":
        if (host.timesBroken) return null;
        return host.frames.filter((f) => (args.ids as number[]).includes(f.id)).map((f) => ({ id: f.id, capturedAt: f.capturedAt }));
      case "ai_deleted_frames":
        if (host.deletedFails) throw new Error("data worker busy");
        return { nonBrowser: (args.ids as number[]).filter((id) => host.deletedNonBrowser.has(id)) };
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

vi.mock("../i18n", () => ({ currentLang: () => "zh" }));

import {
  BROWSER_CHECK_FAILED,
  BrowserCheckError,
  CHECK_CONCURRENCY,
  CLUSTER_GAP_MS,
  clearScreeningCache,
  exclusionKey,
  frameTimes,
  mapLimit,
  rescreenIds,
  screenFrames,
  timeClusters,
  withheldNote,
} from "./browserExclusion";

const MIN = 60_000;
const T0 = new Date(2026, 10, 12, 9, 0).getTime();
const f = (id: number, minutes: number) => ({ id, capturedAt: T0 + minutes * MIN, appId: "chrome.exe", windowTitle: `t${id}` });
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };
const ctxCalls = () => host.invoke.filter((c) => c.cmd === "segment_browser_context").map((c) => c.args);

beforeEach(() => {
  host.policy = POLICY;
  host.policyFails = false;
  host.ctxFails = false;
  host.ctxNull = false;
  host.timesBroken = false;
  host.deletedNonBrowser = new Set();
  host.deletedFails = false;
  host.excluded = new Set();
  host.frames = [];
  host.invoke.length = 0;
  clearScreeningCache();
});

describe("timeClusters", () => {
  it("按时间排序，相邻两帧隔了超过回看窗口才另起一簇", () => {
    const frames = [f(3, 200), f(1, 0), f(2, 20), f(4, 200 + CLUSTER_GAP_MS / MIN + 1)];
    expect(timeClusters(frames).map((c) => c.map((x) => x.id))).toEqual([[1, 2], [3], [4]]);
    expect(timeClusters([])).toEqual([]);
  });
});

describe("exclusionKey", () => {
  it("只看排除清单、跳过无痕和接收开关：顺序、大小写、重复不影响；清单变了指纹就变；清单原文不出现在指纹里", () => {
    const a = exclusionKey({ enabled: true, excludedDomains: ["bank.example", "mail.example"] });
    expect(exclusionKey({ enabled: true, recordSearch: false, excludedDomains: ["MAIL.example", "bank.example", "bank.example"] })).toBe(a);
    expect(exclusionKey({ enabled: true, excludedDomains: ["bank.example"] })).not.toBe(a);
    expect(a).not.toContain("bank");
    expect(exclusionKey(null)).toBe("unknown");
  });

  it("关了接收也有自己的指纹（不再是一律放行的 \"off\"）：带着清单，切换接收开关、跳过无痕后历史结果重筛一次", () => {
    const on = exclusionKey({ enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] });
    const off = exclusionKey({ enabled: false, skipIncognito: true, excludedDomains: ["bank.example"] });
    expect(off).not.toBe("off");
    expect(off).not.toBe(on);
    expect(exclusionKey({ enabled: false, skipIncognito: true, excludedDomains: [] })).not.toBe(off);
    expect(exclusionKey({ enabled: true, skipIncognito: false, excludedDomains: ["bank.example"] })).not.toBe(on);
    // 没写 skipIncognito 按默认（跳过）算
    expect(exclusionKey({ enabled: true, excludedDomains: ["bank.example"] })).toBe(on);
    // 这一版之前记下的指纹（"on:…" / "off"）都对不上，历史结果按现在的规则重筛一次
    expect(on.startsWith("on:")).toBe(false);
  });
});

describe("screenFrames", () => {
  it("数据层判为排除网站的帧筛掉（保持原顺序）；每个时间簇单独问一次，只问这一簇的帧和时间范围", async () => {
    host.excluded = new Set([2, 5]);
    const frames = [f(1, 0), f(2, 5), f(5, 300), f(4, 302), f(3, 10)];
    const r = await screenFrames(frames);
    expect(r.allowed.map((x) => x.id)).toEqual([1, 4, 3]);
    expect(r.withheld).toEqual([2, 5]);
    expect(r.key).toBe(exclusionKey(POLICY));
    expect(ctxCalls()).toEqual([
      { frameIds: [1, 2, 3], start: T0, end: T0 + 10 * MIN, includeSearches: false, includeDownloads: false },
      { frameIds: [5, 4], start: T0 + 300 * MIN, end: T0 + 302 * MIN, includeSearches: false, includeDownloads: false },
    ]);
  });

  it("关了接收：照样按数据层的 excludedFrameIds 排除（截图不发给服务商的承诺和接收开关无关）", async () => {
    host.policy = { ...POLICY, enabled: false };
    host.excluded = new Set([1]);
    const r = await screenFrames([f(1, 0), f(2, 1)]);
    expect(r.allowed.map((x) => x.id)).toEqual([2]);
    expect(r.withheld).toEqual([1]);
    expect(ctxCalls()).toEqual([{ frameIds: [1, 2], start: T0, end: T0 + MIN, includeSearches: false, includeDownloads: false }]);
  });

  it("簇很多时同时最多问 CHECK_CONCURRENCY 簇（数据 worker 一次跑一条命令，不一次把命令全排进去）", async () => {
    const { invoke } = await import("../platform");
    const original = vi.mocked(invoke).getMockImplementation()!;
    let inFlight = 0;
    let peak = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args: Record<string, any> = {}) => {
      if (cmd === "browser_settings") return POLICY;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return { pages: [], searches: [], downloads: [], excludedFrameIds: (args.frameIds as number[]).filter((id) => id % 2 === 0) };
    });
    try {
      const frames = Array.from({ length: 10 }, (_, i) => f(i + 1, i * 60));
      const r = await screenFrames(frames);
      expect(r.withheld).toEqual([2, 4, 6, 8, 10]);
      expect(peak).toBe(CHECK_CONCURRENCY);
    } finally {
      vi.mocked(invoke).mockImplementation(original);
    }
  });

  it("mapLimit：保持顺序；一个失败整体失败", async () => {
    expect(await mapLimit([3, 1, 2], 2, async (n) => n * 10)).toEqual([30, 10, 20]);
    expect(await mapLimit([], 2, async (n: number) => n)).toEqual([]);
    await expect(mapLimit([1, 2], 2, async (n) => {
      if (n === 2) throw new Error("x");
      return n;
    })).rejects.toThrow("x");
  });

  it("读不到 browser_settings：以数据层的判断为准，照样筛", async () => {
    host.policyFails = true;
    host.excluded = new Set([1]);
    const r = await screenFrames([f(1, 0), f(2, 1)]);
    expect(r.allowed.map((x) => x.id)).toEqual([2]);
    expect(r.key).toBe("unknown");
  });

  it("数据层判断读不到（命令失败 / 返回空）：抛 BrowserCheckError，调用方一律不发", async () => {
    host.ctxFails = true;
    await expect(screenFrames([f(1, 0)])).rejects.toBeInstanceOf(BrowserCheckError);
    await expect(screenFrames([f(1, 0)])).rejects.toThrow(BROWSER_CHECK_FAILED);
    host.ctxFails = false;
    host.ctxNull = true;
    await expect(screenFrames([f(1, 0)])).rejects.toBeInstanceOf(BrowserCheckError);
  });

  it("没有帧：不问数据层", async () => {
    expect((await screenFrames([])).allowed).toEqual([]);
    expect(ctxCalls()).toEqual([]);
  });
});

describe("rescreenIds（历史重放）", () => {
  const none = () => ({ withheld: new Set<number>(), unsure: false, missing: new Set<number>(), deleted: new Set<number>() });

  it("指纹没变：不再问数据层", async () => {
    host.excluded = new Set([1]);
    const r = await rescreenIds([1, 2], exclusionKey(POLICY));
    expect(r).toEqual(none());
    expect(host.invoke.map((c) => c.cmd)).toEqual(["browser_settings"]);
  });

  it("指纹变了（中途加了排除规则）或没有指纹（旧结果）：按现在的规则重新筛", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.excluded = new Set([2]);
    const before = exclusionKey({ enabled: true, excludedDomains: [] });
    expect(await rescreenIds([1, 2], before)).toEqual({ ...none(), withheld: new Set([2]) });
    expect(await rescreenIds([1, 2], undefined)).toEqual({ ...none(), withheld: new Set([2]) });
  });

  it("重新筛时判断读不到：这些 id 全部当作不能发", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.ctxFails = true;
    expect(await rescreenIds([1, 2, 2], "stale")).toEqual({ ...none(), withheld: new Set([1, 2]), unsure: true });
  });

  it("没有 id：什么都不问", async () => {
    expect(await rescreenIds([], "stale")).toEqual(none());
    expect(host.invoke).toEqual([]);
  });

  const dataCalls = () => host.invoke.filter((c) => c.cmd !== "browser_settings").map((c) => c.cmd);

  it("指纹对不上的历史结果：同一指纹下第一轮问过，之后每一轮都不再问数据层", async () => {
    host.frames = [f(1, 0), f(2, 1), f(3, 300)];
    host.excluded = new Set([2]);
    expect(await rescreenIds([1, 2, 3], "stale")).toEqual({ ...none(), withheld: new Set([2]) });
    expect(dataCalls()).toEqual(["ai_frame_times", "segment_browser_context", "segment_browser_context"]);
    for (let turn = 0; turn < 3; turn += 1) {
      host.invoke.length = 0;
      expect(await rescreenIds([1, 2, 3], undefined)).toEqual({ ...none(), withheld: new Set([2]) });
      expect(dataCalls()).toEqual([]);
    }
  });

  it("重筛只读帧 id 和拍摄时间（ai_frame_times），不读带 OCR 全文和区域坐标的整行（frames_by_ids）", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.excluded = new Set([2]);
    await rescreenIds([1, 2], "stale");
    expect(dataCalls()).not.toContain("frames_by_ids");
    expect(ctxCalls()).toEqual([{ frameIds: [1, 2], start: T0, end: T0 + MIN, includeSearches: false, includeDownloads: false }]);
  });

  it("只问没问过的帧；新调用工具时问到的结论也直接用上", async () => {
    host.frames = [f(1, 0), f(2, 1), f(3, 2), f(4, 3)];
    host.excluded = new Set([2, 4]);
    await screenFrames([f(1, 0), f(2, 1)]);
    host.invoke.length = 0;
    expect(await rescreenIds([1, 2, 3, 4], "stale")).toEqual({ ...none(), withheld: new Set([2, 4]) });
    expect(host.invoke.find((c) => c.cmd === "ai_frame_times")?.args.ids).toEqual([3, 4]);
    expect(ctxCalls().map((c) => c.frameIds)).toEqual([[3, 4]]);
  });

  it("规则又变了：按新指纹重新问，不拿旧指纹下的结论", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.excluded = new Set([2]);
    await rescreenIds([1, 2], "stale");
    host.policy = { ...POLICY, excludedDomains: ["bank.example", "mail.example"] };
    host.excluded = new Set([1, 2]);
    host.invoke.length = 0;
    expect(await rescreenIds([1, 2], "stale")).toEqual({ ...none(), withheld: new Set([1, 2]) });
    expect(dataCalls()).toContain("segment_browser_context");
  });

  it("数据层已经没有的帧（截图删了，连记号一起删了）：放进 missing，按无法确认处理；记下结论，下一轮不再为它问", async () => {
    host.frames = [f(1, 0)];
    expect(await rescreenIds([1, 9], "stale")).toEqual({ ...none(), missing: new Set([9]) });
    host.invoke.length = 0;
    expect(await rescreenIds([1, 9], "stale")).toEqual({ ...none(), missing: new Set([9]) });
    expect(dataCalls()).toEqual([]);
  });

  it("删掉的帧里，删的时候数据层记下了不是浏览器的：放进 deleted（不可能是排除的网站），不算 missing；结论同样记下", async () => {
    host.frames = [f(1, 0)];
    host.deletedNonBrowser = new Set([8]);
    expect(await rescreenIds([1, 8, 9], "stale")).toEqual({ ...none(), missing: new Set([9]), deleted: new Set([8]) });
    expect(host.invoke.find((c) => c.cmd === "ai_deleted_frames")?.args.ids).toEqual([8, 9]);
    host.invoke.length = 0;
    expect(await rescreenIds([1, 8, 9], "stale")).toEqual({ ...none(), missing: new Set([9]), deleted: new Set([8]) });
    expect(dataCalls()).toEqual([]);
  });

  it("问「记下了没有」失败：删掉的帧都按无法确认（missing），不记结论，下一轮再问", async () => {
    host.frames = [f(1, 0)];
    host.deletedNonBrowser = new Set([8]);
    host.deletedFails = true;
    expect(await rescreenIds([1, 8], "stale")).toEqual({ ...none(), missing: new Set([8]) });
    host.deletedFails = false;
    host.invoke.length = 0;
    expect(await rescreenIds([1, 8], "stale")).toEqual({ ...none(), deleted: new Set([8]) });
    expect(dataCalls()).toContain("ai_deleted_frames");
  });

  it("ai_frame_times 返回的不是列表：当作判断读不到，不当作「全都删了」", async () => {
    host.frames = [f(1, 0)];
    host.timesBroken = true;
    expect(await rescreenIds([1], "stale")).toEqual({ ...none(), withheld: new Set([1]), unsure: true });
  });

  it("判断读不到时不记结论：下一轮再问", async () => {
    host.frames = [f(1, 0)];
    host.ctxFails = true;
    expect((await rescreenIds([1], "stale")).unsure).toBe(true);
    host.ctxFails = false;
    host.excluded = new Set([1]);
    expect(await rescreenIds([1], "stale")).toEqual({ ...none(), withheld: new Set([1]) });
  });

  it("读不到 browser_settings（指纹 unknown）：不记结论，每次都问", async () => {
    host.policyFails = true;
    host.frames = [f(1, 0)];
    await rescreenIds([1], "stale");
    host.invoke.length = 0;
    await rescreenIds([1], "stale");
    expect(dataCalls()).toContain("segment_browser_context");
  });

  it("ids 给的是函数：指纹没变时根本不调它；它失败了算 unsure", async () => {
    const lazy = vi.fn(async () => [1]);
    await rescreenIds(lazy, exclusionKey(POLICY));
    expect(lazy).not.toHaveBeenCalled();
    host.frames = [f(1, 0)];
    host.excluded = new Set([1]);
    expect(await rescreenIds(lazy, "stale")).toEqual({ ...none(), withheld: new Set([1]) });
    expect(await rescreenIds(async () => {
      throw new Error("x");
    }, "stale")).toEqual({ ...none(), unsure: true });
  });
});

describe("frameTimes", () => {
  it("只要还在的帧的 id 和拍摄时间；没有 id 不问", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    expect(await frameTimes([1, 9])).toEqual([{ id: 1, capturedAt: T0, appId: null }]);
    host.invoke.length = 0;
    expect(await frameTimes([])).toEqual([]);
    expect(host.invoke).toEqual([]);
  });
});

describe("withheldNote", () => {
  it("写明跳过了几帧、原因是排除的网站", () => {
    expect(withheldNote(2)).toContain("有 2 帧来自「设置 › 浏览器」里排除的网站，已跳过");
    expect(withheldNote(2, 1)).toContain("（以及涉及它们的 1 条图片描述）");
  });
});
