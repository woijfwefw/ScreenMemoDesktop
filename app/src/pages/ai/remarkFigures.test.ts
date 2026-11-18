/**
 * remarkFigures（D03）：只在表格后、单独一行的引用处出图组（<sm-figs>）；段落 / 列表里顺带提到的只出 chip；
 * 整篇一组都没有时第一处兜底；图组带 data-anchors（引用它的那一行 / 那一句的锚点词，焦点裁切用）。
 * 用对话 4 的正文「形状」合成一段文字（不带用户数据）：表格一组 [14538, 14381]，末段 [2317, 2755, 2757] 不出图。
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

describe("remarkFigures：表格后、单独一行处插图组", () => {
  it("表格引用 2 张 → 表格后面跟一个 sm-figs（ids 按出现顺序）", () => {
    const tree = run(TABLE);
    expect(blocks(tree)).toEqual([["table"], ["figureGroup", "14538,14381", null]]);
    const group = tree.children![1];
    expect(group.data.hName).toBe(FIGS_TAG);
  });

  it("段落、列表里顺带提到的只出 chip，不插图组；表格里同一张不出第二次", () => {
    const md = ["开头一句 [frame:1]。", "", "- 第一项 [frame:2]", "- 第二项 [frame:1] [frame:3]", "", TABLE, "", "| 应用 | 证据 |", "|---|---|", "| C | [frame:14538] [frame:9] |"].join("\n");
    const tree = run(md);
    expect(blocks(tree)).toEqual([["paragraph"], ["list"], ["table"], ["figureGroup", "14538,14381", null], ["table"], ["figureGroup", "9", null]]);
  });

  it("单独一行的引用 → 段落换成图组（data-standalone）；全是已经出过的 id 时段落留着", () => {
    const md = ["结论一句 [frame:5]。", "", "[frame:7]", "", "[frame:7]", "", "[frame: 8, 9]"].join("\n");
    const tree = run(md);
    expect(blocks(tree)).toEqual([["paragraph"], ["figureGroup", "7", "1"], ["paragraph"], ["figureGroup", "8,9", "1"]]);
  });

  it("兜底：整篇一组都没有、但正文引用了帧 → 第一个含引用的块后面一组", () => {
    const md = ["没有引用的开头。", "", "首段样本 [frame:2317]，最后一段样本 [frame:2755, 2757]。", "", "- 列表里 [frame:3]"].join("\n");
    expect(blocks(run(md))).toEqual([["paragraph"], ["paragraph"], ["figureGroup", "2317,2755,2757", null], ["list"]]);
    // 流式中不兜底（表格可能还没来，先出图再收走会跳）
    expect(groups(run(md, { running: true }))).toEqual([]);
    // 有表格组时不兜底
    expect(groups(run(`${md}\n\n${TABLE}`))).toEqual(["14538,14381"]);
  });

  it("代码块里的引用不算；没有引用的块原样", () => {
    const md = ["```text", "[frame:1]", "```", "", "普通一段。", "", "`[frame:2]` 也不算。"].join("\n");
    expect(groups(run(md))).toEqual([]);
  });

  it("流式中（running）最后一块先不插：写完（后面出现下一块）或结束才插", () => {
    const head = `第一段。\n\n${TABLE}`;
    expect(groups(run(head, { running: true }))).toEqual([]);
    expect(groups(run(`${head}\n\n第三段`, { running: true }))).toEqual(["14538,14381"]);
    expect(groups(run(head, { running: false }))).toEqual(["14538,14381"]);
    // 单独一行的引用在最后一块：流式中先不换
    expect(blocks(run("[frame:3]", { running: true }))).toEqual([["paragraph"]]);
  });

  it("不开 figures 时（推理、摘要）不插", () => {
    expect(groups(run(`一段 [frame:1]。\n\n${TABLE}`, { figures: false }))).toEqual([]);
  });

  it("对话 4 的正文形状：表格后一组 [14538, 14381]，末段不出图", () => {
    const md = [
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
      "",
      "上周同期首段样本 [frame:2317]，最后一段样本 [frame:2755, 2757]，无法给出各应用用时。",
    ].join("\n");
    const tree = run(md);
    expect(groups(tree)).toEqual(["14538,14381"]);
    // 锚点 = 这一行除证据格外的文字：数字 + 单位、≥3 字母的拉丁词
    expect(anchorsOf(tree)).toEqual([
      {
        14538: ["24 分钟", "5 小时 54 分", "Claude"],
        14381: ["31 分钟", "4 小时 30 分", "ScreenMemo", "Electron"],
      },
    ]);
  });

  it("锚点：那一句的数字 + 单位、引号里的词；单独一行的借前一块的最后一句", () => {
    const fallback = run("前文不算 3 次。显示“近 7 天”共 24 分钟 [frame:1]。另一句不算 12 次。");
    expect(anchorsOf(fallback)).toEqual([{ 1: ["24 分钟", "近 7 天"] }]);
    const standalone = run("上一句不算 3 次。这张图里是 4h 30m 的 Chrome。\n\n[frame:2]");
    expect(anchorsOf(standalone)).toEqual([{ 2: ["4h 30m", "Chrome"] }]);
  });

  it("变成 hast 后是 <sm-figs data-ids data-standalone data-anchors>", () => {
    const md = `[frame:4]\n\n${TABLE}`;
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkFigures).use(remarkRehype);
    const hast = processor.runSync(processor.parse(md), md) as unknown as N;
    const figs = (hast.children ?? []).filter((n) => n.type === "element" && n.tagName === FIGS_TAG);
    expect(figs.map((n) => n.properties)).toEqual([
      { dataIds: "4", dataStandalone: "1", dataAnchors: "{}" },
      { dataIds: "14538,14381", dataAnchors: JSON.stringify({ 14538: ["24 分钟"], 14381: ["31 分钟"] }) },
    ]);
  });

  it("上限常量：一条回答最多 8 张大图", () => {
    expect(FIG_MAX).toBe(8);
  });
});
