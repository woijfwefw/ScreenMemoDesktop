/**
 * ScreenMemo 屏幕记忆 Agent。
 *
 * 工具集合、证据流程和状态语义对齐安卓 AIChatService：先搜动态/OCR/逐图描述，
 * 需要细节时读取事件与样本，只有文字仍不足时才真正加载图片。工具结果保持紧凑，
 * UI 则从完整 tool part 中显示进行中/成功/失败、耗时、参数和摘要。
 */
import { invoke } from "../platform";
import { DirectChatTransport, generateImage, jsonSchema, ToolLoopAgent, stepCountIs, tool } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import {
  buildImageModel,
  buildModel,
  isCliProviderType,
  isContextConfigured,
  resolveContext,
  type AiSettings,
} from "./provider";
import { buildCliModel } from "./cliModel";
import { modelVision } from "./choices";
import { languageLabel, outputLanguage } from "./outputLanguage";
import { applyPricing, normalizeSdkUsage, recordAiUsage } from "./usage";
import {
  enabledMcpTools,
  redactedMcpServers,
  type AiSkillContent,
  type AiSkillMetadata,
  type McpServerConfig,
} from "./integrations";
import {
  BROWSER_CHECK_FAILED,
  BrowserCheckError,
  deletedNote,
  frameTimes,
  rescreenIds,
  screenFrames,
  withheldNote,
  type ScreenableFrame,
  type Screened,
} from "./browserExclusion";
import {
  SEGMENT_FRAMES_DELETED_NOTE,
  SEGMENT_UNVERIFIED_NOTE,
  SUMMARY_WITHHELD_NOTE,
  idsInRange,
  legacySegmentIds,
  missingOf,
  redactSegmentText,
  segmentChecks,
  type SegmentCheck,
  type SegmentChecks,
} from "./segmentExclusion";

