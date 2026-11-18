/**
 * M4 Answer：remark 插件——一个列表里 ≥2 项以时间开头（13:05–14:20、16:35）就标成 TimeList（规格 §5.4「时间列表」）：
 * - 时间放进左侧时间槽（timeSlot 节点 → <sm-time>），列表加 class aim-tl；
 * - 这一项第一段里有 [seg:id]（remarkEvidence 已变成 segRef 节点）时，时间槽就是这段动态的引用（点状下划线，点了打开动态），
 *   那个 segRef 节点从正文里拿掉（不重复显示）；
 * - 没有时间开头的普通列表照常渲染；时间列表里个别不以时间开头的项也照常（没有时间槽）。
 *
 * 认的写法（timeSyntax.ts 共用一份）：13:05、9:05、13:05:30、1:05 PM、13:05–14:20 / 13:05-14:20 / 13:05 ~ 14:20 / 13:05 至 14:20 /
 * 1 PM to 2 PM 不认（要有分钟），前面可以带日期（11/15、2026-11-15、11月15日、Nov 15、15 Nov，后面可跟「周日」或括号里的星期），
 * 也可以整个包在 **加粗** 里——模型常把动态引用一起写进加粗「**11/12 17:46–19:49 [seg:207]**」：加粗整个拿掉之前先把里面的
 * [seg:] 取出来（D03 F1：以前连同引用一起丢了，议程行链不到动态）。
 * 时间后面的分隔（空格、·、|、：、:、—、-、，）一起去掉。
 *
 * mdast 输出（timeSlot 节点、aim-tl 类、data-start/end/date/seg）是契约；议程行的 hast 结构由后面的 rehypeAgenda 调整。
 * 必须排在 remarkEvidence 之后（要用它产出的 segRef 节点）。
 */
import { CLOCK, DATE, DATE_CLOCK_SEP, RANGE_SEP, WEEKDAY, WORD_CHARS } from "./timeSyntax";

export type TimeListData = { timeList: true };

export type TimeSlotNode = {
  type: "timeSlot";
  start: string;
  end?: string;
  date?: string;
  segmentId?: number;
  data: { hName: string; hProperties: Record<string, string> };
};

export const TIME_TAG = "sm-time";
export const TIME_LIST_CLASS = "aim-tl";

type AnyNode = { type: string; value?: string; children?: AnyNode[]; data?: any; [key: string]: unknown };

/**
 * 结尾：后面是结束，或者不是拉丁 / 希腊 / 西里尔字母、数字、「/」（WORD_CHARS）。汉字可以紧贴：「14:55–15:00在微信里聊天」整段是时间槽，
 * 不能退回只认「14:55」、把「15:00在…」留给正文
 */
const AFTER = String.raw`(?=$|[^${WORD_CHARS}/])`;

const TIME_HEAD = new RegExp(
  String.raw`^\s*(?:(${DATE})${WEEKDAY}${DATE_CLOCK_SEP})?(${CLOCK})(?:${RANGE_SEP}(${CLOCK}))?${AFTER}`,
  "u",
);
/** 时间后面要一起去掉的分隔 */
const SEPARATOR = /^\s*(?:[·•|｜:：—–\-,，、]\s*)?/u;

export type TimeHead = { date?: string; start: string; end?: string; length: number };

const normClock = (value: string) => value.replace(/：/g, ":").replace(/\s+/g, " ").trim();

/** 文字开头是不是时间（导出给单测）。length = 时间连同后面的分隔一共多长 */
export function matchTimeHead(text: string): TimeHead | null {
  const m = TIME_HEAD.exec(text);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  const sep = SEPARATOR.exec(rest);
  return {
    ...(m[1] ? { date: m[1] } : {}),
    start: normClock(m[2]),
    ...(m[3] ? { end: normClock(m[3]) } : {}),
    length: m[0].length + (sep ? sep[0].length : 0),
  };
}

const textOf = (node: AnyNode): string =>
  typeof node.value === "string" ? node.value : (node.children ?? []).map(textOf).join("");

/** 列表项第一段（紧凑列表和松散列表都是 paragraph） */
const firstParagraph = (item: AnyNode): AnyNode | null => {
  const first = item.children?.[0];
  return first?.type === "paragraph" ? first : null;
};

/**
 * 「16:35 [frame:12] …」：remarkEvidence 把时间和紧跟的 chip 粘进了 nowrap 容器。时间要进时间槽，
 * 先把开头那个容器拆开（chip 照旧留在正文里）
 */
function unwrapLeadingNowrap(item: AnyNode) {
  const kids = firstParagraph(item)?.children;
  const first = kids?.[0];
  if (kids && first?.type === "evNowrap" && first.children?.[0]?.type === "text" && matchTimeHead(String(first.children[0].value ?? ""))) {
    kids.splice(0, 1, ...first.children);
  }
}

