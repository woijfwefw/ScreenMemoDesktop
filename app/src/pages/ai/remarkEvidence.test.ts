/**
 * M4 Answer：引用协议的 remark 插件（规格 §14.6 remarkEvidence.test.ts）+ 时间列表、chart-v1 / timeline-v1 围栏状态（data-open、data-nth）、流式中藏半截围栏开头。
 * - [frame: 12, 15]、【frame:12】、[seg:88]、[web:5]、[app:微信|com.tencent] 都能识别；
 * - 裸 #123 和 PR #84 保持原文；代码块不解析；
 * - 列表、表格不被切断（引用是行内节点，块结构不变）；
 * - 时间开头的列表（≥2 项）变成时间槽，[seg:] 变成时间槽上的动态引用。
 */
import { describe, expect, it, vi } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { parseIds, remarkEvidence, remarkFenceState, splitEvidence, splitTailWord } from "./remarkEvidence";
import { matchTimeHead, remarkTimeList } from "./remarkTimeList";

type N = { type: string; value?: string; children?: N[]; [k: string]: any };

const run = (md: string, withTimeList = false): N => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkEvidence);
  if (withTimeList) processor.use(remarkTimeList);
  return processor.runSync(processor.parse(md), md) as unknown as N;
};

const all = (node: N, type: string): N[] => [
  ...(node.type === type ? [node] : []),
  ...(node.children ?? []).flatMap((child) => all(child, type)),
];
const text = (node: N): string => (typeof node.value === "string" ? node.value : (node.children ?? []).map(text).join(""));

describe("remarkEvidence：识别", () => {
  it("[frame: 12, 15]、【frame:12】、[seg:88]、[web:5]、[app:微信|com.tencent]", () => {
    const tree = run("看了 [frame: 12, 15]，又看了【frame:12】，动态 [seg:88]，网页 [web:5]，应用 [app:微信|com.tencent] 和 [app: Figma]。");
    expect(all(tree, "evidence").map((n) => n.frameIds)).toEqual([[12, 15], [12]]);
    expect(all(tree, "segRef").map((n) => n.segmentId)).toEqual([88]);
    expect(all(tree, "webRef").map((n) => n.webId)).toEqual([5]);
    expect(all(tree, "appMark").map((n) => [n.name, n.appId])).toEqual([
      ["微信", "com.tencent"],
      ["Figma", undefined],
    ]);
    // 节点带 hast 映射
    expect(all(tree, "evidence")[0].data).toMatchObject({ hName: "sm-evidence", hProperties: { dataIds: "12,15" } });
    expect(all(tree, "appMark")[0].data).toMatchObject({ hName: "sm-app", hProperties: { dataName: "微信", dataApp: "com.tencent" } });
  });

  it("容错：全角冒号、#、顿号、大小写", () => {
    expect(all(run("见【Frame：#7、8】"), "evidence").map((n) => n.frameIds)).toEqual([[7, 8]]);
    expect(parseIds("12, 15 ,#16")).toEqual([12, 15, 16]);
    expect(parseIds("12a")).toEqual([]);
    expect(parseIds("abc")).toEqual([]);
  });

  it("相邻的几处（只隔空白）并成一组；隔了文字的不并", () => {
    expect(all(run("结论 [frame:1] [frame:2] [frame: 3]"), "evidence").map((n) => n.frameIds)).toEqual([[1, 2, 3]]);
    expect(all(run("甲 [frame:1]，乙 [frame:2]"), "evidence").map((n) => n.frameIds)).toEqual([[1], [2]]);
  });

  it("裸 #123、PR #84、写错的标记保持原文", () => {
    const md = "动态事件 #123 和 PR #84 合并了，[frame: abc] 和 [frame:] 不是引用，[note:12] 也不是。";
    const tree = run(md);
    expect(all(tree, "evidence")).toEqual([]);
    expect(all(tree, "segRef")).toEqual([]);
    expect(text(tree)).toBe(md);
  });

  it("代码块、行内代码、公式、链接里的标记不解析", () => {
    const md = ["```", "[frame:12]", "```", "", "行内 `[frame:13]`，公式 $[frame:14]$，链接 [看 [frame:15]](https://example.com)。"].join("\n");
    const tree = run(md);
    expect(all(tree, "evidence")).toEqual([]);
    expect(all(tree, "code")[0].value).toBe("[frame:12]");
    expect(all(tree, "inlineCode")[0].value).toBe("[frame:13]");
  });

  it("列表、表格不被切断：块结构不变，引用在单元格 / 列表项里", () => {
    const md = [
      "- 第一项 [frame:1]",
      "- 第二项 [frame:2] 还有后文",
      "",
      "| 时间 | 内容 |",
      "| --- | --- |",
      "| 13:05 | 看课 [frame:3] |",
      "| 14:30 | 改海报 [frame:4] [app:Figma] |",
      "",
      "> 引用 [frame:5] 结束",
    ].join("\n");
    const tree = run(md);
    expect(tree.children!.map((n) => n.type)).toEqual(["list", "table", "blockquote"]);
    expect(all(tree, "listItem")).toHaveLength(2);
    expect(all(tree, "tableRow")).toHaveLength(3);
    expect(all(tree, "tableCell")).toHaveLength(6);
    expect(all(tree, "evidence").map((n) => n.frameIds[0])).toEqual([1, 2, 3, 4, 5]);
    expect(text(all(tree, "listItem")[1])).toBe("第二项 还有后文");
  });

  it("chip 和前面最后一个词粘在同一个 nowrap 容器里（中日韩只带最后一个字）", () => {
    const tree = run("改了标题字体和配色[frame:12][frame:15]。测验 8/10 [frame:16]");
    const wraps = all(tree, "evNowrap");
    expect(wraps).toHaveLength(2);
    expect(wraps[0].children!.map((n) => n.type)).toEqual(["text", "evidence"]);
    expect(wraps[0].children![0].value).toBe("色");
    expect(wraps[0].data).toMatchObject({ hName: "span", hProperties: { className: ["aim-nw"] } });
    expect(wraps[1].children![0].value).toBe("8/10");
    expect(splitTailWord("看完 3 个视频，测验 8/10 ")).toEqual({ head: "看完 3 个视频，测验 ", word: "8/10" });
    expect(splitTailWord("https://example.com/a/very/long/path/that/goes/on ")).toEqual({
      head: "https://example.com/a/very/long/path/that/goes/on ",
      word: "",
    });
  });

  it("splitEvidence：没有引用时原样一段文字", () => {
    expect(splitEvidence("普通文字 #12")).toEqual([{ kind: "text", value: "普通文字 #12" }]);
  });
});

