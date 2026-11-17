/**
 * AI 页上「哪一天」的短写法：证据 chip、来源条、悬停预览（EvidencePreview）、右栏「来源」（SourcesPanel）共用这一份。
 * - 中文：「11/15」，不是今年的带年份「2025/11/14」；
 * - 别的界面语言：按 Intl 写月份缩写「Nov 15」「Nov 14, 2025」。纯数字的「3/4」在 en-GB、en-AU 等地读成 4 月 3 日，
 *   用户来自世界各地，不能按美国的写法猜。
 */
import { currentLang } from "../../i18n";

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
