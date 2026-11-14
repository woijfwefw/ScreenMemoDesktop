import { describe, expect, it } from "vitest";
import type { FrameRow } from "../../types";
import { titleKey as desktopTitleKey } from "../../../desktop/data/queries";
import {
  columnHeight,
  columnLayout,
  commonTitleSuffix,
  dailySeries,
  displayTitle,
  fmtUsage,
  groupSimilar,
  jaccard,
  peakHours,
  relatedAsSegmentRow,
  textSignature,
  titleKey,
  windowTabs,
  type Usage,
} from "./detail";
import { toDaySegment } from "../../timeline/segmentsView";

const MIN = 60_000;
const at = (h: number, m: number, s = 0) => new Date(2026, 10, 14, h, m, s).getTime();

let nextId = 1;
const frame = (capturedAt: number, windowTitle: string | null, ocrText: string | null, fileSize = 100_000): FrameRow => ({
  id: nextId++,
  capturedAt,
  absPath: "",
  appId: "chrome.exe",
  ocrText,
  deviceId: "d1",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize,
  windowTitle,
});

describe("fmtUsage", () => {
  it("分钟、小时、整点小时、不到 1 分钟、0", () => {
    expect(fmtUsage(0)).toBe("—");
    expect(fmtUsage(20_000)).toBe("不到 1 分钟");
    expect(fmtUsage(45 * MIN)).toBe("45 分钟");
    expect(fmtUsage(72 * MIN)).toBe("1 小时 12 分");
    expect(fmtUsage(120 * MIN)).toBe("2 小时");
  });
});

describe("dailySeries", () => {
  it("补齐 30 天，最后一天是今天，没记录的天为 0", () => {
    const now = at(15, 0);
    const s = dailySeries([{ day: "2026-11-14", frames: 3, ms: 5 * MIN }, { day: "2026-11-01", frames: 1, ms: MIN }], now);
    expect(s).toHaveLength(30);
    expect(s[29]).toEqual({ day: "2026-11-14", frames: 3, ms: 5 * MIN });
    expect(s[0].day).toBe("2026-10-16");
    expect(s.find((d) => d.day === "2026-11-01")?.ms).toBe(MIN);
    expect(s.find((d) => d.day === "2026-11-02")?.ms).toBe(0);
  });
});

describe("peakHours", () => {
  const hours = (pairs: [number, number][]): Usage[] => {
    const out = Array.from({ length: 24 }, () => ({ frames: 0, ms: 0 }));
    for (const [h, m] of pairs) out[h] = { frames: m, ms: m * MIN };
    return out;
  };
  it("找最常用的连续两小时，跨午夜也算", () => {
    expect(peakHours(hours([[14, 30], [15, 40], [9, 5]]))).toMatchObject({ from: 14, to: 16 });
    expect(peakHours(hours([[23, 30], [0, 30], [12, 5]]))).toMatchObject({ from: 23, to: 1 });
  });
  it("太少或太分散时不说", () => {
    expect(peakHours(hours([[14, 5]]))).toBeNull();
    expect(peakHours(hours(Array.from({ length: 24 }, (_, h) => [h, 10] as [number, number])))).toBeNull();
  });
});

describe("columnLayout / columnHeight", () => {
  it("整数柱宽，余数平分两侧", () => {
    const { x, w } = columnLayout(100, 4, 3);
    expect(w).toBe(22);
    expect(x).toEqual([1, 26, 51, 76]);
    expect(x[3] + w).toBeLessThanOrEqual(100);
  });
  it("太窄时柱宽至少 1", () => {
    expect(columnLayout(10, 30, 1).w).toBe(1);
  });
  it("柱高线性，有值的至少 min，0 不画", () => {
    expect(columnHeight(0, 10, 52, 2)).toBe(0);
    expect(columnHeight(10, 10, 52, 2)).toBe(52);
    expect(columnHeight(0.01, 10, 52, 2)).toBe(2);
  });
});

describe("titleKey", () => {
  const samples = [
    "‎jay lea @ ‎jdhf ogff (37085)",
    "(3) Inbox - Gmail - Google Chrome",
    "[12] 群聊",
    "  GitHub   - Google Chrome ",
    "\"咕咕咕\"的聊天记录(7)",
    "第二季3_哔哩哔哩_bilibili - Google Chrome",
    "",
    null,
    "x".repeat(300),
  ];
  it("去掉不可见字符、未读计数、多余空白", () => {
    expect(titleKey(samples[0])).toBe("jay lea @ jdhf ogff");
    expect(titleKey(samples[1])).toBe("Inbox - Gmail - Google Chrome");
    expect(titleKey(samples[2])).toBe("群聊");
    expect(titleKey(samples[3])).toBe("GitHub - Google Chrome");
    expect(titleKey(samples[4])).toBe("\"咕咕咕\"的聊天记录");
    expect(titleKey(null)).toBe("");
    expect(titleKey(samples[8])).toHaveLength(200);
  });
  it("和桌面端的 titleKey（SQL 函数 sm_title_key）逐条一致", () => {
    for (const s of samples) expect(titleKey(s)).toBe(desktopTitleKey(s));
  });
});

