/**
 * 头条的纯逻辑：90 天净增（和 projectRunway 同一套假设）、磁盘快满、整盘条的像素分配和键盘、年月与策略的说法。
 */
import { describe, expect, it } from "vitest";
import { addDays, projectRunway, recentRate, type MaintenancePolicy, type StorageDay, type StorageFrames } from "./model";
import {
  barKeyTarget,
  compressPhrase,
  diskSegments,
  expirePhrase,
  isLowDisk,
  monthLabel,
  projectGrowth,
  splitBar,
} from "./heroModel";

const KB = 1024;
const GB = 1 << 30;
const TODAY = "2026-11-19";

const day = (key: string, count: number, bytes: number, extra: Partial<StorageDay> = {}): StorageDay => ({
  day: key, count, bytes, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0, ...extra,
});

/** 连续 n 天（到昨天为止），每天 frames 帧 × perFrame 字节；compressOlderThan 天以前的按 compressedPer 压过 */
function history(n: number, frames: number, perFrame: number, compressOlderThan = Infinity, compressedPer = perFrame): StorageDay[] {
  const out: StorageDay[] = [];
  for (let i = n; i >= 1; i--) {
    const key = addDays(TODAY, -i);
    if (i >= compressOlderThan) out.push(day(key, frames, frames * compressedPer, { compressedCount: frames, compressedBytes: frames * compressedPer }));
    else out.push(day(key, frames, frames * perFrame));
  }
  return out;
}

function framesOf(days: readonly StorageDay[]): StorageFrames {
  const sum = (f: (d: StorageDay) => number) => days.reduce((s, d) => s + f(d), 0);
  return {
    count: sum((d) => d.count),
    bytes: sum((d) => d.bytes),
    compressedCount: sum((d) => d.compressedCount),
    compressedBytes: sum((d) => d.compressedBytes),
    starredCount: sum((d) => d.starredCount),
    starredBytes: sum((d) => d.starredBytes),
    first: null,
    last: null,
    today: 0,
  };
}

const policy = (p: Partial<MaintenancePolicy> = {}): MaintenancePolicy => ({
  compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 0, keepStarred: true, ...p,
});

