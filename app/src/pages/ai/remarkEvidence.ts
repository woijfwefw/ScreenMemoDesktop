/**
 * M4 Answer：remark 插件，把引用协议变成行内 mdast 节点（规格 §5.4 表）。整段回答只跑一次 ReactMarkdown，
 * 引用是行内节点，列表、表格、引用块都不会被切断。
 *
 *   [frame:12] / [frame: 12, 15] / 【frame:12】 → evidence（EvidenceChip；相邻的几处只隔空白时并成一组）
 *   [seg:88]                                     → segRef（动态引用）
 *   [web:5]                                      → webRef（WebChip）
 *   [app:名称|包名] / [app:名称]                  → appMark（16px 应用图标 + 名称）
 *   裸 #123、PR #84                              → 原样是文字（规格 §15 #18：不再当成截图）
 *   代码块 / 行内代码 / 公式 / 链接里的标记        → 不解析
 *
 * 证据 chip 和前面最后一个词包进同一个 nowrap 容器（evNowrap），chip 不会单独掉到下一行；
 * 中日韩文字没有空格，只带上最后一个字，免得整句不换行。
 *
 * 节点带 data.hName / hProperties，remark-rehype 把它们变成 <sm-evidence data-ids> 这类自定义元素，
 * AnswerMarkdown 的 components 再映射成 React 组件。
 *
 * 另有 remarkFenceState：给 ```chart-v1 / ```timeline-v1 代码块标出「围栏还没闭合」（流式输出时显示骨架，不露出原始 JSON），
 * timeline-v1 再按出现顺序标第几个（data-nth：一条回答只画第一个）。
 */

/* ---------------- 节点类型（契约：remarkEvidence.test.ts 测它们） ---------------- */

type HData = { hName?: string; hProperties?: Record<string, unknown> };

export type EvidenceNode = { type: "evidence"; frameIds: number[]; raw: string; data?: HData };
export type SegRefNode = { type: "segRef"; segmentId: number; raw: string; data?: HData };
export type WebRefNode = { type: "webRef"; webId: number; raw: string; data?: HData };
export type AppMarkNode = { type: "appMark"; name: string; appId?: string; raw: string; data?: HData };
export type InlineEvidenceNode = EvidenceNode | SegRefNode | WebRefNode | AppMarkNode;
/** chip 和前面最后一个词的 nowrap 容器 */
export type NowrapNode = { type: "evNowrap"; children: AnyNode[]; data?: HData };

/** 自定义元素名（AnswerMarkdown 的 components 用同一组名字） */
export const EVIDENCE_TAG = "sm-evidence";
export const SEG_TAG = "sm-seg";
export const WEB_TAG = "sm-web";
export const APP_TAG = "sm-app";
export const NOWRAP_CLASS = "aim-nw";

type AnyNode = { type: string; value?: string; children?: AnyNode[]; data?: HData; [key: string]: unknown };

/* ---------------- 解析 ---------------- */

/**
 * 一处引用：[kind:内容] 或 【kind：内容】。kind 大小写不敏感；冒号可以是全角；括号可以混用。
 * 内容里不能有换行和右括号；frame / seg / web 的内容必须是 id 列表（可带 #），否则原样留作文字。
 */
const TOKEN = /[[【]\s*(frame|seg|web|app)\s*[:：]\s*([^\]】\n]{1,200}?)\s*[\]】]/giu;
const ID_LIST = /^#?\d{1,15}(?:\s*[,，、;；\s]\s*#?\d{1,15})*$/u;

