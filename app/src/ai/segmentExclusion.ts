/**
 * AI 对话里的动态摘要（search_segments / get_segment_result）和「设置 › 浏览器」里排除的网站。
 *
 * 标题、正文、经过、逐图描述都是归纳时看着截图写的。「排除的网站截图不发给服务商」要连这些文字一起守住，
 * 否则在加排除规则之前归纳过的一段，摘要和逐图描述会把网银余额、转账对象原样发出去（search_ai_image_meta 扣下的
 * 同一批描述，get_segment_result 原样给了）。规则（保守，宁可少发）：
 * - 一段文字看过哪些截图：新数据记在 structured_json 的 seen_frames（归纳、合并时写，见 segmentResult.ts）；
 *   老数据不知道，按这一段现在的全部样本、加上结果里引用到的帧算（合并只会让样本变多，所以是更大的范围）。
 *   只读帧 id 和拍摄时间（数据层 ai_segment_frame_refs，一页动态一条命令），不读 OCR。
 * - 看过的截图里有数据层已经没有的（截图删了）：删帧会连「删记录前留下的记号」一起删，再也看不出它是不是排除的网站。
 *   所以数据层在删的那一刻判断一次，能确认不是排除网站的帧（不是浏览器的帧、对不上任何网页或对上的网页当时不算排除的
 *   浏览器帧）记进 deleted_clean_frames，经 deletedNonBrowser 给过来（名字是老的，意思是「删的时候确认干净」），
 *   这些照常算干净的，不因此扣下摘要。其余的（删的时候可能是排除网站的、有过网页记录的库里升级前删的）按无法确认处理——
 *   和「段已经不在」「判断读不到」一样，摘要不发（下面「有」的那几条照样适用，这些帧算进去）。
 *   老数据只有被经过、逐图描述、代表截图引用到的帧看得出删过；在动态页重新归纳这一段后，新的 seen_frames 只有还在的截图
 *   （新的摘要只看还在的截图写，会替换原来的摘要）。
 *   读看过哪些截图（ai_segment_frame_refs）和问排除（segment_browser_context）是两条命令，删应用、历史过期跑着时中间
 *   隔着一批删除：那时还在、问排除时已经删掉、删的时候又没确认干净的帧，数据层在 missingFrameIds 里给出
 *   （screenFrames 的 missing），同样算删了无法确认（missingOf）。
 * - 逐图描述的检索（search_ai_image_meta）和 get_segment_result 是同一个判断：一条描述只看这段看过的截图里落在它的范围内、
 *   现在属于排除网站或者删了无法确认的帧（rangeTouches / idsInRange），不看范围里归纳时就没发给模型的样本。
 * - 看过的截图里没有现在属于排除网站的（和截图同一道数据层判断，browserExclusion.ts）、也没有删掉的：照常发。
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
 * - 动态页自己也会把已有的摘要再发给服务商：合并判定（两边的标题、正文、经过、类别）、合并总结（两边的原文）、
 *   下一段归纳的「上一条动态」（标题）。这些走同一条规则（segmentTextBlocks），每次发之前现查：
 *   判定里这一边只给时间、应用、截图数和不涉及那些截图的经过；合并总结不调模型，在本地用原文拼一条；
 *   「上一条动态」不提。判断读不到时一样按「有」处理，归纳和合并照常往下走。
 */
import { invoke } from "../platform";
import { screenFrames, timedFrame, type ScreenableFrame } from "./browserExclusion";
import { parseResultJson, readV2, seenFrameIdsOf } from "./segmentResult";

/** 一段动态的摘要因为看过排除网站的截图而没发时的说明（给模型看） */
export const SUMMARY_WITHHELD_NOTE =
  "summary_withheld=true 的动态事件，摘要是看着排除网站的截图写的（或者无法确认没有看），标题、正文、涉及、记下的、敏感操作和类别都没有发给你；" +
  "get_segment_result 也只会给出不涉及这些截图的经过和图片描述。回答时如实说明这部分摘要不会发给 AI，不要猜测内容";

/** 这段动态看过的截图有一部分已经删除、无法确认时的说明（给模型看） */
export const SEGMENT_FRAMES_DELETED_NOTE =
  "这些动态事件归纳时看过的截图有一部分已经删除（浏览器的截图，或者较早删除的），无法确认那些截图是否来自「设置 › 浏览器」里排除的网站，" +
  "摘要（以及涉及那些截图的经过和图片描述）没有发给你。如实告诉用户，不要猜测内容；用户仍想让 AI 读到时，可以在动态页重新归纳这些事件，" +
  "但新的摘要只根据还在的截图写，会替换原来的摘要";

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

/**
 * ids 里落在截图 id 范围 [from, to]（规则同 rangeTouches）里的那些；读不出范围时是全部 ids（不知道就当涉及）。
 * rangeTouches(from, to, set) === idsInRange(from, to, set).length > 0
 */
