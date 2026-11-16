/**
 * 动态向前合并：把语义上属于同一件事的相邻时间窗收敛成一条更长的动态。
 *
 * 移植自安卓 SegmentSummaryManager.tryCompareAndMergeBackward，保留它的四段式：
 *   找上一事件 → 硬限制预检 → AI 判定 same_event → 生成合并总结并落库 → 继续向前递归。
 *
 * schema v2（prompt.md §7）：
 * - 判定仍然看图（≤16 张），文字部分给两边的标题 / 正文 / 经过 / 类别（老格式的一边走 eventVM 适配），reason 用输出语言写；
 * - 合并总结是**纯文字**调用：输入是展平后的每一段原始事件（已合并的一边只带它的 originals[]，不带合并后的正文，
 *   以后再合并也不会「总结的总结」），不发图片；
 * - 落库成 v2：originals[] 保留每一段的全部内容（标题、正文、经过、涉及、记下的、敏感操作…），经过的引用解析回原始事件的时间，
 *   涉及 / 敏感操作由代码合并（不靠模型，敏感操作一条都不会丢），逐图描述从两边继承；正文里**不再**追加 `<!--sm:original-->`；
 * - 合并总结那次调用失败或者什么都没写：用原始事件拼出一条（标题取最长的那段，正文按时间把每段的正文接起来，经过首尾相接），
 *   merge.source = "fallback"——判定已经说是同一件事，内容一个字都不丢。
 * - 「设置 › 浏览器」里排除的网站：判定的图先拿掉这些截图；两边已有的文字（标题、正文、经过、原文）也是看着截图写的，
 *   每次发之前按 AI 对话同一条规则现查（segmentExclusion.ts segmentTextBlocks）。有一边看过的截图里现在有属于排除网站的、
 *   删了无法确认的、或者判断不了：判定里这一边只给时间、应用、截图数和不涉及那些截图的经过（文字和截图都发不了就不判定，
 *   MERGE_SIDE_WITHHELD）；合并总结不调模型，直接用原始事件在本地拼一条（同上面的兜底，warnings 记 text_withheld）。
 * 输出语言跟随界面语言（outputLanguage.ts），不写死中文。
 *
 * 两条不能动的约定：
 * 1. **原始事件必须保留**。合并会物理删除上一段，它的内容只剩下当前段的 originals[]；丢了就再也找不回来。
 * 2. **判定过程要留痕**。无论合并与否都写 merge_decision_*，否则用户问「为什么这两条没合并」时没有任何答案。
 */
import { invoke } from "../platform";
import { streamObject } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import { buildModel, isCliProviderType, resolveContext, type AiSettings } from "./provider";
import { runViaCli } from "./cliSegments";
import { applyPricing, normalizeSdkUsage, recordAiUsage, type AiCallResult } from "./usage";
import {
  L,
  MAX_REQUEST_RETRIES,
  REQUEST_TIMEOUT_MS,
  excludedBrowserFrames,
  generationSchema,
  withTimeout,
  type SegmentRow,
  type SegmentStructured,
} from "./segments";
import { resolveOutputLanguage, type OutputLanguage } from "./outputLanguage";
import {
  CATEGORY_HINT,
  SCHEMA_TEXT,
  buildDecisionPrompt,
  buildMergeSummaryPrompt,
  type DecisionSide,
  type Frame,
  type MergeCandidate,
  type MergeOriginalInput,
} from "./segmentPrompt";
import {
  RESULT_VERSION,
  composeOutputText,
  foldKey,
  normalizeCategories,
  previewSegment,
  readKeyActions,
  readV2,
  seenFramesOf,
  splitMergedParts,
  type CategoryKey,
  type EntityV2,
  type FrameRefV2,
  type ImageDescriptionV2,
  type KeyActionV2,
  type OriginalV2,
  type SegmentResultV2,
  type StepV2,
} from "./segmentResult";
import { appsBySamples, cleanLine, cleanNarrative, cleanTitleText } from "./segmentFinalize";
import { segmentTextBlocks, sendableSteps, textSendable, type SegmentTextBlock } from "./segmentExclusion";
import { redactSecrets } from "./redact";
import { legacySteps, toEventVM, type StepVM } from "../pages/dynamics/eventVM";
import { clockToMs, parseStructured as parseUiStructured, partSpanOf, segCategories } from "../pages/dynamics/model";
import { segmentSections, splitHeadline, stripTitleRange } from "../timeline/segmentsView";

export { splitMergedParts } from "./segmentResult";

