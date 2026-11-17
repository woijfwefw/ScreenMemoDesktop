import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ScopeChip } from "./types";

// i18n 加载时读 localStorage（语言偏好）：node 环境先打桩，再动态 import
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem() {}, removeItem() {} });
type Resolver = typeof import("./scopeResolver");
type I18n = typeof import("../../i18n");
let R: Resolver;
let i18n: I18n;
beforeAll(async () => {
  R = await import("./scopeResolver");
  i18n = await import("../../i18n");
});
afterEach(() => i18n.setLangPref("zh"));

/** 本地时间 */
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
// 2026-11-16 是周一（规格里的「今天」）；11/18 周三
const WED = at(2026, 11, 18, 15, 52);
const MON = at(2026, 11, 16, 9, 30);
const time = (preset: "today" | "yesterday" | "thisWeek" | "lastWeek", id = "t"): ScopeChip => ({ id, kind: "time", preset });

describe("weekStartDay：跟随区域设置", () => {
  it("zh-CN 周一、en-US 周日、ar 周六", () => {
    expect(R.weekStartDay("zh-CN")).toBe(1);
    expect(R.weekStartDay("en-US")).toBe(0);
    expect(R.weekStartDay("ar")).toBe(6);
    expect(R.weekStartDay("en-GB")).toBe(1);
    expect(R.weekStartDay("ja-JP")).toBe(0);
  });
  it("坏的语言标签按周一", () => {
    expect(R.weekStartDay("not a locale!!")).toBe(1);
  });
});

describe("presetRange：今天 / 昨天 / 本周 / 上周", () => {
  it("今天 = 今天 0 点到现在；昨天 = 昨天 0 点到今天 0 点", () => {
    expect(R.presetRange("today", { now: WED })).toEqual({ start: at(2026, 11, 18), end: WED });
    expect(R.presetRange("yesterday", { now: WED })).toEqual({ start: at(2026, 11, 17), end: at(2026, 11, 18) });
  });
  it("zh-CN：本周从周一 11/16 起，上周 11/09–11/15", () => {
    expect(R.presetRange("thisWeek", { now: WED, locale: "zh-CN" })).toEqual({ start: at(2026, 11, 16), end: WED });
    expect(R.presetRange("lastWeek", { now: WED, locale: "zh-CN" })).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
  });
  it("en-US：本周从周日 11/15 起，上周 11/08–11/14", () => {
    expect(R.presetRange("thisWeek", { now: WED, locale: "en-US" })).toEqual({ start: at(2026, 11, 15), end: WED });
    expect(R.presetRange("lastWeek", { now: WED, locale: "en-US" })).toEqual({ start: at(2026, 11, 8), end: at(2026, 11, 15) });
  });
  it("ar：本周从周六 11/14 起，上周 11/07–11/13", () => {
    expect(R.presetRange("thisWeek", { now: WED, locale: "ar" })).toEqual({ start: at(2026, 11, 14), end: WED });
    expect(R.presetRange("lastWeek", { now: WED, locale: "ar" })).toEqual({ start: at(2026, 11, 7), end: at(2026, 11, 14) });
  });
  it("周起始日当天发问：本周只有今天", () => {
    expect(R.presetRange("thisWeek", { now: MON, locale: "zh-CN" })).toEqual({ start: at(2026, 11, 16), end: MON });
    expect(R.presetRange("lastWeek", { now: MON, locale: "zh-CN" })).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
  });
  it("自定义没有固定值", () => {
    expect(R.presetRange("custom", { now: WED })).toBeNull();
  });
});