describe("remarkTimeList：时间开头的列表", () => {
  it("≥2 项以时间开头 → 时间槽；[seg:] 变成时间槽上的动态引用", () => {
    const md = [
      "- 13:05–14:20 [seg:88] [app:Coursera|com.coursera]「Linear Algebra」，看完 3 个视频 [frame:1] [frame:2]",
      "- **14:30-15:25** · Figma 改海报 [seg:90] [frame:3]",
      "- 16:35 微信：作业周五 18:00 前交 [frame:4]",
      "- 没有时间的一项",
    ].join("\n");
    const tree = run(md, true);
    const list = all(tree, "list")[0];
    expect(list.data?.hProperties?.className).toContain("aim-tl");
    const slots = all(tree, "timeSlot");
    expect(slots.map((s) => [s.start, s.end, s.segmentId])).toEqual([
      ["13:05", "14:20", 88],
      ["14:30", "15:25", 90],
      ["16:35", undefined, undefined],
    ]);
    // 动态引用被时间槽拿走，正文里不再重复
    expect(all(tree, "segRef")).toEqual([]);
    const items = all(tree, "listItem");
    expect(text(items[1]).startsWith("Figma 改海报")).toBe(true);
    expect(all(items[0], "appMark")).toHaveLength(1);
    expect(all(items[0], "evidence").map((n) => n.frameIds)).toEqual([[1, 2]]);
    expect(all(items[3], "timeSlot")).toEqual([]);
  });

  it("F1：动态引用写在加粗里（「**11/12 17:46–19:49 [seg:207]**」）也拿得到，正文里不重复", () => {
    const md = [
      "- **11/12 17:46–19:49 [seg:207]** 在 Codex 跟进 [frame:1]",
      "- **11/13 13:19–14:03 [seg:357]** 用 Telegram",
      "- **11/14 14:24–15:10** [seg:375] 加粗外面的也照旧",
    ].join("\n");
    const tree = run(md, true);
    const slots = all(tree, "timeSlot");
    expect(slots.map((s) => [s.date, s.start, s.end, s.segmentId])).toEqual([
      ["11/12", "17:46", "19:49", 207],
      ["11/13", "13:19", "14:03", 357],
      ["11/14", "14:24", "15:10", 375],
    ]);
    expect(all(tree, "segRef")).toEqual([]);
    expect(all(tree, "strong")).toEqual([]);
    const items = all(tree, "listItem");
    expect(text(items[0]).startsWith("在 Codex 跟进")).toBe(true);
    expect(all(items[0], "evidence").map((n) => n.frameIds)).toEqual([[1]]);
  });

  it("英文月份的日期也认（Nov 12 17:46–19:49、12 Nov、Thu, Nov 12）", () => {
    const md = ["- **Nov 12 17:46–19:49 [seg:207]** Codex", "- Nov 13 13:19–14:03 [seg:357] Telegram"].join("\n");
    expect(all(run(md, true), "timeSlot").map((s) => [s.date, s.start, s.end, s.segmentId])).toEqual([
      ["Nov 12", "17:46", "19:49", 207],
      ["Nov 13", "13:19", "14:03", 357],
    ]);
  });

  it("只有 1 项以时间开头、普通列表：不变", () => {
    const tree = run("- 16:35 一件事\n- 另一件事", true);
    expect(all(tree, "timeSlot")).toEqual([]);
    expect(all(tree, "list")[0].data?.hProperties).toBeUndefined();
  });

  it("matchTimeHead：日期前缀、12 小时制、分隔", () => {
    expect(matchTimeHead("11/15 13:05–14:20 · Coursera")).toMatchObject({ date: "11/15", start: "13:05", end: "14:20" });
    expect(matchTimeHead("1:05 PM to 2:20 PM: lecture")).toMatchObject({ start: "1:05 PM", end: "2:20 PM" });
    expect(matchTimeHead("16:35：微信")?.length).toBe("16:35：".length);
    expect(matchTimeHead("2026-11-15 周日 09:00 开会")).toMatchObject({ date: "2026-11-15", start: "09:00" });
    expect(matchTimeHead("13:05pm2")).toBeNull();
    expect(matchTimeHead("版本 13:05")).toBeNull();
    expect(matchTimeHead("25:00 不是时间")).toBeNull();
    // 英文月份（面向全球用户）
    expect(matchTimeHead("Nov 12 17:46–19:49 · Codex")).toMatchObject({ date: "Nov 12", start: "17:46", end: "19:49" });
    expect(matchTimeHead("12 Nov 17:46 Codex")).toMatchObject({ date: "12 Nov", start: "17:46" });
    expect(matchTimeHead("Thu, Nov 12 9:05 AM standup")).toMatchObject({ date: "Thu, Nov 12", start: "9:05 AM" });
    expect(matchTimeHead("November 12, 2026 17:46: notes")).toMatchObject({ date: "November 12, 2026", start: "17:46" });
    expect(matchTimeHead("Novel 12 17:46")).toBeNull();
  });

  it("matchTimeHead：时间紧贴汉字（中文回答不留空格）——整段时段进时间槽，不退回只认开始、把「15:00在…」留给正文", () => {
    expect(matchTimeHead("14:55–15:00在微信里聊天")).toEqual({ start: "14:55", end: "15:00", length: "14:55–15:00".length });
    expect(matchTimeHead("14:55在微信")).toEqual({ start: "14:55", length: 5 });
    expect(matchTimeHead("11月14日17:25 在微信")).toMatchObject({ date: "11月14日", start: "17:25" });
    expect(matchTimeHead("1:05–2:10 PM：讲座")).toMatchObject({ start: "1:05", end: "2:10 PM" });
    // 空格分词的文字照旧要边界
    expect(matchTimeHead("13:05abc")).toBeNull();
    expect(matchTimeHead("13:05/14:00")).toBeNull();
  });
});

