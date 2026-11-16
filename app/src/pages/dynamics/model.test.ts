import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { segmentSections } from "../../timeline/segmentsView";
import {
  appShares,
  cleanTitle,
  clockToMs,
  describeRanges,
  evenPick,
  filterCounts,
  fmtPct,
  foldPendingRuns,
  groupByHour,
  keyActionLabel,
  legendCounts,
  mergedShares,
  parseClockRange,
  partSpanOf,
  rangeOfFrame,
  segState,
  segTitles,
  segmentGuardOnly,
  shareSegmentRows,
  sourceFitsApp,
  splitKeywords,
  splitLeadingRange,
  statusClass,
  stripTitleRange,
  type RowEntry,
  type SegState,
  type StateCtx,
} from "./model";

const at = (h: number, m: number, s = 0, d = 10) => new Date(2026, 10, d, h, m, s).getTime();

const frame = (id: number, appId: string | null, capturedAt: number, windowTitle: string | null = null): FrameRow => ({
  id,
  capturedAt,
  absPath: "",
  appId,
  ocrText: null,
  deviceId: "dev",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  windowTitle,
});

let nextId = 1;
function seg(over: Partial<SegmentRow> & { start?: number; minutes?: number } = {}): SegmentRow {
  const id = over.id ?? nextId++;
  const start = over.start ?? at(14, 0);
  return {
    id,
    startTime: start,
    endTime: start + (over.minutes ?? 5) * 60_000,
    status: "pending",
    error: null,
    result: null,
    samples: [],
    samplesTotal: 0,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
    ...over,
  };
}
const done = (over: Partial<SegmentRow> & { start?: number } = {}) =>
  seg({
    status: "completed",
    result: { aiProvider: "p", aiModel: "m", outputText: "在做事。", structuredJson: null, categories: null },
    ...over,
  });

const CTX: StateCtx = { runningId: null, mergingId: null, queued: new Set(), batchDay: false };

describe("segState / statusClass", () => {
  it("运行时状态优先于数据库状态", () => {
    const s = done({ id: 7 });
    expect(segState(s, { ...CTX, runningId: 7 })).toBe("running");
    expect(segState(s, { ...CTX, mergingId: 7 })).toBe("merging");
    expect(segState(s, CTX)).toBe("done");
  });
  it("排队：本页这一轮的目标，或批量正在处理这一天的待归纳段", () => {
    const p = seg({ id: 8 });
    expect(segState(p, { ...CTX, queued: new Set([8]) })).toBe("queued");
    expect(segState(p, { ...CTX, batchDay: true })).toBe("queued");
    expect(segState(seg({ status: "failed" }), { ...CTX, batchDay: true })).toBe("failed");
    expect(segState(p, CTX)).toBe("pending");
  });
  it("output_text 为空但结构化结果里有 overall_summary：仍算已归纳（与今日动态同口径）", () => {
    const s = seg({
      status: "completed",
      result: { aiProvider: null, aiModel: null, outputText: null, structuredJson: JSON.stringify({ overall_summary: "在写文档。" }), categories: null },
    });
    expect(segState(s, CTX)).toBe("done");
  });
  it("完成但没有正文 = 空摘要，归到失败", () => {
    const e = seg({ status: "completed", result: { aiProvider: null, aiModel: null, outputText: " null ", structuredJson: null, categories: null } });
    expect(segState(e, CTX)).toBe("empty");
    expect(statusClass("empty")).toBe("failed");
    expect(statusClass("running")).toBe("pending");
    expect(statusClass("queued")).toBe("pending");
    expect(statusClass("merging")).toBe("done");
  });
  it("计数", () => {
    const states: SegState[] = ["done", "merging", "running", "queued", "pending", "failed", "empty"];
    expect(filterCounts(states)).toEqual({ all: 7, done: 2, pending: 3, failed: 2 });
    expect(legendCounts(states)).toEqual({ done: 2, running: 1, failed: 2, pending: 2 });
  });
});

