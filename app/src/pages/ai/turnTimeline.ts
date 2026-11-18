/**
 * D03 · 一轮回答的时间线（规格 §2.4）：每次工具调用查的时间段、整轮的查询窗口、帧时刻、运行中读到哪儿了。
 * 纯函数，不读 React / context。时间带（TimeStrip）、范围条（RangeBar）、过程行文案（rangeName）、正文的裸时间都从这里取区间。
 *
 * 时间单位：工具 input / output 里的时间都是本地时间字符串（`YYYY-MM-DD`、`YYYY-MM-DD HH:mm(:ss)`），一律用 parseLocal
 * 转成本地毫秒（结束时刻 parseLocal(raw, true)：纯日期的结束取次日零点，和工具执行时 localRange 的口径相同）。
 * 工具名经 toolNameOf / isToolPart（dynamic-tool 和 tool-* 两种 part 都认，本机 CLI 模型走的是前者）。
 *
 * RANGED_TOOLS / toolRangeOf / queryWindowOf / turnStartOf / frameTimesOf 是 Phase 0 定下的契约；
 * turnTimeline 按 §2.4 的 readRanges / front 规则算运行中「读到哪儿了」（A 维护）。
 */
import { parseLocal } from "../../ai/toolArgs";
import { isToolPart, toolErrorOf, toolNameOf, type RawPart } from "./toolPresenter";

/** 本地毫秒 [start, end) */
export type TimeRange = { start: number; end: number };

/** 带时间段参数的工具 */
export const RANGED_TOOLS: ReadonlySet<string> = new Set(["search_segments", "search_screenshots_ocr", "search_ai_image_meta", "get_app_usage"]);

const objectOf = (value: unknown): Record<string, any> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null);
const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/**
 * 一次调用查的时间段。只看 state 是 input-available / output-available 且结果不带 {error} 的调用（失败的参数不可信）。
 * start_local 没写（不限）或读不懂 → null；end_local 没写 → turnStart；纯日期的 end 取次日零点（parseLocal(…, true)）。
 * get_app_usage 优先用 output 的 start_local / end_local（规范化后的实际范围）。end <= start → null。
 */
