/**
 * remarkBareTimes（规格 §3.4「裸时间」）：只认带时刻的写法、前后要有边界、跳过代码 / 链接 / 标题 / 表头 / 时间列表拿走的时间，
 * 起止都带秒的跨天区间整段一个节点，data-ctx-date = 同一段前面最近的显式日期。对话 4 正文的形状（不带用户数据）。
 */
import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkRehype from "remark-rehype";
import { remarkEvidence } from "./remarkEvidence";
import { remarkTimeList } from "./remarkTimeList";
import { WHEN_TAG, findBareTimes, remarkBareTimes } from "./remarkBareTimes";

type N = { type: string; value?: string; children?: N[]; data?: any; [k: string]: any };

const run = (md: string): N => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkEvidence).use(remarkTimeList).use(remarkBareTimes);
  return processor.runSync(processor.parse(md), md) as unknown as N;
};
const all = (node: N, type: string): N[] => [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((c) => all(c, type))];
const texts = (md: string) => all(run(md), "bareTime").map((n) => n.text);

describe("匹配", () => {
  it("HH:MM(:SS)、时段、日期 + 时刻、跨天的起止（起点也带秒）", () => {
    expect(findBareTimes("记录覆盖 11/10 13:55:53–11/14 23:20:08；")).toEqual([
      { index: 5, text: "11/10 13:55:53–11/14 23:20:08", date: "11/10", start: "13:55:53", end: "23:20:08", endDate: "11/14" },
    ]);
    expect(findBareTimes("14:55–15:00 间穿插")).toMatchObject([{ text: "14:55–15:00", start: "14:55", end: "15:00" }]);
    expect(findBareTimes("上周同期 11/09 00:00–11/10 16:24 只有")).toMatchObject([{ date: "11/09", start: "00:00", end: "16:24", endDate: "11/10" }]);
    expect(findBareTimes("at Nov 14 17:25, then 9:05 AM")).toMatchObject([
      { text: "Nov 14 17:25", date: "Nov 14", start: "17:25" },
      { text: "9:05 AM", start: "9:05 AM" },
    ]);
    expect(findBareTimes("2026-11-14 09:05 和 13:05 至 14:20")).toMatchObject([
      { date: "2026-11-14", start: "09:05" },
      { start: "13:05", end: "14:20" },
    ]);
  });

  it("纯日期、日期段不认", () => {
    expect(findBareTimes("没有 11/09、11/15 动态，不等于 11/09–11/15 完整上周")).toEqual([]);
  });

  it("前后要有边界：不认 v1.13:05、13:05pm2、比分 8/10、半截的 13:5", () => {
    for (const text of ["版本 v1.13:05", "1.13:05", "13:05pm2", "测验 8/10", "写到 13:5", "a13:05", "13:05:9", "13:05.5"]) {
      expect(findBareTimes(text), text).toEqual([]);
    }
    expect(findBareTimes("（14:55）")).toMatchObject([{ text: "14:55" }]);
  });

  it("紧贴汉字（中文回答常不留空格）：整段认出来，不漏、不切成半截、不丢开始的日期", () => {
    expect(findBareTimes("在14:55打开了微信")).toMatchObject([{ text: "14:55", start: "14:55" }]);
    // 时段整段一个节点（以前只认出「14:55」，「–15:00」留成普通文字）
    expect(findBareTimes("14:55–15:00之间")).toEqual([{ index: 0, text: "14:55–15:00", start: "14:55", end: "15:00" }]);
    expect(findBareTimes("11月14日17:25")).toMatchObject([{ text: "11月14日17:25", date: "11月14日", start: "17:25" }]);
    expect(findBareTimes("11/14 17:25看了")).toMatchObject([{ text: "11/14 17:25", date: "11/14", start: "17:25" }]);
    // 「从…到…」：开始的日期 11/10 还在
    expect(findBareTimes("从11/10 13:55到11/14 23:20")).toMatchObject([{ text: "11/10 13:55到11/14 23:20", date: "11/10", start: "13:55", end: "23:20", endDate: "11/14" }]);
    // 韩文、日文同理
    expect(findBareTimes("14:55에 열었다")).toMatchObject([{ text: "14:55" }]);
    // AM / PM 紧贴汉字：PM 不丢
    expect(findBareTimes("3:05 PM在微信")).toMatchObject([{ text: "3:05 PM", start: "3:05 PM" }]);
    // 空格分词的文字照旧要边界
    for (const text of ["v1.13:05", "a13:05", "13:05pm2", "в13:05", "13:05abc"]) expect(findBareTimes(text), text).toEqual([]);
  });

  it("纯日期紧贴汉字也记作上下文日期：「在11/14看了 9:05 的会」→ 9:05 认 11/14", () => {
    const tree = run("在11/14看了 9:05 的会。");
    expect(all(tree, "bareTime").map((n) => [n.text, n.ctxDate ?? null])).toEqual([["9:05", "11/14"]]);
  });
});

