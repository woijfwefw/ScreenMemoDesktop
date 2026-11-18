/**
 * D03 · 回答正文里「时间怎么写」的共用语法（规格 §3.4）：时间列表（remarkTimeList）、表格时间列（rehypeTableCols）、
 * 裸时间（remarkBareTimes）、模型写的日期（dateFormat.parseAnswerDate）用同一份，免得三处各认各的。
 *
 * 全部是正则源码字符串（不带标志），调用方自己拼；用到 \p{…} 的地方要带 "u" 标志。
 * - CLOCK：13:05、9:05、13:05:30、1:05 PM（冒号可以是全角「：」；要有两位分钟，「3:2」这种比分不算）
 * - DATE：2026-11-15、11/15、11.15、11月15日，以及英文月份 Nov 12、November 12, 2026、12 Nov、Thu, Nov 12
 *   （面向全球用户：英文回答的时间列表也要认得出来）
 * - WEEKDAY：日期后面可跟的星期「周日」「星期日」「（周日）」「Sun」「Sunday,」
 * - RANGE_SEP：时间段的连接 – — - ~ ～ 〜 至 到 to
 * CLOCK_LOOSE / DATE_NUM 是旧的宽松写法：表格时间列的判断（isTimeCell）照旧只认数字日期，行为不变。
 */

/**
 * 「词」里的字符（放进字符类 [...] 里用，要 "u" 标志）：拉丁 / 希腊 / 西里尔字母和数字。这些文字的词之间用空格隔开，
 * 时间紧挨着它们（v1.13:05、13:05pm2、a13:05）不算时间。中日韩、泰文这类不用空格分词的文字可以紧贴时间
 * （「在14:55打开了微信」「14:55–15:00之间」「3:05 PM在微信」「14:55에」）——不能用 \p{L}：汉字也是 \p{L}
 */
export const WORD_CHARS = String.raw`\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}`;

/** 时刻（24 / 12 小时制，可带秒） */
export const CLOCK = String.raw`(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?(?:\s?[AaPp]\.?[Mm]\.?(?![${WORD_CHARS}]))?`;

/**
 * 日期和时刻之间：空白、ISO 的 T，或者日期以汉字结尾时什么都不隔（「11月14日17:25」「11/14 周六17:25」）。
 * 放在 DATE + WEEKDAY 后面
 */
export const DATE_CLOCK_SEP = String.raw`(?:\s+|T|(?<=\p{Script=Han}))`;

/** 宽松的时刻（表格时间列用，和改动前的 rehypeTableCols 一样） */
export const CLOCK_LOOSE = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;

