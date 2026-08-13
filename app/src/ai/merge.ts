/**
 * 动态向前合并：把语义上属于同一件事的相邻时间窗收敛成一条更长的动态。
 *
 * 移植自安卓 SegmentSummaryManager.tryCompareAndMergeBackward，保留它的四段式：
 *   找上一事件 → 硬限制预检 → AI 判定 same_event → 生成合并总结并落库 → 继续向前递归。
 *
 * 两条不能动的约定：
 * 1. **原始事件摘要必须保留**。合并会物理删除上一段，它的摘要只剩下当前段正文里
 *    用 `---` 分隔的那几段；丢了就再也找不回来（安卓踩过这个坑，有专门的回归测试）。
 * 2. **判定过程要留痕**。无论合并与否都写 merge_decision_*，否则用户问
 *    「为什么这两条没合并」时没有任何答案。
 */
import { invoke } from "@tauri-apps/api/core";
import { streamObject } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import { buildModel, isCliProviderType, resolveContext, type AiSettings } from "./provider";
import { runViaCli } from "./cliSegments";
import { applyPricing, normalizeSdkUsage, recordAiUsage, type AiCallResult } from "./usage";
import {
  MAX_REQUEST_RETRIES,
  REQUEST_TIMEOUT_MS,
  imageDescriptionSchema,
  normalizeSegmentRefs,
  segmentSchema,
  withTimeout,
  type SegmentRow,
  type SegmentStructured,
} from "./segments";

/** 单次请求送模型的图片硬上限（与归纳一致，对齐安卓 PROVIDER_IMAGE_HARD_LIMIT） */
const IMAGE_HARD_LIMIT = 16;
/** 向前递归的兜底上限：正常情况下跨度限制会先收敛，这里只防状态机意外自噬 */
const MAX_MERGE_ROUNDS = 50;

/** 合并总结不重新生成逐图描述；沿用两段已有结果，减少输出长度并避免丢描述。 */
const mergeSummarySchema = segmentSchema.extend({
  image_descriptions: z.array(imageDescriptionSchema).max(0),
});

export type MergeLimits = {
  mergeEnabled?: boolean | null;
  mergeMaxSpanSec?: number | null;
  mergeMaxGapSec?: number | null;
  mergeMaxImages?: number | null;
  /** 合并后最多保留多少个原始事件；0 表示不限制。 */
  mergeMaxEvents?: number | null;
};

export type MergeOutcome =
  | { kind: "merged"; seg: SegmentRow; rounds: number }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string };

/** 合并链路的进度回调（UI 用它显示"正在判定/正在合并"） */
export type MergeProgress = (stage: string, detail: string, segId: number) => void;

/* ---------------- 摘要拼装：合并后仍要能还原出原始事件 ---------------- */

/**
 * 合并总结与原始事件之间的分隔标记。
 *
 * 安卓用的是 `---`，但那同时是 Markdown 的水平分割线——模型在引言与
 * 第一个小节之间写一条 `---` 是极常见的写法，一旦命中就会被误判成
 * 「这段已经带着原始事件了」，于是上一段的摘要一个字都不写入，
 * 紧接着上一段就被物理删除，永久丢失。
 * 换成 HTML 注释：Markdown 渲染出来什么都没有，模型也不会自己产出。
 */
const ORIGINAL_MARK = "<!--sm:original-->";
const ORIGINAL_SEP = `\n\n${ORIGINAL_MARK}\n\n`;

/** 按原始事件标记拆分：[合并后的总结, 原始事件1, 原始事件2, …] */
export function splitMergedParts(summary: string): string[] {
  const t = summary.trim();
  if (!t || t.toLowerCase() === "null") return [];
  return summary
    .replace(/\r\n?/g, "\n")
    .split(new RegExp(`^[ \\t]*${ORIGINAL_MARK}[ \\t]*$`, "m"))
    .map((p) => p.trim())
    .filter((p) => p && p.toLowerCase() !== "null");
}

function parseStructured(json: string | null | undefined): Partial<SegmentStructured> | null {
  const t = json?.trim();
  if (!t || t.toLowerCase() === "null") return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? (v as Partial<SegmentStructured>) : null;
  } catch {
    return null;
  }
}

/**
 * 安卓端合并策略：合并模型只负责新的整体摘要，图片描述从原事件继承。
 * 上一事件随后会被物理删除，因此这一步也是逐图描述不丢失的最后保障。
 */
