/**
 * 整条合并链路（判定 → 纯文字合并总结 → apply_merge）用假的提供商跑一遍：不调任何真实模型。
 * - 判定看图（≤16 张），合并总结**不发图片**（C1）；
 * - 落库的是 v2：originals 展平、没有原始事件标记、逐图描述继承、敏感操作并集（C2）；
 * - 合并总结调用失败时用原始事件兜底，内容一个字不丢（C4）；
 * - 「设置 › 浏览器」里排除的网站：判定的图先拿掉；两边已有的文字看过现在不能发的截图时，按 AI 对话同一条规则扣下
 *   （数据层 ai_segment_frame_refs 的假实现按 desktop/data/aiFrames.ts 的形状回答）；
 * - CLI 的纯文字调用不加读图说明、不附图、不放开目录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  invoke: [] as { cmd: string; args: Record<string, unknown> }[],
  stream: [] as { prompt: string; images: number }[],
  pairs: [] as unknown[],
  summaryFails: false,
  /** browser_settings 的返回；null = 旧版主进程（命令不存在） */
  browserPolicy: null as unknown,
  /** segment_browser_context 的返回（或者按参数算的函数）；null = 命令不存在 */
  browserCtx: null as unknown,
  /** 数据层里的段（ai_segment_frame_refs 按它回答）：merge_prev_candidate 给出、apply_merge 写回时记下 */
  rows: new Map<number, { id: number; result: { structuredJson: string | null } | null; samples: { id: number; capturedAt: number }[] }>(),
  /** 数据层已经没有的帧（截图删了） */
  deleted: new Set<number>(),
  /** 其中删的时候记下了不是浏览器的 */
  deletedNonBrowser: new Set<number>(),
  /** ai_segment_frame_refs 失败（数据 worker 出错） */
  refsFail: false,
  /** 判定那次调用之后要做的事（模拟判定的几十秒里用户改了排除规则） */
  afterDecision: null as null | (() => void),
}));