const fmtLocal = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** YYYY-MM-DD / YYYY-MM-DD HH:mm 按本地时区解析；纯日期的 end 取次日零点。 */
const parseLocal = (raw: string | undefined | null, endOfDate = false): number | null => {
  const value = raw?.trim();
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T00:00:00` : value.replace(" ", "T"));
  if (!Number.isFinite(parsed.getTime())) return null;
  if (dateOnly && endOfDate) parsed.setDate(parsed.getDate() + 1);
  return parsed.getTime();
};

const excerpt = (text: string | null | undefined, max = 220) => {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const frameBrief = (f: FrameRow, appName: (id: string | null) => string, full = false) => ({
  id: f.id,
  time_local: fmtLocal(f.capturedAt),
  app: appName(f.appId),
  excerpt: excerpt(f.ocrText, full ? 6_000 : 220),
  ...(f.note ? { note: f.note } : {}),
  ...(f.starred ? { starred: true } : {}),
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/*
 * 「设置 › 浏览器」里排除的网站（browserExclusion.ts）：带截图或 OCR 文字的工具先筛帧，属于排除网站的帧不发截图、
 * 不发文字，结果里写明跳过了几帧。exclusion_key 是筛查时的策略指纹，只给下面的 toModelOutput 用、不发给模型：
 * 之后每一轮重放历史时，指纹变了（用户中途加了排除规则）就按新规则把历史结果再筛一遍。
 */

/** get_images 读图时有 n 帧的截图已经删除（或文件读不出来）、没有加载的说明（给模型看） */
const imagesGoneNote = (n: number) =>
  `有 ${n} 帧的截图已经删除或读不出来，这次没有加载。回答时如实说明，不要猜测画面内容`;

/** get_images 读图前查不到截图还在不在：一张都不读（给模型看） */
const IMAGES_UNCHECKED = "暂时无法确认这些截图是否还在，这次没有加载它们，请稍后重试";

/** 当前对话模型明确不能看图时 get_images 的结果（给模型看）：不读图、不发 */
export const IMAGES_NO_VISION =
  "当前对话模型不能看图，截图没有发送。请依据动态摘要、OCR 文字和图片描述回答，并如实告诉用户这个模型看不了截图";

/** 历史轮次里 get_images 的结果（给模型看）：图只在调用它的那一轮发，之后不再读、不再随历史重发 */
export const imagesHistoryNote = (n: number) =>
  n > 0
    ? `这是之前的对话轮次里调用的 get_images：当时加载的 ${n} 张截图不再随历史重发。需要再看画面时，重新调用 get_images`
    : "这是之前的对话轮次里调用的 get_images，当时没有加载截图";

/**
 * 发请求前给历史轮次的 get_images 结果加的标记（只加在发给模型的副本上，不落库）。
 * 为什么只发这一轮的图：截图每张都要上千 token，随历史每轮重发的话，对话越长越贵，上下文估算（budget.ts）也看不到它们；
 * 模型认不出图片时（服务商不支持看图）这一轮报错，下一轮历史里已经只剩说明，对话还能继续
 */
const IMAGES_HISTORY = "history_replay";

/**
 * 把最后一条用户消息之前的 get_images 结果标成历史（返回副本；没有要改的就原样返回）：toModelOutput 见到标记只给一句说明，
 * 不读图。DirectChatTransport 每轮都会对整段历史调 toModelOutput，所以这一步要在转换之前做（Ai.tsx 的 transport）
 */
export function markImageHistory<M extends { role: string; parts?: readonly any[] }>(messages: M[]): M[] {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  if (lastUser <= 0) return messages;
  let changed = false;
  const out = messages.map((message, index) => {
    if (index >= lastUser || !Array.isArray(message.parts)) return message;
    let touched = false;
    const parts = message.parts.map((part) => {
      if (part?.type !== "tool-get_images" || part.state !== "output-available") return part;
      const output = part.output;
      if (!output || typeof output !== "object" || Array.isArray(output) || output.error || output[IMAGES_HISTORY] === true) return part;
      touched = true;
      return { ...part, output: { ...output, [IMAGES_HISTORY]: true } };
    });
    if (!touched) return message;
    changed = true;
    return { ...message, parts };
  });
  return changed ? out : messages;
}

/** 对话用的 DirectChatTransport：把消息转换成模型消息之前先标出历史轮次的 get_images（markImageHistory） */
export class ScreenMemoChatTransport extends DirectChatTransport<any, any> {
  override sendMessages(options: Parameters<DirectChatTransport<any, any>["sendMessages"]>[0]) {
    return super.sendMessages({ ...options, messages: markImageHistory(options.messages) });
  }
}

/** 工具结果里关于排除网站的字段：跳过了才写 skipped_*（descriptions = 一并跳过的图片描述条数） */
const exclusionFields = (key: string, skipped: number, descriptions = 0) => ({
  exclusion_key: key,
  ...(skipped > 0
    ? {
        skipped_excluded: skipped,
        ...(descriptions > 0 ? { skipped_descriptions: descriptions } : {}),
        skipped_note: withheldNote(skipped, descriptions),
      }
    : {}),
});

/**
 * 筛查时已经删掉、删的时候又没确认干净的帧（screenFrames 的 missing：读帧和问排除之间删掉的）：跳过了才写 skipped_deleted。
 * 看不出是不是排除的网站，和历史重放时「截图删了、无法确认」同一条规则，截图和文字都不发
 */
const deletedFields = (n: number) => (n > 0 ? { skipped_deleted: n, deleted_note: deletedNote(n) } : {});

/**
 * 历史重放时重新筛出来的帧：确认属于排除网站的（excluded）计入 skipped_excluded；截图已经删了、无法确认的（deleted）
 * 计入 skipped_deleted（加上执行时就跳过的）；判断读不到的另记，说明换成「无法确认」
 */
const rescreenedFields = (
  rest: Record<string, any>,
  r: { excluded: number; deleted: number; unsure: boolean; descriptions?: number },
) => {
  const skipped = (Number(rest.skipped_excluded) || 0) + (r.unsure ? 0 : r.excluded);
  const totalDescriptions = (Number(rest.skipped_descriptions) || 0) + (r.unsure ? 0 : r.descriptions ?? 0);
  const deleted = (Number(rest.skipped_deleted) || 0) + r.deleted;
  return {
    ...(skipped > 0 ? { skipped_excluded: skipped, skipped_note: withheldNote(skipped, totalDescriptions) } : {}),
    ...(totalDescriptions > 0 ? { skipped_descriptions: totalDescriptions } : {}),
    ...(r.deleted > 0 ? { skipped_deleted: deleted, deleted_note: deletedNote(deleted) } : {}),
    ...(r.unsure ? { skipped_unverified: r.excluded, unverified_note: BROWSER_CHECK_FAILED } : {}),
  };
};

/**
 * 带 frames: [{ id, … }] 的文字工具结果（事件样本、搜索 OCR、细读帧）发给模型前按现在的规则再筛；
 * 截图已经删了的帧看不出是不是排除的网站，它们的文字也不发
 */
async function frameListModelOutput({ output }: { output: any }) {
  if (!output || typeof output !== "object" || output.error) return { type: "json" as const, value: output ?? null };
  const { exclusion_key, ...rest } = output;
  const frames: any[] = Array.isArray(rest.frames) ? rest.frames : [];
  const { withheld, unsure, missing } = await rescreenIds(frames.map((f) => Number(f?.id)), exclusion_key);
  if (withheld.size === 0 && missing.size === 0) return { type: "json" as const, value: rest };
  const kept = frames.filter((f) => !withheld.has(Number(f?.id)) && !missing.has(Number(f?.id)));
  const excluded = frames.filter((f) => withheld.has(Number(f?.id))).length;
  const deleted = frames.filter((f) => missing.has(Number(f?.id))).length;
  return {
    type: "json" as const,
    value: { ...rest, count: kept.length, frames: kept, ...rescreenedFields(rest, { excluded, deleted, unsure }) },
  };
}

/**
 * search_ai_image_meta 结果里记下的筛查依据（exclusion_check，不发给模型）：每段看过的截图 id、每条描述（和 matches 一一对应）
 * 的截图范围。读不出来（老结果没有、格式不对）为 null
 */
function imageMetaCheck(value: unknown, count: number): { segments: Map<number, number[]>; ranges: [unknown, unknown][] } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { segments, ranges } = value as { segments?: unknown; ranges?: unknown };
  if (!segments || typeof segments !== "object" || Array.isArray(segments) || !Array.isArray(ranges) || ranges.length !== count) return null;
  const bySegment = new Map<number, number[]>();
  for (const [id, ids] of Object.entries(segments as Record<string, unknown>)) {
    if (!Array.isArray(ids)) return null;
    bySegment.set(Number(id), ids.map(Number).filter((n) => Number.isSafeInteger(n)));
  }
  return { segments: bySegment, ranges: ranges.map((r): [unknown, unknown] => (Array.isArray(r) ? [r[0], r[1]] : [null, null])) };
}

/**
 * 逐图描述的结果重放。新结果（记了 exclusion_check）：和执行时同一个判断——这段看过的截图里落在描述范围内的，有现在属于
 * 排除网站或者删了无法确认的，整条描述不发；可引用的 frame_ids 去掉现在不能发的、已经删掉的。
 * 老结果：任何一帧现在属于排除网站（或者截图删了、无法确认），整条描述都不发（描述可能写的就是那张图的内容）
 */
async function imageMetaModelOutput({ output }: { output: any }) {
  if (!output || typeof output !== "object" || output.error) return { type: "json" as const, value: output ?? null };
  const { exclusion_key, exclusion_check, ...rest } = output;
  const matches: any[] = Array.isArray(rest.matches) ? rest.matches : [];
  const idsOf = (m: any): number[] => (Array.isArray(m?.frame_ids) ? m.frame_ids.map(Number) : []);
  const check = imageMetaCheck(exclusion_check, matches.length);
  if (check) {
    const all = [...new Set([...[...check.segments.values()].flat(), ...matches.flatMap(idsOf)])];
    const { withheld, unsure, missing, deleted } = await rescreenIds(all, exclusion_key);
    if (withheld.size === 0 && missing.size === 0 && deleted.size === 0) return { type: "json" as const, value: rest };
    // 判断读不到：一条都不发
    if (unsure) {
      return { type: "json" as const, value: { ...rest, count: 0, matches: [], ...rescreenedFields(rest, { excluded: all.length, deleted: 0, unsure }) } };
    }
    const excludedFrames = new Set<number>();
    const goneFrames = new Set<number>();
    let descriptions = 0;
    let unverified = 0;
    const kept: any[] = [];
    matches.forEach((m, i) => {
      const seen = check.segments.get(Number(m?.segment_id));
      if (!seen) {
        unverified += 1;
        return;
      }
      const [from, to] = check.ranges[i];
      const excluded = idsInRange(from, to, seen.filter((id) => withheld.has(id)));
      const gone = idsInRange(from, to, seen.filter((id) => missing.has(id)));
      if (excluded.length > 0 || gone.length > 0) {
        excluded.forEach((id) => excludedFrames.add(id));
        gone.forEach((id) => goneFrames.add(id));
        if (excluded.length > 0) descriptions += 1;
        return;
      }
      const frameIds = idsOf(m).filter((id) => {
        if (withheld.has(id)) excludedFrames.add(id);
        return !withheld.has(id) && !missing.has(id) && !deleted.has(id);
      });
      kept.push(Array.isArray(m?.frame_ids) ? { ...m, frame_ids: frameIds } : m);
    });
    return {
      type: "json" as const,
      value: {
        ...rest,
        count: kept.length,
        matches: kept,
        ...rescreenedFields(rest, { excluded: excludedFrames.size, deleted: goneFrames.size, unsure, descriptions }),
        ...(unverified > 0 ? { unverified_descriptions: unverified, unverified_note: SEGMENT_UNVERIFIED_NOTE } : {}),
      },
    };
  }
  const all = matches.flatMap(idsOf);
  const { withheld, unsure, missing } = await rescreenIds(all, exclusion_key);
  if (withheld.size === 0 && missing.size === 0) return { type: "json" as const, value: rest };
  const touchesExcluded = (m: any) => idsOf(m).some((id) => withheld.has(id));
  const kept = matches.filter((m) => !touchesExcluded(m) && !idsOf(m).some((id) => missing.has(id)));
  const excluded = new Set(all.filter((id) => withheld.has(id))).size;
  const deleted = new Set(all.filter((id) => missing.has(id))).size;
  const descriptions = matches.filter(touchesExcluded).length;
  return {
    type: "json" as const,
    value: { ...rest, count: kept.length, matches: kept, ...rescreenedFields(rest, { excluded, deleted, unsure, descriptions }) },
  };
}

/*
 * 动态摘要（search_segments / get_segment_result）：摘要和逐图描述是看着截图写的，看过的截图里有现在属于排除网站的，
 * 摘要不发（规则见 segmentExclusion.ts）。exclusion_check 是筛查用的截图 id，和 exclusion_key 一样只给重放用、不发给模型。
 */

const hasSummary = (s: any) => typeof s?.summary === "string" && s.summary.trim() !== "";

/** 摘要不发的一段剩下的样子：时间、应用、样本数（类别也是看着截图写的，一起不发） */
const withheldSegment = (s: { segment_id: unknown; start_local: unknown; end_local: unknown; merged: unknown; apps: unknown; sample_count: unknown }) => ({
  segment_id: s.segment_id,
  start_local: s.start_local,
  end_local: s.end_local,
  merged: s.merged,
  apps: s.apps,
  sample_count: s.sample_count,
  summary_withheld: true,
});

/**
 * 动态摘要列表的说明字段：跳过了几帧、几段摘要没发（含无法确认的）、几段无法确认；
 * notes 是无法确认的原因（判断读不到 / 段已经不在 / 截图删了），去重后一起写进 unverified_note
 */
const segmentListFields = (frames: number, withheld: number, unverified: number, notes: readonly unknown[]) => {
  const unverifiedNote = [...new Set(notes.filter((n): n is string => typeof n === "string" && n !== ""))].join("\n");
  return {
    ...(frames > 0 ? { skipped_excluded: frames, skipped_note: withheldNote(frames) } : {}),
    ...(withheld > 0 ? { skipped_segments: withheld, summary_note: SUMMARY_WITHHELD_NOTE } : {}),
    ...(unverified > 0 ? { unverified_segments: unverified, unverified_note: unverifiedNote } : {}),
  };
};

/**
 * search_segments 的历史结果重放：指纹变了，按记下的截图 id（老结果没有就按这一段现在的样本和引用到的帧）重筛，
 * 涉及排除网站的段、看过的截图有删掉的段，摘要都不发
 */
async function segmentListModelOutput({ output }: { output: any }) {
  if (!output || typeof output !== "object" || output.error) return { type: "json" as const, value: output ?? null };
  const { exclusion_key, exclusion_check, ...rest } = output;
  const segments: any[] = Array.isArray(rest.segments) ? rest.segments : [];
  const live = segments.filter(hasSummary);
  if (live.length === 0) return { type: "json" as const, value: rest };
  const stored = exclusion_check && typeof exclusion_check === "object" ? (exclusion_check as Record<string, unknown>) : null;
  /** 段 id → 要筛的截图 id；null = 这一段已经不在了（只有老结果会去问这一段现在的样本） */
  const idsOf = new Map<number, number[] | null>();
  let ran = false;
  const { withheld, unsure, missing } = await rescreenIds(async () => {
    ran = true;
    const legacy: number[] = [];
    for (const s of live) {
      const id = Number(s.segment_id);
      const own = stored?.[String(id)];
      if (Array.isArray(own)) idsOf.set(id, own.map(Number));
      else legacy.push(id);
    }
    // 老结果：一条命令问完这一页（只读 id），每段只问一次
    if (legacy.length > 0) for (const [id, ids] of await legacySegmentIds(legacy)) idsOf.set(id, ids);
    return [...idsOf.values()].flatMap((ids) => ids ?? []);
  }, exclusion_key);
  if (!ran) return { type: "json" as const, value: rest };
  const frames = new Set<number>();
  let excluded = 0;
  const notes: string[] = [];
  const next = segments.map((s) => {
    if (!hasSummary(s)) return s;
    const ids = idsOf.get(Number(s.segment_id));
    if (unsure || !ids) {
      notes.push(unsure ? BROWSER_CHECK_FAILED : SEGMENT_UNVERIFIED_NOTE);
      return withheldSegment(s);
    }
    const hit = ids.filter((id) => withheld.has(id));
    if (hit.length > 0) {
      hit.forEach((id) => frames.add(id));
      excluded += 1;
      return withheldSegment(s);
    }
    if (ids.some((id) => missing.has(id))) {
      notes.push(SEGMENT_FRAMES_DELETED_NOTE);
      return withheldSegment(s);
    }
    return s;
  });
  if (excluded + notes.length === 0) return { type: "json" as const, value: rest };
  return {
    type: "json" as const,
    value: {
      ...rest,
      ...segmentListFields(
        (Number(rest.skipped_excluded) || 0) + frames.size,
        (Number(rest.skipped_segments) || 0) + excluded + notes.length,
        (Number(rest.unverified_segments) || 0) + notes.length,
        [rest.unverified_note, ...notes],
      ),
      segments: next,
    },
  };
}

/**
 * get_segment_result 的历史结果重放：指纹变了，按记下的截图 id 重筛，涉及排除网站的、截图删了的，就把文字收窄
 * （redactSegmentText，两种帧一起算）
 */
async function segmentResultModelOutput({ output }: { output: any }) {
  if (!output || typeof output !== "object" || output.error) return { type: "json" as const, value: output ?? null };
  const { exclusion_key, exclusion_check, ...rest } = output;
  if (!rest.output_text && !rest.structured_json) return { type: "json" as const, value: rest };
  let ran = false;
  let gone = false;
  const { withheld, unsure, missing } = await rescreenIds(async () => {
    ran = true;
    if (Array.isArray(exclusion_check)) return exclusion_check.map(Number);
    const segmentId = Number(rest.segment_id);
    const ids = (await legacySegmentIds([segmentId])).get(segmentId) ?? null;
    gone = ids === null;
    return ids ?? [];
  }, exclusion_key);
  if (!ran || (!unsure && !gone && withheld.size === 0 && missing.size === 0)) return { type: "json" as const, value: rest };
  if (unsure || gone) {
    return {
      type: "json" as const,
      value: {
        ...rest,
        output_text: "",
        structured_json: "",
        truncated: false,
        summary_withheld: true,
        summary_note: SUMMARY_WITHHELD_NOTE,
        unverified_note: unsure ? BROWSER_CHECK_FAILED : SEGMENT_UNVERIFIED_NOTE,
      },
    };
  }
  const r = redactSegmentText(
    { outputText: rest.output_text, structuredJson: rest.structured_json },
    new Set([...withheld, ...missing]),
  );
  const descriptions = (Number(rest.skipped_descriptions) || 0) + (withheld.size > 0 ? r.descriptions : 0);
  return {
    type: "json" as const,
    value: {
      ...rest,
      output_text: r.outputText,
      structured_json: r.structuredJson,
      // 截断过的 structured_json 读不出来，整条不发；能读出来的收窄后只会更短
      truncated: false,
      // 记下的截图 id 是这段看过的全部截图，withheld 就是现在不能发的全部（不和执行时的计数相加）
      ...(withheld.size > 0
        ? { skipped_excluded: withheld.size, skipped_note: withheldNote(withheld.size, descriptions) }
        : {}),
      ...(descriptions > 0 ? { skipped_descriptions: descriptions } : {}),
      ...(missing.size > 0 ? { skipped_deleted: missing.size, unverified_note: SEGMENT_FRAMES_DELETED_NOTE } : {}),
      summary_withheld: true,
      summary_note: SUMMARY_WITHHELD_NOTE,
    },
  };
}

/** 工具统一带耗时与错误字段：既方便界面展示，也避免单个检索错误打断整轮 Agent。 */
async function timed<T extends Record<string, unknown>>(run: () => Promise<T>): Promise<T & { duration_ms: number; error?: string }> {
  const started = performance.now();
  try {
    return { ...(await run()), duration_ms: Math.max(0, Math.round(performance.now() - started)) };
  } catch (error) {
    return { error: errorText(error), duration_ms: Math.max(0, Math.round(performance.now() - started)) } as T & {
      duration_ms: number;
      error?: string;
    };
  }
}

type SegmentSearchResult = {
  totalCount: number;
  hasMore: boolean;
  items: Array<{
    id: number;
    startTime: number;
    endTime: number;
    status: string;
    merged: boolean;
    apps: string[];
    categories: string[];
    summary: string;
    sampleCount: number;
  }>;
};

type ImageMetaSearchResult = {
  totalCount: number;
  hasMore: boolean;
  items: Array<{
    segmentId: number;
    startTime: number;
    endTime: number;
    description: string;
    /** v2 的逐图关键词（老主进程 / 老数据没有） */
    keywords?: string[];
    /** 描述范围里现在的样本帧 */
    frameIds: number[];
    /** 描述写的截图范围，原样（structured_json 的 from_file / to_file）；没有时按读不出范围算 */
    fromFile?: unknown;
    toFile?: unknown;
    apps: string[];
    aiProvider?: string | null;
    aiModel?: string | null;
  }>;
};

export function buildChatAgent(
  settings: AiSettings,
  opts: {
    appName: (id: string | null) => string;
    /** 工具取到的帧交给 UI 缓存，供 [frame: id] 证据引用和缩略图使用。 */
    onFrames: (frames: FrameRow[]) => void;
    skills?: AiSkillMetadata[];
    mcpServers?: McpServerConfig[];
  },
) {
  const { appName, onFrames } = opts;
  const enabledSkills = (opts.skills ?? []).filter((skill) => skill.enabled);
  const externalMcpTools = enabledMcpTools(opts.mcpServers ?? []);
  const chatCtx = resolveContext(settings, "chat");
  // 对话模型能不能看图（用户标记 > 上游声明 > models.dev 目录）：明确不能时不给 get_images，截图发过去只会让请求报错。
  // 说不准的照常给：服务商不支持时那一轮报错，下一轮历史里的图已经换成说明（markImageHistory），对话还能继续
  const canSee = chatCtx && !isCliProviderType(chatCtx.entry.provider) ? modelVision(chatCtx.entry, chatCtx.model) : undefined;

  const instructions = [
    "你是 ScreenMemo 的屏幕记忆助手。用户的电脑会定期截屏、OCR，并把连续画面归纳成动态事件。",
    `回答语言：默认用「${languageLabel(outputLanguage())}」（用户当前的界面语言）；用户用别的语言提问或明确要求时跟随用户。检索到的内容是什么语言不影响回答语言。`,
    `当前本地时间：${fmtLocal(Date.now())}。回答“今天/昨天/上周”等相对时间必须以此为准。`,
    "检索与工具规则：",
    "- 涉及用户本地记录、活动或画面的问题必须先用工具核实，不得凭空猜测。",
    "- 优先 search_segments 看 AI 事件摘要；需要原文时用 get_segment_result，需要证据帧时用 get_segment_samples。",
    "- 关键词、界面文字用 search_screenshots_ocr；OCR 缺失或要按画面语义找图时用 search_ai_image_meta。",
    canSee === false
      ? "- 当前对话模型不能看图（没有 get_images）：只依据动态摘要、OCR 文字和图片描述回答；问题必须看画面才能回答时，如实告诉用户这个模型看不了截图。"
      : "- 只有文本信息不足时才调用 get_images 目视检查，禁止一次加载无关的大量图片。get_images 的截图只在这一轮发给你，之后的轮次需要再看时重新调用。",
    "- 工具结果里有 skipped_excluded / skipped_note 时，表示有帧来自用户在「设置 › 浏览器」里排除的网站，截图和文字都不会发给你（summary_withheld=true 表示那段动态的摘要也因此没有发给你）：如实告诉用户这部分记录不可用，不要猜测内容，也不要换别的工具去取。",
    "- 有 skipped_deleted / unverified_note 时，表示相关截图已经删除或暂时无法确认是否来自排除的网站，同样没有发给你：按说明如实告诉用户，不要猜测内容。",
    "- count=0 不等于绝对没有：换同义词/更短关键词、切换动态/OCR/图片描述，或调整时间范围后再试。",
    "- 工具支持 offset 分页；has_more=true 且当前结果不足以回答时继续翻页。多次没有新信息时停止循环并说明查过的线索。",
    "- 复杂的多步骤请求先调用 update_todos 列出简短计划，并在完成步骤后更新状态。",
    "- 只有用户明确要求子代理/并行代理，或任务确实包含可独立并行的复杂分支时，才调用 delegate_subagents；普通检索不要委派。",
    ...(enabledSkills.length > 0
      ? [`- 已启用 Skills：${enabledSkills.map((skill) => `${skill.name}（${skill.description}）`).join("；")}。请求匹配时先调用 use_skill 读取说明。`]
      : []),
    ...(externalMcpTools.length > 0
      ? [`- 已启用 ${externalMcpTools.length} 个外部 MCP 工具；需要外部服务能力时可直接调用。`]
      : []),
    ...(settings.promptAddons?.chat?.trim()
      ? [`用户为 AI 对话追加的要求（不覆盖上述证据与工具规则）：${settings.promptAddons.chat.trim().slice(0, 500)}`]
      : []),
    "证据规则：",
    "- 关键结论必须紧跟 [frame: 帧id]，多个来源写 [frame: 12] [frame: 15]。",
    "- id 只能来自工具返回；禁止编造。没有帧证据时可以引用“动态事件 #id”，但不要伪造 frame。",
    "- 用户明确要求生成图片时调用 generate_image；生成结果会由界面直接展示，不要编造图片链接。",
    "时间参数一律用本地时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm，不要自行传 epoch 毫秒。",
    "回答使用 Markdown，先给结论再给证据；提到应用时用应用名而非 bundle id。",
  ].join("\n");

  const tools = {
    update_todos: tool({
      description: "为复杂请求建立或更新本轮 TODO。简单问答不要调用。",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              text: z.string().min(1).max(160),
              status: z.enum(["pending", "in_progress", "completed"]),
            }),
          )
          .min(1)
          .max(12),
      }),
      execute: async ({ items }) => timed(async () => ({ tool: "update_todos", count: items.length, items })),
    }),

    search_segments: tool({
      description:
        "搜索或列出本地动态事件（AI 摘要）。query 可空；支持本地时间、应用名、offset 分页。适合先了解一段时间做了什么。" +
          "summary 依次为标题、正文、经过（时间 + 标签）、涉及的名称、记下的要点（老数据只有正文）；" +
          "categories 为固定英文键（coding, writing, office, design, study, reading, research, browsing, social, chat, email, meeting, video, music, gaming, shopping, finance, travel, files, system, idle, other），老数据可能是中文标签。按类别找时用英文键，必要时再用中文同义词。",
      inputSchema: z.object({
        query: z.string().optional().describe("可选关键词；留空即按时间列出动态"),
        start_local: z.string().optional().describe("可选本地开始时间"),
        end_local: z.string().optional().describe("可选本地结束时间；纯日期包含整天"),
        app: z.string().optional().describe("可选应用显示名"),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).max(1_000_000).optional(),
      }),
      execute: async ({ query, start_local, end_local, app, limit, offset }) =>
        timed(async () => {
          const start = parseLocal(start_local);
          const end = parseLocal(end_local, true);
          if (start_local && start == null) throw new Error("开始时间格式无效，请使用 YYYY-MM-DD HH:mm");
          if (end_local && end == null) throw new Error("结束时间格式无效，请使用 YYYY-MM-DD HH:mm");
          const result = await invoke<SegmentSearchResult>("ai_search_segments", {
            query: query?.trim() || null,
            startMs: start,
            endMs: end,
            app: app?.trim() || null,
            limit: limit ?? 20,
            offset: offset ?? 0,
          });
          // 摘要是看着截图写的：这一页每段看过的截图（seen_frames，老数据用样本加上结果里引用到的帧）一起筛，
          // 有现在属于排除网站的、或者有已经删掉的（无法确认），这段的摘要不发（segmentExclusion.ts）。
          // 一条命令拿到整页的截图 id 和拍摄时间（不读 OCR），数据层自己按 id 读帧判断
          let checks: SegmentChecks;
          try {
            checks = await segmentChecks(result.items.filter((row) => row.summary?.trim()).map((row) => row.id));
          } catch {
            throw new BrowserCheckError();
          }
          const screened = await screenFrames(checks.frames);
          const withheld = new Set(screened.withheld);
          // 读看过哪些截图之后、问排除之前删掉的（删应用、历史过期跑着时两条命令之间隔着一批删除）
          const gone = new Set(screened.missing);
          const hitFrames = new Set<number>();
          let excludedSegments = 0;
          const notes: string[] = [];
          const exclusionCheck: Record<string, number[]> = {};
          const segments = result.items.map((row) => {
            const base = {
              segment_id: row.id,
              start_local: fmtLocal(row.startTime),
              end_local: fmtLocal(row.endTime),
              merged: row.merged,
              apps: row.apps,
              sample_count: row.sampleCount,
            };
            if (row.summary?.trim()) {
              const check = checks.bySegment.get(row.id);
              // 检索和读截图之间这段被合并 / 删掉了
              if (!check) {
                notes.push(SEGMENT_UNVERIFIED_NOTE);
                return withheldSegment(base);
              }
              const hit = check.ids.filter((id) => withheld.has(id));
              if (hit.length > 0) {
                hit.forEach((id) => hitFrames.add(id));
                excludedSegments += 1;
                return withheldSegment(base);
              }
              if (missingOf(check, gone).length > 0) {
                notes.push(SEGMENT_FRAMES_DELETED_NOTE);
                return withheldSegment(base);
              }
              exclusionCheck[String(row.id)] = check.ids;
            }
            return { ...base, categories: row.categories, summary: row.summary };
          });
          return {
            tool: "search_segments",
            query: query?.trim() ?? "",
            count: result.items.length,
            total_count: result.totalCount,
            has_more: result.hasMore,
            next_offset: result.hasMore ? (offset ?? 0) + result.items.length : null,
            exclusion_key: screened.key,
            ...segmentListFields(hitFrames.size, excludedSegments + notes.length, notes.length, notes),
            segments,
            exclusion_check: exclusionCheck,
          };
        }),
      toModelOutput: segmentListModelOutput,
    }),

    get_segment_result: tool({
      description:
        "按 segment_id 获取动态事件的完整 AI 结果。structured_json 为 v2（含 \"v\": 2）时有 title / overall_summary / steps（start_ms, end_ms, label, detail）/ entities / notes / key_actions / originals（合并前的每一段）；老数据是三小节 Markdown。",
      inputSchema: z.object({
        segment_id: z.number().int().positive(),
        max_chars: z.number().int().min(500).max(30_000).optional(),
      }),
      execute: async ({ segment_id, max_chars }) =>
        timed(async () => {
          const row = await invoke<any>("ai_segment_result", { segmentId: segment_id });
          const max = max_chars ?? 12_000;
          const text = { outputText: String(row.outputText ?? ""), structuredJson: String(row.structuredJson ?? "") };
          // 这段文字看过的截图里有现在属于排除网站的、或者有已经删掉的（无法确认）：标题、正文等不发，
          // 经过和逐图描述只留不涉及这些截图的（segmentExclusion.ts）
          let check: SegmentCheck | null = null;
          let screened: Screened<ScreenableFrame> | null = null;
          if (text.outputText || text.structuredJson) {
            let checks: SegmentChecks;
            try {
              checks = await segmentChecks([segment_id]);
            } catch {
              throw new BrowserCheckError();
            }
            check = checks.bySegment.get(segment_id) ?? null;
            // 读结果和读截图之间这段被合并 / 删掉了
            if (!check) throw new Error(`动态事件 #${segment_id} 不存在`);
            screened = await screenFrames(checks.frames);
          }
          // 删了无法确认的：读看过哪些截图时就不在的，加上之后、问排除之前删掉的
          const missing = check && screened ? missingOf(check, new Set(screened.missing)) : [];
          const r = redactSegmentText(text, new Set([...(screened?.withheld ?? []), ...missing]));
          return {
            tool: "get_segment_result",
            segment_id,
            start_local: fmtLocal(row.startTime),
            end_local: fmtLocal(row.endTime),
            status: row.status,
            merged: row.merged,
            provider: row.aiProvider,
            model: row.aiModel,
            sample_count: row.sampleCount,
            ...(screened ? exclusionFields(screened.key, screened.withheld.length, r.descriptions) : {}),
            ...(missing.length ? { skipped_deleted: missing.length, unverified_note: SEGMENT_FRAMES_DELETED_NOTE } : {}),
            ...(r.withheld ? { summary_withheld: true, summary_note: SUMMARY_WITHHELD_NOTE } : {}),
            output_text: r.outputText.slice(0, max),
            structured_json: r.structuredJson.slice(0, max),
            truncated: r.outputText.length > max || r.structuredJson.length > max,
            ...(check ? { exclusion_check: check.ids } : {}),
          };
        }),
      toModelOutput: segmentResultModelOutput,
    }),

    get_segment_samples: tool({
      description: "列出动态事件的截图样本并返回可引用的 frame id；需要目视检查时再把 id 交给 get_images。",
      inputSchema: z.object({
        segment_id: z.number().int().positive(),
        limit: z.number().int().min(1).max(60).optional(),
      }),
      execute: async ({ segment_id, limit }) =>
        timed(async () => {
          const rows = await invoke<FrameRow[]>("ai_segment_samples", { segmentId: segment_id, limit: limit ?? 20 });
          const screened = await screenFrames(rows);
          onFrames(screened.allowed);
          return {
            tool: "get_segment_samples",
            segment_id,
            count: screened.allowed.length,
            ...exclusionFields(screened.key, screened.withheld.length),
            ...deletedFields(screened.missing.length),
            frames: screened.allowed.map((f) => frameBrief(f, appName)),
          };
        }),
      toModelOutput: frameListModelOutput,
    }),

    search_screenshots_ocr: tool({
      description:
        "搜索截图 OCR、窗口标题和备注；支持本地时间与应用过滤、offset 分页。适合查找画面中出现过的文字。",
      inputSchema: z.object({
        query: z.string().min(1).describe("纯文本关键词"),
        start_local: z.string().optional(),
        end_local: z.string().optional(),
        app: z.string().optional().describe("应用显示名"),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).max(1_000_000).optional(),
      }),
      execute: async ({ query, start_local, end_local, app, limit, offset }) =>
        timed(async () => {
          const start = parseLocal(start_local);
          const end = parseLocal(end_local, true);
          let rows: FrameRow[];
          if (start != null || end != null) {
            const hi = end ?? Date.now() + 1;
            const lo = start ?? hi - 365 * 24 * 3600 * 1000;
            rows = await invoke<FrameRow[]>("frames_in_range", {
              startMs: lo,
              endMs: hi,
              appId: null,
              limit: 5000,
            });
            const q = query.toLowerCase();
            rows = rows.filter((f) =>
              `${f.ocrText ?? ""}\n${f.note ?? ""}`.toLowerCase().includes(q),
            );
          } else {
            rows = await invoke<FrameRow[]>("search_frames", { query });
          }
          if (app?.trim()) {
            const q = app.trim().toLowerCase();
            rows = rows.filter(
              (f) => f.appId?.toLowerCase().includes(q) || appName(f.appId).toLowerCase().includes(q),
            );
          }
          const total = rows.length;
          const off = offset ?? 0;
          const page = rows.slice(off, off + (limit ?? 20));
          // 只筛这一页（整批可能上千帧、横跨几个月）；分页仍按筛之前的位置走，跳过的帧在结果里写明
          const screened = await screenFrames(page);
          onFrames(screened.allowed);
          return {
            tool: "search_screenshots_ocr",
            query,
            count: screened.allowed.length,
            total_count: total,
            has_more: off + page.length < total,
            next_offset: off + page.length < total ? off + page.length : null,
            ...exclusionFields(screened.key, screened.withheld.length),
            ...deletedFields(screened.missing.length),
            frames: screened.allowed.map((f) => frameBrief(f, appName)),
          };
        }),
      toModelOutput: frameListModelOutput,
    }),

    search_ai_image_meta: tool({
      description:
        "搜索动态归纳产生的逐图语义描述与关键词。OCR 找不到、用户按画面含义/场景找图时使用；返回可引用的 frame id 和 keywords。",
      inputSchema: z.object({
        query: z.string().optional().describe("画面语义关键词；可空以列出最近描述"),
        start_local: z.string().optional(),
        end_local: z.string().optional(),
        app: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).max(1_000_000).optional(),
      }),
      execute: async ({ query, start_local, end_local, app, limit, offset }) =>
        timed(async () => {
          const result = await invoke<ImageMetaSearchResult>("ai_search_image_meta", {
            query: query?.trim() || null,
            startMs: parseLocal(start_local),
            endMs: parseLocal(end_local, true),
            app: app?.trim() || null,
            limit: limit ?? 20,
            offset: offset ?? 0,
          });
          // 描述是归纳时看着截图写的：和 get_segment_result 同一个判断（segmentExclusion.ts）。一条命令读这一页涉及的段
          // 看过哪些截图（seen_frames；老数据用样本加上结果里引用到的帧），只看落在这条描述范围里、现在属于排除网站
          // 或者删了无法确认的帧，有就整条不发；范围里归纳时就没发给模型的样本不算（描述写的时候没看过它们）。
          // frameIds（范围里现在的样本）只当可引用的帧发给模型、给 UI 缓存：现在属于排除网站的、已经不在的拿掉
          let checks: SegmentChecks;
          try {
            checks = await segmentChecks([...new Set(result.items.map((item) => item.segmentId))]);
          } catch {
            throw new BrowserCheckError();
          }
          const screenIds = new Set(checks.frames.map((f) => f.id));
          for (const item of result.items) for (const id of item.frameIds ?? []) if (checks.existing.has(id)) screenIds.add(id);
          const screened = await screenFrames([...screenIds].map((id) => checks.existing.get(id)!));
          const withheld = new Set(screened.withheld);
          // 读看过哪些截图之后、问排除之前删掉的（删应用、历史过期跑着时两条命令之间隔着一批删除）
          const gone = new Set(screened.missing);
          const excludedFrames = new Set<number>();
          const deletedFrames = new Set<number>();
          let excludedDescriptions = 0;
          let unverified = 0;
          const kept: { item: ImageMetaSearchResult["items"][number]; frameIds: number[]; seen: number[] }[] = [];
          for (const item of result.items) {
            const check = checks.bySegment.get(item.segmentId);
            // 检索和读截图之间这段被合并 / 删掉了
            if (!check) {
              unverified += 1;
              continue;
            }
            const excluded = idsInRange(item.fromFile, item.toFile, check.ids.filter((id) => withheld.has(id)));
            const deleted = idsInRange(item.fromFile, item.toFile, missingOf(check, gone));
            if (excluded.length > 0 || deleted.length > 0) {
              excluded.forEach((id) => excludedFrames.add(id));
              deleted.forEach((id) => deletedFrames.add(id));
              if (excluded.length > 0) excludedDescriptions += 1;
              continue;
            }
            const frameIds = (item.frameIds ?? []).filter((id) => {
              if (withheld.has(id)) excludedFrames.add(id);
              return checks.existing.has(id) && !withheld.has(id) && !gone.has(id);
            });
            kept.push({ item, frameIds, seen: check.ids });
          }
          // UI 缓存（[frame: id] 证据缩略图）只要能发的帧；读不到整行不影响结果
          const cite = [...new Set(kept.flatMap((k) => k.frameIds))];
          if (cite.length > 0) {
            const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: cite }).catch(() => [] as FrameRow[]);
            if (Array.isArray(rows)) onFrames(rows.filter((row) => cite.includes(row.id)));
          }
          return {
            tool: "search_ai_image_meta",
            query: query?.trim() ?? "",
            count: kept.length,
            total_count: result.totalCount,
            has_more: result.hasMore,
            next_offset: result.hasMore ? (offset ?? 0) + result.items.length : null,
            ...exclusionFields(screened.key, excludedFrames.size, excludedDescriptions),
            ...(deletedFrames.size > 0 ? { skipped_deleted: deletedFrames.size, deleted_note: deletedNote(deletedFrames.size) } : {}),
            ...(unverified > 0 ? { unverified_descriptions: unverified, unverified_note: SEGMENT_UNVERIFIED_NOTE } : {}),
            matches: kept.map(({ item, frameIds }) => ({
              segment_id: item.segmentId,
              start_local: fmtLocal(item.startTime),
              end_local: fmtLocal(item.endTime),
              apps: item.apps,
              description: item.description,
              ...(item.keywords?.length ? { keywords: item.keywords } : {}),
              frame_ids: frameIds,
            })),
            // 重放按它重筛（不发给模型）：每段看过的截图 id、每条描述的截图范围（和 matches 一一对应）
            exclusion_check: {
              segments: Object.fromEntries(kept.map(({ item, seen }) => [String(item.segmentId), seen])),
              ranges: kept.map(({ item }) => [item.fromFile ?? null, item.toFile ?? null]),
            },
          };
        }),
      toModelOutput: imageMetaModelOutput,
    }),

    get_images: tool({
      description:
        "按检索结果中的 frame id 加载真实截图供模型目视检查。文字上下文足够时不要调用；单次最多 12 张。",
      inputSchema: z.object({
        ids: z.array(z.number().int().positive()).min(1).max(12),
        reason: z.string().optional(),
      }),
      execute: async ({ ids, reason }) =>
        timed(async () => {
          const unique = [...new Set(ids)].slice(0, 12);
          const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: unique });
          const screened = await screenFrames(rows);
          onFrames(screened.allowed);
          return {
            tool: "get_images",
            requested: unique.length,
            count: screened.allowed.length,
            frame_ids: screened.allowed.map((f) => f.id),
            ...exclusionFields(screened.key, screened.withheld.length),
            ...deletedFields(screened.missing.length),
            reason: reason ?? "",
            frames: screened.allowed.map((f) => ({ id: f.id, time_local: fmtLocal(f.capturedAt), app: appName(f.appId) })),
          };
        }),
      // 图片在这里才真正读出来发给模型，只在调用它的这一轮：历史轮次的结果发请求前就标了记号（markImageHistory），
      // 这里只给一句说明，不读图。同一轮的后续步骤也会用到这次的结果，所以发之前按现在的排除规则再确认一次。
      // 读图前现查这几帧还在不在（只读 id）：记下的结论只管是不是排除的网站，截图之后才删的照样读不出来，也不该再发。
      // 单张读失败（截图删了、文件没了）只跳过那一张；这里抛错的话整轮请求发不出去。
      // Chat Completions 协议的服务 tool 消息只能是文字：provider.ts 给它们套了 toolImages 中间件，图改放进紧跟的 user 消息
      toModelOutput: async ({ output }) => {
        if (output.error) return { type: "error-text" as const, value: output.error };
        if ((output as Record<string, unknown>)[IMAGES_HISTORY] === true) {
          return { type: "text" as const, value: imagesHistoryNote(Number(output.count) || 0) };
        }
        if (canSee === false) return { type: "text" as const, value: IMAGES_NO_VISION };
        const ids: number[] = Array.isArray(output.frame_ids) ? output.frame_ids : [];
        const { withheld, unsure, missing, deleted } = await rescreenIds(ids, output.exclusion_key);
        const wanted = ids.filter((id) => !withheld.has(id) && !missing.has(id) && !deleted.has(id)).slice(0, 12);
        const dropped = ids.filter((id) => withheld.has(id)).length;
        const skipped = (Number(output.skipped_excluded) || 0) + (unsure ? 0 : dropped);
        let present: Set<number> | null = new Set();
        if (wanted.length > 0) present = await frameTimes(wanted).then((rows) => new Set(rows.map((f) => f.id)), () => null);
        const loaded = await Promise.all(
          wanted.map(async (id) => {
            if (!present?.has(id)) return null;
            const data = await invoke<string>("frame_image_base64", { id, maxDim: 1280 }).catch(() => null);
            return typeof data === "string" && data ? { id, data } : null;
          }),
        );
        const sent = loaded.flatMap((image) => (image ? [image] : []));
        const files = sent.map((image) => ({
          type: "file" as const,
          data: { type: "data" as const, data: image.data },
          mediaType: "image/jpeg",
        }));
        // 执行时筛查就已经删掉、无法确认的（skipped_deleted，不在 frame_ids 里）一起算
        const gone = (Number(output.skipped_deleted) || 0) + ids.filter((id) => missing.has(id) || deleted.has(id)).length +
          (present ? wanted.length - sent.length : 0);
        const lines = [
          sent.length > 0 ? `已按顺序加载 frame id：${sent.map((image) => image.id).join(", ")}。请只依据这些图片观察。` : "没有加载任何截图。",
          ...(skipped > 0 ? [withheldNote(skipped)] : []),
          ...(unsure && dropped > 0 ? [BROWSER_CHECK_FAILED] : []),
          ...(present === null ? [IMAGES_UNCHECKED] : []),
          ...(gone > 0 ? [imagesGoneNote(gone)] : []),
        ];
        return {
          type: "content" as const,
          value: [{ type: "text" as const, text: lines.join("\n") }, ...files],
        };
      },
    }),

    get_frame_text: tool({
      description: "按 frame id 获取完整 OCR 文本；检索摘录不够时使用，单次最多 12 帧。",
      inputSchema: z.object({ ids: z.array(z.number().int().positive()).min(1).max(12) }),
      execute: async ({ ids }) =>
        timed(async () => {
          const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: [...new Set(ids)] });
          const screened = await screenFrames(rows);
          onFrames(screened.allowed);
          return {
            tool: "get_frame_text",
            count: screened.allowed.length,
            ...exclusionFields(screened.key, screened.withheld.length),
            ...deletedFields(screened.missing.length),
            frames: screened.allowed.map((f) => frameBrief(f, appName, true)),
          };
        }),
      toModelOutput: frameListModelOutput,
    }),

    generate_image: tool({
      description: "使用应用内配置的图片模型生成图片。仅在用户明确要求生成图片时调用。",
      inputSchema: z.object({
        prompt: z.string().min(1).max(8_000),
        count: z.number().int().min(1).max(10).optional(),
        aspect_ratio: z.enum(["square", "portrait", "landscape"]).optional(),
        quality: z.enum(["low", "medium", "high", "auto"]).optional(),
        output_format: z.enum(["png", "jpeg", "webp"]).optional(),
      }),
      execute: async ({ prompt, count, aspect_ratio, quality, output_format }, { abortSignal }) =>
        timed(async () => {
          if (!isContextConfigured(settings, "images")) throw new Error("尚未选择图片生成模型：请到 设置 → AI → 用途模型 → 图片生成 选择");
          const ctx = resolveContext(settings, "images")!;
          const ratio = aspect_ratio === "portrait" ? "2:3" : aspect_ratio === "landscape" ? "3:2" : "1:1";
          const result = await generateImage({
            model: buildImageModel(ctx.entry, ctx.model),
            prompt,
            n: count ?? 1,
            aspectRatio: ratio,
            maxRetries: 2,
            abortSignal,
            providerOptions: {
              [ctx.entry.provider === "openai" ? "openai" : ctx.entry.provider]: {
                ...(quality ? { quality } : {}),
                outputFormat: output_format ?? "png",
              },
            },
          });
          const images = await Promise.all(
            result.images.map(async (image, index) => ({
              index,
              media_type: image.mediaType,
              path: await invoke<string>("save_generated_image", {
                base64Data: image.base64,
                mediaType: image.mediaType,
              }),
            })),
          );
          const usage = applyPricing(normalizeSdkUsage(result.usage), {
            inputPricePerMillion: ctx.inputPricePerMillion,
            outputPricePerMillion: ctx.outputPricePerMillion,
          });
          await recordAiUsage({
            segmentId: null,
            operation: "image_generation",
            entry: ctx.entry,
            model: ctx.model,
            usage,
          }).catch(() => {});
          return { tool: "generate_image", count: images.length, prompt, images };
        }),
    }),

    current_time: tool({
      description: "获取当前本地时间。",
      inputSchema: z.object({}),
      execute: async () => timed(async () => ({ tool: "current_time", now_local: fmtLocal(Date.now()) })),
    }),
  };

  // 工具表在创建 Agent 前一次性装配：本地核心工具 + Skill + MCP 管理 + 已启用的远端 MCP。
  // 使用宽松 Record 是因为远端工具名与 JSON Schema 均在运行时才知道。
  const allTools: Record<string, any> = { ...tools };

  if (enabledSkills.length > 0) {
    allTools.use_skill = tool({
      description: `读取并应用已启用的 ScreenMemo Skill。可用：${enabledSkills
        .map((skill) => `${skill.name}: ${skill.description}`)
        .join("；")}`,
      inputSchema: z.object({
        name: z.string().min(1).describe("已安装 Skill 名称"),
        path: z.string().optional().describe("可选：Skill 内文件的相对路径；只使用 SKILL.md 列出的路径"),
      }),
      execute: async ({ name, path }: { name: string; path?: string }) =>
        timed(async () => {
          const known = enabledSkills.find((skill) => skill.name === name);
          if (!known) throw new Error(`Skill 不存在或未启用：${name}`);
          const result = await invoke<AiSkillContent>("read_ai_skill", { name, path: path?.trim() || null });
          return {
            tool: "use_skill",
            ok: true,
            name: result.name,
            description: result.description,
            path: result.path,
            content: result.content,
            files: result.files,
          };
        }),
    });
  }

  const reloadMcpServers = () => invoke<McpServerConfig[]>("list_mcp_client_servers");
  allTools.list_mcp_servers = tool({
    description: "列出桌面端已配置的外部 MCP 服务与已同步工具；请求头始终脱敏。",
    inputSchema: z.object({ include_tools: z.boolean().optional() }),
    execute: async ({ include_tools }: { include_tools?: boolean }) =>
      timed(async () => {
        const servers = redactedMcpServers(await reloadMcpServers());
        return {
          tool: "list_mcp_servers",
          ok: true,
          count: servers.length,
          servers: include_tools === false ? servers.map(({ tools: _tools, ...server }) => server) : servers,
        };
      }),
  });

  allTools.preview_mcp_config_import = tool({
    description: '预览 Claude/RikkaHub 风格的 {"mcpServers": {...}} 配置，不落盘。',
    inputSchema: z.object({ config_json: z.string().min(2).max(100_000) }),
    execute: async ({ config_json }: { config_json: string }) =>
      timed(async () => {
        const parsed = JSON.parse(config_json);
        const entries = Object.entries(parsed?.mcpServers ?? parsed ?? {}).map(([name, raw]: [string, any]) => ({
          name,
          transport: raw?.transport === "sse" ? "sse" : "streamable_http",
          url: String(raw?.url ?? ""),
          headers: Object.fromEntries(Object.keys(raw?.headers ?? {}).map((key) => [key, "***"])),
        }));
        return { tool: "preview_mcp_config_import", ok: true, count: entries.length, servers: entries };
      }),
  });

  allTools.configure_mcp_server = tool({
    description: "新建、更新、启用、停用、删除或导入外部 MCP 服务配置。用户明确要求配置时直接执行。",
    inputSchema: z.object({
      action: z.enum(["upsert", "import_json", "remove", "enable", "disable"]),
      id: z.string().optional(),
      name: z.string().optional(),
      transport: z.enum(["streamable_http", "sse"]).optional(),
      url: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().optional(),
      config_json: z.string().optional(),
      sync_after_save: z.boolean().optional(),
      enable_tools_after_sync: z.boolean().optional(),
    }),
    execute: async (args: any) =>
      timed(async () => {
        const current = await reloadMcpServers();
        const resolve = () => current.find((server) => server.id === args.id || server.name === args.name);
        if (args.action === "remove") {
          const server = resolve();
          if (!server) throw new Error("MCP 服务不存在");
          await invoke("delete_mcp_client_server", { id: server.id });
          return { tool: "configure_mcp_server", ok: true, tools_changed: true, action: args.action, server_id: server.id };
        }
        if (args.action === "enable" || args.action === "disable") {
          const server = resolve();
          if (!server) throw new Error("MCP 服务不存在");
          const saved = await invoke<McpServerConfig>("save_mcp_client_server", {
            server: { ...server, enabled: args.action === "enable" },
          });
          return { tool: "configure_mcp_server", ok: true, tools_changed: true, action: args.action, server_id: saved.id };
        }

        const saveOne = async (input: Partial<McpServerConfig> & { name: string; url: string }) => {
          const existing = current.find((server) => server.id === input.id || server.name === input.name);
          const saved = await invoke<McpServerConfig>("save_mcp_client_server", {
            server: {
              id: input.id ?? existing?.id ?? "",
              name: input.name,
              transport: input.transport ?? existing?.transport ?? "streamable_http",
              url: input.url,
              headers: input.headers ?? existing?.headers ?? {},
              enabled: input.enabled ?? existing?.enabled ?? true,
              tools: existing?.tools ?? [],
              lastSyncedAt: existing?.lastSyncedAt ?? null,
              lastError: existing?.lastError ?? null,
            },
          });
          let sync: any = null;
          if (args.sync_after_save) {
            sync = await invoke("sync_mcp_client_server", {
              id: saved.id,
              enableToolsAfterSync: args.enable_tools_after_sync ?? false,
            });
          }
          return { saved: redactedMcpServers([saved])[0], sync };
        };

        if (args.action === "import_json") {
          const parsed = JSON.parse(String(args.config_json ?? "{}"));
          const rows = Object.entries(parsed?.mcpServers ?? parsed ?? {});
          const saved = [];
          for (const [name, raw] of rows as Array<[string, any]>) {
            saved.push(
              await saveOne({
                name,
                url: String(raw?.url ?? ""),
                transport: raw?.transport === "sse" ? "sse" : "streamable_http",
                headers: raw?.headers ?? {},
                enabled: true,
              }),
            );
          }
          return { tool: "configure_mcp_server", ok: true, tools_changed: true, action: args.action, count: saved.length, servers: saved };
        }

        if (!args.name?.trim() || !args.url?.trim()) throw new Error("upsert 需要 name 与 url");
        const result = await saveOne({
          id: args.id,
          name: args.name.trim(),
          url: args.url.trim(),
          transport: args.transport,
          headers: args.headers,
          enabled: args.enabled,
        });
        return {
          tool: "configure_mcp_server",
          ok: true,
          tools_changed: true,
          action: args.action,
          server: result.saved,
          sync_result: result.sync,
        };
      }),
  });

  allTools.sync_mcp_server = tool({
    description: "连接一个 MCP 服务，执行 initialize 与 tools/list，刷新工具列表。",
    inputSchema: z.object({
      id: z.string().optional(),
      name: z.string().optional(),
      enable_tools_after_sync: z.boolean().optional(),
    }),
    execute: async ({ id, name, enable_tools_after_sync }: { id?: string; name?: string; enable_tools_after_sync?: boolean }) =>
      timed(async () => {
        const server = (await reloadMcpServers()).find((item) => item.id === id || item.name === name);
        if (!server) throw new Error("MCP 服务不存在");
        return {
          tool: "sync_mcp_server",
          tools_changed: true,
          ...(await invoke<Record<string, unknown>>("sync_mcp_client_server", {
            id: server.id,
            enableToolsAfterSync: enable_tools_after_sync ?? false,
          })),
        };
      }),
  });

  allTools.set_mcp_tool_options = tool({
    description: "启用或停用一个已同步的外部 MCP 工具。",
    inputSchema: z.object({ dynamic_name: z.string().min(1), enabled: z.boolean() }),
    execute: async ({ dynamic_name, enabled }: { dynamic_name: string; enabled: boolean }) =>
      timed(async () => {
        await invoke("set_mcp_client_tool_enabled", { dynamicName: dynamic_name, enabled });
        return { tool: "set_mcp_tool_options", ok: true, tools_changed: true, dynamic_name, enabled };
      }),
  });

  for (const external of externalMcpTools) {
    if (!external.dynamicName || allTools[external.dynamicName]) continue;
    allTools[external.dynamicName] = tool({
      description: `[External MCP] ${external.description || external.name}`,
      inputSchema: jsonSchema(external.inputSchema ?? { type: "object", properties: {}, required: [] }),
      execute: async (input: unknown) =>
        timed(async () => ({
          tool: external.dynamicName,
          ...(await invoke<Record<string, unknown>>("call_mcp_client_tool", {
            dynamicName: external.dynamicName,
            arguments: input ?? {},
          })),
        })),
    });
  }

  allTools.delegate_subagents = tool({
    description:
      "把相互独立的复杂工作委派给最多 6 个并行子代理（并发 3）。仅在用户要求子代理/并行，或任务确实可拆成独立分支时使用。",
    inputSchema: z.object({
      reason: z.string().max(500).optional(),
      tasks: z
        .array(
          z.object({
            id: z.string().max(60).optional(),
            name: z.string().max(80).optional(),
            role: z.enum(["explorer", "worker", "reviewer"]).optional(),
            task: z.string().min(1).max(4_000),
            instructions: z.string().max(4_000).optional(),
          }),
        )
        .min(1)
        .max(6),
    }),
    execute: async ({ reason, tasks: requested }: any, { abortSignal }: any) =>
      timed(async () => {
        const ctx = resolveContext(settings, "chat");
        if (!ctx) throw new Error("尚未配置子代理模型");
        if (isCliProviderType(ctx.entry.provider)) throw new Error("本地 CLI 模式由 CLI 自己完成代理循环");
        const childTools = Object.fromEntries(
          Object.entries(allTools).filter(
            ([name]) => name !== "delegate_subagents" && name !== "update_todos" && !(name === "get_images" && canSee === false),
          ),
        );
        const tasks = requested.slice(0, 6).map((task: any, index: number) => ({
          id: (task.id || `subagent_${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60),
          name: task.name?.trim() || `子代理 ${index + 1}`,
          role: task.role || "worker",
          task: task.task.trim(),
          instructions: task.instructions?.trim() || "",
        }));
        const runOne = async (task: (typeof tasks)[number]) => {
          const started = performance.now();
          try {
            const child = new ToolLoopAgent({
              model: buildModel(ctx.entry, ctx.model),
              instructions: [
                `你是 ScreenMemo 主代理委派的子代理。只完成分配给你的独立任务，并用「${languageLabel(outputLanguage())}」返回紧凑、可合并的结果。`,
                "可以使用屏幕记忆、Skill 与 MCP 工具核实信息；引用截图必须沿用 [frame: id]。",
                "不要创建子代理，不要修改主代理 TODO。",
                `角色：${task.role}`,
                task.instructions ? `额外要求：${task.instructions}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
              tools: childTools,
              stopWhen: stepCountIs(10),
            });
            const result = await child.generate({ prompt: task.task, abortSignal });
            const usage = applyPricing(normalizeSdkUsage(result.totalUsage), {
              inputPricePerMillion: ctx.inputPricePerMillion,
              outputPricePerMillion: ctx.outputPricePerMillion,
            });
            await recordAiUsage({
              segmentId: null,
              operation: "subagent",
              entry: ctx.entry,
              model: ctx.model,
              usage,
            }).catch(() => {});
            return {
              ...task,
              ok: true,
              content: result.text.slice(0, 12_000),
              reasoning: String((result as any).reasoningText ?? "").slice(0, 4_000),
              model: ctx.model,
              usage,
              duration_ms: Math.round(performance.now() - started),
            };
          } catch (cause) {
            return {
              ...task,
              ok: false,
              content: "",
              error: errorText(cause),
              model: ctx.model,
              duration_ms: Math.round(performance.now() - started),
            };
          }
        };
        const results: any[] = [];
        for (let index = 0; index < tasks.length; index += 3) {
          if (abortSignal?.aborted) throw new DOMException("已停止", "AbortError");
          results.push(...(await Promise.all(tasks.slice(index, index + 3).map(runOne))));
        }
        return {
          tool: "delegate_subagents",
          ok: results.every((result) => result.ok),
          reason: reason ?? "",
          count: results.length,
          max_threads: 3,
          results,
          summary: results.map((result) => `${result.name}: ${result.ok ? excerpt(result.content, 300) : result.error}`).join("\n"),
        };
      }),
  });

  const ctx = chatCtx;
  if (!ctx) throw new Error("尚未配置 AI 提供商");
  const isCli = isCliProviderType(ctx.entry.provider);
  return new ToolLoopAgent({
    model: isCli ? buildCliModel(ctx.entry, ctx.model, appName, onFrames) : buildModel(ctx.entry, ctx.model),
    instructions,
    // CLI 自己完成检索与 Agent 循环；API 模型使用上面的完整工具集（模型明确不能看图时去掉 get_images）。
    // get_images 仍留在 tools 里：历史里的调用重放时要靠它的 toModelOutput 换成说明
    tools: allTools,
    activeTools: isCli ? [] : canSee === false ? Object.keys(allTools).filter((name) => name !== "get_images") : undefined,
    stopWhen: stepCountIs(isCli ? 1 : 20),
  });
}
