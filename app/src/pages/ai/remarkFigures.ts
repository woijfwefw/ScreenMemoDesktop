/**
 * 回答正文里哪些引用出截图（AnswerFigures.tsx 的 FigureGroup，焦点裁切）：remark 插件，排在 remarkEvidence / remarkTimeList 之后。
 *
 * 出图规则（D03 规格 §3.4「焦点裁切」；fix2 R1–R3：出不出大图由 AI 决定，界面不再替它插图）：
 * - 只在 AI **单独写成一行的引用**（段落里除了 [frame:…] 只有空白）处出图：整段换成图组 <sm-figs data-ids="14538,14381"
 *   data-standalone="1">。句子、列表、表格里的引用只出时刻 chip（悬停看预览卡）。
 *   不再在表格后自动插图组、也不在「整篇一组都没有」时兜底插一组——AI 要大图就在表格下另起一行写 [frame:…]。
 * - 同一张整段正文只出一次图。
 * - 流式中（running）：最后一块可能还没写完，先不插 —— 写完（后面出现下一块）或整条回答结束才插。
 * - 图组带 data-anchors（JSON { [id]: string[] }）：锚点词（focusCrop.anchorTerms：数字 + 单位「5 小时 54 分」、引号里的词、
 *   ≥3 字母的拉丁词），焦点裁切以它们在截图文字里的位置为中心。单独一行的引用没有自己的文字，借**前一块**的：
 *   前一块是表格 → 引用这几张图的那几行（除证据格外的单元格文字），和原来「表格后出图」的裁切一样；
 *   是段落 / 列表等 → 里面引用这几张的那一句；这几个 id 一个都没取到时退回前一块的最后一句。
 * - 上限（FIG_MAX：整条回答最多几张大图，按单独一行的引用在正文里的先后数，句子 / 表格里的 chip 不占名额）、删了的 / 不显示的过滤
 *   都在组件里做（插件看不到截图状态）：每组带 data-before（前面几组的 id，「1,2;3」），组件据此算前面已经画了几张。
 * - 代码块（chart-v1 等）里的标记 remarkEvidence 本来就不解析，这里自然不算。
 */
import { anchorTerms } from "./focusCrop";

/** 图组的自定义元素名（AnswerMarkdown 的 components 用同一个名字） */
export const FIGS_TAG = "sm-figs";
/** 一条回答最多画几张大图（renderLimits；按单独一行的引用在正文里的先后数，AnswerFigures 按 data-before 算还剩几张） */
export { FIG_MAX } from "../../ai/renderLimits";

type AnyNode = { type: string; value?: string; children?: AnyNode[]; data?: Record<string, unknown>; [key: string]: unknown };

/** 看哪些块（只看根节点下这一层） */
const BLOCKS = new Set(["paragraph", "list", "table", "blockquote", "heading"]);

/** 这一块里按文档顺序出现的帧 id（evidence 节点，深度优先） */
function frameIdsIn(node: AnyNode, out: number[] = []): number[] {
  if (node.type === "evidence" && Array.isArray(node.frameIds)) {
    for (const id of node.frameIds as number[]) out.push(id);
    return out;
  }
  if (node.type === "code" || node.type === "inlineCode") return out;
  node.children?.forEach((child) => frameIdsIn(child, out));
  return out;
}

const isBlank = (node: AnyNode) => (node.type === "text" && !String(node.value ?? "").trim()) || node.type === "break";

/** 段落里除了截图引用只有空白（evidence 被 evNowrap 包着、包装里也只有空白和 evidence 的也算） */
function isStandalone(paragraph: AnyNode): boolean {
  const kids = paragraph.children ?? [];
  let evidence = 0;
  for (const child of kids) {
    if (child.type === "evidence") evidence += 1;
    else if (child.type === "evNowrap") {
      for (const inner of child.children ?? []) {
        if (inner.type === "evidence") evidence += 1;
        else if (!isBlank(inner)) return false;
      }
    } else if (!isBlank(child)) return false;
  }
  return evidence > 0;
}

/* ---------------- 锚点：引用它的那一行 / 那一句 ---------------- */

/** 节点的纯文字（引用节点不算字；[app:] 算它的名字） */
const textOf = (node: AnyNode): string => {
  if (node.type === "appMark") return String(node.name ?? "");
  if (node.type === "code" || node.type === "inlineCode") return "";
  return typeof node.value === "string" ? node.value : (node.children ?? []).map(textOf).join("");
};

type Anchors = Map<number, string[]>;

const addAnchors = (map: Anchors, ids: readonly number[], text: string) => {
  const terms = anchorTerms(text);
  for (const id of ids) {
    const prev = map.get(id) ?? [];
    for (const term of terms) if (!prev.includes(term)) prev.push(term);
    map.set(id, prev.slice(0, 8));
  }
};

/** 表格：每一行除了只有引用的格子以外的文字 → 这一行里引用的帧 */
function tableAnchors(table: AnyNode, map: Anchors) {
  for (const row of table.children ?? []) {
    const ids = frameIdsIn(row);
    if (ids.length === 0) continue;
    const text = (row.children ?? [])
      .filter((cell) => !(frameIdsIn(cell).length > 0 && !textOf(cell).replace(/[\s\p{P}\p{S}]/gu, "")))
      .map(textOf)
      .join(" ");
    addAnchors(map, ids, text);
  }
}