export function idsInRange(from: unknown, to: unknown, ids: Iterable<number>): number[] {
  const a = idOf(from);
  const b = to === undefined || to === null || to === "" ? a : idOf(to);
  const list = [...ids];
  if (a === null || b === null) return list;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return list.filter((id) => id >= lo && id <= hi);
}

export type RedactedSegment = {
  outputText: string;
  structuredJson: string;
  /** 摘要文字（标题、正文……）没发 */
  withheld: boolean;
  /** 不发的逐图描述条数 */
  descriptions: number;
};

/**
 * 经过里还能发的那些：截图范围（from_frame..to_frame）不涉及 excluded 里的帧的；没有起始截图、范围读不出来的不发。
 * get_segment_result 和合并判定共用这一条
 */
export function sendableSteps<T extends { from_frame?: string; to_frame?: string }>(
  steps: readonly T[],
  excluded: ReadonlySet<number>,
): T[] {
  return steps.filter((s) => s.from_frame !== undefined && !rangeTouches(s.from_frame, s.to_frame, excluded));
}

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
  const steps = sendableSteps(v2.steps, excluded);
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

/* ---------------- 一段看过哪些截图（只读 id 和拍摄时间） ---------------- */

/** 数据层 ai_segment_frame_refs 的返回（desktop/data/aiFrames.ts） */
type FrameRef = { segmentId: number; seenFrames: unknown; sampleIds: number[]; refIds: number[] };
type FrameRefsReply = {
  segments: FrameRef[];
  frames: { id: number; capturedAt: number }[];
  /** 已经删掉、删的时候记下了不是浏览器的帧（不可能是排除的网站）；没有这一项时当作没有记录（无法确认） */
  deletedNonBrowser?: unknown;
};

const idArray = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n)) : []);
const union = (...lists: number[][]) => [...new Set(lists.flat())];

/**
 * 新调用的工具：这段文字看过哪些截图。seen_frames 有就是它（归纳时拿掉的排除网站的图不在里面）；
 * 老数据不知道，按现在的样本加上结果里引用到的帧（经过、敏感操作、代表截图、逐图描述里写着的帧 id）：
 * 删掉的帧已经不在样本里了，引用里还留着它们的 id，至少这些看得出删过。
 */
const freshIds = (ref: FrameRef) => seenFrameIdsOf(ref.seenFrames) ?? union(idArray(ref.sampleIds), idArray(ref.refIds));

/** 历史重放（老结果没记筛查用的 id）：不知道历史里的文字是哪一版结果写的（之后可能重新归纳过），几样取并集 */
const legacyIds = (ref: FrameRef) => union(seenFrameIdsOf(ref.seenFrames) ?? [], idArray(ref.sampleIds), idArray(ref.refIds));

async function frameRefs(segmentIds: readonly number[]): Promise<FrameRefsReply> {
  const reply = await invoke<FrameRefsReply>("ai_segment_frame_refs", { segmentIds: [...new Set(segmentIds)] });
  if (!reply || typeof reply !== "object" || !Array.isArray(reply.segments) || !Array.isArray(reply.frames)) {
    throw new Error("ai_segment_frame_refs returned no refs");
  }
  return reply;
}

/** 一段要筛的截图 */
export type SegmentCheck = {
  /**
   * 记进工具结果（exclusion_check）、之后重放按它重筛的截图 id：这段看过的截图，去掉删的时候记下了不是浏览器的
   * （不可能是排除的网站）
   */
  ids: number[];
  /**
   * 其中数据层已经没有的（截图删了），而且看不出是不是排除的网站（浏览器的帧、记录之前删的）：删帧时连「删记录前
   * 留下的记号」一起删了，按无法确认处理
   */
  missing: number[];
};

export type SegmentChecks = {
  /** 段 id → 要筛的截图；不在的段（合并进了别的事件、被删除）没有 */
  bySegment: Map<number, SegmentCheck>;
  /** 这些段要筛的、现在还在的帧（去重；只有 id 和拍摄时间，筛查只要这些） */
  frames: ScreenableFrame[];
  /** 数据层给的、现在还在的全部帧（这些段看过的、现在的样本、结果里引用到的；只有 id 和拍摄时间） */
  existing: Map<number, ScreenableFrame>;
};

/** 回复里删的时候记下了不是浏览器的帧；读不出来当作没有记录 */
const nonBrowserOf = (reply: FrameRefsReply) => new Set(idArray(reply.deletedNonBrowser));

/**
 * 一段看过的截图里删了、无法确认的：读看过哪些截图时就不在的（check.missing），加上那时还在、问排除时已经删掉、
 * 删的时候又没确认干净的（screenFrames 的 missing，传 gone）。删应用、历史过期在两批之间让排着的命令先跑，
 * 这两条命令之间可能隔着一批删除（browserExclusion.ts）。
 */
