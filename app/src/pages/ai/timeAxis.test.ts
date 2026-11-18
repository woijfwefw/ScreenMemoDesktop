/**
 * timeAxis.ts（D03 §2.7）：压缩轴。对话 4 形状的合成覆盖 → 片序列（38 小时斜纹 | 日段 × 5 | 25 小时斜纹 | 周界 | 首尾 | 日段 × 2）、
 * 宽度和 = width、固定宽、超 45% 时等比缩、x / msAt、null 的条件、周日 / 周一起两种切法、周标签按 startedAt 判。
 * 全部用本地时间构造，和机器时区无关；周起始按系统区域，测试里把区域钉住。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const { BRK_W, GAP_W, WEEK_W, buildAxis } = await import("./timeAxis");
const { weekStartDay } = await import("./scopeResolver");
const { CONV4_STARTED, CONV4_WINDOW, CONV4_WEEK_START, at, conv4Coverage, coverageOf } = await import("./__fixtures__/coverageShape");

const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
/** 把「系统区域」钉成 locale（weekStartDay() / rangePreset 读 Intl.DateTimeFormat().resolvedOptions().locale） */
function pinLocale(locale: string) {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale };
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 3600_000;
const conv4Axis = (width = 704, now: number | null = CONV4_STARTED) => {
  pinLocale("en-GB"); // 周一起
  return buildAxis(CONV4_WINDOW, conv4Coverage(), { width, weekStart: CONV4_WEEK_START, now })!;
};

