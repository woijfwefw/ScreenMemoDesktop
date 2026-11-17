/**
 * 对话 #4（「这周我在各个应用上分别花了多少时间？和上周比有什么变化？」，Codex CLI）里模型踩过的坑，用真实的工具 execute /
 * toModelOutput 和假的数据层回放，不调任何模型（API 路径用 MockLanguageModelV4）：
 * - search_segments 传 limit: 100、search_screenshots_ocr 传 query: "" 都判了参数无效（Codex 不把 maximum / minLength 交给模型）；
 * - 没有统计应用用时的工具：模型翻了 379 段动态（359 段没摘要）、在截图文字里找「使用概况」，40 次调用用完也没答上；
 * - 按时间范围搜截图文字只看范围里最早的 5000 帧（数据层测试见 desktop/data/aiSearch.test.ts）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type ScopeArgs = { start: number; end: number; now?: number };

const host = vi.hoisted(() => ({
  invoke: [] as { cmd: string; args: Record<string, any> }[],
  frames: [] as Record<string, unknown>[],
  segmentItems: [] as Record<string, unknown>[],
  segmentTotal: null as number | null,
  segmentHasMore: false,
  /** ai_search_frames：null = 老主进程（未知桌面命令） */
  searchFrames: undefined as undefined | null | ((args: Record<string, any>) => unknown),
  apps: [] as { appId: string }[],
  scope: undefined as undefined | null | ((args: ScopeArgs) => unknown),
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    const byIds = (ids: number[]) => host.frames.filter((fr) => ids.includes(fr.id as number));
    switch (cmd) {
      case "browser_settings":
        return { enabled: true, skipIncognito: true, excludedDomains: [] };
      case "segment_browser_context":
        return { pages: [], searches: [], downloads: [], excludedFrameIds: [] };
      case "ai_frame_times":
        return byIds(args.ids).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt }));
      case "ai_deleted_frames":
        return { nonBrowser: [] };
      case "frames_by_ids":
        return byIds(args.ids);
      case "frame_image_base64":
        return `img-${args.id}`;
      case "frames_in_range":
        return host.frames.filter((fr) => (fr.capturedAt as number) >= args.startMs && (fr.capturedAt as number) < args.endMs);
      case "search_frames":
        return host.frames;
      case "ai_search_frames":
        if (host.searchFrames === null) throw new Error("未知桌面命令：ai_search_frames");
        return host.searchFrames ? host.searchFrames(args) : { totalCount: host.frames.length, hasMore: false, items: host.frames };
      case "app_stats":
        return host.apps;
      case "ai_scope_stats":
        if (host.scope === null) throw new Error("未知桌面命令：ai_scope_stats");
        return host.scope ? host.scope(args as ScopeArgs) : null;
      case "ai_search_segments":
        return {
          totalCount: host.segmentTotal ?? host.segmentItems.length,
          hasMore: host.segmentHasMore,
          items: host.segmentItems,
        };
      case "ai_segment_frame_refs": {
        const ids = args.segmentIds as number[];
        return {
          segments: ids.map((segmentId) => ({ segmentId, seenFrames: null, sampleIds: [1], refIds: [] })),
          frames: byIds([1]).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt })),
          deletedNonBrowser: [],
        };
      }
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
    resolveContext: () => ({ entry: { id: "fake", name: "fake", provider: "fake-provider", baseUrl: "", models: undefined }, model: "fake-model", inputPricePerMillion: 0, outputPricePerMillion: 0 }),
    isCliProviderType: () => false,
    isContextConfigured: () => true,
    buildModel: () => ({}),
  };
});

import { ToolLoopAgent, asSchema, stepCountIs } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { USAGE_METHOD_NOTE, buildChatAgent, buildInstructions } from "./agent";
import { CLI_MAX_CALLS, cliToolNames, executeTool, READ_ONLY_TOOLS, toBridgeResult, toolSpecsFromCallOptions } from "./cliTools";
import { clearScreeningCache } from "./browserExclusion";
import { clearSegmentSampleCache } from "./segmentExclusion";
import { MAX_CALLS } from "../../desktop/cli-bridge/protocol";
import type { AiSettings } from "./provider";

