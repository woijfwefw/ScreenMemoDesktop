import { describe, expect, it } from "vitest";
import type { FrameRow } from "../../types";
import {
  DEFAULT_SORT,
  TREND_DAYS,
  buildTable,
  filterRows,
  fmtFirst,
  fmtLast,
  fmtPct,
  localDayKey,
  nextSort,
  overviewSignature,
  parseSort,
  sortRows,
  sparkGeometry,
  sparkHeight,
  trendDays,
  trendSinceMs,
  type OverviewData,
} from "./model";

// 2026-11-11 15:00 本地时间
const NOW = new Date(2026, 10, 11, 15, 0, 0).getTime();
const at = (d: number, h: number, m = 0, mo = 10, y = 2026) => new Date(y, mo, d, h, m).getTime();

const frame = (id: number, appId: string | null, capturedAt: number): FrameRow => ({
  id,
  capturedAt,
  absPath: "",
  appId,
  ocrText: null,
  deviceId: "dev",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1000,
  windowTitle: null,
});

const data: OverviewData = {
  apps: [
    { appId: "chrome.exe", count: 300, totalSize: 3_000_000, lastCapturedAt: at(11, 14, 59), firstCapturedAt: at(1, 9), activeDays: 6 },
    { appId: "qq.exe", count: 100, totalSize: 5_000_000, lastCapturedAt: at(10, 20), firstCapturedAt: at(5, 9), activeDays: 2 },
    { appId: "", count: 1, totalSize: 100, lastCapturedAt: at(3, 8), firstCapturedAt: at(3, 8), activeDays: 1 },
  ],
  daily: [
    { appId: "chrome.exe", day: "2026-11-11", count: 200 },
    { appId: "chrome.exe", day: "2026-10-13", count: 100 }, // 窗口第一天
    { appId: "chrome.exe", day: "2026-10-12", count: 999 }, // 窗口外：忽略
    { appId: "qq.exe", day: "2026-11-10", count: 100 },
  ],
  latest: [frame(1, "chrome.exe", at(11, 14, 59)), frame(2, "qq.exe", at(10, 20)), frame(3, null, at(3, 8))],
};
const names: Record<string, string> = { "chrome.exe": "Google Chrome", "qq.exe": "QQ", "": "未知应用" };

describe("trend window", () => {
  it("covers 30 local days ending today", () => {
    const days = trendDays(NOW);
    expect(days).toHaveLength(TREND_DAYS);
    expect(days[0]).toBe("2026-10-13");
    expect(days[TREND_DAYS - 1]).toBe("2026-11-11");
    expect(localDayKey(trendSinceMs(NOW))).toBe("2026-10-13");
    expect(new Date(trendSinceMs(NOW)).getHours()).toBe(0);
  });
});

describe("buildTable", () => {
  const m = buildTable(data, (id) => names[id], NOW);
  const chrome = m.rows.find((r) => r.appId === "chrome.exe")!;
  const qq = m.rows.find((r) => r.appId === "qq.exe")!;
  const unknown = m.rows.find((r) => r.appId === "")!;

  it("totals, today count and shares", () => {
    expect(m.totalFrames).toBe(401);
    expect(m.totalSize).toBe(8_000_100);
    expect(m.todayApps).toBe(1);
    expect(chrome.share).toBeCloseTo(300 / 401);
    expect(chrome.barPct).toBe(100);
    expect(unknown.barPct).toBe(3);
    expect(qq.avg).toBe(50_000);
  });

  it("places daily counts on the right day and ignores days outside the window", () => {
    expect(chrome.trend![TREND_DAYS - 1]).toBe(200);
    expect(chrome.trend![0]).toBe(100);
    expect(chrome.trend!.reduce((a, n) => a + n, 0)).toBe(300);
    expect(qq.trend![TREND_DAYS - 2]).toBe(100);
    expect(unknown.trend!.every((n) => n === 0)).toBe(true);
    expect(m.globalMax).toBe(200);
  });

  it("keys the latest frame by app id, with null app id as the unknown app", () => {
    expect(chrome.latest?.id).toBe(1);
    expect(unknown.latest?.id).toBe(3);
  });

  it("leaves trend / latest null in the app_stats fallback", () => {
    const fb = buildTable({ apps: data.apps, daily: null, latest: null }, (id) => names[id], NOW);
    expect(fb.rows[0].trend).toBeNull();
    expect(fb.rows[0].latest).toBeNull();
    expect(fb.globalMax).toBe(0);
  });
});