export function parseIds(content: string): number[] {
  if (!ID_LIST.test(content.trim())) return [];
  const out: number[] = [];
  for (const token of content.split(/[\s,，、;；]+/u)) {
    const id = Number(token.replace(/^#/, ""));
    if (Number.isSafeInteger(id) && id > 0 && !out.includes(id)) out.push(id);
  }
  return out;
}

const evidenceNode = (frameIds: number[], raw: string): EvidenceNode => ({
  type: "evidence",
  frameIds,
  raw,
  data: { hName: EVIDENCE_TAG, hProperties: { dataIds: frameIds.join(",") } },
});
const segNode = (segmentId: number, raw: string): SegRefNode => ({
  type: "segRef",
  segmentId,
  raw,
  data: { hName: SEG_TAG, hProperties: { dataId: String(segmentId) } },
});
const webNode = (webId: number, raw: string): WebRefNode => ({
  type: "webRef",
  webId,
  raw,
  data: { hName: WEB_TAG, hProperties: { dataId: String(webId) } },
});
const appNode = (name: string, appId: string | undefined, raw: string): AppMarkNode => ({
  type: "appMark",
  name,
  ...(appId ? { appId } : {}),
  raw,
  data: { hName: APP_TAG, hProperties: { dataName: name, ...(appId ? { dataApp: appId } : {}) } },
});

type Piece = { kind: "text"; value: string } | { kind: "node"; node: InlineEvidenceNode };

/** 把一段文字切成文字 + 引用节点（不认识的写法原样是文字）。导出给单测 */
export function splitEvidence(text: string): Piece[] {
  const pieces: Piece[] = [];
  let last = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    const [raw, kindRaw, content] = match;
    const kind = kindRaw.toLowerCase();
    const nodes: InlineEvidenceNode[] = [];
    if (kind === "app") {
      const [name, app] = content.split(/[|｜]/u).map((s) => s.trim());
      if (name) nodes.push(appNode(name, app || undefined, raw));
    } else {
      const ids = parseIds(content);
      if (ids.length > 0) {
        if (kind === "frame") nodes.push(evidenceNode(ids, raw));
        else if (kind === "seg") ids.forEach((id) => nodes.push(segNode(id, raw)));
        else ids.forEach((id) => nodes.push(webNode(id, raw)));
      }
    }
    if (nodes.length === 0) continue;
    if (match.index > last) pieces.push({ kind: "text", value: text.slice(last, match.index) });
    nodes.forEach((node) => pieces.push({ kind: "node", node }));
    last = match.index + raw.length;
  }
  if (last === 0) return [{ kind: "text", value: text }];
  if (last < text.length) pieces.push({ kind: "text", value: text.slice(last) });
  return mergeAdjacentEvidence(pieces);
}

/** [frame:12] [frame:15]（只隔空白）并成一组 [12, 15]：同一处引用超过 2 张时折成「+N」 */
function mergeAdjacentEvidence(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const piece of pieces) {
    const prev = out[out.length - 1];
    const prev2 = out[out.length - 2];
    if (piece.kind === "node" && piece.node.type === "evidence") {
      if (prev?.kind === "node" && prev.node.type === "evidence") {
        out[out.length - 1] = { kind: "node", node: joinEvidence(prev.node, piece.node) };
        continue;
      }
      if (prev?.kind === "text" && !prev.value.trim() && prev2?.kind === "node" && prev2.node.type === "evidence") {
        out.splice(out.length - 2, 2, { kind: "node", node: joinEvidence(prev2.node, piece.node) });
        continue;
      }
    }
    out.push(piece);
  }
  return out;
}

function joinEvidence(a: EvidenceNode, b: EvidenceNode): EvidenceNode {
  const ids = [...a.frameIds];
  for (const id of b.frameIds) if (!ids.includes(id)) ids.push(id);
  return evidenceNode(ids, `${a.raw} ${b.raw}`);
}

/* ---------------- 「最后一个词」：和 chip 包在一起不换行 ---------------- */

/** 结尾的非空白串 */
const TAIL_RUN = /(\S+)\s*$/u;
/** 以中日韩文字结尾（后面可以跟标点）：只带最后一个字和它后面的标点 */
const CJK_TAIL = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}][^\p{L}\p{N}\s]*$/u;
/** 拉丁词最长粘多少个字符（再长的是网址之类，粘上会撑破窄栏） */
const MAX_GLUE = 24;

/**
 * 把 text 切成「前面的部分」和「要和 chip 粘在一起的最后一个词」；没有可粘的词时 word 为空、head 原样。
 * 粘的时候词后面的空白去掉（chip 自己有左外边距）。
 */
export function splitTailWord(text: string): { head: string; word: string } {
  const m = TAIL_RUN.exec(text);
  if (!m) return { head: text, word: "" };
  const run = m[1];
  const cjk = CJK_TAIL.exec(run);
  const word = cjk ? cjk[0] : run.length <= MAX_GLUE ? run : "";
  if (!word) return { head: text, word: "" };
  return { head: text.slice(0, m.index) + run.slice(0, run.length - word.length), word };
}

const isChip = (node: AnyNode) => node.type === "evidence" || node.type === "webRef";

/** 把 chip 组（连续的 chip 和中间的空白）和前面最后一个词包进 nowrap 容器 */
function glue(children: AnyNode[]): AnyNode[] {
  const out: AnyNode[] = [];
  let i = 0;
  while (i < children.length) {
    const node = children[i];
    if (!isChip(node)) {
      out.push(node);
      i += 1;
      continue;
    }
    // 收集这一组 chip（中间只隔空白）
    const group: AnyNode[] = [node];
    let j = i + 1;
    while (j < children.length) {
      const next = children[j];
      if (isChip(next)) {
        group.push(next);
        j += 1;
      } else if (next.type === "text" && !String(next.value ?? "").trim() && j + 1 < children.length && isChip(children[j + 1])) {
        j += 1;
      } else break;
    }
    const prev = out[out.length - 1];
    if (prev?.type === "text" && typeof prev.value === "string") {
      const { head, word } = splitTailWord(prev.value);
      if (word) {
        if (head) prev.value = head;
        else out.pop();
        out.push(nowrap([{ type: "text", value: word }, ...group]));
        i = j;
        continue;
      }
      // 只有空白：去掉 chip 前的空白（chip 自己有左外边距）
      if (!prev.value.trim()) out.pop();
      else prev.value = prev.value.replace(/\s+$/u, " ");
    }
    out.push(group.length > 1 ? nowrap(group) : group[0]);
    i = j;
  }
  return out;
}

