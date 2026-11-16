/**
 * 动态归纳执行器：把一个时间窗的采样截图发给视觉模型，产出结构化事件卡片。
 *
 * 遵循安卓端动态链路的约定：
 * 1. 不喂 OCR 文本——只发图片本体 + 「时间 | 应用名 | 窗口标题」索引清单；装了浏览器扩展时，浏览器的图换成
 *    「时间 | 应用名 | 站点 | 标签标题」，用户打开「包含搜索词和下载」时再附本时段的搜索词和下载（见 loadBrowserPlan）；
 * 2. 模型用 #序号 引用图片，落库前归一化回真实帧 id（时间也由代码从索引里取，模型不写时间）；
 * 3. 输出是 schema v2（segmentSchemaV2）：一行标题 + 纯文本正文 + 经过 / 涉及 / 记下的 / 敏感操作 /
 *    代表截图 / 逐图描述，各字段分工不同、不设字数限制；提示词见 segmentPrompt.ts，落库前的修复见 segmentFinalize.ts。
 *    输出语言跟随应用的界面语言（outputLanguage.ts），不写死中文。
 * 老格式（三小节 Markdown）的 segmentSchema / normalizeSegmentRefs / imageDescriptionCoverageError 保留给老数据与诊断。
 */
import { invoke } from "../platform";
import { generateText, jsonSchema, streamObject, type Schema } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import { buildModel, isCliProviderType, isContextConfigured, resolveContext, type AiSettings } from "./provider";
import { runSegmentViaCli } from "./cliSegments";
import { applyPricing, normalizeSdkUsage, recordAiUsage, type AiUsage } from "./usage";
import { resolveOutputLanguage } from "./outputLanguage";
import {
  CATEGORY_HINT,
  ENTITY_TYPE_HINT,
  KEY_ACTION_TYPE_HINT,
  PREV_MAX_GAP_MS,
  SCHEMA_TEXT,
  buildSegmentPrompt,
  windowTitleForPrompt,
  type Frame,
  type PrevEvent,
  type PromptDownload,
  type PromptPage,
  type PromptSearch,
} from "./segmentPrompt";
import { finalizeSegmentV2 } from "./segmentFinalize";
import { previewSegment } from "./segmentResult";
import { redactSecrets } from "./redact";
import { effectiveBrowserAi } from "./settingsStore";
import { toDaySegment } from "../timeline/segmentsView";

export { finalizeSegmentV2 } from "./segmentFinalize";

/** 单事件送模型的图片硬上限（对齐安卓 PROVIDER_IMAGE_HARD_LIMIT） */
const IMAGE_HARD_LIMIT = 16;

/**
 * 单次请求的重试次数（总尝试 = MAX_REQUEST_RETRIES + 1）。
 *
 * 安卓 SegmentSummaryAiCall 是 maxAttempts=3、退避 1s+2s（上限 5s），
 * 比这里还短——它扛住中转抖动靠的不是把重试拉长，而是下面两层：
 * 失败后用真实问答探活（probeProvider），确认是提供商挂了就整批等它回来。
 */
export const MAX_REQUEST_RETRIES = 4;
export { withTimeout };

/** 单次请求超时（对齐安卓 DYNAMIC_AI_REQUEST_TIMEOUT_MS = 3 分钟） */
export const REQUEST_TIMEOUT_MS = 3 * 60_000;
/** 探活单次超时与次数（对齐安卓 probeDynamicRebuildAiAfterFailure 的 20s × 3） */
const PROBE_TIMEOUT_MS = 20_000;
const PROBE_ATTEMPTS = 3;
/** 探活失败后，整批最多等提供商恢复多久 */
const PROVIDER_WAIT_MS = 10 * 60_000;
const PROBE_INTERVAL_MS = 20_000;

/** 上游/网关类错误 */
export const isUpstreamError = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return /upstream|temporarily unavailable|502|503|504|bad gateway|timeout|fetch failed|network/i.test(m);
};