describe("appShares", () => {
  it("有后端聚合时按真实帧数", () => {
    const s = seg({ apps: [{ appId: "a.exe", frames: 30 }, { appId: "b.exe", frames: 10 }] });
    const sh = appShares(s);
    expect(sh.map((x) => x.appId)).toEqual(["a.exe", "b.exe"]);
    expect(sh[0].pct).toBeCloseTo(0.75);
  });
  it("没有聚合时数样本（含未知应用）", () => {
    const s = seg({
      samples: [frame(1, "a", 1), frame(2, "b", 2), frame(3, "b", 3), frame(4, null, 4)],
    });
    const sh = appShares(s);
    expect(sh.map((x) => [x.appId, x.frames])).toEqual([["b", 2], ["a", 1], [null, 1]]);
  });
  it("多段合并", () => {
    const sh = mergedShares([
      seg({ apps: [{ appId: "a", frames: 3 }] }),
      seg({ apps: [{ appId: "b", frames: 5 }, { appId: "a", frames: 4 }] }),
    ]);
    expect(sh.map((x) => [x.appId, x.frames])).toEqual([["a", 7], ["b", 5]]);
  });
  it("百分比格式", () => {
    expect(fmtPct(1)).toBe("100%");
    expect(fmtPct(0.996)).toBe("100%");
    expect(fmtPct(0.834)).toBe("83%");
    expect(fmtPct(0.012)).toBe("1%");
    expect(fmtPct(0.004)).toBe("<1%");
  });
});

describe("segmentGuardOnly：扩展连着、只写守卫要用的行时，抽屉不说「扩展未连接」", () => {
  const chromium = seg({ apps: [{ appId: "C:\\Apps\\chromium.exe", frames: 20 }, { appId: "code.exe", frames: 2 }] });
  const chrome = seg({ apps: [{ appId: "chrome.exe", frames: 20 }] });
  it("这段的浏览器能对上的来源（同品牌、或认不出品牌的 chromium）全都只写守卫要用的行", () => {
    // Windows：排除了 chrome.exe，用 Chromium 浏览（扩展报 chromium，说不准是不是被排除的 chrome.exe）
    expect(segmentGuardOnly(chromium, [{ browser: "chromium", guardOnly: true }])).toBe(true);
    expect(segmentGuardOnly(chrome, [{ browser: "chrome", guardOnly: true }, { browser: "edge", guardOnly: false }])).toBe(true);
  });
  it("有一个对得上的来源在正常记录、一个都对不上、或者读不到来源时为 false（照旧说「未连接」）", () => {
    expect(segmentGuardOnly(chrome, [{ browser: "chrome", guardOnly: false }, { browser: "chromium", guardOnly: true }])).toBe(false);
    expect(segmentGuardOnly(chromium, [{ browser: "edge", guardOnly: true }])).toBe(false);
    expect(segmentGuardOnly(chromium, [])).toBe(false);
    expect(segmentGuardOnly(chromium, null)).toBe(false);
    expect(segmentGuardOnly(seg({ apps: [{ appId: "code.exe", frames: 3 }] }), [{ browser: "chromium", guardOnly: true }])).toBe(false);
  });
  it("报 chromium 的来源对不上 Edge、Brave 的段：它们的扩展总报自己的品牌，没装扩展就照旧说「未连接」（复审 ui#3）", () => {
    const guarded = [{ browser: "chromium", guardOnly: true }];
    for (const appId of ["msedge.exe", "brave.exe", "com.microsoft.edgemac", "microsoft-edge"]) {
      expect(segmentGuardOnly(seg({ apps: [{ appId, frames: 20 }] }), guarded), appId).toBe(false);
    }
    // macOS 的 Google Chrome 里的扩展总报 chrome；Windows 的 chrome.exe 可能是 Chromium，照旧算
    expect(segmentGuardOnly(seg({ apps: [{ appId: "com.google.Chrome", frames: 20 }] }), guarded)).toBe(false);
    expect(segmentGuardOnly(chrome, guarded)).toBe(true);
    // 同品牌的来源照旧算
    expect(segmentGuardOnly(seg({ apps: [{ appId: "msedge.exe", frames: 20 }] }), [{ browser: "edge", guardOnly: true }])).toBe(true);
  });
  it("这段前后一条浏览器事件都没有：那时扩展还没连上（装扩展之前的老段），不按现在的标志说（复审 ui#3）", () => {
    const guarded = [{ browser: "chromium", guardOnly: true }];
    expect(segmentGuardOnly(chromium, guarded, 0)).toBe(false);
    expect(segmentGuardOnly(chromium, guarded, 12)).toBe(true);
    // 读不到条数：只看标志
    expect(segmentGuardOnly(chromium, guarded, null)).toBe(true);
  });
});