const T = (d: number, h: number, m: number) => new Date(2026, 10, d, h, m).getTime();
const frame = (id: number, at: number, app = "chrome.exe") =>
  ({ id, capturedAt: at, absPath: `/f/${id}.webp`, appId: app, windowTitle: `w${id}`, ocrText: `text ${id}`, note: null, starred: false });
const NAMES: Record<string, string> = { "chrome.exe": "Google Chrome", "code.exe": "Visual Studio Code", "wechat.exe": "微信" };

const agent = () =>
  buildChatAgent({ providers: [], contexts: {} } as unknown as AiSettings, {
    appName: (id) => (id ? NAMES[id] ?? id : "?"),
    onFrames: () => {},
  });
const tools = () => agent().tools as Record<string, any>;
const run = (name: string, input: unknown) => tools()[name].execute(input, { toolCallId: "t", messages: [] });
/** 本机 CLI 的路径：工具桥按名字执行（白名单 → 校验 → execute → toModelOutput） */
const viaBridge = async (name: string, input: unknown) => {
  const all = tools();
  const allowed = new Set(cliToolNames(all, { canSee: undefined, actionTools: true, kind: "codex" }));
  return executeTool(all, name, input, { toolCallId: "t", allowed });
};
const calls = (cmd: string) => host.invoke.filter((c) => c.cmd === cmd).map((c) => c.args);

beforeEach(() => {
  host.invoke.length = 0;
  host.frames = [frame(1, T(16, 9, 0)), frame(2, T(16, 9, 1)), frame(3, T(16, 9, 2), "code.exe")];
  host.segmentItems = [];
  host.segmentTotal = null;
  host.segmentHasMore = false;
  host.searchFrames = undefined;
  host.apps = [{ appId: "chrome.exe" }, { appId: "code.exe" }, { appId: "wechat.exe" }];
  host.scope = undefined;
  clearScreeningCache();
  clearSegmentSampleCache();
});

