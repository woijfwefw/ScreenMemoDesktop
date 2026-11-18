/**
 * rehypeTableCols：回答表格按列认出数字列 / 时间列 / 证据列 / 第一列，给格子打属性（answer.css 据此对齐、收窄）。
 */
import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { remarkEvidence } from "./remarkEvidence";
import { analyzeTableColumns, isNumericCell, isTimeCell, rehypeTableCols } from "./rehypeTableCols";

type H = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: H[] };

const hastOf = (md: string): H => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkRehype).use(rehypeTableCols);
  return processor.runSync(processor.parse(md), md) as unknown as H;
};
const find = (node: H, tag: string): H[] => [
  ...(node.type === "element" && node.tagName === tag ? [node] : []),
  ...(node.children ?? []).flatMap((c) => find(c, tag)),
];
const table = (rows: string[]) => rows.join("\n");
/** 每一列表头格子上的属性名（data*） */
const headerKinds = (md: string) =>
  find(find(hastOf(md), "thead")[0], "th").map((th) =>
    Object.keys(th.properties ?? {})
      .filter((k) => k.startsWith("data"))
      .sort(),
  );

describe("格子：数值 / 时间", () => {
  it("能认成数值：时长、百分比、千分位、币种、计数、带符号", () => {
    for (const v of ["24 分钟", "5 小时 54 分", "4h 30m", "35 min", "42%", "1,234", "¥12.5", "+1 小时 4 分", "−35 分钟", "约 3 次", "12 张", "$9.99", "0.5"]) {
      expect(isNumericCell(v), v).toBe(true);
    }
  });
  it("混着文字的不是数值", () => {
    for (const v of ["Claude", "大约一半时间", "5 小时左右在写代码", "11/14 17:25", "第 3 周", ""]) {
      expect(isNumericCell(v), v).toBe(false);
    }
  });
  it("能认成时间：日期 + 时刻、时刻、时间段、ISO 日期", () => {
    for (const v of ["11/14 17:25", "17:25", "13:05–14:20", "2026-11-14", "11/09–11/15", "2026-11-14 09:05"]) {
      expect(isTimeCell(v), v).toBe(true);
    }
    for (const v of ["下午", "24 分钟", "Claude 17:25"]) expect(isTimeCell(v), v).toBe(false);
  });
});

describe("列：数字列 / 时间列 / 证据列 / 第一列", () => {
  it("对话 4 的表格：时间列、模型写了右对齐的数字列照常是数字列、证据列", () => {
    const md = table([
      "| 应用 | 截图时点 | 今日 | 近 7 天 | 证据 |",
      "|---|---|---:|---:|---|",
      "| Claude | 11/14 17:25 | 24 分钟 | 5 小时 54 分 | [frame:14538] |",
      "| ScreenMemo（Electron） | 11/14 16:55 | 31 分钟 | 4 小时 30 分 | [frame:14381] |",
    ]);
    expect(headerKinds(md)).toEqual([["dataFirst"], ["dataTime"], ["dataNum"], ["dataNum"], ["dataEv"]]);
    // 表体格子也带同样的属性
    const firstRow = find(find(hastOf(md), "tbody")[0], "td").slice(0, 5);
    expect(firstRow.map((td) => Object.keys(td.properties ?? {}).filter((k) => k.startsWith("data")))).toEqual([
      ["dataFirst"],
      ["dataTime"],
      ["dataNum"],
      ["dataNum"],
      ["dataEv"],
    ]);
  });

  it("模型写了左 / 居中对齐时不加 data-num（以模型写的为准）", () => {
    const md = table(["| 应用 | 时长 | 次数 |", "|---|:---|:---:|", "| A | 24 分钟 | 3 次 |", "| B | 31 分钟 | 5 次 |"]);
    expect(headerKinds(md)).toEqual([["dataFirst"], [], []]);
  });

  it("第一列不会被标成数字；只有 1 个数值格的列不认；混着文字的列不认", () => {
    const md = table([
      "| 名次 | 时长 | 说明 | 备注 |",
      "|---|---|---|---|",
      "| 1 | 24 分钟 | 写代码 | 3 次 |",
      "| 2 | 31 分钟 | 看视频 | — |",
      "| 3 | 12 分钟 | 聊天 | 偶尔 |",
    ]);
    expect(headerKinds(md)).toEqual([["dataFirst"], ["dataNum"], [], []]);
    const one = table(["| 应用 | 时长 |", "|---|---|", "| A | 24 分钟 |"]);
    expect(headerKinds(one)).toEqual([["dataFirst"], []]);
  });

  it("「—」「-」当空格子：不拉低数字列的比例", () => {
    const md = table(["| 应用 | 今日 |", "|---|---|", "| A | 24 分钟 |", "| B | — |", "| C | 5 分钟 |"]);
    expect(headerKinds(md)).toEqual([["dataFirst"], ["dataNum"]]);
  });

  it("证据列：每个非空格子里只有引用（加空白和标点）；混着文字的不算", () => {
    const md = table(["| 应用 | 证据 | 说明 |", "|---|---|---|", "| A | [frame:1], [frame:2] | 看 [frame:3] |", "| B | [seg:4] | 文字 |", "| C |  | x |"]);
    expect(headerKinds(md)).toEqual([["dataFirst"], ["dataEv"], []]);
  });

  it("一整列「1.5 / 2.25 / 0.75」（小时）是数字列，不是时间列；夹着一个明确日期的「11.14」列照旧是时间列", () => {
    const hours = table(["| 应用 | 时长(小时) |", "|---|---|", "| A | 1.5 |", "| B | 2.25 |", "| C | 0.75 |"]);
    expect(headerKinds(hours)).toEqual([["dataFirst"], ["dataNum"]]);
    const first = table(["| 时长 | 应用 |", "|---|---|", "| 1.5 | A |", "| 2.25 | B |"]);
    expect(analyzeTableColumns(find(hastOf(first), "table")[0] as any)[0]).toEqual({ first: true });
    const dates = table(["| 日期 | 次数 |", "|---|---|", "| 11.14 | 3 |", "| 11/15 | 5 |"]);
    expect(analyzeTableColumns(find(hastOf(dates), "table")[0] as any)[0]).toEqual({ first: true, time: true });
  });

  it("analyzeTableColumns 直接用在 hast 表格上", () => {
    const md = table(["| 日期 | 次数 |", "|---|---|", "| 11/14 | 3 |", "| 11/15 | 5 |"]);
    expect(analyzeTableColumns(find(hastOf(md), "table")[0] as any)).toEqual([{ first: true, time: true }, { num: true }]);
  });
});