export function toolRangeOf(part: RawPart, turnStart: number | null): TimeRange | null {
  if (!isToolPart(part)) return null;
  const name = toolNameOf(part);
  if (!RANGED_TOOLS.has(name)) return null;
  if (part.state !== "input-available" && part.state !== "output-available") return null;
  if (toolErrorOf(part) != null) return null;
  const input = objectOf(part.input) ?? {};
  let startRaw = textOf(input.start_local);
  let endRaw = textOf(input.end_local);
  if (name === "get_app_usage" && part.state === "output-available") {
    const output = objectOf(part.output);
    if (output) {
      startRaw = textOf(output.start_local) ?? startRaw;
      endRaw = textOf(output.end_local) ?? endRaw;
    }
  }
  const start = startRaw != null ? parseLocal(startRaw) : null;
  if (start == null) return null;
  const end = endRaw != null ? parseLocal(endRaw, true) : turnStart;
  if (end == null || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

/** 这一轮的查询窗口 = 全部 toolRangeOf 的外包（min start, max end）；没有带区间的调用 → null */
export function queryWindowOf(parts: readonly RawPart[], turnStart: number | null): TimeRange | null {
  let window: TimeRange | null = null;
  for (const part of parts) {
    const range = toolRangeOf(part, turnStart);
    if (!range) continue;
    window = window ? { start: Math.min(window.start, range.start), end: Math.max(window.end, range.end) } : { ...range };
  }
  return window;
}

/**
 * 这一轮 originals 的开始时刻：各条 metadata.startedAt 的最小值；都没有时用 pendingSince（运行中、还没收到首个流事件）；再没有 → null。
 * 和 TurnProcess 的计时同口径。**不叫 turnStartedAt**：SourcesPanel 已有同名导出（口径是 user.sentAt 优先）
 */
export function turnStartOf(originals: readonly any[], pendingSince?: number | null): number | null {
  let min: number | null = null;
  for (const message of originals) {
    const startedAt = message?.metadata?.startedAt;
    if (typeof startedAt === "number" && Number.isFinite(startedAt) && (min == null || startedAt < min)) min = startedAt;
  }
  if (min != null) return min;
  return typeof pendingSince === "number" && Number.isFinite(pendingSince) ? pendingSince : null;
}

/** 工具结果里带时刻的帧：frames[].{id,time_local}（OCR / 样本 / 细读 / 查看截图）。先出现的为准 */
export function frameTimesOf(parts: readonly RawPart[]): ReadonlyMap<number, number> {
  const times = new Map<number, number>();
  for (const part of parts) {
    if (!isToolPart(part) || part.state !== "output-available") continue;
    const frames = objectOf(part.output)?.frames;
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      const id = Number(frame?.id);
      if (!Number.isInteger(id) || times.has(id)) continue;
      const raw = textOf(frame?.time_local);
      const at = raw != null ? parseLocal(raw) : null;
      if (at != null) times.set(id, at);
    }
  }
  return times;
}


/* =====================================================================
   一轮的时间线：读到的范围、前沿、正在看的帧（A，规格 §2.4 readRanges / front 规则）
   ===================================================================== */

export type TurnTimeline = {
  window: TimeRange | null;
  /** 运行中「已经读到」的时间段（填应用色）；完成后不用（全部着色）。已合并、按时间排序、夹在 window 里 */
  readRanges: TimeRange[];
  /** 正在按时间从新到旧翻页的那一串（search_segments 无 query）已读到的最早时刻；没有在翻（含这一轮已结束）→ null */
  front: number | null;
  /** search_segments 返回的动态，按读到的先后 */
  segsRead: { id: number; start: number; end: number }[];
  frameTimes: ReadonlyMap<number, number>;
  /** 正在细读 / 查看的帧（运行中 get_frame_text / get_images 的 input.ids），时刻查不到为 null */
  hot: { id: number; at: number | null }[];
};

/** 只有一张样本、算不出时长时给这段的最短长度（和覆盖数据里一帧最多记的时长同量级） */
const SAMPLE_PAD_MS = 60_000;

/** 参与比较的参数：去掉 offset / limit，键排序后的 JSON（翻页认同一次查询；和 toolPresenter 私有的 querySignature 同口径） */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 一次调用的参数签名（去掉 offset / limit）：同一串翻页的各页签名相同 */
export function paramSignature(input: unknown): string {
  const { offset: _offset, limit: _limit, ...rest } = objectOf(input) ?? {};
  return stableJson(rest);
}

/**
 * 在跑的调用：只认 input-available。input-streaming 的参数还没写完（API 模型的 tool-input-delta：end_local 可能是半截的
 * 「2026-11-16 0」），拿它开串 / 定前沿会让「读到」那条线跳到错的时刻——和 toolRangeOf、hot 同一个口径
 */
const isRunningCall = (part: RawPart) => part.state === "input-available";
/** 完成且结果不带 {error} 的调用的结果对象；其它 → null */
const doneOutput = (part: RawPart): Record<string, any> | null =>
  part.state === "output-available" && toolErrorOf(part) == null ? objectOf(part.output) ?? {} : null;
/** 这一页之后还有没有：has_more 优先；老结果没有 has_more 时看 next_offset */
const hasMoreOf = (output: Record<string, any>) => (typeof output.has_more === "boolean" ? output.has_more : output.next_offset != null);

/** 工具结果里一段动态的区间（segment_id + start_local / end_local）；读不出来 → null。end 读不出或不晚于 start → 零长度 */
function segmentOf(raw: unknown): { id: number; start: number; end: number } | null {
  const seg = objectOf(raw);
  if (!seg) return null;
  const id = Number(seg.segment_id ?? seg.id);
  const startRaw = textOf(seg.start_local);
  const start = startRaw != null ? parseLocal(startRaw) : null;
  if (!Number.isInteger(id) || start == null) return null;
  const endRaw = textOf(seg.end_local);
  const end = endRaw != null ? parseLocal(endRaw) : null;
  return { id, start, end: end != null && end > start ? end : start };
}

/** 区间并集（按开始排序、相交 / 相接的合并）；夹在 clip 里，零长度和非有限的丢掉 */
function unionOf(ranges: readonly TimeRange[], clip: TimeRange): TimeRange[] {
  const sorted = ranges
    .map((r) => ({ start: Math.max(r.start, clip.start), end: Math.min(r.end, clip.end) }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

type SegSeries = {
  query: boolean;
  /** 这一串查的时间段：没写起点 → -Infinity（不限）；结束也不知道 → null */
  start: number;
  end: number | null;
  /** 完成的各页结果，按出现顺序 */
  pages: Record<string, any>[];
  /** 这一串最后一次调用在 parts 里的位置、那一次还在跑没有 */
  lastIndex: number;
  lastRunning: boolean;
};

/** 结果里各段动态（读不出来的跳过） */
const segmentsOf = (output: Record<string, any>) =>
  (Array.isArray(output.segments) ? output.segments : []).map(segmentOf).filter((seg: ReturnType<typeof segmentOf>): seg is NonNullable<ReturnType<typeof segmentOf>> => seg != null);

/**
 * 一轮的时间线（纯函数）。readRanges / front 规则（规格 §2.4）：
 * 1. search_segments 按参数签名分串：没有 query 的串是「按时间从新到旧扫」——最后一个完成页 has_more=false → 整个调用区间读完；
 *    否则 front = 已完成各页 segments[].start_local 的最小值，读到 [front, 区间结束)；还没有完成页 → 没读到，front = 区间结束。
 *    有 query 的串只把返回的各段 [start_local, end_local) 算读到。
 * 2. 完成的 get_segment_result / get_segment_samples：这一段的区间（result 用结果里的起止；samples 用同轮已知的这段起止，否则样本帧时刻的 min..max）。
 * 3. 完成的 get_app_usage、search_screenshots_ocr、search_ai_image_meta（有区间、没有 {error}）：整个调用区间（它们在区间里的每一帧上检索过）。
 * 4. front 只取最后一个还在扫的无 query 串（最新一页 has_more=true 或调用还在跑）；这一轮不在运行 → null。
 * 运行中的带从一开始就全部是 ghost，只有 readRanges 里的格上色（不会「先全彩、后变灰」）。
 */
export function turnTimeline(parts: readonly RawPart[], opts: { startedAt: number | null; running: boolean }): TurnTimeline {
  const { startedAt, running } = opts;
  const window = queryWindowOf(parts, startedAt);
  const frameTimes = frameTimesOf(parts);

  // 同轮已知的动态区间（search_segments 返回的段、get_segment_result 的起止）；返回过的段按读到的先后
  const known = new Map<number, TimeRange>();
  const segsRead: TurnTimeline["segsRead"] = [];
  const seenSegs = new Set<number>();
  for (const part of parts) {
    if (!isToolPart(part)) continue;
    const output = doneOutput(part);
    if (!output) continue;
    const name = toolNameOf(part);
    if (name === "search_segments") {
      for (const seg of segmentsOf(output)) {
        if (!known.has(seg.id)) known.set(seg.id, { start: seg.start, end: seg.end });
        if (seenSegs.has(seg.id)) continue;
        seenSegs.add(seg.id);
        segsRead.push(seg);
      }
    } else if (name === "get_segment_result") {
      const seg = segmentOf({ ...output, segment_id: output.segment_id ?? objectOf(part.input)?.segment_id });
      if (seg) known.set(seg.id, { start: seg.start, end: seg.end });
    }
  }

  const reads: TimeRange[] = [];
  const series = new Map<string, SegSeries>();
  parts.forEach((part, index) => {
    if (!isToolPart(part)) return;
    const name = toolNameOf(part);
    const output = doneOutput(part);
    if (name === "search_segments") {
      if (!output && !isRunningCall(part)) return;
      const input = objectOf(part.input) ?? {};
      const key = paramSignature(input);
      let entry = series.get(key);
      if (!entry) {
        const startRaw = textOf(input.start_local);
        const endRaw = textOf(input.end_local);
        const start = startRaw != null ? parseLocal(startRaw) : null;
        const end = endRaw != null ? parseLocal(endRaw, true) : startedAt;
        entry = { query: textOf(input.query) != null, start: start ?? -Infinity, end: end ?? null, pages: [], lastIndex: index, lastRunning: false };
        series.set(key, entry);
      }
      entry.lastIndex = index;
      entry.lastRunning = !output;
      if (output) entry.pages.push(output);
      return;
    }
    if (!output) return;
    if (name === "get_segment_result") {
      const seg = segmentOf({ ...output, segment_id: output.segment_id ?? objectOf(part.input)?.segment_id });
      if (seg) reads.push({ start: seg.start, end: Math.max(seg.end, seg.start + SAMPLE_PAD_MS) });
    } else if (name === "get_segment_samples") {
      const id = Number(output.segment_id ?? objectOf(part.input)?.segment_id);
      const range = Number.isInteger(id) ? known.get(id) : undefined;
      if (range) {
        reads.push({ start: range.start, end: Math.max(range.end, range.start + SAMPLE_PAD_MS) });
      } else {
        const times: number[] = [];
        for (const frame of Array.isArray(output.frames) ? output.frames : []) {
          const raw = textOf(frame?.time_local);
          const at = raw != null ? parseLocal(raw) : null;
          if (at != null) times.push(at);
        }
        if (times.length) reads.push({ start: Math.min(...times), end: Math.max(...times) + SAMPLE_PAD_MS });
      }
    } else if (name === "get_app_usage" || name === "search_screenshots_ocr" || name === "search_ai_image_meta") {
      const range = toolRangeOf(part, startedAt);
      if (range) reads.push(range);
    }
  });

  let front: number | null = null;
  let frontIndex = -1;
  for (const entry of series.values()) {
    if (entry.query) {
      for (const page of entry.pages) for (const seg of segmentsOf(page)) reads.push({ start: seg.start, end: seg.end });
      continue;
    }
    if (entry.end == null) continue;
    const last = entry.pages[entry.pages.length - 1];
    if (last && !hasMoreOf(last)) {
      reads.push({ start: entry.start, end: entry.end });
      continue;
    }
    // 还在扫（或停在了半路）：已完成各页里最早一段的开始，夹在这一串的区间里
    let earliest = entry.end;
    for (const page of entry.pages) for (const seg of segmentsOf(page)) if (seg.start < earliest) earliest = seg.start;
    earliest = Math.max(entry.start, earliest);
    if (earliest < entry.end) reads.push({ start: earliest, end: entry.end });
    const scanning = entry.lastRunning || (last != null && hasMoreOf(last));
    if (running && scanning && entry.lastIndex > frontIndex) {
      frontIndex = entry.lastIndex;
      front = earliest;
    }
  }

  const hot: TurnTimeline["hot"] = [];
  if (running) {
    const seenHot = new Set<number>();
    for (const part of parts) {
      if (!isToolPart(part) || part.state !== "input-available") continue;
      const name = toolNameOf(part);
      if (name !== "get_frame_text" && name !== "get_images") continue;
      const ids = objectOf(part.input)?.ids;
      for (const raw of Array.isArray(ids) ? ids : []) {
        const id = Number(raw);
        if (!Number.isInteger(id) || seenHot.has(id)) continue;
        seenHot.add(id);
        hot.push({ id, at: frameTimes.get(id) ?? null });
      }
    }
  }

  return { window, readRanges: window ? unionOf(reads, window) : [], front, segsRead, frameTimes, hot };
}
