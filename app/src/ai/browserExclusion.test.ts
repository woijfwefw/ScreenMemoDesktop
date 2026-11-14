/**
 * AI 对话发截图 / 文字前的排除网站筛查（browserExclusion.ts）：和归纳同一道数据层判断（segment_browser_context 的
 * excludedFrameIds），按时间分簇问、判断读不到时一律不发、策略指纹没变时历史结果不必再问。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  policy: null as unknown,
  policyFails: false,
  ctxFails: false,
  ctxNull: false,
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
  CLUSTER_GAP_MS,
  exclusionKey,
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
  host.excluded = new Set();
  host.frames = [];
  host.invoke.length = 0;
});

describe("timeClusters", () => {
  it("按时间排序，相邻两帧隔了超过回看窗口才另起一簇", () => {
    const frames = [f(3, 200), f(1, 0), f(2, 20), f(4, 200 + CLUSTER_GAP_MS / MIN + 1)];
    expect(timeClusters(frames).map((c) => c.map((x) => x.id))).toEqual([[1, 2], [3], [4]]);
    expect(timeClusters([])).toEqual([]);
  });
});

describe("exclusionKey", () => {
  it("只看接收开关和排除清单：顺序、大小写、重复不影响；清单变了指纹就变；清单原文不出现在指纹里", () => {
    const a = exclusionKey({ enabled: true, excludedDomains: ["bank.example", "mail.example"] });
    expect(exclusionKey({ enabled: true, recordSearch: false, excludedDomains: ["MAIL.example", "bank.example", "bank.example"] })).toBe(a);
    expect(exclusionKey({ enabled: true, excludedDomains: ["bank.example"] })).not.toBe(a);
    expect(a).not.toContain("bank");
    expect(exclusionKey({ enabled: false, excludedDomains: ["bank.example"] })).toBe("off");
    expect(exclusionKey(null)).toBe("unknown");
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

  it("关了接收：和归纳一样不按网站排除，也不问数据层", async () => {
    host.policy = { ...POLICY, enabled: false };
    host.excluded = new Set([1]);
    const r = await screenFrames([f(1, 0)]);
    expect(r.allowed.map((x) => x.id)).toEqual([1]);
    expect(r.withheld).toEqual([]);
    expect(ctxCalls()).toEqual([]);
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
  it("指纹没变：不再问数据层", async () => {
    host.excluded = new Set([1]);
    const r = await rescreenIds([1, 2], exclusionKey(POLICY));
    expect(r).toEqual({ withheld: new Set(), unsure: false });
    expect(host.invoke.map((c) => c.cmd)).toEqual(["browser_settings"]);
  });

  it("指纹变了（中途加了排除规则）或没有指纹（旧结果）：按现在的规则重新筛", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.excluded = new Set([2]);
    const before = exclusionKey({ enabled: true, excludedDomains: [] });
    expect(await rescreenIds([1, 2], before)).toEqual({ withheld: new Set([2]), unsure: false });
    expect(await rescreenIds([1, 2], undefined)).toEqual({ withheld: new Set([2]), unsure: false });
  });

  it("重新筛时判断读不到：这些 id 全部当作不能发", async () => {
    host.frames = [f(1, 0), f(2, 1)];
    host.ctxFails = true;
    expect(await rescreenIds([1, 2, 2], "stale")).toEqual({ withheld: new Set([1, 2]), unsure: true });
  });

  it("没有 id：什么都不问", async () => {
    expect(await rescreenIds([], "stale")).toEqual({ withheld: new Set(), unsure: false });
    expect(host.invoke).toEqual([]);
  });
});

describe("withheldNote", () => {
  it("写明跳过了几帧、原因是排除的网站", () => {
    expect(withheldNote(2)).toContain("有 2 帧来自「设置 › 浏览器」里排除的网站，已跳过");
    expect(withheldNote(2, 1)).toContain("（以及涉及它们的 1 条图片描述）");
  });
});
