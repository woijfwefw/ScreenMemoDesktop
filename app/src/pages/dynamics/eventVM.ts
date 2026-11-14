/**
 * 动态页的视图模型：一条已归纳的动态 → 日记卡片 / 清单行 / 右侧详情抽屉共用的一份数据。
 *
 * - v2 结果（structured_json 带 `"v": 2`）：标题、纯文本正文、经过（steps）、涉及、记下的、敏感操作、代表截图、
 *   合并事件的原始事件（originals[]）都是现成字段，这里只换算时间、补默认值。
 * - 老格式（三小节 Markdown、手机导入的数据、`<!--sm:original-->` 分隔的合并事件）：
 *   标题 / 摘要沿用时间线右栏的那套（toDaySegment），「关键操作」→ 经过、「重点内容」→ 记下的、
 *   窗口标题 → 窗口（没有「涉及」）、合并前的原始事件按标记拆开，正文原文放在 rawMarkdown 里（详情里折叠显示）。
 * - 浏览器扩展对上的网页：老格式留在「窗口」里，v2 单独放进 pages（详情里「涉及」后面的「网页」）。
 *
 * 纯函数、不依赖 React；界面文字（类别、敏感操作类型）给的是中文原文，渲染时再过 t()。
 * 测试在 eventVM.test.ts。
 */
import type { SegmentRow } from "../../ai/segments";
import { paragraphsOf, readKeyActions, readV2, splitMergedParts, type EntityType, type KeyActionV2, type StepV2 } from "../../ai/segmentResult";
import { segmentSections, splitHeadline, toDaySegment } from "../../timeline/segmentsView";
import {
  categoryLabel,
  cleanTitles,
  clockToMs,
  describeRanges,
  evenPick,
  imageDescriptionsOf,
  parseClockRange,
  parseStructured,
  partSpanOf,
  segCategories,
  splitLeadingRange,
  stripTitleRange,
  summaryText,
  titleCounts,
  type CleanTitle,
} from "./model";

/** 经过的一步（时间是毫秒；老格式里没写时间的条目 timed = false，排在最后） */
export type StepVM = {
  start: number;
  end: number;
  timed: boolean;
  label: string;
  detail: string;
  highlight: boolean;
  /** v2：模型指的首末两帧（已换成真实帧 id） */
  frameIds: string[];
};
/** 卡片上的时间节点（v2 = 标了 highlight 的步骤；老格式 = 首末两步加均匀挑的几步） */
export type ChipVM = { at: number; label: string; stepIndex: number };
/** 敏感操作。type 是原样的键（login / download …），显示时用 keyActionLabel + t() */
export type FlagVM = { time: number; type: string; detail: string; app: string; frameId?: string };
/** 类别标签：label 是中文原文；i18n = 它来自语言无关的键，显示时要 t()（老数据的中文标签原样显示） */
export type CatVM = { label: string; i18n: boolean };
export type EntityVM = { type: EntityType; name: string; note?: string };
/** url / domain：浏览器扩展对上了网址时才有；frameIds：这一条背后的帧（判断遮挡），老的主进程不给 */
export type WindowVM = { appId: string | null; title: string; url?: string; domain?: string; frameIds?: number[] };
export type OriginalVM = {
  id?: number;
  start: number;
  end: number;
  title: string;
  narrative: string[];
  /** 从老格式转来的原始事件：原文 Markdown */
  legacyMarkdown?: string;
};

export type EventVM = {
  v: 1 | 2;
  legacy: boolean;
  title: string;
  /** 正文分段 */
  narrative: string[];
  steps: StepVM[];
  chips: ChipVM[];
  entities: EntityVM[];
  /** 只有老格式：数据库里的窗口标题（详情里叫「窗口」，代替「涉及」） */
  windows: WindowVM[];
  /**
   * 只有 v2：浏览器扩展对上了网址的网页（详情里「涉及」后面的「网页」）。和待归纳时「窗口」里的网页条目同一份数据，
   * 归纳前后长得一样；不并进模型写的「涉及」，两种来源分开
   */
  pages: WindowVM[];
  notes: string[];
  flags: FlagVM[];
  cats: CatVM[];
  /** 代表截图（帧 id），第一张是封面 */
  frames: { frameId: string; note?: string }[];
  /** 合并事件的原始事件（时间正序）；普通事件为空 */
  originals: OriginalVM[];
  /** 老格式：存着的正文（合并事件取第一个标记之前的合并总结），详情里「原始归纳」 */
  rawMarkdown?: string;
  /** 生成时的输出语言（v2） */
  lang?: string;
  /** 离开电脑（类别只有 idle / system）：默认收成一行，不占一整张卡片 */
  idle: boolean;
};

