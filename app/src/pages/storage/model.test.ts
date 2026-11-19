/**
 * 存储页数据层：日期运算、单帧大小、最近速度、按策略推算还能用多久、压缩省下多少、按天的维护预览、应用行。
 */
import { describe, expect, it } from "vitest";
import {
  MIN_HISTORY_DAYS,
  RUNWAY_CAP_DAYS,
  addDays,
  appRows,
  compressionSavings,
  dayFates,
  daysBetween,
  estimatedOriginal,
  fillDays,
  projectRunway,
  rawBytesPerFrame,
  recordedDays,
  roughDuration,
  recentRate,
  sizeParts,
  fmtCount,
  fmtShare,
  fmtShortDate,
  fmtSize,
  whenParts,
  lastRunTime,
  compressedBytesPerFrame,
  type MaintenancePolicy,
  type StorageDay,
  type StorageFrames,
  type StorageOverview,
} from "./model";

const MB = 1 << 20;
const GB = 1 << 30;
const TODAY = "2026-11-19";

const day = (key: string, count: number, bytes: number, extra: Partial<StorageDay> = {}): StorageDay => ({
  day: key, count, bytes, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, ...extra,
});

/** 连续 n 天（到昨天为止），每天 frames 帧 × perFrame 字节；olderThan 天以前的按 compressedPer 压过 */
function history(n: number, frames: number, perFrame: number, compressOlderThan = Infinity, compressedPer = perFrame): StorageDay[] {
  const out: StorageDay[] = [];
  for (let i = n; i >= 1; i--) {
    const key = addDays(TODAY, -i);
    if (i >= compressOlderThan) out.push(day(key, frames, frames * compressedPer, { compressedCount: frames, compressedBytes: frames * compressedPer }));
    else out.push(day(key, frames, frames * perFrame));
  }
  return out;
}

const framesOf = (days: StorageDay[]): StorageFrames => ({
  count: days.reduce((s, d) => s + d.count, 0),
  bytes: days.reduce((s, d) => s + d.bytes, 0),
  compressedCount: days.reduce((s, d) => s + d.compressedCount, 0),
  compressedBytes: days.reduce((s, d) => s + d.compressedBytes, 0),
  starredCount: days.reduce((s, d) => s + d.starredCount, 0),
  starredBytes: days.reduce((s, d) => s + d.starredBytes, 0),
  first: null,
  last: null,
  today: 0,
});

const policy = (p: Partial<MaintenancePolicy> = {}): MaintenancePolicy => ({
  compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 0, keepStarred: true, ...p,
});