export function inheritedImageDescriptions(
  prevStructuredJson: string | null | undefined,
  curStructuredJson: string | null | undefined,
): SegmentStructured["image_descriptions"] {
  const all = [prevStructuredJson, curStructuredJson].flatMap((raw) => {
    const value = parseStructured(raw)?.image_descriptions;
    return Array.isArray(value) ? value : [];
  });
  const seen = new Set<string>();
  return all.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const key = `${item.from_file}\u0000${item.to_file}\u0000${item.description}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return !!item.description?.trim();
  });
}

function overallOf(structuredJson: string | null | undefined, fallbackText: string | null | undefined): string {
  const fromStructured = parseStructured(structuredJson)?.overall_summary?.trim();
  if (fromStructured && fromStructured.toLowerCase() !== "null") return fromStructured;
  const t = fallbackText?.trim();
  return t && t.toLowerCase() !== "null" ? t : "";
}

/**
 * 取一段的「原始事件摘要」列表。
 * 段本身可能已经是合并结果（正文含 `---`），这时第一段是合并后的总结、
 * 后面才是原始事件——只取后面的，否则每合并一次就把总结再嵌套一层。
 */
export function originalPartsOf(outputText: string | null, structuredJson: string | null): string[] {
  const parts = splitMergedParts(overallOf(structuredJson, outputText));
  if (parts.length === 0) return [];
  return parts.length > 1 ? parts.slice(1) : parts;
}

/** 把两段的原始摘要用 `---` 追加到合并总结之后（安卓 attachOriginalSummariesToMergedResult） */
export function attachOriginals(
  mergedText: string,
  mergedStructured: string | null,
  prevOriginals: string[],
  curOriginals: string[],
): { outputText: string; structuredJson: string | null } {
  const originals = [...prevOriginals, ...curOriginals].map((s) => s.trim()).filter(Boolean);
  if (originals.length === 0) return { outputText: mergedText, structuredJson: mergedStructured };

  const mergedObj = parseStructured(mergedStructured);
  const mergedOverall = overallOf(mergedStructured, mergedText);
  const mergedParts = splitMergedParts(mergedOverall);
  // 已经带着原始事件了（重试/重入），再追加会翻倍
  if (mergedParts.length > 1) return { outputText: mergedText, structuredJson: mergedStructured };

  const main = (mergedParts[0] ?? mergedOverall).trim();
  const combined = [main || mergedOverall.trim(), ...originals].join(ORIGINAL_SEP);
  if (mergedObj) {
    return {
      outputText: mergedText,
      structuredJson: JSON.stringify({ ...mergedObj, overall_summary: combined }),
    };
  }
  // structured 缺失时退化到正文里追加，前端照样能拆出原始事件
  const head = mergedText.trim();
  const body = head && head.toLowerCase() !== "null" ? head : main;
  return { outputText: [body, ...originals].join(ORIGINAL_SEP), structuredJson: mergedStructured };
}

const uniqStrings = (a: string[], b: string[]) =>
  [...new Set([...a, ...b].map((s) => s.trim()).filter(Boolean))];

const listOf = (o: Partial<SegmentStructured> | null, key: "apps" | "categories"): string[] =>
  Array.isArray(o?.[key]) ? (o![key] as string[]).map((s) => String(s).trim()).filter(Boolean) : [];

/**
 * 不依赖模型的结构化兜底（安卓 buildTextFirstMergedResult）：
 * 模型返回的 structured 不可用时，直接把两段的结构拼起来，
 * 至少保住 categories / timeline / key_actions 不丢。
 */
export function buildTextFirstMerged(
  prev: { outputText: string | null; structuredJson: string | null },
  cur: { outputText: string | null; structuredJson: string | null },
): { outputText: string; structured: SegmentStructured } {
  const p = parseStructured(prev.structuredJson);
  const c = parseStructured(cur.structuredJson);
  const prevOverall = overallOf(prev.structuredJson, prev.outputText);
  const curOverall = overallOf(cur.structuredJson, cur.outputText);
  // 用普通空行拼接而不是原始事件标记：这份文本是**合并总结本身**（模型没给，
  // 只能拿两段原文顶上）。若用标记，下一轮 originalPartsOf 会把它的第一段
  // 当成「合并总结」丢掉，prev 的摘要就没了——而 prev 那一行已经被删除。
  const overall = [prevOverall, curOverall].filter(Boolean).join("\n\n");
  const arr = <K extends "timeline" | "key_actions">(k: K) => [
    ...(Array.isArray(p?.[k]) ? (p![k] as SegmentStructured[K]) : []),
    ...(Array.isArray(c?.[k]) ? (c![k] as SegmentStructured[K]) : []),
  ];
  return {
    outputText: overall,
    structured: {
      apps: uniqStrings(listOf(p, "apps"), listOf(c, "apps")),
      categories: uniqStrings(listOf(p, "categories"), listOf(c, "categories")),
      timeline: arr("timeline") as SegmentStructured["timeline"],
      key_actions: arr("key_actions") as SegmentStructured["key_actions"],
      image_descriptions: inheritedImageDescriptions(prev.structuredJson, cur.structuredJson),
      overall_summary: overall,
    },
  };
}

/* ---------------- 图片取样 ---------------- */

/** 按时间均匀抽 count 张（安卓 evenPick） */
export function evenPick<T>(list: T[], count: number): T[] {
  if (list.length === 0 || count <= 0) return [];
  if (list.length <= count) return list;
  const step = list.length / count;
  return Array.from({ length: count }, (_, i) => list[Math.min(list.length - 1, Math.floor(i * step))]);
}

/** 两段样本合并去重，按拍摄时间排序（安卓 mergeSamples） */
export function mergeSamples(a: FrameRow[], b: FrameRow[]): FrameRow[] {
  const seen = new Set<number>();
  return [...a, ...b]
    .sort((x, y) => x.capturedAt - y.capturedAt)
    .filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)));
}

const fmtHms = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });

/* ---------------- AI 判定 ---------------- */

const decisionSchema = z.object({
  // reason 先生成，合并判定阶段顶部流水能尽早出现真实响应。
  reason: z.string().describe("一句话判定理由"),
  same_event: z.boolean().describe("两段是否属于同一件事"),
  primary_activity: z.string().describe("watching|reading|browsing|shopping|working|other"),
});
type Decision = z.infer<typeof decisionSchema>;

/** 判定提示词（移植安卓中文版，含"放宽"策略的三条） */
function buildDecisionPrompt(prev: SegmentRow, cur: SegmentRow): string {
  const gapMin = cur.startTime >= prev.endTime ? Math.floor((cur.startTime - prev.endTime) / 60000) : 0;
  return [
    "请判断两段时间是否属于同一用户事件：",
    "注意：只根据画面语义与行为，不做 OCR 逐字比对；更关注是否为同一持续活动。",
    "合并判定策略（放宽）：",
    "- 若两段主要应用相同，或同属「视频观看/文章阅读/信息流浏览/社交浏览/购物浏览/办公操作」等同类行为，即使内容不同也视为同一事件；",
    "- 时间间隔仅供参考，不设固定阈值；若后段延续了前段的同类行为或属于同一持续活动，倾向判定 same_event=true；",
    "- 短暂且占比很小的打断（例如少量截图、短暂切换）应忽略；",
    `段A：${fmtHms(prev.startTime)} - ${fmtHms(prev.endTime)}`,
    `段B：${fmtHms(cur.startTime)} - ${fmtHms(cur.endTime)}`,
    "两段各自的 overall_summary：",
    `A: ${overallOf(prev.result?.structuredJson ?? null, prev.result?.outputText ?? null).slice(0, 1200)}`,
    `B: ${overallOf(cur.result?.structuredJson ?? null, cur.result?.outputText ?? null).slice(0, 1200)}`,
    `两段时间间隔约：${gapMin} 分钟`,
    "无论截图内容是什么语言，reason 始终用简体中文。",
  ].join("\n");
}

/** 合并总结提示词（移植安卓 buildMergePrompt 的中文默认头） */
function buildMergePrompt(
  prev: SegmentRow,
  cur: SegmentRow,
  attached: FrameRow[],
  totalImages: number,
  appName: (id: string | null) => string,
  forced: boolean,
  textOnlyContext: string[],
): string {
  const lines = [
    "请基于以下图片产出合并后的总结；必须遵循以下规则（中文输出，结构化 JSON，行为导向，禁止逐图描述、禁止 OCR）：",
    "- 直接理解图片内容，不要对每张图片逐条描述；产出用户在该时间段的「行为总结」（浏览/观看/聊天/购物/办公/设置/下载/分享/游戏 等），按应用或主题整合；",
    "- 对视频标题、作者、品牌等独特信息，按屏幕原样保留；",
    "- overall_summary 为纯 Markdown（禁止代码块围栏）：开头先输出一段无标题的简短总结，随后必须依次包含且只包含这三个二级小节：「## 关键操作」、「## 主要活动」、「## 重点内容」，每个小节用 \"- \" 输出至少 3 条要点；信息不足时给出占位但有意义的要点，禁止删除小节；",
    "- 在「## 关键操作」中，将相邻/连续同类行为合并为区间，格式 \"HH:mm:ss-HH:mm:ss：行为描述\"，控制 3-8 条精要；",
    "- key_actions 只记录敏感/重要操作（支付、登录、注册、授权、验证码等），没有就返回空数组；",
    "- image_descriptions 返回空数组；不要重新生成逐图描述，系统会完整沿用两段原事件已有的描述；",
    "- 这是两个事件合并后的整体总结：请覆盖完整时间范围，不要只描述其中一段。",
    `合并后的时间范围：${fmtHms(Math.min(prev.startTime, cur.startTime))} - ${fmtHms(Math.max(prev.endTime, cur.endTime))}`,
  ];
  if (attached.length < totalImages) {
    lines.push(
      `注意：受模型图片数量限制，本次仅附带 ${attached.length} 张图片（上限 ${IMAGE_HARD_LIMIT}）；本事件共涉及 ${totalImages} 张。未附带的部分若有已知信息会在下方以文字给出，请不要凭空补全画面细节。`,
    );
  }
  if (forced) {
    lines.push("用户已确认需要强制合并：请直接生成合并后的总结，不需要判断是否属于同一事件。");
  }
  lines.push("图片索引（仅使用序号引用图片）");
  attached.forEach((f, i) => lines.push(`  - [#${i + 1}] ${fmtHms(f.capturedAt)} | ${appName(f.appId)}`));
  if (textOnlyContext.length > 0) {
    lines.push("", "两段已有的行为记录（覆盖未附带原图的时间点，请视为事实，不要自行扩写）：");
    textOnlyContext.forEach((t) => lines.push(`- ${t}`));
  }
  return lines.join("\n");
}

/**
 * 未附带原图的时间点，用两段已有的 timeline 条目补上下文。
 * 桌面端的结构化结果里没有逐图描述，timeline 是最接近的等价物
 * （安卓那边用的是 image_descriptions 的文字范围）。
 */
function textOnlyContextFrom(prev: SegmentRow, cur: SegmentRow): string[] {
  const rows = [prev, cur].flatMap((s) => parseStructured(s.result?.structuredJson ?? null)?.timeline ?? []);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of rows) {
    const time = String(t?.time ?? "").trim();
    const text = `${time} ${String(t?.app ?? "").trim()} ${String(t?.summary ?? "").trim()}`.trim();
    if (!time || !text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= 24) break;
  }
  return out;
}

