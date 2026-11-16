/**
 * 单段归纳 + 浏览器扩展（#13 / #15）用假的提供商跑一遍：不调任何真实模型。
 * - 构建前重读策略：当前被排除的网站的截图整张不发（不读图、不进索引），warnings 里记 browser_excluded；
 *   以数据层的 excludedFrameIds 为准（CTX 是 desktop/data/segments.ts segment_browser_context 的真实形状），
 *   旧约定的 pages[].excluded 标记和按 browser_settings 的排除列表再比一次只是兜底；
 * - 浏览器的图在索引里写成「应用 | 站点 | 标签标题」；
 * - 「在归纳中使用浏览器扩展信息」关掉：照样不发排除网站的图，但不加站点；
 * - 「包含搜索词和下载」打开：数据层按「设置 › 浏览器」的记录开关取，提示词里出现「本时段搜索 / 下载」；
 * - 旧版主进程 / 数据 worker 没有这些命令：和以前一模一样；
 * - 「上一条动态」的标题也是看着截图写的：它看过的截图里现在有属于排除网站的、删了无法确认的、或者判断不了，就不提
 *   （和 AI 对话的动态摘要同一条规则，segmentExclusion.ts）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  policy: null as unknown,
  /** segment_browser_context 的返回，或者按参数算的函数 */
  ctx: null as unknown,
  policyFails: false,
  ctxFails: false,
  /** day_segments 的返回（找「上一条动态」用） */
  daySegments: [] as unknown[],
  /** ai_segment_frame_refs 的返回；null = 命令失败 */
  frameRefs: null as unknown,
  invoke: [] as { cmd: string; args: Record<string, unknown> }[],
  stream: [] as { prompt: string; images: number }[],
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    host.invoke.push({ cmd, args });
    switch (cmd) {
      case "browser_settings":
        if (host.policyFails) throw new Error("unknown command browser_settings");
        return host.policy;
      case "segment_browser_context":
        if (host.ctxFails) throw new Error("unknown command segment_browser_context");
        return typeof host.ctx === "function" ? host.ctx(args) : host.ctx;
      case "frame_image_base64":
        return "aGVsbG8=";
      case "day_segments":
        return host.daySegments;
      case "ai_segment_frame_refs":
        if (host.frameRefs === null) throw new Error("data worker failed");
        return host.frameRefs;
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

vi.mock("../i18n", () => ({ currentLang: () => "zh" }));

vi.mock("./provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("./provider")>();
  return {
    ...real,
    resolveContext: () => ({ entry: { id: "fake", name: "fake", provider: "fake-provider", baseUrl: "" }, model: "fake-model", inputPricePerMillion: 0, outputPricePerMillion: 0 }),
    isCliProviderType: () => false,
    isContextConfigured: () => true,
    buildModel: () => ({}),
  };
});

vi.mock("ai", async (importOriginal) => {
  const real = await importOriginal<typeof import("ai")>();
  return {
    ...real,
    streamObject: vi.fn((opts: { schema: { validate?: (v: unknown) => unknown }; messages: { content: { type: string; text?: string }[] }[] }) => {
      const content = opts.messages[0].content;
      const prompt = content.find((c) => c.type === "text")?.text ?? "";
      const images = content.filter((c) => c.type === "image").length;
      host.stream.push({ prompt, images });
      const value = {
        title: "看视频",
        overall_summary: "看了一集线性代数网课。",
        steps: [],
        entities: [],
        notes: [],
        key_actions: [],
        categories: ["study"],
        frames: [{ image: "#1" }],
        image_descriptions: [{ from_file: "#1", to_file: `#${images}`, description: "网课画面", keywords: [] }],
      };
      const validated = Promise.resolve(opts.schema.validate?.(value)).then((r) => {
        const res = r as { success: boolean; value?: unknown; error?: Error } | undefined;
        if (res && !res.success) throw res.error;
        return res?.value ?? value;
      });
      return {
        partialObjectStream: (async function* () {
          yield value;
        })(),
        object: validated,
        usage: Promise.resolve({}),
        providerMetadata: Promise.resolve(undefined),
      };
    }),
  };
});

import { ALL_EXCLUDED_ERROR, BROWSER_EXCLUDED_WARNING, runSegment, type SegmentRow } from "./segments";
import type { FrameRow } from "../types";
import type { AiSettings } from "./provider";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 12, h, m, s).getTime();
const appName = (id: string | null) => (id === "chrome.exe" ? "Google Chrome" : (id ?? "?"));
const frame = (id: number, s: number, windowTitle: string): FrameRow =>
  ({ id, capturedAt: T(14, 0, s), absPath: `/f/${id}.webp`, appId: "chrome.exe", windowTitle }) as FrameRow;

