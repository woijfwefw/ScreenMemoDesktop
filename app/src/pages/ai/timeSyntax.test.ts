/**
 * timeSyntax.ts：时间列表、表格时间列、裸时间、parseAnswerDate 共用的一份时间写法（规格 §3.4）。
 * 时刻要两位分钟；日期认数字、中文、英文月份（可带星期）；表格时间列的判断（isTimeCell）行为不变。
 */
import { describe, expect, it } from "vitest";
import { CLOCK, DATE, DATE_EN, RANGE_SEP, WEEKDAY, clockRange, hasWeekday, isDateOnlyText, isDottedPair, isStampText, meridiemOf, monthOfName, parseClock } from "./timeSyntax";
import { isTimeCell } from "./rehypeTableCols";

const whole = (src: string) => new RegExp(`^${src}$`, "u");

describe("CLOCK", () => {
  it("13:05、9:05、13:05:30、1:05 PM、全角冒号；要两位分钟、小时 ≤ 23", () => {
    for (const ok of ["13:05", "9:05", "09:05", "13:05:30", "1:05 PM", "1:05pm", "13：05"]) expect(whole(CLOCK).test(ok), ok).toBe(true);
    for (const bad of ["3:2", "25:00", "13:60", "1305", "13:5"]) expect(whole(CLOCK).test(bad), bad).toBe(false);
  });

  it("parseClock：24 小时制的时分秒", () => {
    expect(parseClock("13:55:53")).toEqual({ h: 13, m: 55, s: 53 });
    expect(parseClock("1:05 PM")).toEqual({ h: 13, m: 5, s: 0 });
    expect(parseClock("12:30 am")).toEqual({ h: 0, m: 30, s: 0 });
    expect(parseClock("13：05")).toEqual({ h: 13, m: 5, s: 0 });
    expect(parseClock("24:00")).toBeNull();
    expect(parseClock("13:05 PM")).toBeNull();
  });

  it("AM / PM 紧贴汉字（「3:05 PM在微信」）不丢；紧贴拉丁字母 / 数字（13:05pm2）不算", () => {
    expect(new RegExp(CLOCK, "u").exec("3:05 PM在微信")?.[0]).toBe("3:05 PM");
    expect(new RegExp(CLOCK, "u").exec("13:05pm2")?.[0]).toBe("13:05");
  });

  it("parseClock(inherit) / meridiemOf：没写 AM / PM 的 1–12 点按给的补", () => {
    expect(meridiemOf("2:10 PM")).toBe("p");
    expect(meridiemOf("2:10")).toBeNull();
    expect(parseClock("1:05", "p")).toEqual({ h: 13, m: 5, s: 0 });
    expect(parseClock("12:30", "a")).toEqual({ h: 0, m: 30, s: 0 });
    // 24 小时制写法（13 点、0 点）不补
    expect(parseClock("13:05", "a")).toEqual({ h: 13, m: 5, s: 0 });
    expect(parseClock("0:30", "p")).toEqual({ h: 0, m: 30, s: 0 });
  });

  it("clockRange：只有一端写了 AM / PM 时另一端照它补，补完开始晚于结束就换另一半天", () => {
    const hm = (r: ReturnType<typeof clockRange>) => [r.start, r.end].map((c) => (c ? `${c.h}:${String(c.m).padStart(2, "0")}` : null));
    expect(hm(clockRange("1:05", "2:10 PM"))).toEqual(["13:05", "14:10"]);
    expect(hm(clockRange("11:30", "1:15 PM"))).toEqual(["11:30", "13:15"]);
    expect(hm(clockRange("9:00", "11:00 PM"))).toEqual(["21:00", "23:00"]);
    expect(hm(clockRange("11:00", "1:00 AM"))).toEqual(["23:00", "1:00"]);
    expect(hm(clockRange("1:05 PM", "2:10"))).toEqual(["13:05", "14:10"]);
    expect(hm(clockRange("11:30 AM", "1:15"))).toEqual(["11:30", "13:15"]);
    expect(hm(clockRange("11:00 PM", "1:00"))).toEqual(["23:00", "1:00"]);
    // 两端都写了、都没写：各读各的
    expect(hm(clockRange("13:05", "14:20"))).toEqual(["13:05", "14:20"]);
    expect(hm(clockRange("11:00 PM", "1:00 AM"))).toEqual(["23:00", "1:00"]);
    // 写了结束日期（跨天）：不按「开始不晚于结束」挑半天
    expect(hm(clockRange("11:00", "1:00 AM", false))).toEqual(["11:00", "1:00"]);
  });
});