const nowrap = (children: AnyNode[]): NowrapNode => ({
  type: "evNowrap",
  children,
  data: { hName: "span", hProperties: { className: [NOWRAP_CLASS] } },
});

/* ---------------- 遍历 ---------------- */

/** 这些节点里的文字不解析（代码、公式、HTML、链接文字、图片） */
const SKIP = new Set(["code", "inlineCode", "math", "inlineMath", "html", "link", "linkReference", "image", "imageReference", "definition", "yaml"]);

function transformParent(parent: AnyNode): void {
  const kids = parent.children;
  if (!Array.isArray(kids) || kids.length === 0) return;
  // 先合并相邻的文字节点（转义等可能把一段文字切开）
  const merged: AnyNode[] = [];
  for (const child of kids) {
    const prev = merged[merged.length - 1];
    if (child.type === "text" && prev?.type === "text" && !child.data && !prev.data) {
      merged[merged.length - 1] = { ...prev, value: `${prev.value ?? ""}${child.value ?? ""}` };
    } else merged.push(child);
  }
  let changed = merged.length !== kids.length;
  const next: AnyNode[] = [];
  for (const child of merged) {
    if (child.type === "text" && typeof child.value === "string") {
      const pieces = splitEvidence(child.value);
      if (pieces.length === 1 && pieces[0].kind === "text") {
        next.push(child);
        continue;
      }
      changed = true;
      for (const piece of pieces) {
        if (piece.kind === "text") {
          if (piece.value) next.push({ type: "text", value: piece.value });
        } else next.push(piece.node as unknown as AnyNode);
      }
      continue;
    }
    if (!SKIP.has(child.type)) transformParent(child);
    next.push(child);
  }
  if (!changed) return;
  parent.children = next.some(isChip) ? glue(next) : next;
}

/** unified 插件：把引用协议变成行内节点 */
export function remarkEvidence() {
  return (tree: any): void => {
    if (tree && typeof tree === "object") transformParent(tree as AnyNode);
  };
}

export default remarkEvidence;

/* ---------------- chart-v1 / timeline-v1 围栏状态 ---------------- */

/** 围栏开头（代码节点原文的第一行）：``` / ~~~ 和它的长度 */
const FENCE_HEAD = /^[ \t]*(`{3,}|~{3,})/;
/** 闭合行：去掉容器前缀（引用块的「>」、列表项的缩进）之后只剩围栏字符 */
const FENCE_TAIL = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * 代码节点的围栏还没闭合（流式输出到一半，或模型漏写闭合行）：看节点原文（source 按 position 截出来）的最后一行是不是
 * 同一种、不短于开头的围栏。列表项、引用块里的块也认（最后一行前面的「> 」/ 缩进不算）。
 * remarkFenceState（画骨架）和时间带模型（timelineFence.firstTimelineBlock）都用它：两边对「没闭合」的判断一致
 */
export function codeFenceOpen(node: { readonly [key: string]: unknown }, source: string): boolean {
  const pos = node.position as { start?: { offset?: number }; end?: { offset?: number } } | undefined;
  const start = pos?.start?.offset;
  const end = pos?.end?.offset;
  const raw = start != null && end != null ? source.slice(start, end) : "";
  const lines = raw.split("\n");
  if (lines.length < 2) return true;
  const head = FENCE_HEAD.exec(lines[0]);
  const tail = FENCE_TAIL.exec(lines[lines.length - 1].replace(/\r$/, ""));
  if (!head || !tail) return true;
  return !(tail[1][0] === head[1][0] && tail[1].length >= head[1].length);
}

/** 时间带块的语言（大小写不敏感；只认第一个词正好是它的） */
export const isTimelineLang = (lang: unknown): boolean => typeof lang === "string" && /^timeline-v1$/i.test(lang);

/**
 * unified 插件：```chart-v1 / ```timeline-v1 代码块的围栏还没闭合（流式输出到一半）时，给代码元素加 data-open="true"，
 * AnswerMarkdown 据此画同尺寸的骨架，不露出半截 JSON；timeline-v1 再加 data-nth（按文档顺序第几个，0 起）。
 */
export function remarkFenceState() {
  return (tree: any, file?: any): void => {
    const source = typeof file?.value === "string" ? file.value : String(file?.value ?? "");
    let timelines = 0;
    const visit = (node: AnyNode) => {
      if (node.type === "code" && typeof node.lang === "string" && /^(chart|timeline)-v1$/i.test(node.lang)) {
        const open = codeFenceOpen(node, source);
        const extra = isTimelineLang(node.lang) ? { dataNth: String(timelines++) } : {};
        node.data = { ...(node.data ?? {}), hProperties: { ...(node.data?.hProperties ?? {}), dataOpen: open ? "true" : "false", ...extra } };
      }
      node.children?.forEach(visit);
    };
    if (tree && typeof tree === "object") visit(tree as AnyNode);
  };
}