/** 给请求套一个超时（不依赖 AbortSignal.any，老 WebView 也能用） */
function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`请求超时（${Math.round(ms / 1000)} 秒）`)), ms);
  const onAbort = () => ac.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) ac.abort(signal.reason);
  return {
    signal: ac.signal,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** 可被 AbortSignal 立刻唤醒的等待；返回 false 表示等待期间被取消。 */
function cancellableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const timer = setTimeout(() => finish(true), ms);
    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const cancellationError = (signal?: AbortSignal) =>
  signal?.reason instanceof Error ? signal.reason : new DOMException("已取消", "AbortError");

/**
 * 用一次最小的真实问答探活（移植安卓 probeDynamicRebuildAiAfterFailure）。
 *
 * 这是整套容错的关键：一段失败之后，先分清「这一段的偶发问题」和
 * 「提供商整个挂了」。前者继续跑下一段，后者继续跑只会把剩下几十段
 * 全标成失败、还白烧一遍额度。
 */
export async function probeProvider(
  settings: AiSettings,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error?: string }> {
  const ctx = resolveContext(settings, "segments");
  if (!ctx) return { ok: false, error: "尚未配置提供商" };
  // CLI 提供商没有便宜的探活手段（起一次进程比重跑一段还贵），跳过
  if (isCliProviderType(ctx.entry.provider) || !ctx.model) return { ok: true };
  let last = "";
  for (let i = 0; i < PROBE_ATTEMPTS; i++) {
    if (signal?.aborted) return { ok: false, error: "已取消" };
    const t = withTimeout(signal, PROBE_TIMEOUT_MS);
    try {
      const r = await generateText({
        model: buildModel(ctx.entry, ctx.model),
        prompt: "ping",
        maxRetries: 0,
        abortSignal: t.signal,
      });
      if (r.text.trim() || r.finishReason) return { ok: true };
      last = "探活响应为空";
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    } finally {
      t.done();
    }
  }
  return { ok: false, error: last };
}

/** 等提供商恢复：每 20 秒探一次，最多等 PROVIDER_WAIT_MS。恢复了返回 true。 */
async function waitForProvider(
  settings: AiSettings,
  onWait: (waitedMs: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < PROVIDER_WAIT_MS) {
    if (signal?.aborted) return false;
    onWait(Date.now() - started);
    if (!(await cancellableDelay(PROBE_INTERVAL_MS, signal))) return false;
    if (signal?.aborted) return false;
    if ((await probeProvider(settings, signal)).ok) return true;
  }
  return false;
}

export type SegmentResultRow = {
  aiProvider: string | null;
  aiModel: string | null;
  outputText: string | null;
  structuredJson: string | null;
  categories: string | null;
};

export type SegmentUsageSummary = {
  requests: number;
  usageRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
};

export type SegmentRow = {
  id: number;
  startTime: number;
  endTime: number;
  status: string;
  error: string | null;
  result: SegmentResultRow | null;
  /** 渲染用采样帧（day_segments 会截断，合并链路请用 merge_prev_candidate 拿全量） */
  samples: FrameRow[];
  /** 采样帧真实总数 */
  samplesTotal: number;
  /** 本段是合并出来的（安卓 merged_flag） */
  merged: boolean;
  /** 已做过合并判定：做过就不再自动重判，只能用户手动强制合并 */
  mergeAttempted: boolean;
  mergePrevId: number | null;
  /** 展示用判定原因：模型的 reason 或系统硬限制说明 */
  mergeDecisionReason: string | null;
  mergeForced: boolean;
  usage?: SegmentUsageSummary;
  /** 以下三项是 day_segments 附带的当段活动聚合（只给动态页展示用；AI 链路不读）。
   *  老版本壳进程没有这几项，前端退到按样本估算。 */
  /** 时间窗内的真实帧数 */
  frameCount?: number;
  /** 各应用帧数，降序 */
  apps?: { appId: string | null; frames: number }[];
  /** 帧数最多的前 6 个窗口标题（原始 window_title，已 trim、截到 200 字）。
   *  装了浏览器扩展、对得上网址的帧按网址聚合：title 是标签标题，带 url 和显示用的 domain。 */
  titles?: { appId: string | null; title: string; frames: number; url?: string; domain?: string; frameIds?: number[] }[];
  /** 这段时间的网页记录用户清除过（按时间 / 全部清除、历史过期）：没有网址不是因为扩展没连上；没清除过时不带 */
  browserCleared?: true;
};

export const imageDescriptionSchema = z.object({
  from_file: z.string().describe("起始图片序号，如 #1"),
  to_file: z.string().describe("结束图片序号，如 #1；连续相似图片可组成范围"),
  description: z.string().describe("覆盖该图片或连续图片范围的详细中文描述"),
});

export const segmentSchema = z.object({
  // 放在结构最前：结构化模型通常按 schema 属性顺序生成。正文先出，UI 才能
  // 在分析截图期间立刻显示真实响应，而不是等所有数组字段写完才突然落卡。
  overall_summary: z.string().describe("Markdown 总结，含固定三小节"),
  apps: z.array(z.string()).describe("时间段内出现的应用名"),
  categories: z.array(z.string()).describe("中文类别标签，如 办公、视频、聊天"),
  timeline: z.array(
    z.object({
      time: z.string().describe("HH:mm:ss"),
      app: z.string(),
      action: z.string().describe("浏览|观看|聊天|购物|搜索|编辑|游戏|设置|下载|分享|其他"),
      summary: z.string(),
    }),
  ),
  key_actions: z.array(
    z.object({
      type: z
        .string()
        .describe("pay|login|register|permission_grant|oauth_authorize|purchase|captcha|other"),
      app: z.string(),
      ref_image: z.string().optional().describe("图片序号，如 #3"),
      ref_time: z.string().optional().describe("HH:mm:ss"),
      detail: z.string().describe("精简说明，避免敏感信息"),
      confidence: z.number().optional(),
    }),
  ),
  image_descriptions: z
    .array(imageDescriptionSchema)
    .min(1)
    .describe("覆盖全部输入图片且不重不漏；连续高度相似图片可合并为范围"),
});

export type SegmentStructured = z.infer<typeof segmentSchema>;

/* ---------------- schema v2（新归纳用） ---------------- */

/**
 * 发给模型的 schema 和校验用的 schema 分开：
 * - **生成用（strict）**：所有字段都 required，和以前一样发给提供商（OpenAI strict / Codex 都要求全部 required）；
 * - **校验用（lenient）**：除了能不能解析，什么都不卡——缺了某个次要字段（steps 里的 detail、keywords、整个 notes 数组…）
 *   就补默认值，交给 finalizeSegmentV2 修并记 warnings。不支持原生结构化输出的提供商（openai 兼容接口、本地模型）
 *   经常少写几个键，以前这会让整段失败、带着全部截图重跑。
 * describe() 跟着提示词的语言走（SCHEMA_TEXT），英文请求里不夹中文。
 */
export const L = <T extends z.ZodType>(lenient: boolean, s: T, fallback: z.output<T>): T =>
  (lenient ? (s.catch(fallback) as unknown as T) : s);

function buildSegmentSchema(frame: Frame, lenient: boolean) {
  const tx = SCHEMA_TEXT[frame];
  const ref = () => z.string().describe(tx.imageRef);
  const str = () => z.string();
  return z.object({
    title: L(lenient, z.string().describe(tx.title), ""),
    overall_summary: L(lenient, z.string().describe(tx.summary), ""),
    steps: L(
      lenient,
      z.array(
        z.object({
          from_image: ref(),
          to_image: L(lenient, ref(), ""),
          label: L(lenient, str().describe(tx.label), ""),
          detail: L(lenient, str().describe(tx.detail), ""),
          highlight: L(lenient, z.boolean().describe(tx.highlight), false),
        }),
      ),
      [],
    ),
    entities: L(
      lenient,
      z.array(
        z.object({
          type: L(lenient, str().describe(ENTITY_TYPE_HINT), "other"),
          name: str().describe(tx.entityName),
          note: L(lenient, str().optional().describe(tx.entityNote), undefined),
        }),
      ),
      [],
    ),
    notes: L(lenient, z.array(str()), []),
    key_actions: L(
      lenient,
      z.array(
        z.object({
          type: L(lenient, str().describe(KEY_ACTION_TYPE_HINT), "other"),
          app: L(lenient, str(), ""),
          ref_image: L(lenient, ref().optional(), undefined),
          detail: L(lenient, str().describe(tx.keyActionDetail), ""),
        }),
      ),
      [],
    ),
    categories: L(lenient, z.array(str()).describe(CATEGORY_HINT), []),
    frames: L(lenient, z.array(z.object({ image: ref(), note: L(lenient, str().optional().describe(tx.frameNote), undefined) })), []),
    image_descriptions: L(
      lenient,
      z.array(
        z.object({
          from_file: ref(),
          to_file: L(lenient, ref(), ""),
          description: str().describe(tx.description),
          keywords: L(lenient, z.array(str()).describe(tx.keywords), []),
        }),
      ),
      [],
    ),
  });
}

const SCHEMAS = new Map<string, ReturnType<typeof buildSegmentSchema>>();
/** 单段归纳的 schema：strict = 发给模型的，lenient = 校验用的（见上） */
export function segmentSchemaFor(frame: Frame, lenient = false) {
  const key = `${frame}:${lenient}`;
  let s = SCHEMAS.get(key);
  if (!s) SCHEMAS.set(key, (s = buildSegmentSchema(frame, lenient)));
  return s;
}

/**
 * 归纳输出 v2（中文框架的 strict 版本，测试和老调用方用）。属性顺序就是生成顺序：title 先流出来，然后是正文。
 * **没有任何 min / max / 长度限制**（用户要求不限字数；有的提供商也不认 maxItems）。type / categories 是自由
 * 字符串、词表写在 describe 里：模型写出词表外的值时由 finalizeSegmentV2 修，不让整段失败。
 */
export const segmentSchemaV2 = segmentSchemaFor("zh");

/** 模型返回的 v2 对象（#序号引用，未修复） */
export type SegmentModelOutputV2 = z.infer<typeof segmentSchemaV2>;

/**
 * 给 streamObject 的 schema：JSON Schema 用 strict 的（提供商看到的和以前一样），最后的校验用 lenient 的。
 */
export function generationSchema<T>(strict: z.ZodType, lenient: z.ZodType<T>): Schema<T> {
  const json = z.toJSONSchema(strict, { target: "draft-7", io: "output" }) as Parameters<typeof jsonSchema>[0];
  return jsonSchema<T>(json, {
    validate: (value) => {
      const r = lenient.safeParse(value);
      return r.success ? { success: true, value: r.data } : { success: false, error: r.error };
    },
  });
}

const imageIndex = (ref: string): number | null => {
  const n = Number(ref.replace(/^#/, "").trim());
  return Number.isInteger(n) ? n : null;
};

/**
 * 校验逐图描述真的覆盖了每一张送给模型的图片，而不只是“数组非空”。
 * 范围允许 #2–#5，但任一图片缺失、重复覆盖、倒序或越界都会返回明确原因。
 */
export function imageDescriptionCoverageError(
  structured: Pick<SegmentStructured, "image_descriptions">,
  sampleCount: number,
): string | null {
  if (sampleCount <= 0) return null;
  const covered = new Array<number>(sampleCount).fill(0);
  for (const [i, item] of (structured.image_descriptions ?? []).entries()) {
    const from = imageIndex(item.from_file);
    const to = imageIndex(item.to_file);
    if (from === null || to === null) return `第 ${i + 1} 条图片描述的序号格式无效`;
    if (from < 1 || to > sampleCount) {
      return `第 ${i + 1} 条图片描述引用越界（#${from}–#${to}，本次共 ${sampleCount} 张）`;
    }
    if (from > to) return `第 ${i + 1} 条图片描述范围倒序（#${from}–#${to}）`;
    if (!item.description.trim()) return `第 ${i + 1} 条图片描述为空`;
    for (let n = from; n <= to; n++) covered[n - 1] += 1;
  }
  const missing = covered.flatMap((count, i) => (count === 0 ? [`#${i + 1}`] : []));
  const duplicate = covered.flatMap((count, i) => (count > 1 ? [`#${i + 1}`] : []));
  if (missing.length > 0) return `逐图描述遗漏 ${missing.join("、")}`;
  if (duplicate.length > 0) return `逐图描述重复覆盖 ${duplicate.join("、")}`;
  return null;
}

/* ---------------- 上一条动态（提示词里的「接着」） ---------------- */

const localDay = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/**
 * 这一段之前、结束得最晚的那条已完成动态；隔了 30 分钟以上就不算「接着做」，返回 null。
 * 标题按 toDaySegment 取（v2 是模型写的标题，老格式按开场白猜）。segmentId 只给本地筛查用，不进提示词。
 */
export function previousEventFor(
  seg: Pick<SegmentRow, "id" | "startTime">,
  rows: readonly SegmentRow[],
): (PrevEvent & { segmentId: number }) | null {
  let best: SegmentRow | null = null;
  for (const r of rows) {
    if (r.id === seg.id || r.status !== "completed" || r.startTime >= seg.startTime) continue;
    // 和这一段重叠太多的不是「上一条」（容忍 1 分钟的抖动）
    if (r.endTime > seg.startTime + 60_000) continue;
    if (!best || r.endTime > best.endTime) best = r;
  }
  if (!best || seg.startTime - best.endTime > PREV_MAX_GAP_MS) return null;
  const title = toDaySegment(best)?.title;
  return title ? { segmentId: best.id, start: best.startTime, end: best.endTime, title } : null;
}

/**
 * 现读一次当天的段落找上一条（批量跑的时候上一段多半刚在这一轮里归纳完，提前读的列表是旧的）。
 * 上一条的标题是看着它的截图写的：它看过的截图里现在有属于「设置 › 浏览器」里排除的网站的、删了无法确认的，
 * 或者判断不了，就不提上一条（规则同 AI 对话的动态摘要，segmentExclusion.ts；标题没法按截图拆开，
 * 少一行衔接提示不影响这一段的归纳）。
 */
async function loadPreviousEvent(seg: SegmentRow): Promise<PrevEvent | null> {
  const rows = await invoke<SegmentRow[]>("day_segments", { day: localDay(seg.startTime) }).catch(() => [] as SegmentRow[]);
  const prev = previousEventFor(seg, Array.isArray(rows) ? rows : []);
  if (!prev) return null;
  // 动态导入：segmentExclusion → browserExclusion 又要从这里取 readExcludedFrames
  const { segmentTextBlocks, textSendable } = await import("./segmentExclusion");
  const blocks = await segmentTextBlocks([prev.segmentId]);
  return textSendable(blocks.get(prev.segmentId)) ? { start: prev.start, end: prev.end, title: prev.title } : null;
}

/* ---------------- 浏览器扩展上下文（站点 + 标签标题、本时段搜索 / 下载） ---------------- */

/**
 * 数据 worker 的 segment_browser_context 返回（desktop/data/segments.ts，已按当前策略过滤：关了接收时 pages / searches /
 * downloads 是空的，excludedFrameIds 照给；排除的网站、跳过的无痕页面不在 pages 里）。
 * - excludedFrameIds：对上了「现在被排除的网站」的样本帧（数据层 excludedFrame：对上的网页按和抽屉、查看器同一道
 *   excludedByPolicy 判断，再照引擎守卫规则②看截图那一刻有焦点的标签，不管帧有没有窗口标题）。
 *   **哪些帧属于排除网站，以这一项为准**：这些帧整张从请求里拿掉（另外 missingFrameIds 里的帧也不发，见下一条）。
 * - missingFrameIds：请求了、但问的时候已经删掉、删的时候又没确认干净（不在 deleted_clean_frames 里）的帧。
 *   调用方先读帧（OCR、样本、段看过的截图）再问这里，两条命令之间数据 worker 可能删掉了一批（长任务两批之间先跑排着的命令，
 *   desktop/data/dispatch.ts）；这些帧看不出是不是排除的网站，按「删了、无法确认」处理：文字、图片都不发。
 *   旧版数据 worker 没有这一项，当作没有（和以前一样）。
 * - pages[].excluded / incognito：旧约定里的可选标记，数据层现在不写；读到了照样认（excluded 也算排除，incognito 不加站点）。
 * - searches[].engine：给人看的引擎名（Google、Bing、Baidu…），认不出时为 null；
 * - downloads[].state：'complete' | 'interrupted' | 'in_progress'，认不出时为 null。
 */
export type SegmentBrowserContext = {
  pages: {
    frameId: number;
    domain: string | null;
    title: string | null;
    how: "title" | "focus";
    excluded?: boolean;
    incognito?: boolean;
  }[];
  searches: { ts: number; engine: string | null; query: string }[];
  downloads: { ts: number; filename: string; domain: string | null; state: "complete" | "interrupted" | "in_progress" | null }[];
  /** 旧版数据 worker 没有这一项 */
  excludedFrameIds?: number[];
  /** 旧版数据 worker 没有这一项 */
  missingFrameIds?: number[];
};

/** 主进程 browser_settings 的返回（只用到这几项） */
export type BrowserPolicySnapshot = {
  enabled: boolean;
  skipIncognito?: boolean;
  excludedDomains?: string[];
  recordSearch?: boolean;
  recordDownloads?: boolean;
};

export type BrowserPlan = {
  /** 当前被排除的网站的帧：整张图不发 */
  excluded: Set<number>;
  /**
   * 问的时候已经删掉、删的时候没确认干净的帧（ctx.missingFrameIds）：看不出是不是排除的网站，和 excluded 一样
   * 整张图、窗口标题都不发（不和 excluded 重叠）
   */
  missing: Set<number>;
  /** 帧 id → 索引里要写的站点 + 标签标题 */
  pages: Map<number, PromptPage>;
  searches: PromptSearch[];
  downloads: PromptDownload[];
};

const emptyPlan = (): BrowserPlan => ({ excluded: new Set(), missing: new Set(), pages: new Map(), searches: [], downloads: [] });

/** 域名 → 小写 ASCII（punycode）主机名，和排除规则同一种写法；浏览器的 URL 会做 IDNA 转换 */
function asciiHost(domain: string): string {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (!d) return "";
  try {
    return new URL(`http://${d}`).hostname.replace(/^www\./, "");
  } catch {
    return d.replace(/^www\./, "");
  }
}

/** 命中规则本身或它的子域名（mail.example.com 命中 example.com，notexample.com 不命中） */
export function domainExcluded(domain: string | null | undefined, rules: readonly string[] | undefined): boolean {
  if (!domain || !rules?.length) return false;
  const host = asciiHost(domain);
  return !!host && rules.some((rule) => host === rule || host.endsWith(`.${rule}`));
}

/**
 * 构建提示词前重读策略后，决定每张图带什么浏览器信息（纯函数，单测在 segmentPrompt.test.ts）：
 * - 当前被排除的网站：不加，并把那张图整个拿掉。以数据层的 excludedFrameIds 为准；另外两道只是兜底
 *   （旧约定里 pages[].excluded 标了的，以及站点命中现在的排除列表的），三者取并集，只会多拿掉、不会少拿掉；
 * - 问的时候已经删掉、删的时候没确认干净的（missingFrameIds）：放进 missing，不加任何浏览器信息，调用方和 excluded
 *   一样整张拿掉（看不出是不是排除的网站）；
 * - 关了接收（policy.enabled=false）：什么都不加，但照样按上一条拿掉排除网站的图——截图不发给服务商的承诺和接收开关无关
 *   （数据层这时仍给 excludedFrameIds）；
 * - 无痕页面：不加任何浏览器信息；
 * - 只认按标题对上的帧；按焦点对上的只在窗口标题为空、或者就是应用名时才用（这时窗口标题本来就没有信息）；
 * - 用户关了「在归纳中使用浏览器扩展信息」：只排除，不加；
 * - 搜索词 / 下载只在「包含搜索词和下载」打开时才带，并且过一遍秘密遮蔽。
 * policy = null 表示没读到（旧版主进程）：以数据层的过滤为准。
 */
export function planBrowserContext(input: {
  samples: readonly Pick<FrameRow, "id" | "appId" | "windowTitle">[];
  appName: (id: string | null) => string;
  policy: BrowserPolicySnapshot | null;
  ai: { use: boolean; searchesAndDownloads: boolean };
  ctx: SegmentBrowserContext | null;
  lang: string;
}): BrowserPlan {
  const plan = emptyPlan();
  const { policy, ai, ctx } = input;
  if (!ctx) return plan;
  const receiving = policy?.enabled !== false;
  const byFrame = new Map(input.samples.map((f) => [f.id, f]));
  for (const id of Array.isArray(ctx.excludedFrameIds) ? ctx.excludedFrameIds : []) {
    if (byFrame.has(id)) plan.excluded.add(id);
  }
  for (const p of Array.isArray(ctx.pages) ? ctx.pages : []) {
    const f = byFrame.get(p.frameId);
    if (!f || plan.excluded.has(f.id)) continue;
    if (p.excluded === true || domainExcluded(p.domain, policy?.excludedDomains)) {
      plan.excluded.add(f.id);
      continue;
    }
    if (!receiving || !ai.use || p.incognito === true || !p.domain) continue;
    if (p.how !== "title" && !(p.how === "focus" && !windowTitleForPrompt(f.windowTitle, input.appName(f.appId)))) continue;
    plan.pages.set(f.id, { site: p.domain, tabTitle: p.title });
  }
  for (const id of Array.isArray(ctx.missingFrameIds) ? ctx.missingFrameIds : []) {
    if (!byFrame.has(id) || plan.excluded.has(id)) continue;
    plan.missing.add(id);
    plan.pages.delete(id);
  }
  if (receiving && ai.use && ai.searchesAndDownloads && policy) {
    if (policy.recordSearch !== false) {
      for (const s of Array.isArray(ctx.searches) ? ctx.searches : []) {
        if (typeof s?.query !== "string" || !Number.isFinite(s.ts)) continue;
        plan.searches.push({ ts: s.ts, engine: s.engine, query: redactSecrets(s.query, input.lang) });
      }
    }
    if (policy.recordDownloads === true) {
      for (const d of Array.isArray(ctx.downloads) ? ctx.downloads : []) {
        if (typeof d?.filename !== "string" || !Number.isFinite(d.ts)) continue;
        if (domainExcluded(d.domain, policy.excludedDomains)) continue;
        plan.downloads.push({ ts: d.ts, filename: redactSecrets(d.filename, input.lang), site: d.domain, state: d.state });
      }
    }
  }
  return plan;
}

/**
 * 读当前策略和这一段的浏览器上下文。任何一步读不到（旧版主进程 / 数据 worker 没有这些命令）都退回「不加任何浏览器信息」，
 * 归纳照常进行。关了接收也要问：排除网站的图照样拿掉（只是不要搜索词和下载）。
 */
export async function loadBrowserPlan(
  settings: AiSettings,
  seg: Pick<SegmentRow, "startTime" | "endTime">,
  samples: readonly FrameRow[],
  appName: (id: string | null) => string,
  lang: string,
): Promise<BrowserPlan> {
  if (samples.length === 0) return emptyPlan();
  const policy = await invoke<BrowserPolicySnapshot>("browser_settings").catch(() => null);
  const ai = effectiveBrowserAi(settings);
  const extras = ai.searchesAndDownloads && policy !== null && policy.enabled !== false;
  const ctx = await invoke<SegmentBrowserContext>("segment_browser_context", {
    frameIds: samples.map((f) => f.id),
    start: seg.startTime,
    end: seg.endTime,
    includeSearches: extras && policy?.recordSearch !== false,
    includeDownloads: extras && policy?.recordDownloads === true,
  }).catch(() => null);
  return planBrowserContext({ samples, appName, policy, ai, ctx: ctx && typeof ctx === "object" ? ctx : null, lang });
}

/** 一批帧里不能发的：属于当前被排除的网站的（excluded），问的时候已经删掉、删的时候没确认干净的（missing） */
export type FrameExclusion = Pick<BrowserPlan, "excluded" | "missing">;

/**
 * 策略已经读过（policy = null 表示没读到）之后，问数据层一批帧里哪些属于当前被排除的网站、哪些问的时候已经删掉而且
 * 删的时候没确认干净，和单段归纳同一道判断（planBrowserContext 的 excluded / missing）。关了接收也照样问（排除和接收开关无关）；
 * **上下文读不到（命令失败 / 返回的不是对象）时抛错**，读不到怎么办由调用方定：归纳 / 合并判定当作没有排除
 * （excludedBrowserFrames），AI 对话一律不发（browserExclusion.ts）。旧版数据 worker 不给 missingFrameIds，missing 是空的。
 * start / end 只用来取本时段的搜索词和下载，这里两样都不要，传这批帧的时间范围即可。
 */
export async function readExcludedFrames(
  samples: readonly Pick<FrameRow, "id" | "appId" | "windowTitle">[],
  start: number,
  end: number,
  policy: BrowserPolicySnapshot | null,
  appName: (id: string | null) => string = () => "",
): Promise<FrameExclusion> {
  if (samples.length === 0) return { excluded: new Set(), missing: new Set() };
  const ctx = await invoke<SegmentBrowserContext>("segment_browser_context", {
    frameIds: samples.map((f) => f.id),
    start,
    end,
    includeSearches: false,
    includeDownloads: false,
  });
  if (!ctx || typeof ctx !== "object") throw new Error("segment_browser_context returned no context");
  const { excluded, missing } = planBrowserContext({
    samples,
    appName,
    policy,
    ai: { use: false, searchesAndDownloads: false },
    ctx,
    lang: "",
  });
  return { excluded, missing };
}

/**
 * 一批帧里不能发的（合并判定也看图，发图前用它筛掉）：属于当前被排除的网站的，以及问的时候已经删掉、
 * 删的时候没确认干净的（图本来也读不出来了）。读不到策略或上下文时返回空集合。
 */
export async function excludedBrowserFrames(
  samples: readonly FrameRow[],
  start: number,
  end: number,
  appName: (id: string | null) => string = () => "",
): Promise<Set<number>> {
  if (samples.length === 0) return new Set();
  const policy = await invoke<BrowserPolicySnapshot>("browser_settings").catch(() => null);
  return readExcludedFrames(samples, start, end, policy, appName).then(
    ({ excluded, missing }) => new Set([...excluded, ...missing]),
    () => new Set<number>(),
  );
}

/** 这一段的截图都属于已排除的网站：不发给模型（标记失败，说明原因） */
export const ALL_EXCLUDED_ERROR = "这一段的截图都来自已排除的网站，没有发给 AI";
/** 有截图因为属于排除的网站没有发出去（finalize 的 warnings 里记一笔，诊断用） */
export const BROWSER_EXCLUDED_WARNING = "browser_excluded";

/** "#3" / "3" → 采样帧 id；解析失败原样保留。 */
export function normalizeSegmentRefs(structured: SegmentStructured, samples: FrameRow[]): SegmentStructured {
  const byIndex = (ref: string | undefined) => {
    if (!ref) return ref;
    const n = Number(ref.replace(/^#/, "").trim());
    const f = Number.isInteger(n) && n >= 1 ? samples[n - 1] : undefined;
    return f ? String(f.id) : ref;
  };
  return {
    ...structured,
    key_actions: structured.key_actions.map((a) => ({ ...a, ref_image: byIndex(a.ref_image) })),
    image_descriptions: (structured.image_descriptions ?? []).map((d) => ({
      ...d,
      from_file: byIndex(d.from_file) ?? d.from_file,
      to_file: byIndex(d.to_file) ?? d.to_file,
    })),
  };
}

/* ---------------- 自动归纳（对齐安卓端"实时增量"路径的桌面版） ---------------- */

// 模块级互斥：自动归纳与手动生成共用，避免同一窗口被并发归纳
let autoBusy = false;
export const isAutoRunning = () => autoBusy;

/**
 * 有手动操作在等锁。
 *
 * 自动归纳是后台行为，必须给手动操作让路——对齐安卓：常规动态链路上有
 * 十几处 shouldPauseRegularDynamicGeneration，一旦重建任务激活就地退出。
 * 合并上线后每段要跑「归纳 + 判定 + 合并总结」三次模型调用，一轮自动归纳
 * 动辄好几分钟；没有让路机制的话，用户点补全/重建只会一直等到超时报错。
 */
let manualWanted = false;
/** 自动路径在每个可中断点查它，为 true 就地收工把锁让出来 */
export const shouldYieldToManual = () => manualWanted;

/** 自动归纳当前这次请求的中止器：手动操作一举手就把它掐掉 */
let autoAbort: AbortController | null = null;
/** 中止原因的哨兵：据此区分「被手动操作抢占」和「真的失败了」 */
const YIELD_REASON = "__yield_to_manual__";
const isYieldAbort = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).includes(YIELD_REASON) ||
  String((e as { reason?: unknown })?.reason ?? "").includes(YIELD_REASON);

/**
 * 抢占这把互斥锁跑一段 AI 工作，跑完释放。
 *
 * 合并会**删除另一条段落**，所以任何能触发合并的入口都必须串行：
 * 两条链同时跑时，各自在几十秒前把 prev 读进了内存，后提交的那条会拿
 * 过期的内容覆盖先提交的结果，被删段的摘要就永久没了。
 * 强制合并是用户点出来的、不走 runDays，必须显式加锁。
 */
export async function withAiLock<T>(
  fn: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
  /** 等锁期间的进度回调与取消信号（动态页「现在归纳 / 重试」用：等自动归纳让出时要能看见、能停） */
  opts?: { onWait?: (waitedMs: number) => void; signal?: AbortSignal },
): Promise<T> {
  await acquireLock(waitMs, opts?.onWait, opts?.signal);
  try {
    return await fn();
  } finally {
    autoBusy = false;
  }
}

/**
 * 抢锁：先举手让自动归纳收工，再等它把锁放开。
 *
 * 等多久取决于「自动路径最长要多久才能到下一个让路点」。让路点已经铺到
 * 合并链路内部，剩下唯一不可打断的就是一次进行中的模型调用——实测一段
 * 7 图 + 结构化输出要 34 秒，最坏到 REQUEST_TIMEOUT_MS（3 分钟）。
 * 窗口取 200 秒盖住这个最坏值；正常情况下几十秒就拿到了，
 * 所以 onWait 要把等待过程显示出来，别让按钮看着像没反应。
 */
const LOCK_WAIT_MS = 200_000;

async function acquireLock(
  waitMs: number,
  onWait?: (waitedMs: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw cancellationError(signal);
  manualWanted = true;
  // 掐掉自动归纳正在跑的那次请求：它是后台工作，没理由让用户为它等半分钟。
  // 被掐的那一段保持 pending，下一轮自动归纳或补全会重跑
  autoAbort?.abort(new Error(YIELD_REASON));
  try {
    const started = Date.now();
    while (autoBusy && Date.now() - started < waitMs) {
      if (signal?.aborted) throw cancellationError(signal);
      onWait?.(Date.now() - started);
      if (!(await cancellableDelay(250, signal))) throw cancellationError(signal);
    }
    if (autoBusy) {
      throw new Error(
        `自动归纳超过 ${Math.round(waitMs / 1000)} 秒没有让出（可能正卡在一次很慢的模型调用上），请稍后重试`,
      );
    }
    autoBusy = true;
  } finally {
    manualWanted = false;
  }
}

/**
 * 自动补全某天的动态：规划窗口 → 逐个归纳 pending（不碰 failed，失败留给手动重试）。
 * AI 未配置或已有归纳在跑时静默返回。
 */
export async function autoRunDay(
  day: string,
  appName: (id: string | null) => string,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  if (autoBusy || manualWanted) return;
  const settings = await invoke<AiSettings>("ai_settings").catch(() => null);
  if (!settings || !isContextConfigured(settings, "segments")) return;
  autoBusy = true;
  autoAbort = new AbortController();
  try {
    await invoke("plan_segments", { day }).catch(() => {});
    const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => [] as SegmentRow[]);
    // 每轮限量：自动归纳是后台行为，不该长时间占满 CPU/额度（下一轮继续补）
    const AUTO_MAX_PER_TICK = 3;
    const pending = rows
      .filter((s) => s.status === "pending")
      .sort((a, b) => a.startTime - b.startTime)
      .slice(0, AUTO_MAX_PER_TICK);
    let done = 0;
    for (const seg of pending) {
      // 让路点：手动操作在等锁就立刻收工，剩下的下一轮再补
      if (manualWanted) break;
      try {
        await runSegment(settings, seg, appName, undefined, autoAbort.signal, { autoYield: true });
      } catch {
        /* 真失败已被 mark_segment_failed 记录；被抢占的那次保持 pending */
      }
      done += 1;
      // 和批量一样通知订阅方：时间线右栏、侧栏计数、动态页立刻看到新卡片，不用等 60 秒轮询
      patchRuntime({ revision: runtime.revision + 1 });
      onProgress?.(done, pending.length);
      if (manualWanted) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    autoAbort = null;
    autoBusy = false;
  }
}

/** 批量执行进度（补全/重建共用） */
export type BatchProgress = {
  dayLabel: string;
  dayIndex: number;
  dayTotal: number;
  segDone: number;
  segTotal: number;
  /** 当前正在归纳的窗口 id（UI 据此在对应卡片上显示流式文本） */
  segId?: number;
  /** 当前子步骤（归纳完成后进入合并判定/合并总结时显示） */
  stage?: string;
};

/* ---------------- 批量运行时状态（模块级，不随页面卸载消失） ---------------- */

/**
 * 批量补全/重建的进度住在模块里，而不是 Dynamics 组件的 state 里。
 *
 * 批量本身就是一个模块级的异步循环：切到别的页面时组件被卸载，
 * 状态跟着没了——回来看到的是「补全/重建」两个按钮，用户完全不知道
 * 后台还在跑，再点一次还会把正在跑的那次抢占掉。
 */
export type BatchRuntime = {
  kind: "backfill" | "rebuild";
  progress: BatchProgress;
  /** 用户已点停止，正在等待当前请求/子进程退出。 */
  cancelling: boolean;
  /** 最近一条流式响应（工具栏流水条） */
  ticker: string;
  /** 各窗口的流式文本（卡片里的流式区） */
  streamText: Record<number, string>;
};

type DynamicsRuntime = {
  batch: BatchRuntime | null;
  error: string | null;
  /** 段落数据发生变化的计数：页面据此刷新列表，不用再往下传回调 */
  revision: number;
};

let runtime: DynamicsRuntime = { batch: null, error: null, revision: 0 };
const runtimeListeners = new Set<() => void>();

export const subscribeDynamicsRuntime = (fn: () => void) => {
  runtimeListeners.add(fn);
  return () => {
    runtimeListeners.delete(fn);
  };
};
/** useSyncExternalStore 要求未变化时引用稳定：只在 patch 时换新对象 */
export const getDynamicsRuntime = () => runtime;

function patchRuntime(patch: Partial<DynamicsRuntime>) {
  runtime = { ...runtime, ...patch };
  runtimeListeners.forEach((fn) => fn());
}
export const clearDynamicsError = () => patchRuntime({ error: null });

function patchBatch(patch: Partial<BatchRuntime>) {
  if (!runtime.batch) return;
  patchRuntime({ batch: { ...runtime.batch, ...patch } });
}

/** 取流式文本的尾巴：折掉换行只留最新一小段，工具栏流水条是单行 */
const tailOf = (t: string, n = 200) => {
  const flat = t.replace(/\s+/g, " ").trim();
  return flat.length > n ? `…${flat.slice(-n)}` : flat;
};

/** 同一次应用运行内，单个窗口的失败重试上限（对齐安卓端的重试计数语义） */
const MAX_RETRY = 2;
const failCount = new Map<number, number>();
/** 用户显式重试单卡时清零，让它能再试 */
export const clearFailCount = (segId: number) => failCount.delete(segId);

let batchCancel = false;
let batchAbort: AbortController | null = null;
/** 中止批量补全/重建：立即断掉正在进行的那一段的流，并停止后续。 */
export const cancelBatch = () => {
  if (!runtime.batch || runtime.batch.cancelling) return;
  batchCancel = true;
  patchBatch({
    cancelling: true,
    ticker: "正在停止当前请求…",
    progress: { ...runtime.batch.progress, stage: "正在停止…" },
  });
  batchAbort?.abort();
};

/** 所有有截图的日期（旧 → 新），供「全部」范围使用。 */
export async function listAllDays(): Promise<string[]> {
  const stats = await invoke<{ days: { day: string }[] }>("home_stats").catch(() => null);
  return (stats?.days ?? []).map((d) => d.day).sort();
}

/**
 * 批量补全/重建（对齐安卓端 backfillToLatest / DynamicRebuildService）：
 * 逐天顺序执行；rebuild 时先删该天全部窗口与结果再重新规划归纳。
 * 与自动归纳共用互斥；cancelBatch() 可中止。
 */
export async function runDays(
  days: string[],
  opts: { rebuild: boolean; appName: (id: string | null) => string },
): Promise<void> {
  const kind = opts.rebuild ? "rebuild" : "backfill";
  const setProgress = (p: BatchProgress) => {
    if (runtime.batch) patchBatch({ progress: p });
    else patchRuntime({ batch: { kind, progress: p, cancelling: false, ticker: "", streamText: {} } });
  };
  // 中止器必须在抢锁之前就存在：用户可能在“等自动归纳让出”阶段立刻点停止。
  batchCancel = false;
  const controller = new AbortController();
  batchAbort = controller;
  let lockAcquired = false;
  // 一进来就建立运行时状态：用户可能立刻切走，切回来要能看到「在跑」
  patchRuntime({
    error: null,
    batch: {
      kind,
      progress: { dayLabel: days[0] ?? "", dayIndex: 0, dayTotal: days.length, segDone: 0, segTotal: 0 },
      cancelling: false,
      ticker: "",
      streamText: {},
    },
  });
  try {
    // 手动操作优先：举手让自动归纳收工，再接管这把锁
    await acquireLock(
      LOCK_WAIT_MS,
      (ms) =>
        setProgress({
          dayLabel: days[0] ?? "",
          dayIndex: 0,
          dayTotal: days.length,
          segDone: 0,
          segTotal: 0,
          stage: `等自动归纳让出当前这一段… ${Math.round(ms / 1000)}s`,
        }),
      controller.signal,
    );
    lockAcquired = true;
  } catch (e) {
    if (batchAbort === controller) batchAbort = null;
    patchRuntime({
      batch: null,
      error: controller.signal.aborted ? null : e instanceof Error ? e.message : String(e),
    });
    return;
  }
  const settings = await invoke<AiSettings>("ai_settings").catch(() => null);
  if (controller.signal.aborted) {
    if (lockAcquired) autoBusy = false;
    if (batchAbort === controller) batchAbort = null;
    patchRuntime({ batch: null });
    return;
  }
  // 手动触发的批量必须报错而不是静默返回：没配 AI 时点重建什么都不发生，
  // 用户只会以为按钮坏了（自动归纳那条路径静默是对的，它是后台行为）
  if (!settings || !isContextConfigured(settings, "segments")) {
    if (lockAcquired) autoBusy = false;
    if (batchAbort === controller) batchAbort = null;
    patchRuntime({ batch: null, error: "尚未配置动态归纳的提供商，请先到设置里配置" });
    return;
  }
  // 因等待提供商恢复而续跑过的段：每段只给一次机会
  const resumeTried = new Set<number>();
  try {
    for (let i = 0; i < days.length; i++) {
      if (batchCancel || controller.signal.aborted) break;
      const day = days[i];
      if (opts.rebuild) {
        await invoke("reset_day_segments", { day });
        if (batchCancel || controller.signal.aborted) break;
      }
      // 规划失败必须冒泡：重建已经删了这一天，静默吞掉会让用户看到"没有记录"
      // 却查不出原因（摘要已物理删除）
      await invoke("plan_segments", { day });
      if (batchCancel || controller.signal.aborted) break;
      const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => [] as SegmentRow[]);
      if (batchCancel || controller.signal.aborted) break;
      const targets = rows
        .filter((s) => {
          if (s.status === "pending") return true;
          if (opts.rebuild) return false;
          // 补全时重试失败段，但跳过重试已达上限的（否则每次点补全都把
          // 历史失败全部重跑一遍，白烧额度）
          return s.status === "failed" && (failCount.get(s.id) ?? 0) < MAX_RETRY;
        })
        .sort((a, b) => a.startTime - b.startTime);
      for (let j = 0; j < targets.length; j++) {
        if (batchCancel || controller.signal.aborted) break;
        const emit = (stage?: string) =>
          setProgress({
            dayLabel: day,
            dayIndex: i + 1,
            dayTotal: days.length,
            segDone: j,
            segTotal: targets.length,
            segId: targets[j].id,
            stage,
          });
        emit();
        try {
          await runSegment(
            settings,
            targets[j],
            opts.appName,
            (partial) => {
              if (controller.signal.aborted) return;
              const id = targets[j].id;
              patchBatch({
                ticker: tailOf(partial),
                streamText: { ...(runtime.batch?.streamText ?? {}), [id]: partial },
              });
            },
            controller.signal,
            // 合并的阶段文案也进流水条（它的 token 流走的是上面那条 onDelta）
            {
              onMergeProgress: (_s, detail) => {
                if (controller.signal.aborted) return;
                emit(detail);
                patchBatch({ ticker: detail });
              },
            },
          );
          resumeTried.delete(targets[j].id);
        } catch (e) {
          // 用户停止不是模型失败：不探活、不累计失败次数，也不把 pending 卡片
          // 标红；当前 CLI/API 请求已经由同一个 signal 直接中断。
          if (batchCancel || controller.signal.aborted) break;
          const seg = targets[j];
          const why = e instanceof Error ? e.message : String(e);
          // 失败后先分清是「这一段的偶发问题」还是「提供商整个挂了」——
          // 移植安卓 handleDayFailure 的失败探活：探活通过就继续往下跑，
          // 探活不通过说明是提供商，继续跑只会把剩下几十段全标成失败
          emit("失败，正在测试提供商是否可用…");
          patchBatch({ ticker: "失败，正在测试提供商是否可用…" });
          const probe = await probeProvider(settings, controller.signal);
          if (probe.ok) {
            failCount.set(seg.id, (failCount.get(seg.id) ?? 0) + 1);
          } else {
            // 提供商挂了：等它回来（每 20 秒探一次），恢复后从失败这一段续跑。
            // 每段只续跑一次，避免恢复→再挂时原地打转
            const recovered = await waitForProvider(
              settings,
              (waited) => {
                const t = `提供商无响应，等待恢复… ${Math.round(waited / 1000)}s`;
                emit(t);
                patchBatch({ ticker: t });
              },
              controller.signal,
            );
            if (recovered && !resumeTried.has(seg.id)) {
              resumeTried.add(seg.id);
              j -= 1; // 重跑这一段
              continue;
            }
            failCount.set(seg.id, (failCount.get(seg.id) ?? 0) + 1);
            if (!batchCancel) {
              throw new Error(
                `提供商持续不可用，已停止（最后一次：${probe.error ?? why}）。` +
                  `已完成的部分不受影响，稍后点「补全」可以接着跑。`,
              );
            }
          }
        }
        // 段落数据变了（合并还可能删掉别的卡片），让订阅方刷新列表
        patchRuntime({ revision: runtime.revision + 1 });
        if (!(await cancellableDelay(1000, controller.signal))) break;
      }
      patchRuntime({ revision: runtime.revision + 1 });
    }
  } catch (e) {
    // 页面可能已经被切走，没人接得住这个 reject——错误必须留在 store 里
    if (!controller.signal.aborted) patchRuntime({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (lockAcquired) autoBusy = false;
    if (batchAbort === controller) batchAbort = null;
    patchRuntime({ batch: null, revision: runtime.revision + 1 });
  }
}

/** 跑一个窗口的归纳并落库。抛错前会先 mark_segment_failed。 */
export async function runSegment(
  settings: AiSettings,
  seg: SegmentRow,
  appName: (id: string | null) => string,
  /** 流式回调：生成过程中的部分摘要（UI 实时展示） */
  onDelta?: (partialSummary: string) => void,
  /** 中止信号：用户点停止时立即断流，而不是等当前段跑完 */
  signal?: AbortSignal,
  /** merge=false 用于「只重跑这一段」的场景，避免顺手改动相邻事件 */
  opts?: {
    merge?: boolean;
    /** 自动路径专用：手动操作在等锁时跳过合并，尽快把锁让出去 */
    autoYield?: boolean;
    onMergeProgress?: (stage: string, detail: string, segId: number) => void;
  },
): Promise<void> {
  let timeout: { signal: AbortSignal; done: () => void } | null = null;
  try {
    if (seg.samples.length === 0) throw new Error("该窗口没有采样帧");
    const ctx = resolveContext(settings, "segments");
    if (!ctx) throw new Error("尚未配置动态归纳的提供商");

    // 输出语言跟随界面语言；上一条动态（≤30 分钟）给模型做「接着」的衔接
    const lang = await resolveOutputLanguage();

    // 浏览器扩展：构建前重读策略。当前被排除的网站的截图整张拿掉（在抽稀之前，名额留给能发的图），
    // 其余按设置给浏览器的图附上站点 + 标签标题。
    // seg.samples 是批量开始时读的，之后可能删掉了一些（删应用、历史过期在两批之间让排着的命令先跑）：删的时候没确认干净的
    // （browser.missing）看不出是不是排除的网站，窗口标题、图都不发
    const browser = await loadBrowserPlan(settings, seg, seg.samples, appName, lang.tag);
    const present = browser.missing.size ? seg.samples.filter((f) => !browser.missing.has(f.id)) : seg.samples;
    if (present.length === 0) throw new Error("该窗口没有采样帧");
    let samples = browser.excluded.size ? present.filter((f) => !browser.excluded.has(f.id)) : present;
    if (samples.length === 0) throw new Error(ALL_EXCLUDED_ERROR);
    // 采样超上限时均匀抽稀
    if (samples.length > IMAGE_HARD_LIMIT) {
      const all = samples;
      const stride = all.length / IMAGE_HARD_LIMIT;
      samples = Array.from({ length: IMAGE_HARD_LIMIT }, (_, i) => all[Math.floor(i * stride)]);
    }

    const prev = await loadPreviousEvent(seg);
    const addon = settings.promptAddons?.segments?.trim().slice(0, 500);
    const prompt = buildSegmentPrompt({
      lang,
      start: seg.startTime,
      end: seg.endTime,
      samples: samples.map((f) => ({
        capturedAt: f.capturedAt,
        app: appName(f.appId),
        title: f.windowTitle,
        page: browser.pages.get(f.id) ?? null,
      })),
      prev,
      addon,
      searches: browser.searches,
      downloads: browser.downloads,
    });

    let object: SegmentModelOutputV2;
    let usage: AiUsage = {};
    const pricing = {
      inputPricePerMillion: ctx.inputPricePerMillion,
      outputPricePerMillion: ctx.outputPricePerMillion,
    };
    if (isCliProviderType(ctx.entry.provider)) {
      // 本地 CLI：不能塞 base64，改为给绝对路径让它用 Read 工具逐张看图；CLI 没有单独的 system 槽位，拼在最前面
      const result = await runSegmentViaCli(
        ctx.entry,
        ctx.model,
        `${prompt.system}\n\n${prompt.user}`,
        samples,
        onDelta,
        signal,
        prompt.frame,
      );
      object = result.value;
      usage = applyPricing(result.usage, pricing);
    } else {
      if (!ctx.model) throw new Error("尚未配置动态归纳的模型");
      const images = await Promise.all(
        samples.map((f) => invoke<string>("frame_image_base64", { id: f.id, maxDim: 1024 })),
      );
      const model = buildModel(ctx.entry, ctx.model);
      // 流内错误（401/429/中断）不会让 partialObjectStream 抛出，只能靠 onError 捕获
      let streamErr: unknown = null;
      // 请求超时：没有超时的话网关半开着连接能把这一段永久挂住
      timeout = withTimeout(signal, REQUEST_TIMEOUT_MS);
      const res = streamObject({
        model,
        schema: generationSchema(segmentSchemaFor(prompt.frame), segmentSchemaFor(prompt.frame, true)),
        abortSignal: timeout.signal,
        maxRetries: MAX_REQUEST_RETRIES,
        onError: ({ error }) => {
          streamErr = error;
        },
        system: prompt.system,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt.user },
              ...images.map((b64) => ({ type: "image" as const, image: b64, mediaType: "image/jpeg" })),
            ],
          },
        ],
      });
      // 必须无条件消费：AI SDK 的 object promise 只在流被拉到 finish 才 settle，
      // 没有消费者时 TransformStream 不推进，await res.object 会永久挂起。
      // 流式预览 = 「标题\n正文」：标题先出来，卡片第一行先有字
      let last = "";
      for await (const partial of res.partialObjectStream) {
        const text = previewSegment(partial);
        if (text && text !== last) {
          last = text;
          onDelta?.(text);
        }
      }
      if (streamErr) throw streamErr instanceof Error ? streamErr : new Error(String(streamErr));
      object = await res.object;
      usage = applyPricing(
        normalizeSdkUsage(await res.usage, await res.providerMetadata.catch(() => undefined)),
        pricing,
      );
      timeout.done();
      timeout = null;
    }

    // 先记账再做业务校验：即使模型返回了空摘要导致本段被标为失败，这次调用的
    // token/金额也已经真实发生，不能从统计中消失。
    await recordAiUsage({
      segmentId: seg.id,
      operation: "segment_summary",
      entry: ctx.entry,
      model: ctx.model,
      usage,
    }).catch(() => {});

    // 只有标题和正文都为空才算失败（"null" 字面量也算空：存进去卡片会显示 "null"）。
    // 逐图描述漏图、序号越界、类别不是键之类的问题都在这里修好并记进 warnings，不再让整段失败重跑
    const finalized = finalizeSegmentV2(object, samples, { lang: lang.tag, appName, segEnd: seg.endTime });
    if (browser.excluded.size && !finalized.structured.warnings.includes(BROWSER_EXCLUDED_WARNING)) {
      finalized.structured.warnings.push(BROWSER_EXCLUDED_WARNING);
    }
    // 这段文字是看着哪些图写的：以后把某个网站加进排除，AI 对话据此判断这段摘要还能不能发（segmentExclusion.ts）
    finalized.structured.seen_frames = samples.map((f) => String(f.id));
    const saved = ctx;
    const structuredJson = JSON.stringify(finalized.structured);
    await invoke("save_segment_result", {
      segmentId: seg.id,
      aiProvider: saved.entry.name || saved.entry.provider,
      aiModel: saved.model,
      outputText: finalized.outputText,
      structuredJson,
      categories: finalized.categoriesJson,
    });

    // 归纳完成后立刻尝试向前合并（对齐安卓：合并是归纳链路的一步，不是独立任务）。
    // 合并失败不影响本段——摘要已经落库了，合并只是锦上添花。
    if (opts?.merge !== false && !(opts?.autoYield && manualWanted)) {
      const fresh: SegmentRow = {
        ...seg,
        status: "completed",
        error: null,
        result: {
          aiProvider: saved.entry.name || saved.entry.provider,
          aiModel: saved.model,
          outputText: finalized.outputText,
          structuredJson,
          categories: finalized.categoriesJson,
        },
      };
      const { tryMergeBackward } = await import("./merge");
      await tryMergeBackward(settings, fresh, appName, {
        onProgress: opts?.onMergeProgress,
        // 合并的流和归纳共用一条通道：卡片里的流式区与工具栏流水都能吃到
        onStream: onDelta,
        signal,
        // 自动路径：合并链路内部也要能让路，否则递归几轮就把锁攥住好几分钟
        shouldYield: opts?.autoYield ? () => manualWanted : undefined,
      }).catch(() => {});
    }
  } catch (e) {
    // 被手动操作抢占：这一段保持 pending 等下次重跑，不能记成失败——
    // 否则用户每点一次补全都白白多出一条失败卡片
    if (isYieldAbort(e) || signal?.aborted) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    // 卡片上直接显示原始 SDK 文案的话，用户没法判断是自己配错了还是对方挂了
    const shown = isUpstreamError(e) ? `提供商暂时不可用，稍后重试即可：${msg}` : msg;
    await invoke("mark_segment_failed", { segmentId: seg.id, error: shown.slice(0, 500) }).catch(() => {});
    throw e;
  } finally {
    timeout?.done();
  }
}
