/**
 * D03 · 句子高亮的目标（规格 §3.4「句子高亮」）：remark 插件，把段落里含引用（截图 / 动态 chip、裸时间）的那一句包成
 * sentence 节点 → <span class="aim-sent">。悬停 chip 或时间带上的钉子 / 墨线时，CSS `.aim-sent:has(.is-linked)` 给整句垫一层中性底，
 * 读的人一眼看到「这句话说的就是这一刻」。表格行、议程行不靠它（`tr:has(.is-linked)`、`li.aim-ag:has(.is-linked)`）。
 *
 * - 段落的行内子节点按句末标点切句：「。！？；」，或「. ! ? ;」后面跟空白 / 结尾（「1.5 小时」「v2.1」不切）；句末的右引号 / 右括号跟着前一句。
 * - 加粗、斜体、nowrap 容器（chip 和前面那个词）、链接、行内代码等非文字节点当原子不拆，算在它所在的那一句里。
 * - 只包含引用的句（evidence / segRef / bareTime，或包着它们的原子）；句子两头的空白留在外面，不垫底。
 * - 只有引用、没有文字的段落（单独一行的 [frame:…]）不包。
 *
 * 排在 remarkEvidence、remarkBareTimes（和 remarkFigures）之后。
 */

export const SENTENCE_CLASS = "aim-sent";

type AnyNode = { type: string; value?: string; children?: AnyNode[]; data?: any; [key: string]: unknown };

/** 句末：中文句末标点（可连写），或英文句末标点后面跟空白 / 结尾；后面紧跟的右引号 / 右括号算这一句的 */
const END = /(?:[。！？；]+|[.!?;]+(?=\s|$))[」』”’）)\]]*/gu;

const REF_TYPES = new Set(["evidence", "segRef", "bareTime"]);

/** 节点里有没有引用 */
function hasRef(node: AnyNode): boolean {
  if (REF_TYPES.has(node.type)) return true;
  return (node.children ?? []).some(hasRef);
}

const isBlank = (node: AnyNode) => (node.type === "text" && !String(node.value ?? "").trim()) || node.type === "break";
/** 只有引用和空白（单独一行的 [frame:…]） */
const onlyRefs = (nodes: readonly AnyNode[]): boolean =>
  nodes.every((n) => REF_TYPES.has(n.type) || isBlank(n) || (n.type === "evNowrap" && onlyRefs(n.children ?? [])));

/** 把段落的行内子节点切成句子（每句是一串节点） */
export function splitSentences(nodes: readonly AnyNode[]): AnyNode[][] {
  const out: AnyNode[][] = [];
  let current: AnyNode[] = [];
  const flush = () => {
    if (current.length) out.push(current);
    current = [];
  };
  for (const node of nodes) {
    if (node.type !== "text" || typeof node.value !== "string") {
      current.push(node);
      continue;
    }
    const text = node.value;
    let last = 0;
    END.lastIndex = 0;
    for (let m = END.exec(text); m; m = END.exec(text)) {
      const stop = m.index + m[0].length;
      current.push({ type: "text", value: text.slice(last, stop) });
      flush();
      last = stop;
      if (m[0].length === 0) END.lastIndex += 1;
    }
    if (last < text.length) current.push({ type: "text", value: text.slice(last) });
  }
  flush();
  return out;
}

/** 一句两头的空白挪到外面（垫底只盖字） */
function trimSentence(nodes: AnyNode[]): { lead: AnyNode[]; body: AnyNode[]; tail: AnyNode[] } {
  const body = [...nodes];
  const lead: AnyNode[] = [];
  const tail: AnyNode[] = [];
  const first = body[0];
  if (first?.type === "text") {
    const value = String(first.value ?? "");
    const m = /^\s+/u.exec(value);
    if (m) {
      lead.push({ type: "text", value: m[0] });
      if (m[0].length === value.length) body.shift();
      else body[0] = { type: "text", value: value.slice(m[0].length) };
    }
  }
  const last = body[body.length - 1];
  if (last?.type === "text") {
    const value = String(last.value ?? "");
    const m = /\s+$/u.exec(value);
    if (m) {
      tail.unshift({ type: "text", value: m[0] });
      if (m[0].length === value.length) body.pop();
      else body[body.length - 1] = { type: "text", value: value.slice(0, value.length - m[0].length) };
    }
  }
  return { lead, body, tail };
}

const sentenceNode = (children: AnyNode[]): AnyNode => ({
  type: "sentence",
  children,
  data: { hName: "span", hProperties: { className: [SENTENCE_CLASS] } },
});

/** 时间列表的时间槽（remarkTimeList 放在列表项第一段的开头）：留在句子外面，rehypeAgenda 要把它提成列表项的第一个子节点 */
const OUTSIDE = new Set(["timeSlot"]);

function wrapParagraph(paragraph: AnyNode) {
  const all = paragraph.children ?? [];
  const lead: AnyNode[] = [];
  let start = 0;
  while (start < all.length && (OUTSIDE.has(all[start].type) || (lead.length > 0 && all[start].type === "text" && !String(all[start].value ?? "").trim()))) {
    lead.push(all[start]);
    start += 1;
  }
  const kids = all.slice(start);
  if (!kids.some(hasRef) || onlyRefs(kids)) return;
  const next: AnyNode[] = [...lead];
  for (const sentence of splitSentences(kids)) {
    if (!sentence.some(hasRef)) {
      next.push(...sentence);
      continue;
    }
    const { lead, body, tail } = trimSentence(sentence);
    next.push(...lead);
    if (body.length) next.push(sentenceNode(body));
    next.push(...tail);
  }
  // 相邻的文字节点并回去（切句时拆开的）
  const merged: AnyNode[] = [];
  for (const node of next) {
    const prev = merged[merged.length - 1];
    if (node.type === "text" && prev?.type === "text" && !node.data && !prev.data) prev.value = `${prev.value ?? ""}${node.value ?? ""}`;
    else merged.push(node.type === "text" ? { type: "text", value: node.value } : node);
  }
  paragraph.children = merged;
}

const SKIP = new Set(["code", "inlineCode", "math", "inlineMath", "html", "table", "heading", "definition", "yaml"]);

function visit(node: AnyNode) {
  if (SKIP.has(node.type)) return;
  if (node.type === "paragraph") {
    wrapParagraph(node);
    return;
  }
  node.children?.forEach(visit);
}

/** unified 插件：含引用的那一句包成 <span class="aim-sent"> */
export function remarkSentences() {
  return (tree: any): void => {
    if (tree && typeof tree === "object") visit(tree as AnyNode);
  };
}

export default remarkSentences;
