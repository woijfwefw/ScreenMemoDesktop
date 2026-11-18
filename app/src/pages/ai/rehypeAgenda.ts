/**
 * D03 · 议程式证据列表（规格 §3.4「议程式证据列表」）：rehype 插件，排在 rehypeTableCols 之前。
 *
 * remarkTimeList 把「时间开头的列表」标成 ul.aim-tl / ol.aim-tl，每项开头一个 <sm-time>（mdast 输出是契约，不动）。
 * 这里只调 hast 结构，让它排成三列的议程（日期 | 时段 + 应用图标 | 正文）：
 *   <li class="aim-ag">
 *     <sm-time data-start data-end? data-date? data-seg? data-prev-date? data-prev-seg?/>   ← 提成第一个子节点（AgendaTime 画日期列 + 时段列）
 *     <div class="aim-ag-x">…其余内容（紧凑列表是行内内容，松散列表是段落）…</div>
 *   </li>
 * - data-prev-date / data-prev-seg：上一项（有时间的那一项）的原始日期 / 段 id，组件据此判断「和上一项同一天就不再写日期」。
 * - 列表里个别不以时间开头的项：class="aim-ag is-plain"，内容同样包进 div.aim-ag-x（和正文那一列对齐）。
 * - 紧凑列表（li 里直接是行内内容）和松散列表（li > p）都认；sm-time 在 nowrap 容器外面（remarkTimeList 已经拆过）。
 */
import { TIME_LIST_CLASS, TIME_TAG } from "./remarkTimeList";

type HNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HNode[] };

export const AGENDA_ITEM_CLASS = "aim-ag";
export const AGENDA_BODY_CLASS = "aim-ag-x";

const classesOf = (node: HNode): string[] => {
  const cls = node.properties?.className;
  return Array.isArray(cls) ? cls.map(String) : typeof cls === "string" ? cls.split(/\s+/).filter(Boolean) : [];
};
const isElement = (node: HNode | undefined, tag?: string): boolean => !!node && node.type === "element" && (!tag || node.tagName === tag);
const isWhitespace = (node: HNode | undefined) => !!node && node.type === "text" && !String(node.value ?? "").trim();

/** 这一项开头的 sm-time：li 的第一个元素，或第一个段落里的第一个元素；找到就从原处拿掉 */
function takeTime(li: HNode): HNode | null {
  const kids = li.children ?? [];
  const firstIndex = kids.findIndex((n) => !isWhitespace(n));
  const first = kids[firstIndex];
  if (first && isElement(first, TIME_TAG)) {
    kids.splice(firstIndex, 1);
    return first;
  }
  if (first && isElement(first, "p")) {
    const inner = first.children ?? [];
    const at = inner.findIndex((n) => !isWhitespace(n));
    if (at >= 0 && isElement(inner[at], TIME_TAG)) {
      const [time] = inner.splice(at, 1);
      // 时间后面的正文开头的空白去掉
      const lead = inner[at];
      if (lead?.type === "text") lead.value = String(lead.value ?? "").replace(/^\s+/u, "");
      return time;
    }
  }
  return null;
}

function trimEdges(nodes: HNode[]): HNode[] {
  const out = [...nodes];
  while (out.length && isWhitespace(out[0])) out.shift();
  while (out.length && isWhitespace(out[out.length - 1])) out.pop();
  const head = out[0];
  if (head?.type === "text") head.value = String(head.value ?? "").replace(/^\s+/u, "");
  return out;
}

function convertList(list: HNode) {
  let prev: { date?: string; seg?: string } | null = null;
  for (const li of list.children ?? []) {
    if (!isElement(li, "li")) continue;
    const time = takeTime(li);
    const body: HNode = {
      type: "element",
      tagName: "div",
      properties: { className: [AGENDA_BODY_CLASS] },
      children: trimEdges(li.children ?? []),
    };
    li.properties = { ...(li.properties ?? {}), className: [...classesOf(li), AGENDA_ITEM_CLASS, ...(time ? [] : ["is-plain"])] };
    if (time) {
      const props = (time.properties ??= {});
      if (prev?.date) props.dataPrevDate = prev.date;
      if (prev?.seg) props.dataPrevSeg = prev.seg;
      prev = {
        ...(typeof props.dataDate === "string" ? { date: props.dataDate } : {}),
        ...(props.dataSeg != null ? { seg: String(props.dataSeg) } : {}),
      };
      li.children = [time, body];
    } else {
      li.children = [body];
    }
  }
}

/** rehype 插件：时间列表 → 议程行 */
export function rehypeAgenda() {
  return (tree: any): void => {
    const visit = (node: HNode) => {
      if ((isElement(node, "ul") || isElement(node, "ol")) && classesOf(node).includes(TIME_LIST_CLASS)) convertList(node);
      node.children?.forEach(visit);
    };
    if (tree && typeof tree === "object") visit(tree as HNode);
  };
}

export default rehypeAgenda;
