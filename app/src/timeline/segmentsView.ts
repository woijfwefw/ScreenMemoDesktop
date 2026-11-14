/**
 * 把动态（day_segments 的 SegmentRow）压成时间线右栏 / 小时标题要用的一行「标题 + 摘要」。
 *
 * 归纳提示词要求 overall_summary 是：一段无标题的简短总结 + 「## 关键操作 / ## 主要活动 /
 * ## 重点内容」三小节。右栏只有一行标题、两行摘要的位置，所以：
 *   标题 = 开头那段话的第一句（去 Markdown，在 。！？.!? 处断开，最长 40 字）
 *   摘要 = 那段话剩下的部分（可能为空）
 * 模型没写开头那段时依次退到：类别标签「办公 · 聊天」，再退到正文里第一段能用的文字。
 * 合并过的动态正文里带着原始事件（<!--sm:original--> 分隔），只取最前面的合并总结。
 *
 * v2 结果（structured_json 带 `"v": 2`）自带一行标题和纯文本正文：标题直接用，摘要取正文第一段，
 * 上面这套从 Markdown 里猜标题的办法只给老格式（以及手机导入的老数据）用。
 */
import { paragraphsOf, splitMergedParts } from "../ai/segmentResult";
import type { SegmentRow } from "../ai/segments";
import { hourStartMs } from "./bins";

export type DaySegment = {
  id: number;
  startTime: number;
  endTime: number;
  title: string;
  summary: string;
  appIds: string[];
};

/** 标题最长字数（按码点计，emoji / 生僻字不会被劈开） */
export const TITLE_MAX = 40;
/** 「进行中」：最新一条动态在这么久之内结束过，就认为那件事还在继续 */
export const LIVE_WINDOW_MS = 15 * 60_000;

const SECTION_NAMES = new Set(["关键操作", "主要活动", "重点内容"]);
/** 「一、关键操作」「关键操作（3 条）」也认作那个小节，统一成规范名 */
const canonicalHeading = (text: string) => {
  for (const n of SECTION_NAMES) if (text.includes(n) && text.length <= n.length + 8) return n;
  return text;
};
/** 这类标题只是「总结」的意思，跳过它继续找下面那段话 */
const GENERIC_HEADING = /^(总体|整体|时间段|时段|本段|内容)?(概述|总结|摘要|概要|小结|总览|概况)$/;
const TIME_ONLY = /^[\d\s:：\-–—~～至到年月日号.\/]+$/;

const isNullish = (s: string | null | undefined) => {
  const t = s?.trim();
  return !t || t.toLowerCase() === "null";
};

function parseStructured(json: string | null): { v?: unknown; title?: unknown; overall_summary?: unknown; categories?: unknown } | null {
  if (isNullish(json)) return null;
  try {
    const v = JSON.parse(json!);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/* ---------------- Markdown → 纯文本 ---------------- */

/** 去掉行内 Markdown，保留文字（链接留文字、代码留内容、强调去符号） */
export function stripInlineMarkdown(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/\*\*(?!\s)(.+?)\*\*/g, "$1")
    // __x__ 只在词边界处算强调：__init__.py 这种文件名不能被吃掉下划线
    .replace(/(^|[^\w])__(?!\s)(.+?)__(?=[\s，。！？；：、）)」』,;:!?]|$)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)\*(?!\w)/g, "$1$2")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;

/** 段内换行拼回一行：中文之间不加空格，西文之间补一个空格 */
function joinLines(lines: string[]): string {
  let out = "";
  for (const l of lines) {
    if (!l) continue;
    if (!out) out = l;
    else out += CJK.test(out.slice(-1)) || CJK.test(l.charAt(0)) ? l : ` ${l}`;
  }
  return out;
}

type Block = { kind: "heading"; text: string } | { kind: "para"; lines: string[]; list: boolean };