export function missingOf(check: SegmentCheck, gone: ReadonlySet<number>): number[] {
  if (gone.size === 0) return check.missing;
  return [...new Set([...check.missing, ...check.ids.filter((id) => gone.has(id))])];
}

/**
 * 一批段（search_segments 的一页，get_segment_result 的一段，或 search_ai_image_meta 一页涉及的段）这次要筛的截图：
 * 一条数据命令，只读 id 和拍摄时间，不读 OCR 全文和区域坐标。命令失败时抛错，调用方当作判断读不到（BrowserCheckError）。
 */
export async function segmentChecks(segmentIds: readonly number[]): Promise<SegmentChecks> {
  if (segmentIds.length === 0) return { bySegment: new Map(), frames: [], existing: new Map() };
  const reply = await frameRefs(segmentIds);
  const existing = new Map<number, ScreenableFrame>();
  for (const f of reply.frames) {
    if (Number.isSafeInteger(f?.id) && Number.isFinite(f?.capturedAt)) existing.set(f.id, timedFrame(f));
  }
  const clean = nonBrowserOf(reply);
  const bySegment = new Map<number, SegmentCheck>();
  const wanted = new Set<number>();
  for (const ref of reply.segments) {
    const own = freshIds(ref).filter((id) => existing.has(id) || !clean.has(id));
    own.forEach((id) => wanted.add(id));
    bySegment.set(Number(ref.segmentId), { ids: own, missing: own.filter((id) => !existing.has(id)) });
  }
  return { bySegment, frames: [...wanted].flatMap((id) => existing.get(id) ?? []), existing };
}

/* ---------------- 动态页自己发已有的摘要（合并判定、合并总结、下一段归纳的「上一条动态」） ---------------- */

/**
 * 一段已有的文字（标题、正文、经过、合并前的原文……）现在要扣下的截图：这段看过的截图里现在属于排除网站的、
 * 删了无法确认的（和 search_segments / get_segment_result 同一条规则）。
 * - 空集合：可以原样发；
 * - 非空：标题、正文、涉及、记下的、敏感操作、类别、合并前的原文都不发，经过只留截图范围不涉及这些帧的（sendableSteps）；
 * - null：判断不了（段已经不在、数据层命令失败、筛查读不到），整段文字都不发。
 */
export type SegmentTextBlock = ReadonlySet<number> | null;

/** 这段文字可以原样发（判断过了，看过的截图里没有要扣下的） */
export const textSendable = (block: SegmentTextBlock | undefined): boolean => !!block && block.size === 0;

/**
 * 一批段各自要扣下的截图（segmentChecks + screenFrames，一条数据命令读看过哪些截图，再按簇问排除）。
 * 不抛错：读不到时这些段都是 null（宁可少发），调用方退回只用时间、应用和截图，不让归纳、合并失败。
 */
export async function segmentTextBlocks(segmentIds: readonly number[]): Promise<Map<number, SegmentTextBlock>> {
  const ids = [...new Set(segmentIds)];
  const out = new Map<number, SegmentTextBlock>();
  if (ids.length === 0) return out;
  try {
    const checks = await segmentChecks(ids);
    const screened = await screenFrames(checks.frames);
    const withheld = new Set(screened.withheld);
    const gone = new Set(screened.missing);
    for (const id of ids) {
      const check = checks.bySegment.get(id);
      out.set(id, check ? new Set([...check.ids.filter((frame) => withheld.has(frame)), ...missingOf(check, gone)]) : null);
    }
  } catch {
    for (const id of ids) out.set(id, null);
  }
  return out;
}

/** 老的历史结果（没记 exclusion_check）重放时一段要筛的截图 id：记在本进程里，每段只读一次；null = 这一段已经不在了 */
const LEGACY_CACHE_MAX = 2_000;
const legacy = new Map<number, number[] | null>();

export async function legacySegmentIds(segmentIds: readonly number[]): Promise<Map<number, number[] | null>> {
  const out = new Map<number, number[] | null>();
  const need: number[] = [];
  for (const id of new Set(segmentIds)) {
    const known = legacy.get(id);
    if (known === undefined) need.push(id);
    else out.set(id, known);
  }
  if (need.length > 0) {
    const reply = await frameRefs(need);
    // 删的时候记下了不是浏览器的帧不可能是排除的网站，不用筛
    const clean = nonBrowserOf(reply);
    const present = new Set(reply.frames.map((f) => Number(f?.id)));
    const found = new Map(reply.segments.map((ref) => [Number(ref.segmentId), legacyIds(ref)]));
    for (const id of need) {
      const own = found.get(id);
      const value = own && own.length > 0 ? own.filter((frame) => present.has(frame) || !clean.has(frame)) : null;
      out.set(id, value);
      legacy.set(id, value);
    }
    while (legacy.size > LEGACY_CACHE_MAX) legacy.delete(legacy.keys().next().value!);
  }
  return out;
}

/** 清掉记下的段（单测用） */
export function clearSegmentSampleCache() {
  legacy.clear();
}