describe("remarkFenceState：chart-v1 / timeline-v1 围栏", () => {
  const props = (md: string) => {
    const processor = unified().use(remarkParse).use(remarkFenceState);
    const tree = processor.runSync(processor.parse(md), md) as unknown as N;
    return all(tree, "code").map((n) => n.data?.hProperties ?? {});
  };
  const fenceOpen = (md: string) => props(md).map((p) => p.dataOpen);
  it("闭合的是 false，流式输出到一半（没闭合）的是 true；别的语言不管", () => {
    expect(fenceOpen('前文\n\n```chart-v1\n{"type":"bar"}\n```\n')).toEqual(["false"]);
    expect(fenceOpen('前文\n\n```chart-v1\n{"type":"bar","ser')).toEqual(["true"]);
    expect(fenceOpen("```json\n{}\n```")).toEqual([undefined]);
  });

  it("timeline-v1 也标 data-open；再按出现顺序标 data-nth（0 起，chart-v1 和别的语言不标、不占号）", () => {
    expect(fenceOpen('前文\n\n```timeline-v1\n{"start":"2026-11-09"}\n```\n')).toEqual(["false"]);
    expect(fenceOpen('前文\n\n```timeline-v1\n{"start":"2026')).toEqual(["true"]);
    expect(fenceOpen("```timeline-v1\n```")).toEqual(["false"]);
    const md = ['```chart-v1\n{"type":"bar"}\n```', "```timeline-v1\n{}\n```", "```json\n{}\n```", "- 列表\n\n  ```Timeline-V1\n  {}\n  ```"].join("\n\n");
    expect(props(md).map((p) => [p.dataOpen ?? null, p.dataNth ?? null])).toEqual([
      ["false", null],
      ["false", "0"],
      [null, null],
      ["false", "1"],
    ]);
  });
});