const HR = /^(?:-{3,}|\*{3,}|_{3,})$/;
const HEADING = /^#{1,6}\s+(.*?)\s*#*$/;
const LIST_ITEM = /^(?:[-*+•]|\d{1,2}[.)、])\s+(.*)$/;
/** 「**主要活动**」「主要活动：」单独一行，也当成小节标题 */
const PSEUDO_HEADING = /^(?:\*\*([^*]+?)\*\*|([^\s:：]{2,8}))\s*[:：]?$/;
/** 关键操作的条目以时间区间开头（"14:05:12-14:20:30：…"），当摘要时去掉 */
export const LEADING_RANGE = /^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[-–—~～至到]\s*\d{1,2}:\d{2}(?::\d{2})?)?\s*[:：]?\s*/;

/**
 * 标题、开场白开头的机器时间区间：「14:29:51–15:18:10 期间，…」。
 * 「内」只在后面跟着标点 / 空白时才吃掉（「14:29–14:31 内容…」不动）。
 */
const TITLE_RANGE =
  /^\s*\d{1,2}:\d{2}(?::\d{2})?\s*[-–—~～至到]\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:期间|之间|这段时间|内(?=[\s，,:：]|$))?\s*[，,:：]?\s*/;

/** 去掉开头的时间区间（行上已经有时间列）；去完什么都不剩就原样返回 */
export function stripTitleRange(s: string): string {
  const m = TITLE_RANGE.exec(s);
  if (!m) return s;
  const rest = s.slice(m[0].length).trim();
  return rest ? rest : s;
}