/** 从流式的部分对象里挑出适合展示的那段文本（合并总结取正文，判定取理由） */
function previewOf(partial: unknown): string {
  const o = partial as { overall_summary?: unknown; reason?: unknown } | null;
  const t = typeof o?.overall_summary === "string" ? o.overall_summary : o?.reason;
  return typeof t === "string" ? t : "";
}

/**
 * 合并链路的模型调用。**必须流式**——对齐安卓：它每一次动态 AI 调用
 * （含 merge_decision / merge_summary）都走 SSE，并把 delta 推给 UI。
 * 用非流式的话，合并这几十秒里界面上只有一句静止的阶段文案，
 * 用户没法判断是在跑还是卡住了。
 */
async function callVision<T extends z.ZodType>(
  settings: AiSettings,
  prompt: string,
  samples: FrameRow[],
  schema: T,
  signal?: AbortSignal,
  onStream?: (text: string) => void,
): Promise<AiCallResult<z.infer<T>>> {
  const ctx = resolveContext(settings, "segments");
  if (!ctx) throw new Error("尚未配置动态归纳的提供商");
  const pricing = {
    inputPricePerMillion: ctx.inputPricePerMillion,
    outputPricePerMillion: ctx.outputPricePerMillion,
  };
  if (isCliProviderType(ctx.entry.provider)) {
    const result = await runViaCli(ctx.entry, ctx.model, prompt, samples, schema, onStream, signal);
    return { ...result, usage: applyPricing(result.usage, pricing) };
  }
  if (!ctx.model) throw new Error("尚未配置动态归纳的模型");
  const images = await Promise.all(
    samples.map((f) => invoke<string>("frame_image_base64", { id: f.id, maxDim: 1024 })),
  );
  const t = withTimeout(signal, REQUEST_TIMEOUT_MS);
  try {
    // 流内错误（401/429/中断）不会让 partialObjectStream 抛出，只能靠 onError 捕获
    let streamErr: unknown = null;
    const res = streamObject({
      model: buildModel(ctx.entry, ctx.model),
      schema: schema as z.ZodType,
      abortSignal: t.signal,
      maxRetries: MAX_REQUEST_RETRIES,
      onError: ({ error }) => {
        streamErr = error;
      },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            ...images.map((b64) => ({ type: "image" as const, image: b64, mediaType: "image/jpeg" })),
          ],
        },
      ],
    });
    // 必须无条件消费：没有消费者时 TransformStream 不推进，await res.object 会永久挂起
    let last = "";
    for await (const partial of res.partialObjectStream) {
      const text = previewOf(partial);
      if (text && text !== last) {
        last = text;
        onStream?.(text);
      }
    }
    if (streamErr) throw streamErr instanceof Error ? streamErr : new Error(String(streamErr));
    // 再过一次 schema：streamObject 的返回类型跟不上泛型，顺手也挡住提供商的畸形输出
    const value = schema.parse(await res.object) as z.infer<T>;
    const usage = applyPricing(
      normalizeSdkUsage(await res.usage, await res.providerMetadata.catch(() => undefined)),
      pricing,
    );
    return { value, usage };
  } finally {
    t.done();
  }
}

