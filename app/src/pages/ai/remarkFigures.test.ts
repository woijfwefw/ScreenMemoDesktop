/**
 * remarkFigures（D03；fix2 R1–R3）：只在 AI 单独写成一行的引用处出图组（<sm-figs>）；段落 / 列表 / 表格里顺带提到的只出 chip；
 * 不在表格后自动插、不兜底；图组带 data-anchors（借前一块里引用这几张的那一行 / 那一句的锚点词，焦点裁切用）。
 * 用对话 4 的正文「形状」合成一段文字（不带用户数据）。
 */
import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkRehype from "remark-rehype";
import { remarkEvidence } from "./remarkEvidence";
import { remarkTimeList } from "./remarkTimeList";
import { FIGS_TAG, FIG_MAX, remarkFigures } from "./remarkFigures";

type N = { type: string; value?: string; children?: N[]; data?: any; [k: string]: any };

const run = (md: string, opts: { figures?: boolean; running?: boolean } = {}): N => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkEvidence).use(remarkTimeList);
  if (opts.figures !== false) processor.use(remarkFigures, { running: !!opts.running });
  return processor.runSync(processor.parse(md), md) as unknown as N;
};

/** 根节点下的块：[类型, 图组的 ids, standalone] */
const blocks = (tree: N) =>
  (tree.children ?? []).map((node) =>
    node.type === "figureGroup" ? [node.type, node.data.hProperties.dataIds, node.data.hProperties.dataStandalone ?? null] : [node.type],
  );
const groups = (tree: N) => (tree.children ?? []).filter((n) => n.type === "figureGroup").map((n) => n.data.hProperties.dataIds as string);
const anchorsOf = (tree: N) => (tree.children ?? []).filter((n) => n.type === "figureGroup").map((n) => JSON.parse(n.data.hProperties.dataAnchors));

const TABLE = ["| 应用 | 今日 | 证据 |", "|---|---:|---|", "| A | 24 分钟 | [frame:14538] |", "| B | 31 分钟 | [frame:14381] |"].join("\n");

