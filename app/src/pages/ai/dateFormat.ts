/**
 * AI 页上「哪一天」的短写法：证据 chip、来源条、悬停预览（EvidencePreview）、右栏「来源」（SourcesPanel）共用这一份。
 * - 中文：「11/15」，不是今年的带年份「2025/11/14」；
 * - 别的界面语言：按 Intl 写月份缩写「Nov 15」「Nov 14, 2025」。纯数字的「3/4」在 en-GB、en-AU 等地读成 4 月 3 日，
 *   用户来自世界各地，不能按美国的写法猜。
 *
 * D03 之后这里也放时刻 / chip 上的写法（clockOf、evidenceStamp…，EvidencePreview 原样转出，老调用方不变）、
 * 星期、日期区间、区间认预设、chip 的上下文省略（chipStamp）、读模型写的日期（parseAnswerDate）。
 */
import { currentLang } from "../../i18n";
import { addDays, presetRange } from "./scopeResolver";
import { MONTH_EN, monthOfName } from "./timeSyntax";
import type { TimeRange } from "./turnTimeline";

/** 英文界面用的区域：系统语言是英语就照它（en-GB 写「15 Nov」），否则用 en-US */
export function enLocale(): string {
  const nav = typeof navigator !== "undefined" ? navigator.language : "";
  return nav && nav.toLowerCase().startsWith("en") ? nav : "en-US";
}

/** 月 + 日（year = 带上年份） */
export function shortDate(ms: number, opts: { year?: boolean } = {}): string {
  const d = new Date(ms);
  if (currentLang() === "zh") return `${opts.year ? `${d.getFullYear()}/` : ""}${d.getMonth() + 1}/${d.getDate()}`;
  const format: Intl.DateTimeFormatOptions = opts.year ? { year: "numeric", month: "short", day: "numeric" } : { month: "short", day: "numeric" };
  return new Intl.DateTimeFormat(enLocale(), format).format(d);
}

/** 月 + 日，不是 now 那一年时带年份 */
export function shortDateFrom(ms: number, now: number): string {
  return shortDate(ms, { year: new Date(ms).getFullYear() !== new Date(now).getFullYear() });
}

/* =====================================================================
   时刻和 chip 上的写法（EvidencePreview 转出同名导出）
   ===================================================================== */

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 「14:41」 */
export const clockOf = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
/** 「14:41:07」（预览卡右下角） */
export const clockSecOf = (ms: number) => `${clockOf(ms)}:${pad2(new Date(ms).getSeconds())}`;
/** 「11/15 14:41」/「Nov 15 14:41」（读屏标签用的完整写法） */
export const frameStamp = (ms: number) => `${shortDate(ms)} ${clockOf(ms)}`;

export const sameLocalDay = (a: number, b: number) => {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};
/**
 * 证据 chip 上的时刻：今天的只写「14:41」，别的日子带上日期「11/14 14:41」（英文「Nov 14 14:41」），不是今年再加年份
 * 「2025/11/14 14:41」（和右栏「来源」、悬停预览、覆盖卡同一种写法，免得正文写「16:21」、右栏写「11/14 16:21」对不上）。
 */
export const evidenceStamp = (ms: number, now = Date.now()) => {
  if (sameLocalDay(ms, now)) return clockOf(ms);
  return `${shortDateFrom(ms, now)} ${clockOf(ms)}`;
};
/** 一段时间「13:05–14:20」；不是今天的在前面带一次日期「11/14 13:05–14:20」 */
export const evidenceRange = (start: number, end: number, now = Date.now()) => {
  const head = evidenceStamp(start, now);
  if (!(end > start)) return head;
  return `${head}–${sameLocalDay(start, end) ? clockOf(end) : evidenceStamp(end, now)}`;
};

