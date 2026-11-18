/**
 * rehypeAgenda（规格 §3.4「议程式证据列表」）：时间列表的每项 → li.aim-ag；<sm-time> 提成第一个子节点，其余内容包进 div.aim-ag-x；
 * sm-time 带上一项的原始日期 / 段 id（data-prev-date / data-prev-seg）。紧凑列表、松散列表都认；remarkTimeList 的 mdast 不变。
 */
import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { remarkEvidence } from "./remarkEvidence";
import { remarkTimeList } from "./remarkTimeList";
import { rehypeAgenda } from "./rehypeAgenda";

type H = { type: string; tagName?: string; value?: string; properties?: Record<string, any>; children?: H[] };

const hastOf = (md: string): H => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkTimeList).use(remarkRehype).use(rehypeAgenda);
  return processor.runSync(processor.parse(md), md) as unknown as H;
};
const find = (node: H, tag: string): H[] => [...(node.type === "element" && node.tagName === tag ? [node] : []), ...(node.children ?? []).flatMap((c) => find(c, tag))];
const elements = (node: H) => (node.children ?? []).filter((c) => c.type === "element");
const text = (node: H): string => (node.type === "text" ? String(node.value ?? "") : (node.children ?? []).map(text).join(""));

const CONV4 = [
  "- **11/12 17:46–19:49 [seg:207]** 在 Codex 跟进 [frame:1]。",
  "- **11/14 14:24–15:10 [seg:375]** 主要在 Chrome。",
  "- **11/14 16:48–18:00 [seg:530]** 在 Claude 整理需求。",
].join("\n");

describe("rehypeAgenda", () => {
  it("li.aim-ag：sm-time 是第一个子节点，其余内容在 div.aim-ag-x 里", () => {
    const items = find(hastOf(CONV4), "li");
    expect(items).toHaveLength(3);
    for (const li of items) {
      expect(li.properties?.className).toContain("aim-ag");
      const kids = elements(li);
      expect(kids.map((k) => k.tagName)).toEqual(["sm-time", "div"]);
      expect(kids[1].properties?.className).toEqual(["aim-ag-x"]);
      // li 里除了这两个元素没有别的（空白也收进去了）
      expect((li.children ?? []).length).toBe(2);
    }
    expect(text(elements(items[0])[1])).toBe("在 Codex 跟进。");
    expect(find(elements(items[0])[1], "sm-evidence")).toHaveLength(1);
  });

  it("sm-time 带上一项的原始日期 / 段 id；第一项没有", () => {
    const times = find(hastOf(CONV4), "sm-time");
    expect(times.map((t) => [t.properties?.dataDate, t.properties?.dataSeg, t.properties?.dataPrevDate ?? null, t.properties?.dataPrevSeg ?? null])).toEqual([
      ["11/12", "207", null, null],
      ["11/14", "375", "11/12", "207"],
      ["11/14", "530", "11/14", "375"],
    ]);
  });

  it("松散列表（li > p）也认：时间从段落里提出来，段落留在正文那一列", () => {
    const md = ["- 13:05–14:20 [seg:88] 看课", "", "- 14:30–15:25 [seg:90] 改海报", "", "  第二段"].join("\n");
    const items = find(hastOf(md), "li");
    expect(elements(items[0]).map((k) => k.tagName)).toEqual(["sm-time", "div"]);
    const body = elements(items[1])[1];
    expect(elements(body).map((k) => k.tagName)).toEqual(["p", "p"]);
    expect(text(elements(body)[0])).toBe("改海报");
  });

  it("个别不以时间开头的项：li.aim-ag.is-plain，内容同样在 div.aim-ag-x 里；不跟着它算「上一项」", () => {
    const md = ["- 13:05 一件事", "- 没有时间的一项", "- 14:00 另一件事"].join("\n");
    const items = find(hastOf(md), "li");
    expect(items[1].properties?.className).toEqual(["aim-ag", "is-plain"]);
    expect(elements(items[1]).map((k) => k.tagName)).toEqual(["div"]);
    const times = find(hastOf(md), "sm-time");
    expect(times.map((t) => t.properties?.dataStart)).toEqual(["13:05", "14:00"]);
  });

  it("不是时间列表的列表不动", () => {
    const items = find(hastOf("- 一\n- 二"), "li");
    expect(items.map((li) => li.properties?.className ?? null)).toEqual([null, null]);
  });
});
