/**
 * 合并 v2 的纯函数：原始事件展平（v2 / 老格式 / 已合并）、判定两边的文字、经过引用解析、合并结果与兜底。
 * 不调模型：模型输出是手写的。整条合并链路（判定 → 纯文字总结 → 落库）在 merge.flow.test.ts 里用假的提供商跑。
 */
import { describe, expect, it } from "vitest";
import {
  buildMergedV2,
  decisionSideOf,
  mergeCandidates,
  originalsOf,
  resolveStepRef,
  sharesText,
  sourceEventCount,
  TEXT_WITHHELD_WARNING,
  type MergeBuildInput,
} from "./merge";
import { buildDecisionPrompt, buildMergeSummaryPrompt } from "./segmentPrompt";
import { outputLanguage } from "./outputLanguage";
import { readV2, type OriginalV2 } from "./segmentResult";
import type { SegmentRow } from "./segments";
import type { FrameRow } from "../types";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 12, h, m, s).getTime();
const appName = (id: string | null) => (id === "steam" ? "Steam" : id === "discord" ? "Discord" : id === "excel" ? "Excel" : id ?? "?");
const frame = (id: number, at: number, appId = "steam"): FrameRow => ({ id, capturedAt: at, absPath: `/f/${id}.webp`, appId }) as FrameRow;
/** 这段文字看过的截图里没有要扣下的（segmentTextBlocks 的结果：可以原样发） */
const CLEAN: ReadonlySet<number> = new Set();

function row(p: Partial<SegmentRow> & { id: number; startTime: number; endTime: number; json?: unknown; text?: string }): SegmentRow {
  const { json, text, ...rest } = p;
  return {
    status: "completed",
    error: null,
    result:
      json === undefined && text === undefined
        ? null
        : {
            aiProvider: "fake",
            aiModel: "fake-model",
            outputText: text ?? null,
            structuredJson: json === undefined ? null : typeof json === "string" ? json : JSON.stringify(json),
            categories: null,
          },
    samples: [],
    samplesTotal: 0,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
    ...rest,
  };
}

/** 一段 v2 的游戏（5 分钟） */
const gameV2 = (id: number, h: number, m: number, label: string, frameId: string) =>
  row({
    id,
    startTime: T(h, m),
    endTime: T(h, m + 5),
    json: {
      v: 2,
      lang: "zh-Hans",
      title: "玩《艾尔登法环》",
      overall_summary: `在宁姆格福${label}。`,
      steps: [{ from_frame: frameId, to_frame: frameId, start_ms: T(h, m), end_ms: T(h, m + 5), label, detail: "", highlight: true }],
      entities: [{ type: "game", name: "ELDEN RING" }],
      notes: ["接近大树守卫时被击败"],
      key_actions: [],
      categories: ["gaming"],
      frames: [{ frame: frameId }],
      image_descriptions: [{ from_file: frameId, to_file: frameId, description: `画面 ${id}`, keywords: ["游戏"] }],
      apps: ["Steam"],
      warnings: [],
    },
  });

const LEGACY = [
  "在 Excel 核对报销表，然后回复了财务的邮件。",
  "",
  "## 关键操作",
  "- 10:00:00-10:02:00：打开「10月报销汇总.xlsx」核对出租车票",
  "- 10:02:00-10:05:00：回复财务李娜的邮件，附上更新后的表格",
  "",
  "## 主要活动",
  "- 核对报销",
  "",
  "## 重点内容",
  "- 差旅合计改成 12,480 元",
].join("\n");

const legacyRow = row({
  id: 30,
  startTime: T(10, 0),
  endTime: T(10, 5),
  text: LEGACY,
  json: {
    overall_summary: LEGACY,
    apps: ["Excel"],
    categories: ["办公"],
    timeline: [],
    key_actions: [{ type: "upload", app: "Outlook", ref_time: "10:04:00", detail: "附上报销表" }],
    image_descriptions: [{ from_file: "301", to_file: "302", description: "报销表" }],
  },
});

const PART = (from: string, to: string, what: string) =>
  [`${what}。`, "", "## 关键操作", `- ${from}-${to}：${what}`, "", "## 主要活动", "- 看视频", "", "## 重点内容", `- ${what}`].join("\n");
const legacyMerged = row({
  id: 40,
  startTime: T(9, 0),
  endTime: T(9, 10),
  merged: true,
  json: {
    overall_summary: ["连着看了两集视频。", PART("09:00:00", "09:04:59", "看《沙丘》第 1 集"), PART("09:05:00", "09:09:59", "看《沙丘》第 2 集")].join(
      "\n\n<!--sm:original-->\n\n",
    ),
    categories: ["视频"],
    key_actions: [],
  },
});

