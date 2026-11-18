/**
 * D03 · 正文里的裸时间（规格 §3.4「裸时间」）：remark 插件，把带时刻的写法标成候选节点 bareTime → <sm-when>，
 * 由 BareTime 组件（TimeChip.tsx）按这一轮的查询窗口决定要不要变成点状下划线的链接（点了去时间线那一刻，悬停时时间带画出这一段）。
 *
 * 只认带时刻的（纯日期「11/09」「11/09–11/15」不认）：
 *   HH:MM(:SS)?                          14:55、1:05 PM
 *   HH:MM(:SS)?–HH:MM(:SS)?              14:55–15:00
 *   DATE HH:MM(:SS)?                     11/14 17:25、Nov 14 17:25
 *   DATE HH:MM(:SS)?–(DATE )?HH:MM(:SS)? 11/10 13:55:53–11/14 23:20:08（起点也可能带秒；跨天的整段一个节点）
 * 前后要有边界：不认 v1.13:05、13:05pm2、1.13:05 这类（前面紧跟拉丁 / 希腊 / 西里尔字母、数字、「. : / -」，后面紧跟这些字母 / 数字 /
 * 「:数字」都不算）；汉字等不用空格分词的文字可以紧贴（「在14:55打开」「14:55–15:00之间」「11月14日17:25」）。
 * 跳过：代码、行内代码、公式、HTML、链接、图片、标题、GFM 表头那一行、时间列表已经拿走的时间（timeSlot 节点没有文字）。
 * remarkEvidence 会把「17:25 [frame:…]」的时间粘进 evNowrap 容器：容器里面也找。
 *
 * 节点：{ type: "bareTime", children: [原文], data: { hName: "sm-when", hProperties: { dataText, dataDate?, dataStart,
 * dataEnd?, dataEndDate?, dataCtxDate? } } }。dataCtxDate = 同一段（段落 / 表格格子）里前面最近的显式日期（含纯日期），
 * 自己写了日期的不带。插件不知道窗口和年份：认哪一天、链不链接都在组件里（parseAnswerDate + turn.window）。
 *
 * 排在 remarkEvidence、remarkTimeList 之后。
 */
import { CLOCK, DATE, DATE_CLOCK_SEP, DATE_EN, RANGE_SEP, WEEKDAY, WORD_CHARS } from "./timeSyntax";

export const WHEN_TAG = "sm-when";

export type BareTimeNode = {
  type: "bareTime";
  text: string;
  date?: string;
  start: string;
  end?: string;
  endDate?: string;
  ctxDate?: string;
  children: AnyNode[];
  data: { hName: string; hProperties: Record<string, string> };
};

type AnyNode = { type: string; value?: string; children?: AnyNode[]; data?: any; [key: string]: unknown };

/**
 * 前面不能紧跟：拉丁 / 希腊 / 西里尔字母、数字、. : / - –（WORD_CHARS）。汉字、假名、韩文可以紧贴：中文回答常写「在14:55打开了微信」
 * 「14:55–15:00之间」「从11/10 13:55到11/14 23:20」，用 \p{L} 会把这些整个漏掉、或把时段切成半截
 */
const LEFT = String.raw`(?<![${WORD_CHARS}.:：/\-–])`;
/** 后面不能紧跟：字母、数字（同上，只认空格分词的文字）、「:数字」「.数字」 */
const RIGHT = String.raw`(?![${WORD_CHARS}]|[:：.]\d)`;
const STAMP = (n: string) => String.raw`(?:(?<${n}Date>${DATE})${WEEKDAY}${DATE_CLOCK_SEP})?(?<${n}>${CLOCK})`;
const BARE = new RegExp(String.raw`${LEFT}${STAMP("start")}(?:${RANGE_SEP}${STAMP("end")})?${RIGHT}`, "gu");
/** 纯日期（记作这一段里「前面最近的显式日期」）：「11.1」这种点写法和小数分不开，这里不算 */
const PLAIN_DATE = new RegExp(String.raw`${LEFT}(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}/\d{1,2}|\d{1,2}月\d{1,2}日|${DATE_EN})${RIGHT}`, "gu");

const norm = (value: string) => value.replace(/：/g, ":").replace(/\s+/g, " ").trim();

export type BareMatch = { index: number; text: string; date?: string; start: string; end?: string; endDate?: string };