describe("sort and filter", () => {
  const rows = buildTable(data, (id) => names[id], NOW).rows;
  const order = (s: Parameters<typeof sortRows>[1]) => sortRows(rows, s).map((r) => r.appId);

  it("sorts by each key in both directions", () => {
    expect(order({ key: "last", desc: true })).toEqual(["chrome.exe", "qq.exe", ""]);
    expect(order({ key: "count", desc: false })).toEqual(["", "qq.exe", "chrome.exe"]);
    expect(order({ key: "size", desc: true })).toEqual(["qq.exe", "chrome.exe", ""]);
    expect(order({ key: "avg", desc: true })).toEqual(["qq.exe", "chrome.exe", ""]);
    expect(order({ key: "first", desc: false })).toEqual(["chrome.exe", "", "qq.exe"]);
    expect(order({ key: "days", desc: true })).toEqual(["chrome.exe", "qq.exe", ""]);
    // 中文与拉丁名的先后取决于系统区域设置，这里只比拉丁名
    const byName = order({ key: "name", desc: false }).filter(Boolean);
    expect(byName).toEqual(["chrome.exe", "qq.exe"]);
    expect(order({ key: "name", desc: true }).filter(Boolean)).toEqual(["qq.exe", "chrome.exe"]);
  });

  it("breaks ties by most recent first", () => {
    const tied = rows.map((r) => ({ ...r, count: 5 }));
    expect(sortRows(tied, { key: "count", desc: true }).map((r) => r.appId)).toEqual(["chrome.exe", "qq.exe", ""]);
    expect(sortRows(tied, { key: "count", desc: false }).map((r) => r.appId)).toEqual(["chrome.exe", "qq.exe", ""]);
  });

  it("filters case-insensitively on name and id", () => {
    expect(filterRows(rows, "CHROME").map((r) => r.appId)).toEqual(["chrome.exe"]);
    expect(filterRows(rows, "qq.EXE").map((r) => r.appId)).toEqual(["qq.exe"]);
    expect(filterRows(rows, "  ")).toBe(rows);
    expect(filterRows(rows, "zzz")).toEqual([]);
  });

  it("toggles direction on the active column and picks defaults for a new one", () => {
    expect(nextSort(DEFAULT_SORT, "last")).toEqual({ key: "last", desc: false });
    expect(nextSort(DEFAULT_SORT, "name")).toEqual({ key: "name", desc: false });
    expect(nextSort(DEFAULT_SORT, "size")).toEqual({ key: "size", desc: true });
  });

  it("parses persisted sort defensively", () => {
    expect(parseSort(null)).toEqual(DEFAULT_SORT);
    expect(parseSort("{bad")).toEqual(DEFAULT_SORT);
    expect(parseSort(JSON.stringify({ key: "nope", desc: true }))).toEqual(DEFAULT_SORT);
    expect(parseSort(JSON.stringify({ key: "avg", desc: false }))).toEqual({ key: "avg", desc: false });
  });
});