describe("buildAxis · 对话 4 的形状", () => {
  it("片序列：38h 斜纹 | 11/10 | 断口 | 11/11 | 断口 | 11/12 | 断口 | 11/13 | 断口 | 11/14 | 25h 斜纹 | 周界 | 首尾 | 11/16 | 断口 | 11/17", () => {
    const axis = conv4Axis();
    expect(axis.pieces.map((p) => p.kind)).toEqual([
      "gap", "run", "brk", "run", "brk", "run", "brk", "run", "brk", "run", "gap", "weekDivider", "edge", "run", "brk", "run",
    ]);
    const [lead, , , , , , , , , , tail, divider] = axis.pieces;
    expect(Math.round((lead.end - lead.start) / HOUR)).toBe(38);
    expect(Math.round((tail.end - tail.start) / HOUR)).toBe(25);
    expect(divider.start).toBe(at(11, 16));
    expect(divider.end).toBe(at(11, 16));
    // 日段从第一帧开始（不是桶的起点），到窗口结束为止
    expect(axis.pieces[1].start).toBe(at(11, 10, 13, 55, 53));
    expect(axis.pieces[axis.pieces.length - 1].end).toBe(CONV4_WINDOW.end);
    // 11/11 中午 1.5 小时的空白留在日段里
    const day11 = axis.pieces[3];
    expect(day11.start).toBe(at(11, 11, 9, 30));
    expect(day11.end).toBe(at(11, 11, 23, 50));
  });

  it("宽度：斜纹 48、断口 6、周界 14、首尾 0；合计 = width；活动区约 560", () => {
    const axis = conv4Axis();
    for (const piece of axis.pieces) {
      if (piece.kind === "gap") expect(piece.w).toBe(GAP_W);
      if (piece.kind === "brk") expect(piece.w).toBe(BRK_W);
      if (piece.kind === "weekDivider") expect(piece.w).toBe(WEEK_W);
      if (piece.kind === "edge") expect(piece.w).toBe(0);
    }
    const sum = axis.pieces.reduce((s, p) => s + p.w, 0);
    expect(sum).toBeCloseTo(704, 6);
    const active = axis.pieces.filter((p) => p.kind === "run").reduce((s, p) => s + p.w, 0);
    expect(active).toBeCloseTo(704 - 2 * 48 - 5 * 6 - 14, 6);
    // x 连续
    for (let i = 1; i < axis.pieces.length; i += 1) expect(axis.pieces[i].x).toBeCloseTo(axis.pieces[i - 1].x + axis.pieces[i - 1].w, 6);
    // run 按时长等比分
    const runs = axis.pieces.filter((p) => p.kind === "run");
    const perMs = runs[0].w / (runs[0].end - runs[0].start);
    for (const run of runs) expect(run.w / (run.end - run.start)).toBeCloseTo(perMs, 12);
  });

  it("固定宽超过 45% 时 gap / brk 等比缩（gap ≥ 28、brk ≥ 3），合计仍 = width", () => {
    const axis = conv4Axis(200);
    const gaps = axis.pieces.filter((p) => p.kind === "gap");
    const brks = axis.pieces.filter((p) => p.kind === "brk");
    expect(gaps[0].w).toBeLessThan(GAP_W);
    expect(gaps[0].w).toBeGreaterThanOrEqual(28);
    expect(brks[0].w).toBeGreaterThanOrEqual(3);
    expect(gaps[0].w / brks[0].w).toBeCloseTo(GAP_W / BRK_W, 3);
    const fixed = axis.pieces.filter((p) => p.kind !== "run").reduce((s, p) => s + p.w, 0);
    expect(fixed).toBeLessThanOrEqual(0.45 * 200 + 1e-6);
    expect(axis.pieces.reduce((s, p) => s + p.w, 0)).toBeCloseTo(200, 6);
    // 再窄：缩到下限为止
    const narrow = conv4Axis(120);
    for (const piece of narrow.pieces) {
      if (piece.kind === "gap") expect(piece.w).toBeCloseTo(28, 6);
      if (piece.kind === "brk") expect(piece.w).toBeCloseTo(3, 6);
      if (piece.kind === "run") expect(piece.w).toBeGreaterThanOrEqual(3 - 1e-9);
    }
    expect(narrow.pieces.reduce((s, p) => s + p.w, 0)).toBeCloseTo(120, 6);
  });

  it("x：单调、x(窗口起点) = 0、x(窗口终点) = width、夹在 [0, width]；断口 / 首尾里取该片起点；斜纹里按比例", () => {
    const axis = conv4Axis();
    expect(axis.x(CONV4_WINDOW.start)).toBe(0);
    expect(axis.x(CONV4_WINDOW.end)).toBe(704);
    expect(axis.x(CONV4_WINDOW.start - HOUR)).toBe(0);
    expect(axis.x(-Infinity)).toBe(0);
    expect(axis.x(CONV4_WINDOW.end + HOUR)).toBe(704);
    let prev = -1;
    for (let t = CONV4_WINDOW.start; t <= CONV4_WINDOW.end; t += 7 * 60_000) {
      const x = axis.x(t);
      expect(x).toBeGreaterThanOrEqual(prev);
      prev = x;
    }
    const brk = axis.pieces.find((p) => p.kind === "brk")!;
    expect(axis.x((brk.start + brk.end) / 2)).toBeCloseTo(brk.x, 9);
    const lead = axis.pieces[0];
    expect(axis.x((lead.start + lead.end) / 2)).toBeCloseTo(lead.x + lead.w / 2, 9);
    // 周界：落在后一片的起点
    const divider = axis.pieces.find((p) => p.kind === "weekDivider")!;
    expect(axis.x(divider.start)).toBeCloseTo(divider.x + divider.w, 9);
  });

  it("msAt：run / 斜纹里反算（msAt(x(t)) ≈ t），断口 / 周界上取最近的 run 边", () => {
    const axis = conv4Axis();
    for (const run of axis.pieces.filter((p) => p.kind === "run")) {
      for (const f of [0.1, 0.5, 0.9]) {
        const t = run.start + f * (run.end - run.start);
        expect(Math.abs(axis.msAt(axis.x(t)) - t)).toBeLessThan(1);
      }
    }
    const brk = axis.pieces.find((p) => p.kind === "brk")!;
    const runs = axis.pieces.filter((p) => p.kind === "run");
    const before = runs.filter((r) => r.end <= brk.start).pop()!;
    const after = runs.find((r) => r.start >= brk.end)!;
    expect(axis.msAt(brk.x + 1)).toBe(before.end);
    expect(axis.msAt(brk.x + brk.w - 0.5)).toBe(after.start);
    const divider = axis.pieces.find((p) => p.kind === "weekDivider")!;
    expect(axis.msAt(divider.x + divider.w - 1)).toBe(runs.find((r) => r.start >= divider.start)!.start);
    expect(axis.msAt(-5)).toBe(CONV4_WINDOW.start);
    expect(axis.msAt(800)).toBe(CONV4_WINDOW.end);
  });

  it("weeks：上周 / 本周两截，周标签按这一轮 startedAt 判（换个系统时间不变；没有 startedAt 不认）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(at(12, 30, 9));
    const axis = conv4Axis();
    expect(axis.weeks.map((w) => ({ start: w.start, end: w.end, preset: w.preset }))).toEqual([
      { start: CONV4_WINDOW.start, end: at(11, 16), preset: "lastWeek" },
      { start: at(11, 16), end: CONV4_WINDOW.end, preset: "thisWeek" },
    ]);
    const divider = axis.pieces.find((p) => p.kind === "weekDivider")!;
    expect(axis.weeks[0].x).toBe(0);
    expect(axis.weeks[0].w).toBeCloseTo(divider.x, 9);
    expect(axis.weeks[1].x).toBeCloseTo(divider.x + WEEK_W, 9);
    expect(axis.weeks[1].x + axis.weeks[1].w).toBeCloseTo(704, 9);
    expect(conv4Axis(704, null).weeks.map((w) => w.preset)).toEqual([null, null]);
    // 一周以后重开：那一轮的「本周」还是本周（用的是这一轮的 startedAt）
    expect(conv4Axis(704, CONV4_STARTED).weeks.map((w) => w.preset)).toEqual(["lastWeek", "thisWeek"]);
    expect(conv4Axis(704, at(11, 24, 10)).weeks.map((w) => w.preset)).toEqual([null, null]);
  });
});