describe("DATE", () => {
  it("数字、中文、英文月份（可带星期、年份、序数）", () => {
    for (const ok of ["2026-11-14", "2026/11/14", "11/14", "11.14", "11月14日", "Nov 14", "November 14", "Nov 14, 2026", "14 Nov", "14th November 2026", "Thu, Nov 14", "Sept. 3"]) {
      expect(whole(DATE).test(ok), ok).toBe(true);
    }
    for (const bad of ["Novel 14", "nov14", "11-14"]) expect(whole(DATE).test(bad), bad).toBe(false);
    expect(whole(DATE_EN).test("11/14")).toBe(false);
  });

  it("monthOfName", () => {
    expect(monthOfName("Nov")).toBe(11);
    expect(monthOfName("September")).toBe(9);
    expect(monthOfName("Sept.")).toBe(9);
    expect(monthOfName("x")).toBeNull();
  });

  it("WEEKDAY / RANGE_SEP", () => {
    expect(whole(`11/14${WEEKDAY}`).test("11/14 周六")).toBe(true);
    expect(whole(`11/14${WEEKDAY}`).test("11/14（周六）")).toBe(true);
    for (const sep of ["–", " - ", " ~ ", "至", " to "]) expect(whole(`13:05${RANGE_SEP}14:20`).test(`13:05${sep}14:20`), sep).toBe(true);
  });
});

describe("整格判断", () => {
  it("isStampText：表格行认「这一行是哪一天」（含英文月份）", () => {
    for (const ok of ["11/14 17:25", "Nov 14 17:25", "17:25", "13:05–14:20", "2026-11-14", "Nov 14"]) expect(isStampText(ok), ok).toBe(true);
    for (const bad of ["Claude", "24 分钟", "Claude 17:25"]) expect(isStampText(bad), bad).toBe(false);
  });

  it("isDateOnlyText：首列纯日期才追加星期", () => {
    expect(isDateOnlyText("11/14")).toBe(true);
    expect(isDateOnlyText("Nov 14")).toBe(true);
    expect(isDateOnlyText("11/14 17:25")).toBe(false);
  });

  it("isDottedPair：只有「数字.数字」（和小数分不开）；hasWeekday：已经写了星期", () => {
    for (const ok of ["1.5", "2.25", "11.14", " 0.75 "]) expect(isDottedPair(ok), ok).toBe(true);
    for (const bad of ["11/14", "2026.11.14", "11.14 周六", "1.5h", "12.345"]) expect(isDottedPair(bad), bad).toBe(false);
    for (const ok of ["11/14 周六", "11/14（周六）", "Thu, Nov 12", "Saturday Nov 14", "Nov 14 (Sat)", "11/14 星期日", "Tues Nov 10"]) expect(hasWeekday(ok), ok).toBe(true);
    for (const bad of ["11/14", "Nov 14", "Monica 14", "2026-11-14"]) expect(hasWeekday(bad), bad).toBe(false);
  });

  it("表格时间列（isTimeCell）的行为不变：只认数字日期", () => {
    expect(isTimeCell("11/14 17:25")).toBe(true);
    expect(isTimeCell("11/09–11/15")).toBe(true);
    expect(isTimeCell("Nov 14")).toBe(false);
  });
});
