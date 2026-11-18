/**
 * M4 Answer：证据登记表（规格 §5.5、§14.2「useEvidence(messageId) + HoverLink 上下文」）。
 *
 * 一轮回答（turnId = 这一轮第一条 assistant UIMessage 的 id = assistant-ui 合并后的 message.id）的证据：
 * - 截图：正文和推理里 [frame:id] 引用的帧（按时间排序，查看器在这份列表里 ← →）；
 * - 动态：[seg:id] 引用的段，时间、标题来自对话里的工具结果（search_segments / get_segment_result / 样本 / 逐图描述）；
 * - 网页：[web:id]（工具给出的网页记录）和服务商联网搜索的 source-url 出处；
 * - 正文一处都没引用时，退回「工具用到的」：看过的截图（get_images / get_frame_text）、查到的动态。
 * 稳定 key：`${turnId}:${kind}:${id}`（types.ts 的 evidenceKey），正文 chip、页脚、来源条、右栏共用。
 * 截图编号（图 1、图 2…）：正文文字（bodyTextOf，和过程模型的 answerText 同一个规则）里按第一次出现的顺序，
 * 删了的 / 不显示的不编号；figureList = 有编号的按编号 + 其余能显示的按时间，查看器 / 标记 / 大图 / 来源块共用。
 * 动态标题去掉开头重复的时间段（cleanSegTitle），最长 120 字；摘要第一句（blurb，D03 来源行）和标题走同一个守卫。
 * D03 给一轮加了：startedAt（这一轮开始）、window（这一轮工具查的时间窗口）、queries（全部截图文字检索词，焦点裁切用）、
 * singleDay（引用的帧和动态都在同一天时那天 0 点：chip 省日期）、segApps（动态的真 app id，ai_segment_rows）。
 *
 * 守卫（brief §2.8：截图 / 动态只能走现有守卫路径，拿不准就不显示）：
 * - 帧：缓存里没有的先 frames_by_ids 补水（数据层没有 = 截图已删除），再按现在的排除规则 rescreenIds
 *   （browserExclusion.ts，和历史重放发给模型时同一个判断）：排除的网站 / 判断读不到 → 不显示（hidden），
 *   删了 → deleted；还没确认完的 → pending（chip 只占位、不出图）。
 * - 动态标题：只有工具结果里带了摘要、记下了筛查依据（exclusion_key + exclusion_check），并且按现在的规则重筛干净时才显示；
 *   否则只显示时间。
 *
 * 联动：useHoverLink 把悬停的 key 写进页面的 hover store（requestAnimationFrame 合批 = 节流）；
 * 回答完成后才启用（enabled），只用中性底色（样式在 answer.css / aside.css）。
 *
 * 契约（M2 在用，签名不变）：collectMessageEvidence、useEvidence、useConversationEvidence、useHoverLink。
 */
import { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import { getExternalStoreMessages, useAuiState } from "@assistant-ui/react";
import { invoke } from "../../platform";
import { currentLang } from "../../i18n";
import { exclusionKey, readBrowserPolicy, rescreenIds } from "../../ai/browserExclusion";
import type { FrameRow } from "../../types";
import { assistantTurns, createStore, useAiChat, useAiPage, useIsEvidenceHovered, useStoreSelector, type EvidenceApi, type Store } from "./context";
import { splitEvidence } from "./remarkEvidence";
import { isToolPart } from "./toolPresenter";
import { queryWindowOf, turnStartOf, type TimeRange } from "./turnTimeline";
import { dayStartOf, enLocale } from "./dateFormat";
import { useSegmentRows } from "./segmentRows";
import type { EvidenceKey, MessageEvidence, SegmentEvidence, WebEvidence } from "./types";

/* =====================================================================
   从消息里读引用和工具结果（纯函数，按消息对象缓存）
   ===================================================================== */

/** 工具结果里的一段动态（标题要过守卫才显示） */
export type SegInfo = SegmentEvidence & {
  /** 工具结果说摘要没发（排除的网站 / 截图删了 / 无法确认）：标题永远不显示 */
  withheld: boolean;
  /** 标题的筛查依据：工具执行时的策略指纹 + 这段看过的截图 id；没有就不显示标题 */
  check: { key: unknown; ids: number[] } | null;
};

export type MessageRefs = {
  /** 正文 / 推理里引用的帧（按出现顺序，去重） */
  frameIds: number[];
  segIds: number[];
  webIds: number[];
  /** 工具看过的截图（get_images / get_frame_text） */
  usedFrameIds: number[];
  /** 工具打开 / 查到的动态（先打开的，再查到的） */
  usedSegIds: number[];
  /** 工具结果里的动态信息 */
  segments: SegInfo[];
  /** 工具给出的网页记录（P3 的网页工具；P0 没有）+ source-url 出处 */
  webRecords: WebEvidence[];
  sources: WebEvidence[];
  /** 截图文字的检索词（查看器 OCR 高亮） */
  queries: string[];
};

const EMPTY_REFS: MessageRefs = Object.freeze({
  frameIds: [],
  segIds: [],
  webIds: [],
  usedFrameIds: [],
  usedSegIds: [],
  segments: [],
  webRecords: [],
  sources: [],
  queries: [],
}) as MessageRefs;

const refsCache = new WeakMap<object, MessageRefs>();

/** 去掉代码块、行内代码和 followups-v1 块（里面的标记不算引用） */
export function stripCode(text: string): string {
  return text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1").replace(/`[^`\n]*`/g, "");
}

/** 一段文字里引用的 id（按出现顺序） */
export function citedIds(text: string): { frames: number[]; segs: number[]; webs: number[] } {
  const frames: number[] = [];
  const segs: number[] = [];
  const webs: number[] = [];
  const add = (list: number[], id: number) => {
    if (!list.includes(id)) list.push(id);
  };
  for (const piece of splitEvidence(stripCode(text))) {
    if (piece.kind !== "node") continue;
    const node = piece.node;
    if (node.type === "evidence") node.frameIds.forEach((id) => add(frames, id));
    else if (node.type === "segRef") add(segs, node.segmentId);
    else if (node.type === "webRef") add(webs, node.webId);
  }
  return { frames, segs, webs };
}

/** "YYYY-MM-DD HH:mm(:ss)" 本地时间 → 毫秒 */
export function parseLocalTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(value.trim());
  if (!m) return null;
  const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
/** 毫秒 → 本地日期 YYYY-MM-DD */
export const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

/**
 * 动态标题开头重复的时间段（「17:46:36-19:49:48，主要跟进…」「11/12 17:46–19:49 在 Codex…」）：卡片 / 来源里
 * 时间已经单独写了一遍，标题再写一遍就成了「17:46–19:49 17:46:36-19:49:48，…」。不以时间开头的原样返回
 */
const LEADING_TIME_RANGE =
  /^\s*(?:\d{1,2}[/.-]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*[-–—~～至到]\s*\d{1,2}:\d{2}(?::\d{2})?\s*[，,、:：;；.。]?\s*/u;
export function cleanSegTitle(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.replace(LEADING_TIME_RANGE, "");
}

/** 第一行非空文字（去掉标题的 #、开头重复的时间段），超过 max 个字截断 */
const firstLine = (value: unknown, max = 120): string => {
  if (typeof value !== "string") return "";
  const line =
    value
      .split(/\r?\n/)
      .map((s) => cleanSegTitle(s.replace(/^#+\s*/, "").trim()).trim())
      .find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** blurbOf 的结果（null = 没有）：最近用过的放最后，超了丢最早的 */
const blurbCache = new Map<string, string | null>();
const BLURB_CACHE_MAX = 2000;

/** 切句器按语言复用（new Intl.Segmenter 很贵：流式时每 40ms 要给几百段摘要各切一次） */
const sentenceSegmenters = new Map<string, Intl.Segmenter>();
function sentenceSegmenter(locale: string): Intl.Segmenter | null {
  const Seg = (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof Seg !== "function") return null;
  let seg = sentenceSegmenters.get(locale);
  if (!seg) {
    seg = new Seg(locale, { granularity: "sentence" });
    sentenceSegmenters.set(locale, seg);
  }
  return seg;
}

/** 一段文字的第一句（Intl.Segmenter 按界面语言切句；没有时按句末标点） */
function firstSentence(text: string, locale: string): string {
  if (typeof (Intl as unknown as { Segmenter?: unknown }).Segmenter === "function") {
    try {
      const seg = sentenceSegmenter(locale)!;
      for (const piece of seg.segment(text)) {
        const sentence = piece.segment.trim();
        if (sentence) return sentence;
      }
      return "";
    } catch {
      /* 老环境：退回按标点切 */
    }
  }
  const m = /^[\s\S]*?(?:[。！？!?]+|\.(?=\s|$))/u.exec(text);
  return (m ? m[0] : text).trim();
}

/**
 * 摘要第一句（D03 来源行的一句话简介）：去掉第一条非空行（就是标题，firstLine 取的那一行）、Markdown 记号（#、**、- ）和
 * 开头重复的时间段，取第一句，超过 max 个字截断加「…」；没有就不给。
 * 标题之后的小节标题行（「## 关键操作」）整行跳过——它不是句子，留着会和下一条并成「关键操作 查看…」；
 * 开头的括注（「（约45分钟），主要在…」）去掉——那是时长之类的旁注，不是这段在做什么。
 */
export function blurbOf(value: unknown, max = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  // 流式时 messageRefs 每批 token 都对这一轮全部的工具结果重跑一遍（消息对象每次都是新的）：同一段摘要按原文记住结果
  const locale = currentLang() === "zh" ? "zh" : enLocale();
  const key = `${locale}\u0000${max}\u0000${value}`;
  const hit = blurbCache.get(key);
  if (hit !== undefined) {
    blurbCache.delete(key);
    blurbCache.set(key, hit);
    return hit ?? undefined;
  }
  const out = computeBlurb(value, max, locale);
  blurbCache.set(key, out ?? null);
  if (blurbCache.size > BLURB_CACHE_MAX) blurbCache.delete(blurbCache.keys().next().value as string);
  return out;
}

function computeBlurb(value: string, max: number, locale: string): string | undefined {
  const lines = value.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) return undefined;
  const joined = lines
    .slice(first + 1)
    .filter((line) => !/^\s*#{1,6}\s/.test(line))
    .map((line) =>
      cleanSegTitle(
        line
          .replace(/^\s*#+\s*/, "")
          .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
          .replace(/\*\*|__/g, "")
          .trim(),
      ).trim(),
    )
    .filter(Boolean)
    .join(" ");
  const rest = joined.replace(/^[（(][^（）()]{1,24}[）)]\s*[，,、:：;；]?\s*/u, "").trim();
  if (!rest) return undefined;
  const sentence = firstSentence(rest, locale);
  if (!sentence) return undefined;
  const chars = [...sentence];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : sentence;
}

const numList = (value: unknown): number[] =>
  Array.isArray(value) ? value.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];

const strList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((s): s is string => typeof s === "string" && !!s.trim()) : []);

const domainOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

function segInfo(
  raw: { segment_id?: unknown; start_local?: unknown; end_local?: unknown; apps?: unknown },
  extra: { title?: string; blurb?: string; withheld?: boolean; check?: SegInfo["check"] } = {},
): SegInfo | null {
  const id = Number(raw.segment_id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const start = parseLocalTime(raw.start_local);
  const end = parseLocalTime(raw.end_local);
  return {
    id,
    day: start != null ? localDay(start) : "",
    title: extra.title ?? "",
    startTime: start ?? 0,
    endTime: end ?? start ?? 0,
    appIds: strList(raw.apps),
    ...(extra.blurb ? { blurb: extra.blurb } : {}),
    withheld: !!extra.withheld,
    check: extra.check ?? null,
  };
}

/** get_segment_result 的标题：v2 structured_json 的 title，没有就取正文第一行 */
function resultTitle(output: any): string {
  try {
    const parsed = JSON.parse(String(output.structured_json ?? ""));
    if (parsed && typeof parsed.title === "string" && parsed.title.trim()) return firstLine(parsed.title);
  } catch {
    /* 截断过的 JSON 读不出来：退回正文 */
  }
  return firstLine(output.output_text);
}

/** 一条 UIMessage 的引用和工具结果（按消息对象缓存；流式中的消息每次都是新对象，只重算它自己） */
export function messageRefs(message: any): MessageRefs {
  if (!message || typeof message !== "object") return EMPTY_REFS;
  const hit = refsCache.get(message);
  if (hit) return hit;
  if (message.role !== "assistant" || !Array.isArray(message.parts)) {
    refsCache.set(message, EMPTY_REFS);
    return EMPTY_REFS;
  }
  const out: MessageRefs = { frameIds: [], segIds: [], webIds: [], usedFrameIds: [], usedSegIds: [], segments: [], webRecords: [], sources: [], queries: [] };
  const add = (list: number[], ids: number[]) => ids.forEach((id) => !list.includes(id) && list.push(id));
  for (const part of message.parts as any[]) {
    if (!part || typeof part.type !== "string") continue;
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
      const ids = citedIds(part.text);
      add(out.frameIds, ids.frames);
      add(out.segIds, ids.segs);
      add(out.webIds, ids.webs);
      continue;
    }
    if (part.type === "source-url" && typeof part.url === "string") {
      out.sources.push({
        id: -(out.sources.length + 1),
        url: part.url,
        domain: domainOf(part.url),
        ...(typeof part.title === "string" && part.title.trim() ? { title: part.title.trim() } : {}),
      });
      continue;
    }
    const name = part.type.startsWith("tool-") ? part.type.slice(5) : part.type === "dynamic-tool" ? String(part.toolName ?? "") : "";
    if (!name) continue;
    const input = part.input ?? {};
    if (name === "search_screenshots_ocr" && typeof input.query === "string" && input.query.trim()) out.queries.push(input.query.trim());
    if (part.state !== "output-available") continue;
    const output = part.output;
    if (!output || typeof output !== "object" || output.error) continue;
    switch (name) {
      case "get_images":
        add(out.usedFrameIds, numList(output.frame_ids));
        break;
      case "get_frame_text":
        add(out.usedFrameIds, numList((output.frames ?? []).map((f: any) => f?.id)));
        break;
      case "search_segments": {
        const checks = output.exclusion_check && typeof output.exclusion_check === "object" ? output.exclusion_check : {};
        for (const s of Array.isArray(output.segments) ? output.segments : []) {
          const ids = checks[String(s?.segment_id)];
          const hasSummary = typeof s?.summary === "string" && s.summary.trim() !== "";
          const info = segInfo(s, {
            title: hasSummary && !s.summary_withheld ? firstLine(s.summary) : "",
            blurb: hasSummary && !s.summary_withheld ? blurbOf(s.summary) : undefined,
            withheld: !!s?.summary_withheld,
            check: Array.isArray(ids) ? { key: output.exclusion_key, ids: numList(ids) } : null,
          });
          if (info) {
            out.segments.push(info);
            add(out.usedSegIds, [info.id]);
          }
        }
        break;
      }
      case "get_segment_result": {
        const withheld = !!output.summary_withheld;
        const info = segInfo(output, {
          title: withheld ? "" : resultTitle(output),
          blurb: withheld ? undefined : blurbOf(output.output_text),
          withheld,
          check: Array.isArray(output.exclusion_check) ? { key: output.exclusion_key, ids: numList(output.exclusion_check) } : null,
        });
        if (info) {
          out.segments.push(info);
          add(out.usedSegIds, [info.id]);
        }
        break;
      }
      case "get_segment_samples": {
        const times = (Array.isArray(output.frames) ? output.frames : []).map((f: any) => parseLocalTime(f?.time_local)).filter((n: number | null): n is number => n != null);
        const info = segInfo({ segment_id: output.segment_id });
        if (info) {
          if (times.length > 0) {
            info.startTime = Math.min(...times);
            info.endTime = Math.max(...times);
            info.day = localDay(info.startTime);
          }
          out.segments.push(info);
          add(out.usedSegIds, [info.id]);
        }
        add(out.usedFrameIds, numList((output.frames ?? []).map((f: any) => f?.id)));
        break;
      }
      case "search_ai_image_meta":
        for (const m of Array.isArray(output.matches) ? output.matches : []) {
          const info = segInfo(m);
          if (info) out.segments.push(info);
        }
        break;
      default:
        // 网页记录工具（P3）：结果里带 web_records: [{ web_id | id, url, title?, dwell_ms?, visited_local? }]
        for (const r of Array.isArray(output.web_records) ? output.web_records : []) {
          const id = Number(r?.web_id ?? r?.id);
          if (!Number.isSafeInteger(id) || id <= 0 || typeof r?.url !== "string") continue;
          const visited = parseLocalTime(r.visited_local);
          out.webRecords.push({
            id,
            url: r.url,
            domain: typeof r.domain === "string" && r.domain ? r.domain : domainOf(r.url),
            ...(typeof r.title === "string" && r.title.trim() ? { title: r.title.trim() } : {}),
            ...(Number.isFinite(Number(r.dwell_ms)) && Number(r.dwell_ms) > 0 ? { dwellMs: Number(r.dwell_ms) } : {}),
            ...(visited != null ? { visitedAt: visited } : {}),
          });
        }
    }
  }
  refsCache.set(message, out);
  return out;
}

/** 一轮（多条 UIMessage）的引用合在一起 */
export function turnRefs(messages: readonly any[]): MessageRefs {
  if (messages.length === 1) return messageRefs(messages[0]);
  const out: MessageRefs = { frameIds: [], segIds: [], webIds: [], usedFrameIds: [], usedSegIds: [], segments: [], webRecords: [], sources: [], queries: [] };
  const add = (list: number[], ids: number[]) => ids.forEach((id) => !list.includes(id) && list.push(id));
  for (const message of messages) {
    const r = messageRefs(message);
    add(out.frameIds, r.frameIds);
    add(out.segIds, r.segIds);
    add(out.webIds, r.webIds);
    add(out.usedFrameIds, r.usedFrameIds);
    add(out.usedSegIds, r.usedSegIds);
    out.segments.push(...r.segments);
    out.webRecords.push(...r.webRecords);
    r.sources.forEach((s) => out.sources.push({ ...s, id: -(out.sources.length + 1) }));
    out.queries.push(...r.queries);
  }
  return out;
}

/* ---------------- 正文文字、截图编号（图 1、图 2…） ---------------- */

const bodyCache = new WeakMap<readonly any[], string>();
/**
 * 一轮的正文文字：这一轮全部 UIMessage 的 parts 依次拼起来，最后一个推理 / 工具 part 之后的 text part 拼接。
 * 和 toolPresenter 的 buildTurnModel(...).answerText 同一个规则（工具按 toolCallId 去重：同一个 id 再出现时
 * 留在第一次的位置），单测对比两者一致
 */
export function bodyTextOf(messages: readonly any[]): string {
  const hit = bodyCache.get(messages);
  if (hit != null) return hit;
  const text = bodyTextPartsOf(messages).join("");
  bodyCache.set(messages, text);
  return text;
}

/**
 * 正文的每个 text part 的文字（bodyTextOf 拼接之前，按先后）：正文按 part 分别渲染（每个 text part 一个 AnswerMarkdown），
 * 时间带模型认块时按 part 分别解析，和画出来的对得上
 */
export function bodyTextPartsOf(messages: readonly any[]): string[] {
  const parts: any[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of Array.isArray(message?.parts) ? message.parts : []) {
      if (!part || typeof part.type !== "string") continue;
      if (part.type === "text" || part.type === "reasoning") parts.push(part);
      else if (isToolPart(part)) {
        const id = typeof part.toolCallId === "string" ? part.toolCallId : null;
        if (id != null && seen.has(id)) continue;
        if (id != null) seen.add(id);
        parts.push(part);
      }
    }
  }
  let lastStep = -1;
  parts.forEach((part, index) => {
    if (part.type === "reasoning" || isToolPart(part)) lastStep = index;
  });
  const out: string[] = [];
  parts.forEach((part, index) => {
    if (part.type === "text" && index > lastStep) out.push(String(part.text ?? ""));
  });
  return out;
}

/**
 * 正文引用的截图编号：按第一次出现的顺序，删了的 / 不显示的不编号（还在确认的照样编号，确认完编号不跳）
 */
export function figureIdsOf(bodyText: string, status: (id: number) => FrameStatus | undefined): number[] {
  return citedIds(bodyText).frames.filter((id) => {
    const s = status(id);
    return s !== "deleted" && s !== "hidden";
  });
}

/**
 * 正文的大图、时刻 chip 打开查看器用的截图列表（figureList）：先放正文引用的（按在正文里出现的先后），再放这一轮其余能显示的（按时间）。
 * 查看器里 ← → 先走正文提到的那几张。来源的截图网格按拍摄时间排，打开的查看器用网格那一份（SourcesSection）。
 * （D03 起正文没有「图 N」编号了，这里的「编号」只是出现的先后）
 */
export function figureListOf(
  figureIds: readonly number[],
  frames: readonly FrameRow[],
  getFrame: (id: number) => FrameRow | undefined,
  status: (id: number) => FrameStatus | undefined,
): FrameRow[] {
  const out: FrameRow[] = [];
  const taken = new Set<number>();
  for (const id of figureIds) {
    const frame = getFrame(id);
    if (frame && status(id) === "ok" && !taken.has(id)) {
      out.push(frame);
      taken.add(id);
    }
  }
  const rest = frames.filter((f) => !taken.has(f.id)).sort((a, b) => a.capturedAt - b.capturedAt || a.id - b.id);
  return [...out, ...rest];
}

/* ---------------- 对话里全部动态 / 网页记录的索引（引用可能指向前几轮查到的） ---------------- */

export type EvidenceIndex = {
  segments: ReadonlyMap<number, SegInfo>;
  web: ReadonlyMap<number, WebEvidence>;
};

const EMPTY_INDEX: EvidenceIndex = Object.freeze({ segments: new Map(), web: new Map() });

/** 同样内容的 SegInfo 用同一个对象（索引重建时下游 memo 不失效） */
const internTable = new Map<string, SegInfo>();
function intern(info: SegInfo): SegInfo {
  const sig = JSON.stringify([info.id, info.day, info.startTime, info.endTime, info.title, info.blurb ?? null, info.appIds, info.withheld, info.check]);
  const hit = internTable.get(sig);
  if (hit) return hit;
  internTable.set(sig, info);
  if (internTable.size > 4000) internTable.delete(internTable.keys().next().value as string);
  return info;
}

/** 同一段在几个工具结果里出现：时间取有的那个，标题取有筛查依据的那个；任何一处说摘要没发，就不显示标题 */
function mergeSeg(a: SegInfo, b: SegInfo): SegInfo {
  const withheld = a.withheld || b.withheld;
  const titled = a.title && a.check ? a : b.title && b.check ? b : a.title ? a : b;
  const timed = a.day ? a : b;
  const blurb = withheld ? undefined : (a.blurb ?? b.blurb);
  return {
    id: a.id,
    day: timed.day,
    startTime: timed.startTime,
    endTime: timed.endTime,
    appIds: a.appIds.length ? a.appIds : b.appIds,
    ...(blurb ? { blurb } : {}),
    title: withheld ? "" : titled.title,
    withheld,
    check: withheld ? null : titled.check,
  };
}

const indexCache = new WeakMap<readonly unknown[], EvidenceIndex>();

/** 一组 UIMessage 的动态 / 网页记录索引（同一个数组只算一次） */
export function evidenceIndexOf(messages: readonly any[]): EvidenceIndex {
  const hit = indexCache.get(messages);
  if (hit) return hit;
  const segments = new Map<number, SegInfo>();
  const web = new Map<number, WebEvidence>();
  for (const message of messages) {
    const r = messageRefs(message);
    for (const s of r.segments) {
      const prev = segments.get(s.id);
      segments.set(s.id, prev ? mergeSeg(prev, s) : s);
    }
    for (const w of r.webRecords) if (!web.has(w.id)) web.set(w.id, w);
  }
  for (const [id, s] of segments) segments.set(id, intern(s));
  const result = segments.size === 0 && web.size === 0 ? EMPTY_INDEX : { segments, web };
  indexCache.set(messages, result);
  return result;
}

const sameIndex = (a: EvidenceIndex, b: EvidenceIndex) =>
  a === b ||
  (a.segments.size === b.segments.size &&
    a.web.size === b.web.size &&
    [...a.segments].every(([id, s]) => b.segments.get(id) === s) &&
    [...a.web].every(([id, w]) => b.web.get(id) === w));

let lastConversationIndex: EvidenceIndex = EMPTY_INDEX;
/**
 * 整段对话的索引：内容没变时返回同一个对象（流式输出时线程数组每 40ms 换一次，下游 memo 不跟着失效）。
 * 只给「整段对话」用（线程消息 / visibleMessages 是同一份内容）；一轮自己的用 evidenceIndexOf
 */
export function conversationIndexOf(messages: readonly any[]): EvidenceIndex {
  const next = evidenceIndexOf(messages);
  if (next === lastConversationIndex) return next;
  if (sameIndex(next, lastConversationIndex)) {
    // 内容没变：这个线程数组以后直接拿到上一次的对象（每个订阅者都跑一遍选择器：第二个起不再逐段比一遍）。
    // sameIndex 按引用比 intern 过的 SegInfo / WebEvidence，两份索引等价
    indexCache.set(messages, lastConversationIndex);
    return lastConversationIndex;
  }
  lastConversationIndex = next;
  return next;
}

/* =====================================================================
   守卫：帧的显示状态、动态标题能不能显示（模块级 store，切会话不丢）
   ===================================================================== */

/** ok = 可以显示；hidden = 排除的网站 / 判断读不到（不显示）；deleted = 截图已删除 */
export type FrameStatus = "ok" | "hidden" | "deleted";
type StatusState<T, K = number> = { key: string | null; map: ReadonlyMap<K, T> };

export const frameStatusStore: Store<StatusState<FrameStatus>> = createStore<StatusState<FrameStatus>>({ key: null, map: new Map() });
export const segTitleStore: Store<StatusState<boolean>> = createStore<StatusState<boolean>>({ key: null, map: new Map() });
/**
 * 「交给 AI 的内容」面板：一份筛查依据（执行时的策略指纹 + 截图 id）按现在的规则还干不干净，按依据本身记（checkSig）。
 * 和 segTitleStore 分开：那边按段 id 记「右栏 / 正文能不能显示这一段的标题」，没有标题、别的调用说摘要没发都记成 false；
 * 面板问的是「这次调用记下的这一份还干不干净」。两边共用一张表会互相串答案（面板把发出去的描述当成不再显示，
 * 或者用别的依据得出的 true 让右栏显示了现在不该显示的标题）
 */
export const segCheckStore: Store<StatusState<boolean, string>> = createStore<StatusState<boolean, string>>({ key: null, map: new Map() });

function commit<T, K = number>(store: Store<StatusState<T, K>>, next: ReadonlyMap<K, T>, key: string) {
  if (next.size === 0 && store.get().key === key) return;
  store.set((prev) => {
    // 排除规则变了：之前的结论全部作废，各处重新请求
    const base = prev.key === null || prev.key === key ? prev.map : new Map<K, T>();
    const map = new Map(base);
    next.forEach((value, id) => map.set(id, value));
    return { key, map };
  });
}

let evidenceApi: Pick<EvidenceApi, "getFrame" | "collectFrames"> | null = null;
const frameQueue = new Set<number>();
const frameInflight = new Set<number>();
let frameTimer: ReturnType<typeof setTimeout> | null = null;

/** 请求确认这些帧能不能显示（缓存里没有的先补水）；已经有结论的、正在问的不重复问 */
export function requestFrameStatus(ids: readonly number[], evidence: Pick<EvidenceApi, "getFrame" | "collectFrames">) {
  evidenceApi = evidence;
  const map = frameStatusStore.get().map;
  for (const id of ids) {
    if (frameInflight.has(id)) continue;
    // 有结论但帧缓存被清了（新对话 / 切会话时 F 会清缓存）：重新补水
    if (!map.has(id) || (map.get(id) === "ok" && !evidence.getFrame(id))) frameQueue.add(id);
  }
  if (frameQueue.size > 0 && !frameTimer) frameTimer = setTimeout(() => void flushFrames(), 0);
}

async function flushFrames() {
  frameTimer = null;
  const ids = [...frameQueue];
  frameQueue.clear();
  if (ids.length === 0) return;
  ids.forEach((id) => frameInflight.add(id));
  const api = evidenceApi;
  try {
    const next = new Map<number, FrameStatus>();
    const known = ids.filter((id) => api?.getFrame(id));
    const unknown = ids.filter((id) => !api?.getFrame(id));
    const present = [...known];
    if (unknown.length > 0) {
      const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: unknown.slice(0, 400) });
      if (!Array.isArray(rows)) throw new Error("frames_by_ids returned no list");
      const asked = new Set(unknown.slice(0, 400));
      const got = rows.filter((row) => row && asked.has(row.id));
      if (got.length > 0) api?.collectFrames(got);
      const found = new Set(got.map((row) => row.id));
      for (const id of asked) {
        if (found.has(id)) present.push(id);
        else next.set(id, "deleted");
      }
    }
    const key = exclusionKey(await readBrowserPolicy());
    const unsure: number[] = [];
    if (present.length > 0) {
      const r = await rescreenIds(present, undefined);
      for (const id of present) {
        if (r.missing.has(id) || r.deleted.has(id)) next.set(id, "deleted");
        else if (r.unsure) unsure.push(id); // 判断读不到：先不下结论（chip 只占位、不出图），稍后再问
        else next.set(id, r.withheld.has(id) ? "hidden" : "ok");
      }
    }
    commit(frameStatusStore, next, key);
    if (unsure.length > 0) retryLater(unsure, () => api && requestFrameStatus(unsure, api));
  } catch {
    // 读不到：先不下结论（不显示图），稍后再问
    retryLater(ids, () => api && requestFrameStatus(ids, api));
  } finally {
    ids.forEach((id) => frameInflight.delete(id));
  }
}

/** 判断读不到时的重试：每个 id 最多再问 3 次（2 秒、6 秒、18 秒后），之后等下次挂载 / 规则变化 */
const retries = new Map<string, number>();
function retryLater(ids: readonly (number | string)[], run: () => unknown, kind = "frame") {
  const due = ids.filter((id) => (retries.get(`${kind}:${id}`) ?? 0) < 3);
  if (due.length === 0) return;
  const attempt = Math.max(...due.map((id) => retries.get(`${kind}:${id}`) ?? 0));
  due.forEach((id) => retries.set(`${kind}:${id}`, (retries.get(`${kind}:${id}`) ?? 0) + 1));
  if (retries.size > 2000) retries.delete(retries.keys().next().value as string);
  setTimeout(run, 2000 * 3 ** attempt);
}

const segQueue = new Map<number, SegInfo>();
const segInflight = new Set<number>();
let segTimer: ReturnType<typeof setTimeout> | null = null;

/** 请求确认这些动态的标题能不能显示 */
export function requestSegTitles(infos: readonly SegInfo[]) {
  const map = segTitleStore.get().map;
  for (const info of infos) if (!map.has(info.id) && !segInflight.has(info.id)) segQueue.set(info.id, info);
  if (segQueue.size > 0 && !segTimer) segTimer = setTimeout(() => void flushSegs(), 0);
}

async function flushSegs() {
  segTimer = null;
  const infos = [...segQueue.values()];
  segQueue.clear();
  if (infos.length === 0) return;
  infos.forEach((info) => segInflight.add(info.id));
  try {
    const key = exclusionKey(await readBrowserPolicy());
    const next = new Map<number, boolean>();
    const need: SegInfo[] = [];
    const ids = new Set<number>();
    for (const info of infos) {
      if (!info.title || info.withheld || !info.check) next.set(info.id, false);
      else if (typeof info.check.key === "string" && info.check.key === key) next.set(info.id, true);
      else {
        need.push(info);
        info.check.ids.forEach((id) => ids.add(id));
      }
    }
    const unsure: SegInfo[] = [];
    if (need.length > 0) {
      const r = await rescreenIds([...ids], undefined);
      for (const info of need) {
        if (r.unsure) unsure.push(info);
        else next.set(info.id, !info.check!.ids.some((id) => r.withheld.has(id) || r.missing.has(id)));
      }
    }
    commit(segTitleStore, next, key);
    if (unsure.length > 0) retryLater(unsure.map((info) => info.id), () => requestSegTitles(unsure), "seg");
  } catch {
    // 读不到：标题先不显示，稍后再问
    retryLater(infos.map((info) => info.id), () => requestSegTitles(infos), "seg");
  } finally {
    infos.forEach((info) => segInflight.delete(info.id));
  }
}

/* ---------------- 「交给 AI 的内容」面板：筛查依据还干不干净 ---------------- */

/** 一份筛查依据：工具执行时的策略指纹 + 要看的截图 id */
export type CheckBasis = { key: unknown; ids: readonly number[] };

/** 依据的签名（结论按它记）：同一个指纹、同一组截图，答案一样 */
export const checkSig = (check: CheckBasis) => `${typeof check.key === "string" ? check.key : "?"}|${check.ids.join(",")}`;

const checkQueue = new Map<string, CheckBasis>();
const checkInflight = new Set<string>();
let checkTimer: ReturnType<typeof setTimeout> | null = null;

/** 请求确认这些依据按现在的规则还干不干净；已经有结论的、正在问的不重复问 */
export function requestSegChecks(checks: readonly CheckBasis[]) {
  const map = segCheckStore.get().map;
  for (const check of checks) {
    const sig = checkSig(check);
    if (!map.has(sig) && !checkInflight.has(sig)) checkQueue.set(sig, check);
  }
  if (checkQueue.size > 0 && !checkTimer) checkTimer = setTimeout(() => void flushChecks(), 0);
}

async function flushChecks() {
  checkTimer = null;
  const entries = [...checkQueue];
  checkQueue.clear();
  if (entries.length === 0) return;
  entries.forEach(([sig]) => checkInflight.add(sig));
  try {
    const key = exclusionKey(await readBrowserPolicy());
    const next = new Map<string, boolean>();
    const need: [string, CheckBasis][] = [];
    const ids = new Set<number>();
    for (const [sig, check] of entries) {
      // 指纹没变：执行时就按这套规则筛过，发出去的就是干净的
      if (typeof check.key === "string" && check.key === key) next.set(sig, true);
      else {
        need.push([sig, check]);
        check.ids.forEach((id) => ids.add(id));
      }
    }
    const unsure: CheckBasis[] = [];
    if (need.length > 0) {
      const r = await rescreenIds([...ids], undefined);
      for (const [sig, check] of need) {
        if (r.unsure) unsure.push(check);
        else next.set(sig, !check.ids.some((id) => r.withheld.has(id) || r.missing.has(id)));
      }
    }
    commit(segCheckStore, next, key);
    if (unsure.length > 0) retryLater(unsure.map(checkSig), () => requestSegChecks(unsure), "check");
  } catch {
    // 读不到：先不显示，稍后再问
    const checks = entries.map(([, check]) => check);
    retryLater(entries.map(([sig]) => sig), () => requestSegChecks(checks), "check");
  } finally {
    entries.forEach(([sig]) => checkInflight.delete(sig));
  }
}

/**
 * 订阅这些依据的结论（只在它们的结论变化时重渲染），缺的自动请求。
 * 返回的函数：true = 干净（指纹就是现在的规则时不用等）、false = 不干净或已删除无法确认、undefined = 还在确认
 */
export function useSegChecks(checks: readonly CheckBasis[]) {
  const sigs = checks.map(checkSig);
  const sigsKey = sigs.join(" ");
  const verdictIn = (state: StatusState<boolean, string>, check: CheckBasis, sig: string) =>
    state.key != null && typeof check.key === "string" && check.key === state.key ? true : state.map.get(sig);
  const sig = useStoreSelector(segCheckStore, (state) =>
    checks.map((check, i) => {
      const verdict = verdictIn(state, check, sigs[i]);
      return verdict === undefined ? "?" : verdict ? "1" : "0";
    }).join(""),
  );
  useEffect(() => {
    if (sig.includes("?")) requestSegChecks(checks.filter((_, i) => sig[i] === "?"));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sigsKey 代表 checks
  }, [sigsKey, sig]);
  return useCallback((check: CheckBasis) => verdictIn(segCheckStore.get(), check, checkSig(check)), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
}

let lastRevalidate = 0;
/** 排除规则可能在别的页面改过：最多每 15 秒读一次策略指纹，变了就作废全部结论（各处随即重新请求） */
export function revalidateEvidence() {
  const now = Date.now();
  if (now - lastRevalidate < 15_000) return;
  lastRevalidate = now;
  void readBrowserPolicy()
    .then((policy) => {
      const key = exclusionKey(policy);
      for (const store of [frameStatusStore, segTitleStore, segCheckStore] as Store<StatusState<unknown, unknown>>[]) {
        if (store.get().key !== null && store.get().key !== key) store.set({ key, map: new Map() });
      }
    })
    .catch(() => {});
}

/** 订阅这些帧的状态（只在它们的状态变化时重渲染），缺结论的自动请求 */
export function useFrameStatuses(ids: readonly number[], evidence: Pick<EvidenceApi, "getFrame" | "collectFrames">) {
  const idsKey = ids.join(",");
  // 有结论但帧缓存里没有的算「?」（重新补水）；每次渲染都会重算（帧缓存变化时页面 context 会让调用方重渲染）
  const sig = useStoreSelector(frameStatusStore, (state) =>
    ids.map((id) => {
      const status = state.map.get(id);
      return !status || (status === "ok" && !evidence.getFrame(id)) ? "?" : status[0];
    }).join(""),
  );
  useEffect(() => {
    if (sig.includes("?")) requestFrameStatus(idsKey ? idsKey.split(",").map(Number) : [], evidence);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- idsKey 代表 ids
  }, [idsKey, sig, evidence]);
  return useCallback((id: number) => frameStatusStore.get().map.get(id), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** 订阅这些动态标题的结论，缺的自动请求 */
export function useSegTitles(infos: readonly SegInfo[]) {
  const sig = useStoreSelector(segTitleStore, (state) =>
    infos.map((info) => (state.map.has(info.id) ? (state.map.get(info.id) ? "1" : "0") : "?")).join(""),
  );
  const infosKey = infos.map((info) => info.id).join(",");
  useEffect(() => {
    if (sig.includes("?")) requestSegTitles(infos);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- infosKey 代表 infos
  }, [infosKey, sig]);
  return useCallback((id: number) => segTitleStore.get().map.get(id) === true, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
}

/* =====================================================================
   一轮的证据
   ===================================================================== */

export type TurnEvidence = MessageEvidence & {
  /** 正文里引用了证据（false = 正文没引用，这里列的是工具用到的） */
  cited: boolean;
  /** 还在确认能不能显示的帧（补水 / 守卫） */
  pendingFrameIds: number[];
  /** 截图文字检索词（查看器 OCR 高亮） */
  highlight?: string;
};

export type CollectOptions = {
  /** 帧的显示状态；不给就按「缓存里有 = 可以显示」 */
  status?: (id: number) => FrameStatus | undefined;
  /** 对话里全部工具结果的索引（引用可能指向前几轮查到的）；不给只看这一轮 */
  index?: EvidenceIndex;
  /** 动态标题能不能显示；不给一律不显示标题 */
  titleOk?: (id: number) => boolean;
};

const toSegment = (info: SegInfo, titleOk?: (id: number) => boolean): SegmentEvidence => {
  const ok = !!info.title && !!titleOk?.(info.id);
  return {
    id: info.id,
    day: info.day,
    title: ok ? info.title : "",
    startTime: info.startTime,
    endTime: info.endTime,
    appIds: info.appIds,
    // 摘要第一句和标题同一个守卫：标题不显示时也不显示
    ...(ok && info.blurb ? { blurb: info.blurb } : {}),
  };
};

/** 一轮的证据（纯函数）：turnId + 这一轮的 assistant UIMessage + 帧缓存 */
export function collectTurnEvidence(
  turnId: string,
  messages: readonly any[],
  getFrame: (id: number) => FrameRow | undefined,
  opts: CollectOptions = {},
): TurnEvidence {
  const refs = turnRefs(messages);
  const own = evidenceIndexOf(messages);
  const segOf = (id: number) => opts.index?.segments.get(id) ?? own.segments.get(id);
  const webOf = (id: number) => opts.index?.web.get(id) ?? own.web.get(id);
  const citedSegs = refs.segIds.filter((id) => segOf(id)?.day);
  const citedWeb = refs.webIds.map(webOf).filter((w): w is WebEvidence => !!w);
  const cited = refs.frameIds.length + refs.segIds.length + refs.webIds.length > 0;
  const frameIds = cited ? refs.frameIds : refs.usedFrameIds;
  const segIds = cited ? citedSegs : refs.usedSegIds.filter((id) => segOf(id)?.day);

  const frames: FrameRow[] = [];
  const missingFrameIds: number[] = [];
  const pendingFrameIds: number[] = [];
  for (const id of frameIds) {
    const frame = getFrame(id);
    const status = opts.status ? opts.status(id) : frame ? "ok" : "deleted";
    if (status === "ok" && frame) frames.push(frame);
    else if (status === "hidden" || status === "deleted") missingFrameIds.push(id);
    else pendingFrameIds.push(id);
  }
  frames.sort((a, b) => a.capturedAt - b.capturedAt || a.id - b.id);
  const segments = segIds.map((id) => toSegment(segOf(id)!, opts.titleOk)).sort((a, b) => a.startTime - b.startTime || a.id - b.id);
  const web = [...citedWeb, ...refs.sources];
  const highlight = refs.queries[refs.queries.length - 1];
  return { messageId: turnId, frames, missingFrameIds, segments, web, cited, pendingFrameIds, ...(highlight ? { highlight } : {}) };
}

/** 契约：一轮的证据（纯函数）。M2 / 测试用；界面里用 useEvidence / useConversationEvidence */
export function collectMessageEvidence(
  turnId: string,
  messages: readonly any[],
  getFrame: (id: number) => FrameRow | undefined,
  opts?: CollectOptions,
): MessageEvidence {
  return collectTurnEvidence(turnId, messages, getFrame, opts);
}

/** 这一组轮次里要确认的帧 / 动态（订阅用）：正文引用的；正文没引用的轮次是工具用到的 */
function wantedOf(turns: readonly { messages: readonly any[] }[], index: EvidenceIndex) {
  const frames = new Set<number>();
  const segs = new Map<number, SegInfo>();
  for (const turn of turns) {
    const r = turnRefs(turn.messages);
    const own = evidenceIndexOf(turn.messages);
    const cited = r.frameIds.length + r.segIds.length + r.webIds.length > 0;
    (cited ? r.frameIds : r.usedFrameIds).forEach((id) => frames.add(id));
    for (const id of [...r.segIds, ...(cited ? [] : r.usedSegIds)]) {
      const info = index.segments.get(id) ?? own.segments.get(id);
      if (info) segs.set(id, info);
    }
  }
  return { frames: [...frames], segs: [...segs.values()] };
}

/** 右栏「来源」：每轮的证据，最新的在前（契约，M2 在用） */
export function useConversationEvidence(): MessageEvidence[] {
  const chat = useAiChat();
  const { evidence } = useAiPage();
  const turns = useMemo(() => assistantTurns(chat.visibleMessages), [chat.visibleMessages]);
  const index = conversationIndexOf(chat.visibleMessages);
  const wanted = useMemo(() => wantedOf(turns, index), [turns, index]);
  useEffect(revalidateEvidence, []);
  const status = useFrameStatuses(wanted.frames, evidence);
  const titleOk = useSegTitles(wanted.segs);
  return useMemo(
    () => turns.map((turn) => collectTurnEvidence(turn.id, turn.messages, evidence.getFrame, { status, index, titleOk })).reverse(),
    // framesVersion：帧缓存补水后重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turns, index, status, titleOk, evidence.framesVersion],
  );
}

/** 某一轮的证据（契约）：按 turnId 在界面消息里找这一轮 */
export function useEvidence(turnId: string): MessageEvidence {
  const all = useConversationEvidence();
  return useMemo(
    () => all.find((item) => item.messageId === turnId) ?? { messageId: turnId, frames: [], missingFrameIds: [], segments: [], web: [] },
    [all, turnId],
  );
}

/* ---------------- 消息里的组件用：只订阅这条消息，不跟着整段对话 25 FPS 重渲染 ---------------- */

/** assistant-ui 的线程消息 → 对话里全部 UIMessage（同一个线程数组只展开一次） */
const threadFlatCache = new WeakMap<readonly unknown[], any[]>();
function flattenThread(messages: readonly unknown[] | undefined): any[] {
  if (!messages) return [];
  const hit = threadFlatCache.get(messages);
  if (hit) return hit;
  const flat = messages.flatMap((m) => getExternalStoreMessages<any>(m as any));
  threadFlatCache.set(messages, flat);
  return flat;
}

/** 选择器：这条消息背后的原始 UIMessage（单条时返回它本身，保证引用稳定） */
const selectOriginals = (s: any): any => {
  const message = s.optional?.message;
  if (!message) return undefined;
  const list = getExternalStoreMessages<any>(message);
  return list.length === 1 ? list[0] : list;
};
const selectIndex = (s: any): EvidenceIndex => {
  const messages = s.optional?.thread?.messages as readonly unknown[] | undefined;
  return messages ? conversationIndexOf(flattenThread(messages)) : EMPTY_INDEX;
};

export type TurnContextValue = TurnEvidence & {
  turnId: string;
  running: boolean;
  /** 这一轮引用的全部帧 id（含还在确认的、不能显示的） */
  allFrameIds: number[];
  /** 动态 / 网页的完整信息（时间槽、行内引用用；标题已过守卫） */
  segmentById(id: number): SegmentEvidence | undefined;
  webById(id: number): WebEvidence | undefined;
  status(id: number): FrameStatus | undefined;
  /** 正文引用的截图，按编号（图 1 = 第一个）；删了的 / 不显示的不在里面，还在确认的在 */
  figureIds: number[];
  /** 截图的编号（从 1 开始，按正文里第一次出现，chip 也算）；没编号（不在正文里 / 删了 / 不显示）为 undefined。
   *  不决定出不出大图（那个名额只数单独一行的引用：AnswerFigures.figureBudget） */
  figureNo(id: number): number | undefined;
  /** 查看器 / 标记 / 大图 / 来源块共用的列表：有编号的按编号，其余能显示的按时间 */
  figureList: FrameRow[];
  /** 这一轮开始（turnStartOf(originals)）：parseAnswerDate / dateRangeText 的 now */
  startedAt: number | null;
  /** 这一轮工具查的时间窗口（queryWindowOf）；没有带时间段的调用 → null */
  window: TimeRange | null;
  /** 本轮全部截图文字检索词（焦点裁切的退路） */
  queries: string[];
  /** 引用的帧和动态都在同一天 → 那天 0 点（chip 省日期）；否则 null */
  singleDay: number | null;
  /** 动态的真 app id（ai_segment_rows，按帧数降序，已滤排除应用）；还没回来 / 老后端 → [] */
  segApps(id: number): string[];
};

const NO_APPS: string[] = [];

/** 引用的帧和动态都在同一天 → 那天 0 点 */
export function singleDayOf(turn: Pick<TurnEvidence, "cited" | "frames" | "segments">): number | null {
  if (!turn.cited) return null;
  const days = new Set<number>();
  for (const frame of turn.frames) days.add(dayStartOf(frame.capturedAt));
  for (const seg of turn.segments) {
    days.add(dayStartOf(seg.startTime));
    if (seg.endTime > seg.startTime) days.add(dayStartOf(seg.endTime - 1));
  }
  return days.size === 1 ? [...days][0] : null;
}

/**
 * 当前 assistant 消息（assistant-ui 的 message 作用域）这一轮的证据。正文、页脚、来源条用。
 * turnIdOverride：不在消息作用域里时（例如别处复用 AnswerMarkdown）用调用方给的 id。
 */
export function useTurnEvidence(turnIdOverride?: string): TurnContextValue {
  const { evidence } = useAiPage();
  const scopedId = useAuiState((s: any) => s.optional?.message?.id as string | undefined);
  const running = useAuiState((s: any) => s.optional?.message?.status?.type === "running");
  const originals = useAuiState(selectOriginals);
  const index = useAuiState(selectIndex);
  const turnId = turnIdOverride ?? scopedId ?? "";
  const messages = useMemo<any[]>(() => (Array.isArray(originals) ? originals : originals ? [originals] : []), [originals]);
  const refs = useMemo(() => turnRefs(messages), [messages]);
  const wanted = useMemo(() => wantedOf([{ messages }], index), [messages, index]);
  const allFrameIds = useMemo(() => [...new Set([...wanted.frames, ...refs.frameIds])], [wanted, refs]);
  useEffect(revalidateEvidence, []);
  const status = useFrameStatuses(allFrameIds, evidence);
  const titleOk = useSegTitles(wanted.segs);
  // D03：这一轮的开始、查询窗口、检索词、引用动态的真 app id
  const startedAt = useMemo(() => turnStartOf(messages), [messages]);
  const windowKey = useMemo(() => {
    const parts = messages.flatMap((m) => (Array.isArray(m?.parts) ? m.parts : []));
    const range = queryWindowOf(parts, startedAt);
    return range ? `${range.start}|${range.end}` : "";
  }, [messages, startedAt]);
  const queryWindow = useMemo<TimeRange | null>(() => {
    if (!windowKey) return null;
    const [start, end] = windowKey.split("|").map(Number);
    return { start, end };
  }, [windowKey]);
  const queries = useMemo(() => [...new Set(refs.queries)], [refs]);
  // segApps 只给正文引用的动态（动态 chip、议程时段）；没引用的一轮（含还在流、还没写到引用的）不问——
  // 来源列表打开时自己问列出来的那几段（规格 §2.13：segApps = 引用的动态）
  const segRowIds = useMemo(() => refs.segIds.slice(0, 50), [refs]);
  const segRows = useSegmentRows(segRowIds);
  return useMemo(() => {
    const turn = collectTurnEvidence(turnId, messages, evidence.getFrame, { status, index, titleOk });
    const own = evidenceIndexOf(messages);
    const figureIds = figureIdsOf(bodyTextOf(messages), status);
    const numbers = new Map(figureIds.map((id, i) => [id, i + 1]));
    return {
      ...turn,
      turnId,
      running,
      allFrameIds,
      segmentById: (id: number) => {
        const info = index.segments.get(id) ?? own.segments.get(id);
        return info?.day ? toSegment(info, titleOk) : undefined;
      },
      webById: (id: number) => index.web.get(id) ?? own.web.get(id),
      status,
      figureIds,
      figureNo: (id: number) => numbers.get(id),
      figureList: figureListOf(figureIds, turn.frames, evidence.getFrame, status),
      startedAt,
      window: queryWindow,
      queries,
      singleDay: singleDayOf(turn),
      segApps: (id: number) => segRows.get(id)?.apps ?? NO_APPS,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- framesVersion：帧缓存补水后重算
  }, [turnId, messages, index, status, titleOk, running, allFrameIds, evidence.framesVersion, startedAt, queryWindow, queries, segRows]);
}

/**
 * AnswerMarkdown 给正文里的 chip / 时间槽提供这一轮的证据（chip 不各自订阅消息）。
 * linkEnabled = 回答已完成（流式时不联动，免得闪）；numbered = 这是正文（单独一行的引用出焦点裁切图、画 timeline-v1 时间带）；
 * 推理、压缩摘要里只有时刻 chip。linkWindow = 这条回答画了时间带时它的范围（裸时间只在这里面才链接；没有时间带 → null，
 * 裸时间原样是文字）；日期推断照旧按 window（查询窗口）
 */
export type AnswerTurnValue = TurnContextValue & { linkEnabled: boolean; numbered?: boolean; linkWindow?: TimeRange | null };
export const AnswerTurnContext = createContext<AnswerTurnValue | null>(null);
export const useAnswerTurn = () => useContext(AnswerTurnContext);

/* =====================================================================
   悬停联动
   ===================================================================== */

/** 同一帧里的多次悬停变化合成一次写入（节流；移到相邻 chip 时不会先清空再设上而闪一下） */
const hoverOps: { store: Store<EvidenceKey | null>; op: (current: EvidenceKey | null) => EvidenceKey | null }[] = [];
let hoverFrame = 0;
function scheduleHover(store: Store<EvidenceKey | null>, op: (current: EvidenceKey | null) => EvidenceKey | null) {
  hoverOps.push({ store, op });
  if (hoverFrame) return;
  const flush = () => {
    hoverFrame = 0;
    const ops = hoverOps.splice(0);
    for (const { store: target, op: apply } of ops) target.set(apply);
  };
  hoverFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flush) : (setTimeout(flush, 16) as unknown as number);
}

/** 悬停联动：bind 挂到 chip / 时间槽 / 右栏条目上；enabled=false（流式中）时不联动 */
export function useHoverLink(key: EvidenceKey, opts: { enabled?: boolean } = {}) {
  const { evidence } = useAiPage();
  const hovered = useIsEvidenceHovered(key);
  const enabled = opts.enabled ?? true;
  const bind = useMemo(() => {
    const enter = () => {
      if (enabled) scheduleHover(evidence.hover, () => key);
    };
    const leave = () => scheduleHover(evidence.hover, (current) => (current === key ? null : current));
    return { onMouseEnter: enter, onMouseLeave: leave, onFocus: enter, onBlur: leave };
  }, [enabled, evidence.hover, key]);
  return { hovered: enabled && hovered, bind };
}