describe("buildAxis · 周起始", () => {
  it("周日起（en-US）：周界在 11/15 0 点，跨周的空白切开后 < 24h 的一侧成首尾", () => {
    pinLocale("en-US");
    const weekStart = weekStartDay();
    expect(weekStart).toBe(0);
    const axis = buildAxis(CONV4_WINDOW, conv4Coverage(), { width: 704, weekStart, now: CONV4_STARTED })!;
    const kinds = axis.pieces.map((p) => p.kind);
    expect(kinds).toEqual(["gap", "run", "brk", "run", "brk", "run", "brk", "run", "brk", "run", "edge", "weekDivider", "gap", "run", "brk", "run"]);
    expect(axis.pieces[11].start).toBe(at(11, 15));
    expect(axis.weeks.map((w) => w.preset)).toEqual(["lastWeek", "thisWeek"]);
    expect(axis.weeks[1].start).toBe(at(11, 15));
    expect(axis.pieces.reduce((s, p) => s + p.w, 0)).toBeCloseTo(704, 6);
  });

  it("周一起：周界正好落在一段记录的中间 → 那段切成两颗日段", () => {
    pinLocale("en-GB");
    const window = { start: at(11, 15, 12), end: at(11, 16, 12) };
    // 11/15 18:00 – 11/16 06:00 连续有记录
    const quads: [number, number, number, number][] = [];
    for (let b = 72; b < 216; b += 1) quads.push([b, 0, 2, 60_000]);
    const coverage = coverageOf(window, 5 * 60_000, ["app.a"], quads);
    const axis = buildAxis(window, coverage, { width: 300, weekStart: 1, now: at(11, 16, 12) })!;
    expect(axis.pieces.map((p) => p.kind)).toEqual(["edge", "run", "weekDivider", "run", "edge"]);
    expect(axis.weeks.length).toBe(2);
  });
});