describe("跨夏令时（America/New_York）", () => {
  const original = process.env.TZ;
  afterEach(() => {
    process.env.TZ = original;
  });
  it("春季拨快那周：上周一 / 本周一都是 0 点，上周只有 167 小时", () => {
    process.env.TZ = "America/New_York";
    // 2026-03-08（周日）02:00 拨快一小时
    const now = new Date(2026, 2, 11, 12).getTime();
    const last = R.presetRange("lastWeek", { now, locale: "zh-CN" })!;
    expect(new Date(last.start).getHours()).toBe(0);
    expect(new Date(last.end).getHours()).toBe(0);
    expect(new Date(last.start).getDate()).toBe(2);
    expect(new Date(last.end).getDate()).toBe(9);
    expect((last.end - last.start) / 3_600_000).toBe(167);
    const us = R.presetRange("thisWeek", { now, locale: "en-US" })!;
    expect(new Date(us.start).getDate()).toBe(8);
    expect(new Date(us.start).getHours()).toBe(0);
  });
  it("秋季拨慢那周：上周 169 小时，昨天 25 小时", () => {
    process.env.TZ = "America/New_York";
    // 2026-11-01（周日）02:00 拨慢一小时
    const now = new Date(2026, 10, 4, 12).getTime();
    const last = R.presetRange("lastWeek", { now, locale: "zh-CN" })!;
    expect((last.end - last.start) / 3_600_000).toBe(169);
    expect(new Date(last.end).getDate()).toBe(2);
    const sunday = new Date(2026, 10, 2, 10).getTime();
    const y = R.presetRange("yesterday", { now: sunday })!;
    expect((y.end - y.start) / 3_600_000).toBe(25);
    expect(new Date(y.start).getHours()).toBe(0);
  });
});

describe("resolveScope", () => {
  it("应用 chip 去重；时间按 chip 解析", () => {
    const r = R.resolveScope(
      [
        { id: "a", kind: "app", appId: "figma.exe" },
        { id: "b", kind: "app", appId: "figma.exe" },
        time("thisWeek"),
      ],
      [],
      { now: WED, locale: "zh-CN" },
    );
    expect(r.apps).toEqual(["figma.exe"]);
    expect(r.start).toBe(at(2026, 11, 16));
    expect(r.end).toBe(WED);
    expect(r.conflicts).toEqual([]);
  });
  it("自定义：start / end 原样；没给 end = 到现在", () => {
    const fixed = R.resolveScope([{ id: "c", kind: "time", preset: "custom", start: at(2026, 11, 15, 13, 40), end: at(2026, 11, 15, 14, 30) }], [], { now: WED });
    expect([fixed.start, fixed.end]).toEqual([at(2026, 11, 15, 13, 40), at(2026, 11, 15, 14, 30)]);
    const open = R.resolveScope([{ id: "c", kind: "time", preset: "custom", start: at(2026, 11, 9) }], [], { now: WED });
    expect([open.start, open.end]).toEqual([at(2026, 11, 9), WED]);
  });
  it("上下文卡：单帧给那一帧的 id，一段时间线不塞帧 id，动态卡片给段 id", () => {
    const frame = (id: number) => ({ id, capturedAt: WED, absPath: "", appId: "figma.exe", ocrText: null, deviceId: "d", starred: false, note: null, ocrRegions: null, fileSize: 0 });
    const r = R.resolveScope(
      [{ id: "s", kind: "segment", day: "2026-11-15", segmentId: 88 }],
      [
        { id: "1", source: "timeline", kind: "frame", frames: [frame(48213), frame(48214)] },
        { id: "2", source: "timeline", kind: "span", frames: [frame(1), frame(2), frame(3)], start: at(2026, 11, 18, 13), end: at(2026, 11, 18, 14) },
        { id: "3", source: "dynamics", kind: "segment", segment: { day: "2026-11-15", id: 90 } },
        { id: "4", source: "dynamics", kind: "segment", segment: { day: "2026-11-15", id: 88 } },
      ],
      { now: WED },
    );
    expect(r.frameIds).toEqual([48213]);
    expect(r.segmentIds).toEqual([88, 90]);
  });
  it("人话摘要：附加内容 → 时间 → 应用", () => {
    const r = R.resolveScope(
      [time("thisWeek"), { id: "a", kind: "app", appId: "figma.exe" }],
      [{ id: "1", source: "timeline", kind: "frame", frames: [] }],
      { now: WED, locale: "zh-CN", appName: (id) => (id === "figma.exe" ? "Figma" : id) },
    );
    expect(r.summary).toBe("这张截图和上面的文字 · 本周（11/16 起） · 只看 Figma");
  });
  it("英文摘要", () => {
    i18n.setLangPref("en");
    const r = R.resolveScope([time("lastWeek"), { id: "a", kind: "app", appId: "figma.exe" }], [], {
      now: WED,
      locale: "zh-CN",
      appName: () => "Figma",
    });
    expect(r.summary).toBe("Last week (11/09–11/15) · Figma only");
  });
  it("没有范围时摘要为空", () => {
    expect(R.resolveScope([], []).summary).toBe("");
  });
});