describe("sourceFitsApp：扩展来源可能装在哪个浏览器里（应用详情页的连接提示也用，复审 ui#2）", () => {
  it("同品牌，或认不出品牌的来源配可能是这类浏览器的进程", () => {
    expect(sourceFitsApp("edge", "msedge.exe")).toBe(true);
    expect(sourceFitsApp("chromium", "msedge.exe")).toBe(false);
    expect(sourceFitsApp("chromium", "brave.exe")).toBe(false);
    expect(sourceFitsApp("chromium", "C:\\Apps\\chromium.exe")).toBe(true);
    expect(sourceFitsApp("chromium", "chrome.exe")).toBe(true);
    expect(sourceFitsApp("chromium", "com.google.Chrome")).toBe(false);
    expect(sourceFitsApp("chrome", "chrome.exe")).toBe(true);
    expect(sourceFitsApp("chrome", "msedge.exe")).toBe(false);
    expect(sourceFitsApp("chromium", "code.exe")).toBe(false);
    expect(sourceFitsApp("chromium", null)).toBe(false);
  });
});

describe("cleanTitle / segTitles", () => {
  it("去方向控制符、浏览器后缀、未读计数", () => {
    expect(cleanTitle("\u202AYuvo - Google 搜索\u202C - Google Chrome", "Google Chrome")).toBe("Yuvo - Google 搜索");
    expect(cleanTitle("(3) 收件箱 - Microsoft\u200B Edge", "Edge")).toBe("收件箱");
    expect(cleanTitle("Reddit — Mozilla Firefox", "Firefox")).toBe("Reddit");
    expect(cleanTitle("群聊 (12)", "QQ")).toBe("群聊");
    expect(cleanTitle("  spaced   out  ")).toBe("spaced out");
  });
  it("和应用名、可执行文件名相同或是空标签页时丢掉", () => {
    expect(cleanTitle("QQ", "QQ", "QQ.exe")).toBe("");
    expect(cleanTitle("weixin", "微信", "Weixin.exe")).toBe("");
    expect(cleanTitle("Telegram", "Telegram Desktop", "C:\\Apps\\telegram.exe")).toBe("");
    expect(cleanTitle("TelegramDesktop", "Telegram")).toBe("");
    expect(cleanTitle("新标签页 - Google Chrome", "Google Chrome")).toBe("");
    expect(cleanTitle(null)).toBe("");
  });
  it("后端聚合优先，清洗后去重，最多 4 条", () => {
    const s = seg({
      titles: [
        { appId: "chrome.exe", title: "A - Google Chrome", frames: 9 },
        { appId: "chrome.exe", title: "A", frames: 3 },
        { appId: "qq.exe", title: "QQ", frames: 5 },
        { appId: "x", title: "B", frames: 2 },
        { appId: "x", title: "C", frames: 2 },
        { appId: "x", title: "D", frames: 1 },
        { appId: "x", title: "E", frames: 1 },
      ],
    });
    expect(segTitles(s, (id) => (id === "qq.exe" ? "QQ" : String(id)))).toEqual(["A", "B", "C", "D"]);
  });
  it("没有聚合时用样本的窗口标题", () => {
    const s = seg({
      samples: [frame(1, "a", 1, "Doc"), frame(2, "a", 2, "Doc"), frame(3, "b", 3, "Chat"), frame(4, "b", 4, null)],
    });
    expect(segTitles(s, () => "")).toEqual(["Doc", "Chat"]);
  });
});

describe("evenPick", () => {
  it("首尾必在、均匀", () => {
    const xs = Array.from({ length: 15 }, (_, i) => i);
    expect(evenPick(xs, 6)).toEqual([0, 3, 6, 8, 11, 14]);
    expect(evenPick(xs, 2)).toEqual([0, 14]);
    expect(evenPick(xs, 1)).toEqual([0]);
    expect(evenPick(xs, 0)).toEqual([]);
    expect(evenPick([1, 2], 6)).toEqual([1, 2]);
  });
});