/* =====================================================================
   证据登记表（useEvidence.ts 的纯函数）、跟进建议、正文预处理
   ===================================================================== */

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { blurbOf, citedIds, collectTurnEvidence, evidenceIndexOf, messageRefs } = await import("./useEvidence");
const { setLangPref } = await import("../../i18n");
const { cleanAnswerText, extractFollowUps, parseFollowUps, sourcesLabel } = await import("./AnswerFooter");
const { prepareAnswerText } = await import("./AnswerMarkdown");

const T = (h: number, m: number) => new Date(2026, 10, 15, h, m).getTime();
const frameRow = (id: number, h: number, m: number) =>
  ({ id, capturedAt: T(h, m), absPath: `/f/${id}.webp`, appId: "com.figma", ocrText: "", deviceId: "d", starred: false, note: null, ocrRegions: null, fileSize: 1 }) as any;

const toolPart = (name: string, input: unknown, output: unknown) => ({ type: `tool-${name}`, toolCallId: `c-${name}`, state: "output-available", input, output });

const ANSWER = [
  "昨天下午主要在学线代。",
  "",
  "- 13:05–14:20 [seg:88] 看完 3 个视频 [frame:2] [frame:1]",
  "- 14:30–15:25 [seg:90] 改海报 [frame:3]，裸编号 #4 和 PR #84 不算",
  "",
  "```",
  "[frame:99]",
  "```",
  "",
  "```followups-v1",
  '["把两款耳机做成对比表", "这周学线代一共多久？"]',
  "```",
].join("\n");

const assistantMessage = {
  id: "turn1",
  role: "assistant",
  parts: [
    toolPart("search_screenshots_ocr", { query: "Determinants" }, { count: 0, frames: [] }),
    toolPart(
      "search_segments",
      { query: "课程" },
      {
        exclusion_key: "v2:on:1:0:abc",
        exclusion_check: { "88": [1, 2] },
        segments: [
          { segment_id: 88, start_local: "2026-11-15 13:05:00", end_local: "2026-11-15 14:20:00", apps: ["Coursera"], summary: "Linear Algebra · Week 3\n正文" },
          { segment_id: 90, start_local: "2026-11-15 14:30:00", end_local: "2026-11-15 15:25:00", apps: ["Figma"], summary_withheld: true },
        ],
      },
    ),
    { type: "text", text: ANSWER },
    { type: "source-url", sourceId: "s1", url: "https://www.taobao.com/item/1", title: "Sony WH-1000XM5" },
  ],
};

