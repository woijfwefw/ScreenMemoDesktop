/**
 * M5 Composer：ScopeResolver（规格 §6.2）——纯 TS、确定性、有单测（scopeResolver.test.ts）。
 *
 * - chip → 确定值：{ start, end }（本地时区毫秒，[start, end)）、apps、segmentIds、frameIds，外加一句人话摘要
 *   （「这张截图和上面的文字 · 本周（11/16 起）· 只看 Figma」）。
 * - 周起始日跟随系统区域设置：Intl.Locale#getWeekInfo()（老引擎是 weekInfo 访问器），都没有时按地区表，再不行周一。
 * - 日期一律按本地日历算（new Date(y, m, d ± n)），不用「× 24 小时」：跨夏令时那周的周一照样是 0 点。
 * - 冲突检测：本地词表认出输入里的相对时间词（中文「上周 / 昨天…」、英文「last week / yesterday…」、日文「先週 / 昨日…」），
 *   和时间 chip 的范围比较，不调模型。冲突时给出提示句和两个一键改（「一并查上周」「只看本周」）。
 *   另外：今天是一周的第一天、问题又是「整理 / 回顾 / 周报」这类时，「本周」只有今天——提前问一句要不要改查上周。
 *
 * 契约（Ai.tsx 用 resolveScope 算 scope.resolved；M2 用 detectConflicts；签名不能改）：
 * - resolveScope(chips, attachments, opts?) → ResolvedScope（conflicts 恒为 []：它看不到输入文字）
 * - detectConflicts(text, chips, opts?) → ScopeConflict[]
 * - presetRange(preset, opts?)、weekStartDay(locale?)
 * 其余导出（格式化、chip 文案、摘要片段）给本模块的组件和测试用。
 */
import { currentLang, t, tf } from "../../i18n";
import type { AttachedContext, ResolvedScope, ScopeChip, ScopeConflict, TimePreset } from "./types";

export type ResolveOptions = {
  /** 「现在」（本地毫秒），默认 Date.now() */
  now?: number;
  /** 区域设置（决定一周从哪天开始），默认系统的 */
  locale?: string;
  /** 应用 id → 显示名（摘要里写「只看 Figma」）；默认用组件登记的（setScopeAppNames），再不行就写 id */
  appName?: (id: string) => string;
};

/* =====================================================================
   应用名：resolveScope 由 F 不带参数调用，摘要里的应用名靠输入框组件登记一个解析函数
   ===================================================================== */

let appNameResolver: ((id: string) => string) | null = null;

/** 输入框组件挂载时登记 page.appName；返回注销函数 */
export function setScopeAppNames(fn: (id: string) => string): () => void {
  appNameResolver = fn;
  return () => {
    if (appNameResolver === fn) appNameResolver = null;
  };
}

const nameOf = (id: string, opts: ResolveOptions): string => {
  try {
    return (opts.appName ?? appNameResolver)?.(id) || id;
  } catch {
    return id;
  }
};

/* =====================================================================
   本地日历
   ===================================================================== */

const pad = (n: number) => String(n).padStart(2, "0");

export const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** 本地日历加减天数（跨夏令时也落在 0 点） */
export const addDays = (ms: number, days: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
};

/** YYYY-MM-DD（本地） */
export const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** 系统的区域设置（决定周起始日；和界面语言无关） */
export function systemLocale(): string {
  try {
    const loc = Intl.DateTimeFormat().resolvedOptions().locale;
    if (loc) return loc;
  } catch {
    /* 退回 navigator */
  }
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}

