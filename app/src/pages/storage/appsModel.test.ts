/**
 * 「按应用」账本：近 30 天帧数、共用刻度、按占用排序、折叠、占比 / 最近的写法、键盘游标。
 */
import { describe, expect, it } from "vitest";
import { addDays, type StorageOverview } from "./model";
import { FOLD_AT, SPARK_DAYS, buildLedger, fmtSeen, fmtShare, foldRows, moveCursor, sparkBarPx } from "./appsModel";

const TODAY = "2026-11-19";
const MB = 1 << 20;

function overview(): StorageOverview {
  return {
    generatedAt: new Date(2026, 10, 19, 15, 0).getTime(),
    frames: { count: 600, bytes: 600 * MB, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, first: null, last: null, today: 0 },
    days: [
      { day: addDays(TODAY, -40), count: 100, bytes: 100 * MB, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 },
      { day: TODAY, count: 500, bytes: 500 * MB, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 },
    ],
    // 故意不按占用排：small 在前
    apps: [
      { appId: "small", count: 100, bytes: 100 * MB, first: 0, last: 0 },
      { appId: "big", count: 500, bytes: 500 * MB, first: 0, last: 0 },
    ],
    appDays: [
      { appId: "big", day: TODAY, count: 300, bytes: 300 * MB },
      { appId: "big", day: addDays(TODAY, -1), count: 200, bytes: 200 * MB },
      { appId: "small", day: addDays(TODAY, -29), count: 7, bytes: 7 * MB },
      // 窗口外（30 天前）：不进迷你图，也不抬高共用刻度
      { appId: "small", day: addDays(TODAY, -30), count: 9999, bytes: 93 * MB },
    ],
    hours: [],
  };
}

describe("buildLedger", () => {
  it("按占用从大到小，占比来自 appRows", () => {
    const l = buildLedger(overview(), TODAY);
    expect(l.rows.map((r) => r.appId)).toEqual(["big", "small"]);
    expect(l.rows[0].share).toBeCloseTo(500 / 600);
    expect(l.totalBytes).toBe(600 * MB);
    expect(l.firstDay).toBe(addDays(TODAY, -40));
  });

  it("近 30 天按帧数逐日（下标 29 = 今天），窗口外的不算", () => {
    const l = buildLedger(overview(), TODAY);
    expect(l.keys).toHaveLength(SPARK_DAYS);
    expect(l.keys[SPARK_DAYS - 1]).toBe(TODAY);
    expect(l.keys[0]).toBe(addDays(TODAY, -29));
    const big = l.rows[0].frames;
    expect(big[SPARK_DAYS - 1]).toBe(300);
    expect(big[SPARK_DAYS - 2]).toBe(200);
    const small = l.rows[1].frames;
    expect(small[0]).toBe(7);
    expect(small.reduce((a, b) => a + b, 0)).toBe(7);
    // 共用刻度 = 全表单日最大帧数（窗口内）
    expect(l.max).toBe(300);
  });

  it("没有逐日记录的应用：全 0", () => {
    const o = overview();
    o.apps.push({ appId: "ghost", count: 1, bytes: 1, first: 0, last: 0 });
    const l = buildLedger(o, TODAY);
    const g = l.rows.find((r) => r.appId === "ghost")!;
    expect(g.frames).toHaveLength(SPARK_DAYS);
    expect(g.frames.every((v) => v === 0)).toBe(true);
  });
});

describe("foldRows", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ bytes: 10 + i, count: 1, share: 0.01 }));
  it("不超过 limit + 1 行时全显示", () => {
    expect(foldRows(rows(FOLD_AT)).rest).toBeNull();
    expect(foldRows(rows(FOLD_AT + 1)).shown).toHaveLength(FOLD_AT + 1);
  });
  it("其余合成一行：个数、字节、帧数、占比都是合计", () => {
    const { shown, rest } = foldRows(rows(20));
    expect(shown).toHaveLength(FOLD_AT);
    expect(rest).toEqual({ apps: 8, bytes: 22 + 23 + 24 + 25 + 26 + 27 + 28 + 29, count: 8, share: expect.closeTo(0.08) });
  });
});