describe("findPeriodMentions：中 / 英 / 日的相对时间词", () => {
  it("长词优先，不重复算", () => {
    expect(R.findPeriodMentions("the day before yesterday and yesterday").map((m) => m.period)).toEqual(["dayBefore", "yesterday"]);
    expect(R.findPeriodMentions("一昨日と昨日").map((m) => [m.period, m.word])).toEqual([
      ["dayBefore", "一昨日"],
      ["yesterday", "昨日"],
    ]);
    expect(R.findPeriodMentions("上个月和这个月").map((m) => m.period)).toEqual(["lastMonth", "thisMonth"]);
  });
  it("英文不分大小写、按词边界", () => {
    expect(R.findPeriodMentions("LAST WEEK vs this week").map((m) => m.period)).toEqual(["lastWeek", "thisWeek"]);
    expect(R.findPeriodMentions("todayish")).toEqual([]);
  });
});

describe("detectConflicts", () => {
  const opts = { now: WED, locale: "zh-CN" };
  it("中文：范围只有本周，问题里说「上周」", () => {
    const chips = [time("thisWeek"), { id: "a", kind: "app" as const, appId: "figma.exe" }];
    const [c, ...rest] = R.detectConflicts("这一版和上周那版比改了什么？", chips, opts);
    expect(rest).toEqual([]);
    expect(c.text).toBe("你提到「上周」，但范围只有本周（11/16 起）。");
    expect(c.fixes.map((f) => f.label)).toEqual(["一并查上周", "只看本周"]);
    // 一并查上周 = 时间 chip 换成 11/09 至今（位置不变），应用 chip 留着
    const next = c.fixes[0].chips;
    expect(next[1]).toEqual(chips[1]);
    expect(next[0]).toMatchObject({ kind: "time", preset: "custom", start: at(2026, 11, 9), label: "11/09 至今" });
    expect((next[0] as { end?: number }).end).toBeUndefined();
    // 只看本周 = 不改
    expect(c.fixes[1].chips).toEqual(chips);
  });
  it("英文：last week", () => {
    i18n.setLangPref("en");
    const [c] = R.detectConflicts("What changed since last week?", [time("thisWeek")], opts);
    expect(c.text).toBe('You mentioned "last week", but the range is this week only (since 11/16).');
    expect(c.fixes.map((f) => f.label)).toEqual(["Include last week", "This week only"]);
  });
  it("日文：先週 冲突；昨日 / 一昨日 在本周里不冲突", () => {
    expect(R.detectConflicts("先週のバージョンと比べて", [time("thisWeek")], opts)).toHaveLength(1);
    expect(R.detectConflicts("昨日と一昨日に見たもの", [time("thisWeek")], opts)).toEqual([]);
    const [c] = R.detectConflicts("一昨日に見た動画", [time("today")], opts);
    expect(c.text).toBe("你提到「一昨日」，但范围只有今天（11/18）。");
  });
  it("在范围里的词不冲突；没有时间 chip 不冲突", () => {
    expect(R.detectConflicts("今天上午看了什么", [time("today")], opts)).toEqual([]);
    expect(R.detectConflicts("昨天下午我在看什么？", [time("yesterday")], opts)).toEqual([]);
    expect(R.detectConflicts("昨天下午我在看什么？", [time("thisWeek")], opts)).toEqual([]);
    expect(R.detectConflicts("上周那版", [{ id: "a", kind: "app", appId: "figma.exe" }], opts)).toEqual([]);
    expect(R.detectConflicts("", [time("today")], opts)).toEqual([]);
  });
  it("范围是今天、问昨天：一并查昨天 = 昨天 0 点至今", () => {
    const [c] = R.detectConflicts("昨天的会议说了什么", [time("today")], opts);
    expect(c.text).toBe("你提到「昨天」，但范围只有今天（11/18）。");
    expect(c.fixes[0].label).toBe("一并查昨天");
    expect(c.fixes[0].chips[0]).toMatchObject({ preset: "custom", start: at(2026, 11, 17), label: "11/17 至今" });
    expect(c.fixes[1].label).toBe("只看今天");
  });
  it("范围是上周、问这周：一并查本周 = 上周一至今", () => {
    const [c] = R.detectConflicts("这周和那时比怎么样", [time("lastWeek")], opts);
    expect(c.text).toBe("你提到「这周」，但范围只有上周（11/09–11/15）。");
    expect(c.fixes[0].chips[0]).toMatchObject({ preset: "custom", start: at(2026, 11, 9) });
  });
  it("一并查后正好是某个预设时用预设（范围昨天、问今天 → 不是预设；范围今天、问本周 → 本周）", () => {
    const [c] = R.detectConflicts("本周都做了什么", [time("today")], opts);
    expect(c.fixes[0].chips[0]).toMatchObject({ kind: "time", preset: "thisWeek" });
  });
  it("自定义范围：写它的标签", () => {
    const chip: ScopeChip = { id: "c", kind: "time", preset: "custom", start: at(2026, 11, 18, 13, 40), end: at(2026, 11, 18, 14, 30), label: "13:40–14:30 · Coursera" };
    const [c] = R.detectConflicts("和昨天比呢", [chip], opts);
    expect(c.text).toBe("你提到「昨天」，但范围只有这段时间（13:40–14:30 · Coursera）。");
    expect(c.fixes[1].label).toBe("只看这段时间");
  });
  it("冲突 id 稳定（同样的输入、同样的 chip）", () => {
    const a = R.detectConflicts("上周", [time("thisWeek")], opts)[0].id;
    const b = R.detectConflicts("上周那版呢", [time("thisWeek")], { ...opts, now: WED + 30_000 })[0].id;
    expect(a).toBe(b);
  });
});