/** 这一项开头的时间（不改树） */
function headOf(item: AnyNode): TimeHead | null {
  unwrapLeadingNowrap(item);
  const p = firstParagraph(item);
  const first = p?.children?.[0];
  if (!first) return null;
  if (first.type === "text") return matchTimeHead(first.value ?? "");
  if (first.type === "strong" || first.type === "emphasis") {
    // **13:05–14:20** 整个时间加粗：加粗里只有时间
    const inner = textOf(first);
    const head = matchTimeHead(inner);
    return head && !inner.slice(head.length).trim() ? head : null;
  }
  return null;
}

/** 在第一段里找第一个动态引用（也看 nowrap 容器里面），找到就拿掉并返回它的 id */
function takeSegRef(paragraph: AnyNode): number | undefined {
  const kids = paragraph.children ?? [];
  for (let i = 0; i < kids.length; i += 1) {
    const node = kids[i];
    if (node.type === "segRef" && typeof node.segmentId === "number") {
      kids.splice(i, 1);
      tidySpaces(kids, i);
      return node.segmentId;
    }
    if (node.type === "evNowrap" || node.type === "strong" || node.type === "emphasis") {
      const id = takeSegRef(node);
      if (id != null) return id;
    }
  }
  return undefined;
}

/** 拿掉一个节点后，两边的空白合并成一个 */
function tidySpaces(kids: AnyNode[], at: number) {
  const before = kids[at - 1];
  const after = kids[at];
  if (before?.type === "text" && after?.type === "text") {
    before.value = `${String(before.value ?? "").replace(/\s+$/u, "")}${/\s$/u.test(String(before.value ?? "")) || /^\s/u.test(String(after.value ?? "")) ? " " : ""}${String(after.value ?? "").replace(/^\s+/u, "")}`;
    kids.splice(at, 1);
  } else if (after?.type === "text" && at === 0) {
    after.value = String(after.value ?? "").replace(/^\s+/u, "");
  }
}

function slotNode(head: TimeHead, segmentId?: number): TimeSlotNode {
  return {
    type: "timeSlot",
    start: head.start,
    ...(head.end ? { end: head.end } : {}),
    ...(head.date ? { date: head.date } : {}),
    ...(segmentId != null ? { segmentId } : {}),
    data: {
      hName: TIME_TAG,
      hProperties: {
        dataStart: head.start,
        ...(head.end ? { dataEnd: head.end } : {}),
        ...(head.date ? { dataDate: head.date } : {}),
        ...(segmentId != null ? { dataSeg: String(segmentId) } : {}),
      },
    },
  };
}

/** 把这一项开头的时间换成时间槽 */
function convertItem(item: AnyNode, head: TimeHead) {
  const p = firstParagraph(item)!;
  const kids = p.children!;
  const first = kids[0];
  let inBold: number | undefined;
  if (first.type === "text") {
    first.value = String(first.value ?? "").slice(head.length);
    if (!first.value) kids.shift();
  } else {
    // 加粗的时间：先把加粗里面的动态引用取出来（F1），再整个拿掉，去掉后面文字开头的分隔
    inBold = takeSegRef(first);
    kids.shift();
    const next = kids[0];
    if (next?.type === "text") {
      const sep = SEPARATOR.exec(String(next.value ?? ""));
      next.value = String(next.value ?? "").slice(sep ? sep[0].length : 0);
      if (!next.value) kids.shift();
    }
  }
  const segmentId = inBold ?? takeSegRef(p);
  // 拿掉动态引用后开头可能剩下分隔符（「13:05–14:20 [seg:88] · Coursera」）
  const lead = kids[0];
  if (lead?.type === "text") {
    const sep = SEPARATOR.exec(String(lead.value ?? ""));
    if (sep?.[0]) lead.value = String(lead.value ?? "").slice(sep[0].length);
    if (!lead.value) kids.shift();
  }
  kids.unshift(slotNode(head, segmentId) as unknown as AnyNode);
}

function visit(node: AnyNode) {
  if (node.type === "code" || node.type === "math" || node.type === "html") return;
  if (node.type === "list" && Array.isArray(node.children)) {
    const heads = node.children.map((item) => (item.type === "listItem" ? headOf(item) : null));
    if (heads.filter(Boolean).length >= 2) {
      node.children.forEach((item, i) => {
        const head = heads[i];
        if (head) convertItem(item, head);
      });
      const props = (node.data?.hProperties ?? {}) as Record<string, unknown>;
      const cls = Array.isArray(props.className) ? (props.className as string[]) : [];
      node.data = { ...(node.data ?? {}), timeList: true, hProperties: { ...props, className: [...cls, TIME_LIST_CLASS] } };
    }
  }
  node.children?.forEach(visit);
}

/** unified 插件：时间开头的列表 → TimeList（时间槽 + 动态引用） */
export function remarkTimeList() {
  return (tree: any): void => {
    if (tree && typeof tree === "object") visit(tree as AnyNode);
  };
}

export default remarkTimeList;