describe("commonTitleSuffix / displayTitle", () => {
  it("按帧数加权过半的共同结尾才去掉", () => {
    const wins = [
      { key: "GitHub - Google Chrome", frames: 50 },
      { key: "LINUX DO - Google Chrome", frames: 30 },
      { key: "新标签页", frames: 10 },
    ];
    const suffix = commonTitleSuffix(wins);
    expect(suffix).toBe(" - Google Chrome");
    expect(displayTitle("GitHub - Google Chrome", suffix)).toBe("GitHub");
    expect(displayTitle("新标签页", suffix)).toBe("新标签页");
    expect(displayTitle(" - Google Chrome", suffix)).toBe(" - Google Chrome");
  });
  it("没有过半的结尾时不动", () => {
    expect(commonTitleSuffix([{ key: "A - X", frames: 1 }, { key: "B - Y", frames: 1 }, { key: "C", frames: 5 }])).toBeNull();
    expect(commonTitleSuffix([{ key: "Claude", frames: 100 }])).toBeNull();
  });
});

describe("windowTabs", () => {
  const w = (key: string, min: number) => ({ key, frames: min, ms: min * MIN, lastAt: 0 });
  it("一个主窗口 + 几个零头：不出窗口筛选", () => {
    const wins = [w("Claude", 354), w("选择文件夹", 0.2), w("Select a folder", 0.1)];
    expect(windowTabs(wins, 354 * MIN)).toEqual({ tabs: [wins[0]], row: false, more: false });
  });
  it("两个以上值得单独看的窗口：列成 tab，其余进下拉", () => {
    const wins = [w("A", 60), w("B", 30), w("C", 20), w("D", 10), w("E", 0.5)];
    const r = windowTabs(wins, 120 * MIN);
    expect(r.tabs.map((x) => x.key)).toEqual(["A", "B", "C"]);
    expect(r).toMatchObject({ row: true, more: true });
  });
  it("窗口很多但只有一个主窗口：仍给下拉", () => {
    const wins = [w("Main", 240), w("x", 0.5), w("y", 0.4), w("z", 0.3)];
    expect(windowTabs(wins, 240 * MIN)).toMatchObject({ row: true, more: true });
  });
});

describe("textSignature / jaccard", () => {
  it("忽略空白；太短的文字没有签名", () => {
    expect(textSignature("ab")).toBeNull();
    expect(textSignature(null)).toBeNull();
    const a = textSignature("hello world")!;
    const b = textSignature("hello  world\n")!;
    expect(jaccard(a, b)).toBe(1);
    expect(jaccard(a, textSignature("completely different")!)).toBeLessThan(0.2);
  });
});

describe("groupSimilar", () => {
  const page = "会员运营 wuuud 订单 列表 第一页 用户 张三 李四 王五 状态 已支付 待发货 搜索 筛选 导出 ".repeat(4);
  it("同一窗口、文字几乎一样的连续截图并成一组，代表是最新那张", () => {
    const fs = [
      frame(at(10, 3), "后台 - Google Chrome", page + "10:03"),
      frame(at(10, 2), "后台 - Google Chrome", page + "10:02"),
      frame(at(10, 1), "后台 - Google Chrome", page + "10:01"),
    ];
    const g = groupSimilar(fs);
    expect(g).toHaveLength(1);
    expect(g[0][0]).toBe(fs[0]);
    expect(g[0]).toHaveLength(3);
  });
  it("换了窗口、内容变了、隔太久、跨度超过 15 分钟都分开", () => {
    const other = "完全不同的页面 设置 账户 安全 隐私 通知 外观 语言 关于 帮助 反馈 ".repeat(4);
    const fs = [
      frame(at(11, 0), "后台 - Google Chrome", page),
      frame(at(10, 59), "GitHub - Google Chrome", page),
      frame(at(10, 58), "GitHub - Google Chrome", other),
      frame(at(10, 40), "GitHub - Google Chrome", other),
    ];
    expect(groupSimilar(fs).map((g) => g.length)).toEqual([1, 1, 1, 1]);
    const long = Array.from({ length: 20 }, (_, i) => frame(at(12, 0) - i * MIN, "视频", page));
    expect(groupSimilar(long).map((g) => g.length)).toEqual([16, 4]);
  });
  it("未读计数变了仍算同一个窗口；两帧都没有文字时看间隔和文件大小", () => {
    const fs = [
      frame(at(9, 0, 30), "(2) 聊天", page),
      frame(at(9, 0, 0), "(1) 聊天", page),
      frame(at(8, 0, 40), "桌面", null, 100_000),
      frame(at(8, 0, 0), "桌面", null, 104_000),
      frame(at(7, 59, 30), "桌面", null, 200_000),
    ];
    expect(groupSimilar(fs).map((g) => g.length)).toEqual([2, 2, 1]);
  });
});

describe("relatedAsSegmentRow", () => {
  it("v2 结果能被 toDaySegment 读出标题和摘要", () => {
    const row = relatedAsSegmentRow({
      id: 9,
      startTime: at(14, 0),
      endTime: at(14, 15),
      merged: false,
      outputText: null,
      structuredJson: JSON.stringify({ v: 2, title: "重构应用详情页", overall_summary: "加了使用节律。\n\n第二段" }),
      categories: null,
      appFrames: 40,
      allFrames: 50,
    });
    expect(toDaySegment(row)).toMatchObject({ id: 9, title: "重构应用详情页", summary: "加了使用节律。" });
  });
});
