/**
 * dateFormat.ts 的 D03 小工具（规格 §2.10）：shortWeekday、dateRangeText、rangePreset。P0 写，C 维护（chipStamp / parseAnswerDate 由 C 加测试）。
 * 全部用本地时间构造（new Date(y, m, d, h)），和机器时区无关；周起始按系统区域，测试里把区域钉住。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const { setLangPref } = await import("../../i18n");
const { chipStamp, dateRangeText, dayStartOf, parseAnswerDate, rangePreset, shortWeekday } = await import("./dateFormat");

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
/** Intl 的区间写法用细空格（U+2009）：比较时统一成普通空格 */
const plain = (text: string) => text.replace(/[   ]/g, " ");

const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
/** 把「系统区域」钉成 locale（weekStartDay() 读 Intl.DateTimeFormat().resolvedOptions().locale） */
function withLocale<T>(locale: string, fn: () => T): T {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale };
  });
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => setLangPref("zh"));

describe("shortWeekday", () => {
  it("zh「周四」/ en「Thu」", () => {
    const thu = at(2026, 11, 12, 17, 46);
    expect(shortWeekday(thu)).toBe("周四");
    expect(shortWeekday(at(2026, 11, 15))).toBe("周日");
    setLangPref("en");
    expect(shortWeekday(thu)).toBe("Thu");
  });
});

describe("dateRangeText", () => {
  const now = at(2026, 11, 17, 16, 24);

  it("同一天只写一次", () => {
    expect(dateRangeText(at(2026, 11, 9, 10), at(2026, 11, 9, 12), now)).toBe("11/9");
    // 止于次日 0 点（开区间）还是同一天
    expect(dateRangeText(at(2026, 11, 9), at(2026, 11, 10), now)).toBe("11/9");
  });

  it("zh 不补零、用 –；结束是开区间（止于 0 点的最后一天是前一天）", () => {
    expect(dateRangeText(at(2026, 11, 9), at(2026, 11, 16), now)).toBe("11/9–11/15");
    expect(dateRangeText(at(2026, 11, 16), at(2026, 11, 17, 16, 24), now)).toBe("11/16–11/17");
    expect(dateRangeText(at(2026, 10, 30), at(2026, 11, 3), now)).toBe("10/30–11/2");
  });

  it("en 用 Intl formatRange", () => {
    setLangPref("en");
    expect(plain(dateRangeText(at(2026, 11, 9), at(2026, 11, 16), now))).toBe("Nov 9 – 15");
    expect(plain(dateRangeText(at(2026, 11, 16), at(2026, 11, 17, 16, 24), now))).toBe("Nov 16 – 17");
    expect(plain(dateRangeText(at(2026, 10, 30), at(2026, 11, 3), now))).toBe("Oct 30 – Nov 2");
    expect(dateRangeText(at(2026, 11, 9, 10), at(2026, 11, 9, 12), now)).toBe("Nov 9");
  });

  it("和 now 不在同一年时带年份", () => {
    const jan = at(2026, 1, 5, 9);
    expect(dateRangeText(at(2025, 11, 9), at(2025, 11, 16), jan)).toBe("2025/11/9–11/15");
    expect(dateRangeText(at(2025, 12, 28), at(2026, 1, 4), jan)).toBe("2025/12/28–2026/1/3");
    expect(dateRangeText(at(2025, 11, 9, 8), at(2025, 11, 9, 9), jan)).toBe("2025/11/9");
    setLangPref("en");
    expect(plain(dateRangeText(at(2025, 12, 28), at(2026, 1, 4), jan))).toBe("Dec 28, 2025 – Jan 3, 2026");
    expect(plain(dateRangeText(at(2025, 11, 9), at(2025, 11, 16), jan))).toBe("Nov 9 – 15, 2025");
  });
});

describe("rangePreset", () => {
  // 2026-11-17 是周二
  const now = at(2026, 11, 17, 16, 24);

  it("周一起：本周（进行中，60 秒容差；纯日期结束 = 次日 0 点也认）/ 上周（终点相等）", () => {
    withLocale("de-DE", () => {
      expect(rangePreset({ start: at(2026, 11, 16), end: now }, now)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 11, 16), end: now - 30_000 }, now)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 11, 16), end: now - 120_000 }, now)).toBeNull();
      expect(rangePreset({ start: at(2026, 11, 16), end: at(2026, 11, 18) }, now)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 11, 16), end: at(2026, 11, 23) }, now)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 11, 16), end: at(2026, 11, 24) }, now)).toBeNull();
      expect(rangePreset({ start: at(2026, 11, 9), end: at(2026, 11, 16) }, now)).toBe("lastWeek");
      expect(rangePreset({ start: at(2026, 11, 9), end: at(2026, 11, 15) }, now)).toBeNull();
    });
  });

  it("今天 / 昨天", () => {
    withLocale("de-DE", () => {
      expect(rangePreset({ start: at(2026, 11, 17), end: now }, now)).toBe("today");
      expect(rangePreset({ start: at(2026, 11, 17), end: at(2026, 11, 18) }, now)).toBe("today");
      expect(rangePreset({ start: at(2026, 11, 17), end: at(2026, 11, 18, 1) }, now)).toBeNull();
      expect(rangePreset({ start: at(2026, 11, 16), end: at(2026, 11, 17) }, now)).toBe("yesterday");
      expect(rangePreset({ start: at(2026, 11, 17, 9), end: now }, now)).toBeNull();
    });
  });

  it("今天就是一周第一天时先认「今天」", () => {
    const monday = at(2026, 11, 16, 10);
    withLocale("de-DE", () => {
      expect(rangePreset({ start: at(2026, 11, 16), end: monday }, monday)).toBe("today");
      expect(rangePreset({ start: at(2026, 11, 9), end: at(2026, 11, 16) }, monday)).toBe("lastWeek");
    });
  });

  it("周日起的区域：本周从周日开始", () => {
    withLocale("en-US", () => {
      expect(rangePreset({ start: at(2026, 11, 15), end: now }, now)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 11, 16), end: now }, now)).toBeNull();
      expect(rangePreset({ start: at(2026, 11, 8), end: at(2026, 11, 15) }, now)).toBe("lastWeek");
    });
  });

  it("跨年", () => {
    const newYear = at(2027, 1, 1, 10); // 周五
    withLocale("de-DE", () => {
      expect(rangePreset({ start: at(2026, 12, 28), end: newYear }, newYear)).toBe("thisWeek");
      expect(rangePreset({ start: at(2026, 12, 21), end: at(2026, 12, 28) }, newYear)).toBe("lastWeek");
      expect(rangePreset({ start: at(2026, 12, 31), end: at(2027, 1, 1) }, newYear)).toBe("yesterday");
    });
  });

  it("按这一轮的 startedAt 判，不看现在几点；now 为 null → null", () => {
    withLocale("de-DE", () => {
      // 一年以后重开：仍然是那一轮的「上周」
      vi.useFakeTimers({ now: at(2027, 11, 17) });
      try {
        expect(rangePreset({ start: at(2026, 11, 9), end: at(2026, 11, 16) }, now)).toBe("lastWeek");
      } finally {
        vi.useRealTimers();
      }
      expect(rangePreset({ start: at(2026, 11, 9), end: at(2026, 11, 16) }, null)).toBeNull();
    });
  });
});