/** CLDR 的周起始日（引擎没有 getWeekInfo 时的兜底）：周六 / 周日开始的地区，其余周一 */
const SATURDAY_FIRST = new Set(["AE", "AF", "BH", "DJ", "DZ", "EG", "IQ", "IR", "JO", "KW", "LY", "OM", "QA", "SD", "SY"]);
const SUNDAY_FIRST = new Set([
  "AG", "AS", "BD", "BR", "BS", "BT", "BW", "BZ", "CA", "CO", "DM", "DO", "ET", "GT", "GU", "HK", "HN", "ID", "IL", "IN",
  "JM", "JP", "KE", "KH", "KR", "LA", "MH", "MM", "MO", "MT", "MX", "MZ", "NI", "NP", "PA", "PE", "PH", "PK", "PR", "PT",
  "PY", "SA", "SG", "SV", "TH", "TT", "TW", "UM", "US", "VE", "VI", "WS", "YE", "ZA", "ZW",
]);

/** 一周从星期几开始（0 = 周日 … 6 = 周六）。跟随区域设置；取不到时周一 */
export function weekStartDay(locale?: string): number {
  const tag = locale || systemLocale();
  try {
    const loc = new Intl.Locale(tag) as Intl.Locale & {
      getWeekInfo?: () => { firstDay?: number };
      weekInfo?: { firstDay?: number };
      maximize(): Intl.Locale;
    };
    const info = typeof loc.getWeekInfo === "function" ? loc.getWeekInfo() : loc.weekInfo;
    const first = Number(info?.firstDay);
    // ISO：1 = 周一 … 7 = 周日
    if (Number.isInteger(first) && first >= 1 && first <= 7) return first % 7;
    const region = loc.region ?? loc.maximize().region;
    if (region && SATURDAY_FIRST.has(region)) return 6;
    if (region && SUNDAY_FIRST.has(region)) return 0;
  } catch {
    /* 坏的语言标签：按周一 */
  }
  return 1;
}

/** ms 所在那一周的第一天 0 点 */
export function weekStartOf(ms: number, firstDay: number): number {
  const today = startOfDay(ms);
  const dow = new Date(today).getDay();
  return addDays(today, -((((dow - firstDay) % 7) + 7) % 7));
}

const monthStart = (ms: number, delta = 0) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + delta, 1).getTime();
};

/** 时间预设 → [start, end)（本地毫秒）；「今天 / 本周」到现在为止。custom 没有固定值，返回 null */
export function presetRange(preset: TimePreset, opts: ResolveOptions = {}): { start: number; end: number } | null {
  const now = opts.now ?? Date.now();
  const today = startOfDay(now);
  const weekStart = weekStartOf(now, weekStartDay(opts.locale));
  switch (preset) {
    case "today":
      return { start: today, end: now };
    case "yesterday":
      return { start: addDays(today, -1), end: today };
    case "thisWeek":
      return { start: weekStart, end: now };
    case "lastWeek":
      return { start: addDays(weekStart, -7), end: weekStart };
    default:
      return null;
  }
}

type TimeChip = Extract<ScopeChip, { kind: "time" }>;

/** 时间 chip 的确定值：自定义区间（start 有、end 省略 = 到现在）优先，否则按预设 */
export function chipRange(chip: TimeChip, opts: ResolveOptions = {}): { start: number; end: number } | null {
  const now = opts.now ?? Date.now();
  if (chip.start != null && Number.isFinite(chip.start)) {
    const end = chip.end != null && Number.isFinite(chip.end) ? chip.end : now;
    return end > chip.start ? { start: chip.start, end } : { start: chip.start, end: chip.start };
  }
  return presetRange(chip.preset, opts);
}

/** 到现在为止的区间（「本周 / 今天 / 11/09 至今」）：差一分钟以内都算 */
const ongoing = (end: number, now: number) => end >= now - 60_000;