const seg = (): SegmentRow => ({
  id: 7,
  startTime: T(14, 0),
  endTime: T(14, 5),
  status: "pending",
  error: null,
  result: null,
  samples: [
    frame(1, 0, "Linear algebra: eigenvalues - bilibili - Google Chrome"),
    frame(2, 20, ""),
    frame(3, 40, "Statement - Bank - Google Chrome"),
    frame(4, 50, "Linear algebra: eigenvalues - bilibili - Google Chrome"),
  ],
  samplesTotal: 4,
  merged: false,
  mergeAttempted: false,
  mergePrevId: null,
  mergeDecisionReason: null,
  mergeForced: false,
});

const settings = (browserContext?: unknown) => ({ providers: [], contexts: {}, ...(browserContext ? { browserContext } : {}) }) as AiSettings;
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"], recordSearch: true, recordDownloads: false, urlDetail: "full" };
/** 数据层的真实返回：排除的帧（2 按焦点、3 按标题对上了 bank.example）不在 pages 里，只在 excludedFrameIds 里 */
const CTX = {
  pages: [
    { frameId: 1, domain: "bilibili.com", title: "Linear algebra: eigenvalues - bilibili", how: "title" },
    { frameId: 4, domain: "bilibili.com", title: "Linear algebra: eigenvalues - bilibili", how: "title" },
  ],
  searches: [{ ts: T(14, 0, 5), engine: "bilibili", query: "线性代数 特征值" }],
  downloads: [],
  excludedFrameIds: [2, 3],
};
/** 旧约定（没有 excludedFrameIds）：排除的帧带 excluded 标记，或者站点还在、要按排除列表再比一次 */
const LEGACY_CTX = {
  pages: [
    CTX.pages[0],
    { frameId: 2, domain: null, title: null, how: "focus", excluded: true },
    { frameId: 3, domain: "online.bank.example", title: "Statement - Bank", how: "title" },
    CTX.pages[1],
  ],
  searches: CTX.searches,
  downloads: [],
};

const images = () => host.invoke.filter((c) => c.cmd === "frame_image_base64").map((c) => c.args.id);
const saved = () => host.invoke.find((c) => c.cmd === "save_segment_result")?.args as { structuredJson: string } | undefined;
const ctxCall = () => host.invoke.find((c) => c.cmd === "segment_browser_context")?.args;

beforeEach(() => {
  host.policy = POLICY;
  host.ctx = CTX;
  host.policyFails = false;
  host.ctxFails = false;
  host.daySegments = [];
  host.frameRefs = null;
  host.invoke.length = 0;
  host.stream.length = 0;
});