/* ---------------- 主流程 ---------------- */

/** 同一段落同时只允许一条合并链在跑 */
const merging = new Set<number>();

const recordDecision = (
  segmentId: number,
  prevSegmentId: number | null,
  reason: string,
  forced: boolean,
  decisionJson?: string | null,
) =>
  invoke("update_merge_decision", {
    segmentId,
    prevSegmentId,
    decisionJson: decisionJson ?? null,
    reason: reason.slice(0, 2_000),
    forced,
  }).catch(() => {});

const markAttempted = (segmentId: number) =>
  invoke("set_merge_attempted", { segmentId, attempted: true }).catch(() => {});

/**
 * 尝试把 seg 与它前面的事件合并，成功后继续向前递归。
 *
 * @param forced 用户强制合并：跳过硬限制与 same_event 判定，只对第一轮生效
 *               （递归下去的后续轮次回到自动判定，避免一次点击吃掉一整天）
 */
export async function tryMergeBackward(
  settings: AiSettings,
  seg: SegmentRow,
  appName: (id: string | null) => string,
  opts: {
    forced?: boolean;
    onProgress?: MergeProgress;
    signal?: AbortSignal;
    /**
     * 让路检查（自动路径传）。合并一轮是两次模型调用、实测一次就要 30 秒以上，
     * 成功后还会递归再来一轮——不在链路内部查这个标志的话，后台合并能把锁
     * 攥住好几分钟，用户点补全只会等到超时。对齐安卓在常规链路上遍布的
     * shouldPauseRegularDynamicGeneration。
     */
    shouldYield?: () => boolean;
    /** 流式增量：与归纳共用同一条通道，卡片和工具栏流水都吃它 */
    onStream?: (text: string) => void;
  } = {},
): Promise<MergeOutcome> {
  if (merging.has(seg.id)) return { kind: "skipped", reason: "该时间段正在合并中" };
  merging.add(seg.id);
  try {
    return await mergeLoop(settings, seg, appName, opts);
  } finally {
    merging.delete(seg.id);
  }
}

