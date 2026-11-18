/**
 * remarkSentences（规格 §3.4「句子高亮」）：段落按句末标点切句，含引用（chip、动态、裸时间）的那一句包成 span.aim-sent；
 * 加粗 / 斜体 / nowrap 容器当原子不拆；只有引用的段落（单独一行的 [frame:…]）不包；句子两头的空白留在外面。
 */
import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { remarkEvidence } from "./remarkEvidence";
import { remarkBareTimes } from "./remarkBareTimes";
import { remarkSentences, splitSentences } from "./remarkSentences";

type N = { type: string; value?: string; children?: N[]; data?: any; [k: string]: any };

const run = (md: string): N => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkBareTimes).use(remarkSentences);
  return processor.runSync(processor.parse(md), md) as unknown as N;
};
const all = (node: N, type: string): N[] => [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((c) => all(c, type))];
const text = (node: N): string => (typeof node.value === "string" ? node.value : (node.children ?? []).map(text).join(""));
const sentences = (md: string) => all(run(md), "sentence").map(text);

describe("切句", () => {
  it("中文句末「。！？；」、英文「. ! ? ;」后面跟空白 / 结尾；小数、版本号不切；句末的右引号跟着前一句", () => {
    const pieces = splitSentences([{ type: "text", value: "第一句。第二句「引号。」第三句 1.5 小时！Done. v2.1 ok? 最后" }]).map((s) => s.map(text).join(""));
    expect(pieces).toEqual(["第一句。", "第二句「引号。」", "第三句 1.5 小时！", "Done.", " v2.1 ok?", " 最后"]);
  });

  it("加粗、nowrap 容器当原子：里面的标点不切", () => {
    const pieces = splitSentences([
      { type: "text", value: "前一句。看 " },
      { type: "strong", children: [{ type: "text", value: "加粗。里面" }] },
      { type: "text", value: " 结束。" },
    ]).map((s) => s.length);
    expect(pieces).toEqual([1, 3]);
  });
});

describe("插件", () => {
  it("只包含引用的那一句（截图 chip、动态、裸时间）", () => {
    expect(sentences("前文不相干。首段样本显示 Claude [frame:2317]，最后一段 [frame:2755, 2757]。后文也不相干。")).toEqual([
      "首段样本显示 Claude，最后一段。", // chip 前的空白由 remarkEvidence 去掉（chip 自己有左外边距）
    ]);
    expect(sentences("看了动态 [seg:88]。然后 14:55–15:00 间穿插查看。无关。")).toEqual(["看了动态 。", "然后 14:55–15:00 间穿插查看。"]);
  });

  it("句子两头的空白留在外面；节点是 <span class=\"aim-sent\">", () => {
    const tree = run("First thing. Then [frame:1] here. Last.");
    const para = all(tree, "paragraph")[0];
    expect(para.children!.map((n) => (n.type === "sentence" ? `[${text(n)}]` : text(n))).join("")).toBe("First thing. [Then here.] Last.");
    const md = "说明 [frame:1]。";
    const processor = unified().use(remarkParse).use(remarkEvidence).use(remarkSentences).use(remarkRehype);
    const hast = processor.runSync(processor.parse(md), md) as unknown as N;
    const span = all(hast, "element").find((n) => n.tagName === "span" && n.properties?.className?.includes("aim-sent"));
    expect(span).toBeTruthy();
  });

  it("单独一行的引用、没有引用的段落、表格、标题不包", () => {
    expect(sentences("[frame:7]")).toEqual([]);
    expect(sentences("[frame:7] [frame:8]")).toEqual([]);
    expect(sentences("没有引用。")).toEqual([]);
    expect(sentences("| a | b |\n|---|---|\n| x [frame:1] | y |")).toEqual([]);
    expect(sentences("## 标题 [frame:1]")).toEqual([]);
  });

  it("列表项、引用块里的段落也包", () => {
    expect(sentences("- 第一项 [frame:1]。第二句。\n\n> 引用里 [frame:2]。")).toEqual(["第一项。", "引用里。"]);
  });

  it("文字不丢、不重复（切句前后整段文字一样）", () => {
    const md = "上周同期 11/09 00:00–11/10 16:24 只有 16 条动态；首段样本 Claude [frame:2317]，最后一段 [frame:2755, 2757]，无法给出用时。";
    const before = unified().use(remarkParse).use(remarkEvidence).use(remarkBareTimes);
    const plain = text(before.runSync(before.parse(md), md) as unknown as N);
    expect(text(run(md))).toBe(plain);
    expect(sentences(md)).toEqual(["上周同期 11/09 00:00–11/10 16:24 只有 16 条动态；", "首段样本 Claude，最后一段，无法给出用时。"]);
  });
});

describe("和时间列表一起", () => {
  it("时间列表的时间槽留在句子外面（rehypeAgenda 要把它提成列表项的第一个子节点）", async () => {
    const { remarkTimeList } = await import("./remarkTimeList");
    const md = ["- **11/14 14:24–15:10 [seg:375]** 主要在 Chrome，14:55–15:00 间穿插查看。", "- **11/14 16:48–18:00 [seg:530]** 整理需求。"].join("\n");
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkTimeList).use(remarkBareTimes).use(remarkSentences);
    const tree = processor.runSync(processor.parse(md), md) as unknown as N;
    const first = all(tree, "paragraph")[0];
    expect(first.children!.map((n) => n.type)).toEqual(["timeSlot", "sentence"]);
    expect(text(first.children![1])).toBe("主要在 Chrome，14:55–15:00 间穿插查看。");
  });
});
