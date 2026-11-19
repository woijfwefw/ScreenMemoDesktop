/**
 * AI 对话的工具 + 「设置 › 浏览器」里排除的网站：用假的数据层跑真实的工具 execute / toModelOutput，不调任何模型。
 * - get_images 不读、不发排除网站的截图；get_frame_text、搜索 OCR、事件样本不发它们的文字；逐图描述涉及它们的整条不发；
 * - 结果里写明跳过了几帧、原因是排除的网站；UI 缓存（onFrames）也只拿到能发的帧；
 * - 动态摘要（search_segments / get_segment_result）：看过排除网站截图写的摘要不发，经过和逐图描述只留不涉及它们的；
 * - 判断读不到：工具报错，一张图、一个字都不发；
 * - 关了接收：照样按网站排除（截图不发给服务商的承诺和接收开关无关）；
 * - 中途加了排除规则：历史里的工具结果在下一轮重放时按新规则再筛（AI SDK 每轮都会对历史结果调 toModelOutput），
 *   同一规则下重筛过一次的，之后每一轮不再问数据层。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeSegment = { outputText: string | null; structuredJson: string | null; samples: number[] };

/** 数据层 ai_segment_frame_refs 的假实现用：v2 结果里引用到的帧 id（经过、敏感操作、代表截图、逐图描述），同 desktop/data/aiFrames.ts */
const refsOf = vi.hoisted(() => (json: string | null): { seen: unknown[] | null; refs: number[] } => {
  let o: any = null;
  try {
    o = json ? JSON.parse(json) : null;
  } catch {
    o = null;
  }
  if (!o || o.v !== 2) return { seen: null, refs: [] };
  const out = new Set<number>();
  const add = (v: unknown) => {
    if (typeof v === "string" && /^\d+$/.test(v.trim())) out.add(Number(v));
  };
  for (const s of o.steps ?? []) [s.from_frame, s.to_frame].forEach(add);
  for (const a of o.key_actions ?? []) add(a.ref_image);
  for (const f of o.frames ?? []) add(f.frame);
  for (const d of o.image_descriptions ?? []) [d.from_file, d.to_file].forEach(add);
  return { seen: Array.isArray(o.seen_frames) ? o.seen_frames : null, refs: [...out] };
});

const host = vi.hoisted(() => ({
  policy: null as unknown,
  ctxFails: false,
  excluded: new Set<number>(),
  frames: [] as Record<string, unknown>[],
  imageMeta: null as unknown,
  segments: {} as Record<number, FakeSegment>,
  segmentItems: [] as Record<string, unknown>[],
  /** ai_segment_result / ai_segment_frame_refs 读不到的段（合并进了别的事件、被删除） */
  segmentFails: new Set<number>(),
  /** ai_segment_frame_refs 命令失败 */
  refsFails: false,
  /** 已经删掉、删的时候数据层确认干净的帧（deleted_clean_frames） */
  deletedNonBrowser: new Set<number>(),
  /** ai_frame_times 命令失败 */
  timesFails: false,
  /** frame_image_base64 读不出来的帧（文件没了、解码失败）；数据层没有的帧也读不出来（截图不存在） */
  imageFails: new Set<number>(),
  /** 对话服务保存的模型列表（能不能看图） */
  chatModels: undefined as { id: string; caps?: { vision?: boolean }; override?: { vision?: boolean } }[] | undefined,
  invoke: [] as { cmd: string; args: Record<string, any> }[],
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    const byIds = (ids: number[]) => host.frames.filter((fr) => ids.includes(fr.id as number));
    switch (cmd) {
      case "browser_settings":
        return host.policy;
      case "segment_browser_context":
        if (host.ctxFails) throw new Error("data worker busy");
        return {
          pages: [],
          searches: [],
          downloads: [],
          excludedFrameIds: (args.frameIds as number[]).filter((id) => host.excluded.has(id)),
        };
      case "frames_by_ids":
        return byIds(args.ids);
      case "ai_segment_samples":
      case "search_frames":
      case "frames_in_range":
        return host.frames;
      case "ai_search_image_meta":
        return host.imageMeta;
      case "ai_search_segments":
        return { totalCount: host.segmentItems.length, hasMore: false, items: host.segmentItems };
      case "ai_segment_result": {
        const seg = host.segments[args.segmentId];
        if (!seg || host.segmentFails.has(args.segmentId)) throw new Error(`动态事件 #${args.segmentId} 不存在`);
        const at = new Date(2026, 10, 12, 14, 0).getTime();
        return { id: args.segmentId, startTime: at, endTime: at + 5 * 60_000, status: "completed", merged: false, aiProvider: "p", aiModel: "m", outputText: seg.outputText, structuredJson: seg.structuredJson, sampleCount: seg.samples.length };
      }
      case "segment_samples":
        return byIds(host.segments[args.segmentId]?.samples ?? []);
      case "ai_frame_times":
        if (host.timesFails) throw new Error("data worker busy");
        return byIds(args.ids).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt }));
      case "ai_deleted_frames":
        return { nonBrowser: (args.ids as number[]).filter((id) => host.deletedNonBrowser.has(id) && byIds([id]).length === 0) };
      case "ai_segment_frame_refs": {
        if (host.refsFails) throw new Error("data worker busy");
        const segments = (args.segmentIds as number[]).flatMap((segmentId) => {
          const seg = host.segments[segmentId];
          if (!seg || host.segmentFails.has(segmentId)) return [];
          const { seen, refs } = refsOf(seg.structuredJson);
          return [{ segmentId, seenFrames: seen, sampleIds: seg.samples, refIds: refs }];
        });
        const wanted = new Set(segments.flatMap((s) => [...(s.seenFrames ?? []).map(Number), ...s.sampleIds, ...s.refIds]));
        const frames = byIds([...wanted]).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt }));
        const present = new Set(frames.map((fr) => fr.id));
        return { segments, frames, deletedNonBrowser: [...wanted].filter((id) => !present.has(id) && host.deletedNonBrowser.has(id)) };
      }
      case "frame_image_base64":
        // 同 desktop/data/media.ts ensureFrameThumbnail：截图删了就抛「截图不存在」
        if (byIds([args.id]).length === 0 || host.imageFails.has(args.id)) throw new Error("截图不存在");
        return `img-${args.id}`;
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
    resolveContext: () => ({ entry: { id: "fake", name: "fake", provider: "fake-provider", baseUrl: "", models: host.chatModels }, model: "fake-model", inputPricePerMillion: 0, outputPricePerMillion: 0 }),
    isCliProviderType: () => false,
    isContextConfigured: () => true,
    buildModel: () => ({}),
  };
});

import { IMAGES_NO_VISION, ScreenMemoChatTransport, buildChatAgent, imagesHistoryNote, markImageHistory } from "./agent";
import { ToolLoopAgent } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { cliToolNames, executeTool, toBridgeResult } from "./cliTools";
import { BROWSER_CHECK_FAILED, clearScreeningCache, exclusionKey } from "./browserExclusion";
import { SEGMENT_FRAMES_DELETED_NOTE, SEGMENT_UNVERIFIED_NOTE, clearSegmentSampleCache } from "./segmentExclusion";
import { imagesModelText, imagesSentFor, modelVisibleOutput } from "./toolPayload";
import type { AiSettings } from "./provider";
import type { FrameRow } from "../types";

const T = (h: number, m: number) => new Date(2026, 10, 12, h, m).getTime();
const frame = (id: number, m: number, ocr: string): FrameRow =>
  ({ id, capturedAt: T(14, m), absPath: `/f/${id}.webp`, appId: "chrome.exe", windowTitle: `w${id}`, ocrText: ocr, note: null, starred: false }) as FrameRow;
const FRAMES = [frame(1, 0, "eigenvalues lecture"), frame(2, 1, "account balance 4,812.33"), frame(3, 2, "eigenvectors notes")];
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };

let cached: FrameRow[] = [];
const agent = () =>
  buildChatAgent({ providers: [], contexts: {} } as unknown as AiSettings, {
    appName: (id) => id ?? "?",
    onFrames: (frames) => {
      cached.push(...frames);
    },
  });
const tools = () => agent().tools as Record<string, any>;
const run = (name: string, input: unknown) => tools()[name].execute(input, { toolCallId: "t", messages: [] });
const toModel = (name: string, output: unknown) => tools()[name].toModelOutput({ toolCallId: "t", input: {}, output });
const sentImages = () => host.invoke.filter((c) => c.cmd === "frame_image_base64").map((c) => c.args.id);

beforeEach(() => {
  host.policy = POLICY;
  host.ctxFails = false;
  host.excluded = new Set([2]);
  host.frames = FRAMES;
  host.imageMeta = null;
  host.segments = {};
  host.segmentItems = [];
  host.segmentFails = new Set();
  host.refsFails = false;
  host.deletedNonBrowser = new Set();
  host.timesFails = false;
  host.imageFails = new Set();
  host.chatModels = undefined;
  host.invoke.length = 0;
  cached = [];
  clearScreeningCache();
  clearSegmentSampleCache();
});

describe("get_images", () => {
  it("排除网站的帧不读图、不发；结果写明跳过的帧和原因；UI 缓存只拿到能发的帧", async () => {
    const out = await run("get_images", { ids: [1, 2, 3] });
    expect(out.frame_ids).toEqual([1, 3]);
    expect(out.count).toBe(2);
    expect(out.skipped_excluded).toBe(1);
    expect(out.skipped_note).toContain("排除的网站");
    expect(cached.map((f) => f.id)).toEqual([1, 3]);

    const model = await toModel("get_images", out);
    expect(sentImages()).toEqual([1, 3]);
    expect(model.type).toBe("content");
    const files = model.value.filter((p: any) => p.type === "file");
    expect(files.map((p: any) => p.data.data)).toEqual(["img-1", "img-3"]);
    const text = model.value.find((p: any) => p.type === "text").text as string;
    expect(text).toContain("已按顺序加载 frame id：1, 3。");
    expect(text).toContain("有 1 帧来自「设置 › 浏览器」里排除的网站，已跳过");
  });

  it("要的帧全是排除网站的：一张图都不发，说明原因", async () => {
    const out = await run("get_images", { ids: [2] });
    const model = await toModel("get_images", out);
    expect(sentImages()).toEqual([]);
    expect(model.value).toHaveLength(1);
    expect(model.value[0].text).toContain("没有加载任何截图");
    expect(model.value[0].text).toContain("排除的网站");
  });

  it("判断读不到：工具报错，一张图都不发", async () => {
    host.ctxFails = true;
    const out = await run("get_images", { ids: [1, 2, 3] });
    expect(out.error).toBe(BROWSER_CHECK_FAILED);
    expect(cached).toEqual([]);
    expect(await toModel("get_images", out)).toEqual({ type: "error-text", value: BROWSER_CHECK_FAILED });
    expect(sentImages()).toEqual([]);
  });

  it("关了接收：照样不发排除网站的截图（数据层这时仍给 excludedFrameIds）", async () => {
    host.policy = { ...POLICY, enabled: false };
    const out = await run("get_images", { ids: [1, 2, 3] });
    expect(out.frame_ids).toEqual([1, 3]);
    expect(out.skipped_excluded).toBe(1);
    await toModel("get_images", out);
    expect(sentImages()).toEqual([1, 3]);
  });

  it("关着接收时取的历史结果（老指纹 \"off\"，当时一律放行）：重放时按现在的规则筛", async () => {
    const old = { tool: "get_images", requested: 3, count: 3, frame_ids: [1, 2, 3], exclusion_key: "off", frames: [] };
    host.policy = { ...POLICY, enabled: false };
    await toModel("get_images", old);
    expect(sentImages()).toEqual([1, 3]);
  });

  it("中途加了排除规则：历史里的 get_images 下一轮重放时不再发那张图", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    const out = await run("get_images", { ids: [1, 2, 3] });
    expect(out.frame_ids).toEqual([1, 2, 3]);

    host.policy = POLICY;
    host.excluded = new Set([2]);
    host.invoke.length = 0;
    const model = await toModel("get_images", out);
    expect(sentImages()).toEqual([1, 3]);
    expect(model.value.find((p: any) => p.type === "text").text).toContain("有 1 帧来自「设置 › 浏览器」里排除的网站");
  });

  it("规则没变：重放时不再筛，只现查这几帧还在不在（一条只读 id 的命令）再读图", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    await toModel("get_images", out);
    expect(host.invoke.map((c) => c.cmd)).toEqual(["browser_settings", "ai_frame_times", "frame_image_base64", "frame_image_base64"]);
    expect(host.invoke[1].args.ids).toEqual([1, 3]);
  });

  /*
   * 截图在调用之后删了（「应用」页删掉某个应用的全部截图、历史过期）：AI SDK 每一轮都对历史工具结果调 toModelOutput，
   * 中间没有 try/catch，这里一抛错，这段对话之后每一轮都发不出去。
   */
  describe("调用之后截图删了：重放时不读、不抛错，写明已删除", () => {
    it("规则没变（不重筛）：现查到 3 不在了，不去读它；只发 1", async () => {
      const out = await run("get_images", { ids: [1, 3] });
      host.frames = [FRAMES[0], FRAMES[1]];
      const model = await toModel("get_images", out);
      expect(sentImages()).toEqual([1]);
      expect(model.value.filter((p: any) => p.type === "file").map((p: any) => p.data.data)).toEqual(["img-1"]);
      const text = model.value.find((p: any) => p.type === "text").text as string;
      expect(text).toContain("已按顺序加载 frame id：1。");
      expect(text).toContain("有 1 帧的截图已经删除");
    });

    it("规则变过、第一轮重筛时截图还在（结论记成「不用拦」），之后才删：下一轮照样不读删掉的那张", async () => {
      host.policy = { ...POLICY, excludedDomains: [] };
      host.excluded = new Set();
      const out = await run("get_images", { ids: [1, 3] });
      host.policy = POLICY;
      await toModel("get_images", out);
      expect(sentImages()).toEqual([1, 3]);
      host.frames = [FRAMES[0], FRAMES[1]];
      host.invoke.length = 0;
      const model = await toModel("get_images", out);
      expect(sentImages()).toEqual([1]);
      expect(model.value.find((p: any) => p.type === "text").text).toContain("有 1 帧的截图已经删除");
    });

    it("单张读不出来（文件没了）：只跳过那一张；查不到还在不在：一张都不读，说明原因；都不抛错", async () => {
      const out = await run("get_images", { ids: [1, 3] });
      host.imageFails = new Set([3]);
      const model = await toModel("get_images", out);
      expect(model.value.filter((p: any) => p.type === "file").map((p: any) => p.data.data)).toEqual(["img-1"]);
      expect(model.value.find((p: any) => p.type === "text").text).toContain("读不出来");
      host.imageFails = new Set();
      host.timesFails = true;
      host.invoke.length = 0;
      const unchecked = await toModel("get_images", out);
      expect(sentImages()).toEqual([]);
      expect(unchecked.value).toHaveLength(1);
      expect(unchecked.value[0].text).toContain("没有加载任何截图");
      expect(unchecked.value[0].text).toContain("暂时无法确认这些截图是否还在");
    });
  });
});