describe("单段归纳 + 浏览器扩展", () => {
  it("排除网站的截图整张不发；其余浏览器的图带站点 + 标签标题；warnings 记一笔", async () => {
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(ctxCall()).toMatchObject({ frameIds: [1, 2, 3, 4], start: T(14, 0), end: T(14, 5), includeSearches: false, includeDownloads: false });
    expect(images()).toEqual([1, 4]);
    expect(host.stream).toHaveLength(1);
    expect(host.stream[0].images).toBe(2);
    const prompt = host.stream[0].prompt;
    expect(prompt).toContain("[#1] 14:00:00 | Google Chrome | bilibili.com | Linear algebra: eigenvalues - bilibili");
    expect(prompt).toContain("[#2] 14:00:50 | Google Chrome | bilibili.com | Linear algebra: eigenvalues - bilibili");
    expect(prompt).not.toContain("[#3]");
    expect(prompt).not.toContain("Bank");
    expect(prompt).not.toContain("本时段搜索");
    const structured = JSON.parse(saved()!.structuredJson);
    expect(structured.warnings).toContain(BROWSER_EXCLUDED_WARNING);
    // 引用落回的是真正发出去的帧
    expect(structured.frames).toEqual([{ frame: "1" }]);
  });

  it("关了「在归纳中使用浏览器扩展信息」：照样不发排除网站的图，但不加站点", async () => {
    await runSegment(settings({ use: false }), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 4]);
    expect(host.stream[0].prompt).toContain("[#1] 14:00:00 | Google Chrome | Linear algebra: eigenvalues - bilibili - Google Chrome");
    expect(host.stream[0].prompt).not.toContain("bilibili.com");
  });

  it("打开「包含搜索词和下载」：按「设置 › 浏览器」的记录开关取，提示词里出现本时段搜索", async () => {
    await runSegment(settings({ searchesAndDownloads: true }), seg(), appName, undefined, undefined, { merge: false });
    expect(ctxCall()).toMatchObject({ includeSearches: true, includeDownloads: false });
    expect(host.stream[0].prompt).toContain("本时段搜索（浏览器扩展记录的搜索词，按时间顺序）：\n- 14:00:05 bilibili：「线性代数 特征值」");
    expect(host.stream[0].prompt).not.toContain("本时段下载");
  });

  it("关了接收：不加站点、搜索词和下载，但排除网站的截图照样不发（数据层这时只给 excludedFrameIds）", async () => {
    host.policy = { ...POLICY, enabled: false };
    host.ctx = { pages: [], searches: [], downloads: [], excludedFrameIds: [2, 3] };
    await runSegment(settings({ searchesAndDownloads: true }), seg(), appName, undefined, undefined, { merge: false });
    expect(ctxCall()).toMatchObject({ frameIds: [1, 2, 3, 4], includeSearches: false, includeDownloads: false });
    expect(images()).toEqual([1, 4]);
    expect(host.stream[0].prompt).not.toContain("bilibili.com");
    expect(host.stream[0].prompt).not.toContain("浏览器扩展");
    expect(host.stream[0].prompt).not.toContain("Bank");
    expect(JSON.parse(saved()!.structuredJson).warnings).toContain(BROWSER_EXCLUDED_WARNING);
  });

  it("关了接收、旧数据层还给了站点：站点照样不加，命中排除列表的图照样拿掉", async () => {
    host.policy = { ...POLICY, enabled: false };
    host.ctx = LEGACY_CTX;
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 4]);
    expect(host.stream[0].prompt).not.toContain("bilibili.com");
  });

  it("样本读到以后删掉了、删的时候没确认干净（missingFrameIds）：图和窗口标题都不发，不算看过；全删光了按没有样本失败", async () => {
    host.ctx = { pages: [], searches: [], downloads: [], excludedFrameIds: [], missingFrameIds: [3] };
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 2, 4]);
    expect(host.stream[0].prompt).not.toContain("Bank");
    const structured = JSON.parse(saved()!.structuredJson);
    expect(structured.seen_frames).toEqual(["1", "2", "4"]);
    // 不是排除的网站（看不出），不记 browser_excluded
    expect(structured.warnings).not.toContain(BROWSER_EXCLUDED_WARNING);

    host.invoke.length = 0;
    host.stream.length = 0;
    host.ctx = { pages: [], searches: [], downloads: [], excludedFrameIds: [2], missingFrameIds: [1, 3, 4] };
    await expect(runSegment(settings(), seg(), appName, undefined, undefined, { merge: false })).rejects.toThrow(ALL_EXCLUDED_ERROR);
    host.invoke.length = 0;
    host.ctx = { pages: [], searches: [], downloads: [], excludedFrameIds: [], missingFrameIds: [1, 2, 3, 4] };
    await expect(runSegment(settings(), seg(), appName, undefined, undefined, { merge: false })).rejects.toThrow("该窗口没有采样帧");
    expect(images()).toEqual([]);
    expect(host.stream).toHaveLength(0);
  });

  it("落库时记下这段文字看过哪些截图（排除网站的图不算）：AI 对话据此判断摘要还能不能发", async () => {
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(JSON.parse(saved()!.structuredJson).seen_frames).toEqual(["1", "4"]);
  });

  it("旧版主进程 / 数据 worker 没有这些命令：照常归纳，和以前一样", async () => {
    host.policyFails = true;
    host.ctxFails = true;
    await runSegment(settings({ searchesAndDownloads: true }), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 2, 3, 4]);
    expect(host.stream[0].prompt).toContain("[#1] 14:00:00 | Google Chrome | Linear algebra: eigenvalues - bilibili - Google Chrome");
    expect(saved()).toBeDefined();
  });

  it("只有 excludedFrameIds（数据层判定排除网站的依据）也能拿掉；读不到 browser_settings（旧版主进程）时同样拿掉", async () => {
    host.ctx = { pages: [], searches: [], downloads: [], excludedFrameIds: [3, 99] };
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 2, 4]);
    expect(host.stream[0].prompt).not.toContain("Bank");
    expect(JSON.parse(saved()!.structuredJson).warnings).toContain(BROWSER_EXCLUDED_WARNING);

    host.invoke.length = 0;
    host.stream.length = 0;
    host.policyFails = true;
    host.ctx = CTX;
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 4]);
  });

  it("旧约定的 excluded 标记、按排除列表再比一次：和 excludedFrameIds 取并集，只会多拿掉", async () => {
    host.ctx = LEGACY_CTX;
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([1, 4]);
    expect(host.stream[0].prompt).not.toContain("Bank");

    host.invoke.length = 0;
    host.stream.length = 0;
    host.ctx = { ...LEGACY_CTX, excludedFrameIds: [1] };
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(images()).toEqual([4]);
    // 被排除的帧即使 pages 里有站点，也不进索引
    expect(host.stream[0].prompt).toContain("[#1] 14:00:50 | Google Chrome | bilibili.com");
    expect(host.stream[0].prompt).not.toContain("[#2]");
  });

  it("截图全都属于排除的网站：不调模型，标记失败并说明原因", async () => {
    host.ctx = { ...CTX, pages: [], excludedFrameIds: [1, 2, 3, 4] };
    await expect(runSegment(settings(), seg(), appName, undefined, undefined, { merge: false })).rejects.toThrow(ALL_EXCLUDED_ERROR);
    expect(host.stream).toHaveLength(0);
    expect(images()).toEqual([]);
    expect(host.invoke.find((c) => c.cmd === "mark_segment_failed")?.args).toMatchObject({ segmentId: 7, error: ALL_EXCLUDED_ERROR });
  });

  it("旧约定：pages 全都标了 excluded 也一样不调模型", async () => {
    host.ctx = { ...LEGACY_CTX, pages: LEGACY_CTX.pages.map((p) => ({ ...p, excluded: true })) };
    await expect(runSegment(settings(), seg(), appName, undefined, undefined, { merge: false })).rejects.toThrow(ALL_EXCLUDED_ERROR);
    expect(host.stream).toHaveLength(0);
    expect(images()).toEqual([]);
  });
});