/** 单次请求送模型的图片硬上限（与归纳一致，对齐安卓 PROVIDER_IMAGE_HARD_LIMIT） */
const IMAGE_HARD_LIMIT = 16;
/** 向前递归的兜底上限：正常情况下跨度限制会先收敛，这里只防状态机意外自噬 */
const MAX_MERGE_ROUNDS = 50;
/** 代表截图候选最多列多少张（每段原始事件的代表截图，按时间） */
const MAX_CANDIDATES = 30;
/** 判定要看图，但两段的截图都属于当前被排除的网站：一张都不发，不判定（判定原因经 t() 显示） */
export const MERGE_ALL_EXCLUDED = "两段的截图都来自已排除的网站，没有发给 AI，无法判定";
/**
 * 有一边的摘要看过现在不能发的截图（排除的网站、删了无法确认的，或者判断不了），它能发的截图和经过也一样都没有：
 * 判定只剩时间和应用，不判定（判定原因经 t() 显示）
 */
export const MERGE_SIDE_WITHHELD = "有一段的截图和摘要都不能发给 AI（涉及已排除的网站，或者无法确认），无法判定";
/** 合并总结因为有一边的文字不能发、没有调模型，用原始事件在本地拼的（warnings 里记一笔，诊断用） */
export const TEXT_WITHHELD_WARNING = "text_withheld";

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

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/* ---------------- 老格式的读取（v1 行：三小节 Markdown、正文里用标记分隔原始事件） ---------------- */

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
 * 合并只从原事件继承逐图描述（合并总结不重新生成）。上一事件随后会被物理删除，
 * 因此这一步也是逐图描述（v2 还带 keywords）不丢失的最后保障。
 */
