/**
 * ```timeline-v1：AI 在回答里自己放的时间带（D03 fix2 §2）——围栏的解析、校验、夹取。纯函数，不读 React。
 * （文件名不叫 timelineBlock.ts：和组件 TimelineBlock.tsx 只差大小写，Windows 上不带扩展名的 import 会解析到同一个文件）
 *
 * 写法（提示词里的组件目录教给模型）：
 *   ```timeline-v1
 *   {"start":"2026-11-09 00:00","end":"2026-11-15 23:59"}
 *   ```
 * - 只认 start / end（多的字段忽略），本地时间，和工具参数同一个解析器（ai/toolArgs.ts 的 parseLocal）；
 * - 只写日期的 end = 那天结束（次日 0 点，和工具的 end_local 同口径）；不写 end = 这一轮开始的时刻；
 * - 写 {}（或空块）/ 写错 = 用这一轮查过的时间段（查询窗口）兜底；
 * - end 不超过这一轮那一天的结束（之后还没发生：「本季度」「今年」写到 12/31 时不把 62 天的名额花在未来），再超过 62 天只留最后 62 天
 *   （覆盖查询的上限）；不设最短跨度（几分钟的窗口照样画）；
 * - 一条回答只画第一个块：过程列表的范围条和它共用一条轴、来源只有一个落点、悬停联动不歧义。
 *
 * 认块和画块用同一套 Markdown 解析（fix2 复核 F1 / F6）：firstTimelineBlock 先过 prepareAnswerText（去掉跟进块、流式中结尾半截的围栏），
 * 再用和 AnswerMarkdown 一样的语法扩展（GFM、数学）解析出 mdast，取文档顺序第一个 timeline-v1 代码节点（= remarkFenceState 的 data-nth 0），
 * 没闭合也用同一个判断（codeFenceOpen）。列表项、引用块里的块照样认；缩进 4 格的（Markdown 里是缩进代码块）两边都不认。
 *
 * 界面不再按窗口长度自己决定画不画时间带：正文里没有这个块就没有时间带。
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { parseLocal } from "../../ai/toolArgs";
import { prepareAnswerText } from "./answerText";
import { dayStartOf } from "./dateFormat";
import { codeFenceOpen, isTimelineLang } from "./remarkEvidence";
import { addDays } from "./scopeResolver";
import { MAX_WINDOW_MS } from "./timeAxis";
import { pickBucket } from "./timeCoverage";
import type { TimeRange } from "./turnTimeline";

export const TIMELINE_LANG = "timeline-v1";

/** 只解析、不转换：和 AnswerMarkdown 同样的语法扩展（GFM 的表格 / 列表规则、数学块会改变哪些行算围栏） */
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

type MdNode = { type: string; lang?: string | null; value?: string; position?: unknown; children?: MdNode[] };

/** 最近几段文字的结果（选择器每次 store 变化都会调；同一段文字不重复解析） */
const cache = new Map<string, { body: string; closed: boolean } | null>();
const CACHE_MAX = 16;

/**
 * 一段正文（一个 text part）里第一个 timeline-v1 块：body = 代码节点的内容，closed = 围栏闭合了。没有 → null。
 * running = 这段还在流式输出（和渲染时一样去掉结尾写到一半的围栏开头 / 标记）。和 AnswerMarkdown 画出来的是同一个节点
 */
export function firstTimelineBlock(text: string, running = false): { body: string; closed: boolean } | null {
  if (!text || !/timeline-v1/i.test(text)) return null;
  const key = `${running ? 1 : 0}${text}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  const display = prepareAnswerText(text, running);
  let found: { body: string; closed: boolean } | null = null;
  if (/timeline-v1/i.test(display)) {
    const tree = parser.parse(display) as MdNode;
    const visit = (node: MdNode): boolean => {
      if (node.type === "code" && isTimelineLang(node.lang)) {
        found = { body: String(node.value ?? ""), closed: !codeFenceOpen(node, display) };
        return true;
      }
      return (node.children ?? []).some(visit);
    };
    visit(tree);
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, found);
  return found;
}

/** 这一轮那一天的结束（次日 0 点）：时间带画到这里为止（timeAxis.displayWindow 同一个口径） */
const turnDayEnd = (now: number): number => addDays(dayStartOf(now), 1);

/**
 * 结束不超过这一轮那一天的结束（now = 这一轮开始的时刻；不知道时原样）。之后的还没发生：不请求、不占 62 天的名额。
 * 截完是空的（整段都在那之后）→ null
 */
export function capAtTurnDay(range: TimeRange | null, now: number | null): TimeRange | null {
  if (!range || now == null || !Number.isFinite(now)) return range;
  const end = Math.min(range.end, turnDayEnd(now));
  return end > range.start ? { start: range.start, end } : null;
}

/**
 * 时间带真正请求覆盖的窗口：超过 62 天（MAX_WINDOW_MS）只留最后 62 天；end ≤ start / 不是有限数 → null。
 * 覆盖请求按桶取整（start 向下、end 向上），取整之后也不能超过数据层的 62 天上限（超了数据层报「时间范围太长」，
 * 时间带就画不出来）：超了就把起点挪到「取整后的结束 − 62 天」（桶边界）。先用 capAtTurnDay 截掉未来，再调这里
 */
export function clampStripWindow(range: TimeRange | null): TimeRange | null {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) return null;
  const end = range.end;
  let start = range.end - range.start > MAX_WINDOW_MS ? end - MAX_WINDOW_MS : range.start;
  const bucket = pickBucket({ start, end });
  const requestEnd = Math.ceil(end / bucket) * bucket;
  if (requestEnd - Math.floor(start / bucket) * bucket > MAX_WINDOW_MS) start = requestEnd - MAX_WINDOW_MS;
  return end > start ? { start, end } : null;
}

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * 块原文 → 范围；没写 start / 写错 / end ≤ start / 整段在这一轮开始之后 → null（交给查询窗口兜底）。
 * now = 这一轮开始的时刻（startedAt）：不写 end 时用它；end 截到那一天结束（capAtTurnDay）再夹 62 天；不知道 now 又没写 end → null
 */
export function parseTimelineRange(body: string, now: number | null): TimeRange | null {
  const raw = body.trim();
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const startRaw = textOf(record.start);
  const start = startRaw != null ? parseLocal(startRaw) : null;
  if (start == null) return null;
  let end: number | null;
  if (record.end == null || (typeof record.end === "string" && !record.end.trim())) {
    end = now != null && Number.isFinite(now) ? now : null;
  } else {
    const endRaw = textOf(record.end);
    end = endRaw != null ? parseLocal(endRaw, true) : null;
  }
  if (end == null || !Number.isFinite(end) || end <= start) return null;
  if (now != null && Number.isFinite(now) && start >= now) return null;
  return clampStripWindow(capAtTurnDay({ start, end }, now));
}

/**
 * 时间带画的范围：块的范围 ?? 查询窗口；查询窗口也截到这一轮那一天结束（工具的 end_local 常写到周末 / 月底）再夹 62 天；都没有 → null。
 * now = 这一轮开始的时刻
 */
export function resolveStripWindow(range: TimeRange | null, queryWindow: TimeRange | null, now: number | null = null): TimeRange | null {
  return clampStripWindow(capAtTurnDay(range ?? queryWindow, now));
}

/** 块的身份：去掉全部空白后的原文（从正文抠出来的和 Markdown 给代码块的缩进不同也对得上） */
export const blockKey = (body: string): string => body.replace(/\s+/g, "");