function toBlocks(md: string): Block[] {
  const out: Block[] = [];
  let cur: string[] = [];
  let list = false;
  let fence = false;
  const flush = () => {
    if (cur.length) out.push({ kind: "para", lines: cur, list });
    cur = [];
    list = false;
  };
  for (const raw of md.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    // 提示词禁止代码块；万一出现，整块跳过，别把代码当标题
    if (line.startsWith("```")) {
      flush();
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (!line || HR.test(line) || /^<!--[\s\S]*-->$/.test(line)) {
      flush();
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      out.push({ kind: "heading", text: canonicalHeading(stripInlineMarkdown(h[1]).replace(/[:：]$/, "").trim()) });
      continue;
    }
    const ph = PSEUDO_HEADING.exec(line);
    const phText = ph ? canonicalHeading((ph[1] ?? ph[2]).trim()) : "";
    if (ph && (SECTION_NAMES.has(phText) || (ph[1] && GENERIC_HEADING.test(phText)))) {
      flush();
      out.push({ kind: "heading", text: phText });
      continue;
    }
    const li = LIST_ITEM.exec(line);
    if (li) {
      if (cur.length && !list) flush();
      list = true;
      cur.push(li[1]);
      continue;
    }
    if (list) {
      // 缩进的续行接在上一条后面，顶格的普通文字另起一段
      if (/^\s/.test(raw) && cur.length) {
        cur[cur.length - 1] += ` ${line}`;
        continue;
      }
      flush();
    }
    cur.push(line.replace(/^>\s?/, ""));
  }
  flush();
  return out;
}

const paraText = (b: Extract<Block, { kind: "para" }>) =>
  b.list
    ? b.lines.map((l) => stripInlineMarkdown(l).replace(LEADING_RANGE, "")).filter(Boolean).join("；")
    : joinLines(b.lines.map(stripInlineMarkdown));

/** 开头那段无标题的话；遇到三小节之一还没找到就算没有。非通用标题会作为候选标题一起返回。 */
function opening(md: string): { heading: string | null; text: string } | null {
  let heading: string | null = null;
  for (const b of toBlocks(md)) {
    if (b.kind === "heading") {
      if (SECTION_NAMES.has(b.text)) return heading ? { heading, text: "" } : null;
      // 「## 14:05 – 14:32」这种只写时间的标题也没信息量
      if (b.text && !heading && !GENERIC_HEADING.test(b.text) && !TIME_ONLY.test(b.text)) heading = b.text;
      continue;
    }
    const text = paraText(b);
    if (text) return { heading, text };
  }
  return heading ? { heading, text: "" } : null;
}

/** 某个小节的全部要点（去掉时间区间前缀与句末标点；keepRange = 保留开头的时间区间，动态页要拆出来单独显示） */
function sectionItems(md: string, name: string, keepRange = false): string[] {
  const blocks = toBlocks(md);
  const i = blocks.findIndex((b) => b.kind === "heading" && b.text === name);
  if (i < 0) return [];
  const items: string[] = [];
  for (const b of blocks.slice(i + 1)) {
    if (b.kind === "heading") break;
    for (const l of b.list ? b.lines : [joinLines(b.lines)]) {
      const plain = stripInlineMarkdown(l);
      const t = (keepRange ? plain : plain.replace(LEADING_RANGE, "")).replace(/[。；;]+$/, "");
      if (t) items.push(t);
    }
  }
  return items;
}

/** 三小节里最像「在做什么」的要点：主要活动 › 重点内容 › 关键操作 */
const bodyItems = (md: string) =>
  [sectionItems(md, "主要活动"), sectionItems(md, "重点内容"), sectionItems(md, "关键操作")].find((x) => x.length) ?? [];

/** 正文里第一段能读的文字（跳过所有标题） */
function firstText(md: string): string {
  for (const b of toBlocks(md)) if (b.kind === "para") {
    const t = paraText(b);
    if (t) return t;
  }
  return "";
}

/* ---------------- 标题 / 摘要切分 ---------------- */

/** 「该时间段内，」「总结：」这类开场白对一行标题没有信息量 */
const LEAD_LABEL = /^(?:总体概述|整体总结|概述|总结|摘要|概要|小结|总览)\s*[:：]\s*/;
// 结尾必须是标点或紧跟「用户」：「本时段内容主要是…」里的「内」不能被当成「时段内」吃掉
const LEAD_FILLER = /^(?:在)?(?:该|这|此|本)(?:一)?(?:个)?(?:时间段|时段|段时间|时间内|期间)(?:内|里|中)?(?:\s*[，,：:]\s*|(?=用户))/;
/** 主语「用户」省掉，标题读起来像 "在 VS Code 中修改 App.tsx"；只在后面跟着动作/状语时才省，「用户界面」不动 */
const LEAD_SUBJECT = /^用户(?:主要|正在|一直|持续|先后|首先)?(?=在|于|使用|通过|打开|浏览|查看|观看|阅读|编辑|编写|处理|与|和|跟|同|继续|集中|对|把|将|向|从|围绕|进行|完成|学习|研究|讨论|修改|调试|配置|安装|下载|搜索|回复|整理|撰写|开发|测试|参加|参与)/;

const SENTENCE_END = new Set(["。", "！", "？"]);
const ASCII_END = new Set([".", "!", "?"]);
const CLOSERS = new Set(["”", "’", "」", "』", "）", ")", '"', "'"]);
const CLAUSE_BREAK = new Set(["，", ",", "；", ";", "：", ":"]);
const TRAILING_PUNCT = /[。！？.!?，,；;：:、\s]+$/;

export function cleanLead(text: string): string {
  let t = text.trim();
  for (let k = 0; k < 3; k++) {
    const next = t.replace(LEAD_LABEL, "").replace(LEAD_FILLER, "").replace(LEAD_SUBJECT, "");
    if (next === t) break;
    t = next.trim();
  }
  return t;
}

/**
 * 显示宽度：中文 / 全角记 1，半角记 ½。「40 字」按中文字宽算——
 * 按码点数的话，一句夹着 "VS Code / App.tsx / theme.css" 的话很容易被半路截断。
 */
const widthOf = (c: string) => (CJK.test(c) || c.length > 1 ? 1 : 0.5);

/** 一段话 → [标题, 摘要]：标题是第一句（≤ 40 字宽），摘要是剩下的 */
export function splitHeadline(paragraph: string): [string, string] {
  const chars = Array.from(cleanLead(paragraph));
  let end = -1;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const next = chars[i + 1];
    // 半角 . ! ? 只有后面是空白/结尾/中文时才算句末：App.tsx、v1.2、node.js 不能断
    if (SENTENCE_END.has(c) || (ASCII_END.has(c) && (next === undefined || /\s/.test(next) || CJK.test(next)))) {
      end = i;
      while (
        end + 1 < chars.length &&
        (CLOSERS.has(chars[end + 1]) || SENTENCE_END.has(chars[end + 1]) || ASCII_END.has(chars[end + 1]))
      )
        end++;
      break;
    }
  }
  const sentenceLen = end < 0 ? chars.length : end + 1;
  // widthBefore[i] = chars[0..i) 的显示宽度
  const widthBefore = [0];
  for (const c of chars) widthBefore.push(widthBefore[widthBefore.length - 1] + widthOf(c));
  let titleChars: string[];
  let rest: string[];
  if (widthBefore[sentenceLen] <= TITLE_MAX) {
    titleChars = chars.slice(0, sentenceLen);
    rest = chars.slice(sentenceLen);
  } else {
    // 第一句太长：在 40 字宽以内最后一个逗号/分号处断开，摘要接着往下读；没有就硬截断加省略号
    let cut = -1;
    for (let i = sentenceLen - 1; i >= 1; i--) {
      if (widthBefore[i] > TITLE_MAX || widthBefore[i] < 6) continue;
      // 14:05、1,000 里的半角冒号/逗号不是断句点
      const digitsAround = /\d/.test(chars[i - 1] ?? "") && /\d/.test(chars[i + 1] ?? "");
      if (CLAUSE_BREAK.has(chars[i]) && !((chars[i] === ":" || chars[i] === ",") && digitsAround)) {
        cut = i;
        break;
      }
    }
    if (cut > 0) {
      titleChars = chars.slice(0, cut);
      rest = chars.slice(cut + 1);
    } else {
      let n = 0;
      while (n < chars.length && widthBefore[n + 1] <= TITLE_MAX - 1) n++;
      titleChars = [...chars.slice(0, n), "…"];
      rest = chars.slice(n);
    }
  }
  const title = titleChars.join("").replace(TRAILING_PUNCT, "").trim();
  const summary = rest.join("").replace(/\s+/g, " ").trim();
  return [title, summary];
}