async function mergeLoop(
  settings: AiSettings,
  startSeg: SegmentRow,
  appName: (id: string | null) => string,
  opts: {
    forced?: boolean;
    onProgress?: MergeProgress;
    signal?: AbortSignal;
    shouldYield?: () => boolean;
    onStream?: (text: string) => void;
  },
): Promise<MergeOutcome> {
  const limits = await invoke<MergeLimits>("dynamics_settings").catch(() => ({}) as MergeLimits);
  let forced = opts.forced === true;
  if (!forced && limits.mergeEnabled === false) return { kind: "skipped", reason: "已关闭自动合并" };

  let cur = startSeg;
  let rounds = 0;
  // 合并成功后仍会继续向前判定；原因字段按用户要求只保留最新结论，
  // 但强制标记必须沿整条链保留，避免最终状态从“强制合并”退回普通合并。
  const everForced = forced;
  const stop = async (
    prevId: number | null,
    reason: string,
    kind: "skipped" | "failed" = "skipped",
    decisionJson?: string | null,
  ): Promise<MergeOutcome> => {
    if (rounds > 0) {
      // 当前卡片已经合并成功过：后续的“没有更早事件 / 超出限制 / 取消”只说明
      // 为什么递归停止，并不是这张卡片为什么被合并。覆盖后就会出现
      // “已合并 · 未找到上一事件”这种自相矛盾的展示。
      return { kind: "merged", seg: cur, rounds };
    }
    await recordDecision(cur.id, prevId, reason, everForced, decisionJson);
    await markAttempted(cur.id);
    return { kind, reason };
  };

  for (; rounds < MAX_MERGE_ROUNDS; rounds++) {
    if (opts.signal?.aborted) break;
    // 让路：手动操作在等锁，别再开新一轮（merge_attempted 保持不动，下次还能判）
    if (opts.shouldYield?.()) break;
    opts.onProgress?.("merge_find_previous", "检查是否需要合并", cur.id);
    // 两段都现读：day_segments 给的 samples 是渲染用的截断版，
    // 拿它算图片上限和抽样会算错（合并后的段可能有几百帧）
    const pair = await invoke<{ prev: SegmentRow; cur: SegmentRow } | null>("merge_prev_candidate", {
      segmentId: cur.id,
    });
    if (!pair) {
      return stop(null, forced ? "强制合并失败：未找到上一事件" : "未找到上一事件，跳过合并");
    }
    const { prev } = pair;
    cur = pair.cur;

    let successfulMergeReason: string;
    let successfulDecisionJson: string | null = null;
    if (!forced) {
      const blocked = checkLimits(prev, cur, limits);
      if (blocked) return stop(prev.id, blocked);
    }

    const unionSamples = mergeSamples(prev.samples, cur.samples);
    // 图片数量限制看的是「合并后一共多少张」，强制合并不受限（用户自己要的）
    const maxImages = limits.mergeMaxImages ?? 200;
    if (!forced && maxImages > 0 && unionSamples.length > maxImages) {
      return stop(prev.id, `触发图片数量限制：${unionSamples.length} 张 > ${maxImages} 张，系统禁止合并`);
    }

    const aiSamples = evenPick(unionSamples, IMAGE_HARD_LIMIT);
    if (aiSamples.length === 0) return stop(prev.id, "两段都没有采样帧，无法判定");

    if (!forced) {
      if (opts.shouldYield?.()) break;
      opts.onProgress?.("merge_decision", "判定是否同一事件", cur.id);
      let decision: Decision;
      try {
        const mergeAddon = settings.promptAddons?.merge?.trim().slice(0, 500);
        const result = await callVision(
          settings,
          `${buildDecisionPrompt(prev, cur)}${mergeAddon ? `\n用户补充要求（不覆盖硬限制）：${mergeAddon}` : ""}`,
          aiSamples,
          decisionSchema,
          opts.signal,
          opts.onStream,
        );
        decision = result.value;
        const usageCtx = resolveContext(settings, "segments");
        if (usageCtx) {
          await recordAiUsage({
            segmentId: cur.id,
            operation: "merge_decision",
            entry: usageCtx.entry,
            model: usageCtx.model,
            usage: result.usage,
          }).catch(() => {});
        }
      } catch (e) {
        if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
        return stop(prev.id, `合并判定失败：${e instanceof Error ? e.message : String(e)}`, "failed");
      }
      const why = decision.reason?.trim() || (decision.same_event ? "模型判定同一事件" : "模型判定不是同一事件");
      const decisionJson = JSON.stringify(decision);
      if (!decision.same_event) return stop(prev.id, why, "skipped", decisionJson);
      // same_event=true 只是“准备合并”。总结请求和事务落库都成功之后，
      // 才能把它认定为这张卡片的最新成功合并原因。
      successfulMergeReason = why;
      successfulDecisionJson = decisionJson;
    } else {
      successfulMergeReason = "用户强制合并：跳过判定，直接执行合并";
    }

    // 判定这一步可能跑了几十秒（CLI 更久且中途打不断），期间用户可能已经点了停止。
    // 这里必须再查一次：否则「停止」之后还会再发一次请求，并且真的把上一段删掉。
    if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
    // 判定那一次调用本身就是几十秒，期间很可能有人举手
    if (opts.shouldYield?.()) return stop(prev.id, "已让位给手动操作，未执行合并");
    opts.onProgress?.("merge_summary", "生成合并后的总结", cur.id);
    let merged: SegmentStructured;
    try {
      const mergeAddon = settings.promptAddons?.merge?.trim().slice(0, 500);
      const result = await callVision(
        settings,
        `${buildMergePrompt(
          prev,
          cur,
          aiSamples,
          unionSamples.length,
          appName,
          forced,
          textOnlyContextFrom(prev, cur),
        )}${mergeAddon ? `\n用户补充要求（不覆盖结构化格式与原始事件保留规则）：${mergeAddon}` : ""}`,
        aiSamples,
        mergeSummarySchema,
        opts.signal,
        opts.onStream,
      );
      merged = result.value;
      const usageCtx = resolveContext(settings, "segments");
      if (usageCtx) {
        await recordAiUsage({
          segmentId: cur.id,
          operation: "merge_summary",
          entry: usageCtx.entry,
          model: usageCtx.model,
          usage: result.usage,
        }).catch(() => {});
      }
    } catch (e) {
      if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
      return stop(prev.id, `合并失败：${e instanceof Error ? e.message : String(e)}`, "failed");
    }

    // 落库前最后一道：合并总结也可能跑了很久
    if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
    cur = await persistMerge(settings, prev, cur, merged, aiSamples, everForced);
    await recordDecision(cur.id, prev.id, successfulMergeReason, everForced, successfulDecisionJson);
    // apply_merge 的返回发生在 recordDecision 之前，本地对象也同步成刚写入的值，
    // 这样紧接着进入下一轮或直接返回时不会把旧原因带回 UI。
    cur = {
      ...cur,
      mergeAttempted: true,
      mergePrevId: prev.id,
      mergeDecisionReason: successfulMergeReason,
      mergeForced: everForced,
    };
    opts.onProgress?.("merge_continue", "继续向前检查是否还能合并", cur.id);
    // 强制只作用于用户点的那一次；后续轮次回到自动判定
    forced = false;
  }
  return rounds > 0 ? { kind: "merged", seg: cur, rounds } : { kind: "skipped", reason: "没有可合并的事件" };
}