describe("日期", () => {
  it("跨月、跨年、跨夏令时按日历算", () => {
    expect(daysBetween("2026-10-31", "2026-11-01")).toBe(1);
    expect(daysBetween("2025-12-31", "2026-01-01")).toBe(1);
    expect(daysBetween("2026-03-01", "2026-04-01")).toBe(31);
    expect(addDays("2026-11-19", -30)).toBe("2026-10-20");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("fillDays 补齐没记录的日子到今天", () => {
    const filled = fillDays([day("2026-11-15", 1, 10), day("2026-11-17", 2, 20)], TODAY);
    expect(filled.map((d) => `${d.day}:${d.count}`)).toEqual([
      "2026-11-15:1", "2026-11-16:0", "2026-11-17:2", "2026-11-18:0", "2026-11-19:0",
    ]);
    expect(fillDays([], TODAY)).toEqual([]);
  });
});

describe("单帧大小与速度", () => {
  it("原始单帧大小只看没压过的帧，优先最近 30 天", () => {
    const days = [
      day(addDays(TODAY, -100), 10, 10 * 900, { compressedCount: 10, compressedBytes: 10 * 200 }),
      day(addDays(TODAY, -5), 10, 10 * 400),
    ];
    expect(rawBytesPerFrame(days, TODAY)).toBe(400);
    // 最近 30 天没有：退到全部历史里没压过的
    expect(rawBytesPerFrame([day(addDays(TODAY, -100), 4, 4 * 300)], TODAY)).toBe(300);
    expect(rawBytesPerFrame([], TODAY)).toBeNull();
  });

  it("速度按日历天平均（没开电脑的日子算 0），不含今天；记录不到 30 天时窗口缩短", () => {
    const days = [
      day(addDays(TODAY, -40), 1000, 1000 * MB), // 窗口外
      day(addDays(TODAY, -10), 300, 300 * MB),
      day(addDays(TODAY, -2), 300, 300 * MB),
      day(TODAY, 999, 999 * MB), // 今天不算
    ];
    const r = recentRate(days, TODAY)!;
    expect(r.windowDays).toBe(30);
    expect(r.activeDays).toBe(2);
    expect(r.framesPerDay).toBeCloseTo(600 / 30);
    expect(r.bytesPerActiveDay).toBe(300 * MB);
    const young = recentRate([day(addDays(TODAY, -3), 30, 30), day(addDays(TODAY, -1), 30, 30)], TODAY)!;
    expect(young.windowDays).toBe(3);
    expect(young.framesPerDay).toBe(20);
    expect(recentRate([day(TODAY, 5, 5)], TODAY)).toBeNull();
  });
});

describe("按策略推算还能用多久", () => {
  it("记录不满 14 天不推算（从第一天到今天，含今天）", () => {
    const days = history(MIN_HISTORY_DAYS - 2, 100, MB); // 12 天前开始 → 含今天共 13 天
    const r = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 10 * GB, policy: policy() });
    expect(r).toEqual({ kind: "insufficient", recordedDays: MIN_HISTORY_DAYS - 1, needDays: MIN_HISTORY_DAYS });
    const enough = history(MIN_HISTORY_DAYS - 1, 100, MB);
    expect(projectRunway({ days: enough, frames: framesOf(enough), today: TODAY, free: 10 * GB, policy: policy() }).kind).toBe("fills");
  });

  it("不压缩不过期：剩余 ÷ 每天新增", () => {
    // 每天 1000 帧 × 1 MB ≈ 0.98 GB/天，剩 10 GB → 第 11 天写满（第 10 天末 ≈ 9.77 GB）
    const days = history(60, 1000, MB);
    const r = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 10 * GB, policy: policy() });
    expect(r).toEqual({ kind: "fills", days: 11, capped: false, ceiling: null });
  });

  it("开了压缩：现有该压没压的先省出来，之后每天只净增压缩后的大小，比不压缩撑得久得多", () => {
    // 60 天、每天 1000 帧 × 1 MB，都还没压；30 天后压到 ≈ 240 KB × 0.88
    const days = history(60, 1000, MB);
    const off = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 20 * GB, policy: policy() });
    const on = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 20 * GB, policy: policy({ compressAfterDays: 30 }) });
    expect(off.kind).toBe("fills");
    expect(on.kind).toBe("fills");
    if (off.kind !== "fills" || on.kind !== "fills") return;
    expect(off.days).toBe(21);
    expect(on.days).toBeGreaterThan(off.days * 3);
  });

  it("用实测的压缩后大小（有压过的帧时）", () => {
    // 前 100 天都压过（每帧 100 KB），最近 30 天每帧 1 MB
    const days = history(130, 1000, MB, 31, 100 * 1024);
    const r = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 50 * GB, policy: policy({ compressAfterDays: 30, compressTargetKb: 900 }), measuredTargetKb: 900 });
    expect(r.kind).toBe("fills");
    if (r.kind !== "fills") return;
    // 稳态净增 ≈ 1000 × 100 KB ≈ 97.7 MB/天：50 GB 的预算撑 ~500 天（前 30 天还在按原始大小涨，再减一点）
    expect(r.days).toBeGreaterThan(400);
    expect(r.days).toBeLessThan(560);
  });

  it("开了过期：占用停在上限，写不满时说「不会写满」并给出上限", () => {
    const days = history(60, 1000, MB);
    const r = projectRunway({
      days, frames: framesOf(days), today: TODAY, free: 50 * GB,
      policy: policy({ compressAfterDays: 7, expireAfterDays: 90 }),
    });
    expect(r.kind).toBe("plateau");
    if (r.kind !== "plateau") return;
    const small = 240 * 1024 * 0.88;
    expect(r.ceiling).toBeCloseTo(1000 * (7 * MB + 83 * small), -3);
    expect(r.reachedInDays).toBe(90);
  });

  it("开了过期但磁盘连上限都放不下：照样说几天后写满", () => {
    const days = history(60, 1000, MB);
    const r = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 5 * GB, policy: policy({ expireAfterDays: 365 }) });
    expect(r).toMatchObject({ kind: "fills", capped: false });
  });

  it("过了过期线的旧截图下次维护就删：腾出来的空间算进去", () => {
    // 每天 ≈ 0.98 GB、过期 180 天 → 上限 ≈ 176 GB；现有 30 天 ≈ 29 GB，还要再涨 ≈ 147 GB。
    // 只剩 1 GB：写不下；200 天前有 300 GB 下次维护就删 → 预算 301 GB，放得下，停在上限
    const recent = history(30, 1000, MB);
    const tight = projectRunway({ days: recent, frames: framesOf(recent), today: TODAY, free: 1 * GB, policy: policy({ expireAfterDays: 180 }) });
    expect(tight.kind).toBe("fills");
    const days = [day(addDays(TODAY, -200), 10, 300 * GB), ...recent];
    const r = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 1 * GB, policy: policy({ expireAfterDays: 180 }) });
    expect(r.kind).toBe("plateau");
    if (r.kind === "plateau") expect(r.ceiling).toBeCloseTo(180 * 1000 * MB, -3);
  });

  it("最近 30 天一帧都没录：idle；增长极慢：封顶 5 年", () => {
    const old = [day(addDays(TODAY, -100), 1000, GB), ...Array.from({ length: 20 }, (_, i) => day(addDays(TODAY, -80 + i), 1, 1))];
    expect(projectRunway({ days: old, frames: framesOf(old), today: TODAY, free: GB, policy: policy() })).toEqual({ kind: "idle" });
    const slow = history(60, 1, 1024);
    const r = projectRunway({ days: slow, frames: framesOf(slow), today: TODAY, free: 500 * GB, policy: policy() });
    expect(r).toEqual({ kind: "fills", days: RUNWAY_CAP_DAYS, capped: true, ceiling: null });
  });
});