describe("fmtShare", () => {
  it("<0.1% / 一位小数 / 整数", () => {
    expect(fmtShare(0)).toBe("0%");
    expect(fmtShare(0.0004)).toBe("<0.1%");
    expect(fmtShare(0.008)).toBe("0.8%");
    expect(fmtShare(0.054)).toBe("5.4%");
    expect(fmtShare(0.0996)).toBe("10%");
    expect(fmtShare(0.312)).toBe("31%");
    expect(fmtShare(1)).toBe("100%");
  });
});

describe("fmtSeen", () => {
  const now = new Date(2026, 10, 19, 15, 0).getTime();
  it("今天 / 昨天带时刻，更早写日期，跨年写年份", () => {
    expect(fmtSeen(new Date(2026, 10, 19, 9, 5).getTime(), now)).toBe("今天 09:05");
    expect(fmtSeen(new Date(2026, 10, 18, 23, 59).getTime(), now)).toBe("昨天 23:59");
    expect(fmtSeen(new Date(2026, 10, 2, 8, 0).getTime(), now)).toBe("11月2日");
    expect(fmtSeen(new Date(2025, 11, 31, 8, 0).getTime(), now)).toBe("2025/12/31");
  });
  it("比现在还晚（时钟偏差）按现在算", () => {
    expect(fmtSeen(now + 3_600_000, now)).toBe("今天 15:00");
  });
  it("翻译函数接管占位符", () => {
    const en = (zh: string, vars: Record<string, string | number> = {}) =>
      ({ "今天 {time}": "Today {time}", "{m}月{d}日": "{m}/{d}" })[zh]!.replace(/\{(\w+)\}/g, (_, k) => String(vars[k]));
    expect(fmtSeen(new Date(2026, 10, 19, 9, 5).getTime(), now, en)).toBe("Today 09:05");
    expect(fmtSeen(new Date(2026, 10, 2).getTime(), now, en)).toBe("11/2");
  });
});

describe("sparkBarPx", () => {
  it("0 帧不画；有帧至少 minPx；最大值顶到 9/10 高", () => {
    expect(sparkBarPx(0, 100, 20, 2)).toBe(0);
    expect(sparkBarPx(1, 1000, 20, 2)).toBe(2);
    expect(sparkBarPx(1000, 1000, 20, 2)).toBe(18);
    expect(sparkBarPx(5, 1, 20, 2)).toBe(18);
  });
  it("对数刻度：单调，不超过满高", () => {
    let prev = 0;
    for (const n of [1, 3, 10, 30, 100, 300, 917]) {
      const h = sparkBarPx(n, 917, 40, 2);
      expect(h).toBeGreaterThanOrEqual(prev);
      expect(h).toBeLessThanOrEqual(36);
      prev = h;
    }
  });
});

describe("moveCursor", () => {
  it("第一次按键落在第一行的今天", () => {
    expect(moveCursor(null, "ArrowLeft", 5, 30)).toEqual({ row: 0, day: 29 });
    expect(moveCursor(null, "ArrowDown", 5, 30)).toEqual({ row: 0, day: 29 });
  });
  it("←/→/↑/↓ 夹在边界内，Home/End 到第一天 / 今天", () => {
    const c = { row: 2, day: 10 };
    expect(moveCursor(c, "ArrowLeft", 5, 30)).toEqual({ row: 2, day: 9 });
    expect(moveCursor(c, "ArrowRight", 5, 30)).toEqual({ row: 2, day: 11 });
    expect(moveCursor(c, "ArrowUp", 5, 30)).toEqual({ row: 1, day: 10 });
    expect(moveCursor({ row: 4, day: 0 }, "ArrowDown", 5, 30)).toEqual({ row: 4, day: 0 });
    expect(moveCursor({ row: 0, day: 0 }, "ArrowLeft", 5, 30)).toEqual({ row: 0, day: 0 });
    expect(moveCursor(c, "Home", 5, 30)).toEqual({ row: 2, day: 0 });
    expect(moveCursor(c, "End", 5, 30)).toEqual({ row: 2, day: 29 });
  });
  it("行数变少（折起来）时夹回范围内；其他键 / 没有行 → null", () => {
    expect(moveCursor({ row: 20, day: 3 }, "Home", 12, 30)).toEqual({ row: 11, day: 0 });
    expect(moveCursor({ row: 1, day: 1 }, "Enter", 5, 30)).toBeNull();
    expect(moveCursor({ row: 1, day: 1 }, "ArrowLeft", 0, 30)).toBeNull();
  });
});