describe("remarkFigures：只在 AI 单独写成一行的引用处插图组（fix2：不在表格后自动插、不兜底）", () => {
  it("表格里引用了截图：表格后**不**自动插图组（只出时刻 chip）", () => {
    expect(blocks(run(TABLE))).toEqual([["table"]]);
  });

  it("段落、列表、表格里顺带提到的只出 chip，不插图组", () => {
    const md = ["开头一句 [frame:1]。", "", "- 第一项 [frame:2]", "- 第二项 [frame:1] [frame:3]", "", TABLE, "", "| 应用 | 证据 |", "|---|---|", "| C | [frame:14538] [frame:9] |"].join("\n");
    expect(blocks(run(md))).toEqual([["paragraph"], ["list"], ["table"], ["table"]]);
  });

  it("单独一行的引用 → 段落换成图组（data-standalone）；全是已经出过的 id 时段落留着", () => {
    const md = ["结论一句 [frame:5]。", "", "[frame:7]", "", "[frame:7]", "", "[frame: 8, 9]"].join("\n");
    const tree = run(md);
    expect(blocks(tree)).toEqual([["paragraph"], ["figureGroup", "7", "1"], ["paragraph"], ["figureGroup", "8,9", "1"]]);
    expect(tree.children![1].data.hName).toBe(FIGS_TAG);
  });

  it("不兜底：整篇一组都没有、正文引用了帧 → 照样一组都没有", () => {
    const md = ["没有引用的开头。", "", "首段样本 [frame:2317]，最后一段样本 [frame:2755, 2757]。", "", "- 列表里 [frame:3]"].join("\n");
    expect(groups(run(md))).toEqual([]);
    expect(groups(run(md, { running: true }))).toEqual([]);
  });

  it("代码块里的引用不算；没有引用的块原样", () => {
    const md = ["```text", "[frame:1]", "```", "", "普通一段。", "", "`[frame:2]` 也不算。"].join("\n");
    expect(groups(run(md))).toEqual([]);
  });

  it("流式中（running）最后一块先不插：写完（后面出现下一块）或结束才插", () => {
    const head = `第一段。\n\n[frame:3]`;
    expect(blocks(run(head, { running: true }))).toEqual([["paragraph"], ["paragraph"]]);
    expect(groups(run(`${head}\n\n第三段`, { running: true }))).toEqual(["3"]);
    expect(groups(run(head, { running: false }))).toEqual(["3"]);
  });

  it("不开 figures 时（推理、摘要）不插", () => {
    expect(groups(run(`一段 [frame:1]。\n\n[frame:2]\n\n${TABLE}`, { figures: false }))).toEqual([]);
  });

  it("对话 4 的正文形状：原样（AI 没另起一行写引用）不出图；在表格下另起一行写 [frame:14538, 14381] → 一组，锚点借表格行（读得清「5 小时 54 分」）", () => {
    const head = [
      "第一段结论。",
      "",
      "- **11/12 17:46–19:49 [seg:207]** 第一项。",
      "- **11/13 13:19–14:03 [seg:357]** 第二项。",
      "",
      "下面两组：",
      "",
      "| 应用 | 截图时点 | 今日 | 近 7 天 | 证据 |",
      "|---|---|---:|---:|---|",
      "| Claude | 11/14 17:25 | 24 分钟 | 5 小时 54 分 | [frame:14538] |",
      "| ScreenMemo（Electron） | 11/14 16:55 | 31 分钟 | 4 小时 30 分 | [frame:14381] |",
    ];
    const tail = ["", "上周同期首段样本 [frame:2317]，最后一段样本 [frame:2755, 2757]，无法给出各应用用时。"];
    expect(groups(run([...head, ...tail].join("\n")))).toEqual([]);
    const tree = run([...head, "", "[frame:14538, 14381]", ...tail].join("\n"));
    expect(blocks(tree).map((b) => b[0])).toEqual(["paragraph", "list", "paragraph", "table", "figureGroup", "paragraph"]);
    expect(groups(tree)).toEqual(["14538,14381"]);
    // 锚点 = 引用这几张的那几行除证据格外的文字：数字 + 单位、≥3 字母的拉丁词（和原来「表格后出图」的一样）
    expect(anchorsOf(tree)).toEqual([
      {
        14538: ["24 分钟", "5 小时 54 分", "Claude"],
        14381: ["31 分钟", "4 小时 30 分", "ScreenMemo", "Electron"],
      },
    ]);
  });

  it("锚点：单独一行借前一块里引用这几张的那一句；前一块没引用它们时借前一块的最后一句", () => {
    const cited = run("前文不算 3 次。显示“近 7 天”共 24 分钟 [frame:1]。另一句不算 12 次。\n\n[frame:1]");
    expect(anchorsOf(cited)).toEqual([{ 1: ["24 分钟", "近 7 天"] }]);
    const standalone = run("上一句不算 3 次。这张图里是 4h 30m 的 Chrome。\n\n[frame:2]");
    expect(anchorsOf(standalone)).toEqual([{ 2: ["4h 30m", "Chrome"] }]);
  });

  it("变成 hast 后是 <sm-figs data-ids data-standalone data-anchors>", () => {
    const md = `[frame:4]\n\n${TABLE}\n\n[frame:14538, 14381]`;
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkFigures).use(remarkRehype);
    const hast = processor.runSync(processor.parse(md), md) as unknown as N;
    const figs = (hast.children ?? []).filter((n) => n.type === "element" && n.tagName === FIGS_TAG);
    expect(figs.map((n) => n.properties)).toEqual([
      { dataIds: "4", dataStandalone: "1", dataAnchors: "{}" },
      { dataIds: "14538,14381", dataStandalone: "1", dataAnchors: JSON.stringify({ 14538: ["24 分钟"], 14381: ["31 分钟"] }), dataBefore: "4" },
    ]);
  });

  it("data-before：前面几组的 id（「1,2;3」，整条回答的大图名额按单独一行的引用数）；句子 / 表格里的引用不算一组", () => {
    const md = ["看了 [frame:9] 和 [frame:10]。", "[frame:1, 2]", "| a | b |\n|---|---|\n| x | [frame:11] |", "[frame:3]", "[frame:4]"].join("\n\n");
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkFigures).use(remarkRehype);
    const hast = processor.runSync(processor.parse(md), md) as unknown as N;
    const figs = (hast.children ?? []).filter((n) => n.type === "element" && n.tagName === FIGS_TAG);
    expect(figs.map((n) => [n.properties.dataIds, n.properties.dataBefore ?? null])).toEqual([
      ["1,2", null],
      ["3", "1,2"],
      ["4", "1,2;3"],
    ]);
  });

  it("上限常量：一条回答最多 8 张大图", () => {
    expect(FIG_MAX).toBe(8);
  });
});