describe("压缩省下多少 / 维护预览", () => {
  it("已压缩的帧按最近未压缩的单帧大小估原始大小", () => {
    const days = history(60, 1000, MB, 31, 200 * 1024);
    const s = compressionSavings(days, framesOf(days), TODAY)!;
    expect(s.compressedBytes).toBe(30 * 1000 * 200 * 1024);
    expect(s.originalBytes).toBe(30 * 1000 * MB);
    expect(s.savedBytes).toBe(s.originalBytes - s.compressedBytes);
    expect(compressionSavings(history(20, 10, MB), framesOf(history(20, 10, MB)), TODAY)).toBeNull();
    expect(estimatedOriginal(days[0], MB)).toBe(1000 * MB);
    expect(estimatedOriginal(days.at(-1)!, MB)).toBe(days.at(-1)!.bytes);
  });

  it("每天的去向：过了过期线 → expire（收藏的保留），过了压缩线且有没压的 → compress，其余 keep", () => {
    const days = [
      day(addDays(TODAY, -200), 100, 100 * MB, { starredCount: 10, starredBytes: 10 * MB }),
      day(addDays(TODAY, -40), 100, 100 * MB),
      day(addDays(TODAY, -35), 100, 100 * 200 * 1024, { compressedCount: 100, compressedBytes: 100 * 200 * 1024 }),
      day(addDays(TODAY, -3), 100, 100 * MB),
    ];
    const fates = dayFates(days, framesOf(days), TODAY, policy({ compressAfterDays: 30, expireAfterDays: 180 }));
    expect(fates.map((f) => f.fate)).toEqual(["expire", "compress", "keep", "keep"]);
    expect(fates[0]).toMatchObject({ reclaim: 90 * MB, frames: 90 });
    expect(fates[1].frames).toBe(100);
    expect(fates[1].reclaim).toBeCloseTo(100 * (MB - 200 * 1024), -2);
    const noKeep = dayFates(days, framesOf(days), TODAY, policy({ expireAfterDays: 180, keepStarred: false }));
    expect(noKeep[0]).toMatchObject({ reclaim: 100 * MB, frames: 100 });
  });
});

describe("应用行 / 大号数字", () => {
  it("占比、单帧大小、近 30 天逐日字节（今天在最后）", () => {
    const overview: StorageOverview = {
      generatedAt: 0,
      frames: { ...framesOf([]), bytes: 1000 },
      days: [],
      apps: [{ appId: "a", count: 4, bytes: 800, first: 0, last: 0 }, { appId: "b", count: 1, bytes: 200, first: 0, last: 0 }],
      appDays: [
        { appId: "a", day: TODAY, count: 1, bytes: 50 },
        { appId: "a", day: addDays(TODAY, -29), count: 1, bytes: 70 },
        { appId: "a", day: addDays(TODAY, -30), count: 1, bytes: 99 }, // 窗口外
      ],
      hours: [],
    };
    const rows = appRows(overview, TODAY);
    expect(rows[0]).toMatchObject({ appId: "a", share: 0.8, perFrame: 200 });
    expect(rows[0].trend).toHaveLength(30);
    expect(rows[0].trend[29]).toBe(50);
    expect(rows[0].trend[0]).toBe(70);
    expect(rows[1].trend.every((v) => v === 0)).toBe(true);
  });

  it("sizeParts：大值少带小数", () => {
    expect(sizeParts(0)).toEqual(["0", "KB"]);
    expect(sizeParts(1.234 * GB)).toEqual(["1.23", "GB"]);
    expect(sizeParts(37.2 * GB)).toEqual(["37.2", "GB"]);
    expect(sizeParts(476.9 * GB)).toEqual(["477", "GB"]);
    expect(sizeParts(612 * MB)).toEqual(["612", "MB"]);
    expect(sizeParts(51.7 * MB)).toEqual(["51.7", "MB"]);
  });
});