export function inheritedImageDescriptions(
  prevStructuredJson: string | null | undefined,
  curStructuredJson: string | null | undefined,
): ImageDescriptionV2[] {
  const all = [prevStructuredJson, curStructuredJson].flatMap((raw) => {
    const value = parseStructured(raw)?.image_descriptions;
    return Array.isArray(value) ? (value as ImageDescriptionV2[]) : [];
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
 * 老格式一段的「原始事件摘要」列表。段本身可能已经是合并结果（正文里有标记），这时第一段是合并后的总结、
 * 后面才是原始事件——只取后面的，否则每合并一次就把总结再嵌套一层。
 */
export function originalPartsOf(outputText: string | null, structuredJson: string | null): string[] {
  const parts = splitMergedParts(overallOf(structuredJson, outputText));
  if (parts.length === 0) return [];
  return parts.length > 1 ? parts.slice(1) : parts;
}

/* ---------------- 原始事件：展平（v2 / 老格式 / 已合并 / 未合并都变成 OriginalV2[]） ---------------- */

const stepOf = (s: StepVM): StepV2 => ({ start_ms: s.start, end_ms: s.end, label: s.label, detail: s.detail, highlight: s.highlight });

/** 老格式合并事件里的一段原始事件（三小节 Markdown）：时间来自「关键操作」的首末条目 */
function legacyPartOriginal(part: string, seg: SegmentRow): OriginalV2 {
  const sec = segmentSections(part);
  const span = partSpanOf(sec.keyActions);
  const start = span ? clockToMs(span.from, seg.startTime) : NaN;
  const end = span ? clockToMs(span.to, seg.startTime, true) : NaN;
  const lead = stripTitleRange(sec.lead).trim();
  const steps = legacySteps(sec.keyActions, seg.startTime, finite(end) ? end : seg.endTime)
    .filter((s) => s.timed)
    .map(stepOf);
  return {
    start_ms: start,
    end_ms: end,
    title: lead ? splitHeadline(lead)[0] : (steps[0]?.label ?? ""),
    overall_summary: lead,
    steps,
    entities: [],
    notes: sec.highlights,
    key_actions: [],
    categories: [],
    frames: [],
    lang: "zh-Hans",
    v: 1,
    legacy_markdown: part,
  };
}

/**
 * 一段（普通 / 已合并、v2 / 老格式）→ 展平的原始事件（时间正序）。
 * 已合并的 v2 段只给它的 originals[]（不带合并后的正文：以后的合并永远从原始事件写起）；
 * 老格式合并事件按标记拆开；普通老格式段经 eventVM 适配成一段（原文 Markdown 留在 legacy_markdown 里）。
 */
export function originalsOf(seg: SegmentRow, appName: (id: string | null) => string): OriginalV2[] {
  const json = seg.result?.structuredJson ?? null;
  const v2 = readV2(json);
  if (v2) {
    if (v2.originals?.length) return v2.originals.map((o) => ({ ...o }));
    return [
      {
        id: seg.id,
        start_ms: seg.startTime,
        end_ms: seg.endTime,
        title: v2.title,
        overall_summary: v2.overall_summary,
        steps: v2.steps,
        entities: v2.entities,
        notes: v2.notes,
        key_actions: v2.key_actions,
        categories: v2.categories,
        frames: v2.frames,
        lang: v2.lang,
        v: 2,
      },
    ];
  }
  const parts = splitMergedParts(overallOf(json, seg.result?.outputText ?? null));
  if (parts.length > 1) return parts.slice(1).map((p) => legacyPartOriginal(p, seg));
  const structured = parseStructured(json);
  const vm = seg.result ? toEventVM({ ...seg, status: "completed" }, appName) : null;
  const text = parts[0] ?? "";
  return [
    {
      id: seg.id,
      start_ms: seg.startTime,
      end_ms: seg.endTime,
      title: vm?.title ?? (text ? splitHeadline(stripTitleRange(text))[0] : ""),
      overall_summary: vm ? vm.narrative.join("\n\n") : text,
      steps: (vm?.steps ?? []).filter((s) => s.timed).map(stepOf),
      entities: [],
      notes: vm?.notes ?? [],
      key_actions: readKeyActions(structured?.key_actions),
      categories: segCategories(seg, parseUiStructured(json)),
      frames: (vm?.frames ?? []).map((f) => ({ frame: f.frameId })),
      lang: "zh-Hans",
      v: 1,
      ...(text ? { legacy_markdown: text } : {}),
    },
  ];
}

/** 一段的「敏感操作 / 涉及 / 应用」（整段的，已合并的 v2 段已经是并集） */
function sideFacts(seg: SegmentRow): { keyActions: KeyActionV2[]; entities: EntityV2[]; apps: string[] } {
  const json = seg.result?.structuredJson ?? null;
  const v2 = readV2(json);
  if (v2) return { keyActions: v2.key_actions, entities: v2.entities, apps: v2.apps };
  const s = parseStructured(json);
  const apps = Array.isArray(s?.apps) ? s!.apps.map((a) => String(a).trim()).filter(Boolean) : [];
  return { keyActions: readKeyActions(s?.key_actions), entities: [], apps };
}

/**
 * 一段在判定提示词里的样子：标题 / 正文 / 经过 / 类别（老格式走 eventVM）。
 * block 是这段文字现在要扣下的截图（segmentExclusion.ts segmentTextBlocks）：有要扣下的、或者判断不了（null）时，
 * 标题、正文、类别都不给，经过只给截图范围不涉及那些截图的（规则同 get_segment_result；老格式没有截图范围，一条都不给），
 * 另给应用和截图数（按样本算，不是看着截图写的）。
 */
export function decisionSideOf(seg: SegmentRow, appName: (id: string | null) => string, block: SegmentTextBlock): DecisionSide {
  const json = seg.result?.structuredJson ?? null;
  const v2 = readV2(json);
  const base = { start: seg.startTime, end: seg.endTime };
  if (!textSendable(block)) {
    const steps = v2 && block ? sendableSteps(v2.steps, block) : [];
    return {
      ...base,
      title: "",
      summary: "",
      steps: steps.map((s) => ({ start: s.start_ms, label: s.label })),
      categories: [],
      withheld: { apps: appsBySamples(seg.samples, appName), samples: seg.samples.length },
    };
  }
  if (v2) {
    return {
      ...base,
      title: v2.title,
      summary: v2.overall_summary,
      steps: v2.steps.map((s) => ({ start: s.start_ms, label: s.label })),
      categories: v2.categories,
    };
  }
  const vm = seg.result ? toEventVM({ ...seg, status: "completed" }, appName) : null;
  if (vm) {
    return {
      ...base,
      title: vm.title,
      summary: vm.narrative.join(" "),
      steps: vm.steps.filter((s) => s.timed).map((s) => ({ start: s.start, label: s.label })),
      categories: segCategories(seg, parseUiStructured(json)),
    };
  }
  return { ...base, title: "", summary: overallOf(json, seg.result?.outputText ?? null), steps: [], categories: [] };
}

/** 一张卡片实际包含的原始事件数。普通卡片是 1；v2 合并卡片 = originals.length；老格式按标记数。 */
export function sourceEventCount(seg: SegmentRow): number {
  const v2 = readV2(seg.result?.structuredJson ?? null);
  if (v2) return Math.max(1, v2.originals?.length ?? 0);
  return Math.max(1, originalPartsOf(seg.result?.outputText ?? null, seg.result?.structuredJson ?? null).length);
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

/* ---------------- schema（describe 跟着提示词的语言；strict 发给模型，lenient 校验） ---------------- */

function buildDecisionSchema(frame: Frame, lenient: boolean) {
  const tx = SCHEMA_TEXT[frame];
  return z.object({
    // reason 先生成，合并判定阶段顶部流水能尽早出现真实响应。
    reason: L(lenient, z.string().describe(tx.reason), ""),
    same_event: L(lenient, z.boolean().describe(tx.sameEvent), false),
    primary_activity: L(lenient, z.string().describe("watching|reading|browsing|shopping|working|studying|gaming|chatting|other"), "other"),
  });
}

/** 合并总结 v2（prompt.md §7.2）：不输出涉及 / 敏感操作 / 逐图描述（代码从原始事件合并） */
function buildMergeSummarySchema(frame: Frame, lenient: boolean) {
  const tx = SCHEMA_TEXT[frame];
  return z.object({
    title: L(lenient, z.string().describe(tx.title), ""),
    overall_summary: L(lenient, z.string().describe(tx.summary), ""),
    steps: L(
      lenient,
      z.array(
        z.object({
          from_step: z.string().describe(tx.stepRef),
          to_step: L(lenient, z.string().describe(tx.stepRef), ""),
          label: L(lenient, z.string().describe(tx.label), ""),
          detail: L(lenient, z.string().describe(tx.detail), ""),
          highlight: L(lenient, z.boolean().describe(tx.highlight), false),
        }),
      ),
      [],
    ),
    notes: L(lenient, z.array(z.string()), []),
    categories: L(lenient, z.array(z.string()).describe(CATEGORY_HINT), []),
    frames: L(
      lenient,
      z.array(z.object({ candidate: z.string().describe(tx.candidate), note: L(lenient, z.string().optional().describe(tx.frameNote), undefined) })),
      [],
    ),
  });
}

const schemaCache = new Map<string, z.ZodType>();
function cached<T extends z.ZodType>(key: string, make: () => T): T {
  let s = schemaCache.get(key) as T | undefined;
  if (!s) schemaCache.set(key, (s = make()));
  return s;
}
export const decisionSchemaFor = (frame: Frame, lenient = false) => cached(`d:${frame}:${lenient}`, () => buildDecisionSchema(frame, lenient));
export const mergeSummarySchemaFor = (frame: Frame, lenient = false) =>
  cached(`m:${frame}:${lenient}`, () => buildMergeSummarySchema(frame, lenient));
type Decision = z.infer<ReturnType<typeof buildDecisionSchema>>;
export type MergeSummaryOutput = z.infer<ReturnType<typeof buildMergeSummarySchema>>;

/* ---------------- 合并总结的输入（纯文字） ---------------- */

/** 「Google Chrome 49%、Claude 32%、其他 12%」：按样本数，前 4 个应用 + 其他 */
export function sharesText(samples: readonly FrameRow[], appName: (id: string | null) => string, frame: Frame): string {
  if (!samples.length) return "";
  const counts = new Map<string, number>();
  for (const f of samples) {
    const name = appName(f.appId)?.trim() || "?";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const pct = (n: number) => Math.max(1, Math.round((n / samples.length) * 100));
  const head = ranked.slice(0, 4).map(([n, c]) => `${n} ${pct(c)}%`);
  const rest = ranked.slice(4).reduce((n, [, c]) => n + c, 0);
  if (rest > 0) head.push(`${frame === "zh" ? "其他" : "other"} ${pct(rest)}%`);
  return head.join(frame === "zh" ? "、" : ", ");
}

/** 原始事件 → 提示词里的一段（没有时间的老格式原始事件借用整张卡片的时间） */
function promptOriginal(o: OriginalV2, fallback: { start: number; end: number }): MergeOriginalInput {
  const start = finite(o.start_ms) ? o.start_ms : fallback.start;
  const end = finite(o.end_ms) ? o.end_ms : fallback.end;
  return {
    start,
    end,
    title: o.title,
    summary: o.overall_summary,
    steps: o.steps.map((s) => ({ start: s.start_ms, end: s.end_ms, label: s.label, detail: s.detail })),
    notes: o.notes,
    categories: o.categories,
  };
}

/** 代表截图候选 c1…cN：每段原始事件的代表截图（按时间），能在样本里找到的带上时间和应用 */
export function mergeCandidates(
  originals: readonly OriginalV2[],
  samples: readonly FrameRow[],
  appName: (id: string | null) => string,
): { list: MergeCandidate[]; frameOf: Map<string, string> } {
  const byId = new Map(samples.map((f) => [String(f.id), f]));
  const list: MergeCandidate[] = [];
  const frameOf = new Map<string, string>();
  const seen = new Set<string>();
  for (const o of originals) {
    for (const fr of o.frames) {
      if (list.length >= MAX_CANDIDATES) break;
      if (seen.has(fr.frame)) continue;
      seen.add(fr.frame);
      const f = byId.get(fr.frame);
      const id = `c${list.length + 1}`;
      list.push({ id, at: f?.capturedAt ?? (finite(o.start_ms) ? o.start_ms : 0), app: f ? appName(f.appId) : "", ...(fr.note ? { note: fr.note } : {}) });
      frameOf.set(id, fr.frame);
    }
  }
  return { list, frameOf };
}

/* ---------------- 合并结果（纯函数：模型输出 + 原始事件 → v2 落库结构） ---------------- */

export type MergeBuildInput = {
  /** 展平、按时间排好的原始事件 */
  originals: OriginalV2[];
  /** 两边整段的事实（敏感操作 / 涉及 / 应用）：已合并的一边已经是并集 */
  sides: { keyActions: KeyActionV2[]; entities: EntityV2[]; apps: string[] }[];
  imageDescriptions: ImageDescriptionV2[];
  candidates: Map<string, string>;
  samples: readonly FrameRow[];
  appName: (id: string | null) => string;
  lang: string;
  start: number;
  end: number;
  /** 两边写文字时看过的截图的并集（mergedSeenFrames）；有一边不知道就是 null，落库时不写 seen_frames */
  seen?: string[] | null;
  /** 有一边的文字不能发，合并总结没有调模型（out = null）：warnings 记 text_withheld */
  textWithheld?: boolean;
};

/**
 * 合并后的文字是两边原文拼起来、再由纯文字调用改写的（合并判定看的图不进正文），所以看过的截图 = 两边的并集。
 * 有一边没记（老数据）就不知道：返回 null，AI 对话按全部样本判断。
 */
export function mergedSeenFrames(...sides: readonly SegmentRow[]): string[] | null {
  const out = new Set<string>();
  for (const side of sides) {
    const seen = seenFramesOf(side.result?.structuredJson ?? null);
    if (!seen) return null;
    for (const id of seen) out.add(String(id));
  }
  return [...out];
}

const duration = (o: OriginalV2) => (finite(o.start_ms) && finite(o.end_ms) ? Math.max(0, o.end_ms - o.start_ms) : 0);

/** 原始事件的类别按时长加权合并（时长最长的类别在前） */
function weightedCategories(originals: readonly OriginalV2[]): CategoryKey[] {
  const w = new Map<CategoryKey, number>();
  for (const o of originals) {
    const keys = normalizeCategories(o.categories).keys;
    const d = duration(o) || 1;
    keys.forEach((k, i) => w.set(k, (w.get(k) ?? 0) + d / (i + 1)));
  }
  const out = [...w.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  if (out.length > 1 && out.includes("other")) out.splice(out.indexOf("other"), 1);
  return out.length ? out : ["other"];
}

/** 经过的引用：「2.1」= 第 2 段的第 1 步；「4」= 第 4 段整段。认不出来返回 null */
export function resolveStepRef(
  raw: unknown,
  originals: readonly OriginalV2[],
): { start: number; end: number; from?: string; to?: string; label: string } | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const m = /^\s*(?:\[|#|step\s*|经过\s*|段\s*)?(\d{1,3})(?:\s*[.．]\s*(\d{1,3}))?\s*\]?\s*$/i.exec(String(raw));
  if (!m) return null;
  const o = originals[Number(m[1]) - 1];
  if (!o) return null;
  if (m[2] == null) {
    if (!finite(o.start_ms)) return null;
    return { start: o.start_ms, end: finite(o.end_ms) ? o.end_ms : o.start_ms, label: o.title, from: o.frames[0]?.frame };
  }
  const s = o.steps[Number(m[2]) - 1];
  if (!s || !finite(s.start_ms)) return null;
  return { start: s.start_ms, end: finite(s.end_ms) ? s.end_ms : s.start_ms, from: s.from_frame, to: s.to_frame, label: s.label };
}

function unionEntities(sides: MergeBuildInput["sides"]): EntityV2[] {
  const out: EntityV2[] = [];
  const seen = new Set<string>();
  for (const e of sides.flatMap((s) => s.entities)) {
    const key = `${e.type}\u0000${foldKey(e.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function unionKeyActions(sides: MergeBuildInput["sides"]): KeyActionV2[] {
  const out: KeyActionV2[] = [];
  const seen = new Set<string>();
  for (const a of sides.flatMap((s) => s.keyActions)) {
    const key = `${a.type}\u0000${a.ref_ms ?? a.ref_time ?? ""}\u0000${a.ref_ms == null && !a.ref_time ? a.detail : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out.sort((a, b) => (finite(a.ref_ms) ? (finite(b.ref_ms) ? a.ref_ms - b.ref_ms : -1) : finite(b.ref_ms) ? 1 : 0));
}

const uniq = (xs: readonly string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/** 代表截图兜底：最长的那段原始事件的封面 → 第一段的封面 → 样本中间那张 */
function fallbackFrames(inp: MergeBuildInput): FrameRefV2[] {
  const longest = [...inp.originals].sort((a, b) => duration(b) - duration(a))[0];
  const cover = longest?.frames[0] ?? inp.originals.find((o) => o.frames.length)?.frames[0];
  if (cover) return [{ frame: cover.frame }];
  const mid = inp.samples[Math.floor(inp.samples.length / 2)];
  return mid ? [{ frame: String(mid.id) }] : [];
}

/**
 * 合并后的 v2 结构。out = null（调用失败）或标题正文都是空的：用原始事件拼一条（merge.source = "fallback"）。
 * 文本字段和单段一样过清理和秘密遮蔽。
 */
export function buildMergedV2(out: Partial<MergeSummaryOutput> | null, inp: MergeBuildInput): {
  structured: SegmentResultV2;
  outputText: string;
  categoriesJson: string;
} {
  const lang = inp.lang;
  const warnings = new Set<string>();
  const originals = inp.originals;
  let title = out ? redactSecrets(cleanTitleText(typeof out.title === "string" ? out.title : ""), lang) : "";
  let summary = out ? redactSecrets(cleanNarrative(typeof out.overall_summary === "string" ? out.overall_summary : "", lang), lang) : "";
  const fallback = !title && !summary;
  if (out && fallback) warnings.add("merge_empty");
  if (inp.textWithheld) warnings.add(TEXT_WITHHELD_WARNING);

  let steps: StepV2[] = [];
  let notes: string[] = [];
  let categories: CategoryKey[];
  let frames: FrameRefV2[] = [];

  if (fallback) {
    const longest = [...originals].sort((a, b) => duration(b) - duration(a))[0];
    title = longest?.title || originals.find((o) => o.title)?.title || "";
    summary = originals.map((o) => o.overall_summary.trim()).filter(Boolean).join("\n\n");
    if (!title) title = splitHeadline(summary)[0];
    steps = originals.flatMap((o) => o.steps);
    notes = uniq(originals.flatMap((o) => o.notes));
    categories = weightedCategories(originals);
  } else {
    if (!title) {
      title = splitHeadline(summary)[0].replace(/[。！？.!?，,；;：:、\s]+$/, "").trim();
      warnings.add("title_from_summary");
    }
    for (const s of Array.isArray(out!.steps) ? out!.steps : []) {
      if (!s || typeof s !== "object") continue;
      let a = resolveStepRef(s.from_step, originals);
      let b = resolveStepRef(s.to_step, originals);
      if (!a && !b) {
        warnings.add("bad_ref");
        continue;
      }
      a ??= b!;
      b ??= a;
      if (b.start < a.start) [a, b] = [b, a];
      let label = cleanLine(s.label, lang);
      let detail = cleanLine(s.detail, lang);
      if (!label && !detail) label = a.label;
      if (!label) [label, detail] = [detail, ""];
      if (detail === label) detail = "";
      steps.push({
        ...(a.from ? { from_frame: a.from } : {}),
        ...((b.to ?? b.from) ? { to_frame: b.to ?? b.from } : {}),
        start_ms: a.start,
        end_ms: Math.max(a.end, b.end),
        label,
        detail,
        highlight: s.highlight === true,
      });
    }
    // 模型写了经过却一条都对不上：退回原始事件首尾相接的经过（时间线不能空着）
    if (!steps.length && Array.isArray(out!.steps) && out!.steps.length) steps = originals.flatMap((o) => o.steps);
    notes = uniq((Array.isArray(out!.notes) ? out!.notes : []).map((n) => cleanLine(n, lang)));
    // 「记下的」要合并各段、不新增：模型一条都没给就直接用各段的并集
    if (!notes.length) notes = uniq(originals.flatMap((o) => o.notes));
    const cats = normalizeCategories(out!.categories);
    categories = Array.isArray(out!.categories) && out!.categories.length ? cats.keys : weightedCategories(originals);
    if (cats.repaired) warnings.add("category");
    const seen = new Set<string>();
    for (const f of Array.isArray(out!.frames) ? out!.frames : []) {
      const id = typeof f?.candidate === "string" ? inp.candidates.get(f.candidate.trim().toLowerCase()) : undefined;
      if (!id) {
        warnings.add("bad_ref");
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const note = cleanLine(f.note, lang);
      frames.push({ frame: id, ...(note ? { note } : {}) });
    }
  }
  steps.sort((x, y) => (finite(x.start_ms) && finite(y.start_ms) ? x.start_ms - y.start_ms : 0));
  if (!frames.length) {
    frames = fallbackFrames(inp);
    warnings.add("frames_derived");
  }
  const apps = uniq(inp.sides.flatMap((s) => s.apps));
  const structured: SegmentResultV2 = {
    v: RESULT_VERSION,
    lang,
    title,
    overall_summary: summary,
    steps,
    entities: unionEntities(inp.sides),
    notes,
    key_actions: unionKeyActions(inp.sides),
    categories,
    frames,
    image_descriptions: inp.imageDescriptions,
    apps: apps.length ? apps : appsBySamples(inp.samples, inp.appName),
    warnings: [...warnings],
    originals,
    merge: { source: fallback ? "fallback" : "text" },
    ...(inp.seen ? { seen_frames: [...inp.seen] } : {}),
  };
  return { structured, outputText: composeOutputText(title, summary), categoriesJson: JSON.stringify(categories) };
}

/* ---------------- 模型调用 ---------------- */

/**
 * 合并链路的模型调用。**必须流式**——对齐安卓：它每一次动态 AI 调用（含 merge_decision / merge_summary）都走 SSE，
 * 并把 delta 推给 UI。samples 可以是空的（合并总结是纯文字调用：不发图片，CLI 也不附图、不放开目录）。
 */
async function callModel<S extends z.ZodType>(
  settings: AiSettings,
  prompt: string,
  samples: FrameRow[],
  strict: S,
  lenient: z.ZodType<z.infer<S>>,
  frame: Frame,
  signal?: AbortSignal,
  onStream?: (text: string) => void,
): Promise<AiCallResult<z.infer<S>>> {
  const ctx = resolveContext(settings, "segments");
  if (!ctx) throw new Error("尚未配置动态归纳的提供商");
  const pricing = {
    inputPricePerMillion: ctx.inputPricePerMillion,
    outputPricePerMillion: ctx.outputPricePerMillion,
  };
  if (isCliProviderType(ctx.entry.provider)) {
    const result = await runViaCli(ctx.entry, ctx.model, prompt, samples, strict, onStream, signal, frame, lenient);
    return { ...result, usage: applyPricing(result.usage, pricing) };
  }
  if (!ctx.model) throw new Error("尚未配置动态归纳的模型");
  const images = samples.length
    ? await Promise.all(samples.map((f) => invoke<string>("frame_image_base64", { id: f.id, maxDim: 1024 })))
    : [];
  const t = withTimeout(signal, REQUEST_TIMEOUT_MS);
  try {
    // 流内错误（401/429/中断）不会让 partialObjectStream 抛出，只能靠 onError 捕获
    let streamErr: unknown = null;
    const res = streamObject({
      model: buildModel(ctx.entry, ctx.model),
      schema: generationSchema(strict, lenient),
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
      const text = previewSegment(partial);
      if (text && text !== last) {
        last = text;
        onStream?.(text);
      }
    }
    if (streamErr) throw streamErr instanceof Error ? streamErr : new Error(String(streamErr));
    const value = (await res.object) as z.infer<S>;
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
  // 输出语言跟随界面语言（判定理由、合并后的标题正文都用它写）
  const lang: OutputLanguage = await resolveOutputLanguage();
  const frame = lang.frame;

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

    const mergeAddon = settings.promptAddons?.merge?.trim().slice(0, 500);
    const start = Math.min(prev.startTime, cur.startTime);
    const end = Math.max(prev.endTime, cur.endTime);

    if (!forced) {
      if (unionSamples.length === 0) return stop(prev.id, "两段都没有采样帧，无法判定");
      // 判定要看图：当前被排除的网站的截图，以及问的时候已经删掉、无法确认的，先整张拿掉（和单段归纳同一道判断），
      // 名额留给能发的图再均匀抽。
      const excluded = await excludedBrowserFrames(unionSamples, start, end, appName);
      const aiSamples = evenPick(excluded.size ? unionSamples.filter((f) => !excluded.has(f.id)) : unionSamples, IMAGE_HARD_LIMIT);
      if (aiSamples.length === 0) return stop(prev.id, MERGE_ALL_EXCLUDED);
      // 两边的标题、正文、经过、类别也是看着截图写的：看过的截图里现在有属于排除网站的、删了无法确认的（或者判断不了），
      // 这一边按 AI 对话同一条规则收窄，只给时间、应用、截图数和不涉及那些截图的经过
      const blocks = await segmentTextBlocks([prev.id, cur.id]);
      const prevSide = decisionSideOf(prev, appName, blocks.get(prev.id) ?? null);
      const curSide = decisionSideOf(cur, appName, blocks.get(cur.id) ?? null);
      if (blindSide(prev, prevSide, aiSamples) || blindSide(cur, curSide, aiSamples)) return stop(prev.id, MERGE_SIDE_WITHHELD);
      if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
      if (opts.shouldYield?.()) break;
      opts.onProgress?.("merge_decision", "判定是否同一事件", cur.id);
      let decision: Decision;
      try {
        const result = await callModel(
          settings,
          buildDecisionPrompt(prevSide, curSide, lang, mergeAddon),
          aiSamples,
          decisionSchemaFor(frame),
          decisionSchemaFor(frame, true),
          frame,
          opts.signal,
          opts.onStream,
        );
        decision = result.value as Decision;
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

    // 合并总结：纯文字，输入是展平的原始事件
    const originals = [...originalsOf(prev, appName), ...originalsOf(cur, appName)].sort((a, b) =>
      finite(a.start_ms) && finite(b.start_ms) ? a.start_ms - b.start_ms : 0,
    );
    const cands = mergeCandidates(originals, unionSamples, appName);
    // 原文是看着截图写的，没法按截图拆开：发之前现查一次（判定可能跑了几十秒，强制合并没有判定），有一边看过的截图里
    // 现在有属于排除网站的、删了无法确认的、或者判断不了，就不调模型，直接用原始事件在本地拼一条（内容一个字不丢；
    // 合并后的 seen_frames 仍是两边的并集，AI 对话照样扣下这段摘要）
    const summaryBlocks = await segmentTextBlocks([prev.id, cur.id]);
    const textWithheld = !textSendable(summaryBlocks.get(prev.id)) || !textSendable(summaryBlocks.get(cur.id));
    let out: MergeSummaryOutput | null = null;
    if (!textWithheld) {
      try {
        const result = await callModel(
          settings,
          buildMergeSummaryPrompt({
            lang,
            start,
            end,
            shares: sharesText(unionSamples, appName, frame),
            forced,
            originals: originals.map((o) => promptOriginal(o, { start, end })),
            candidates: cands.list,
            addon: mergeAddon,
          }),
          [],
          mergeSummarySchemaFor(frame),
          mergeSummarySchemaFor(frame, true),
          frame,
          opts.signal,
          opts.onStream,
        );
        out = result.value as MergeSummaryOutput;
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
        // 判定已经说是同一件事：总结没写出来就用原始事件拼一条（内容一个字都不丢），而不是放弃合并
        out = null;
      }
    }

    // 落库前最后一道：合并总结也可能跑了很久
    if (opts.signal?.aborted) return stop(prev.id, "已取消，未执行合并");
    const built = buildMergedV2(out, {
      originals,
      sides: [sideFacts(prev), sideFacts(cur)],
      imageDescriptions: inheritedImageDescriptions(prev.result?.structuredJson, cur.result?.structuredJson),
      candidates: new Map([...cands.frameOf].map(([k, v]) => [k.toLowerCase(), v])),
      samples: unionSamples,
      appName,
      lang: lang.tag,
      start,
      end,
      seen: mergedSeenFrames(prev, cur),
      textWithheld,
    });
    cur = await persistMerge(settings, prev, cur, built, everForced);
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

/**
 * 判定里这一边什么都看不到：文字扣下了、能发的经过一条不剩，发出去的截图里也没有它的。这时判定只剩时间和应用，不判定
 */
function blindSide(seg: SegmentRow, side: DecisionSide, sent: readonly FrameRow[]): boolean {
  if (!side.withheld || side.steps.some((s) => s.label.trim())) return false;
  const own = new Set(seg.samples.map((f) => f.id));
  return !sent.some((f) => own.has(f.id));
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

/** 合并结果落库：v2 行，原始事件都在 originals[] 里（apply_merge 随后物理删除上一段） */
async function persistMerge(
  settings: AiSettings,
  prev: SegmentRow,
  cur: SegmentRow,
  built: ReturnType<typeof buildMergedV2>,
  forced: boolean,
): Promise<SegmentRow> {
  const ctx = resolveContext(settings, "segments");
  return invoke<SegmentRow>("apply_merge", {
    segmentId: cur.id,
    prevSegmentId: prev.id,
    aiProvider: ctx?.entry.name || ctx?.entry.provider || "unknown",
    aiModel: ctx?.model ?? "",
    outputText: built.outputText,
    structuredJson: JSON.stringify(built.structured),
    categories: built.categoriesJson,
    forced,
  });
}