/** 句末标点（同 remarkSentences） */
const END = /(?:[。！？；]+|[.!?;]+(?=\s|$))[」』”’）)\]]*/gu;

/** 一段（段落 / 标题）的行内节点 → 一句一句：每句的文字和里面引用的帧 */
function sentencesOf(nodes: readonly AnyNode[]): { text: string; ids: number[] }[] {
  const out: { text: string; ids: number[] }[] = [];
  let text = "";
  let ids: number[] = [];
  const flush = () => {
    if (text.trim() || ids.length) out.push({ text, ids });
    text = "";
    ids = [];
  };
  const walk = (list: readonly AnyNode[]) => {
    for (const node of list) {
      if (node.type === "evidence") {
        ids.push(...((node.frameIds as number[]) ?? []));
        continue;
      }
      if (node.type === "text" && typeof node.value === "string") {
        let last = 0;
        END.lastIndex = 0;
        for (let m = END.exec(node.value); m; m = END.exec(node.value)) {
          text += node.value.slice(last, m.index + m[0].length);
          flush();
          last = m.index + m[0].length;
          if (m[0].length === 0) END.lastIndex += 1;
        }
        text += node.value.slice(last);
        continue;
      }
      if (node.type === "evNowrap") walk(node.children ?? []);
      else text += textOf(node);
    }
  };
  walk(nodes);
  flush();
  return out;
}

/** 一块（段落、列表、引用块…）里每处截图引用所在的那一句 */
function blockAnchors(block: AnyNode, map: Anchors) {
  if (block.type === "table") return tableAnchors(block, map);
  if (block.type === "paragraph" || block.type === "heading") {
    for (const s of sentencesOf(block.children ?? [])) if (s.ids.length) addAnchors(map, s.ids, s.text);
    return;
  }
  block.children?.forEach((child) => blockAnchors(child, map));
}

/** 一块的最后一句（单独一行的引用借前一块的话，前一块里没引用这几张时的退路） */
function lastSentence(block: AnyNode | undefined): string {
  if (!block) return "";
  if (block.type === "paragraph" || block.type === "heading") {
    const all = sentencesOf(block.children ?? []).filter((s) => s.text.trim());
    return all[all.length - 1]?.text ?? "";
  }
  return "";
}

const figureGroup = (ids: number[], standalone: boolean, anchors: Anchors): AnyNode => {
  const json: Record<string, string[]> = {};
  for (const id of ids) {
    const terms = anchors.get(id);
    if (terms?.length) json[id] = terms;
  }
  return {
    type: "figureGroup",
    data: { hName: FIGS_TAG, hProperties: { dataIds: ids.join(","), ...(standalone ? { dataStandalone: "1" } : {}), dataAnchors: JSON.stringify(json) } },
  };
};

export type RemarkFiguresOptions = { running?: boolean };

/**
 * 单独一行的引用的锚点：借前一块里引用这几张图的那一行（表格）/ 那一句；一个都没取到 → 前一块的最后一句。
 * AI 在表格下另起一行写 [frame:14538, 14381]，裁切就和原来「表格后出图」一样以那一行的数字为中心（读得清「5 小时 54 分」）
 */
function standaloneAnchors(prev: AnyNode | undefined, ids: readonly number[]): Anchors {
  const fromPrev: Anchors = new Map();
  if (prev) blockAnchors(prev, fromPrev);
  const anchors: Anchors = new Map();
  for (const id of ids) {
    const terms = fromPrev.get(id);
    if (terms?.length) anchors.set(id, terms);
  }
  if (anchors.size === 0) addAnchors(anchors, ids, lastSentence(prev));
  return anchors;
}

/** unified 插件：单独一行的引用处换成图组（不在表格后自动插、不兜底） */
export function remarkFigures(options: RemarkFiguresOptions = {}) {
  const running = !!options.running;
  return (tree: any): void => {
    const root = tree as AnyNode;
    if (!root || !Array.isArray(root.children)) return;
    const seen = new Set<number>();
    const before: number[][] = [];
    const kids = root.children;
    const next: AnyNode[] = [];
    kids.forEach((block, index) => {
      // 流式中最后一块还在写：原样放着，下一次解析再说
      if (!BLOCKS.has(block.type) || (running && index === kids.length - 1) || !(block.type === "paragraph" && isStandalone(block))) {
        next.push(block);
        return;
      }
      const ids: number[] = [];
      for (const id of frameIdsIn(block)) if (!seen.has(id) && !ids.includes(id)) ids.push(id);
      if (ids.length === 0) {
        next.push(block);
        return;
      }
      ids.forEach((id) => seen.add(id));
      const group = figureGroup(ids, true, standaloneAnchors(kids[index - 1], ids));
      // 前面几组的 id（「1,2;3」）：整条回答最多 FIG_MAX 张大图按单独一行的引用数，组件按截图状态算前面用掉了几张
      if (before.length > 0) (group.data!.hProperties as Record<string, unknown>).dataBefore = before.map((list) => list.join(",")).join(";");
      before.push(ids);
      next.push(group);
    });
    root.children = next;
  };
}

export default remarkFigures;