describe("天数 / 时长", () => {
  it("记录天数 = 第一帧那天到今天（含今天）", () => {
    expect(recordedDays([day(addDays(TODAY, -11), 1, 1)], TODAY)).toBe(12);
    expect(recordedDays([day(TODAY, 1, 1)], TODAY)).toBe(1);
    expect(recordedDays([], TODAY)).toBe(0);
  });

  it("粗略时长只往下取整", () => {
    expect(roughDuration(45.9)).toEqual({ n: 45, unit: "day" });
    expect(roughDuration(232)).toEqual({ n: 7, unit: "month" });
    expect(roughDuration(729)).toEqual({ n: 24, unit: "month" });
    expect(roughDuration(800)).toEqual({ n: 2, unit: "year" });
    expect(roughDuration(-3)).toEqual({ n: 0, unit: "day" });
  });
});

describe("全页统一的格式", () => {
  it("fmtSize / sizeParts 按显示出来的数字进位：不写四位数的 MB、KB", () => {
    expect(fmtSize(999.9 * MB)).toBe("999.9 MB");
    expect(fmtSize(1000 * MB)).toBe("0.98 GB");
    expect(fmtSize(1023.9 * MB)).toBe("1.00 GB");
    expect(fmtSize(999 * 1024)).toBe("999 KB");
    expect(fmtSize(1016 * 1024)).toBe("1.0 MB");
    expect(sizeParts(1020 * MB)).toEqual(["1.00", "GB"]);
    expect(sizeParts(99.97 * MB)).toEqual(["100", "MB"]);
  });

  it("计数、占比、短日期、什么时候", () => {
    expect(fmtCount(1234567.4)).toBe("1,234,567");
    expect(fmtShare(0, 100)).toBe("0%");
    expect(fmtShare(0.04, 100)).toBe("<0.1%");
    expect(fmtShare(8.26, 100)).toBe("8.3%");
    expect(fmtShare(31, 100)).toBe("31.0%");
    const now = new Date(2026, 10, 19, 14, 26).getTime();
    expect(fmtShortDate("2026-04-20", now)).toBe("4/20");
    expect(fmtShortDate(new Date(2025, 11, 31).getTime(), now)).toBe("2025/12/31");
    expect(whenParts(new Date(2026, 10, 19, 3, 5).getTime(), now)).toEqual({ kind: "today", text: "03:05" });
    expect(whenParts(new Date(2026, 10, 18, 23, 59).getTime(), now)).toEqual({ kind: "yesterday", text: "23:59" });
    expect(whenParts(new Date(2026, 10, 16, 9, 0).getTime(), now)).toEqual({ kind: "date", text: "11/16" });
    expect(lastRunTime({ lastRunAt: 5, lastRun: { finishedAt: 9 } })).toBe(9);
    expect(lastRunTime({ lastRunAt: 5, lastRun: null })).toBe(5);
    expect(lastRunTime(null)).toBeNull();
  });

  it("压缩后单帧大小跟着单张目标体积变（有实测时按当时的目标缩放）", () => {
    const frames = { ...framesOf([]), compressedCount: 10, compressedBytes: 10 * 200 * 1024 };
    expect(compressedBytesPerFrame(frames, { compressTargetKb: 240 })).toBe(200 * 1024);
    expect(compressedBytesPerFrame(frames, { compressTargetKb: 120 })).toBe(100 * 1024);
    expect(compressedBytesPerFrame(frames, { compressTargetKb: 480 }, 480)).toBe(200 * 1024);
    expect(compressedBytesPerFrame(framesOf([]), { compressTargetKb: 100 })).toBeCloseTo(100 * 1024 * 0.88);
  });
});

describe("推算：过期线不晚于压缩线时不会重复算", () => {
  it("压缩 30 天 + 保留 30 天 ≡ 不压缩 + 保留 30 天", () => {
    const days = history(60, 1000, MB);
    const a = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 5 * GB, policy: policy({ compressAfterDays: 30, expireAfterDays: 30 }) });
    const b = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 5 * GB, policy: policy({ expireAfterDays: 30 }) });
    expect(a).toEqual(b);
    const c = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 5 * GB, policy: policy({ compressAfterDays: 180, expireAfterDays: 90 }) });
    const d = projectRunway({ days, frames: framesOf(days), today: TODAY, free: 5 * GB, policy: policy({ expireAfterDays: 90 }) });
    expect(c).toEqual(d);
  });
});