describe("formatting", () => {
  it("formats the last capture time by distance", () => {
    expect(fmtLast(NOW - 30_000, NOW)).toBe("刚刚");
    expect(fmtLast(NOW - 5 * 60_000, NOW)).toBe("5 分钟前");
    expect(fmtLast(NOW - 2 * 3_600_000, NOW)).toBe("2 小时前");
    expect(fmtLast(at(11, 8, 5), NOW)).toBe("今天 08:05");
    expect(fmtLast(at(10, 23, 59), NOW)).toBe("昨天 23:59");
    expect(fmtLast(at(9, 12), NOW)).toBe("11月9日");
    expect(fmtLast(at(20, 12, 0, 11, 2025), NOW)).toBe("2025/12/20");
    expect(fmtLast(NOW + 5000, NOW)).toBe("刚刚");
  });

  it("formats the first capture date", () => {
    expect(fmtFirst(at(11, 9, 30), NOW)).toBe("今天 09:30");
    expect(fmtFirst(at(10, 9), NOW)).toBe("昨天");
    expect(fmtFirst(at(20, 9, 0, 9), NOW)).toBe("10月20日");
  });

  it("formats shares with a floor for tiny values", () => {
    expect(fmtPct(0.2061)).toBe("20.6%");
    expect(fmtPct(0.0004)).toBe("<0.1%");
    expect(fmtPct(0)).toBe("0.0%");
  });

  it("scales spark bars on one log scale with a visible floor", () => {
    expect(sparkHeight(0, 400)).toBe(0);
    expect(sparkHeight(1, 400)).toBe(3);
    expect(sparkHeight(400, 400)).toBe(18);
    expect(sparkHeight(20, 400)).toBeGreaterThan(sparkHeight(2, 400));
    expect(sparkHeight(1, 1)).toBe(18);
  });

  it("signature is stable for identical data and changes with counts, sizes, OCR and file paths", () => {
    const a = overviewSignature(data);
    expect(overviewSignature({ ...data, apps: data.apps.map((x) => ({ ...x })), latest: data.latest!.map((f) => ({ ...f })) })).toBe(a);
    expect(overviewSignature({ ...data, apps: data.apps.map((x, i) => (i === 0 ? { ...x, count: 301 } : x)) })).not.toBe(a);
    // 历史压缩：大小变了、最近一帧换了路径
    expect(overviewSignature({ ...data, apps: data.apps.map((x, i) => (i === 0 ? { ...x, totalSize: 1 } : x)) })).not.toBe(a);
    expect(
      overviewSignature({ ...data, latest: data.latest!.map((f, i) => (i === 0 ? { ...f, absPath: "x.history.jpg" } : f)) }),
    ).not.toBe(a);
    // OCR 稍后回填：帧数与时间都没变，签名也要变（隐私 / NSFW 模糊要重新判定）
    expect(overviewSignature({ ...data, latest: data.latest!.map((f, i) => (i === 0 ? { ...f, ocrText: "密码" } : f)) })).not.toBe(a);
    // app_stats 兜底与完整数据不共用签名
    expect(overviewSignature({ ...data, daily: null, latest: null })).not.toBe(a);
  });

  it("lays spark bars on whole device pixels at every scale", () => {
    for (const [day, dpr] of [[5, 1], [5, 1.25], [5, 1.5], [5, 2], [4, 1], [4, 1.25], [4, 1.5]] as const) {
      const g = sparkGeometry(day, dpr);
      expect(Number.isInteger(g.pitch) && Number.isInteger(g.bar) && Number.isInteger(g.gap)).toBe(true);
      expect(g.bar).toBeGreaterThanOrEqual(2);
      expect(g.width).toBe(TREND_DAYS * g.pitch - g.gap);
      expect(g.cssWidth).toBeLessThanOrEqual(TREND_DAYS * day);
      expect(g.cssHeight).toBe(20);
    }
    expect(sparkGeometry(5, 1)).toMatchObject({ pitch: 5, bar: 4, gap: 1, width: 149 });
    expect(sparkGeometry(5, 1.25)).toMatchObject({ pitch: 6, bar: 5, gap: 1, width: 179, height: 25 });
    expect(sparkGeometry(4, 1)).toMatchObject({ pitch: 4, bar: 3, gap: 1 });
  });
});