describe("get_images 的图只在调用它的这一轮发", () => {
  const imagesPart = (output: unknown) => ({ type: "tool-get_images", toolCallId: "c1", state: "output-available", input: { ids: [1, 3] }, output });
  const history = (output: unknown) => [
    { id: "u1", role: "user", parts: [{ type: "text", text: "看看 #1 #3" }] },
    { id: "a1", role: "assistant", parts: [{ type: "step-start" }, imagesPart(output), { type: "text", text: "画面里是讲义 [frame: 1]" }] },
    { id: "u2", role: "user", parts: [{ type: "text", text: "那后来呢" }] },
  ];

  it("markImageHistory：最后一条用户消息之前的 get_images 结果标成历史（副本，不改原消息）；没有要改的原样返回", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    const messages = history(out);
    const marked = markImageHistory(messages);
    expect(marked).not.toBe(messages);
    expect((marked[1].parts[1] as any).output).toMatchObject({ frame_ids: [1, 3], history_replay: true });
    expect((messages[1].parts[1] as any).output).not.toHaveProperty("history_replay");
    expect(marked[0]).toBe(messages[0]);
    expect(marked[2]).toBe(messages[2]);
    // 这一轮还在进行（最后一条是助手消息）：不算历史
    const current = messages.slice(0, 2);
    expect(markImageHistory(current)).toBe(current);
    // 报错的结果不动
    const failed = history({ error: "boom", duration_ms: 1 });
    expect(markImageHistory(failed)).toBe(failed);
  });

  it("历史里的结果：只给一句说明，不读图、不现查", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    const [, assistant] = markImageHistory(history(out));
    const model = await toModel("get_images", (assistant.parts[1] as any).output);
    expect(model).toEqual({ type: "text", value: imagesHistoryNote(2) });
    expect(host.invoke).toEqual([]);
  });

  it("对话 transport：下一轮发给模型的历史里，上一轮 get_images 只剩说明，不再读那几张图", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    const model = new MockLanguageModelV4({
      doStream: {
        stream: convertArrayToReadableStream<any>([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "0" },
          { type: "text-delta", id: "0", delta: "ok" },
          { type: "text-end", id: "0" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          },
        ]),
      },
    });
    const transport = new ScreenMemoChatTransport({ agent: new ToolLoopAgent({ model, tools: tools() }) } as any);
    const stream = await transport.sendMessages({ chatId: "c", trigger: "submit-message", messageId: undefined, abortSignal: undefined, messages: history(out) } as any);
    const reader = stream.getReader();
    while (!(await reader.read()).done);
    const prompt = model.doStreamCalls[0].prompt;
    const result = prompt.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((p: any) => p.type === "tool-result");
    expect(result.output).toEqual({ type: "text", value: imagesHistoryNote(2) });
    expect(sentImages()).toEqual([]);
  });

  it("对话模型明确不能看图：不给 get_images（子代理也不给），提示词照实说；万一调到了也不读图", async () => {
    host.chatModels = [{ id: "fake-model", caps: { vision: false } }];
    const a = agent() as any;
    expect(a.settings.activeTools).not.toContain("get_images");
    expect(a.settings.activeTools).toContain("get_frame_text");
    expect(String(a.settings.instructions)).toContain("当前对话模型不能看图");
    const out = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    expect(await toModel("get_images", out)).toEqual({ type: "text", value: IMAGES_NO_VISION });
    expect(sentImages()).toEqual([]);
    // 用户标记能看图：照常给
    host.chatModels = [{ id: "fake-model", caps: { vision: false }, override: { vision: true } }];
    expect((agent() as any).settings.activeTools).toContain("get_images");
    // 说不准（没声明）：照常给
    host.chatModels = undefined;
    expect((agent() as any).settings.activeTools).toContain("get_images");
  });
});

/*
 * 忠实：调用的那一轮（排除规则没变）发给模型的 JSON = 存下的 output 去掉只给重放用的字段。界面上「交给 AI 的内容」
 * （pages/ai/toolContext.ts）和原始调用读的是同一个函数 modelVisibleOutput，这里守住模型那一边。
 */
describe("这一轮发给模型的 JSON = modelVisibleOutput(存下的 output)", () => {
  const at = (h: number, m: number) => T(h, m);
  const clean = JSON.stringify({
    v: 2,
    title: "看网课",
    overall_summary: "看线性代数网课。",
    steps: [{ from_frame: "1", to_frame: "3", start_ms: at(14, 0), end_ms: at(14, 2), label: "看视频", detail: "第 3 周" }],
    frames: [{ frame: "1" }],
    image_descriptions: [{ from_file: "1", to_file: "3", description: "lecture slides" }],
    seen_frames: ["1", "3"],
  });
  const touched = JSON.stringify({ v: 2, title: "网银", overall_summary: "查看余额", steps: [], frames: [], image_descriptions: [], seen_frames: ["1", "2"] });
  const item = (id: number, summary: string) => ({ id, startTime: at(14, 0), endTime: at(14, 5), status: "completed", merged: false, apps: ["Chrome"], categories: ["study"], summary, sampleCount: 3 });

  beforeEach(() => {
    host.segments = {
      7: { outputText: "看网课\n看线性代数网课。", structuredJson: clean, samples: [1, 2, 3] },
      9: { outputText: "网银\n查看余额", structuredJson: touched, samples: [1, 2] },
    };
    host.segmentItems = [item(7, "看网课\n看线性代数网课。"), item(9, "网银\n查看余额")];
    host.imageMeta = {
      totalCount: 3,
      hasMore: false,
      items: [{ segmentId: 7, frameIds: [1], description: "lecture slides", fromFile: "1", toFile: "1", startTime: at(14, 0), endTime: at(14, 5), apps: ["Chrome"] }],
    };
  });

  it.each([
    ["get_frame_text", { ids: [1, 2, 3] }],
    ["search_screenshots_ocr", { query: "e" }],
    ["get_segment_samples", { segment_id: 7 }],
    ["search_segments", {}],
    ["get_segment_result", { segment_id: 7 }],
    ["get_segment_result", { segment_id: 9 }],
    ["search_ai_image_meta", { query: "lecture" }],
  ] as const)("%s %j", async (name, input) => {
    const out = await run(name, input);
    expect(out.error).toBeUndefined();
    expect(out).toHaveProperty("exclusion_key");
    const model = await toModel(name, out);
    expect(model).toEqual({ type: "json", value: modelVisibleOutput(out) });
    expect(JSON.stringify(model.value)).not.toContain("exclusion_");
  });
});

/*
 * 界面上「交给 AI 的内容」要写这一轮真正发出去的是哪几张截图：toModelOutput 读图时按 toolCallId 记在内存里（toolPayload.ts）。
 * 发给模型的文字和记下的是同一份（imagesModelText），历史重放不记。
 */
describe("get_images 记下这一轮真正发出去的截图", () => {
  const toModelAs = (toolCallId: string, output: unknown) => tools().get_images.toModelOutput({ toolCallId, input: {}, output });

  it("这一轮的调用：记下发出去的 id；发给模型的文字就是按记下的这份写的", async () => {
    const out = await run("get_images", { ids: [1, 2, 3] });
    const model = await toModelAs("rec-current", out);
    const sent = imagesSentFor("rec-current", out);
    expect(sent).toEqual({ ids: [1, 3], skipped: 1, gone: 0, unchecked: false, unsure: false });
    expect(model.value[0].text).toBe(imagesModelText(sent!));
  });

  it("调用之后删了一张：记下的只有还读得出来的那张，gone = 1", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    host.frames = [FRAMES[0], FRAMES[1]];
    await toModelAs("rec-deleted", out);
    expect(imagesSentFor("rec-deleted", out)).toMatchObject({ ids: [1], gone: 1 });
  });

  it("先写的为准：同一个调用再跑一次 toModelOutput（CLI 的 SDK 会再跑一次）不改记下的", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    await toModelAs("rec-first", out);
    host.frames = [FRAMES[0], FRAMES[1]];
    await toModelAs("rec-first", out);
    expect(imagesSentFor("rec-first", out)?.ids).toEqual([1, 3]);
  });

  it("同一个 id 在别的轮次又用了一次（没带 _meta 的 CLI、个别服务商）：按这次调用的结果对得上的为准", async () => {
    const first = await run("get_images", { ids: [1, 3] });
    await toModelAs("rec-reused", first);
    const second = { ...(await run("get_images", { ids: [3] })), duration_ms: Number(first.duration_ms) + 1 };
    await toModelAs("rec-reused", second);
    expect(imagesSentFor("rec-reused", second)?.ids).toEqual([3]);
    // 上一轮那次的结果对不上这条记录：宁可退回「请求发送的」说法，也不写成别的轮次发的
    expect(imagesSentFor("rec-reused", first)).toBeUndefined();
  });

  it("历史重放：只给一句说明，什么都不记", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    await toModelAs("rec-history", { ...out, history_replay: true });
    expect(imagesSentFor("rec-history", { ...out, history_replay: true })).toBeUndefined();
    expect(imagesSentFor("rec-history", out)).toBeUndefined();
  });

  it("报错的结果不记", async () => {
    await toModelAs("rec-error", { error: "boom", duration_ms: 1 });
    expect(imagesSentFor("rec-error", { error: "boom", duration_ms: 1 })).toBeUndefined();
  });

  it("模型明确不能看图：记成 noVision，一张都没发", async () => {
    host.chatModels = [{ id: "fake-model", caps: { vision: false } }];
    const out = await run("get_images", { ids: [1, 3] });
    expect(await toModelAs("rec-novision", out)).toEqual({ type: "text", value: IMAGES_NO_VISION });
    expect(imagesSentFor("rec-novision", out)).toEqual({ ids: [], skipped: 0, gone: 0, unchecked: false, unsure: false, noVision: true });
  });
});