describe("originalsOf：展平原始事件", () => {
  it("普通 v2 段 = 一段原始事件，全部字段带上", () => {
    const o = originalsOf(gameV2(1, 20, 0, "第一次挑战大树守卫", "101"), appName);
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ id: 1, v: 2, title: "玩《艾尔登法环》", notes: ["接近大树守卫时被击败"], start_ms: T(20, 0), end_ms: T(20, 5) });
    expect(o[0].steps[0].label).toBe("第一次挑战大树守卫");
  });

  it("已合并的 v2 段只给 originals[]（不带合并后的正文，不会「总结的总结」）", () => {
    const originals: OriginalV2[] = [1, 2].map((i) => ({ ...originalsOf(gameV2(i, 20, i * 5, `第 ${i} 次`, `10${i}`), appName)[0] }));
    const merged = row({ id: 9, startTime: T(20, 5), endTime: T(20, 15), merged: true, json: { v: 2, lang: "zh-Hans", title: "合并标题", overall_summary: "合并正文", originals } });
    const o = originalsOf(merged, appName);
    expect(o.map((x) => x.id)).toEqual([1, 2]);
    expect(o.some((x) => x.overall_summary === "合并正文")).toBe(false);
  });

  it("老格式单段：经 eventVM 适配，关键操作 → 经过（带时间），重点内容 → 记下的，原文留在 legacy_markdown", () => {
    const [o] = originalsOf(legacyRow, appName);
    expect(o.v).toBe(1);
    expect(o.title).toContain("Excel");
    expect(o.steps.map((s) => s.label)).toEqual(["打开「10月报销汇总.xlsx」核对出租车票", "回复财务李娜的邮件"]);
    expect(o.steps[0].start_ms).toBe(T(10, 0));
    expect(o.notes).toEqual(["差旅合计改成 12,480 元"]);
    expect(o.key_actions).toHaveLength(1);
    expect(o.legacy_markdown).toBe(LEGACY);
  });

  it("老格式合并事件：按标记拆成原始事件，时间来自每段的关键操作", () => {
    const o = originalsOf(legacyMerged, appName);
    expect(o).toHaveLength(2);
    expect(o[0]).toMatchObject({ title: "看《沙丘》第 1 集", start_ms: T(9, 0), v: 1 });
    expect(o[1].start_ms).toBe(T(9, 5));
    expect(o[1].legacy_markdown).toContain("## 关键操作");
  });
});

describe("判定提示词（C5）", () => {
  it("老格式 + v2 两边都给标题和经过，reason 用输出语言", () => {
    const a = decisionSideOf(legacyRow, appName, CLEAN);
    const b = decisionSideOf(gameV2(2, 10, 6, "开始一局", "201"), appName, CLEAN);
    const zh = buildDecisionPrompt(a, b, outputLanguage("zh"));
    expect(zh).toContain("Excel");
    expect(zh).toContain("10:00 打开「10月报销汇总.xlsx」核对出租车票");
    expect(zh).toContain("「玩《艾尔登法环》」");
    expect(zh).toContain("10:06 开始一局");
    expect(zh).toContain("reason 用「简体中文」写一句话");
    const en = buildDecisionPrompt(a, b, outputLanguage("en"));
    expect(en).toContain("Write reason as one sentence in English.");
    expect(en).not.toMatch(/始终|简体中文/);
  });

  it("只是用同一个应用不算同一件事（全球用户大多在一个浏览器里做很多不同的事）", () => {
    const zh = buildDecisionPrompt(decisionSideOf(legacyRow, appName, CLEAN), decisionSideOf(legacyRow, appName, CLEAN), outputLanguage("zh"));
    expect(zh).toContain("只是用了同一个应用不算同一件事");
    expect(zh).not.toContain("若两段主要应用相同");
  });
});

