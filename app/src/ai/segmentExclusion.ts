/**
 * AI 对话里的动态摘要（search_segments / get_segment_result）和「设置 › 浏览器」里排除的网站。
 *
 * 标题、正文、经过、逐图描述都是归纳时看着截图写的。「排除的网站截图不发给服务商」要连这些文字一起守住，
 * 否则在加排除规则之前归纳过的一段，摘要和逐图描述会把网银余额、转账对象原样发出去（search_ai_image_meta 扣下的
 * 同一批描述，get_segment_result 原样给了）。规则（保守，宁可少发）：
 * - 一段文字看过哪些截图：新数据记在 structured_json 的 seen_frames（归纳、合并时写，见 segmentResult.ts）；
 *   老数据不知道，按这一段现在的全部样本算（合并只会让样本变多，所以是更大的范围）。
 * - 看过的截图里没有现在属于排除网站的（和截图同一道数据层判断，browserExclusion.ts）：照常发。
 *   归纳时排除规则已经在的，那些截图根本没发给模型，seen_frames 里没有它们，摘要照常发。
 * - 有：
 *   - 标题、正文、涉及、记下的、敏感操作、合并前的原文、类别、output_text 都不发：它们没法按截图拆开，
 *     可能写到了那些截图里的内容；
 *   - 经过和逐图描述按截图范围拆：范围（from..to 截图 id）覆盖到这些截图的不发，其余照发；范围读不出来的不发；
 *   - 代表截图（frames[]）去掉这些截图；
 *   - 老格式（不是 v2）、或者读不出来（比如被截断的历史结果）：没法拆，整条不发。
 *   在动态页重新归纳这一段后，新的摘要不再看那些截图，又能整条发了。
 * - 工具结果里记下筛查用的截图 id（exclusion_check，不发给模型）：之后改了排除规则、历史结果重放时按它重筛，
 *   不用再问这一段现在看过哪些（重新归纳过的段 seen_frames 变了，但历史里的是旧文字）。
 */
import { invoke } from "../platform";
import type { FrameRow } from "../types";
import type { ScreenableFrame } from "./browserExclusion";
import { parseResultJson, readV2, seenFramesOf } from "./segmentResult";

/** 一段动态的摘要因为看过排除网站的截图而没发时的说明（给模型看） */
export const SUMMARY_WITHHELD_NOTE =
  "summary_withheld=true 的动态事件，摘要是看着排除网站的截图写的（或者无法确认没有看），标题、正文、涉及、记下的、敏感操作和类别都没有发给你；" +
  "get_segment_result 也只会给出不涉及这些截图的经过和图片描述。回答时如实说明这部分摘要不会发给 AI，不要猜测内容";

/** 老的历史结果里引用的动态事件已经不在了（合并进了别的事件或被删除）时的说明 */
export const SEGMENT_UNVERIFIED_NOTE =
  "这些动态事件已经不在了（合并进了别的事件或被删除），无法确认它们的摘要是否涉及「设置 › 浏览器」里排除的网站，没有发给你；需要时重新检索";

const idOf = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};

/** 截图 id 范围 [from, to]（顺序不限，to 缺省 = from）覆盖到 excluded 里的帧；读不出范围时也算覆盖（不知道就当涉及） */
export function rangeTouches(from: unknown, to: unknown, excluded: ReadonlySet<number>): boolean {
  const a = idOf(from);
  const b = to === undefined || to === null || to === "" ? a : idOf(to);
  if (a === null || b === null) return true;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (const id of excluded) if (id >= lo && id <= hi) return true;
  return false;
}

export type RedactedSegment = {
  outputText: string;
  structuredJson: string;
  /** 摘要文字（标题、正文……）没发 */
  withheld: boolean;
  /** 不发的逐图描述条数 */
  descriptions: number;
};

/** structured_json 去掉只给本地用的字段（seen_frames）再发；读不出来就原样 */
function withoutInternal(json: string): string {
  const o = parseResultJson(json);
  if (!o || !("seen_frames" in o)) return json;
  const { seen_frames: _seen, ...rest } = o;
  return JSON.stringify(rest);
}