describe("证据登记表", () => {
  it("citedIds：只认显式协议，代码块里的不算，裸 #123 不算（§15 #18）", () => {
    expect(citedIds(ANSWER)).toEqual({ frames: [2, 1, 3], segs: [88, 90], webs: [] });
  });

  it("messageRefs：工具结果里的动态（时间、标题、筛查依据）、检索词、网页出处", () => {
    const refs = messageRefs(assistantMessage);
    expect(refs.queries).toEqual(["Determinants"]);
    expect(refs.segments.map((s) => [s.id, s.day, s.title, s.withheld, !!s.check])).toEqual([
      [88, "2026-11-15", "Linear Algebra · Week 3", false, true],
      [90, "2026-11-15", "", true, false],
    ]);
    expect(refs.sources).toEqual([{ id: -1, url: "https://www.taobao.com/item/1", domain: "taobao.com", title: "Sony WH-1000XM5" }]);
    // 同一个消息对象只算一次
    expect(messageRefs(assistantMessage)).toBe(refs);
  });

  it("messageRefs：摘要第一句（blurb）——标题行之后的第一句；只有标题行 / 摘要没发时没有", () => {
    const message = {
      id: "b1",
      role: "assistant",
      parts: [
        toolPart(
          "search_segments",
          {},
          {
            segments: [
              { segment_id: 1, start_local: "2026-11-12 17:46:00", end_local: "2026-11-12 19:49:00", summary: "# 跟进研究\n17:46–19:49，**主要**在看文档。然后回了消息。" },
              { segment_id: 2, start_local: "2026-11-12 20:00:00", end_local: "2026-11-12 21:00:00", summary: "只有一行标题" },
              { segment_id: 3, start_local: "2026-11-12 21:00:00", end_local: "2026-11-12 22:00:00", summary: "标题\n正文", summary_withheld: true },
            ],
          },
        ),
        { ...toolPart("get_segment_result", { segment_id: 4 }, { segment_id: 4, start_local: "2026-11-13 09:00:00", end_local: "2026-11-13 10:00:00", output_text: "Weekly review\n- Read the report. Then replied to two emails." }), toolCallId: "r4" },
      ],
    };
    const refs = messageRefs(message);
    expect(refs.segments.map((s) => [s.id, s.blurb])).toEqual([
      [1, "主要在看文档。"],
      [2, undefined],
      [3, undefined],
      [4, "Read the report."],
    ]);
    expect(blurbOf("标题\n" + "很长".repeat(80) + "。")).toBe(`${"很长".repeat(60)}…`);
    expect(blurbOf("")).toBeUndefined();
    // 小节标题行整行跳过（不和下一条并成「关键操作 查看…」）；开头的括注（时长旁注）去掉
    expect(blurbOf("17:46-19:49，主要跟进研究\n\n## 关键操作\n- 17:46:36-17:59:02：查看并复看消息。\n- 再做别的。")).toBe("查看并复看消息。");
    expect(blurbOf("观看讲解\n（约45分钟），主要在浏览器里看视频。后来回到开发。")).toBe("主要在浏览器里看视频。");
    expect(blurbOf("Title\n(about 45 min) Watched a talk. Then coded.")).toBe("Watched a talk.");
    // 英文界面按英文切句
    setLangPref("en");
    try {
      expect(blurbOf("Title\nWorked on the slides for Mr. Lee. Then lunch.")).toMatch(/^Worked on the slides for Mr\./);
    } finally {
      setLangPref("zh");
    }
    // 和标题同一个守卫：标题不显示时也不显示
    const shown = collectTurnEvidence("b1", [{ ...message, parts: [...message.parts, { type: "text", text: "[seg:1] [seg:4]" }] }], () => undefined, { titleOk: (id) => id === 1 });
    expect(shown.segments.map((s) => [s.id, s.blurb])).toEqual([
      [1, "主要在看文档。"],
      [4, undefined],
    ]);
  });

  it("collectTurnEvidence：引用的帧按时间排序；删了 / 被守卫拦下的进 missing；还没确认的进 pending；动态标题要过守卫", () => {
    const cache = new Map([1, 2].map((id) => [id, frameRow(id, 13, id === 1 ? 30 : 10)]));
    const status = (id: number) => (id === 1 || id === 2 ? "ok" : id === 3 ? "deleted" : undefined) as any;
    const ev = collectTurnEvidence("turn1", [assistantMessage], (id) => cache.get(id), { status, titleOk: (id) => id === 88 });
    expect(ev.cited).toBe(true);
    expect(ev.frames.map((f) => f.id)).toEqual([2, 1]);
    expect(ev.missingFrameIds).toEqual([3]);
    expect(ev.pendingFrameIds).toEqual([]);
    expect(ev.segments.map((s) => [s.id, s.title])).toEqual([
      [88, "Linear Algebra · Week 3"],
      [90, ""],
    ]);
    expect(ev.web.map((w) => w.domain)).toEqual(["taobao.com"]);
    expect(ev.highlight).toBe("Determinants");
    // 守卫没下结论：pending，不出图
    const pending = collectTurnEvidence("turn1", [assistantMessage], (id) => cache.get(id), { status: () => undefined });
    expect(pending.frames).toEqual([]);
    expect(pending.pendingFrameIds).toEqual([2, 1, 3]);
    // 标题判断没给：一律不显示标题
    expect(collectTurnEvidence("turn1", [assistantMessage], (id) => cache.get(id)).segments.every((s) => s.title === "")).toBe(true);
  });

  it("正文一处都没引用：退回工具用到的截图和动态", () => {
    const message = {
      id: "t2",
      role: "assistant",
      parts: [
        toolPart("get_images", { ids: [5, 6] }, { frame_ids: [5, 6] }),
        toolPart("get_segment_result", { segment_id: 7 }, { segment_id: 7, start_local: "2026-11-15 09:00:00", end_local: "2026-11-15 10:00:00", output_text: "# 标题\n正文" }),
        { type: "text", text: "没有引用的回答" },
      ],
    };
    const cache = new Map([5, 6].map((id) => [id, frameRow(id, 9, id)]));
    const ev = collectTurnEvidence("t2", [message], (id) => cache.get(id));
    expect(ev.cited).toBe(false);
    expect(ev.frames.map((f) => f.id)).toEqual([5, 6]);
    expect(ev.segments.map((s) => s.id)).toEqual([7]);
  });

  it("evidenceIndexOf：前几轮查到的动态，后几轮引用时也找得到；同一个数组只算一次", () => {
    const later = { id: "turn2", role: "assistant", parts: [{ type: "text", text: "接着说 [seg:88]" }] };
    const all = [assistantMessage, { id: "u", role: "user", parts: [] }, later];
    const index = evidenceIndexOf(all);
    expect(index.segments.get(88)?.title).toBe("Linear Algebra · Week 3");
    expect(evidenceIndexOf(all)).toBe(index);
    const ev = collectTurnEvidence("turn2", [later], () => undefined, { index, titleOk: () => true });
    expect(ev.segments.map((s) => s.id)).toEqual([88]);
  });
});