describe("插件", () => {
  it("跳过代码、行内代码、公式、链接、标题、GFM 表头那一行", () => {
    const md = [
      "## 14:00 的标题",
      "",
      "行内 `13:05`，链接 [14:20](https://example.com)，公式 $15:30$，正文 16:45。",
      "",
      "```",
      "17:00",
      "```",
      "",
      "| 18:00 | 时刻 |",
      "|---|---|",
      "| A | 19:05 |",
    ].join("\n");
    expect(texts(md)).toEqual(["16:45", "19:05"]);
  });

  it("时间列表开头的时间已经被时间槽拿走；项里的其它时间照认", () => {
    const md = ["- **11/14 14:24–15:10 [seg:375]** 主要在看视频，14:55–15:00 间穿插查看进度。", "- **11/14 16:48–18:00 [seg:530]** 整理需求。"].join("\n");
    expect(texts(md)).toEqual(["14:55–15:00"]);
  });

  it("nowrap 容器里（时间后面紧跟 chip）也找", () => {
    const tree = run("截图时点 17:25 [frame:14538]");
    const wrap = all(tree, "evNowrap")[0];
    expect(wrap.children!.map((n) => n.type)).toEqual(["bareTime", "evidence"]);
  });

  it("data-ctx-date：同一段里前面最近的显式日期（自己写了日期的不带）；每段各算各的", () => {
    const tree = run("11/14 那天 9:05 开会，13:05–14:20 写代码。11/15 18:00 下班。\n\n第二段 20:00。");
    expect(all(tree, "bareTime").map((n) => [n.text, n.date ?? null, n.ctxDate ?? null])).toEqual([
      ["9:05", null, "11/14"],
      ["13:05–14:20", null, "11/14"],
      ["11/15 18:00", "11/15", null],
      ["20:00", null, null],
    ]);
  });

  it("hast：<sm-when data-text data-date data-start data-end data-end-date data-ctx-date>，文字原样", () => {
    const md = "记录覆盖 11/10 13:55:53–11/14 23:20:08；11/14 起 14:55–15:00。";
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkEvidence).use(remarkBareTimes).use(remarkRehype);
    const hast = processor.runSync(processor.parse(md), md) as unknown as N;
    const whens: N[] = [];
    const walk = (n: N) => {
      if (n.type === "element" && n.tagName === WHEN_TAG) whens.push(n);
      n.children?.forEach(walk);
    };
    walk(hast);
    expect(whens.map((n) => n.properties)).toEqual([
      { dataText: "11/10 13:55:53–11/14 23:20:08", dataDate: "11/10", dataStart: "13:55:53", dataEnd: "23:20:08", dataEndDate: "11/14" },
      { dataText: "14:55–15:00", dataStart: "14:55", dataEnd: "15:00", dataCtxDate: "11/14" },
    ]);
    expect(whens.map((n) => n.children?.[0]?.value)).toEqual(["11/10 13:55:53–11/14 23:20:08", "14:55–15:00"]);
  });

  it("对话 4 的正文：带时刻的三处是候选，纯日期的不是", () => {
    const md = [
      "上周无法可靠统计。记录覆盖 11/10 13:55:53–11/14 23:20:08；没有 11/09、11/15 动态，无 `skipped_excluded` 等提示。",
      "",
      "- **11/12 17:46–19:49 [seg:207]** 在 Codex 跟进。",
      "- **11/14 14:24–15:10 [seg:375]** 主要在 Chrome，14:55–15:00 间穿插查看。",
      "",
      "屏幕上直接显示的计时数字，**均为周六当时的滚动“近 7 天”，不等于 11/09–11/15 完整上周**：",
      "",
      "上周同期 11/09 00:00–11/10 16:24 只有 16 条动态。",
    ].join("\n");
    expect(texts(md)).toEqual(["11/10 13:55:53–11/14 23:20:08", "14:55–15:00", "11/09 00:00–11/10 16:24"]);
  });
});