describe("groupByHour / foldPendingRuns", () => {
  const rows = (list: [SegmentRow, SegState][]): RowEntry[] => list.map(([s, state]) => ({ seg: s, state }));

  it("按开始时间所在小时分组，跨小时 / 跨午夜的段归开始那一小时", () => {
    const g = groupByHour(
      rows([
        [seg({ start: at(15, 20), frameCount: 10 }), "pending"],
        [seg({ start: at(14, 56), frameCount: 5 }), "done"],
        [seg({ start: at(14, 40), minutes: 17, frameCount: 7 }), "failed"],
        [seg({ start: at(23, 58, 0, 9) }), "pending"],
      ]),
    );
    expect(g.map((x) => x.hour)).toEqual([15, 14, 23]);
    expect(g[1].rows.length).toBe(2);
    expect(g[1].frames).toBe(12);
    expect(g[1].counts).toEqual({ done: 1, running: 0, failed: 1, pending: 0 });
    // 前一天 23 点的段不会和当天 23 点混在一起
    expect(g[2].key).toBe(new Date(2026, 10, 9, 23).getTime());
  });

  it("连续 ≥3 段待归纳折叠；排队 / 失败会打断", () => {
    const r = rows([
      [seg({ id: 101 }), "pending"],
      [seg({ id: 102 }), "pending"],
      [seg({ id: 103 }), "pending"],
      [seg({ id: 104 }), "done"],
      [seg({ id: 105 }), "pending"],
      [seg({ id: 106 }), "queued"],
      [seg({ id: 107 }), "pending"],
      [seg({ id: 108 }), "pending"],
    ]);
    const items = foldPendingRuns(r, true);
    expect(items.map((i) => (i.kind === "fold" ? `fold:${i.key}` : i.seg.id))).toEqual([
      "fold:101-103",
      104,
      105,
      106,
      107,
      108,
    ]);
    expect(foldPendingRuns(r, false).every((i) => i.kind === "row")).toBe(true);
  });
});

describe("describeRanges", () => {
  const samples = [frame(10, "a", 3), frame(11, "a", 1), frame(12, "a", 2), frame(13, "a", 4)];
  it("按时间排序后的序号；端点不在列表里时按 id 数值范围挂到可见帧", () => {
    const r = describeRanges(samples, [
      { from_file: "11", to_file: "12", description: "前两张" },
      { from_file: "5", to_file: "10", description: "数值范围" },
      { from_file: "99", to_file: "100", description: "看不到" },
    ]);
    expect(r.ordered.map((f) => f.id)).toEqual([11, 12, 10, 13]);
    expect(r.ranges).toEqual([
      { from: 1, to: 2, text: "前两张" },
      { from: 3, to: 3, text: "数值范围" },
    ]);
    expect(r.byFrameId.get("12")).toBe("前两张");
    expect(r.byFrameId.get("10")).toBe("数值范围");
    expect(r.byFrameId.has("13")).toBe(false);
  });
});

describe("关键操作", () => {
  it("类型中文标签，未知类型原样", () => {
    expect(keyActionLabel("login")).toBe("登录");
    expect(keyActionLabel("oauth_authorize")).toBe("授权登录");
    expect(keyActionLabel("pay")).toBe("支付");
    expect(keyActionLabel("weird_type")).toBe("weird_type");
  });
  it("拆出开头的时间区间", () => {
    expect(splitLeadingRange("15:18:21-15:20:05：在 Claude 中修改")).toEqual({
      range: "15:18–15:20",
      start: "15:18",
      text: "在 Claude 中修改",
    });
    expect(splitLeadingRange("9:05 打开文档")).toEqual({ range: "09:05", start: "09:05", text: "打开文档" });
    expect(splitLeadingRange("没有时间")).toEqual({ range: null, start: null, text: "没有时间" });
  });
});