describe("周一发问「本周」的整理类问题", () => {
  it("zh-CN 周一 + 本周 chip + 整理：提示「本周」只有今天，一键改查上周", () => {
    const [c] = R.detectConflicts("整理一下本周的学习时间，按课程分", [time("thisWeek")], { now: MON, locale: "zh-CN" });
    expect(c.text).toBe("今天是周一，「本周」只有今天（11/16）。");
    expect(c.fixes[0].label).toBe("改查上周（11/09–11/15）");
    expect(c.fixes[0].chips).toEqual([{ id: "t+lastWeek", kind: "time", preset: "lastWeek" }]);
    expect(c.fixes[1].label).toBe("只看本周");
    expect(c.fixes[1].chips).toEqual([time("thisWeek")]);
  });
  it("没选时间、话里说「本周」+ 周报：同样提示，「只看本周」会补上本周 chip", () => {
    const [c] = R.detectConflicts("帮我写本周周报", [], { now: MON, locale: "zh-CN" });
    expect(c.fixes[1].chips).toEqual([{ id: "week+thisWeek", kind: "time", preset: "thisWeek" }]);
  });
  it("英文 review + this week，en-US 的周日才是第一天", () => {
    i18n.setLangPref("en");
    const sunday = at(2026, 11, 15, 10);
    const [c] = R.detectConflicts("Recap this week for me", [], { now: sunday, locale: "en-US" });
    expect(c.text).toBe('Today is Sunday, so "this week" is just today (11/15).');
    expect(c.fixes[0].label).toBe("Use last week (11/08–11/14)");
    // 周一在 en-US 不是一周的第一天：不提示
    expect(R.detectConflicts("Recap this week for me", [], { now: MON, locale: "en-US" })).toEqual([]);
  });
  it("不是整理类、或者不是第一天：不提示", () => {
    expect(R.detectConflicts("本周看了哪些视频", [time("thisWeek")], { now: MON, locale: "zh-CN" })).toEqual([]);
    expect(R.detectConflicts("整理一下本周的学习时间", [time("thisWeek")], { now: WED, locale: "zh-CN" })).toEqual([]);
  });
});