describe("projectGrowth", () => {
  it("记录不满 14 天、或没有速度 → null（和还能记多久一样不推算）", () => {
    const days = history(10, 100, 300 * KB);
    expect(projectGrowth({ days, frames: framesOf(days), today: TODAY, policy: policy() })).toBeNull();
    const long = history(40, 100, 300 * KB);
    expect(projectGrowth({ days: long, frames: framesOf(long), today: TODAY, policy: policy(), rate: null })).toBeNull();
  });

  it("不压缩、不过期：就是 90 天 × 每天的字节", () => {
    const days = history(60, 1000, 300 * KB);
    const g = projectGrowth({ days, frames: framesOf(days), today: TODAY, policy: policy() })!;
    expect(g).toBeCloseTo(90 * 1000 * 300 * KB, -3);
  });

  it("开了压缩：已过压缩线还没压的这次就变小，新截图满 C 天后变小", () => {
    const days = history(60, 1000, 300 * KB);
    const p = policy({ compressAfterDays: 30, compressTargetKb: 100 });
    const g = projectGrowth({ days, frames: framesOf(days), today: TODAY, policy: p })!;
    const small = 100 * KB * 0.88;
    // 现有 60 天：全部会压（30 天以前的这次压，后 30 天的在 90 天内也到线）
    const existing = -60 * 1000 * (300 * KB - small);
    // 新的 90 天：60 天的会到线变小
    const fresh = 90 * 1000 * 300 * KB - 60 * 1000 * (300 * KB - small);
    expect(g).toBeCloseTo(existing + fresh, -3);
  });

  it("开了过期：足够久以后占用停在 plateau 的上限", () => {
    const days = history(200, 1000, 300 * KB, 31, 100 * KB);
    const frames = framesOf(days);
    const p = policy({ compressAfterDays: 30, compressTargetKb: 120, expireAfterDays: 90 });
    const runway = projectRunway({ days, frames, today: TODAY, free: 10_000 * GB, policy: p });
    expect(runway.kind).toBe("plateau");
    const g = projectGrowth({ days, frames, today: TODAY, policy: p, horizon: 1000 })!;
    if (runway.kind !== "plateau") return;
    expect((frames.bytes + g) / runway.ceiling).toBeCloseTo(1, 6);
  });

  it("收藏保留：过期时收藏的那部分不删", () => {
    const days = history(40, 100, 300 * KB).map((d) => ({ ...d, starredCount: 10, starredBytes: 10 * 300 * KB }));
    const frames = framesOf(days);
    const idle = { windowDays: 30, activeDays: 0, framesPerDay: 0, bytesPerDay: 0, bytesPerActiveDay: 0 };
    const p = policy({ expireAfterDays: 30 });
    const keep = projectGrowth({ days, frames, today: TODAY, policy: p, rate: idle, horizon: 30 })!;
    const drop = projectGrowth({ days, frames, today: TODAY, policy: { ...p, keepStarred: false }, rate: idle, horizon: 30 })!;
    // 30 天内：40 天全部过期；保留收藏时每天留 10 帧
    expect(drop).toBeCloseTo(-frames.bytes, -3);
    expect(keep).toBeCloseTo(-(frames.bytes - 40 * 10 * 300 * KB), -3);
  });

  it("和 projectRunway 一致：推算 N 天后写满 ⇔ N 天后净增 ≥ 可用（含过期线不晚于压缩线、改过单张目标体积）", () => {
    const cases: Partial<MaintenancePolicy>[] = [
      {},
      { compressAfterDays: 30, compressTargetKb: 150 },
      { compressAfterDays: 7, compressTargetKb: 80 },
      { compressAfterDays: 30, compressTargetKb: 200, expireAfterDays: 365 },
      // E ≤ C：到不了压缩那天就删了
      { compressAfterDays: 30, compressTargetKb: 150, expireAfterDays: 30 },
      { compressAfterDays: 180, compressTargetKb: 100, expireAfterDays: 90 },
      { compressAfterDays: 365, compressTargetKb: 100, expireAfterDays: 180 },
    ];
    const days = history(120, 1500, 320 * KB, 45, 130 * KB);
    const frames = framesOf(days);
    const rate = recentRate(days, TODAY);
    let checked = 0;
    let checkedEC = 0;
    for (const c of cases) {
      const p = policy(c);
      for (const measuredTargetKb of [undefined, 150, 400]) {
        for (const free of [2 * GB, 5 * GB, 40 * GB, 120 * GB]) {
          const r = projectRunway({ days, frames, today: TODAY, free, policy: p, rate, measuredTargetKb });
          if (r.kind !== "fills" || r.capped) continue;
          const at = projectGrowth({ days, frames, today: TODAY, policy: p, rate, horizon: r.days, measuredTargetKb })!;
          const before = projectGrowth({ days, frames, today: TODAY, policy: p, rate, horizon: r.days - 1, measuredTargetKb })!;
          expect(at).toBeGreaterThanOrEqual(free - 1);
          expect(before).toBeLessThan(free);
          checked++;
          if (p.expireAfterDays > 0 && p.expireAfterDays <= p.compressAfterDays) checkedEC++;
        }
      }
    }
    expect(checked).toBeGreaterThan(12);
    expect(checkedEC).toBeGreaterThan(2);
  });

  it("单张目标体积：已经压过时，按「现在的目标 / 当时的目标」缩放压缩后的大小", () => {
    const days = history(120, 1500, 320 * KB, 45, 130 * KB);
    const frames = framesOf(days);
    const p = policy({ compressAfterDays: 30, compressTargetKb: 100 });
    const at = (measuredTargetKb?: number) => projectGrowth({ days, frames, today: TODAY, policy: p, measuredTargetKb })!;
    // 当时的目标越大，现在 100 KB 的目标压出来越小 → 净增越少
    expect(at(400)).toBeLessThan(at(100));
    expect(at(undefined)).toBeCloseTo(at(240), 6);
  });

  it("过期线早于压缩线：到不了压缩那天就删了，不重复算压缩省下的", () => {
    const days = history(60, 1000, 300 * KB);
    const frames = framesOf(days);
    const p = policy({ compressAfterDays: 180, compressTargetKb: 100, expireAfterDays: 30 });
    const g = projectGrowth({ days, frames, today: TODAY, policy: p, horizon: 400 })!;
    // 稳态：最近 30 天的原图（今天的帧算在写入里，现有的 60 天全删）
    expect(frames.bytes + g).toBeCloseTo(30 * 1000 * 300 * KB, -3);
  });
});