describe("buildAxis · 窗口伸进了将来", () => {
  // 周三 11/18 10:00 问「这周」，模型把 end_local 写成周日「2026-11-22」→ 窗口到 11/23 0 点；记录到 09:58 为止
  const window = { start: at(11, 16), end: at(11, 23) };
  const started = at(11, 18, 10);
  const coverage = () => {
    const quads: [number, number, number, number][] = [];
    const bucket = 30 * 60_000;
    for (let b = 0; b * bucket < started - window.start - 2 * 60_000; b += 1) {
      const t = window.start + b * bucket;
      const hour = new Date(t).getHours();
      if (hour >= 9 && hour < 22) quads.push([b, 0, 4, 120_000]);
    }
    return coverageOf(window, bucket, ["app.a"], quads, { lastAt: at(11, 18, 9, 58) });
  };

  it("这一轮那天之后还没发生的时间不画成「没有记录」斜纹块；周标签停在这一轮那天（周一起 / 周日起都不多出一周）", () => {
    for (const [locale, weekStart] of [["en-GB", 1], ["en-US", 0]] as const) {
      pinLocale(locale);
      const axis = buildAxis(window, coverage(), { width: 704, weekStart, now: started })!;
      expect(axis, locale).not.toBeNull();
      expect(axis.window.end, locale).toBe(at(11, 19));
      const tail = axis.pieces[axis.pieces.length - 1];
      expect(tail.kind, locale).not.toBe("gap");
      expect(axis.pieces.some((p) => p.kind === "gap" && p.start >= started), locale).toBe(false);
      expect(axis.weeks[axis.weeks.length - 1].end, locale).toBe(at(11, 19));
      expect(axis.weeks.every((w) => w.start < at(11, 19)), locale).toBe(true);
      expect(axis.pieces.reduce((s, p) => s + p.w, 0)).toBeCloseTo(704, 6);
    }
  });

  it("now 不知道时照查询窗口画（老消息没有 startedAt）；窗口本来就在这一轮那天之前的不变（对话 4）", () => {
    pinLocale("en-GB");
    expect(buildAxis(window, coverage(), { width: 704, weekStart: 1, now: null })!.window.end).toBe(at(11, 23));
    expect(conv4Axis().window).toEqual(CONV4_WINDOW);
  });
});

describe("buildAxis · 不画的情况", () => {
  it("窗口为空、超过 62 天、窗口里没有帧、宽度不对 → null", () => {
    const coverage = conv4Coverage();
    const opts = { width: 704, weekStart: 1, now: CONV4_STARTED };
    expect(buildAxis({ start: at(11, 14, 16), end: at(11, 14, 16) }, coverage, opts)).toBeNull();
    expect(buildAxis({ start: at(9, 1), end: at(11, 17) }, coverage, opts)).toBeNull();
    expect(buildAxis({ start: at(11, 9), end: at(11, 10, 12) }, coverage, opts)).toBeNull();
    expect(buildAxis(CONV4_WINDOW, { ...coverage, cells: [] }, opts)).toBeNull();
    expect(buildAxis(CONV4_WINDOW, coverage, { ...opts, width: 0 })).toBeNull();
  });

  it("不设最短跨度（fix2：原来的 ≥ 2h 是替 AI 判断）：几分钟的窗口照样画，桶宽自动变小", () => {
    pinLocale("en-GB");
    const window = { start: at(11, 14, 16), end: at(11, 14, 16, 5) };
    const coverage = coverageOf(window, 10_000, ["app.a"], [
      [0, 0, 1, 10_000],
      [1, 0, 1, 10_000],
      [29, 0, 1, 10_000],
    ]);
    const axis = buildAxis(window, coverage, { width: 704, weekStart: 1, now: CONV4_STARTED })!;
    expect(axis).not.toBeNull();
    expect(axis.window).toEqual(window);
    expect(axis.pieces.some((p) => p.kind === "run")).toBe(true);
    expect(axis.pieces.reduce((sum, p) => sum + p.w, 0)).toBeCloseTo(704, 6);
  });

  it("覆盖请求按桶取整后比窗口宽：只用窗口里的桶", () => {
    const window = { start: at(11, 14, 10, 2), end: at(11, 14, 14, 3) };
    const coverage = coverageOf({ start: at(11, 14, 10), end: at(11, 14, 14, 5) }, 5 * 60_000, ["app.a"], [
      [0, 0, 3, 90_000],
      [47, 0, 3, 90_000],
      [48, 0, 3, 90_000],
    ]);
    const axis = buildAxis(window, coverage, { width: 400, weekStart: 1, now: null })!;
    expect(axis.pieces.map((p) => p.kind)).toEqual(["run"]);
    expect(axis.pieces[0].start).toBe(window.start);
    expect(axis.pieces[0].end).toBe(window.end);
  });
});