/** 第一个分句（不在半角冒号处断：14:05 不是分句点） */
const CLAUSE = /[，。；：！？]|[,;!?](?=\s|$)/;

const fin = (n: number) => Number.isFinite(n);

/* ---------------- 窗口 / 网页 ---------------- */

/** 抽屉「窗口」「网页」最多列几条（和后端每段带回的条数一致） */
export const WINDOW_LIMIT = 8;

const windowVM = (w: CleanTitle): WindowVM => ({
  appId: w.appId,
  title: w.title,
  ...(w.url ? { url: w.url, domain: w.domain } : {}),
  ...(w.frameIds?.length ? { frameIds: w.frameIds } : {}),
});

/** 一段的窗口标题（清洗、去重，网页条目带网址）：老格式的「窗口」、没有归纳正文时的「窗口」 */
export function segWindows(seg: SegmentRow, appName: (id: string | null) => string, max = WINDOW_LIMIT): WindowVM[] {
  return cleanTitles(titleCounts([seg]), appName, max).map(windowVM);
}

/** 一段里浏览器扩展对上了网址的网页（v2 的「网页」）：从全部清洗后的条目里取带网址的那部分 */
export function segPages(seg: SegmentRow, appName: (id: string | null) => string, max = WINDOW_LIMIT): WindowVM[] {
  return cleanTitles(titleCounts([seg]), appName, Infinity)
    .filter((w) => w.url)
    .slice(0, max)
    .map(windowVM);
}

/* ---------------- v2 ---------------- */

const stepVM = (s: StepV2): StepVM => ({
  start: s.start_ms,
  end: fin(s.end_ms) ? s.end_ms : s.start_ms,
  timed: fin(s.start_ms),
  label: s.label,
  detail: s.detail,
  highlight: s.highlight,
  frameIds: [s.from_frame, s.to_frame].filter((x): x is string => !!x),
});

function flagVM(a: KeyActionV2, anchor: number): FlagVM {
  let time = a.ref_ms ?? NaN;
  if (!fin(time) && a.ref_time) {
    const m = /\d{1,2}:\d{2}(?::\d{2})?/.exec(a.ref_time);
    if (m) time = clockToMs(m[0], anchor);
  }
  return { time, type: a.type, detail: a.detail, app: a.app, ...(a.ref_image ? { frameId: a.ref_image } : {}) };
}

/** 敏感操作按时间排（没有时间的放最后，保持原顺序） */
const byTime = (a: FlagVM, b: FlagVM) => (fin(a.time) ? (fin(b.time) ? a.time - b.time : -1) : fin(b.time) ? 1 : 0);

function cats(list: readonly string[]): CatVM[] {
  const out: CatVM[] = [];
  for (const raw of list) {
    const { key, label } = categoryLabel(raw);
    const i18n = !!key && raw.trim().toLowerCase() === key;
    if (label && !out.some((c) => c.label === label)) out.push({ label, i18n });
  }
  return out;
}

function fromV2(seg: SegmentRow, r: NonNullable<ReturnType<typeof readV2>>, appName: (id: string | null) => string): EventVM {
  const narrative = paragraphsOf(r.overall_summary);
  const title = r.title || splitHeadline(narrative[0] ?? "")[0];
  const steps = r.steps.map(stepVM);
  const chips = steps.flatMap((s, i) => (s.highlight && s.timed ? [{ at: s.start, label: s.label, stepIndex: i }] : []));
  const originals = (r.originals ?? [])
    .map((o): OriginalVM => {
      const legacy = o.legacy_markdown ? segmentSections(o.legacy_markdown) : null;
      const span = legacy ? partSpanOf(legacy.keyActions) : null;
      return {
        ...(o.id != null ? { id: o.id } : {}),
        start: fin(o.start_ms) ? o.start_ms : span ? clockToMs(span.from, seg.startTime) : NaN,
        end: fin(o.end_ms) ? o.end_ms : span ? clockToMs(span.to, seg.startTime, true) : NaN,
        title: o.title || (legacy ? splitHeadline(stripTitleRange(legacy.lead))[0] : ""),
        narrative: o.overall_summary ? paragraphsOf(o.overall_summary) : legacy?.lead ? [stripTitleRange(legacy.lead)] : [],
        ...(o.legacy_markdown ? { legacyMarkdown: o.legacy_markdown } : {}),
      };
    })
    .sort((a, b) => (fin(a.start) && fin(b.start) ? a.start - b.start : 0));
  return {
    v: 2,
    legacy: false,
    title,
    narrative,
    steps,
    chips,
    entities: r.entities,
    windows: [],
    pages: segPages(seg, appName),
    notes: r.notes,
    flags: r.key_actions.map((a) => flagVM(a, seg.startTime)).sort(byTime),
    cats: cats(r.categories),
    frames: r.frames.map((f) => ({ frameId: f.frame, ...(f.note ? { note: f.note } : {}) })),
    originals,
    lang: r.lang,
    idle: r.categories.includes("idle") && r.categories.every((c) => c === "idle" || c === "system"),
  };
}