/** desktop/data/aiFrames.ts ai_segment_frame_refs 的假实现：seen_frames 原样、现在的样本、v2 结果里引用到的帧 */
const dataLayer = vi.hoisted(() => {
  const refIds = (o: any): number[] => {
    const out = new Set<number>();
    const add = (v: unknown) => {
      const n = Number(v);
      if (Number.isSafeInteger(n) && n > 0 && /^\d+$/.test(String(v).trim())) out.add(n);
    };
    const scan = (part: any) => {
      for (const s of part?.steps ?? []) (add(s.from_frame), add(s.to_frame));
      for (const a of part?.key_actions ?? []) add(a.ref_image);
      for (const f of part?.frames ?? []) add(f.frame);
      for (const d of part?.image_descriptions ?? []) (add(d.from_file), add(d.to_file));
    };
    scan(o);
    for (const orig of o?.originals ?? []) scan(orig);
    return [...out];
  };
  return {
    frameRefs(segmentIds: number[]) {
      const segments = segmentIds.flatMap((id) => {
        const row = calls.rows.get(id);
        if (!row) return [];
        let o: any = null;
        try {
          o = JSON.parse(row.result?.structuredJson ?? "");
        } catch {
          o = null;
        }
        const v2 = o && o.v === 2 ? o : null;
        return [{ segmentId: id, seenFrames: Array.isArray(v2?.seen_frames) ? v2.seen_frames : null, sampleIds: row.samples.map((f) => f.id), refIds: v2 ? refIds(v2) : [] }];
      });
      const at = new Map([...calls.rows.values()].flatMap((r) => r.samples.map((f) => [f.id, f.capturedAt] as const)));
      const wanted = new Set(segments.flatMap((s) => [...(s.seenFrames ?? []).map(Number), ...s.sampleIds, ...s.refIds]));
      return {
        segments,
        frames: [...wanted].filter((id) => !calls.deleted.has(id)).map((id) => ({ id, capturedAt: at.get(id) ?? 0 })),
        deletedNonBrowser: [...wanted].filter((id) => calls.deleted.has(id) && calls.deletedNonBrowser.has(id)),
      };
    },
  };
});

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.invoke.push({ cmd, args });
    switch (cmd) {
      case "dynamics_settings":
        return {};
      case "merge_prev_candidate": {
        const pair = (calls.pairs.shift() ?? null) as { prev: any; cur: any } | null;
        if (pair) for (const row of [pair.prev, pair.cur]) calls.rows.set(row.id, row);
        return pair;
      }
      case "frame_image_base64":
        return "aGVsbG8=";
      case "browser_settings":
        if (calls.browserPolicy === null) throw new Error("unknown command browser_settings");
        return calls.browserPolicy;
      case "segment_browser_context":
        if (calls.browserCtx === null) throw new Error("unknown command segment_browser_context");
        return typeof calls.browserCtx === "function" ? calls.browserCtx(args) : calls.browserCtx;
      case "ai_segment_frame_refs":
        if (calls.refsFail) throw new Error("data worker failed");
        return dataLayer.frameRefs(args.segmentIds as number[]);
      case "apply_merge": {
        const prev = calls.rows.get(args.prevSegmentId as number);
        const cur = calls.rows.get(args.segmentId as number);
        const merged = {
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
        calls.rows.delete(args.prevSegmentId as number);
        calls.rows.set(args.segmentId as number, { ...merged, samples: [...(prev?.samples ?? []), ...(cur?.samples ?? [])] } as never);
        return merged;
      }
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
      if (isDecision) calls.afterDecision?.();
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

import { MERGE_ALL_EXCLUDED, MERGE_SIDE_WITHHELD, TEXT_WITHHELD_WARNING, tryMergeBackward, sourceEventCount } from "./merge";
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

const v2 = (id: number, m: number, label: string, ka: unknown[] = [], title = "玩《艾尔登法环》"): SegmentRow => ({
  id,
  startTime: T(20, m),
  endTime: T(20, m + 5),
  status: "completed",
  error: null,
  result: {
    aiProvider: "fake",
    aiModel: "fake-model",
    outputText: `${title}\n${label}`,
    structuredJson: JSON.stringify({
      v: 2,
      lang: "zh-Hans",
      title,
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

/** structured_json 里改几项（比如记下写这段文字时看过的截图 seen_frames） */
const withJson = (seg: SegmentRow, extra: Record<string, unknown>): SegmentRow => ({
  ...seg,
  result: { ...seg.result!, structuredJson: JSON.stringify({ ...JSON.parse(seg.result!.structuredJson!), ...extra }) },
});
const withSeen = (seg: SegmentRow, seen: number[]): SegmentRow => withJson(seg, { seen_frames: seen.map(String) });
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

const settings = { promptAddons: {} } as unknown as AiSettings;
/** 数据层 segment_browser_context 的真实形状：排除的帧不在 pages 里，只在 excludedFrameIds 里 */
const ctxExcluding = (ids: number[]) => ({ pages: [], searches: [], downloads: [], excludedFrameIds: ids });
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"], recordSearch: true, recordDownloads: false };
const sentImages = () => calls.invoke.filter((c) => c.cmd === "frame_image_base64").map((c) => c.args.id as number);
const applied = () => calls.invoke.find((c) => c.cmd === "apply_merge");
const appliedV2 = () => readV2(applied()!.args.structuredJson as string)!;
const sentText = () => calls.stream.map((s) => s.prompt).join("\n");

beforeEach(() => {
  calls.invoke = [];
  calls.stream = [];
  calls.pairs = [];
  calls.summaryFails = false;
  calls.browserPolicy = null;
  calls.browserCtx = ctxExcluding([]);
  calls.rows = new Map();
  calls.deleted = new Set();
  calls.deletedNonBrowser = new Set();
  calls.refsFail = false;
  calls.afterDecision = null;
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

    const s = appliedV2();
    expect(s.originals).toHaveLength(2);
    expect(s.merge).toEqual({ source: "text" });
    expect(s.warnings).not.toContain(TEXT_WITHHELD_WARNING);
    expect(s.steps[0]).toMatchObject({ start_ms: T(20, 0), end_ms: T(20, 10), label: "挑战大树守卫", highlight: true });
    expect(s.key_actions.map((a) => a.type)).toEqual(["download", "share"]);
    expect(s.image_descriptions).toHaveLength(2);
    // 模型没写 notes / frames：各段的并集、最长那段的封面
    expect(s.notes).toEqual(["第一次挑战的记录", "第二次挑战的记录"]);
    expect(s.frames.length).toBe(1);
    expect(applied()!.args.outputText).toBe("玩《艾尔登法环》：挑战大树守卫\n在宁姆格福反复挑战大树守卫，最后一次打掉一半血。");
    expect(String(applied()!.args.structuredJson)).not.toContain("<!--sm:original-->");
    expect(sourceEventCount((r as { seg: SegmentRow }).seg)).toBe(2);
    expect(calls.invoke.some((c) => c.cmd === "update_merge_decision" && c.args.reason === "都在玩同一个游戏")).toBe(true);
  });

  it("两边都记了写文字时看过的截图：合并后记并集；有一边是老数据（没记）就不写，AI 对话按全部样本判断", async () => {
    const prev = withSeen(v2(1, 0, "第一次挑战"), [100, 101]);
    const cur = withSeen(v2(2, 5, "第二次挑战"), [200, 201, 101]);
    calls.pairs = [{ prev, cur }];
    await tryMergeBackward(settings, cur, appName);
    const merged = JSON.parse(applied()!.args.structuredJson as string);
    expect([...merged.seen_frames].sort()).toEqual(["100", "101", "200", "201"]);

    calls.invoke = [];
    calls.stream = [];
    const old = v2(3, 0, "老数据");
    const cur2 = withSeen(v2(4, 5, "新数据"), [400]);
    calls.pairs = [{ prev: old, cur: cur2 }];
    await tryMergeBackward(settings, cur2, appName);
    const merged2 = JSON.parse(applied()!.args.structuredJson as string);
    expect(merged2.seen_frames).toBeUndefined();
  });

  it("合并总结调用失败：判定已经说是同一件事，用原始事件兜底合并（C4）", async () => {
    calls.summaryFails = true;
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");
    const s = appliedV2();
    expect(s.merge).toEqual({ source: "fallback" });
    expect(s.overall_summary).toBe("第一次挑战\n\n第二次挑战");
    expect(s.steps.map((x) => x.label)).toEqual(["第一次挑战", "第二次挑战"]);
  });
});

describe("合并判定：当前被排除的网站的截图不发", () => {
  it("先按两段的整个时间范围拿掉排除网站的帧，再均匀抽图；合并照常进行", async () => {
    // 两边的文字是加了排除规则之后归纳的：那些截图当时就没发给模型，不在 seen_frames 里，文字照常发
    const prev = withSeen(v2(1, 0, "第一次挑战"), range(110, 5));
    const cur = withSeen(v2(2, 5, "第二次挑战"), range(210, 5));
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    // 30 张里 20 张属于排除的网站（每段前 10 张）
    const excluded = [...range(100, 10), ...range(200, 10)];
    calls.browserCtx = ctxExcluding(excluded);
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");

    const ctxCall = calls.invoke.find((c) => c.cmd === "segment_browser_context")!;
    expect(ctxCall.args).toMatchObject({ start: T(20, 0), end: T(20, 10), includeSearches: false, includeDownloads: false });
    expect(ctxCall.args.frameIds).toEqual([...range(100, 15), ...range(200, 15)]);
    // 只读、只发剩下的 10 张
    expect(sentImages()).toEqual([...range(110, 5), ...range(210, 5)]);
    expect(calls.stream[0].images).toBe(10);
    expect(sentImages().some((id) => excluded.includes(id))).toBe(false);
    // 合并总结仍是纯文字，两边的原文照常发
    expect(calls.stream[1].images).toBe(0);
    expect(calls.stream[1].prompt).toContain("1.1 20:00–20:05 第一次挑战");
    expect(appliedV2().merge).toEqual({ source: "text" });
  });

  it("剩下的帧超过 16 张时在剩下的里面均匀抽", async () => {
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    calls.browserCtx = ctxExcluding([101, 103, 105]);
    await tryMergeBackward(settings, cur, appName);
    expect(sentImages()).toHaveLength(16);
    expect(sentImages().some((id) => [101, 103, 105].includes(id))).toBe(false);
  });

  it("两段的截图都属于排除的网站：不调模型、不读图，记下原因", async () => {
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    calls.browserCtx = ctxExcluding([...range(100, 15), ...range(200, 15)]);
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r).toEqual({ kind: "skipped", reason: MERGE_ALL_EXCLUDED });
    expect(calls.stream).toHaveLength(0);
    expect(sentImages()).toEqual([]);
    expect(applied()).toBeUndefined();
    expect(calls.invoke.find((c) => c.cmd === "update_merge_decision")?.args).toMatchObject({ segmentId: 2, prevSegmentId: 1, reason: MERGE_ALL_EXCLUDED });
  });

  it("关了接收：排除网站的截图照样不发（数据层这时仍给 excludedFrameIds）", async () => {
    const prev = withSeen(v2(1, 0, "第一次挑战"), range(110, 5));
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = { ...POLICY, enabled: false };
    calls.browserCtx = ctxExcluding(range(100, 10));
    await tryMergeBackward(settings, cur, appName);
    expect(calls.invoke.find((c) => c.cmd === "segment_browser_context")?.args).toMatchObject({ includeSearches: false, includeDownloads: false });
    expect(calls.stream[0].images).toBe(16);
    expect(sentImages().some((id) => id >= 100 && id < 110)).toBe(false);
  });

  it("强制合并不判定、不发图；合并总结发原文之前照样按排除规则查", async () => {
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    const r = await tryMergeBackward(settings, cur, appName, { forced: true });
    expect(r.kind).toBe("merged");
    expect(sentImages()).toEqual([]);
    expect(calls.stream).toHaveLength(1);
    expect(calls.stream[0].images).toBe(0);
    expect(calls.stream[0].prompt).toContain("用户已确认要合并这些段");

    // 上一段的文字看过现在属于排除网站的截图：合并总结不调模型，在本地用原始事件拼
    calls.invoke = [];
    calls.stream = [];
    calls.pairs = [{ prev: v2(3, 0, "查看余额 4,812.33"), cur: v2(4, 5, "第二次挑战") }];
    calls.browserCtx = ctxExcluding(range(300, 15));
    const r2 = await tryMergeBackward(settings, v2(4, 5, "第二次挑战"), appName, { forced: true });
    expect(r2.kind).toBe("merged");
    expect(calls.stream).toHaveLength(0);
    expect(sentImages()).toEqual([]);
    expect(appliedV2()).toMatchObject({ merge: { source: "fallback" }, overall_summary: "查看余额 4,812.33\n\n第二次挑战" });
    expect(appliedV2().warnings).toContain(TEXT_WITHHELD_WARNING);
  });
});

describe("合并：看着现在被排除的截图写的摘要不发（和 AI 对话的动态摘要同一条规则）", () => {
  /** 14:08 才把 bank.example 加进排除的那一段：经过 1 看着网银页（100..101）写的，经过 2 看着 Steam（110..112） */
  const bankPrev = () =>
    withJson(v2(1, 0, "查看余额 4,812.33，向张三转账 500 元", [], "网银转账"), {
      steps: [
        { from_frame: "100", to_frame: "101", start_ms: T(20, 0), end_ms: T(20, 2), label: "向张三转账 500 元", detail: "", highlight: true },
        { from_frame: "110", to_frame: "112", start_ms: T(20, 3), end_ms: T(20, 5), label: "打开 Steam 商店看新游戏", detail: "", highlight: false },
      ],
      seen_frames: range(100, 15).map(String),
    });
  const SECRETS = ["网银转账", "4,812.33", "张三"];

  it("上一段看过的截图里现在有属于排除网站的：判定只给时间、应用、截图数和不涉及它们的经过；合并总结不调模型，在本地拼", async () => {
    const prev = bankPrev();
    const cur = withSeen(v2(2, 5, "第二次挑战"), range(200, 15));
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    calls.browserCtx = ctxExcluding(range(100, 5));
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");

    // 只调了判定：图里没有排除网站的，文字里没有看着它们写的
    expect(calls.stream).toHaveLength(1);
    expect(calls.stream[0].images).toBe(16);
    expect(sentImages().some((id) => id >= 100 && id < 105)).toBe(false);
    const decision = calls.stream[0].prompt;
    expect(decision).toContain("段A：20:00–20:05（摘要不提供）");
    expect(decision).toContain("  应用：Steam");
    expect(decision).toContain("  截图：15 张");
    expect(decision).toContain("  经过：20:03 打开 Steam 商店看新游戏");
    expect(decision).toContain("段B：20:05–20:10「玩《艾尔登法环》」");
    for (const secret of SECRETS) expect(sentText()).not.toContain(secret);

    // 内容一个字不丢：原文在本地拼进合并结果；seen_frames 仍是并集，AI 对话照样扣下
    const s = appliedV2();
    expect(s.merge).toEqual({ source: "fallback" });
    expect(s.warnings).toContain(TEXT_WITHHELD_WARNING);
    expect(s.overall_summary).toContain("4,812.33");
    expect(s.originals?.map((o) => o.title)).toEqual(["网银转账", "玩《艾尔登法环》"]);
    expect(s.seen_frames).toContain("100");
    expect(calls.invoke.some((c) => c.cmd === "update_merge_decision" && c.args.reason === "都在玩同一个游戏")).toBe(true);
  });

  it("看过的截图删了、删的时候没记下不是浏览器（无法确认）：一样不发；记下了不是浏览器的照常发", async () => {
    const prev = withSeen(v2(1, 0, "第一次挑战", [], "看银行流水"), [...range(100, 15), 99]);
    const cur = withSeen(v2(2, 5, "第二次挑战"), range(200, 15));
    calls.pairs = [{ prev, cur }];
    calls.deleted = new Set([99]);
    await tryMergeBackward(settings, cur, appName);
    expect(calls.stream).toHaveLength(1);
    expect(calls.stream[0].prompt).toContain("段A：20:00–20:05（摘要不提供）");
    expect(sentText()).not.toContain("看银行流水");
    expect(appliedV2().merge).toEqual({ source: "fallback" });

    calls.invoke = [];
    calls.stream = [];
    calls.pairs = [{ prev, cur }];
    calls.deletedNonBrowser = new Set([99]);
    await tryMergeBackward(settings, cur, appName);
    expect(calls.stream).toHaveLength(2);
    expect(calls.stream[0].prompt).toContain("段A：20:00–20:05「看银行流水」");
    expect(calls.stream[1].prompt).toContain("[1] 20:00–20:05「看银行流水」");
    expect(appliedV2().merge).toEqual({ source: "text" });
  });

  it("读不到看过哪些截图：两边都当作不能发，判定只看截图、时间和应用，合并总结在本地拼；合并不因此失败", async () => {
    const prev = v2(1, 0, "第一次挑战");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.refsFail = true;
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r.kind).toBe("merged");
    expect(calls.stream).toHaveLength(1);
    expect(calls.stream[0].images).toBe(16);
    expect(calls.stream[0].prompt).toContain("段A：20:00–20:05（摘要不提供）");
    expect(calls.stream[0].prompt).toContain("段B：20:05–20:10（摘要不提供）");
    expect(sentText()).not.toMatch(/艾尔登法环|第一次挑战|第二次挑战/);
    expect(appliedV2()).toMatchObject({ merge: { source: "fallback" }, overall_summary: "第一次挑战\n\n第二次挑战" });
  });

  it("有一边的截图和文字都发不了：只剩时间和应用，不判定，记下原因", async () => {
    // 上一段没记 seen_frames（老数据）：按全部样本算，它们现在都属于排除的网站
    const prev = v2(1, 0, "查看余额 4,812.33", [], "网银转账");
    const cur = v2(2, 5, "第二次挑战");
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    calls.browserCtx = ctxExcluding(range(100, 15));
    const r = await tryMergeBackward(settings, cur, appName);
    expect(r).toEqual({ kind: "skipped", reason: MERGE_SIDE_WITHHELD });
    expect(calls.stream).toHaveLength(0);
    expect(sentImages()).toEqual([]);
    expect(applied()).toBeUndefined();
    expect(calls.invoke.find((c) => c.cmd === "update_merge_decision")?.args).toMatchObject({ segmentId: 2, prevSegmentId: 1, reason: MERGE_SIDE_WITHHELD });
  });

  it("判定的几十秒里加了排除规则：合并总结发原文之前现查，按新规则不发", async () => {
    const prev = withSeen(v2(1, 0, "查看余额 4,812.33", [], "网银转账"), range(100, 15));
    const cur = withSeen(v2(2, 5, "第二次挑战"), range(200, 15));
    calls.pairs = [{ prev, cur }];
    calls.browserPolicy = POLICY;
    calls.afterDecision = () => {
      calls.browserCtx = ctxExcluding([103]);
    };
    await tryMergeBackward(settings, cur, appName);
    expect(calls.stream).toHaveLength(1);
    // 判定时规则还没加：原文照常给了判定
    expect(calls.stream[0].prompt).toContain("「网银转账」");
    expect(appliedV2().merge).toEqual({ source: "fallback" });
    expect(appliedV2().warnings).toContain(TEXT_WITHHELD_WARNING);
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