describe("跟进建议（followups-v1）", () => {
  it("parseFollowUps：JSON 数组 / 对象 / 逐行都认；最多 3 个，去重，去掉证据标记", () => {
    expect(parseFollowUps(ANSWER)).toEqual(["把两款耳机做成对比表", "这周学线代一共多久？"]);
    expect(parseFollowUps('```followups-v1\n{"items":[{"q":"A？"},{"text":"B？"},{"prompt":"C？"},{"q":"D？"}]}\n```')).toEqual(["A？", "B？", "C？"]);
    expect(parseFollowUps("```followups-v1\n- 第一个？\n- 第一个？\n2. 看看 [frame:3] [app:Figma|com.figma] 的版本？\n```")).toEqual([
      "第一个？",
      "看看 Figma 的版本？",
    ]);
    expect(parseFollowUps("没有跟进块")).toEqual([]);
  });

  it("extractFollowUps：取最后一条回答（线程消息 content / UIMessage parts 都行）；最后是用户消息时为空", () => {
    expect(extractFollowUps([{ role: "user", content: [] }, { role: "assistant", content: [{ type: "text", text: ANSWER }] }])).toEqual([
      { prompt: "把两款耳机做成对比表" },
      { prompt: "这周学线代一共多久？" },
    ]);
    expect(extractFollowUps([assistantMessage]).length).toBe(2);
    expect(extractFollowUps([assistantMessage, { role: "user", parts: [] }])).toEqual([]);
  });
});