describe("带 OCR 文字的工具", () => {
  const modelText = async (name: string, out: unknown) => JSON.stringify((await toModel(name, out)).value);

  it("get_frame_text：排除网站的帧不发全文，写明跳过；发给模型的结果里没有内部指纹", async () => {
    const out = await run("get_frame_text", { ids: [1, 2, 3] });
    expect(out.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(out.skipped_excluded).toBe(1);
    const sent = await modelText("get_frame_text", out);
    expect(sent).not.toContain("4,812.33");
    expect(sent).toContain("eigenvalues lecture");
    expect(sent).toContain("排除的网站");
    expect(sent).not.toContain("exclusion_key");
  });

  it("search_screenshots_ocr（关键词 / 时间范围两条路）、get_segment_samples：同样筛掉", async () => {
    for (const [name, input] of [
      ["search_screenshots_ocr", { query: "a" }],
      ["search_screenshots_ocr", { query: "a", start_local: "2026-11-12" }],
      ["get_segment_samples", { segment_id: 7 }],
    ] as const) {
      host.frames = FRAMES.map((f) => ({ ...f, ocrText: `${f.ocrText} a` }));
      cached = [];
      const out = await run(name, input);
      expect(out.frames.map((f: any) => f.id)).toEqual([1, 3]);
      expect(out.count).toBe(2);
      expect(out.skipped_excluded).toBe(1);
      expect(cached.map((f) => f.id)).toEqual([1, 3]);
      expect(await modelText(name, out)).not.toContain("4,812.33");
    }
  });

  it("判断读不到：工具报错，不发任何文字", async () => {
    host.ctxFails = true;
    const out = await run("get_frame_text", { ids: [1, 2, 3] });
    expect(out.error).toBe(BROWSER_CHECK_FAILED);
    expect(out.frames).toBeUndefined();
  });

  it("中途加了排除规则：历史里的文字结果重放时按新规则去掉那一帧", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    const out = await run("get_frame_text", { ids: [1, 2, 3] });
    expect(out.frames).toHaveLength(3);

    host.policy = POLICY;
    host.excluded = new Set([2]);
    const sent = (await toModel("get_frame_text", out)).value;
    expect(sent.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(sent.count).toBe(2);
    expect(sent.skipped_excluded).toBe(1);
    expect(JSON.stringify(sent)).not.toContain("4,812.33");

    // 重放时判断读不到：这些帧一律不发，说明无法确认
    host.policy = { ...POLICY, excludedDomains: ["other.example"] };
    host.ctxFails = true;
    const unsure = (await toModel("get_frame_text", out)).value;
    expect(unsure.frames).toEqual([]);
    expect(unsure.unverified_note).toBe(BROWSER_CHECK_FAILED);
  });

  it("中途删了截图又改了规则：删掉的那帧看不出是不是排除的网站，重放时它的文字不发，写明截图已删除", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    const out = await run("get_frame_text", { ids: [1, 2, 3] });
    host.frames = [FRAMES[0], FRAMES[2]];
    host.policy = POLICY;
    const sent = (await toModel("get_frame_text", out)).value;
    expect(sent.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(sent.skipped_deleted).toBe(1);
    expect(sent.deleted_note).toContain("已经删除");
    expect(sent.skipped_excluded).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("4,812.33");
    // get_images：删掉的不去读图
    const images = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    const model = await toModel("get_images", { ...images, frame_ids: [1, 2, 3], exclusion_key: "stale" });
    expect(sentImages()).toEqual([1, 3]);
    expect(model.value.find((p: any) => p.type === "text").text).toContain("已经删除");
  });
});

describe("search_ai_image_meta", () => {
  type MetaItem = { segmentId: number; frameIds: number[]; description: string; fromFile?: string; toFile?: string };
  /** 数据层 ai_search_image_meta 的假返回：frameIds 是范围里现在的样本，fromFile / toFile 是描述写的范围原样 */
  const meta = (items: MetaItem[]) => ({
    totalCount: items.length,
    hasMore: false,
    items: items.map((item) => ({ ...item, startTime: T(14, 0), endTime: T(14, 5), apps: ["chrome.exe"] })),
  });
  /** 一段 v2 结果：逐图描述和 seen_frames（null = 老数据，按样本加引用算） */
  const result = (descriptions: { from_file: string; to_file: string; description: string }[], seen: string[] | null) =>
    JSON.stringify({ v: 2, title: "t", overall_summary: "s", steps: [], frames: [], image_descriptions: descriptions, ...(seen ? { seen_frames: seen } : {}) });

  beforeEach(() => {
    // 加排除规则之前归纳的老数据：样本 1–3 都看过
    host.segments = {
      7: {
        outputText: "x",
        structuredJson: result([
          { from_file: "1", to_file: "1", description: "lecture slides" },
          { from_file: "2", to_file: "3", description: "bank statement page" },
        ], null),
        samples: [1, 2, 3],
      },
    };
  });

  it("涉及排除网站帧的描述整条不发，写明跳过；其余照常", async () => {
    host.imageMeta = meta([
      { segmentId: 7, frameIds: [1], description: "lecture slides", fromFile: "1", toFile: "1" },
      { segmentId: 7, frameIds: [2, 3], description: "bank statement page", fromFile: "2", toFile: "3" },
    ]);
    const out = await run("search_ai_image_meta", { query: "x" });
    expect(out.matches.map((m: any) => m.description)).toEqual(["lecture slides"]);
    expect(out.count).toBe(1);
    expect(out.skipped_excluded).toBe(1);
    expect(out.skipped_descriptions).toBe(1);
    expect(out.skipped_note).toContain("1 条图片描述");
    // UI 缓存只要发给模型、能引用的帧
    expect(cached.map((f) => f.id)).toEqual([1]);
    const sent = JSON.stringify((await toModel("search_ai_image_meta", out)).value);
    expect(sent).not.toContain("bank statement");
    expect(sent).not.toContain("exclusion_check");
  });

  it("中途加了排除规则：历史里的描述重放时按新规则去掉", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    host.imageMeta = meta([
      { segmentId: 7, frameIds: [1], description: "lecture slides", fromFile: "1", toFile: "1" },
      { segmentId: 7, frameIds: [2], description: "bank statement page", fromFile: "2", toFile: "2" },
    ]);
    const out = await run("search_ai_image_meta", { query: "x" });
    expect(out.matches).toHaveLength(2);

    host.policy = POLICY;
    host.excluded = new Set([2]);
    host.invoke.length = 0;
    const sent = (await toModel("search_ai_image_meta", out)).value;
    expect(sent.matches.map((m: any) => m.description)).toEqual(["lecture slides"]);
    expect(sent.skipped_descriptions).toBe(1);
    // 按记下的 id 重筛，不再问这些段现在看过哪些
    expect(host.invoke.some((c) => c.cmd === "ai_segment_frame_refs" || c.cmd === "ai_search_image_meta")).toBe(false);
  });

  it("这段在检索和读截图之间不在了：它的描述当作无法确认，不发", async () => {
    host.imageMeta = meta([{ segmentId: 404, frameIds: [1], description: "lecture slides", fromFile: "1", toFile: "1" }]);
    const out = await run("search_ai_image_meta", { query: "x" });
    expect(out.matches).toEqual([]);
    expect(out.unverified_note).toBe(SEGMENT_UNVERIFIED_NOTE);
  });

  /*
   * 和 get_segment_result 同一个判断：只看这段看过的截图（seen_frames）里落在描述范围内的帧。
   * 场景：bank.example 一直在排除列表里，14:00 这段的样本按时间是 1、2（网银）、3；归纳时 2 被拿掉，只发了 1、3，
   * 模型写了一条 1–3 的描述。描述写的时候没看过 2，不因它扣下；2 也不当可引用的帧给模型。
   */
  it("范围里归纳时就没发给模型的排除网站的样本不算：描述照常发（和 get_segment_result 一致），frame_ids 去掉那一帧", async () => {
    host.segments[8] = {
      outputText: "看网课",
      structuredJson: result([{ from_file: "1", to_file: "3", description: "lecture slides and notes" }], ["1", "3"]),
      samples: [1, 2, 3],
    };
    host.imageMeta = meta([{ segmentId: 8, frameIds: [1, 2, 3], description: "lecture slides and notes", fromFile: "1", toFile: "3" }]);
    const out = await run("search_ai_image_meta", { query: "lecture" });
    expect(out.matches.map((m: any) => [m.description, m.frame_ids])).toEqual([["lecture slides and notes", [1, 3]]]);
    expect(out.skipped_descriptions).toBeUndefined();
    expect(cached.map((f) => f.id)).toEqual([1, 3]);
    const detail = await run("get_segment_result", { segment_id: 8 });
    expect(detail.structured_json).toContain("lecture slides and notes");

    // 规则变过之后重放：照样只看 seen_frames
    const sent = (await toModel("search_ai_image_meta", { ...out, exclusion_key: "stale" })).value;
    expect(sent.matches.map((m: any) => [m.description, m.frame_ids])).toEqual([["lecture slides and notes", [1, 3]]]);
  });

  /*
   * 截图删了以后：删帧会连 segment_samples 和记号一起删。场景：这段看过 1–3（seen_frames），#2 那条描述写的是网银余额；
   * 之后删了浏览器的截图 2（数据层看不出它是不是排除的网站）。get_segment_result 扣下这条描述，search_ai_image_meta 也要扣。
   */
  it("看过的截图有删掉的浏览器截图（无法确认）：涉及它的描述不发，写明截图已删除；和 get_segment_result 一致", async () => {
    host.excluded = new Set();
    host.frames = [FRAMES[0], FRAMES[2]];
    host.segments[9] = {
      outputText: "x",
      structuredJson: result([
        { from_file: "1", to_file: "1", description: "lecture slides" },
        { from_file: "2", to_file: "2", description: "网银账户页，余额 4,812.33" },
      ], ["1", "2", "3"]),
      samples: [1, 3],
    };
    // 2 已经不在样本里：数据层的 covered 退回成 [2]
    host.imageMeta = meta([
      { segmentId: 9, frameIds: [1], description: "lecture slides", fromFile: "1", toFile: "1" },
      { segmentId: 9, frameIds: [2], description: "网银账户页，余额 4,812.33", fromFile: "2", toFile: "2" },
    ]);
    const out = await run("search_ai_image_meta", { query: "" });
    expect(out.matches.map((m: any) => m.description)).toEqual(["lecture slides"]);
    expect(out.skipped_deleted).toBe(1);
    expect(out.deleted_note).toContain("已经删除");
    expect(JSON.stringify((await toModel("search_ai_image_meta", out)).value)).not.toContain("4,812.33");
    const detail = await run("get_segment_result", { segment_id: 9 });
    expect(JSON.stringify(detail)).not.toContain("4,812.33");
  });

  it("删掉的是非浏览器的截图（数据层记下了）：不可能是排除的网站，描述照常发", async () => {
    host.excluded = new Set();
    host.frames = [FRAMES[0], FRAMES[2]];
    host.deletedNonBrowser = new Set([2]);
    host.segments[9] = {
      outputText: "x",
      structuredJson: result([{ from_file: "2", to_file: "2", description: "在编辑器里改 main.rs" }], ["1", "2", "3"]),
      samples: [1, 3],
    };
    host.imageMeta = meta([{ segmentId: 9, frameIds: [2], description: "在编辑器里改 main.rs", fromFile: "2", toFile: "2" }]);
    const out = await run("search_ai_image_meta", { query: "" });
    expect(out.matches.map((m: any) => [m.description, m.frame_ids])).toEqual([["在编辑器里改 main.rs", []]]);
    expect(out.skipped_deleted).toBeUndefined();
  });
});