/**
 * 一段的文字发给模型前按 excluded（这段看过的截图里现在属于排除网站的）收窄（纯函数）。
 * excluded 为空：照发，只去掉内部字段。
 */
export function redactSegmentText(
  input: { outputText: string | null | undefined; structuredJson: string | null | undefined },
  excluded: ReadonlySet<number>,
): RedactedSegment {
  const outputText = input.outputText ?? "";
  const structuredJson = input.structuredJson ?? "";
  if (excluded.size === 0) return { outputText, structuredJson: withoutInternal(structuredJson), withheld: false, descriptions: 0 };
  const v2 = readV2(structuredJson);
  if (!v2) {
    const raw = parseResultJson(structuredJson);
    const descriptions = Array.isArray(raw?.image_descriptions) ? raw!.image_descriptions.length : 0;
    return { outputText: "", structuredJson: "", withheld: true, descriptions };
  }
  const steps = v2.steps.filter((s) => s.from_frame !== undefined && !rangeTouches(s.from_frame, s.to_frame, excluded));
  const imageDescriptions = v2.image_descriptions.filter((d) => !rangeTouches(d.from_file, d.to_file, excluded));
  const frames = v2.frames.filter((f) => {
    const id = idOf(f.frame);
    return id !== null && !excluded.has(id);
  });
  return {
    outputText: "",
    structuredJson: JSON.stringify({
      v: v2.v,
      lang: v2.lang,
      steps,
      frames,
      image_descriptions: imageDescriptions,
      apps: v2.apps,
    }),
    withheld: true,
    descriptions: v2.image_descriptions.length - imageDescriptions.length,
  };
}

/** 一段要拿去筛的截图：ids 是要记进结果的（看过的截图，或者全部样本）；frames 是已经读到的帧（null = 还要按 id 读） */
export type SegmentCheck = { ids: number[]; frames: FrameRow[] | null };

/** 这一段的文字看过哪些截图：seen_frames 有就用它；没有（老数据）就读这一段现在的全部样本 */
export async function segmentCheckOf(segmentId: number, structuredJson: string | null | undefined): Promise<SegmentCheck> {
  const seen = seenFramesOf(structuredJson ?? null);
  if (seen) return { ids: seen, frames: null };
  const rows = await invoke<FrameRow[]>("segment_samples", { segmentId });
  const frames = Array.isArray(rows) ? rows : [];
  return { ids: frames.map((f) => f.id), frames };
}

/** 几段要筛的帧放在一起（去重），只按 id 记着的一次 frames_by_ids 读出来；数据层没有的 id（截图删了）就不在里面 */
export async function framesOfChecks(checks: readonly SegmentCheck[]): Promise<ScreenableFrame[]> {
  const byId = new Map<number, ScreenableFrame>();
  for (const check of checks) for (const f of check.frames ?? []) byId.set(f.id, f);
  const need = [...new Set(checks.flatMap((c) => (c.frames ? [] : c.ids)))].filter((id) => !byId.has(id));
  if (need.length > 0) {
    const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: need });
    for (const f of Array.isArray(rows) ? rows : []) byId.set(f.id, f);
  }
  return [...byId.values()];
}

/** 老的历史结果（没记 exclusion_check）重放时读一段现在的样本 id：记在本进程里，每段只读一次 */
const SAMPLE_CACHE_MAX = 2_000;
const sampleIds = new Map<number, number[]>();

export async function segmentSampleIds(segmentId: number): Promise<number[]> {
  const known = sampleIds.get(segmentId);
  if (known) return known;
  const rows = await invoke<FrameRow[]>("segment_samples", { segmentId });
  const ids = (Array.isArray(rows) ? rows : []).map((f) => f.id);
  sampleIds.set(segmentId, ids);
  while (sampleIds.size > SAMPLE_CACHE_MAX) sampleIds.delete(sampleIds.keys().next().value!);
  return ids;
}

/** 清掉记下的样本（单测用） */
export function clearSegmentSampleCache() {
  sampleIds.clear();
}