describe("isLowDisk", () => {
  it("还能记不到 30 天，或可用不到 5%", () => {
    expect(isLowDisk({ kind: "fills", days: 12, capped: false, ceiling: null }, { total: 500 * GB, free: 100 * GB })).toBe(true);
    expect(isLowDisk({ kind: "fills", days: 300, capped: false, ceiling: null }, { total: 500 * GB, free: 100 * GB })).toBe(false);
    expect(isLowDisk({ kind: "plateau", ceiling: GB, reachedInDays: 90, fits: true }, { total: 500 * GB, free: 20 * GB })).toBe(true);
    expect(isLowDisk({ kind: "insufficient", recordedDays: 3, needDays: 14 }, null)).toBe(false);
    expect(isLowDisk(null, { total: 0, free: 0 })).toBe(false);
  });
});

describe("diskSegments", () => {
  it("四段加起来是整盘；增长从可用里划出来", () => {
    const { segs, other, carved, fillsWithin } = diskSegments({ total: 500 * GB, free: 100 * GB }, 40 * GB, 10 * GB);
    expect(other).toBe(360 * GB);
    expect(carved).toBe(10 * GB);
    expect(fillsWithin).toBe(false);
    expect(segs.reduce((s, x) => s + x.bytes, 0)).toBe(500 * GB);
    expect(segs.find((s) => s.key === "free")!.bytes).toBe(90 * GB);
  });
  it("增长超过可用：占满可用；不涨或没推算：没有那一段", () => {
    expect(diskSegments({ total: 100 * GB, free: 5 * GB }, 10 * GB, 8 * GB)).toMatchObject({ carved: 5 * GB, fillsWithin: true });
    expect(diskSegments({ total: 100 * GB, free: 5 * GB }, 10 * GB, -2 * GB).carved).toBe(0);
    expect(diskSegments({ total: 100 * GB, free: 5 * GB }, 10 * GB, null).carved).toBe(0);
  });
});

describe("splitBar", () => {
  it("整数宽度 + 间隔正好铺满；为 0 的段不占间隔", () => {
    const w = splitBar(1000, 2, [40, 360, 0, 100]);
    expect(w[2]).toBe(0);
    expect(w.reduce((s, x) => s + x, 0) + 2 * 2).toBe(1000);
    expect(w.every((x) => Number.isInteger(x))).toBe(true);
  });
  it("很小的段至少 minDev 宽", () => {
    const w = splitBar(500, 2, [1, 10_000, 10_000], 2);
    expect(w[0]).toBe(2);
    expect(w.reduce((s, x) => s + x, 0) + 4).toBe(500);
  });
  it("没有数据 / 没有宽度 → 全 0", () => {
    expect(splitBar(0, 2, [1, 2])).toEqual([0, 0]);
    expect(splitBar(100, 2, [0, 0])).toEqual([0, 0]);
  });
});

describe("barKeyTarget（整盘条的键盘）", () => {
  it("← → 挪一段、到头停住；Home / End；还没选时 ← → 都落在第一段", () => {
    expect(barKeyTarget("ArrowRight", -1, 4)).toBe(0);
    expect(barKeyTarget("ArrowLeft", -1, 4)).toBe(0);
    expect(barKeyTarget("ArrowRight", 1, 4)).toBe(2);
    expect(barKeyTarget("ArrowRight", 3, 4)).toBe(3);
    expect(barKeyTarget("ArrowLeft", 0, 4)).toBe(0);
    expect(barKeyTarget("Home", 2, 4)).toBe(0);
    expect(barKeyTarget("End", 0, 4)).toBe(3);
  });
  it("Escape → null（收起提示，在方向键的判断之前，没有段也一样）；别的键不处理", () => {
    expect(barKeyTarget("Escape", 2, 4)).toBeNull();
    expect(barKeyTarget("Escape", -1, 0)).toBeNull();
    expect(barKeyTarget("Tab", 1, 4)).toBeUndefined();
    expect(barKeyTarget("Enter", 1, 4)).toBeUndefined();
    expect(barKeyTarget("ArrowRight", -1, 0)).toBeUndefined();
  });
});

describe("monthLabel", () => {
  it("年月", () => {
    const ms = new Date(2027, 6, 4).getTime();
    expect(monthLabel(ms, "zh")).toBe("2027 年 7 月");
    expect(monthLabel(ms, "en")).toBe("Jul 2027");
  });
});

