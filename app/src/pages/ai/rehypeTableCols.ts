/**
 * 回答里的 Markdown 表格：按列认出数字列 / 时间列 / 证据列，给这一列的每个格子（含表头）打上属性，
 * 样式在 answer.css 的 .aim-table（数字右对齐、等宽数字、不折行；证据列收窄；第一列加重）。
 *
 *   data-first  第 1 列（对象：应用、日期…）
 *   data-num    第 1 列以外；非空格子 ≥ 2 个，且 ≥ 70% 是数值（整数 / 小数 / 千分位 / 百分号、带 + − ± ~ ≈ 约、
 *               时长「5 小时 54 分」「24 分钟」「4h 30m」「35 min」、计数「12 次」「3 张」、币种）；「—」「-」当空格子。
 *               模型在分隔行写了左 / 居中对齐（:--- / :---:）时不加，以模型写的为准；写了右对齐（---:）和数字列一致，照常加
 *   data-time   非空格子 ≥ 70% 是日期或时刻（「11/14 17:25」「17:25」「13:05–14:20」「2026-11-14」）
 *   data-ev     每个非空格子里只有截图 / 动态 / 网页引用（加空白和标点）
 *
 * 格子的文字去掉 sm-evidence / sm-seg / sm-web 元素再看（[app:] 标记算它的应用名）。所有 Markdown 实例都跑。
 */

type HNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HNode[] };

const REF_TAGS = new Set(["sm-evidence", "sm-seg", "sm-web"]);
const APP_TAG = "sm-app";

/** 格子的纯文字（引用元素去掉）和里面有没有引用 */
function cellInfo(cell: HNode): { text: string; refs: number } {
  let text = "";
  let refs = 0;
  const walk = (node: HNode) => {
    if (node.type === "text") {
      text += node.value ?? "";
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    if (node.tagName && REF_TAGS.has(node.tagName)) {
      refs += 1;
      return;
    }
    if (node.tagName === APP_TAG) {
      const name = node.properties?.dataName;
      text += typeof name === "string" ? name : "app";
      return;
    }
    node.children?.forEach(walk);
  };
  cell.children?.forEach(walk);
  return { text: text.replace(/\s+/g, " ").trim(), refs };
}

const EMPTY_CELL = /^[—–\-－‒―]*$/u;
const PUNCT_ONLY = /^[\s\p{P}\p{S}]*$/u;

const UNIT =
  "(?:%|‰|小时|时|分钟|分|秒钟|秒|毫秒|天|日|周|个月|月|年|个|次|张|段|条|处|帧|页|项|人|行|倍|元|块|万|亿|k|K|M|B|ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|x|×|times|GB|MB|KB|TB|USD|CNY|RMB)";
const NUM = "\\d[\\d,，]*(?:\\.\\d+)?";
const NUMERIC = new RegExp(`^(?:[¥$€£₩]\\s*)?${NUM}\\s*${UNIT}?(?:\\s*${NUM}\\s*${UNIT})*$`, "u");
const SIGN = /^(?:[+＋\-−–±~～≈]|约|大约|近|超过|不到)\s*/u;

/** 一格是不是数值 */
export function isNumericCell(text: string): boolean {
  const body = text.replace(SIGN, "").replace(/\s*[（(][^）)]{0,12}[）)]$/u, "").trim();
  if (!body || !/\d/.test(body)) return false;
  return NUMERIC.test(body);
}

const DATE = "(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[/.]\\d{1,2}|\\d{1,2}月\\d{1,2}日)";
const CLOCK = "\\d{1,2}:\\d{2}(?::\\d{2})?";
const STAMP = `(?:${DATE}(?:\\s+${CLOCK})?|${CLOCK})`;
const TIME_CELL = new RegExp(`^${STAMP}(?:\\s*[–—\\-~～至到]\\s*${STAMP})?$`, "u");

/** 一格是不是日期 / 时刻 / 时间段 */
export function isTimeCell(text: string): boolean {
  return TIME_CELL.test(text.trim());
}

const rowsOf = (table: HNode): HNode[] => {
  const out: HNode[] = [];
  const walk = (node: HNode) => {
    for (const child of node.children ?? []) {
      if (child.type !== "element") continue;
      if (child.tagName === "tr") out.push(child);
      else if (child.tagName === "thead" || child.tagName === "tbody" || child.tagName === "tfoot") walk(child);
    }
  };
  walk(table);
  return out;
};
const cellsOf = (row: HNode): HNode[] => (row.children ?? []).filter((c) => c.type === "element" && (c.tagName === "td" || c.tagName === "th"));
const isBodyRow = (row: HNode) => cellsOf(row).some((c) => c.tagName === "td");

/** 模型写的对齐（align 属性或 style 里的 text-align） */
function alignOf(cell: HNode): string | null {
  const align = cell.properties?.align;
  if (typeof align === "string" && align) return align.toLowerCase();
  const style = cell.properties?.style;
  const m = typeof style === "string" ? /text-align\s*:\s*(\w+)/i.exec(style) : null;
  return m ? m[1].toLowerCase() : null;
}

export type ColumnKind = { first?: true; num?: true; time?: true; ev?: true };

/** 认出每一列的类别（单测用；rehypeTableCols 据此打属性） */
export function analyzeTableColumns(table: HNode): ColumnKind[] {
  const rows = rowsOf(table);
  const body = rows.filter(isBodyRow);
  const width = Math.max(0, ...rows.map((r) => cellsOf(r).length));
  const out: ColumnKind[] = [];
  for (let col = 0; col < width; col += 1) {
    const kind: ColumnKind = {};
    if (col === 0) kind.first = true;
    const cells = body.map((r) => cellsOf(r)[col]).filter((c): c is HNode => !!c);
    const infos = cells.map(cellInfo);
    const filled = infos.filter((i) => i.refs > 0 || !EMPTY_CELL.test(i.text));
    const texts = filled.filter((i) => i.text && !EMPTY_CELL.test(i.text)).map((i) => i.text);
    if (filled.length > 0 && filled.every((i) => i.refs > 0 && PUNCT_ONLY.test(i.text))) kind.ev = true;
    else if (filled.length > 0 && texts.filter(isTimeCell).length >= 0.7 * filled.length) kind.time = true;
    else if (col > 0 && filled.length >= 2 && texts.filter(isNumericCell).length >= 0.7 * filled.length) {
      const aligns = rows.map((r) => cellsOf(r)[col]).filter(Boolean).map((c) => alignOf(c!));
      if (!aligns.some((a) => a && a !== "right" && a !== "end")) kind.num = true;
    }
    out.push(kind);
  }
  return out;
}

function markTable(table: HNode) {
  const kinds = analyzeTableColumns(table);
  for (const row of rowsOf(table)) {
    cellsOf(row).forEach((cell, col) => {
      const kind = kinds[col];
      if (!kind) return;
      const props = (cell.properties ??= {});
      if (kind.first) props.dataFirst = "1";
      if (kind.num) props.dataNum = "1";
      if (kind.time) props.dataTime = "1";
      if (kind.ev) props.dataEv = "1";
    });
  }
}

/** rehype 插件：给回答里每张表格的列打上类别 */
export function rehypeTableCols() {
  return (tree: any): void => {
    const visit = (node: HNode) => {
      if (node.type === "element" && node.tagName === "table") {
        markTable(node);
        return;
      }
      node.children?.forEach(visit);
    };
    if (tree && typeof tree === "object") visit(tree as HNode);
  };
}

export default rehypeTableCols;