/** 英文月份（首字母大写；可带句点「Sept.」） */
export const MONTH_EN = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`;

/** 英文星期（日期前面可带「Thu, 」） */
const WEEKDAY_EN = String.raw`(?:Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)(?:day|nesday|sday|urday)?\.?`;

/** 数字 / 中文写的日期（年可有可无） */
export const DATE_NUM = String.raw`(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[/.]\d{1,2}|\d{1,2}月\d{1,2}日)`;

/** 英文月份写的日期：Nov 12 / November 12, 2026 / 12 Nov / 12th November 2026，前面可带星期 */
export const DATE_EN = String.raw`(?:(?:${WEEKDAY_EN},?\s+)?(?:${MONTH_EN}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+${MONTH_EN}(?:,?\s+\d{4})?))`;

/** 日期（数字、中文、英文月份） */
export const DATE = String.raw`(?:${DATE_NUM}|${DATE_EN})`;

/** 日期后面可跟的星期（可有可无） */
export const WEEKDAY = String.raw`(?:\s*(?:周[一二三四五六日天]|星期[一二三四五六日天]|[(（][^)）\n]{1,8}[)）]|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?,?))?`;

/** 时间段的连接 */
export const RANGE_SEP = String.raw`\s*(?:–|—|-|~|～|〜|至|到|to)\s*`;

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** 英文月份名 → 1–12；认不出 → null */
export function monthOfName(name: string): number | null {
  return MONTHS[name.trim().slice(0, 3).toLowerCase()] ?? null;
}

export type ClockParts = { h: number; m: number; s: number };
export type Meridiem = "a" | "p";

const CLOCK_TEXT = /^\s*(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?\s*(?:([AaPp])\.?[Mm]\.?)?\s*$/;

/** 时刻写的上午 / 下午（「1:05 PM」→ "p"）；没写或读不出 → null */
export function meridiemOf(text: string): Meridiem | null {
  const m = CLOCK_TEXT.exec(text);
  return m?.[4] ? (m[4].toLowerCase() as Meridiem) : null;
}

/**
 * 「13:05」「13：05:30」「1:05 PM」→ 时分秒（24 小时制）；读不出 → null。
 * inherit：自己没写 AM / PM、又是 1–12 点时按它算（「1:05–2:10 PM」的开始那一端，见 clockRange）
 */
export function parseClock(text: string, inherit?: Meridiem | null): ClockParts | null {
  const m = CLOCK_TEXT.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3] ?? 0);
  const mer = m[4] ? (m[4].toLowerCase() as Meridiem) : h >= 1 && h <= 12 ? (inherit ?? null) : null;
  if (mer) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (mer === "p" ? 12 : 0);
  }
  if (h > 23 || min > 59 || s > 59) return null;
  return { h, m: min, s };
}

const secondsOf = (c: ClockParts) => c.h * 3600 + c.m * 60 + c.s;
const flip = (mer: Meridiem): Meridiem => (mer === "a" ? "p" : "a");

/**
 * 时段的两端（12 小时制只写了一个 AM / PM）：「1:05–2:10 PM」→ 13:05–14:10，「1:05 PM–2:10」→ 13:05–14:10。
 * 没写的那端（1–12 点）照写了的那端补；补上之后开始晚于结束（同一天里）就换成另一半天：
 * 「11:30–1:15 PM」→ 11:30–13:15，「11:00–1:00 AM」→ 23:00–01:00（跨天由调用方处理），「11:00 PM–1:00」→ 23:00–01:00。
 * sameDay = 两端在同一天（没写结束日期）：只有这时才按「开始不能晚于结束」挑半天。两端都写了 / 都没写 → 各读各的
 */
export function clockRange(start: string, end: string, sameDay = true): { start: ClockParts | null; end: ClockParts | null } {
  const ms = meridiemOf(start);
  const me = meridiemOf(end);
  if (!ms && me) {
    const e = parseClock(end);
    let s = parseClock(start, me);
    if (sameDay && s && e && secondsOf(s) > secondsOf(e)) s = parseClock(start, flip(me));
    return { start: s, end: e };
  }
  if (ms && !me) {
    const s = parseClock(start);
    let e = parseClock(end, ms);
    if (sameDay && s && e && secondsOf(e) <= secondsOf(s)) e = parseClock(end, flip(ms)) ?? e;
    return { start: s, end: e };
  }
  return { start: parseClock(start), end: parseClock(end) };
}

/** 一格表格文字是不是一个完整的时刻 / 日期写法（含英文月份；表格行认「这一行是哪一天」用） */
const STAMP_FULL = new RegExp(String.raw`^${DATE}(?:${WEEKDAY})?(?:\s+${CLOCK})?(?:${RANGE_SEP}(?:${DATE}(?:${WEEKDAY})?\s+)?${CLOCK})?$|^${CLOCK}(?:${RANGE_SEP}${CLOCK})?$`, "u");
export function isStampText(text: string): boolean {
  return STAMP_FULL.test(text.trim());
}

/** 文字里只有一个日期（不带时刻）：表格首列「11/14」「Nov 14」 */
const DATE_ONLY = new RegExp(String.raw`^${DATE}(?:${WEEKDAY})?$`, "u");
export function isDateOnlyText(text: string): boolean {
  return DATE_ONLY.test(text.trim());
}

/**
 * 只有「数字.数字」（没有年、没有时刻）：「11.14」和小数「1.5」「2.25」分不开（remarkBareTimes 的纯日期也不认这种写法）。
 * 表格里一整列都是这种时按数字算，不当日期（不拿它定这一行是哪天、不追加星期）
 */
export function isDottedPair(text: string): boolean {
  return /^\d{1,2}\.\d{1,2}$/.test(text.trim());
}

/** 文字里已经写了星期（「11/14 周六」「Thu, Nov 12」「Saturday」「11/14（土）」）：表格首列不再追加 */
export function hasWeekday(text: string): boolean {
  return /周[一二三四五六日天]|星期[一二三四五六日天]|[(（][^)）\n]{1,8}[)）]|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day|s|r|rs|sday|nesday|rsday|urday)?\b/i.test(text);
}
