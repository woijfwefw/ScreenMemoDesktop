/**
 * D03 · 一轮回答的时间线（规格 §2.4）：每次工具调用查的时间段、整轮的查询窗口、帧时刻。
 * 纯函数，不读 React / context。时间带（TimeStrip）、范围条（RangeBar）、过程行文案（rangeName）、正文的日期推断都从这里取区间。
 *
 * 时间单位：工具 input / output 里的时间都是本地时间字符串（`YYYY-MM-DD`、`YYYY-MM-DD HH:mm(:ss)`），一律用 parseLocal
 * 转成本地毫秒（结束时刻 parseLocal(raw, true)：纯日期的结束取次日零点，和工具执行时 localRange 的口径相同）。
 * 工具名经 toolNameOf / isToolPart（dynamic-tool 和 tool-* 两种 part 都认，本机 CLI 模型走的是前者）。
 *
 * RANGED_TOOLS / toolRangeOf / queryWindowOf / turnStartOf / frameTimesOf 是 Phase 0 定下的契约；
 * turnTimeline 只给时间带模型这两样：查询窗口、帧时刻（fix2：运行中的进度带——读到哪儿、前沿、正在细读的帧——已删，
 * AI 还没决定要不要画时间带）。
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
   一轮的时间线：查询窗口、帧时刻
   ===================================================================== */

export type TurnTimeline = {
  /** 这一轮的查询窗口（queryWindowOf）：timeline-v1 块写 {} / 写错时时间带用它兜底；正文日期推断也按它 */
  window: TimeRange | null;
  /** 工具结果里带时刻的帧（frameTimesOf）：时间带的钉子在帧缓存还没补上时取时刻 */
  frameTimes: ReadonlyMap<number, number>;
};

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

/** 一轮的时间线（纯函数）：查询窗口 + 帧时刻 */
export function turnTimeline(parts: readonly RawPart[], opts: { startedAt: number | null }): TurnTimeline {
  return { window: queryWindowOf(parts, opts.startedAt), frameTimes: frameTimesOf(parts) };
}