describe("策略的说法", () => {
  it("压缩：不压缩 → null；365 → 1 年后", () => {
    expect(compressPhrase(0)).toBeNull();
    expect(compressPhrase(30)).toEqual({ key: "{n} 天后压缩", vars: { n: 30 } });
    expect(compressPhrase(365)).toEqual({ key: "1 年后压缩" });
  });
  it("过期：用维护设置下拉同一套键", () => {
    expect(expirePhrase(0)).toEqual({ key: "永不过期" });
    expect(expirePhrase(180)).toEqual({ key: "保留 {n} 天", vars: { n: 180 } });
    expect(expirePhrase(365)).toEqual({ key: "保留 1 年" });
    expect(expirePhrase(730)).toEqual({ key: "保留 2 年" });
  });
});


/* ---------------- Hero 静态渲染：两个开发版都看不到的状态（首次加载、不满 14 天、磁盘快满、读不到磁盘、英文） ---------------- */
describe("Hero 渲染", async () => {
  const { vi, afterEach } = await import("vitest");
  const store = new Map<string, string>([["sm_lang", "zh"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  });
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const i18n = await import("../../i18n");
  const { Hero } = await import("./Hero");
  type Props = Parameters<typeof Hero>[0];
  afterEach(() => i18n.setLangPref("zh"));

  const settings = { compressAfterDays: 30, compressTargetKb: 240, expireAfterDays: 0, keepStarred: true, autoMaintenance: true, lastRunAt: null, lastRun: null };
  const maintenance = {
    settings, preview: null, previous: null, update: () => {}, revert: () => {}, confirming: false, running: false,
    result: null, error: "", run: () => {}, cancel: () => {}, nothingEnabled: false,
  } as unknown as Props["maintenance"];
  const overviewOf = (days: StorageDay[]) => ({ generatedAt: Date.now(), frames: framesOf(days), days, apps: [], appDays: [], hours: [] });
  const fp = (disk: { total: number; free: number } | null) =>
    ({ dataDir: "C:\data", disk, footprint: { database: 0, databaseWal: 0, thumbnails: 0, backups: 0, models: 0, appCache: 0, other: 0 }, scannedAt: 0, backupFiles: [] }) as Props["footprint"];
  const NOW = new Date(2026, 10, 19, 15, 0).getTime();
  const render = (p: Partial<Props>) =>
    renderToStaticMarkup(
      h(Hero, {
        overview: null, footprint: null, total: 0, today: TODAY, recordedDays: 0, rate: null, runway: null, maintenance,
        now: NOW, rawPerFrame: null, measuredTargetKb: 240, ...p,
      } as Props),
    );

  it("第一次加载：骨架，不写 0", () => {
    const html = render({});
    expect(html).toContain("sg-skel");
    expect(html).not.toContain("0 KB");
  });

  it("不满 14 天：说明原因 + 14 个小方格（已记录的填墨）", () => {
    const days = history(5, 100, 300 * KB);
    const html = render({ overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 200 * GB }), total: 2 * GB, recordedDays: 6, rate: recentRate(days, TODAY) });
    expect(html).toContain("记录满 14 天后开始估算还能记多久（已记录 6 天）");
    expect(html.match(/<i class="on"><\/i>/g)?.length).toBe(6);
    expect(html.match(/sg-hero-pips/g)?.length).toBe(1);
    expect(html).toContain("6 天的屏幕记忆，共占");
    expect(html).not.toContain("90 天后约");
  });

  it("磁盘快满：红色 + 图标 +「磁盘快满了」", () => {
    const days = history(60, 1000, 300 * KB);
    const html = render({
      overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 3 * GB }), total: 18 * GB, recordedDays: 61,
      rate: recentRate(days, TODAY), runway: { kind: "fills", days: 12, capped: false, ceiling: null },
    });
    expect(html).toContain("sg-hero-runway low");
    expect(html).toContain("磁盘快满了");
    expect(html).toContain("大约还能记 <b>12</b> 天");
    expect(html).toContain("2 个月的屏幕记忆");
  });

  it("不满 14 天但可用不到 5%：也提示磁盘快满了", () => {
    const days = history(5, 100, 300 * KB);
    const html = render({ overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 10 * GB }), total: 2 * GB, recordedDays: 6, rate: recentRate(days, TODAY) });
    expect(html).toContain("磁盘快满了");
    expect(html).toContain("记录满 14 天后开始估算还能记多久（已记录 6 天）");
  });

  it("读不到磁盘：写 —，不写 0", () => {
    const days = history(60, 1000, 300 * KB);
    const html = render({ overview: overviewOf(days), footprint: fp(null), total: 18 * GB, recordedDays: 61, rate: recentRate(days, TODAY) });
    expect(html).toContain("读不到数据所在磁盘的可用空间");
    expect(html).toContain("<b>—</b>");
    expect(html).toContain("共 —");
  });

  it("开了过期：稳定在上限；自动维护关着时依据里加说明", () => {
    const days = history(60, 1000, 300 * KB);
    const html = render({
      overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 200 * GB }), total: 18 * GB, recordedDays: 61,
      rate: recentRate(days, TODAY), runway: { kind: "plateau", ceiling: 20 * GB, reachedInDays: 180, fits: true },
      maintenance: { ...maintenance, settings: { ...settings, expireAfterDays: 180, autoMaintenance: false } } as Props["maintenance"],
    });
    // 和头条同一个「占用」：截图的上限 20 GB + 截图以外的部分（18 GB − 60 天 × 1000 帧 × 300 KB ≈ 0.83 GB）
    expect(html).toContain("占用会稳定在约 <b>20.83 GB</b>");
    expect(html).toContain("30 天后压缩、保留 180 天（自动维护关着，要手动维护才会这样）");
    expect(html).toContain("自动维护已关闭");
  });

  it("右上角的上次维护：和刻度卡同一个时刻（lastRun.finishedAt 优先）、同一个时钟（now）", () => {
    const at = (s: { lastRunAt?: number; lastRun?: { finishedAt: number } }) =>
      render({ maintenance: { ...maintenance, settings: { ...settings, ...s } } as Props["maintenance"] });
    const yesterday = new Date(2026, 10, 18, 18, 26).getTime();
    expect(at({ lastRunAt: new Date(2026, 10, 10).getTime(), lastRun: { finishedAt: yesterday } })).toContain("上次 昨天 18:26");
    expect(at({ lastRunAt: new Date(2026, 10, 19, 3, 23).getTime() })).toContain("上次 今天 03:23");
    expect(at({ lastRunAt: new Date(2026, 10, 16, 9, 5).getTime() })).toContain("上次 11/16");
    expect(at({ lastRunAt: new Date(2025, 0, 3).getTime() })).toContain("上次 2025/1/3");
    expect(at({})).toContain("还没维护过");
    i18n.setLangPref("en");
    expect(at({ lastRunAt: yesterday })).toContain("Last run yesterday 18:26");
  });

  it("依据行：每天新增按原始大小写（窗口里压过的日子折回原始大小），帧数用千分位", () => {
    // 最近 7 天没压，更早的按 100 KB 压过：磁盘上的日均比写入速度小
    const days = history(60, 1200, 300 * KB, 7, 100 * KB);
    const html = render({
      overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 200 * GB }), total: 10 * GB, recordedDays: 61,
      rate: recentRate(days, TODAY), rawPerFrame: 300 * KB, runway: { kind: "fills", days: 900, capped: false, ceiling: null },
    });
    expect(html).toContain("平均每天 1,200 帧、351.6 MB；");
  });

  it("整盘条：键盘换段的读屏播报区；图例里「可用」和磁盘合计在一组（窄的时候一起折行）", () => {
    const days = history(60, 1000, 300 * KB);
    const html = render({ overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 200 * GB }), total: 18 * GB, recordedDays: 61, rate: recentRate(days, TODAY) });
    expect(html).toContain('<span class="sg-sr" aria-live="polite"></span>');
    expect(html).toMatch(/<span class="sg-hero-tail"><span class="sg-hero-li"><i class="sg-hero-key free"><\/i>可用 <b>200.00 GB<\/b><\/span><span class="sg-hero-li sg-hero-disk-total">数据所在磁盘 · 共 500.00 GB<\/span><\/span>/);
  });

  it("英文：时长写成形容词，策略的选项名在句中小写", () => {
    i18n.setLangPref("en");
    const days = history(220, 1000, 300 * KB);
    const html = render({
      overview: overviewOf(days), footprint: fp({ total: 500 * GB, free: 200 * GB }), total: 60 * GB, recordedDays: 221,
      rate: recentRate(days, TODAY), runway: { kind: "fills", days: 400, capped: false, ceiling: null },
    });
    expect(html).toContain("Your 7-month screen memory takes up");
    expect(html).toContain("compress after 30 days, keep forever");
    expect(html).toContain("will last about <b>13</b> months");
  });
});