describe("动态摘要：search_segments / get_segment_result", () => {
  /** 加排除规则之前归纳的一段（老数据，没记 seen_frames）：样本 1–3，2 是网银 */
  const OLD = JSON.stringify({
    v: 2,
    lang: "zh-Hans",
    title: "网银和网课",
    overall_summary: "查看余额 4,812.33，接着看线性代数网课。",
    steps: [
      { from_frame: "1", to_frame: "1", start_ms: T(14, 0), end_ms: T(14, 1), label: "看网课", detail: "", highlight: false },
      { from_frame: "2", to_frame: "2", start_ms: T(14, 1), end_ms: T(14, 2), label: "查看余额 4,812.33", detail: "", highlight: false },
      { from_frame: "3", to_frame: "3", start_ms: T(14, 2), end_ms: T(14, 3), label: "记笔记", detail: "", highlight: false },
    ],
    entities: [{ type: "person", name: "张三" }],
    notes: ["向张三转账 500 元"],
    key_actions: [{ type: "pay", app: "Chrome", ref_image: "2", detail: "向张三转账 500 元" }],
    categories: ["finance", "study"],
    frames: [{ frame: "2", note: "余额页" }, { frame: "1" }],
    image_descriptions: [
      { from_file: "1", to_file: "1", description: "lecture slides" },
      { from_file: "2", to_file: "3", description: "bank statement 4,812.33 and notes" },
    ],
    apps: ["chrome.exe"],
    warnings: [],
  });
  /** 归纳时网银那张已经被拿掉的一段：seen_frames 只有 1、3，摘要没看过网银 */
  const CLEAN = JSON.stringify({ ...JSON.parse(OLD), title: "看网课", overall_summary: "看线性代数网课。", notes: [], key_actions: [], entities: [], steps: [], image_descriptions: [{ from_file: "1", to_file: "3", description: "lecture slides" }], frames: [{ frame: "1" }], seen_frames: ["1", "3"] });
  const item = (id: number, summary: string) => ({ id, startTime: T(14, 0), endTime: T(14, 5), status: "completed", merged: false, apps: ["chrome.exe"], categories: ["study"], summary, sampleCount: 3 });
  const modelJson = async (name: string, out: unknown) => JSON.stringify((await toModel(name, out)).value);

  beforeEach(() => {
    host.segments = {
      7: { outputText: "网银和网课\n查看余额 4,812.33，接着看线性代数网课。", structuredJson: OLD, samples: [1, 2, 3] },
      8: { outputText: "看网课\n看线性代数网课。", structuredJson: CLEAN, samples: [1, 2, 3] },
      9: { outputText: "记笔记", structuredJson: JSON.stringify({ v: 2, title: "记笔记", overall_summary: "", steps: [], frames: [], image_descriptions: [] }), samples: [3] },
    };
    host.segmentItems = [item(7, "网银和网课\n查看余额 4,812.33"), item(8, "看网课\n看线性代数网课。"), item(9, "记笔记")];
  });

  it("get_segment_result：看过排除网站截图写的老摘要，标题、正文、涉及、记下的、敏感操作不发；经过和描述只留不涉及那张图的", async () => {
    const out = await run("get_segment_result", { segment_id: 7 });
    expect(out.summary_withheld).toBe(true);
    expect(out.output_text).toBe("");
    expect(out.skipped_excluded).toBe(1);
    expect(out.skipped_descriptions).toBe(1);
    const s = JSON.parse(out.structured_json);
    expect(s.title).toBeUndefined();
    expect(s.overall_summary).toBeUndefined();
    expect(s.steps.map((x: any) => x.label)).toEqual(["看网课", "记笔记"]);
    expect(s.image_descriptions.map((d: any) => d.description)).toEqual(["lecture slides"]);
    expect(s.frames).toEqual([{ frame: "1" }]);
    const sent = await modelJson("get_segment_result", out);
    for (const secret of ["4,812.33", "张三", "余额", "bank statement", "finance"]) expect(sent).not.toContain(secret);
    expect(sent).toContain("summary_note");
    expect(sent).not.toContain("exclusion_key");
    expect(sent).not.toContain("exclusion_check");
  });

  it("get_segment_result：归纳时已经拿掉了网银那张（seen_frames 里没有）：照常发，内部字段不发", async () => {
    const out = await run("get_segment_result", { segment_id: 8 });
    expect(out.summary_withheld).toBeUndefined();
    expect(out.skipped_excluded).toBeUndefined();
    expect(out.output_text).toContain("看线性代数网课");
    // 只筛这段看过的 1、3；只读 id 和拍摄时间，不读整行帧
    expect(host.invoke.find((c) => c.cmd === "ai_segment_frame_refs")?.args.segmentIds).toEqual([8]);
    expect(host.invoke.find((c) => c.cmd === "segment_browser_context")?.args.frameIds).toEqual([1, 3]);
    expect(host.invoke.some((c) => c.cmd === "segment_samples" || c.cmd === "frames_by_ids")).toBe(false);
    const sent = await modelJson("get_segment_result", out);
    expect(sent).toContain("看线性代数网课");
    expect(sent).not.toContain("seen_frames");
  });

  it("get_segment_result：判断读不到时报错，一个字都不发", async () => {
    host.ctxFails = true;
    const out = await run("get_segment_result", { segment_id: 7 });
    expect(out.error).toBe(BROWSER_CHECK_FAILED);
    expect(out.output_text).toBeUndefined();
  });

  it("search_segments：看过排除网站截图的那段摘要和类别不发（时间、应用照给），其余照常；写明原因", async () => {
    const out = await run("search_segments", {});
    expect(out.segments.map((s: any) => [s.segment_id, s.summary_withheld === true, s.summary ?? null])).toEqual([
      [7, true, null],
      [8, false, "看网课\n看线性代数网课。"],
      [9, false, "记笔记"],
    ]);
    expect(out.segments[0].categories).toBeUndefined();
    expect(out.segments[0].start_local).toBeTruthy();
    expect(out.skipped_segments).toBe(1);
    expect(out.skipped_excluded).toBe(1);
    const sent = await modelJson("search_segments", out);
    expect(sent).not.toContain("4,812.33");
    expect(sent).toContain("summary_note");
    expect(sent).not.toContain("exclusion_check");
  });

  it("search_segments：某一段在检索和读截图之间不在了：那段当作无法确认，不发；读不到截图 id / 判断读不到：报错", async () => {
    host.segmentFails = new Set([9]);
    const out = await run("search_segments", {});
    expect(out.segments[2]).toMatchObject({ segment_id: 9, summary_withheld: true });
    expect(out.unverified_segments).toBe(1);
    expect(out.unverified_note).toBe(SEGMENT_UNVERIFIED_NOTE);
    host.segmentFails = new Set();
    host.refsFails = true;
    expect((await run("search_segments", {})).error).toBe(BROWSER_CHECK_FAILED);
    host.refsFails = false;
    host.ctxFails = true;
    expect((await run("search_segments", {})).error).toBe(BROWSER_CHECK_FAILED);
  });

  it("search_segments：一页只发一条只读 id 的命令（ai_segment_frame_refs），不逐段读结果、不读带 OCR 的整行帧", async () => {
    const out = await run("search_segments", {});
    expect(out.segments).toHaveLength(3);
    expect(host.invoke.map((c) => c.cmd)).toEqual(["ai_search_segments", "ai_segment_frame_refs", "browser_settings", "segment_browser_context"]);
    expect(host.invoke[1].args.segmentIds).toEqual([7, 8, 9]);
    // 三段看过的截图一起筛（同一个时间簇），数据层按 id 自己读帧
    expect(host.invoke[3].args.frameIds).toEqual([1, 2, 3]);
  });

  /*
   * 截图删掉以后：删帧会连 browser_frame_exclusions 里的记号一起删，数据层再也看不出它是不是排除的网站。
   * 场景：14:00 这段有网银（2）和网课（1、3）的截图，加排除规则之前归纳过；之后用户删了网银那几张截图（或者历史过期清理时
   * 只留下收藏的那张）。这段还在，数据层只剩 1、3，都不属于排除的网站——但摘要是看着 2 写的。
   */
  describe("看过的截图有删掉的：无法确认，摘要不发", () => {
    const SEEN = JSON.stringify({ ...JSON.parse(OLD), seen_frames: ["1", "2", "3"] });
    beforeEach(() => {
      host.frames = [FRAMES[0], FRAMES[2]];
      host.excluded = new Set();
      host.segments = {
        10: { outputText: "网银和网课\n查看余额 4,812.33，接着看线性代数网课。", structuredJson: SEEN, samples: [1, 3] },
        11: { outputText: "网银和网课\n查看余额 4,812.33，接着看线性代数网课。", structuredJson: OLD, samples: [1, 3] },
        9: host.segments[9],
      };
      host.segmentItems = [item(10, "网银和网课\n查看余额 4,812.33"), item(11, "网银和网课\n查看余额 4,812.33"), item(9, "记笔记")];
    });

    it("search_segments：seen_frames 里有、数据层已经没有的截图：那段摘要和类别不发，写明截图删了、可以重新归纳；老数据结果里引用到的帧删了也一样", async () => {
      const out = await run("search_segments", {});
      expect(out.segments.map((s: any) => [s.segment_id, s.summary_withheld === true, s.summary ?? null])).toEqual([
        [10, true, null],
        [11, true, null],
        [9, false, "记笔记"],
      ]);
      expect(out.skipped_segments).toBe(2);
      expect(out.unverified_segments).toBe(2);
      expect(out.unverified_note).toBe(SEGMENT_FRAMES_DELETED_NOTE);
      expect(out.skipped_excluded).toBeUndefined();
      expect(out.segments[0].categories).toBeUndefined();
      const sent = await modelJson("search_segments", out);
      for (const secret of ["4,812.33", "网银"]) expect(sent).not.toContain(secret);
      expect(sent).toContain("重新归纳");
    });

    it("get_segment_result：标题、正文不发；经过和逐图描述只留不涉及删掉那张的；写明 skipped_deleted 和原因", async () => {
      const out = await run("get_segment_result", { segment_id: 10 });
      expect(out.summary_withheld).toBe(true);
      expect(out.output_text).toBe("");
      expect(out.skipped_deleted).toBe(1);
      expect(out.unverified_note).toBe(SEGMENT_FRAMES_DELETED_NOTE);
      expect(out.skipped_excluded).toBeUndefined();
      const s = JSON.parse(out.structured_json);
      expect(s.title).toBeUndefined();
      expect(s.steps.map((x: any) => x.label)).toEqual(["看网课", "记笔记"]);
      expect(s.image_descriptions.map((d: any) => d.description)).toEqual(["lecture slides"]);
      expect(s.frames).toEqual([{ frame: "1" }]);
      const sent = await modelJson("get_segment_result", out);
      for (const secret of ["4,812.33", "张三", "余额", "bank statement"]) expect(sent).not.toContain(secret);
    });

    it("历史重放：执行时截图都在（摘要照发），之后删了截图又改了规则：按记下的 id 重筛，删掉的算无法确认，不发", async () => {
      host.frames = FRAMES;
      host.policy = { ...POLICY, excludedDomains: [] };
      host.segments[10] = { ...host.segments[10], samples: [1, 2, 3] };
      const list = await run("search_segments", {});
      const detail = await run("get_segment_result", { segment_id: 10 });
      expect(list.segments[0].summary).toContain("4,812.33");
      expect(detail.output_text).toContain("4,812.33");

      // 删掉网银那张（记号一起删了，数据层认不出它），再加上排除规则
      host.frames = [FRAMES[0], FRAMES[2]];
      host.policy = POLICY;
      const sentList = (await toModel("search_segments", list)).value;
      expect(sentList.segments[0]).toMatchObject({ segment_id: 10, summary_withheld: true });
      expect(sentList.unverified_note).toContain(SEGMENT_FRAMES_DELETED_NOTE);
      expect(JSON.stringify(sentList)).not.toContain("4,812.33");
      const sentDetail = (await toModel("get_segment_result", detail)).value;
      expect(sentDetail).toMatchObject({ summary_withheld: true, output_text: "", skipped_deleted: 1, unverified_note: SEGMENT_FRAMES_DELETED_NOTE });
      expect(JSON.stringify(sentDetail)).not.toContain("4,812.33");
      expect(JSON.stringify(sentDetail)).toContain("lecture slides");
      expect(host.invoke.some((c) => c.cmd === "frames_by_ids")).toBe(false);
    });

    /*
     * 历史过期（保留收藏）、按应用删掉非浏览器应用的截图以后：数据层删的时候记下了它们不是浏览器的帧（deletedNonBrowser），
     * 不可能对上排除的网站，留下来的那段摘要照常发；同一段里删掉的浏览器截图仍按无法确认处理。
     */
    describe("删掉的是非浏览器的截图（数据层记下了）", () => {
      /** 14:00–14:05 全在 VS Code 里：看过 1、4、5，之后 4、5 过期删了，1 是收藏留下来的 */
      const CODE = JSON.stringify({ ...JSON.parse(CLEAN), title: "写代码", overall_summary: "在 VS Code 里改 main.rs。", seen_frames: ["1", "4", "5"], image_descriptions: [{ from_file: "4", to_file: "5", description: "editing main.rs" }] });

      beforeEach(() => {
        host.frames = [FRAMES[0], FRAMES[2]];
        host.deletedNonBrowser = new Set([4, 5]);
        host.segments = {
          20: { outputText: "写代码\n在 VS Code 里改 main.rs。", structuredJson: CODE, samples: [1] },
          // 同样的段，但还看过一张已经删掉的浏览器截图 6（没有记录）
          21: { outputText: "写代码\n在 VS Code 里改 main.rs。", structuredJson: JSON.stringify({ ...JSON.parse(CODE), seen_frames: ["1", "4", "5", "6"] }), samples: [1] },
        };
        host.segmentItems = [item(20, "写代码\n在 VS Code 里改 main.rs。"), item(21, "写代码\n在 VS Code 里改 main.rs。")];
      });

      it("search_segments / get_segment_result：照常发；还看过删掉的浏览器截图的那段照旧扣下", async () => {
        const out = await run("search_segments", {});
        expect(out.segments.map((s: any) => [s.segment_id, s.summary ?? null])).toEqual([
          [20, "写代码\n在 VS Code 里改 main.rs。"],
          [21, null],
        ]);
        expect(out.unverified_segments).toBe(1);
        // 记进结果的筛查 id 不含删掉的非浏览器截图（它们不可能是排除的网站）
        expect(out.exclusion_check["20"]).toEqual([1]);
        const detail = await run("get_segment_result", { segment_id: 20 });
        expect(detail.summary_withheld).toBeUndefined();
        expect(detail.skipped_deleted).toBeUndefined();
        expect(detail.output_text).toContain("main.rs");
        expect(detail.structured_json).toContain("editing main.rs");
        const other = await run("get_segment_result", { segment_id: 21 });
        expect(other).toMatchObject({ summary_withheld: true, skipped_deleted: 1, unverified_note: SEGMENT_FRAMES_DELETED_NOTE });
      });

      it("历史重放：执行时截图都在，之后过期删了又改了规则：删掉的非浏览器截图不算无法确认，照常发", async () => {
        host.frames = [FRAMES[0], frame(4, 3, "fn main"), frame(5, 4, "fn main")];
        host.deletedNonBrowser = new Set();
        host.policy = { ...POLICY, excludedDomains: [] };
        host.segments[20] = { ...host.segments[20], samples: [1, 4, 5] };
        const list = await run("search_segments", {});
        const detail = await run("get_segment_result", { segment_id: 20 });
        expect(list.exclusion_check["20"]).toEqual([1, 4, 5]);

        host.frames = [FRAMES[0]];
        host.deletedNonBrowser = new Set([4, 5]);
        host.segments[20] = { ...host.segments[20], samples: [1] };
        host.policy = POLICY;
        const sentList = (await toModel("search_segments", list)).value;
        expect(sentList.segments[0].summary).toBe("写代码\n在 VS Code 里改 main.rs。");
        const sentDetail = (await toModel("get_segment_result", detail)).value;
        expect(sentDetail.summary_withheld).toBeUndefined();
        expect(sentDetail.output_text).toContain("main.rs");
        // 老的历史结果（没记截图 id）：同样
        const legacy = { tool: "search_segments", count: 1, segments: [{ segment_id: 20, summary: "写代码\n在 VS Code 里改 main.rs。" }] };
        expect((await toModel("search_segments", legacy)).value.segments[0].summary).toBe("写代码\n在 VS Code 里改 main.rs。");
      });

      it("提示里的补救办法写明重新归纳会替换原来的摘要", () => {
        expect(SEGMENT_FRAMES_DELETED_NOTE).toContain("重新归纳");
        expect(SEGMENT_FRAMES_DELETED_NOTE).toContain("替换原来的摘要");
      });
    });

    it("在动态页重新归纳之后（新的 seen_frames 只有还在的截图）：照常发", async () => {
      host.segments[10] = { ...host.segments[10], structuredJson: JSON.stringify({ ...JSON.parse(CLEAN), seen_frames: ["1", "3"] }) };
      host.segmentItems[0] = item(10, "看网课\n看线性代数网课。");
      const out = await run("search_segments", {});
      expect(out.segments[0].summary).toBe("看网课\n看线性代数网课。");
      expect(out.segments[0].summary_withheld).toBeUndefined();
    });
  });

  it("关了接收：照样按网站扣下摘要", async () => {
    host.policy = { ...POLICY, enabled: false };
    const out = await run("search_segments", {});
    expect(out.segments[0].summary_withheld).toBe(true);
  });

  it("中途加了排除规则：历史里的摘要重放时按记下的截图 id 重筛，不再问这些段现在看过哪些", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    const list = await run("search_segments", {});
    const detail = await run("get_segment_result", { segment_id: 7 });
    expect(list.segments.every((s: any) => typeof s.summary === "string")).toBe(true);
    expect(detail.output_text).toContain("4,812.33");

    host.policy = POLICY;
    host.excluded = new Set([2]);
    // 重放前把段 7 重新归纳成干净的：历史里的是旧文字，不能拿新的 seen_frames 放行
    host.segments[7] = { ...host.segments[8] };
    host.invoke.length = 0;
    const sentList = (await toModel("search_segments", list)).value;
    expect(sentList.segments.map((s: any) => s.summary_withheld === true)).toEqual([true, false, false]);
    expect(sentList.skipped_segments).toBe(1);
    expect(JSON.stringify(sentList)).not.toContain("4,812.33");
    const sentDetail = (await toModel("get_segment_result", detail)).value;
    expect(sentDetail.summary_withheld).toBe(true);
    expect(sentDetail.output_text).toBe("");
    expect(JSON.stringify(sentDetail)).not.toContain("4,812.33");
    expect(JSON.stringify(sentDetail)).toContain("lecture slides");
    expect(host.invoke.some((c) => ["ai_segment_result", "segment_samples", "ai_segment_frame_refs", "frames_by_ids"].includes(c.cmd))).toBe(false);
  });

  it("升级前的历史结果（没有指纹、没记截图 id）：按这些段现在的样本筛；段已经不在了就当作无法确认", async () => {
    const legacy = {
      tool: "search_segments",
      count: 2,
      segments: [
        { segment_id: 7, start_local: "x", end_local: "y", merged: false, apps: [], categories: ["finance"], sample_count: 3, summary: "查看余额 4,812.33" },
        { segment_id: 42, start_local: "x", end_local: "y", merged: false, apps: [], categories: [], sample_count: 3, summary: "已经合并掉的一段" },
        { segment_id: 9, start_local: "x", end_local: "y", merged: false, apps: [], categories: [], sample_count: 1, summary: "记笔记" },
      ],
    };
    const sent = (await toModel("search_segments", legacy)).value;
    expect(sent.segments.map((s: any) => s.summary ?? null)).toEqual([null, null, "记笔记"]);
    expect(sent.unverified_segments).toBe(1);
    expect(sent.unverified_note).toBe(SEGMENT_UNVERIFIED_NOTE);
    // 一条只读 id 的命令问完这一页，不逐段读整行样本
    expect(host.invoke.filter((c) => c.cmd === "ai_segment_frame_refs").map((c) => c.args.segmentIds)).toEqual([[7, 42, 9]]);
    expect(host.invoke.some((c) => c.cmd === "segment_samples" || c.cmd === "frames_by_ids")).toBe(false);
    const oldDetail = { tool: "get_segment_result", segment_id: 42, output_text: "已经合并掉的一段", structured_json: "" };
    const sentDetail = (await toModel("get_segment_result", oldDetail)).value;
    expect(sentDetail.output_text).toBe("");
    expect(sentDetail.unverified_note).toBe(SEGMENT_UNVERIFIED_NOTE);
  });
});