describe("判定提示词：看过现在不能发的截图的一边（和 AI 对话同一条规则）", () => {
  /** 网银那段：经过 1 看着 11..12 写的，经过 2 看着 13..14（现在属于排除的网站）写的 */
  const bank = row({
    id: 5,
    startTime: T(14, 0),
    endTime: T(14, 5),
    samples: [frame(11, T(14, 0), "chrome"), frame(12, T(14, 1), "chrome"), frame(13, T(14, 2), "chrome"), frame(14, T(14, 3), "excel")],
    json: {
      v: 2,
      lang: "zh-Hans",
      title: "网银转账",
      overall_summary: "查看余额 4,812.33，向张三转账 500 元。",
      steps: [
        { from_frame: "11", to_frame: "12", start_ms: T(14, 0), end_ms: T(14, 1), label: "在 Excel 整理本月账单", detail: "", highlight: false },
        { from_frame: "13", to_frame: "14", start_ms: T(14, 2), end_ms: T(14, 3), label: "向张三转账 500 元", detail: "", highlight: true },
        { start_ms: T(14, 4), end_ms: T(14, 5), label: "没有截图范围的一步", detail: "", highlight: false },
      ],
      entities: [{ type: "person", name: "张三" }],
      notes: ["余额 4,812.33"],
      key_actions: [{ type: "pay", app: "Google Chrome", detail: "转账 500 元" }],
      categories: ["finance"],
      frames: [{ frame: "13" }],
      image_descriptions: [],
      apps: ["Google Chrome"],
      warnings: [],
      seen_frames: ["11", "12", "13", "14"],
    },
  });
  const appOf = (id: string | null) => (id === "chrome" ? "Google Chrome" : id === "excel" ? "Excel" : appName(id));

  it("有要扣下的截图：标题、正文、类别不给，经过只留截图范围不涉及它们的；另给应用和截图数", () => {
    const side = decisionSideOf(bank, appOf, new Set([13]));
    expect(side).toMatchObject({ start: T(14, 0), end: T(14, 5), title: "", summary: "", categories: [] });
    expect(side.steps).toEqual([{ start: T(14, 0), label: "在 Excel 整理本月账单" }]);
    expect(side.withheld).toEqual({ apps: ["Google Chrome", "Excel"], samples: 4 });

    const zh = buildDecisionPrompt(side, decisionSideOf(gameV2(2, 14, 6, "开始一局", "201"), appName, CLEAN), outputLanguage("zh"));
    expect(zh).toContain("段A：14:00–14:05（摘要不提供）");
    expect(zh).toContain("  应用：Google Chrome、Excel");
    expect(zh).toContain("  截图：4 张");
    expect(zh).toContain("  经过：14:00 在 Excel 整理本月账单");
    // 另一边照常
    expect(zh).toContain("段B：14:06–14:11「玩《艾尔登法环》」");
    for (const secret of ["网银转账", "4,812.33", "张三", "finance", "没有截图范围的一步"]) expect(zh).not.toContain(secret);

    const en = buildDecisionPrompt(side, side, outputLanguage("en"));
    expect(en).toContain("Entry A: 14:00–14:05 (summary not provided)");
    expect(en).toContain("  Apps: Google Chrome, Excel");
    expect(en).toContain("  Screenshots: 4");
    // \u8bf4\u660e\u7528\u82f1\u6587\u5199\uff08\u7ecf\u8fc7\u672c\u8eab\u662f\u7528\u6237\u7684\u6570\u636e\uff0c\u539f\u6837\uff09
    expect(en).toContain("  Steps: 14:00 \u5728 Excel \u6574\u7406\u672c\u6708\u8d26\u5355");
    expect(en).not.toMatch(/\u6458\u8981\u4e0d\u63d0\u4f9b|\u8bf4\u660e\uff1a|\u5e94\u7528\uff1a|\u622a\u56fe\uff1a/);
  });

  it("判断不了（null）：经过也一条不给；老格式没有截图范围，有要扣下的也一条不给", () => {
    expect(decisionSideOf(bank, appOf, null)).toMatchObject({ title: "", summary: "", steps: [], categories: [], withheld: { samples: 4 } });
    const legacy = decisionSideOf({ ...legacyRow, samples: [frame(301, T(10, 0), "excel")] }, appName, new Set([301]));
    expect(legacy).toMatchObject({ title: "", summary: "", steps: [], categories: [], withheld: { apps: ["Excel"], samples: 1 } });
    expect(buildDecisionPrompt(legacy, legacy, outputLanguage("zh"))).not.toContain("报销");
  });

  it("没有要扣下的截图（空集合）：和以前一样原样给", () => {
    const side = decisionSideOf(bank, appOf, CLEAN);
    expect(side.withheld).toBeUndefined();
    expect(side.title).toBe("网银转账");
    expect(side.steps).toHaveLength(3);
  });
});