/* =====================================================================
   格式化（日期、时刻、区间；按界面语言）
   ===================================================================== */

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAY_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_EN_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** 「11/09」（同年）/「2025/11/09」（跨年） */
export function fmtMonthDay(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const md = `${d.getMonth() + 1}/${pad(d.getDate())}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

/** 「14:52」 */
export const fmtClock = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 「11/16（周一）」/「Mon 11/16」 */
export function fmtDayWithWeekday(ms: number, now: number = Date.now()): string {
  const wd = new Date(ms).getDay();
  return currentLang() === "en" ? `${WEEKDAY_EN[wd]} ${fmtMonthDay(ms, now)}` : `${fmtMonthDay(ms, now)}（${WEEKDAY_ZH[wd]}）`;
}

/** 星期名（「周一」/「Monday」） */
export const fmtWeekday = (ms: number): string =>
  currentLang() === "en" ? WEEKDAY_EN_LONG[new Date(ms).getDay()] : WEEKDAY_ZH[new Date(ms).getDay()];

/** 某天的称呼：今天 / 昨天 / 11/15 */
export function fmtDayName(ms: number, now: number = Date.now()): string {
  const day = startOfDay(ms);
  const today = startOfDay(now);
  if (day === today) return t("今天");
  if (day === addDays(today, -1)) return t("昨天");
  return fmtMonthDay(ms, now);
}

/** 一个时刻：「今天 14:52」「昨天 09:10」「11/15 14:52」 */
export const fmtWhen = (ms: number, now: number = Date.now()): string => `${fmtDayName(ms, now)} ${fmtClock(ms)}`;

/** 整天的区间 [start, end)（end 是 0 点）：「11/09–11/15」/ 同一天「11/15」 */
export function fmtDayRange(start: number, end: number, now: number = Date.now()): string {
  const last = startOfDay(Math.max(start, end - 1));
  const first = startOfDay(start);
  return first === last ? fmtMonthDay(first, now) : `${fmtMonthDay(first, now)}–${fmtMonthDay(last, now)}`;
}

/**
 * 任意区间的短写法：
 * - 同一天：「今天 13:40–14:30」「11/15 12:00–18:00」；
 * - 整天对齐（0 点到 0 点）：「11/09–11/15」；
 * - 到现在：「11/09 至今」；
 * - 其余：「11/09 13:00 – 11/15 18:00」。
 */
export function fmtSpan(start: number, end: number, now: number = Date.now()): string {
  if (ongoing(end, now) && start === startOfDay(start) && startOfDay(start) !== startOfDay(now)) {
    return tf("{date} 至今", { date: fmtMonthDay(start, now) });
  }
  if (start === startOfDay(start) && end === startOfDay(end) && end > start) return fmtDayRange(start, end, now);
  const lastMoment = Math.max(start, end - 1);
  if (startOfDay(start) === startOfDay(lastMoment)) {
    return `${fmtDayName(start, now)} ${fmtClock(start)}–${fmtClock(end)}`;
  }
  return `${fmtWhen(start, now)} – ${fmtWhen(end, now)}`;
}

/* =====================================================================
   chip 文案和摘要
   ===================================================================== */

const PRESET_LABEL: Record<TimePreset, string> = {
  today: "今天",
  yesterday: "昨天",
  thisWeek: "本周",
  lastWeek: "上周",
  custom: "自定义",
};

/** 预设名（chip 上、菜单里）：今天 / 昨天 / 本周 / 上周 */
export const presetLabel = (preset: TimePreset): string => t(PRESET_LABEL[preset]);

/** chip 上的文字：时间 =「本周」/ 自定义标签或区间；应用 = 显示名；动态 = 标题 */
export function chipLabel(chip: ScopeChip, opts: ResolveOptions = {}): string {
  if (chip.kind === "app") return nameOf(chip.appId, opts);
  if (chip.kind === "segment") return chip.title?.trim() || t("一段动态");
  if (chip.label?.trim()) return chip.label.trim();
  if (chip.preset !== "custom" && chip.start == null) return presetLabel(chip.preset);
  const range = chipRange(chip, opts);
  return range ? fmtSpan(range.start, range.end, opts.now ?? Date.now()) : presetLabel(chip.preset);
}

/** chip 的悬停提示：解析出的日期（「11/16（周一）至今」「11/09–11/15」） */
export function chipTitle(chip: ScopeChip, opts: ResolveOptions = {}): string {
  if (chip.kind !== "time") return chipLabel(chip, opts);
  const now = opts.now ?? Date.now();
  const range = chipRange(chip, opts);
  if (!range) return chipLabel(chip, opts);
  if (chip.preset === "custom" || chip.start != null) return fmtSpan(range.start, range.end, now);
  if (ongoing(range.end, now)) {
    // 「11/16（周一）至今」（concept.md 偏差 12：不写「11/16 周一 – 现在」）
    return chip.preset === "today"
      ? fmtDayWithWeekday(range.start, now)
      : tf("{date}至今", { date: fmtDayWithWeekday(range.start, now) });
  }
  return fmtDayRange(range.start, range.end, now);
}

/** 「将带上」里的时间那一段：「本周（11/16 起）」「上周（11/09–11/15）」 */
export function timeSummary(chip: TimeChip, opts: ResolveOptions = {}): string {
  const now = opts.now ?? Date.now();
  const range = chipRange(chip, opts);
  if (!range) return chipLabel(chip, opts);
  if (chip.preset !== "custom" && chip.start == null) {
    switch (chip.preset) {
      case "today":
        return tf("今天（{date}）", { date: fmtMonthDay(range.start, now) });
      case "yesterday":
        return tf("昨天（{date}）", { date: fmtMonthDay(range.start, now) });
      case "thisWeek":
        return tf("本周（{since} 起）", { since: fmtMonthDay(range.start, now) });
      case "lastWeek":
        return tf("上周（{range}）", { range: fmtDayRange(range.start, range.end, now) });
    }
  }
  return chip.label?.trim() || fmtSpan(range.start, range.end, now);
}

/** 上下文卡那一段：「这张截图和上面的文字」「时间线上的一段（今天 13:40–14:30）」「这段动态」 */
export function attachmentSummaries(attachments: readonly Pick<AttachedContext, "kind" | "start" | "end" | "at">[], opts: ResolveOptions = {}): string[] {
  const now = opts.now ?? Date.now();
  const frames = attachments.filter((a) => a.kind === "frame").length;
  const segments = attachments.filter((a) => a.kind === "segment").length;
  const out: string[] = [];
  if (frames === 1) out.push(t("这张截图和上面的文字"));
  else if (frames > 1) out.push(tf("{n} 张截图和上面的文字", { n: frames }));
  for (const a of attachments) {
    if (a.kind !== "span") continue;
    const start = a.start ?? a.at;
    const end = a.end ?? a.at;
    out.push(start != null && end != null ? tf("时间线上的一段（{span}）", { span: fmtSpan(start, end, now) }) : t("时间线上的一段"));
  }
  if (segments === 1) out.push(t("这段动态"));
  else if (segments > 1) out.push(tf("{n} 段动态", { n: segments }));
  return out;
}

/** 「将带上：…」的各段（附加内容 → 时间 → 应用 → 动态） */
export function scopeSummaryParts(
  chips: readonly ScopeChip[],
  attachments: readonly Pick<AttachedContext, "kind" | "start" | "end" | "at">[],
  opts: ResolveOptions = {},
): string[] {
  const parts = attachmentSummaries(attachments, opts);
  const time = chips.find((c): c is TimeChip => c.kind === "time");
  if (time) parts.push(timeSummary(time, opts));
  const apps = chips.filter((c) => c.kind === "app").map((c) => chipLabel(c, opts));
  if (apps.length) parts.push(tf("只看 {apps}", { apps: apps.join(t("、")) }));
  const segs = chips.filter((c) => c.kind === "segment");
  if (segs.length === 1) {
    const title = segs[0].kind === "segment" ? segs[0].title?.trim() : "";
    parts.push(title ? tf("动态「{title}」", { title }) : t("1 段动态"));
  } else if (segs.length > 1) parts.push(tf("{n} 段动态", { n: segs.length }));
  return parts;
}

/* =====================================================================
   resolveScope
   ===================================================================== */

export function resolveScope(chips: readonly ScopeChip[], attachments: readonly AttachedContext[], opts: ResolveOptions = {}): ResolvedScope {
  let start: number | null = null;
  let end: number | null = null;
  const apps: string[] = [];
  const segmentIds: number[] = [];
  const frameIds: number[] = [];
  for (const chip of chips) {
    if (chip.kind === "time") {
      // time 只留一个（ScopeApi.addChip 保证）；万一有多个，以最后一个为准
      const range = chipRange(chip, opts);
      if (range) {
        start = range.start;
        end = range.end;
      }
    } else if (chip.kind === "app") {
      if (chip.appId && !apps.includes(chip.appId)) apps.push(chip.appId);
    } else if (Number.isSafeInteger(chip.segmentId) && !segmentIds.includes(chip.segmentId)) {
      segmentIds.push(chip.segmentId);
    }
  }
  for (const attachment of attachments) {
    // 单帧：那一帧；一段时间线：只给时间（不把一段里的几百个帧 id 都塞给模型）；动态卡片：段 id
    if (attachment.kind === "frame") {
      const id = attachment.frames?.[0]?.id;
      if (id != null && !frameIds.includes(id)) frameIds.push(id);
    }
    if (attachment.segment && Number.isSafeInteger(attachment.segment.id) && !segmentIds.includes(attachment.segment.id)) {
      segmentIds.push(attachment.segment.id);
    }
  }
  let summary = "";
  try {
    summary = scopeSummaryParts(chips, attachments, opts).join(" · ");
  } catch {
    summary = "";
  }
  return { start, end, apps, segmentIds, frameIds, summary, conflicts: [] };
}

/**
 * 「自定义…」日历选出的整天区间 → chip（startDay / endDay 是那两天里任意时刻，顺序不限）。
 * 正好是今天 / 昨天 / 本周 / 上周时用预设；结束日是今天 = 到现在为止（不写 end）。
 */
export function dayRangeChip(startDay: number, endDay: number, opts: ResolveOptions = {}): Omit<TimeChip, "id"> {
  const now = opts.now ?? Date.now();
  const today = startOfDay(now);
  const a = startOfDay(Math.min(startDay, endDay));
  const b = startOfDay(Math.max(startDay, endDay));
  const weekStart = weekStartOf(now, weekStartDay(opts.locale));
  if (b >= today) {
    if (a >= today) return { kind: "time", preset: "today" };
    if (a === weekStart) return { kind: "time", preset: "thisWeek" };
    return { kind: "time", preset: "custom", start: a, label: tf("{date} 至今", { date: fmtMonthDay(a, now) }) };
  }
  const end = addDays(b, 1);
  if (a === addDays(today, -1) && end === today) return { kind: "time", preset: "yesterday" };
  if (a === addDays(weekStart, -7) && end === weekStart) return { kind: "time", preset: "lastWeek" };
  return { kind: "time", preset: "custom", start: a, end, label: fmtDayRange(a, end, now) };
}

/* =====================================================================
   相对时间词和冲突
   ===================================================================== */

export type Period = "today" | "yesterday" | "dayBefore" | "thisWeek" | "lastWeek" | "thisMonth" | "lastMonth";

/** 各语言的相对时间词（中 / 英 / 日）。中日文不靠词边界；英文按词边界、不分大小写 */
const PERIOD_WORDS: readonly (readonly [Period, RegExp])[] = [
  ["dayBefore", /前天|一昨日|おととい|\bthe day before yesterday\b/giu],
  ["yesterday", /昨天|昨日|昨晚|昨夜|昨晩|\byesterday\b|\blast night\b/giu],
  ["today", /今天|今日|今晚|今早|本日|今朝|今夜|今晩|\btoday\b|\btonight\b|\bthis (?:morning|afternoon|evening)\b/giu],
  ["thisWeek", /本周|这周|这一周|这个星期|这星期|本星期|这礼拜|这个礼拜|本礼拜|今週|\bthis week\b/giu],
  ["lastWeek", /上周|上一周|上个星期|上一个星期|上星期|上礼拜|上个礼拜|先週|\b(?:last|previous) week\b/giu],
  ["thisMonth", /本月|这个月|今月|\bthis month\b/giu],
  ["lastMonth", /上个月|上一个月|上月|先月|\b(?:last|previous) month\b/giu],
];

export type PeriodMention = { period: Period; word: string; index: number };

/** 输入里出现的相对时间词（按出现顺序；长词优先，「一昨日」不会再算一次「昨日」） */
export function findPeriodMentions(text: string): PeriodMention[] {
  const hits: PeriodMention[] = [];
  for (const [period, re] of PERIOD_WORDS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      hits.push({ period, word: m[0], index: m.index });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  hits.sort((a, b) => b.word.length - a.word.length || a.index - b.index);
  const taken: [number, number][] = [];
  const out: PeriodMention[] = [];
  for (const hit of hits) {
    const from = hit.index;
    const to = hit.index + hit.word.length;
    if (taken.some(([a, b]) => from < b && to > a)) continue;
    taken.push([from, to]);
    out.push(hit);
  }
  return out.sort((a, b) => a.index - b.index);
}

/** 一个相对时间词指的整段时间 [start, end)（本周 = 周起始日 0 点起整 7 天） */
export function periodRange(period: Period, opts: ResolveOptions = {}): { start: number; end: number } {
  const now = opts.now ?? Date.now();
  const today = startOfDay(now);
  const weekStart = weekStartOf(now, weekStartDay(opts.locale));
  switch (period) {
    case "today":
      return { start: today, end: addDays(today, 1) };
    case "yesterday":
      return { start: addDays(today, -1), end: today };
    case "dayBefore":
      return { start: addDays(today, -2), end: addDays(today, -1) };
    case "thisWeek":
      return { start: weekStart, end: addDays(weekStart, 7) };
    case "lastWeek":
      return { start: addDays(weekStart, -7), end: weekStart };
    case "thisMonth":
      return { start: monthStart(now), end: monthStart(now, 1) };
    case "lastMonth":
      return { start: monthStart(now, -1), end: monthStart(now) };
  }
}

/** 「一并查{period}」 */
const INCLUDE_LABEL: Record<Period, string> = {
  today: "一并查今天",
  yesterday: "一并查昨天",
  dayBefore: "一并查前天",
  thisWeek: "一并查本周",
  lastWeek: "一并查上周",
  thisMonth: "一并查本月",
  lastMonth: "一并查上个月",
};
/** 「只看{scope}」 */
const ONLY_LABEL: Record<TimePreset, string> = {
  today: "只看今天",
  yesterday: "只看昨天",
  thisWeek: "只看本周",
  lastWeek: "只看上周",
  custom: "只看这段时间",
};

const REVIEW_WORDS = /整理|回顾|复盘|总结|周报|汇总|统计|振り返|まとめ|週報|集計|\breview\b|\brecap\b|\bsummar(?:y|ize|ise)\b|\breport\b|\bwrap[- ]?up\b|\bretro(?:spective)?\b/iu;

/** 中文句子里的范围名照原样，英文句中改小写（「this week」） */
const inSentence = (label: string) => (currentLang() === "en" ? label.toLowerCase() : label);

const isPreset = (chip: TimeChip) => chip.preset !== "custom" && chip.start == null;

const replaceTime = (chips: readonly ScopeChip[], next: ScopeChip): ScopeChip[] => {
  const out: ScopeChip[] = chips.filter((c) => c.kind !== "time");
  // 时间 chip 放回原来的位置（通常是第一个）
  const index = chips.findIndex((c) => c.kind === "time");
  out.splice(index < 0 ? 0 : index, 0, next);
  return out;
};

/** 一个区间正好等于哪个预设（「一并查」之后能用预设名就用预设名） */
function matchPreset(range: { start: number; end: number }, opts: ResolveOptions): TimePreset | null {
  const now = opts.now ?? Date.now();
  for (const preset of ["today", "yesterday", "thisWeek", "lastWeek"] as const) {
    const r = presetRange(preset, opts);
    if (!r || r.start !== range.start) continue;
    if (r.end === range.end || (ongoing(r.end, now) && ongoing(range.end, now))) return preset;
  }
  return null;
}

/**
 * 输入里的相对时间词和范围 chip 冲突时的提示（规格 §6.2）。确定性、不调模型。
 * - 有时间 chip：提到的那段时间（截到现在）有一部分不在范围里 → 一条冲突。
 *   fixes[0]「一并查{那段}」= 时间 chip 换成两者的并集；fixes[1]「只看{范围}」= chip 不变（组件记下「不再提示」）。
 * - 今天是一周的第一天，问题像「整理 / 回顾 / 周报」，而范围是「本周」（或没选时间、话里说「本周」）：
 *   「本周」只有今天 → fixes[0]「改查上周（11/09–11/15）」、fixes[1]「只看本周」。
 */
export function detectConflicts(text: string, chips: readonly ScopeChip[], opts: ResolveOptions = {}): ScopeConflict[] {
  const now = opts.now ?? Date.now();
  const o: ResolveOptions = { ...opts, now };
  const source = text ?? "";
  if (!source.trim()) return [];
  const mentions = findPeriodMentions(source);
  const time = [...chips].reverse().find((c): c is TimeChip => c.kind === "time");
  const out: ScopeConflict[] = [];

  if (time && mentions.length) {
    const range = chipRange(time, o);
    if (range) {
      const open = ongoing(range.end, now);
      const scopeEnd = open ? Number.POSITIVE_INFINITY : range.end;
      const seen = new Set<Period>();
      for (const mention of mentions) {
        if (seen.has(mention.period)) continue;
        seen.add(mention.period);
        const p = periodRange(mention.period, o);
        const pEnd = Math.min(p.end, now);
        if (pEnd <= p.start) continue;
        if (p.start >= range.start && pEnd <= scopeEnd) continue;

        const union = { start: Math.min(range.start, p.start), end: Math.max(range.end, pEnd) };
        const unionOpen = ongoing(union.end, now);
        const preset = matchPreset(union, o);
        const nextChip: ScopeChip = preset
          ? { id: `${time.id}+${mention.period}`, kind: "time", preset }
          : {
              id: `${time.id}+${mention.period}`,
              kind: "time",
              preset: "custom",
              start: union.start,
              ...(unionOpen ? {} : { end: union.end }),
              label: unionOpen ? tf("{date} 至今", { date: fmtMonthDay(union.start, now) }) : fmtSpan(union.start, union.end, now),
            };
        const scopeName = isPreset(time) ? inSentence(presetLabel(time.preset)) : t("这段时间");
        // 「本周（11/16 起）」；今天写「今天（11/16）」；整段的写日期区间；自定义写它的标签
        const textLine =
          isPreset(time) && open && time.preset !== "today"
            ? tf("你提到「{word}」，但范围只有{scope}（{since} 起）。", { word: mention.word, scope: scopeName, since: fmtMonthDay(range.start, now) })
            : tf("你提到「{word}」，但范围只有{scope}（{range}）。", {
                word: mention.word,
                scope: scopeName,
                range: !isPreset(time)
                  ? chipLabel(time, o)
                  : time.preset === "today"
                    ? fmtMonthDay(range.start, now)
                    : fmtDayRange(range.start, range.end, now),
              });
        out.push({
          id: `${mention.period}|${time.id}|${range.start}|${open ? "now" : range.end}`,
          text: textLine,
          fixes: [
            { label: t(INCLUDE_LABEL[mention.period]), chips: replaceTime(chips, nextChip) },
            { label: t(ONLY_LABEL[isPreset(time) ? time.preset : "custom"]), chips: [...chips] },
          ],
        });
      }
    }
  }

  // 一周的第一天问「本周」的整理类问题
  const today = startOfDay(now);
  const weekStart = weekStartOf(now, weekStartDay(o.locale));
  if (weekStart === today && REVIEW_WORDS.test(source) && !mentions.some((m) => m.period === "lastWeek")) {
    const chipIsThisWeek = !!time && time.preset === "thisWeek" && time.start == null;
    const saysThisWeek = mentions.some((m) => m.period === "thisWeek");
    if (chipIsThisWeek || (!time && saysThisWeek)) {
      const last = presetRange("lastWeek", o)!;
      const id = time?.id ?? "week";
      out.push({
        id: `weekstart|${today}|${id}`,
        text: tf("今天是{weekday}，「本周」只有今天（{date}）。", { weekday: fmtWeekday(now), date: fmtMonthDay(today, now) }),
        fixes: [
          {
            label: tf("改查上周（{range}）", { range: fmtDayRange(last.start, last.end, now) }),
            chips: replaceTime(chips, { id: `${id}+lastWeek`, kind: "time", preset: "lastWeek" }),
          },
          {
            label: t("只看本周"),
            chips: time ? [...chips] : replaceTime(chips, { id: `${id}+thisWeek`, kind: "time", preset: "thisWeek" }),
          },
        ],
      });
    }
  }
  return out;
}

/* =====================================================================
   时长（「+」菜单应用行）
   ===================================================================== */

/** 「1 小时 33 分」「50 分钟」「不到 1 分钟」（和时间线同一套写法） */
export function fmtUsage(ms: number): string {
  const total = Math.round(Math.max(0, ms) / 60_000);
  if (total < 1) return t("不到 1 分钟");
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return tf("{m} 分钟", { m });
  return m ? tf("{h} 小时 {m} 分", { h, m }) : tf("{h} 小时", { h });
}

/** 使用时长的估算（同 desktop/data/queries.ts 的 USAGE_GAP_CAP_MS）：每一帧算到同一设备的下一帧，单次最多 2 分钟 */
export const USAGE_GAP_CAP_MS = 120_000;

/** 一天的帧 → 每个应用的估算时长（按时长降序）。纯函数 */
export function appUsageFromFrames(
  frames: readonly { appId: string | null; capturedAt: number; deviceId?: string | null }[],
  now: number = Date.now(),
): { appId: string; ms: number; frames: number }[] {
  const byDevice = new Map<string, { appId: string | null; capturedAt: number }[]>();
  for (const f of frames) {
    const key = f.deviceId ?? "";
    let list = byDevice.get(key);
    if (!list) byDevice.set(key, (list = []));
    list.push(f);
  }
  const usage = new Map<string, { ms: number; frames: number }>();
  for (const list of byDevice.values()) {
    list.sort((a, b) => a.capturedAt - b.capturedAt);
    list.forEach((f, i) => {
      if (!f.appId) return;
      const next = i + 1 < list.length ? list[i + 1].capturedAt : now;
      const ms = Math.min(USAGE_GAP_CAP_MS, Math.max(0, next - f.capturedAt));
      const u = usage.get(f.appId) ?? { ms: 0, frames: 0 };
      u.ms += ms;
      u.frames += 1;
      usage.set(f.appId, u);
    });
  }
  return [...usage.entries()]
    .map(([appId, u]) => ({ appId, ...u }))
    .sort((a, b) => b.ms - a.ms || b.frames - a.frames || a.appId.localeCompare(b.appId));
}