/** 一段文字里的裸时间（导出给单测） */
export function findBareTimes(text: string): BareMatch[] {
  const out: BareMatch[] = [];
  BARE.lastIndex = 0;
  for (let m = BARE.exec(text); m; m = BARE.exec(text)) {
    const g = m.groups ?? {};
    out.push({
      index: m.index,
      text: m[0],
      ...(g.startDate ? { date: norm(g.startDate) } : {}),
      start: norm(g.start),
      ...(g.end ? { end: norm(g.end) } : {}),
      ...(g.endDate ? { endDate: norm(g.endDate) } : {}),
    });
  }
  return out;
}

/** 文字里的显式日期（纯日期和带时刻的都算），按位置 */
function datesIn(text: string): { index: number; date: string }[] {
  const out: { index: number; date: string }[] = [];
  PLAIN_DATE.lastIndex = 0;
  for (let m = PLAIN_DATE.exec(text); m; m = PLAIN_DATE.exec(text)) out.push({ index: m.index, date: norm(m[0]) });
  return out;
}

function bareNode(match: BareMatch, ctxDate: string | null): BareTimeNode {
  const ctx = !match.date && ctxDate ? ctxDate : undefined;
  return {
    type: "bareTime",
    text: match.text,
    ...(match.date ? { date: match.date } : {}),
    start: match.start,
    ...(match.end ? { end: match.end } : {}),
    ...(match.endDate ? { endDate: match.endDate } : {}),
    ...(ctx ? { ctxDate: ctx } : {}),
    children: [{ type: "text", value: match.text }],
    data: {
      hName: WHEN_TAG,
      hProperties: {
        dataText: match.text,
        ...(match.date ? { dataDate: match.date } : {}),
        dataStart: match.start,
        ...(match.end ? { dataEnd: match.end } : {}),
        ...(match.endDate ? { dataEndDate: match.endDate } : {}),
        ...(ctx ? { dataCtxDate: ctx } : {}),
      },
    },
  };
}

/** 这些节点里的文字不认（同 remarkEvidence 的 SKIP，再加标题、已经是裸时间的） */
const SKIP = new Set(["code", "inlineCode", "math", "inlineMath", "html", "link", "linkReference", "image", "imageReference", "definition", "yaml", "heading", "bareTime"]);
/** 「一段」：前面最近的显式日期在这些节点里各算各的 */
const SCOPE = new Set(["paragraph", "tableCell", "heading"]);

type Scope = { lastDate: string | null };

function transform(parent: AnyNode, scope: Scope) {
  const kids = parent.children;
  if (!Array.isArray(kids)) return;
  const next: AnyNode[] = [];
  let changed = false;
  for (const child of kids) {
    if (child.type === "text" && typeof child.value === "string") {
      const text = child.value;
      const matches = findBareTimes(text);
      const dates = datesIn(text);
      if (matches.length === 0) {
        if (dates.length) scope.lastDate = dates[dates.length - 1].date;
        next.push(child);
        continue;
      }
      changed = true;
      let last = 0;
      for (const match of matches) {
        // 这个裸时间之前出现的日期（纯日期也算）
        for (const d of dates) if (d.index < match.index && d.index >= last) scope.lastDate = d.date;
        if (match.index > last) next.push({ type: "text", value: text.slice(last, match.index) });
        next.push(bareNode(match, scope.lastDate) as unknown as AnyNode);
        if (match.endDate) scope.lastDate = match.endDate;
        else if (match.date) scope.lastDate = match.date;
        last = match.index + match.text.length;
      }
      for (const d of dates) if (d.index >= last) scope.lastDate = d.date;
      if (last < text.length) next.push({ type: "text", value: text.slice(last) });
      continue;
    }
    if (!SKIP.has(child.type)) visit(child, scope);
    next.push(child);
  }
  if (changed) parent.children = next;
}

function visit(node: AnyNode, scope: Scope) {
  if (SKIP.has(node.type)) return;
  if (node.type === "table") {
    // GFM 表头那一行不认
    (node.children ?? []).forEach((row, i) => i > 0 && visit(row, scope));
    return;
  }
  transform(node, SCOPE.has(node.type) ? { lastDate: null } : scope);
}

/** unified 插件：裸时间候选 → <sm-when> */
export function remarkBareTimes() {
  return (tree: any): void => {
    if (tree && typeof tree === "object") visit(tree as AnyNode, { lastDate: null });
  };
}

export default remarkBareTimes;