describe("chipStamp：chip 上按上下文省日期", () => {
  const ms = at(2026, 11, 14, 17, 25);

  it("这一行认定的那天（ctxDay）或整轮同一天（singleDay）和这帧同一天 → 只写时刻；否则带日期", () => {
    vi.useFakeTimers({ now: at(2026, 11, 18, 9) });
    try {
      expect(chipStamp(ms, { ctxDay: dayStartOf(ms), singleDay: null })).toBe("17:25");
      expect(chipStamp(ms, { ctxDay: null, singleDay: at(2026, 11, 14) })).toBe("17:25");
      expect(chipStamp(ms, { ctxDay: at(2026, 11, 13), singleDay: null })).toBe("11/14 17:25");
      expect(chipStamp(ms, { ctxDay: null, singleDay: null })).toBe("11/14 17:25");
      setLangPref("en");
      expect(chipStamp(ms, { ctxDay: null, singleDay: null })).toBe("Nov 14 17:25");
      expect(chipStamp(ms, { ctxDay: at(2026, 11, 14), singleDay: null })).toBe("17:25");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("parseAnswerDate：模型写的日期 → 那天 0 点", () => {
  const window = { start: at(2026, 11, 9), end: at(2026, 11, 17, 16, 24) };
  const now = at(2026, 11, 17, 16, 24);

  it("认 11/14、2026-11-14、11月14日、Nov 14、14 Nov（可带星期、时刻）", () => {
    const day = at(2026, 11, 14);
    for (const text of ["11/14", "11/14 17:25", "2026-11-14", "2026/11/14 09:05", "11月14日", "11 月 14 日", "Nov 14", "Thu, Nov 14", "November 14th", "14 Nov", "14 November 2026", "11/14 周六"]) {
      expect(parseAnswerDate(text, window, now), text).toBe(day);
    }
    expect(parseAnswerDate("17:25", window, now)).toBeNull();
    expect(parseAnswerDate("没有日期", window, now)).toBeNull();
    expect(parseAnswerDate("13/45", window, now)).toBeNull();
  });

  it("没写年份：取让日期落进窗口的那一年；没有窗口按 now 那一年（落在 now 之后就退一年）；都没有 → null", () => {
    const newYear = { start: at(2026, 12, 28), end: at(2027, 1, 3) };
    expect(parseAnswerDate("12/30", newYear, at(2027, 1, 3))).toBe(at(2026, 12, 30));
    expect(parseAnswerDate("1/2", newYear, at(2027, 1, 3))).toBe(at(2027, 1, 2));
    expect(parseAnswerDate("11/14", null, now)).toBe(at(2026, 11, 14));
    expect(parseAnswerDate("12/30", null, at(2027, 1, 3))).toBe(at(2026, 12, 30));
    expect(parseAnswerDate("11/14", null, null)).toBeNull();
    // 写了年份的不推
    expect(parseAnswerDate("2025-11-14", window, now)).toBe(at(2025, 11, 14));
  });

  it("「3/4」两种读法：落进窗口的那个；都落进（或都不落进）按区域习惯（zh / en-US 月/日，en-GB 日/月）", () => {
    const march = { start: at(2026, 3, 1), end: at(2026, 3, 8) };
    const april = { start: at(2026, 4, 1), end: at(2026, 4, 8) };
    expect(parseAnswerDate("3/4", march, null)).toBe(at(2026, 3, 4));
    expect(parseAnswerDate("3/4", april, null)).toBe(at(2026, 4, 3));
    const both = { start: at(2026, 3, 1), end: at(2026, 4, 10) };
    expect(parseAnswerDate("3/4", both, null)).toBe(at(2026, 3, 4));
    setLangPref("en");
    expect(parseAnswerDate("3/4", both, null)).toBe(at(2026, 3, 4));
    const nav = navigator as { language: string };
    nav.language = "en-GB";
    try {
      expect(parseAnswerDate("3/4", both, null)).toBe(at(2026, 4, 3));
      // 只有一种读法合法（月份 14 不存在）：不看区域
      expect(parseAnswerDate("11/14", window, now)).toBe(at(2026, 11, 14));
    } finally {
      nav.language = "en-US";
    }
  });
});