describe("D03 三线表：<colgroup> 稳定列宽", () => {
  const CONV4 = table([
    "| 应用 | 截图时点 | 今日 | 近 7 天 | 证据 |",
    "|---|---|---:|---:|---|",
    "| Claude | 11/14 17:25 | 24 分钟 | 5 小时 54 分 | [frame:14538] |",
    "| ScreenMemo（Electron） | 11/14 16:55 | 31 分钟 | 4 小时 30 分 | [frame:14381] |",
  ]);
  const colsOf = (md: string) => {
    const t = find(hastOf(md), "table")[0];
    const group = (t.children ?? []).find((c) => c.type === "element" && c.tagName === "colgroup");
    return { table: t, group, widths: (group?.children ?? []).map((c) => (c.properties?.style as string | undefined) ?? null) };
  };

  it("数字列 / 时间列 / 证据列按最长内容给宽（中日韩字记 2），第一列和文字列不给；colgroup 是 table 的第一个子节点", () => {
    const { table: t, group, widths } = colsOf(CONV4);
    expect(t.children?.[0]).toBe(group);
    expect(widths).toEqual([
      null,
      "width: calc(11ch + 14px)", // 「11/14 17:25」
      "width: calc(7ch + 14px)", // 「24 分钟」：2 位数字 + 1 个空格 + 2 个汉字（各记 2）
      "width: calc(12ch + 14px)", // 「5 小时 54 分」
      "width: calc(9ch + 14px)", // 同行有带日期的时间列：chip 省日期「[图标] 17:25」
    ]);
  });

  it("列数 ≤ 6 且有列给了宽度：table 加 data-layout=fixed；全是文字列时不加", () => {
    expect(colsOf(CONV4).table.properties?.dataLayout).toBe("fixed");
    const text = colsOf(table(["| 名称 | 说明 |", "|---|---|", "| A | 写代码 |", "| B | 看视频 |"]));
    expect(text.widths).toEqual([null, null]);
    expect(text.table.properties?.dataLayout).toBeUndefined();
    const wide = colsOf(table(["| a | b | c | d | e | f | g |", "|---|---|---|---|---|---|---|", "| x | 1 次 | 2 次 | 3 次 | 4 次 | 5 次 | 6 次 |", "| y | 1 次 | 2 次 | 3 次 | 4 次 | 5 次 | 6 次 |"]));
    expect(wide.table.properties?.dataLayout).toBeUndefined();
  });

  it("没有带日期的时间列：证据列的 chip 带日期，给宽一些；多帧 chip 加「2 张」", () => {
    const { widths } = colsOf(table(["| 应用 | 时长 | 证据 |", "|---|---|---|", "| A | 24 分钟 | [frame:1, 2] |", "| B | 31 分钟 | [frame:3] |"]));
    expect(widths[2]).toBe("width: calc(18ch + 14px)");
  });

  it("不给 th / td 加新的 data* 属性（表头属性和以前一样）", () => {
    expect(headerKinds(CONV4)).toEqual([["dataFirst"], ["dataTime"], ["dataNum"], ["dataNum"], ["dataEv"]]);
  });
});