describe("对话里失败的那 4 次调用（原样的参数）现在照常执行", () => {
  it("search_segments limit: 100 → 按每页 50 条取，结果给下一页的 offset", async () => {
    host.segmentHasMore = true;
    host.segmentTotal = 379;
    host.segmentItems = Array.from({ length: 50 }, (_, i) => ({
      id: 600 - i, startTime: T(14, 9, i), endTime: T(14, 9, i + 1), status: "failed", merged: false, apps: [], categories: [], summary: "", sampleCount: 3, sampleApps: ["code.exe"],
    }));
    const r = await viaBridge("search_segments", { start_local: "2026-11-09 00:00", end_local: "2026-11-15", limit: 100, offset: 0 });
    expect(r.ok).toBe(true);
    expect(calls("ai_search_segments")[0]).toMatchObject({ limit: 50, offset: 0, startMs: T(9, 0, 0), endMs: T(16, 0, 0) });
    const out = r.ok ? (r.output as any) : null;
    expect(out).toMatchObject({ count: 50, total_count: 379, has_more: true, next_offset: 50 });
  });

  it("search_screenshots_ocr query: \"\" → 按时间列出那段时间的截图（不判参数无效）", async () => {
    host.searchFrames = (args) => ({ totalCount: 3, hasMore: true, items: host.frames.slice().reverse().slice(0, args.limit) });
    const r = await viaBridge("search_screenshots_ocr", { query: "", start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24", limit: 2, offset: 0 });
    expect(r.ok).toBe(true);
    expect(calls("ai_search_frames")).toEqual([{ query: "", startMs: T(16, 0, 0), endMs: T(17, 16, 24), appIds: null, limit: 2, offset: 0 }]);
    const sent = JSON.parse(toBridgeResult(r).content[0].type === "text" ? (toBridgeResult(r).content[0] as any).text : "{}");
    expect(sent.frames.map((f: any) => f.id)).toEqual([3, 2]);
    expect(sent).toMatchObject({ query: "", count: 2, total_count: 3, has_more: true, next_offset: 2 });
  });

  it("API 模型的路径（AI SDK 校验）：limit: 100 同样照常执行；还是不对的参数，模型收到一句能照着改的说明", async () => {
    let call = 0;
    const finish = (unified: string) => ({
      type: "finish",
      finishReason: { unified, raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
    });
    const model = new MockLanguageModelV4({
      doStream: async () => {
        call += 1;
        const chunks =
          call === 1
            ? [
                { type: "stream-start", warnings: [] },
                { type: "tool-call", toolCallId: "c1", toolName: "search_segments", input: JSON.stringify({ start_local: "2026-11-16", limit: 100 }) },
                { type: "tool-call", toolCallId: "c2", toolName: "get_segment_result", input: JSON.stringify({ max_chars: 5000 }) },
                finish("tool-calls"),
              ]
            : [
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "0" },
                { type: "text-delta", id: "0", delta: "ok" },
                { type: "text-end", id: "0" },
                finish("stop"),
              ];
        return { stream: convertArrayToReadableStream<any>(chunks) };
      },
    });
    const loop = new ToolLoopAgent({ model, tools: tools(), stopWhen: stepCountIs(3) });
    const result = await loop.stream({ prompt: "这周做了什么" });
    await result.consumeStream();
    expect(calls("ai_search_segments")[0]).toMatchObject({ limit: 50 });
    const prompt = model.doStreamCalls[1].prompt as any[];
    const results = prompt.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p.type === "tool-result");
    const bad = results.find((p: any) => p.toolCallId === "c2");
    expect(bad.output.type).toBe("error-text");
    expect(bad.output.value).toContain("缺少 segment_id（数字）。按工具说明改好参数后再调用");
    expect(results.find((p: any) => p.toolCallId === "c1").output.type).toBe("json");
  });

  it("CLI 的路径：还是不对的参数，回给 CLI 的是同一句说明", async () => {
    const r = await viaBridge("get_segment_result", { max_chars: 5000 });
    expect(r).toMatchObject({ ok: false, invalid: true, error: "Invalid input for get_segment_result: 缺少 segment_id（数字）。按工具说明改好参数后再调用" });
  });
});

describe("search_screenshots_ocr", () => {
  it("老主进程（不认 ai_search_frames）：退回原来的做法，query 留空照样按时间列", async () => {
    host.searchFrames = null;
    const out = await run("search_screenshots_ocr", { start_local: "2026-11-16 09:00", end_local: "2026-11-16 09:02" });
    expect(out.error).toBeUndefined();
    expect(calls("frames_in_range")).toHaveLength(1);
    expect(out.frames.map((f: any) => f.id)).toEqual([1, 2]);
    expect(out.total_count).toBe(2);
  });

  it("应用名 → app_id 交给数据层；一个都对不上时不搜，说清怎么办", async () => {
    await run("search_screenshots_ocr", { query: "github", app: "chrome" });
    expect(calls("ai_search_frames")[0].appIds).toEqual(["chrome.exe"]);
    host.invoke.length = 0;
    await run("search_screenshots_ocr", { query: "github", app: "微信" });
    expect(calls("ai_search_frames")[0].appIds).toEqual(["wechat.exe"]);
    host.invoke.length = 0;
    const none = await run("search_screenshots_ocr", { query: "github", app: "Figma" });
    expect(calls("ai_search_frames")).toEqual([]);
    expect(none).toMatchObject({ count: 0, total_count: 0, has_more: false });
    expect(none.app_note).toContain("没有名字里含「Figma」的应用");
  });

  it("时间写错：报一句能照着改的错，不悄悄搜遍全部记录", async () => {
    const out = await run("search_screenshots_ocr", { query: "x", start_local: "上周一" });
    expect(out.error).toContain("start_local「上周一」读不懂：写本地时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm");
    expect(calls("ai_search_frames")).toEqual([]);
  });
});

describe("一次给太多 id：处理前 12 个，剩下的告诉模型", () => {
  beforeEach(() => {
    host.frames = Array.from({ length: 14 }, (_, i) => frame(i + 1, T(16, 9, i)));
  });

  it("get_images 14 个 id：读前 12 张，结果和发给模型的文字都写明另外 2 个没加载", async () => {
    const r = await viaBridge("get_images", { ids: Array.from({ length: 14 }, (_, i) => i + 1) });
    expect(r.ok).toBe(true);
    expect(calls("frames_by_ids")[0].ids).toHaveLength(12);
    expect(r.ok && (r.output as any).not_loaded_ids).toEqual([13, 14]);
    const text = toBridgeResult(r).content.find((c) => c.type === "text") as { text: string };
    expect(text.text).toContain("get_images 一次最多 12 个：另外 2 个这次没有处理（frame id：13, 14），需要时再调用一次 get_images");
    expect(toBridgeResult(r).content.filter((c) => c.type === "image")).toHaveLength(12);
  });

  it("get_frame_text 13 个 id（单个数也认）：读前 12 帧，剩下的写进结果", async () => {
    const r = await viaBridge("get_frame_text", { ids: Array.from({ length: 13 }, (_, i) => i + 1) });
    const sent = JSON.parse((toBridgeResult(r).content[0] as { text: string }).text);
    expect(sent.count).toBe(12);
    expect(sent.not_loaded_ids).toEqual([13]);
    expect(sent.not_loaded_note).toContain("get_frame_text 一次最多 12 个");
    const one = await viaBridge("get_frame_text", { ids: 3 });
    expect(one.ok).toBe(true);
  });
});

describe("get_app_usage（这个问题本该一次答上）", () => {
  const MIN = 60_000;
  const week = (args: ScopeArgs) => ({
    start: args.start,
    end: args.end,
    screenshots: 1000,
    segments: 4,
    perApp: [
      { appId: "code.exe", screenshots: 600, segments: 3, durationMs: 330 * MIN + 20_000 },
      { appId: "chrome.exe", screenshots: 300, segments: 2, durationMs: 95 * MIN },
      { appId: "wechat.exe", screenshots: 80, segments: 0, durationMs: 12 * MIN + 30_000 },
    ],
  });

  it("每个应用的分钟数、截图数、动态数和合计；没认出应用的截图单独写；写明时长怎么估的", async () => {
    host.scope = week;
    const r = await viaBridge("get_app_usage", { start_local: "2026-11-09", end_local: "2026-11-15" });
    expect(r.ok).toBe(true);
    expect(calls("ai_scope_stats")[0]).toMatchObject({ start: T(9, 0, 0), end: T(16, 0, 0) });
    const sent = JSON.parse((toBridgeResult(r).content[0] as { text: string }).text);
    expect(sent.apps).toEqual([
      { app: "Visual Studio Code", app_id: "code.exe", minutes: 330.3, screenshots: 600, segments: 3 },
      { app: "Google Chrome", app_id: "chrome.exe", minutes: 95, screenshots: 300, segments: 2 },
      { app: "微信", app_id: "wechat.exe", minutes: 12.5, screenshots: 80, segments: 0 },
    ]);
    expect(sent).toMatchObject({ start_local: "2026-11-09 00:00:00", end_local: "2026-11-16 00:00:00", screenshots: 1000, total_minutes: 437.8, other_screenshots: 20, summarized_segments: 4 });
    expect(sent.method_note).toBe(USAGE_METHOD_NOTE);
  });

  it("by_day：按本地日逐天问（每天的范围不越过总范围），给每天的合计和前几名", async () => {
    host.scope = week;
    const out = await run("get_app_usage", { start_local: "2026-11-09 12:00", end_local: "2026-11-11", by_day: true });
    const ranges = calls("ai_scope_stats").map((a) => [a.start, a.end]);
    expect(ranges).toEqual([
      [T(9, 12, 0), T(12, 0, 0)],
      [T(9, 12, 0), T(10, 0, 0)],
      [T(10, 0, 0), T(11, 0, 0)],
      [T(11, 0, 0), T(12, 0, 0)],
    ]);
    expect(out.days.map((d: any) => d.date)).toEqual(["2026-11-09", "2026-11-10", "2026-11-11"]);
    expect(out.days[0]).toMatchObject({ minutes: 437.8, screenshots: 1000 });
    expect(out.days[0].top_apps[0]).toEqual({ app: "Visual Studio Code", minutes: 330.3 });
  });

  it("app：只留名字里含这个词的应用（显示名或 id）；一个都没有时说明", async () => {
    host.scope = week;
    const out = await run("get_app_usage", { start_local: "2026-11-09", app: "chrome" });
    expect(out.apps.map((a: any) => a.app_id)).toEqual(["chrome.exe"]);
    expect(out).toMatchObject({ screenshots: 300, total_minutes: 95 });
    expect(out.other_screenshots).toBeUndefined();
    const none = await run("get_app_usage", { start_local: "2026-11-09", app: "Figma" });
    expect(none.apps).toEqual([]);
    expect(none.app_note).toContain("Figma");
  });

  it("范围太大没估时长：minutes 为 null 并说明；没有截图：说明不能据此说没用电脑", async () => {
    host.scope = (args) => ({ ...week(args), perApp: week(args).perApp.map(({ durationMs: _d, ...row }) => row) });
    const big = await run("get_app_usage", { start_local: "2026-01-01" });
    expect(big.total_minutes).toBeNull();
    expect(big.apps[0].minutes).toBeNull();
    expect(big.minutes_note).toContain("缩小时间范围");
    host.scope = (args) => ({ start: args.start, end: args.end, screenshots: 0, segments: 0, perApp: [] });
    const empty = await run("get_app_usage", { start_local: "2026-11-09", end_local: "2026-11-09" });
    expect(empty.empty_note).toContain("不要据此说用户没用电脑");
  });

  it("老主进程没有 ai_scope_stats、范围是空的：报一句能照着做的错", async () => {
    host.scope = null;
    const old = await run("get_app_usage", { start_local: "2026-11-09" });
    expect(old.error).toContain("需要重启 ScreenMemo");
    host.scope = week;
    const future = await run("get_app_usage", { start_local: "2099-01-01" });
    expect(future.error).toContain("时间范围是空的");
  });

  it("只读工具：本机 CLI 也拿得到；提示词告诉模型用它", () => {
    expect(READ_ONLY_TOOLS.has("get_app_usage")).toBe(true);
    expect(cliToolNames(tools(), { canSee: undefined, actionTools: false, kind: "codex" })).toContain("get_app_usage");
    expect(String((agent() as any).settings.instructions)).toContain("用 get_app_usage（按截图估算的时长）");
  });
});

describe("search_segments：没摘要的段", () => {
  it("写明 summary_status，应用用样本帧的应用名；这一页有没摘要的段时告诉模型去哪看", async () => {
    host.segmentItems = [
      { id: 2, startTime: T(16, 10, 0), endTime: T(16, 10, 5), status: "failed", merged: false, apps: [], categories: [], summary: "", sampleCount: 4, sampleApps: ["chrome.exe", "code.exe"] },
      { id: 3, startTime: T(16, 11, 0), endTime: T(16, 11, 5), status: "pending", merged: false, apps: [], categories: [], summary: "", sampleCount: 1 },
      { id: 1, startTime: T(16, 9, 0), endTime: T(16, 9, 5), status: "completed", merged: false, apps: ["Chrome"], categories: ["coding"], summary: "看 GitHub", sampleCount: 1, sampleApps: ["chrome.exe"] },
    ];
    const out = await run("search_segments", { start_local: "2026-11-16" });
    expect(out.segments[0]).toMatchObject({ segment_id: 2, apps: ["Google Chrome", "Visual Studio Code"], summary_status: "failed" });
    expect(out.segments[0].summary).toBeUndefined();
    expect(out.segments[1]).toMatchObject({ segment_id: 3, apps: [], summary_status: "pending" });
    expect(out.segments[2]).toMatchObject({ segment_id: 1, apps: ["Chrome"], summary: "看 GitHub" });
    expect(out.unsummarized_segments).toBe(2);
    expect(out.unsummarized_note).toContain("get_app_usage");
    expect(out.unsummarized_note).toContain("only_summarized=true");
  });

  it("only_summarized：交给数据层；老主进程不认时这里再去掉没摘要的，翻页照数据层的条数", async () => {
    host.segmentHasMore = true;
    host.segmentItems = [
      { id: 2, startTime: T(16, 10, 0), endTime: T(16, 10, 5), status: "failed", merged: false, apps: [], categories: [], summary: "", sampleCount: 4 },
      { id: 1, startTime: T(16, 9, 0), endTime: T(16, 9, 5), status: "completed", merged: false, apps: ["Chrome"], categories: [], summary: "看 GitHub", sampleCount: 1 },
    ];
    const out = await run("search_segments", { only_summarized: true, limit: 2 });
    expect(calls("ai_search_segments")[0].summarizedOnly).toBe(true);
    expect(out.segments.map((s: any) => s.segment_id)).toEqual([1]);
    expect(out).toMatchObject({ count: 1, has_more: true, next_offset: 2 });
  });
});

describe("交给本机 CLI 的工具说明", () => {
  /** Codex CLI 0.167.2 交给模型前去掉的约束（实测） */
  const CODEX_DROPS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems"];
  const real = (v: unknown): v is number => typeof v === "number" && Math.abs(v) < Number.MAX_SAFE_INTEGER;
  /** 这个参数的说明里必须看得到的：范围里的每个数（整个数，「12」不算「1」）、不能为空、正整数 */
  const mustSay = (s: Record<string, any>): (string | RegExp)[] => {
    const out: (string | RegExp)[] = [];
    if (s.minLength === 1) out.push("不能为空");
    if (s.exclusiveMinimum === 0 && !real(s.maximum)) out.push("正整数");
    for (const key of CODEX_DROPS) {
      const v = s[key];
      if (!real(v) || (key === "minLength" && v === 1) || (key === "exclusiveMinimum" && v === 0)) continue;
      out.push(new RegExp(`(?<!\\d)${v}(?!\\d)`));
    }
    return out;
  };

  it("Codex 去掉约束之后，每个有范围的参数的说明里还看得到这些数", async () => {
    const all = tools();
    const names = cliToolNames(all, { canSee: undefined, actionTools: true, kind: "codex" });
    const items = await Promise.all(
      names.map(async (name) => ({ type: "function", name, description: all[name].description, inputSchema: await asSchema(all[name].inputSchema).jsonSchema })),
    );
    const specs = toolSpecsFromCallOptions(items, READ_ONLY_TOOLS);
    let checked = 0;
    const walk = (schema: any, where: string) => {
      if (!schema || typeof schema !== "object") return;
      for (const want of mustSay(schema)) {
        checked += 1;
        expect(String(schema.description ?? ""), `${where} 的说明里要有 ${want}`).toMatch(want);
      }
      for (const [key, value] of Object.entries(schema.properties ?? {})) walk(value, `${where}.${key}`);
      if (schema.items) walk(schema.items, `${where}[]`);
    };
    for (const spec of specs) walk(spec.inputSchema, spec.name);
    expect(checked).toBeGreaterThan(10);
    const segments = specs.find((s) => s.name === "search_segments")!.inputSchema as any;
    expect(segments.properties.limit.description).toContain("1–50");
    expect(segments.properties.start_local.description).toContain("YYYY-MM-DD HH:mm");
  });

  it("系统提示：每页最多 50 条；CLI 版写明每轮最多调用几次（和工具桥的上限一致）", () => {
    expect(CLI_MAX_CALLS).toBe(MAX_CALLS);
    const settings = { providers: [], contexts: {} } as unknown as AiSettings;
    const base = { canSee: undefined, enabledSkills: [], externalMcpCount: 0 };
    const cli = buildInstructions(settings, { ...base, active: new Set(["get_app_usage"]), mode: "cli", cliKind: "codex" });
    expect(cli).toContain(`每轮最多调用 ${MAX_CALLS} 次工具`);
    expect(cli).toContain("每页最多 50 条");
    expect(cli).toContain("query 留空并给 start_local / end_local");
    const api = buildInstructions(settings, { ...base, active: new Set(), mode: "api" });
    expect(api).not.toContain("每轮最多调用");
    expect(api).not.toContain("用 get_app_usage（按截图估算的时长）");
  });
});