describe("segmentSections", () => {
  const md = [
    "在 Claude 里整理实现说明，并回复群消息。",
    "",
    "## 关键操作",
    "- 15:18:21-15:20:05：在 Claude 中修改布局章节。",
    "- 15:20:41 切到 Telegram",
    "## 主要活动",
    "- 撰写说明（Claude）",
    "## 重点内容",
    "- 右栏与侧栏互斥；",
  ].join("\n");
  it("开头一段 + 三小节；关键操作保留时间区间", () => {
    expect(segmentSections(md)).toEqual({
      lead: "在 Claude 里整理实现说明，并回复群消息。",
      keyActions: ["15:18:21-15:20:05：在 Claude 中修改布局章节", "15:20:41 切到 Telegram"],
      activities: ["撰写说明（Claude）"],
      highlights: ["右栏与侧栏互斥"],
    });
  });
  it("没有小节时全空", () => {
    expect(segmentSections("只有一句话")).toEqual({ lead: "只有一句话", keyActions: [], activities: [], highlights: [] });
  });
});

describe("展开卡片：标题 / 原始事件时间窗", () => {
  // 合并事件的第 3 段原始事件（与 harness 的桩数据同形）
  const orig3 = [
    "在哔哩哔哩打开事件解读视频并开始播放。期间两次切到 QQ 和微信查看新消息。",
    "",
    "## 关键操作",
    "- 14:40:22-14:41:30：查看 QQ 与微信消息",
    "- 14:41:35-14:45:20：打开视频开始播放",
    "",
    "## 主要活动",
    "- 观看视频（哔哩哔哩）",
  ].join("\n");

  it("stripTitleRange：只去开头的时间区间", () => {
    expect(stripTitleRange("14:29:51–15:18:10 期间，主要在 Claude 推进时间线重设计，穿插看视频与群聊")).toBe(
      "主要在 Claude 推进时间线重设计，穿插看视频与群聊",
    );
    expect(stripTitleRange("17:46:36-18:54:56 期间，主要跟进 AI 逆向防护研究")).toBe("主要跟进 AI 逆向防护研究");
    expect(stripTitleRange("14:29 至 14:40，看视频")).toBe("看视频");
    expect(stripTitleRange("9:05~9:20：整理文档")).toBe("整理文档");
    // 单个时间、去完为空、不在开头：原样
    expect(stripTitleRange("14:05 打开设置")).toBe("14:05 打开设置");
    expect(stripTitleRange("14:29–14:31")).toBe("14:29–14:31");
    expect(stripTitleRange("在 14:29–14:31 之间回复")).toBe("在 14:29–14:31 之间回复");
    // 「内容」里的「内」不是「时段内」
    expect(stripTitleRange("14:29–14:31 内容整理")).toBe("内容整理");
    expect(stripTitleRange("14:29–14:31 内，整理文档")).toBe("整理文档");
  });

  it("parseClockRange：开头的时间 / 时间区间", () => {
    expect(parseClockRange("14:40:22-14:41:30：查看 QQ 与微信消息")).toEqual({ start: "14:40:22", end: "14:41:30" });
    expect(parseClockRange("9:05 打开文档")).toEqual({ start: "09:05", end: null });
    expect(parseClockRange("14:05–14:20 写代码")).toEqual({ start: "14:05", end: "14:20" });
    expect(parseClockRange("没有时间")).toBeNull();
    expect(parseClockRange("25:00 不是时间")).toBeNull();
  });

  it("partSpanOf：第一条关键操作的开始 → 最后一条的结束", () => {
    const span = (md: string) => partSpanOf(segmentSections(md).keyActions);
    expect(span(orig3)).toEqual({ from: "14:40:22", to: "14:45:20" });
    expect(span("## 关键操作\n- 14:05 打开设置\n- 14:09 关掉设置")).toEqual({ from: "14:05", to: "14:09" });
    expect(span("只有一句话")).toBeNull();
    expect(span("## 关键操作\n- 打开设置\n- 14:09 关掉设置")).toBeNull();
    expect(partSpanOf(["14:05-14:06 打开设置", "14:09:30–14:10:02 关掉设置"])).toEqual({ from: "14:05", to: "14:10:02" });
    expect(partSpanOf([])).toBeNull();
  });

  it("clockToMs：落在 anchor 那天，跨午夜挪一天；roundUp 到这一分钟 / 这一秒末尾", () => {
    const anchor = at(14, 29, 51);
    expect(clockToMs("14:40:22", anchor)).toBe(at(14, 40, 22));
    expect(clockToMs("14:45", anchor)).toBe(at(14, 45));
    expect(clockToMs("14:45", anchor, true)).toBe(at(14, 45) + 59_999);
    expect(clockToMs("14:45:20", anchor, true)).toBe(at(14, 45, 20) + 999);
    // 23:58 开始的段，00:03 是第二天
    expect(clockToMs("00:03", at(23, 58))).toBe(at(0, 3, 0, 11));
    // 00:02 开始的段，23:59 是前一天
    expect(clockToMs("23:59", at(0, 2))).toBe(at(23, 59, 0, 9));
    expect(clockToMs("x", anchor)).toBeNaN();
  });

  it("splitKeywords：末尾的关键词单独一行", () => {
    expect(splitKeywords("QQ 的群聊窗口，用户回复后切走了。\n关键词：QQ、群聊")).toEqual({
      body: "QQ 的群聊窗口，用户回复后切走了。",
      kw: "关键词：QQ、群聊",
    });
    expect(splitKeywords("画面切到桌面。关键词：桌面、任务栏")).toEqual({ body: "画面切到桌面。", kw: "关键词：桌面、任务栏" });
    expect(splitKeywords("没有关键词的一段描述。")).toEqual({ body: "没有关键词的一段描述。", kw: null });
    expect(splitKeywords("Keywords: a, b")).toEqual({ body: "", kw: "Keywords: a, b" });
    expect(splitKeywords("A desktop.\nkeywords: desktop")).toEqual({ body: "A desktop.", kw: "keywords: desktop" });
  });
});