/* ---------------- SegmentRow → DaySegment ---------------- */

function categoriesOf(seg: SegmentRow, structured: ReturnType<typeof parseStructured>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (Array.isArray(v)) v.forEach((x) => typeof x === "string" && x.trim() && out.push(x.trim()));
  };
  push(structured?.categories);
  if (!out.length && !isNullish(seg.result?.categories)) {
    try {
      push(JSON.parse(seg.result!.categories!));
    } catch {
      // 老数据可能是逗号分隔的纯文本
      push(seg.result!.categories!.split(/[,，、]/));
    }
  }
  return [...new Set(out)];
}

/** 采样帧里出现的应用，按出现次数降序 */
function appIdsOf(seg: SegmentRow): string[] {
  const m = new Map<string, number>();
  for (const f of seg.samples ?? []) if (f.appId) m.set(f.appId, (m.get(f.appId) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/**
 * 已完成的动态 → 标题 + 摘要。失败 / 待归纳 / 没有正文的返回 null（右栏不显示它们）。
 */
export function toDaySegment(seg: SegmentRow): DaySegment | null {
  if (seg.status !== "completed" || !seg.result) return null;
  const structured = parseStructured(seg.result.structuredJson);
  // v2：模型自己写的一行标题就是标题，摘要 = 正文第一段（右栏只有两行的位置）
  if (structured?.v === 2 && typeof structured.title === "string" && !isNullish(structured.title)) {
    const body = typeof structured.overall_summary === "string" && !isNullish(structured.overall_summary) ? structured.overall_summary : "";
    return {
      id: seg.id,
      startTime: seg.startTime,
      endTime: seg.endTime,
      title: structured.title.replace(/\s+/g, " ").trim(),
      summary: paragraphsOf(body)[0] ?? "",
      appIds: appIdsOf(seg),
    };
  }
  const outputText = isNullish(seg.result.outputText) ? "" : seg.result.outputText!;
  const fromStructured = typeof structured?.overall_summary === "string" ? structured.overall_summary : "";
  const overall = splitMergedParts(isNullish(fromStructured) ? outputText : fromStructured)[0] ?? "";

  // 正文完全为空（历史坏数据，动态页把它当失败）：不显示
  if (!overall.trim()) return null;

  let title = "";
  let summary = "";
  const lead = opening(overall);
  if (lead?.heading) {
    // 模型自己写了个具体的大标题（"# 重构时间线界面"）：它就是最好的标题，开头那段整段当摘要
    title = lead.heading;
    summary = lead.text ? cleanLead(lead.text) : bodyItems(overall).slice(0, 2).join("；");
  } else if (lead?.text) {
    [title, summary] = splitHeadline(lead.text);
  }
  if (!title) {
    const items = bodyItems(overall);
    const cats = categoriesOf(seg, structured);
    if (cats.length) {
      title = cats.slice(0, 3).join(" · ");
      summary = items.slice(0, 2).join("；") || firstText(overall);
    } else if (items.length) {
      // 没有类别：第一条要点当标题，后两条当摘要
      const [t, more] = splitHeadline(items[0]);
      title = t;
      summary = [more, ...items.slice(1, 3)].filter(Boolean).join("；");
    } else {
      const text = firstText(overall) || firstText(splitMergedParts(outputText)[0] ?? "");
      if (text) [title, summary] = splitHeadline(text);
    }
  }
  if (!title) return null;
  return {
    id: seg.id,
    startTime: seg.startTime,
    endTime: seg.endTime,
    title,
    summary,
    appIds: appIdsOf(seg),
  };
}

/** 和 [hour, hour+1) 重叠最多的那条动态（并列取列表里靠前的，即更新的那条） */
export function segmentForHour(segs: DaySegment[], hour: number, dayStart: number): DaySegment | null {
  const a = hourStartMs(dayStart, hour);
  const b = hourStartMs(dayStart, hour + 1);
  let best: DaySegment | null = null;
  let bestOverlap = 0;
  for (const s of segs) {
    const overlap = Math.min(b, s.endTime) - Math.max(a, s.startTime);
    if (overlap > bestOverlap) {
      best = s;
      bestOverlap = overlap;
    }
  }
  return best;
}

/** 「进行中」只给今天最新的那一条：它在 15 分钟内还有截图归进去 */
export function liveSegmentId(segs: DaySegment[], isToday: boolean, now: number): number | null {
  if (!isToday || !segs.length) return null;
  const newest = segs.reduce((a, b) => (b.startTime > a.startTime ? b : a));
  return now - newest.endTime < LIVE_WINDOW_MS ? newest.id : null;
}

/* ---------------- 动态页展开面板：三小节 ---------------- */

export type SegmentSections = {
  /** 开头那段无标题的话（去 Markdown） */
  lead: string;
  /** 关键操作：保留开头的时间区间（"14:05:12-14:20:30：…"），由动态页拆成等宽的时间 + 文字 */
  keyActions: string[];
  activities: string[];
  highlights: string[];
};

/** 一段归纳正文（合并事件请先用 splitMergedParts 取出要看的那一部分）→ 开头一段 + 三小节要点 */
export function segmentSections(md: string): SegmentSections {
  return {
    lead: opening(md)?.text ?? "",
    keyActions: sectionItems(md, "关键操作", true),
    activities: sectionItems(md, "主要活动"),
    highlights: sectionItems(md, "重点内容"),
  };
}
