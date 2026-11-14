/**
 * 整条合并链路（判定 → 纯文字合并总结 → apply_merge）用假的提供商跑一遍：不调任何真实模型。
 * - 判定看图（≤16 张），合并总结**不发图片**（C1）；
 * - 落库的是 v2：originals 展平、没有原始事件标记、逐图描述继承、敏感操作并集（C2）；
 * - 合并总结调用失败时用原始事件兜底，内容一个字不丢（C4）；
 * - CLI 的纯文字调用不加读图说明、不附图、不放开目录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  invoke: [] as { cmd: string; args: Record<string, unknown> }[],
  stream: [] as { prompt: string; images: number }[],
  pairs: [] as unknown[],
  summaryFails: false,
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.invoke.push({ cmd, args });
    switch (cmd) {
      case "dynamics_settings":
        return {};
      case "merge_prev_candidate":
        return calls.pairs.shift() ?? null;
      case "frame_image_base64":
        return "aGVsbG8=";
      case "apply_merge":
        return {
          id: args.segmentId,
          startTime: 0,
          endTime: 0,
          status: "completed",
          error: null,
          result: { aiProvider: "fake", aiModel: "fake-model", outputText: args.outputText, structuredJson: args.structuredJson, categories: args.categories },
          samples: [],
          samplesTotal: 0,
          merged: true,
          mergeAttempted: true,
          mergePrevId: args.prevSegmentId,
          mergeDecisionReason: null,
          mergeForced: false,
        };
      case "cli_generate_json":
        return { output: JSON.stringify({ title: "x", overall_summary: "y", steps: [], notes: [], categories: [], frames: [] }), usage: null };
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

vi.mock("../i18n", () => ({ currentLang: () => "zh" }));

vi.mock("./provider", () => ({
  resolveContext: () => ({ entry: { id: "fake", name: "fake", provider: "fake-provider", baseUrl: "" }, model: "fake-model", inputPricePerMillion: 0, outputPricePerMillion: 0 }),
  isCliProviderType: () => false,
  isContextConfigured: () => true,
  buildModel: () => ({}),
}));

vi.mock("ai", async (importOriginal) => {
  const real = await importOriginal<typeof import("ai")>();
  return {
    ...real,
    streamObject: vi.fn((opts: { schema: { validate?: (v: unknown) => unknown }; messages: { content: { type: string; text?: string }[] }[] }) => {
      const content = opts.messages[0].content;
      const prompt = content.find((c) => c.type === "text")?.text ?? "";
      calls.stream.push({ prompt, images: content.filter((c) => c.type === "image").length });
      const isDecision = prompt.includes("是否属于同一件事");
      if (!isDecision && calls.summaryFails) throw new Error("provider down");
      const value = isDecision
        ? { reason: "都在玩同一个游戏", same_event: true, primary_activity: "gaming" }
        : {
            title: "玩《艾尔登法环》：挑战大树守卫",
            overall_summary: "在宁姆格福反复挑战大树守卫，最后一次打掉一半血。",
            steps: [{ from_step: "1.1", to_step: "2", label: "挑战大树守卫", detail: "", highlight: true }],
            // 故意少写 notes / categories / frames：校验要宽松，不能因此整段失败
          };
      const validated = Promise.resolve(opts.schema.validate?.(value)).then((r) => {
        const res = r as { success: boolean; value?: unknown; error?: Error } | undefined;
        if (res && !res.success) throw res.error;
        return res?.value ?? value;
      });
      return {
        partialObjectStream: (async function* () {
          yield isDecision ? { reason: "都在" } : { title: "玩《艾尔登法环》" };
          yield value;
        })(),
        object: validated,
        usage: Promise.resolve({}),
        providerMetadata: Promise.resolve(undefined),
      };
    }),
  };
});

import { tryMergeBackward, sourceEventCount } from "./merge";
import { runViaCli } from "./cliSegments";
import { readV2 } from "./segmentResult";
import { z } from "zod";
import type { SegmentRow } from "./segments";
import type { FrameRow } from "../types";
import type { AiSettings } from "./provider";

const T = (h: number, m: number) => new Date(2026, 10, 12, h, m).getTime();
const appName = (id: string | null) => (id === "steam" ? "Steam" : (id ?? "?"));
const frames = (from: number, n: number, at: number): FrameRow[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, capturedAt: at + i * 20_000, absPath: `/f/${from + i}.webp`, appId: "steam" }) as FrameRow);

const v2 = (id: number, m: number, label: string, ka: unknown[] = []): SegmentRow => ({
  id,
  startTime: T(20, m),
  endTime: T(20, m + 5),
  status: "completed",
  error: null,
  result: {
    aiProvider: "fake",
    aiModel: "fake-model",
    outputText: `玩《艾尔登法环》\n${label}`,
    structuredJson: JSON.stringify({
      v: 2,
      lang: "zh-Hans",
      title: "玩《艾尔登法环》",
      overall_summary: label,
      steps: [{ from_frame: String(id * 100), to_frame: String(id * 100 + 1), start_ms: T(20, m), end_ms: T(20, m + 5), label, detail: "", highlight: false }],
      entities: [{ type: "game", name: "ELDEN RING" }],
      notes: [`${label}的记录`],
      key_actions: ka,
      categories: ["gaming"],
      frames: [{ frame: String(id * 100) }],
      image_descriptions: [{ from_file: String(id * 100), to_file: String(id * 100 + 1), description: `画面 ${id}`, keywords: ["游戏"] }],
      apps: ["Steam"],
      warnings: [],
    }),
    categories: '["gaming"]',
  },
  samples: frames(id * 100, 15, T(20, m)),
  samplesTotal: 15,
  merged: false,
  mergeAttempted: false,
  mergePrevId: null,
  mergeDecisionReason: null,
  mergeForced: false,
});

const settings = { promptAddons: {} } as unknown as AiSettings;

beforeEach(() => {
  calls.invoke = [];
  calls.stream = [];
  calls.pairs = [];
  calls.summaryFails = false;
});
afterEach(() => vi.clearAllMocks());

describe("tryMergeBackward（假的提供商）", () => {
  it("判定看图，合并总结纯文字；落库的是 v2，原始事件全部保留（C1 / C2）", async () => {
    const prev = v2(1, 0, "第一次挑战", [{ type: "download", app: "Steam", ref_ms: T(20, 1), detail: "下载更新" }]);
    const cur = v2(2, 5, "第二次挑战", [{ type: "share", app: "Steam", ref_ms: T(20, 7), detail: "分享截图" }]);
    calls.pairs = [{ prev, cur }];
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");

    expect(calls.stream).toHaveLength(2);
    expect(calls.stream[0].images).toBe(16);
    expect(calls.stream[0].prompt).toContain("reason 用「简体中文」写一句话");
    expect(calls.stream[1].images).toBe(0);
    expect(calls.stream[1].prompt).toContain("1.1 20:00–20:05 第一次挑战");

    const apply = calls.invoke.find((c) => c.cmd === "apply_merge")!;
    const s = readV2(apply.args.structuredJson as string)!;
    expect(s.originals).toHaveLength(2);
    expect(s.merge).toEqual({ source: "text" });
    expect(s.steps[0]).toMatchObject({ start_ms: T(20, 0), end_ms: T(20, 10), label: "挑战大树守卫", highlight: true });
    expect(s.key_actions.map((a) => a.type)).toEqual(["download", "share"]);
    expect(s.image_descriptions).toHaveLength(2);
    // 模型没写 notes / frames：各段的并集、最长那段的封面
    expect(s.notes).toEqual(["第一次挑战的记录", "第二次挑战的记录"]);
    expect(s.frames.length).toBe(1);
    expect(apply.args.outputText).toBe("玩《艾尔登法环》：挑战大树守卫\n在宁姆格福反复挑战大树守卫，最后一次打掉一半血。");
    expect(String(apply.args.structuredJson)).not.toContain("<!--sm:original-->");
    expect(sourceEventCount((r as { seg: SegmentRow }).seg)).toBe(2);
    expect(calls.invoke.some((c) => c.cmd === "update_merge_decision" && c.args.reason === "都在玩同一个游戏")).toBe(true);
  });

  it("合并总结调用失败：判定已经说是同一件事，用原始事件兜底合并（C4）", async () => {
    calls.summaryFails = true;
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");
    const s = readV2(calls.invoke.find((c) => c.cmd === "apply_merge")!.args.structuredJson as string)!;
    expect(s.merge).toEqual({ source: "fallback" });
    expect(s.overall_summary).toBe("第一次挑战\n\n第二次挑战");
    expect(s.steps.map((x) => x.label)).toEqual(["第一次挑战", "第二次挑战"]);
  });
});

describe("runViaCli：纯文字调用", () => {
  it("没有图时不加读图说明、不附图、不放开目录", async () => {
    const schema = z.object({ title: z.string(), overall_summary: z.string() });
    await runViaCli({ id: "c", name: "c", provider: "claude-cli", baseUrl: "claude" } as never, "", "只依据文字合写", [], schema, undefined, undefined, "zh");
    const call = calls.invoke.find((c) => c.cmd === "cli_generate_json")!;
    const args = call.args.args as { prompt: string; images: string[]; addDir: string; maxTurns: number };
    expect(args.prompt).toBe("只依据文字合写");
    expect(args.images).toEqual([]);
    expect(args.addDir).toBe("");
    expect(args.maxTurns).toBe(6);
  });
});