describe("历史重放不必每轮问数据层（同一规则下重筛过一次就记住）", () => {
  const dataCalls = () => host.invoke.filter((c) => c.cmd !== "browser_settings" && c.cmd !== "frame_image_base64").map((c) => c.cmd);

  it("升级前的文字结果、图片结果、动态摘要：第一轮重筛，之后每一轮都不再问数据层", async () => {
    host.segments = { 7: { outputText: "x", structuredJson: null, samples: [1, 2, 3] } };
    const history: [string, unknown][] = [
      ["get_frame_text", { tool: "get_frame_text", count: 3, frames: FRAMES.map((f) => ({ id: f.id, excerpt: f.ocrText })) }],
      ["get_images", { tool: "get_images", count: 3, frame_ids: [1, 2, 3], frames: [] }],
      ["search_segments", { tool: "search_segments", count: 1, segments: [{ segment_id: 7, summary: "查看余额 4,812.33" }] }],
      ["get_segment_result", { tool: "get_segment_result", segment_id: 7, output_text: "查看余额 4,812.33", structured_json: "" }],
    ];
    const replay = async () => {
      const out: string[] = [];
      for (const [name, output] of history) out.push(JSON.stringify((await toModel(name, output)).value));
      return out;
    };
    const first = await replay();
    expect(dataCalls().length).toBeGreaterThan(0);
    for (const text of first) expect(text).not.toContain("4,812.33");
    for (let turn = 0; turn < 3; turn += 1) {
      host.invoke.length = 0;
      expect(await replay()).toEqual(first);
      // 不再筛；只有 get_images 读图前现查那几帧还在不在（只读 id）
      expect(dataCalls()).toEqual(["ai_frame_times"]);
      expect(host.invoke.find((c) => c.cmd === "ai_frame_times")?.args.ids).toEqual([1, 3]);
    }
    expect(sentImages().every((id) => id !== 2)).toBe(true);
  });

  it("结果里的指纹就是现在的：一条数据命令都不发", async () => {
    const out = await run("get_frame_text", { ids: [1, 3] });
    expect(out.exclusion_key).toBe(exclusionKey(POLICY));
    host.invoke.length = 0;
    await toModel("get_frame_text", out);
    expect(dataCalls()).toEqual([]);
  });
});