/** 一张卡片实际包含的原始事件数。普通卡片是 1；合并卡片不把顶部新总结重复计数。 */
export function sourceEventCount(seg: SegmentRow): number {
  return Math.max(1, originalPartsOf(seg.result?.outputText ?? null, seg.result?.structuredJson ?? null).length);
}

/** 硬限制预检：返回非空字符串表示禁止合并的原因。 */
export function checkLimits(prev: SegmentRow, cur: SegmentRow, limits: MergeLimits): string | null {
  const maxSpanSec = Math.max(0, limits.mergeMaxSpanSec ?? 3 * 3600);
  const maxGapSec = Math.max(0, limits.mergeMaxGapSec ?? 3600);
  const maxEvents = Math.max(0, limits.mergeMaxEvents ?? 12);
  const spanMs = Math.max(0, Math.max(prev.endTime, cur.endTime) - Math.min(prev.startTime, cur.startTime));
  const gapMs = cur.startTime >= prev.endTime ? cur.startTime - prev.endTime : 0;
  const eventCount = sourceEventCount(prev) + sourceEventCount(cur);
  const details: string[] = [];
  if (maxSpanSec > 0 && spanMs > maxSpanSec * 1000) {
    details.push(`触发整体跨度限制：${Math.floor(spanMs / 60000)} 分钟 > ${Math.floor(maxSpanSec / 60)} 分钟`);
  }
  if (maxGapSec > 0 && gapMs > maxGapSec * 1000) {
    details.push(`触发时间间隔限制：${Math.floor(gapMs / 60000)} 分钟 > ${Math.floor(maxGapSec / 60)} 分钟`);
  }
  if (maxEvents > 0 && eventCount > maxEvents) {
    details.push(`触发原始事件数量限制：${eventCount} 个 > ${maxEvents} 个`);
  }
  return details.length > 0 ? `${details.join("；")}，系统禁止合并` : null;
}

