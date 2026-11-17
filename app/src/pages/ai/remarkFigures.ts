/**
 * 回答正文里引用的截图出大图（AnswerFigures.tsx 的 FigureGroup）：remark 插件，排在 remarkEvidence / remarkTimeList 之后。
 *
 * - 依次看根节点下的每一块（段落、列表、表格、引用块、标题），按文档顺序收集这一块里 evidence 节点的帧 id；
 *   这一块里第一次出现的 id 在这一块后面插一个图组节点 <sm-figs data-ids="12,15">（同一张整段正文只出一次大图）。
 * - 单独一行的引用（段落里除了 [frame:…] 只有空白）：整段换成图组（data-standalone="1"），截图本身就是答案；
 *   这一段的 id 都已经在前面出过图时，段落原样留着（照常是「图 N」标记）。
 * - 流式中（running）：最后一块可能还没写完，先不插 —— 写完（后面出现下一块）或整条回答结束才插。
 * - 编号、上限（FIG_MAX）、删了的 / 不显示的过滤都在组件里做：插件看不到截图状态。
 * - 代码块（chart-v1 等）里的标记 remarkEvidence 本来就不解析，这里自然不算。
 */

/** 图组的自定义元素名（AnswerMarkdown 的 components 用同一个名字） */
export const FIGS_TAG = "sm-figs";
/** 一条回答最多出几张大图（按编号）：第 9 张起只在正文标记和来源块里 */
export const FIG_MAX = 8;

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

const figureGroup = (ids: number[], standalone: boolean): AnyNode => ({
  type: "figureGroup",
  data: { hName: FIGS_TAG, hProperties: { dataIds: ids.join(","), ...(standalone ? { dataStandalone: "1" } : {}) } },
});

export type RemarkFiguresOptions = { running?: boolean };

/** unified 插件：在引用截图的那一块后面插图组 */
export function remarkFigures(options: RemarkFiguresOptions = {}) {
  const running = !!options.running;
  return (tree: any): void => {
    const root = tree as AnyNode;
    if (!root || !Array.isArray(root.children)) return;
    const seen = new Set<number>();
    const kids = root.children;
    const next: AnyNode[] = [];
    kids.forEach((block, index) => {
      // 流式中最后一块还在写：原样放着，下一次解析再说
      if (!BLOCKS.has(block.type) || (running && index === kids.length - 1)) {
        next.push(block);
        return;
      }
      const ids: number[] = [];
      for (const id of frameIdsIn(block)) {
        if (!seen.has(id) && !ids.includes(id)) ids.push(id);
      }
      if (ids.length === 0) {
        next.push(block);
        return;
      }
      ids.forEach((id) => seen.add(id));
      if (block.type === "paragraph" && isStandalone(block)) {
        next.push(figureGroup(ids, true));
        return;
      }
      next.push(block, figureGroup(ids, false));
    });
    root.children = next;
  };
}

export default remarkFigures;