/** 那一天的本地 0 点 */
export function dayStartOf(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * chip 上的时刻按上下文省略日期：ctxDay（这一行 / 议程行认定的那天 0 点）或 singleDay（整轮引用都在同一天）和这一帧
 * 同一天 → 只写「17:25」；否则 evidenceStamp（「11/10 13:55」）。读屏标签照旧用完整的 frameStamp
 */
export function chipStamp(ms: number, ctx: { ctxDay: number | null; singleDay: number | null }): string {
  const day = dayStartOf(ms);
  if ((ctx.ctxDay != null && day === ctx.ctxDay) || (ctx.singleDay != null && day === ctx.singleDay)) return clockOf(ms);
  return evidenceStamp(ms);
}

/* =====================================================================
   D03（时间带、过程行、来源、正文 chip）：星期、日期区间、区间认预设
   ===================================================================== */

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** zh「周四」；其它语言 Intl weekday short（enLocale()）「Thu」 */
export function shortWeekday(ms: number): string {
  const d = new Date(ms);
  if (currentLang() === "zh") return WEEKDAY_ZH[d.getDay()];
  return new Intl.DateTimeFormat(enLocale(), { weekday: "short" }).format(d);
}

const yearOf = (ms: number) => new Date(ms).getFullYear();

/**
 * [start, endExclusive)：同一天只写一次 shortDate；zh「11/9–11/15」；en 用 Intl formatRange「Nov 9 – 15」（en-GB「9 – 15 Nov」）；
 * 和 now（这一轮 startedAt；不给 = 现在）不在同一年时带年份（同 shortDateFrom）。
 * 结束是开区间：止于某天 0 点的区间，最后一天是前一天（[11/9 00:00, 11/16 00:00) →「11/9–11/15」）
 */
export function dateRangeText(start: number, endExclusive: number, now?: number | null): string {
  const ref = now ?? Date.now();
  const first = dayStartOf(start);
  const last = dayStartOf(Math.max(start, endExclusive - 1));
  if (first === last) return shortDateFrom(first, ref);
  const thisYear = yearOf(ref);
  if (currentLang() === "zh") {
    const head = shortDate(first, { year: yearOf(first) !== thisYear });
    const tail = shortDate(last, { year: yearOf(last) !== yearOf(first) });
    return `${head}–${tail}`;
  }
  const withYear = yearOf(first) !== thisYear || yearOf(last) !== thisYear;
  const format = new Intl.DateTimeFormat(enLocale(), withYear ? { year: "numeric", month: "short", day: "numeric" } : { month: "short", day: "numeric" });
  const range = (format as Intl.DateTimeFormat & { formatRange?: (a: Date, b: Date) => string }).formatRange;
  if (typeof range === "function") return range.call(format, new Date(first), new Date(last));
  return `${format.format(new Date(first))} – ${format.format(new Date(last))}`;
}

export type RangePreset = "today" | "yesterday" | "thisWeek" | "lastWeek";

/**
 * 和 scopeResolver.presetRange(p, { now }) 比，起点必须相等：
 * - yesterday / lastWeek：终点相等；
 * - today / thisWeek（进行中）：终点 ≥ now − 60 秒、且不晚于当天 / 当周的结束（模型常把结束写成「2026-11-17」这种纯日期，
 *   parseLocal 取次日零点，比 now 晚好几个小时，也算「今天 / 本周」）。
 * now 必须是这一轮的 startedAt（重开历史时「本周」不能变成「上周」）；now 为 null → null。周起始用 weekStartDay()（和发给模型的 week_starts_on 同一个值）。
 * 今天恰好是一周第一天时 today 和 thisWeek 的起点相同：先认 today（更具体）
 */
export function rangePreset(range: TimeRange, now: number | null): RangePreset | null {
  if (now == null || !Number.isFinite(now) || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  const order: RangePreset[] = ["today", "yesterday", "thisWeek", "lastWeek"];
  for (const preset of order) {
    const r = presetRange(preset, { now });
    if (!r || r.start !== range.start) continue;
    if (preset === "yesterday" || preset === "lastWeek") {
      if (range.end === r.end) return preset;
      continue;
    }
    const limit = preset === "today" ? addDays(r.start, 1) : addDays(r.start, 7);
    if (range.end >= now - 60_000 && range.end <= limit) return preset;
  }
  return null;
}

/* =====================================================================
   模型写的日期 → 那一天的本地 0 点（议程行、表格行、裸时间认「哪一天」）
   ===================================================================== */

const DAY_MS = 24 * 3600_000;

const YMD = /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/;
const CJK_MD = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/;
const EN_MD = new RegExp(String.raw`(${MONTH_EN})\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])(?:,?\s+(\d{4})(?![\d:]))?`);
const EN_DM = new RegExp(String.raw`(?<![\d.:/])(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTH_EN})(?:,?\s+(\d{4})(?![\d:]))?`);
const NUM_MD = /(?<![\d/.:])(\d{1,2})[/.](\d{1,2})(?![\d/.:])/;

/** y-m-d 是不是真实存在的日期 → 那天 0 点 */
function validDay(y: number, m: number, d: number): number | null {
  if (!Number.isInteger(y) || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date.getTime();
}

/** 英文界面、区域习惯是「日/月」（en-GB、en-AU 等）：按 Intl 的数字月日写法里 day 在 month 前面判断 */
function dayFirstLocale(): boolean {
  if (currentLang() === "zh") return false;
  try {
    const parts = new Intl.DateTimeFormat(enLocale(), { month: "numeric", day: "numeric" }).formatToParts(new Date(2026, 10, 14));
    return parts.findIndex((p) => p.type === "day") < parts.findIndex((p) => p.type === "month");
  } catch {
    return false;
  }
}

/** 这一天 [day, day+1d) 和窗口相交 */
const dayInWindow = (day: number, window: TimeRange) => day < window.end && day + DAY_MS > window.start;
/** 这一天离窗口多远（相交 = 0） */
const dayDistance = (day: number, window: TimeRange) => (dayInWindow(day, window) ? 0 : day >= window.end ? day - window.end : window.start - (day + DAY_MS));

/** 没写年份的月日：落进窗口的那一年；没有窗口按 now 那一年（落在 now 之后一天以上就退一年）；都没有 → null */
function dayOfMonthDay(m: number, d: number, window: TimeRange | null, now: number | null): number | null {
  if (window) {
    const base = yearOf(window.end - 1);
    const days = [base, base - 1, base + 1].map((y) => validDay(y, m, d)).filter((v): v is number => v != null);
    if (days.length === 0) return null;
    return days.reduce((best, day) => (dayDistance(day, window) < dayDistance(best, window) ? day : best));
  }
  if (now == null || !Number.isFinite(now)) return null;
  const y = yearOf(now);
  const day = validDay(y, m, d);
  if (day != null && day <= now + DAY_MS) return day;
  return validDay(y - 1, m, d) ?? day;
}

/**
 * 模型写的日期 → 那一天的本地零点；读不出 → null。认 `11/14`、`2026-11-14`、`11月14日`、`Nov 14`、`14 Nov`（可带星期）。
 * 没写年份：取让日期落进 window 的那一年；window 为 null → now（这一轮 startedAt）那一年；now 也为 null → null（不猜）。
 * `3/4` 两读都可能时：落进 window 的那个；都落进（或都不落进）→ zh / en-US 按 M/D，enLocale() 是 D/M 的区域（en-GB 等）按 D/M
 */
export function parseAnswerDate(text: string, window: TimeRange | null, now: number | null): number | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const src = text.normalize("NFKC");
  let m = YMD.exec(src);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = CJK_MD.exec(src);
  if (m) return m[1] ? validDay(Number(m[1]), Number(m[2]), Number(m[3])) : dayOfMonthDay(Number(m[2]), Number(m[3]), window, now);
  m = EN_MD.exec(src);
  if (m) {
    const month = monthOfName(m[1]);
    if (month == null) return null;
    return m[3] ? validDay(Number(m[3]), month, Number(m[2])) : dayOfMonthDay(month, Number(m[2]), window, now);
  }
  m = EN_DM.exec(src);
  if (m) {
    const month = monthOfName(m[2]);
    if (month == null) return null;
    return m[3] ? validDay(Number(m[3]), month, Number(m[1])) : dayOfMonthDay(month, Number(m[1]), window, now);
  }
  m = NUM_MD.exec(src);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const md = dayOfMonthDay(a, b, window, now);
  const dm = a === b ? null : dayOfMonthDay(b, a, window, now);
  if (md == null || dm == null) return md ?? dm;
  if (window) {
    const mdIn = dayInWindow(md, window);
    const dmIn = dayInWindow(dm, window);
    if (mdIn !== dmIn) return mdIn ? md : dm;
  }
  return dayFirstLocale() ? dm : md;
}