describe("dayRangeChip：「自定义…」日历选出的整天", () => {
  const opts = { now: WED, locale: "zh-CN" };
  it("正好是预设时用预设", () => {
    expect(R.dayRangeChip(WED, WED, opts)).toEqual({ kind: "time", preset: "today" });
    expect(R.dayRangeChip(at(2026, 11, 17), at(2026, 11, 17, 18), opts)).toEqual({ kind: "time", preset: "yesterday" });
    expect(R.dayRangeChip(at(2026, 11, 16), WED, opts)).toEqual({ kind: "time", preset: "thisWeek" });
    expect(R.dayRangeChip(at(2026, 11, 15), at(2026, 11, 9), opts)).toEqual({ kind: "time", preset: "lastWeek" });
  });
  it("到今天 = 至今；否则整天区间", () => {
    expect(R.dayRangeChip(at(2026, 11, 10), WED, opts)).toEqual({ kind: "time", preset: "custom", start: at(2026, 11, 10), label: "11/10 至今" });
    expect(R.dayRangeChip(at(2026, 11, 3), at(2026, 11, 5), opts)).toEqual({
      kind: "time",
      preset: "custom",
      start: at(2026, 11, 3),
      end: at(2026, 11, 6),
      label: "11/03–11/05",
    });
  });
});

describe("格式化", () => {
  it("区间短写法", () => {
    expect(R.fmtSpan(at(2026, 11, 18, 13, 40), at(2026, 11, 18, 14, 30), WED)).toBe("今天 13:40–14:30");
    expect(R.fmtSpan(at(2026, 11, 9), at(2026, 11, 16), WED)).toBe("11/09–11/15");
    expect(R.fmtSpan(at(2026, 11, 9), WED, WED)).toBe("11/09 至今");
    expect(R.fmtDayRange(at(2026, 11, 15), at(2026, 11, 16), WED)).toBe("11/15");
  });
  it("chip 文字和悬停提示", () => {
    expect(R.chipLabel(time("thisWeek"))).toBe("本周");
    expect(R.chipTitle(time("thisWeek"), { now: WED, locale: "zh-CN" })).toBe("11/16（周一）至今");
    expect(R.chipTitle(time("lastWeek"), { now: WED, locale: "zh-CN" })).toBe("11/09–11/15");
    i18n.setLangPref("en");
    expect(R.chipLabel(time("thisWeek"))).toBe("This week");
    expect(R.chipTitle(time("thisWeek"), { now: WED, locale: "zh-CN" })).toBe("Since Mon 11/16");
  });
  it("时长：和时间线同一套写法", () => {
    expect(R.fmtUsage(93 * 60_000)).toBe("1 小时 33 分");
    expect(R.fmtUsage(50 * 60_000)).toBe("50 分钟");
    expect(R.fmtUsage(20_000)).toBe("不到 1 分钟");
  });
});

describe("appUsageFromFrames：按设备算到下一帧，单次最多 2 分钟", () => {
  it("估算每个应用的时长", () => {
    const t0 = at(2026, 11, 18, 9);
    const usage = R.appUsageFromFrames(
      [
        { appId: "code", capturedAt: t0, deviceId: "a" },
        { appId: "code", capturedAt: t0 + 30_000, deviceId: "a" },
        { appId: "figma", capturedAt: t0 + 60_000, deviceId: "a" },
        // 离开了 1 小时：只算 2 分钟
        { appId: "code", capturedAt: t0 + 3_660_000, deviceId: "a" },
        // 另一台设备各算各的
        { appId: "figma", capturedAt: t0, deviceId: "b" },
        { appId: "figma", capturedAt: t0 + 10_000, deviceId: "b" },
      ],
      t0 + 3_690_000,
    );
    expect(usage).toEqual([
      { appId: "figma", ms: 120_000 + 10_000 + 120_000, frames: 3 },
      { appId: "code", ms: 30_000 + 30_000 + 30_000, frames: 3 },
    ]);
  });
});