describe("合并总结提示词：纯文字，来自展平的原始事件", () => {
  it("每段的标题 / 正文 / 经过编号都在，没有任何读图说明", () => {
    const originals = [...originalsOf(gameV2(1, 20, 0, "第一次挑战", "101"), appName), ...originalsOf(gameV2(2, 20, 5, "第二次挑战", "102"), appName)];
    const samples = [frame(101, T(20, 2)), frame(102, T(20, 7))];
    const c = mergeCandidates(originals, samples, appName);
    const p = buildMergeSummaryPrompt({
      lang: outputLanguage("zh"),
      start: T(20, 0),
      end: T(20, 10),
      shares: sharesText(samples, appName, "zh"),
      forced: false,
      originals: originals.map((o) => ({ start: o.start_ms, end: o.end_ms, title: o.title, summary: o.overall_summary, steps: o.steps.map((s) => ({ start: s.start_ms, end: s.end_ms, label: s.label, detail: s.detail })), notes: o.notes, categories: o.categories })),
      candidates: c.list,
    });
    expect(p).toContain("[1] 20:00–20:05「玩《艾尔登法环》」");
    expect(p).toContain("1.1 20:00–20:05 第一次挑战");
    expect(p).toContain("2.1 20:05–20:10 第二次挑战");
    expect(p).toContain("c1 20:02 Steam");
    expect(p).toContain("应用占比：Steam 100%");
    expect(p).not.toMatch(/Read 工具|图片已作为附件|图片索引/);
  });
});

describe("resolveStepRef（C3）", () => {
  const originals = [...originalsOf(gameV2(1, 20, 0, "第一次", "101"), appName), ...originalsOf(legacyRow, appName)];
  it("「1.1」= 第 1 段第 1 步；「2.2」= 第 2 段第 2 步", () => {
    expect(resolveStepRef("1.1", originals)).toMatchObject({ start: T(20, 0), label: "第一次" });
    expect(resolveStepRef("2.2", originals)?.start).toBe(T(10, 2));
  });
  it("单独的段号 = 整段；写法宽容（#2、[2]）", () => {
    expect(resolveStepRef("2", originals)).toMatchObject({ start: T(10, 0), end: T(10, 5) });
    expect(resolveStepRef("#2", originals)?.start).toBe(T(10, 0));
    expect(resolveStepRef("[1]", originals)?.start).toBe(T(20, 0));
  });
  it("认不出来的返回 null（丢掉）", () => {
    expect(resolveStepRef("3.1", originals)).toBeNull();
    expect(resolveStepRef("1.9", originals)).toBeNull();
    expect(resolveStepRef("abc", originals)).toBeNull();
  });
});