describe("描述范围", () => {
  it("rangeOfFrame：第 index 张（0 起）落在哪条描述里", () => {
    const ranges = [
      { from: 1, to: 4, text: "a" },
      { from: 7, to: 7, text: "b" },
    ];
    expect(rangeOfFrame(ranges, 0)?.text).toBe("a");
    expect(rangeOfFrame(ranges, 2)?.text).toBe("a");
    expect(rangeOfFrame(ranges, 3)?.text).toBe("a");
    expect(rangeOfFrame(ranges, 6)?.text).toBe("b");
    expect(rangeOfFrame(ranges, 4)).toBeNull();
    expect(rangeOfFrame(ranges, 5)).toBeNull();
    expect(rangeOfFrame(ranges, -1)).toBeNull();
    expect(rangeOfFrame([], 0)).toBeNull();
  });

});

describe("shareSegmentRows", () => {
  const mk = () => [
    seg({ id: 901, start: at(9, 5), samples: [frame(1, "a.exe", at(9, 5))], samplesTotal: 1 }),
    seg({ id: 902, start: at(9, 0), samples: [frame(2, "a.exe", at(9, 0))], samplesTotal: 1 }),
  ];
  it("内容没变：返回上一次的数组本身", () => {
    const prev = mk();
    expect(shareSegmentRows(prev, mk())).toBe(prev);
  });
  it("只换掉变了的那一段，其余沿用旧对象", () => {
    const prev = mk();
    const next = mk();
    next[0] = { ...next[0], status: "completed", result: { aiProvider: null, aiModel: null, outputText: "x", structuredJson: null, categories: null } };
    const out = shareSegmentRows(prev, next);
    expect(out).not.toBe(prev);
    expect(out[0]).toBe(next[0]);
    expect(out[1]).toBe(prev[1]);
  });
  it("段被删 / 新增：数组换新，留下的段仍复用", () => {
    const prev = mk();
    const out = shareSegmentRows(prev, [mk()[1]]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(prev[1]);
    expect(shareSegmentRows(null, prev)).toBe(prev);
  });
  it("样本收藏状态变了也算变化", () => {
    const prev = mk();
    const next = mk();
    next[1] = { ...next[1], samples: [{ ...next[1].samples[0], starred: true }] };
    expect(shareSegmentRows(prev, next)[1]).toBe(next[1]);
  });
});