describe("上一条动态：标题看过现在不能发的截图时不提（和 AI 对话的动态摘要同一条规则）", () => {
  /** 13:50–13:59 那一段：标题是看着 60、61 两张截图写的 */
  const prevRow = (): SegmentRow => ({
    id: 6,
    startTime: T(13, 50),
    endTime: T(13, 59),
    status: "completed",
    error: null,
    result: {
      aiProvider: "fake",
      aiModel: "fake-model",
      outputText: "网银转账给张三\n查看余额 4,812.33。",
      structuredJson: JSON.stringify({
        v: 2,
        lang: "zh-Hans",
        title: "网银转账给张三",
        overall_summary: "查看余额 4,812.33。",
        steps: [],
        entities: [],
        notes: [],
        key_actions: [],
        categories: ["finance"],
        frames: [],
        image_descriptions: [],
        apps: ["Google Chrome"],
        warnings: [],
        seen_frames: ["60", "61"],
      }),
      categories: null,
    },
    samples: [],
    samplesTotal: 2,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
  });
  /** 数据层 ai_segment_frame_refs 的真实形状（desktop/data/aiFrames.ts）；gone = 已经删掉的帧 */
  const refs = (gone: number[] = [], nonBrowser: number[] = []) => ({
    segments: [{ segmentId: 6, seenFrames: ["60", "61"], sampleIds: [60, 61], refIds: [] }],
    frames: [
      { id: 60, capturedAt: T(13, 50) },
      { id: 61, capturedAt: T(13, 55) },
    ].filter((f) => !gone.includes(f.id)),
    deletedNonBrowser: nonBrowser,
  });
  /** 上一段的截图按 prevExcluded 筛，这一段的照旧用 CTX */
  const ctxWith = (prevExcluded: number[]) => (args: { frameIds: number[] }) =>
    args.frameIds.includes(60) || args.frameIds.includes(61) ? { pages: [], searches: [], downloads: [], excludedFrameIds: prevExcluded } : CTX;
  const LINE = "上一条动态：13:50–13:59「网银转账给张三」";

  beforeEach(() => {
    host.daySegments = [prevRow()];
    host.frameRefs = refs();
    host.ctx = ctxWith([]);
  });

  it("看过的截图现在都能发：照常提上一条", async () => {
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream[0].prompt).toContain(LINE);
  });

  it("看过的截图里现在有属于排除网站的：不提上一条，这一段照常归纳", async () => {
    host.ctx = ctxWith([61]);
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream).toHaveLength(1);
    expect(host.stream[0].prompt).not.toContain("上一条动态");
    expect(host.stream[0].prompt).not.toContain("网银转账给张三");
    // 这一段自己的截图照旧筛
    expect(images()).toEqual([1, 4]);
    expect(saved()).toBeDefined();
  });

  it("看过的截图删了、无法确认是不是排除的网站：不提；删的时候记下了不是浏览器的照常提", async () => {
    host.frameRefs = refs([61]);
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream[0].prompt).not.toContain("网银转账给张三");

    host.stream.length = 0;
    host.frameRefs = refs([61], [61]);
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream[0].prompt).toContain(LINE);
  });

  it("判断读不到（数据层命令失败、筛查读不到）：不提上一条，这一段照常归纳", async () => {
    host.frameRefs = null;
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream[0].prompt).not.toContain("网银转账给张三");
    expect(saved()).toBeDefined();

    host.stream.length = 0;
    host.invoke.length = 0;
    host.frameRefs = refs();
    host.ctx = (args: { frameIds: number[] }) => {
      if (args.frameIds.includes(60)) throw new Error("data worker busy");
      return CTX;
    };
    await runSegment(settings(), seg(), appName, undefined, undefined, { merge: false });
    expect(host.stream[0].prompt).not.toContain("网银转账给张三");
    expect(saved()).toBeDefined();
  });
});