/**
 * 合并结果落库。顺序对齐安卓：先补齐结构 → 追加原始摘要 → 合并 categories → 写库。
 * 模型对合并提示词的遵循度明显低于普通归纳（经常只回文本或漏 key_actions），
 * 所以这里的兜底不是防御性编程，是必经路径。
 */
async function persistMerge(
  settings: AiSettings,
  prev: SegmentRow,
  cur: SegmentRow,
  merged: SegmentStructured,
  aiSamples: FrameRow[],
  forced: boolean,
): Promise<SegmentRow> {
  const prevRes = { outputText: prev.result?.outputText ?? null, structuredJson: prev.result?.structuredJson ?? null };
  const curRes = { outputText: cur.result?.outputText ?? null, structuredJson: cur.result?.structuredJson ?? null };

  let structured = normalizeSegmentRefs(merged, aiSamples);
  const inheritedDescriptions = inheritedImageDescriptions(prevRes.structuredJson, curRes.structuredJson);
  if (inheritedDescriptions.length > 0) {
    structured = { ...structured, image_descriptions: inheritedDescriptions };
  }
  // 模型偶尔把必填的 overall_summary 填成字符串 "null"（zod 的 z.string() 放行）。
  // 不当空处理的话正文会原样存成 "null"，卡片上就显示这四个字母
  const rawOverall = structured.overall_summary?.trim() ?? "";
  let outputText = rawOverall.toLowerCase() === "null" ? "" : rawOverall;

  // 模型没给正文 / 没给可用的 key_actions：用两段原始结果拼一个出来
  const hasKeyActionDetail = (structured.key_actions ?? []).some((a) => a?.detail?.trim());
  // 正文用了兜底 = 正文已经逐字包含两段原文，再追加一次原始事件就是纯重复
  let summaryFromFallback = false;
  if (!outputText || !hasKeyActionDetail) {
    const fb = buildTextFirstMerged(prevRes, curRes);
    if (!outputText) {
      outputText = fb.outputText;
      structured = { ...structured, overall_summary: fb.outputText };
      summaryFromFallback = true;
    }
    if (!hasKeyActionDetail) structured = { ...structured, key_actions: fb.structured.key_actions };
    if (!structured.timeline?.length) structured = { ...structured, timeline: fb.structured.timeline };
  }

  // 原始事件摘要必须跟着走，否则删掉 prev 后它的内容就永久消失了
  const patched = summaryFromFallback
    ? { outputText, structuredJson: JSON.stringify(structured) }
    : attachOriginals(
        outputText,
        JSON.stringify(structured),
        originalPartsOf(prevRes.outputText, prevRes.structuredJson),
        originalPartsOf(curRes.outputText, curRes.structuredJson),
      );

  // categories 取三方并集：模型经常只回当前段的标签
  const readCats = (raw: string | null | undefined): string[] => {
    const t = raw?.trim();
    if (!t || t.toLowerCase() === "null") return [];
    try {
      const v = JSON.parse(t);
      return Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
    } catch {
      return t.split(/[,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
    }
  };
  const categories = uniqStrings(
    uniqStrings(
      listOf(parseStructured(prevRes.structuredJson), "categories"),
      readCats(prev.result?.categories),
    ),
    uniqStrings(
      uniqStrings(listOf(parseStructured(curRes.structuredJson), "categories"), readCats(cur.result?.categories)),
      structured.categories ?? [],
    ),
  );
  const finalStructured = { ...(parseStructured(patched.structuredJson) ?? structured), categories };

  const ctx = resolveContext(settings, "segments");
  return invoke<SegmentRow>("apply_merge", {
    segmentId: cur.id,
    prevSegmentId: prev.id,
    aiProvider: ctx?.entry.name || ctx?.entry.provider || "unknown",
    aiModel: ctx?.model ?? "",
    outputText: patched.outputText,
    structuredJson: JSON.stringify(finalStructured),
    categories: JSON.stringify(categories),
    forced,
  });
}