describe("本地 CLI 对话经工具桥拿到的工具结果（cliTools.ts executeTool → toBridgeResult）", () => {
  /** 和 cliModel 一样按名字执行：白名单是这一轮给 CLI 的工具 */
  const viaBridge = async (name: string, input: unknown) => {
    const all = tools();
    const r = await executeTool(all, name, input, { toolCallId: "t", allowed: new Set(cliToolNames(all, { canSee: undefined, actionTools: true })) });
    return { r, sent: JSON.stringify(toBridgeResult(r)) };
  };
  /** CLI 拿到的 JSON 结果里的帧 id */
  const sentIds = (r: Awaited<ReturnType<typeof viaBridge>>["r"]) => {
    const text = toBridgeResult(r).content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
    return (JSON.parse(text).frames as { id: number }[]).map((f) => f.id);
  };

  it("排除网站的帧的 OCR 不发给 CLI，写明跳过；UI 缓存只拿到能发的帧；界面的原始结果留着筛查指纹", async () => {
    const { r, sent } = await viaBridge("search_screenshots_ocr", { query: "e" });
    expect(r.ok).toBe(true);
    expect(sentIds(r)).toEqual([1, 3]);
    expect(sent).not.toContain("4,812.33");
    expect(sent).toContain("有 1 帧来自「设置 › 浏览器」里排除的网站，已跳过");
    // exclusion_key 只给重放用：CLI 拿到的没有，界面的 tool part（原始结果）有
    expect(sent).not.toContain("exclusion_key");
    expect(r.ok && (r.output as any).exclusion_key).toBe(exclusionKey(POLICY));
    expect(cached.map((f) => f.id).sort()).toEqual([1, 3]);
  });

  it("按时间范围找（frames_in_range）时同样筛", async () => {
    const { r, sent } = await viaBridge("search_screenshots_ocr", { query: "e", start_local: "2026-11-12", end_local: "2026-11-12" });
    expect(host.invoke.some((c) => c.cmd === "frames_in_range")).toBe(true);
    expect(sentIds(r)).toEqual([1, 3]);
    expect(sent).not.toContain("4,812.33");
  });

  it("判断读不到：一个片段都不发给 CLI，说明原因；UI 缓存什么都没拿到", async () => {
    host.ctxFails = true;
    const { r, sent } = await viaBridge("search_screenshots_ocr", { query: "e" });
    expect(sent).toContain(BROWSER_CHECK_FAILED);
    expect(sent).not.toContain("eigenvalues lecture");
    expect(sent).not.toContain("4,812.33");
    expect(r.ok && (r.output as any).error).toBe(BROWSER_CHECK_FAILED);
    expect(cached).toEqual([]);
  });

  it("get_images：排除网站的截图不读、不发给 CLI，能发的截图成为图片项", async () => {
    const { r, sent } = await viaBridge("get_images", { ids: [1, 2, 3] });
    expect(sentImages()).not.toContain(2);
    const content = toBridgeResult(r).content;
    expect(content.filter((c) => c.type === "image")).toEqual([
      { type: "image", data: "img-1", mimeType: "image/jpeg" },
      { type: "image", data: "img-3", mimeType: "image/jpeg" },
    ]);
    expect(sent).not.toContain("img-2");
  });
});

describe("提示词", () => {
  it("告诉模型 skipped_excluded 的含义：如实说明、不猜、不换工具去取", () => {
    const instructions = String((agent() as any).settings.instructions);
    expect(instructions).toContain("skipped_excluded");
    expect(instructions).toContain("不要换别的工具去取");
  });
});