describe("buildMergedV2（C2 / C4）", () => {
  const prev = gameV2(1, 20, 0, "第一次挑战大树守卫", "101");
  const cur = gameV2(2, 20, 5, "第二次挑战", "102");
  const originals = [...originalsOf(prev, appName), ...originalsOf(cur, appName)];
  const samples = [frame(101, T(20, 2)), frame(102, T(20, 7))];
  const base = (): MergeBuildInput => ({
    originals,
    sides: [
      { keyActions: [{ type: "download", app: "Steam", ref_ms: T(20, 1), detail: "下载更新" }], entities: [{ type: "game", name: "ELDEN RING" }], apps: ["Steam"] },
      { keyActions: [{ type: "download", app: "Steam", ref_ms: T(20, 1), detail: "下载更新" }, { type: "share", app: "Discord", ref_ms: T(20, 8), detail: "分享截图" }], entities: [{ type: "game", name: "elden ring" }, { type: "person", name: "阿杰", note: "语音" }], apps: ["Steam", "Discord"] },
    ],
    imageDescriptions: [{ from_file: "101", to_file: "101", description: "画面 1", keywords: ["游戏"] }, { from_file: "102", to_file: "102", description: "画面 2" }],
    candidates: new Map([["c1", "101"], ["c2", "102"]]),
    samples,
    appName,
    lang: "zh-Hans",
    start: T(20, 0),
    end: T(20, 10),
  });

  it("模型写的标题正文 + 代码合并的涉及 / 敏感操作 / 逐图描述；originals 全部保留；没有原始事件标记", () => {
    const r = buildMergedV2(
      {
        title: "20:00–20:10 玩《艾尔登法环》：两次挑战大树守卫。",
        overall_summary: "在宁姆格福两次挑战大树守卫，都没打过。",
        steps: [
          { from_step: "1.1", to_step: "2.1", label: "挑战大树守卫", detail: "两次都在接近时被击败", highlight: true },
          { from_step: "9.9", to_step: "", label: "对不上的", detail: "", highlight: false },
        ],
        notes: [],
        categories: ["gaming"],
        frames: [{ candidate: "C2" }],
      },
      base(),
    );
    const s = r.structured;
    expect(s.v).toBe(2);
    expect(s.merge).toEqual({ source: "text" });
    expect(s.originals).toHaveLength(2);
    expect(s.title).toBe("玩《艾尔登法环》：两次挑战大树守卫");
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0]).toMatchObject({ start_ms: T(20, 0), end_ms: T(20, 10), from_frame: "101", to_frame: "102", highlight: true });
    expect(s.key_actions.map((a) => a.type)).toEqual(["download", "share"]);
    expect(s.entities.map((e) => e.name)).toEqual(["ELDEN RING", "阿杰"]);
    expect(s.image_descriptions).toHaveLength(2);
    expect(s.frames).toEqual([{ frame: "102" }]);
    // 「记下的」模型一条没给：用各段的并集（不新增、不丢）
    expect(s.notes).toEqual(["接近大树守卫时被击败"]);
    expect(r.outputText).toBe("玩《艾尔登法环》：两次挑战大树守卫\n在宁姆格福两次挑战大树守卫，都没打过。");
    expect(JSON.stringify(s)).not.toContain("<!--sm:original-->");
    const merged = row({ id: 2, startTime: T(20, 0), endTime: T(20, 10), merged: true, json: s });
    expect(sourceEventCount(merged)).toBe(2);
    expect(readV2(JSON.stringify(s))?.originals).toHaveLength(2);
  });

  it("调用失败（null）：兜底保留每段的正文和经过，merge.source = fallback", () => {
    const r = buildMergedV2(null, base());
    expect(r.structured.merge).toEqual({ source: "fallback" });
    expect(r.structured.overall_summary).toBe("在宁姆格福第一次挑战大树守卫。\n\n在宁姆格福第二次挑战。");
    expect(r.structured.steps.map((s) => s.label)).toEqual(["第一次挑战大树守卫", "第二次挑战"]);
    expect(r.structured.title).toBe("玩《艾尔登法环》");
    expect(r.structured.categories).toEqual(["gaming"]);
    expect(r.structured.frames.length).toBe(1);
  });

  it("有一边的文字不能发、没有调模型：同样走兜底，warnings 记一笔", () => {
    const r = buildMergedV2(null, { ...base(), textWithheld: true });
    expect(r.structured.merge).toEqual({ source: "fallback" });
    expect(r.structured.warnings).toContain(TEXT_WITHHELD_WARNING);
    expect(r.structured.overall_summary).toBe("在宁姆格福第一次挑战大树守卫。\n\n在宁姆格福第二次挑战。");
    expect(buildMergedV2(null, base()).structured.warnings).not.toContain(TEXT_WITHHELD_WARNING);
  });

  it("模型返回的标题和正文都是空的：同样走兜底", () => {
    const r = buildMergedV2({ title: " ", overall_summary: "null", steps: [], notes: [], categories: [], frames: [] }, base());
    expect(r.structured.merge?.source).toBe("fallback");
    expect(r.structured.warnings).toContain("merge_empty");
  });

  it("文本字段过秘密遮蔽", () => {
    const r = buildMergedV2({ title: "登录游戏账号", overall_summary: "输入验证码 482913 后登录。", steps: [], notes: [], categories: ["gaming"], frames: [] }, base());
    expect(r.structured.overall_summary).toBe("输入验证码 •••••• 后登录。");
  });

  it("老格式合并事件 + v2 → 干净的 v2，老的原始事件保留 legacy_markdown", () => {
    const o = [...originalsOf(legacyMerged, appName), ...originalsOf(gameV2(3, 9, 10, "开始一局", "103"), appName)];
    const r = buildMergedV2(null, { ...base(), originals: o });
    expect(r.structured.originals).toHaveLength(3);
    expect(r.structured.originals?.[0].legacy_markdown).toContain("## 关键操作");
    expect(JSON.stringify(r.structured)).not.toContain("<!--sm:original-->");
  });
});

describe("sourceEventCount", () => {
  it("老格式按标记数；v2 按 originals.length；普通段是 1", () => {
    expect(sourceEventCount(legacyMerged)).toBe(2);
    expect(sourceEventCount(legacyRow)).toBe(1);
    expect(sourceEventCount(gameV2(1, 20, 0, "x", "1"))).toBe(1);
  });
});