/* ---------------- 老格式 ---------------- */

/**
 * 「## 关键操作」的条目 → 经过：开头的时间 / 时间区间换成毫秒（没写结束就到下一条的开始、最后一条到段末），
 * 文字在第一个分句处切成 label / detail。没写时间的条目排在最后（untimed）。
 */
export function legacySteps(items: readonly string[], anchor: number, segEnd: number): StepVM[] {
  const parsed = items.map((item) => {
    const r = parseClockRange(item);
    const { text } = splitLeadingRange(item);
    const body = (r ? text : item).trim();
    const cut = body.search(CLAUSE);
    const label = (cut > 0 ? body.slice(0, cut) : body).trim();
    const detail = cut > 0 ? body.slice(cut + 1).trim() : "";
    const start = r ? clockToMs(r.start, anchor) : NaN;
    const end = r?.end ? clockToMs(r.end, anchor, true) : NaN;
    return { start, end, label: label || body, detail };
  });
  const timed = parsed.filter((p) => fin(p.start));
  const out: StepVM[] = timed.map((p, i) => ({
    start: p.start,
    end: fin(p.end) && p.end >= p.start ? p.end : fin(timed[i + 1]?.start) ? Math.max(p.start, timed[i + 1].start) : Math.max(p.start, segEnd),
    timed: true,
    label: p.label,
    detail: p.detail,
    highlight: false,
    frameIds: [],
  }));
  for (const p of parsed) if (!fin(p.start)) out.push({ start: NaN, end: NaN, timed: false, label: p.label, detail: p.detail, highlight: false, frameIds: [] });
  return out;
}

/** 老格式没有「关键节点」：首末两步加均匀挑的两步（卡片上最多两排，放不下的折成「+N 个节点」） */
function legacyChips(steps: readonly StepVM[]): ChipVM[] {
  const idx = steps.flatMap((s, i) => (s.timed ? [i] : []));
  return evenPick(idx, 4).map((i) => ({ at: steps[i].start, label: steps[i].label, stepIndex: i }));
}

/** 代表截图：最长的三段逐图描述各取中间一张（最长的当封面）；没有描述时取 1/6、1/2、5/6 处的样本 */
function legacyFrames(seg: SegmentRow, structured: ReturnType<typeof parseStructured>): EventVM["frames"] {
  const d = describeRanges(seg.samples, imageDescriptionsOf(structured));
  if (d.ranges.length) {
    const picked = [...d.ranges]
      .sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from)
      .slice(0, 3)
      .map((r) => d.ordered[Math.floor((r.from + r.to) / 2) - 1])
      .filter(Boolean);
    const ids = [...new Set(picked.map((f) => String(f.id)))];
    if (ids.length) return ids.map((frameId) => ({ frameId }));
  }
  const n = d.ordered.length;
  if (!n) return [];
  const ids = [...new Set([1 / 6, 1 / 2, 5 / 6].map((p) => String(d.ordered[Math.min(n - 1, Math.floor(n * p))].id)))];
  // 封面放中间那张：一段的「主体」通常在中间
  return (ids.length === 3 ? [ids[1], ids[0], ids[2]] : ids).map((frameId) => ({ frameId }));
}

