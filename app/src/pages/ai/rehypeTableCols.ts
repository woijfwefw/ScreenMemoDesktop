/**
 * 回答里的 Markdown 表格：按列认出数字列 / 时间列 / 证据列，给这一列的每个格子（含表头）打上属性，
 * 样式在 answer.css 的 .aim-table（数字右对齐、等宽数字、不折行；证据列收窄；第一列加重）。
 *
 *   data-first  第 1 列（对象：应用、日期…）
 *   data-num    第 1 列以外；非空格子 ≥ 2 个，且 ≥ 70% 是数值（整数 / 小数 / 千分位 / 百分号、带 + − ± ~ ≈ 约、
 *               时长「5 小时 54 分」「24 分钟」「4h 30m」「35 min」、计数「12 次」「3 张」、币种）；「—」「-」当空格子。
 *               模型在分隔行写了左 / 居中对齐（:--- / :---:）时不加，以模型写的为准；写了右对齐（---:）和数字列一致，照常加
 *   data-time   非空格子 ≥ 70% 是日期或时刻（「11/14 17:25」「17:25」「13:05–14:20」「2026-11-14」）；认出来的全是「1.5」「2.25」这种
 *               「数字.数字」时不算（和小数分不开，落到数字列的判断）
 *   data-ev     每个非空格子里只有截图 / 动态 / 网页引用（加空白和标点）
 *
 * 格子的文字去掉 sm-evidence / sm-seg / sm-web 元素再看（[app:] 标记算它的应用名）。所有 Markdown 实例都跑。
 *
 * D03 三线表的稳定列宽：给 table 插一个 <colgroup>——数字列 / 时间列 / 证据列按这一列最长内容的字符数（中日韩字记 2）给
 * `width: calc(Nch + 14px)`（14px = 格子右内距），第一列和文字列不给宽度（分剩下的）；有列给了宽度、且列数 ≤ 6 时
 * table 加 data-layout="fixed"（table-layout: fixed），几行的数字列、chip 列上下对齐，不随内容跳。
 * 证据列的 chip 宽按引用估：表里有带日期的时间列时同一行的 chip 省日期（「17:25」），否则带日期（「11/14 17:25」）。
 * 不给 th / td 加新的 data* 属性、不改 ColumnKind（老测试锁着）；日期 / 时刻的写法和 timeSyntax 共用（isTimeCell 行为不变）。
 */
import { CLOCK_LOOSE, DATE_NUM, isDottedPair } from "./timeSyntax";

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

const STAMP = `(?:${DATE_NUM}(?:\\s+${CLOCK_LOOSE})?|${CLOCK_LOOSE})`;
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
    const timeTexts = texts.filter(isTimeCell);
    if (filled.length > 0 && filled.every((i) => i.refs > 0 && PUNCT_ONLY.test(i.text))) kind.ev = true;
    // 认得出的时间格全是「数字.数字」（1.5 / 2.25 小时）：和小数分不开，按数字列算，不当时间列
    else if (filled.length > 0 && timeTexts.length >= 0.7 * filled.length && !timeTexts.every(isDottedPair)) kind.time = true;
    else if (col > 0 && filled.length >= 2 && texts.filter(isNumericCell).length >= 0.7 * filled.length) {
      const aligns = rows.map((r) => cellsOf(r)[col]).filter(Boolean).map((c) => alignOf(c!));
      if (!aligns.some((a) => a && a !== "right" && a !== "end")) kind.num = true;
    }
    out.push(kind);
  }
  return out;
}

/** 字符宽度（按 ch 记）：中日韩、全角字记 2，其它记 1 */
export function charUnits(text: string): number {
  let n = 0;
  for (const ch of text) n += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u.test(ch) ? 2 : 1;
  return n;
}

/** chip 的估宽（ch）：截图 chip「[图标] 17:25」/「[图标] 11/14 17:25」，多张加「2 张」；动态 chip「[图标] 11/12 17:46–19:49」；网页 chip */
function refUnits(cell: HNode, dated: boolean): number {
  let n = 0;
  let refs = 0;
  const walk = (node: HNode) => {
    if (node.type !== "element" && node.type !== "root") return;
    if (node.tagName === "sm-evidence") {
      const ids = String(node.properties?.dataIds ?? "").split(",").filter(Boolean).length;
      n += (dated ? 9 : 14) + (ids > 1 ? 4 : 0);
      refs += 1;
      return;
    }
    if (node.tagName === "sm-seg") {
      n += dated ? 16 : 22;
      refs += 1;
      return;
    }
    if (node.tagName === "sm-web") {
      n += 16;
      refs += 1;
      return;
    }
    node.children?.forEach(walk);
  };
  cell.children?.forEach(walk);
  return n + Math.max(0, refs - 1);
}

/** 稳定列宽：数字列 / 时间列 / 证据列的宽度（ch，含 chip 的估宽），其它列 null */
export function columnWidths(table: HNode, kinds: readonly ColumnKind[] = analyzeTableColumns(table)): (number | null)[] {
  const rows = rowsOf(table);
  const body = rows.filter(isBodyRow);
  // 表里有带日期的时间列：同一行的 chip 省日期
  const dated = kinds.some((k, col) => k.time && body.some((r) => /\d\s*[/.月-]\s*\d/u.test(cellInfo(cellsOf(r)[col] ?? { type: "root" }).text)));
  return kinds.map((kind, col) => {
    if (kind.first || !(kind.num || kind.time || kind.ev)) return null;
    let max = 0;
    for (const row of rows) {
      const cell = cellsOf(row)[col];
      if (!cell) continue;
      const units = charUnits(cellInfo(cell).text) + (kind.ev ? refUnits(cell, dated) : 0);
      max = Math.max(max, units);
    }
    return max > 0 ? Math.min(max, 40) : null;
  });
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
  if ((table.children ?? []).some((c) => c.type === "element" && c.tagName === "colgroup")) return;
  const widths = columnWidths(table, kinds);
  if (widths.length === 0) return;
  const colgroup: HNode = {
    type: "element",
    tagName: "colgroup",
    properties: {},
    children: widths.map((w) => ({ type: "element", tagName: "col", properties: w != null ? { style: `width: calc(${w}ch + 14px)` } : {}, children: [] })),
  };
  table.children = [colgroup, ...(table.children ?? [])];
  if (widths.length <= 6 && widths.some((w) => w != null)) table.properties = { ...(table.properties ?? {}), dataLayout: "fixed" };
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
