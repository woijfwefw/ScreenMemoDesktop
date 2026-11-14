/**
 * AI 对话的工具 + 「设置 › 浏览器」里排除的网站：用假的数据层跑真实的工具 execute / toModelOutput，不调任何模型。
 * - get_images 不读、不发排除网站的截图；get_frame_text、搜索 OCR、事件样本不发它们的文字；逐图描述涉及它们的整条不发；
 * - 结果里写明跳过了几帧、原因是排除的网站；UI 缓存（onFrames）也只拿到能发的帧；
 * - 判断读不到：工具报错，一张图、一个字都不发；
 * - 关了接收：和归纳一样不按网站排除；
 * - 中途加了排除规则：历史里的工具结果在下一轮重放时按新规则再筛（AI SDK 每轮都会对历史结果调 toModelOutput）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  policy: null as unknown,
  ctxFails: false,
  excluded: new Set<number>(),
  frames: [] as Record<string, unknown>[],
  imageMeta: null as unknown,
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
      case "frame_image_base64":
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
    resolveContext: () => ({ entry: { id: "fake", name: "fake", provider: "fake-provider", baseUrl: "" }, model: "fake-model", inputPricePerMillion: 0, outputPricePerMillion: 0 }),
    isCliProviderType: () => false,
    isContextConfigured: () => true,
    buildModel: () => ({}),
  };
});

import { buildChatAgent } from "./agent";
import { buildMemoryContext } from "./cliModel";
import { BROWSER_CHECK_FAILED } from "./browserExclusion";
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
  host.invoke.length = 0;
  cached = [];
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

  it("关了接收：不按网站排除", async () => {
    host.policy = { ...POLICY, enabled: false };
    const out = await run("get_images", { ids: [1, 2, 3] });
    expect(out.frame_ids).toEqual([1, 2, 3]);
    expect(out.skipped_excluded).toBeUndefined();
    await toModel("get_images", out);
    expect(sentImages()).toEqual([1, 2, 3]);
    expect(host.invoke.some((c) => c.cmd === "segment_browser_context")).toBe(false);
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

  it("规则没变：重放时不再问数据层", async () => {
    const out = await run("get_images", { ids: [1, 3] });
    host.invoke.length = 0;
    await toModel("get_images", out);
    expect(host.invoke.map((c) => c.cmd)).toEqual(["browser_settings", "frame_image_base64", "frame_image_base64"]);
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
});

describe("search_ai_image_meta", () => {
  const meta = (items: { segmentId: number; frameIds: number[]; description: string }[]) => ({
    totalCount: items.length,
    hasMore: false,
    items: items.map((item) => ({ ...item, startTime: T(14, 0), endTime: T(14, 5), apps: ["chrome.exe"] })),
  });

  it("涉及排除网站帧的描述整条不发，写明跳过；其余照常", async () => {
    host.imageMeta = meta([
      { segmentId: 7, frameIds: [1], description: "lecture slides" },
      { segmentId: 7, frameIds: [2, 3], description: "bank statement page" },
    ]);
    const out = await run("search_ai_image_meta", { query: "x" });
    expect(out.matches.map((m: any) => m.description)).toEqual(["lecture slides"]);
    expect(out.count).toBe(1);
    expect(out.skipped_excluded).toBe(1);
    expect(out.skipped_descriptions).toBe(1);
    expect(out.skipped_note).toContain("1 条图片描述");
    expect(cached.map((f) => f.id)).toEqual([1, 3]);
    expect(JSON.stringify((await toModel("search_ai_image_meta", out)).value)).not.toContain("bank statement");
  });

  it("中途加了排除规则：历史里的描述重放时按新规则去掉", async () => {
    host.policy = { ...POLICY, excludedDomains: [] };
    host.excluded = new Set();
    host.imageMeta = meta([
      { segmentId: 7, frameIds: [1], description: "lecture slides" },
      { segmentId: 7, frameIds: [2], description: "bank statement page" },
    ]);
    const out = await run("search_ai_image_meta", { query: "x" });
    expect(out.matches).toHaveLength(2);

    host.policy = POLICY;
    host.excluded = new Set([2]);
    const sent = (await toModel("search_ai_image_meta", out)).value;
    expect(sent.matches.map((m: any) => m.description)).toEqual(["lecture slides"]);
    expect(sent.skipped_descriptions).toBe(1);
  });
});

describe("本地 CLI 对话的检索上下文", () => {
  it("排除网站的帧不进上下文，写明跳过；UI 缓存只拿到能发的帧", async () => {
    const context = await buildMemoryContext("eigenvalues balance", (id) => id ?? "?", (frames) => cached.push(...frames));
    expect(context).toContain("[frame: 1]");
    expect(context).toContain("[frame: 3]");
    expect(context).not.toContain("[frame: 2]");
    expect(context).not.toContain("4,812.33");
    expect(context).toContain("有 1 帧来自「设置 › 浏览器」里排除的网站，已跳过");
    expect(cached.map((f) => f.id).sort()).toEqual([1, 3]);
  });

  it("没检索到、补最近的帧时同样筛", async () => {
    const { invoke } = await import("../platform");
    vi.mocked(invoke).mockImplementationOnce(async () => []); // 唯一的关键词 search_frames 没结果
    const context = await buildMemoryContext("最近", (id) => id ?? "?");
    expect(host.invoke.some((c) => c.cmd === "frames_in_range")).toBe(true);
    expect(context).toContain("[frame: 1]");
    expect(context).not.toContain("4,812.33");
  });

  it("判断读不到：一个片段都不带，说明原因", async () => {
    host.ctxFails = true;
    const context = await buildMemoryContext("eigenvalues", (id) => id ?? "?", (frames) => cached.push(...frames));
    expect(context).toBe(`（${BROWSER_CHECK_FAILED}）`);
    expect(context).not.toContain("eigenvalues lecture");
    expect(cached).toEqual([]);
  });
});

describe("提示词", () => {
  it("告诉模型 skipped_excluded 的含义：如实说明、不猜、不换工具去取", () => {
    const instructions = String((agent() as any).settings.instructions);
    expect(instructions).toContain("skipped_excluded");
    expect(instructions).toContain("不要换别的工具去取");
  });
});