function fromLegacy(seg: SegmentRow, appName: (id: string | null) => string): EventVM | null {
  const ds = toDaySegment(seg);
  if (!ds) return null;
  const structured = parseStructured(seg.result?.structuredJson);
  const parts = splitMergedParts(summaryText(seg, structured));
  const md = parts[0] ?? "";
  const sec = segmentSections(md);
  const lead = stripTitleRange(sec.lead).trim();
  const title = stripTitleRange(ds.title);
  // 正文不能只是把标题再说一遍：和标题一样的整段不要；以标题开头的只留后面的部分；都不行就退到开场白 / 主要活动
  const norm = (x: string) => x.replace(/[。！？.!?\s]+$/u, "").replace(/\s+/g, " ").trim();
  const minusTitle = (x: string) => {
    const t = x.trim();
    if (!t || norm(t) === norm(title)) return "";
    if (title && t.startsWith(title)) return t.slice(title.length).replace(/^[\s，,;；：:。.!！?？]+/u, "").trim();
    return t;
  };
  const summary = minusTitle(ds.summary);
  const leadRest = minusTitle(lead);
  const narrative = summary
    ? [summary]
    : leadRest
      ? [leadRest]
      : sec.activities.length
        ? [sec.activities.join("；")]
        : [];
  const steps = legacySteps(sec.keyActions, seg.startTime, seg.endTime);
  const originals = parts.slice(1).map((part): OriginalVM => {
    const s = segmentSections(part);
    const span = partSpanOf(s.keyActions);
    const l = stripTitleRange(s.lead).trim();
    return {
      start: span ? clockToMs(span.from, seg.startTime) : NaN,
      end: span ? clockToMs(span.to, seg.startTime, true) : NaN,
      title: l ? splitHeadline(l)[0] : s.keyActions[0] ? splitLeadingRange(s.keyActions[0]).text : "",
      narrative: l ? [l] : [],
      legacyMarkdown: part,
    };
  });
  return {
    v: 1,
    legacy: true,
    title,
    narrative,
    steps,
    chips: legacyChips(steps),
    entities: [],
    // 网页条目留在「窗口」里（和待归纳时一样），不另列「网页」
    windows: segWindows(seg, appName),
    pages: [],
    notes: sec.highlights,
    flags: readKeyActions(structured?.key_actions).map((a) => flagVM(a, seg.startTime)).sort(byTime),
    cats: cats(segCategories(seg, structured)),
    frames: legacyFrames(seg, structured),
    originals,
    rawMarkdown: md,
    idle: false,
  };
}

/* ---------------- 入口 + 缓存 ---------------- */

/** 已归纳（completed 且有正文）的段 → 视图模型；待归纳 / 失败 / 空摘要返回 null（各自的状态行不需要它） */
export function toEventVM(seg: SegmentRow, appName: (id: string | null) => string): EventVM | null {
  if (seg.status !== "completed" || !seg.result) return null;
  const v2 = readV2(seg.result.structuredJson);
  if (v2 && (v2.title || v2.overall_summary)) return fromV2(seg, v2, appName);
  return fromLegacy(seg, appName);
}

/**
 * 按段对象缓存：轮询结果做了结构共享（没变的段沿用旧对象），卡片、清单行、详情抽屉、分布条提示共用一份，
 * 只有内容真的变了的段才重新解析。appName 变了（图标 / 名字刚加载到）才重算窗口标题。
 */
const CACHE = new WeakMap<SegmentRow, { appName: (id: string | null) => string; vm: EventVM | null }>();
export function eventVMOf(seg: SegmentRow, appName: (id: string | null) => string): EventVM | null {
  const hit = CACHE.get(seg);
  if (hit && hit.appName === appName) return hit.vm;
  const vm = toEventVM(seg, appName);
  CACHE.set(seg, { appName, vm });
  return vm;
}

/**
 * 一步覆盖的样本（时间正序）。v2 的步骤 end = 下一步第一张图的时间，所以是 start ≤ 拍摄时间 < end（下一步的第一张不算这一步的）；
 * 老格式的步骤 end 来自写着的时刻（取到那一分钟 / 秒的末尾），包含 end。没有时间的步骤没有截图。
 */
export function stepFrames<T extends { capturedAt: number }>(step: Pick<StepVM, "start" | "end" | "timed" | "frameIds">, ordered: readonly T[]): T[] {
  if (!step.timed) return [];
  const exclusive = step.frameIds.length > 0;
  return ordered.filter((f) => f.capturedAt >= step.start && (exclusive ? f.capturedAt < step.end || f.capturedAt === step.start : f.capturedAt <= step.end));
}

/** 一段时间里有哪些敏感操作（经过里给步骤挂 ⛉ 标签用） */
export function flagsIn(flags: readonly FlagVM[], start: number, end: number): FlagVM[] {
  if (!fin(start)) return [];
  return flags.filter((f) => fin(f.time) && f.time >= start && f.time <= end);
}