describe("正文预处理 / 复制", () => {
  it("prepareAnswerText：去掉 followups-v1 块；流式中没闭合的也去掉；结尾半截标记先不显示", () => {
    expect(prepareAnswerText(ANSWER)).not.toContain("followups-v1");
    expect(prepareAnswerText(ANSWER)).toContain("[frame:2]");
    expect(prepareAnswerText('结论。\n\n```followups-v1\n["把两款', true)).toBe("结论。");
    expect(prepareAnswerText("结论 [frame:1", true)).toBe("结论");
    expect(prepareAnswerText("数组 [1, 2]", true)).toBe("数组 [1, 2]");
  });

  it("prepareAnswerText：流式中结尾那一行是没写完的围栏开头（任何语言）先不显示——不闪一下叫「time」「cha」的代码块；写完开头那一行就照常交给 Markdown", () => {
    for (const tail of ["```", "```t", "```timel", "```timeline-v1", "```cha", "```chart-v1", "~~~tim", "  ```json"]) {
      expect(prepareAnswerText(`结论。\n\n${tail}`, true), tail).toBe("结论。");
    }
    expect(prepareAnswerText("```timel", true)).toBe("");
    // 开头那一行写完了（有换行、开始写内容）：交给 Markdown（timeline-v1 / chart-v1 画骨架）
    expect(prepareAnswerText('结论。\n\n```timeline-v1\n{"sta', true)).toBe('结论。\n\n```timeline-v1\n{"sta');
    // 不在流式：原样
    expect(prepareAnswerText("结论。\n\n```timel", false)).toBe("结论。\n\n```timel");
    // 行中间的反引号不算
    expect(prepareAnswerText("用 ```js 包起来", true)).toBe("用 ```js 包起来");
  });

  it("cleanAnswerText：复制 / 导出时去掉证据标记、跟进块和时间带块（闭合的、没闭合的），应用标记留名称", () => {
    expect(cleanAnswerText("看了 [app:Figma|com.figma] 的海报 [frame:1, 2]。动态 [seg:8]\n\n```followups-v1\n[\"x\"]\n```")).toBe("看了 Figma 的海报。动态");
    expect(cleanAnswerText('结论。\n\n```timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n```\n\n后文。')).toBe("结论。\n\n后文。");
    expect(cleanAnswerText('结论。\n\n```timeline-v1\n{"start":"2026')).toBe("结论。");
    expect(cleanAnswerText("结论。\n\n~~~Timeline-V1\n{}\n~~~\n\n后文。")).toBe("结论。\n\n后文。");
    // 别的代码块不动
    expect(cleanAnswerText("```json\n{}\n```")).toBe("```json\n{}\n```");
  });

  it("sourcesLabel：只写有的几类，单复数", () => {
    expect(sourcesLabel({ frames: 7, segments: 4, web: 1 })).toBe("7 张截图 · 4 段动态 · 1 条网页");
    expect(sourcesLabel({ frames: 0, segments: 1, web: 0 })).toBe("1 段动态");
    expect(sourcesLabel({ frames: 0, segments: 0, web: 0 })).toBe("");
  });
});

describe("ReactMarkdown 一次渲染：自定义元素和属性一路传到组件", () => {
  it("chip / 时间槽 / 动态 / 网页 / 应用 → 组件 props；时间列表带 aim-tl；表格和列表完整；chart-v1 带 data-open", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { default: ReactMarkdown } = await import("react-markdown");
    const { remarkFenceState: fence } = await import("./remarkEvidence");
    const seen: Record<string, any[]> = {};
    const spy = (name: string) => (props: any) => {
      (seen[name] ??= []).push(props);
      return createElement("i", { "data-c": name });
    };
    const md = [
      "- 13:05–14:20 [seg:88] 看课 [frame:1, 2] [web:5]",
      "- 16:35 [app:微信|com.tencent] 群消息 [frame:3]",
      "",
      "| a | b |",
      "| - | - |",
      "| x [frame:4] | y |",
      "",
      "```chart-v1",
      '{"type":"bar"',
    ].join("\n");
    const html = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm, remarkEvidence, remarkTimeList, fence] as any,
          components: {
            "sm-evidence": spy("ev"),
            "sm-seg": spy("seg"),
            "sm-web": spy("web"),
            "sm-app": spy("app"),
            "sm-time": spy("time"),
            code: spy("code"),
          } as any,
        },
        md,
      ),
    );
    expect(html).toContain('<ul class="aim-tl">');
    expect(html).toContain("<table>");
    expect(seen.ev.map((p) => p["data-ids"])).toEqual(["1,2", "3", "4"]);
    expect(seen.time.map((p) => [p["data-start"], p["data-end"], p["data-seg"]])).toEqual([
      ["13:05", "14:20", "88"],
      ["16:35", undefined, undefined],
    ]);
    expect(seen.seg).toBeUndefined();
    expect(seen.web.map((p) => p["data-id"])).toEqual(["5"]);
    expect(seen.app.map((p) => [p["data-name"], p["data-app"]])).toEqual([["微信", "com.tencent"]]);
    expect(seen.code[0]["data-open"]).toBe("true");
    expect(html).toContain('<span class="aim-nw">');
  });
});
