import { describe, expect, it } from "vitest";
import { addDays, type MaintenancePolicy, type StorageDay, type StorageFrames } from "./model";
import {
  GB,
  KB,
  MB,
  YOUNG_SLOTS,
  ageParts,
  axisTicks,
  buildCols,
  colAt,
  colGeom,
  colLeft,
  colTotal,
  keptStarred,
  laneRuns,
  md,
  monthStarts,
  needsWeekly,
  placeMarks,
  rangeOptions,
  stackOf,
  stackPx,
  tickLabel,
  weekly,
  whenParts,
  ymd,
} from "./rulerModel";

const TODAY = "2026-11-19";

function day(key: string, count: number, perFrame: number, opts: Partial<StorageDay> = {}): StorageDay {
  return {
    day: key,
    count,
    bytes: count * perFrame,
    compressedCount: 0,
    compressedBytes: 0,
    starredCount: 0,
    starredBytes: 0,
    ...opts,
  };
}

function frames(days: StorageDay[]): StorageFrames {
  const sum = (k: keyof StorageDay) => days.reduce((s, d) => s + (d[k] as number), 0);
  return {
    count: sum("count"),
    bytes: sum("bytes"),
    compressedCount: sum("compressedCount"),
    compressedBytes: sum("compressedBytes"),
    starredCount: sum("starredCount"),
    starredBytes: sum("starredBytes"),
    first: null,
    last: null,
    today: 0,
  };
}

const POLICY: MaintenancePolicy = { compressAfterDays: 30, compressTargetKb: 240, expireAfterDays: 0, keepStarred: true };

/** n 天的历史（最后一天 = 今天）；olderThan 天以前的都已经压缩成每帧 100 KB */
function history(n: number, olderThan = Infinity): StorageDay[] {
  const out: StorageDay[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const key = addDays(TODAY, -i);
    if (i >= olderThan) out.push(day(key, 100, 100 * KB, { compressedCount: 100, compressedBytes: 100 * 100 * KB }));
    else out.push(day(key, 100, 300 * KB));
  }
  return out;
}

describe("范围", () => {
  it("超过 30 天才给 30 天，超过 90 天才给 90 天；全部总在", () => {
    expect(rangeOptions(13)).toEqual(["all"]);
    expect(rangeOptions(30)).toEqual(["all"]);
    expect(rangeOptions(31)).toEqual(["30", "all"]);
    expect(rangeOptions(91)).toEqual(["30", "90", "all"]);
  });

  it("30 天 = 今天往前 30 个日历天（含今天）", () => {
    const days = history(120);
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: 300 * KB, range: "30", recordedDays: 120 });
    expect(cols).toHaveLength(30);
    expect(cols[29].to).toBe(TODAY);
    expect(cols[29].today).toBe(true);
    expect(cols[0].from).toBe(addDays(TODAY, -29));
  });
});

describe("日历柱子", () => {
  it("没记录的日子补成空柱子，横轴是真实的时间", () => {
    const days = [day(addDays(TODAY, -20), 10, KB), day(TODAY, 5, KB)];
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: KB, range: "all", recordedDays: 21 });
    expect(cols).toHaveLength(21);
    expect(cols[1].count).toBe(0);
    expect(cols[1].last).toBeNull();
    expect(cols[0].last).toBe(addDays(TODAY, -20));
  });

  it("记录不满 14 天：从第一天起固定 14 格，今天以后的是占位格", () => {
    const days = [day(addDays(TODAY, -4), 10, KB), day(TODAY, 5, KB)];
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: KB, range: "all", recordedDays: 5 });
    expect(cols).toHaveLength(YOUNG_SLOTS);
    expect(cols.filter((c) => c.future)).toHaveLength(YOUNG_SLOTS - 5);
    expect(cols[4].today).toBe(true);
    expect(cols[5].future).toBe(true);
    expect(cols[13].from).toBe(addDays(TODAY, 9));
  });

  it("≈压缩前 = 已压缩帧数 × 原图单帧大小，帽高 = 它 − 已压缩的实际字节", () => {
    const days = history(60, 31);
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: 300 * KB, range: "all", recordedDays: 60 });
    const old = cols[0];
    expect(old.original).toBe(100 * 300 * KB);
    expect(old.b.ghost).toBe(100 * 300 * KB - 100 * 100 * KB);
    expect(old.b.cmp).toBe(100 * 100 * KB);
    expect(old.b.raw).toBe(0);
    // 帧数模式没有帽
    expect(stackOf(old, "frames", true).map((s) => s.kind)).toEqual(["cmp"]);
    expect(stackOf(old, "bytes", true).map((s) => s.kind)).toEqual(["cmp", "ghost"]);
    // 预览时隐藏帽，但纵轴高度照算帽（开关预览时刻度不跳）
    expect(stackOf(old, "bytes", false).map((s) => s.kind)).toEqual(["cmp"]);
    expect(colTotal(old, "bytes")).toBe(100 * 300 * KB);
  });

  it("下次维护要压缩的那天：原图里要省的那部分画成斜线（省 = 原图 − 帧数 × 压缩后单帧）", () => {
    const days = history(40, 31);
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: POLICY, rawPerFrame: 300 * KB, range: "all", recordedDays: 40 });
    const pending = cols.filter((c) => c.compressFrames > 0);
    // 第 30 天（今天往前 30 天）还没压缩，到了压缩线
    expect(pending.map((c) => c.from)).toEqual([addDays(TODAY, -30)]);
    const c = pending[0];
    // 压缩后单帧：实测 100 KB
    expect(c.compressSave).toBe(100 * (300 - 100) * KB);
    expect(c.b.save).toBe(c.compressSave);
    expect(c.b.raw + c.b.save).toBe(c.bytes);
    expect(stackOf(c, "bytes", true).map((s) => s.kind)).toEqual(["raw", "save"]);
    // 帧数模式不画省的斜线
    expect(stackOf(c, "frames", true).map((s) => s.kind)).toEqual(["raw"]);
  });

  it("过期的那天：整根斜线，收藏的那部分留着", () => {
    const days = [
      day(addDays(TODAY, -40), 100, MB, { starredCount: 2, starredBytes: 2 * MB }),
      day(addDays(TODAY, -10), 100, MB),
      day(TODAY, 10, MB),
    ];
    const policy = { ...POLICY, compressAfterDays: 0, expireAfterDays: 30 };
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy, rawPerFrame: MB, range: "all", recordedDays: 41 });
    const c = cols[0];
    expect(c.expireFrames).toBe(98);
    expect(c.b.del).toBe(98 * MB);
    expect(c.b.raw).toBe(2 * MB);
    expect(c.f.del).toBe(98);
    expect(stackOf(c, "bytes", true).map((s) => s.kind)).toEqual(["raw", "del"]);
    expect(keptStarred(days, TODAY, policy)).toBe(2);
    expect(keptStarred(days, TODAY, { ...policy, keepStarred: false })).toBe(0);
  });
});

describe("每周一根", () => {
  it("从今天往前每 7 天一组，最早那组可能不满 7 天；各项相加", () => {
    const days = history(20, 10);
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: 300 * KB, range: "all", recordedDays: 20 });
    const w = weekly(cols);
    expect(w.map((c) => c.days)).toEqual([6, 7, 7]);
    expect(w[2].to).toBe(TODAY);
    expect(w[2].today).toBe(true);
    expect(w[0].today).toBe(false);
    expect(w.reduce((s, c) => s + c.count, 0)).toBe(cols.reduce((s, c) => s + c.count, 0));
    expect(w.reduce((s, c) => s + c.b.ghost, 0)).toBeCloseTo(cols.reduce((s, c) => s + c.b.ghost, 0));
    expect(w[2].last).toBe(TODAY);
  });

  it("柱子窄到 3 个设备像素以下才合并（14 格以内永不合并）", () => {
    expect(needsWeekly(203, 1000, 1)).toBe(false); // 每格 4.9px，柱宽 3
    expect(needsWeekly(400, 1000, 1)).toBe(true); // 每格 2.5px
    expect(needsWeekly(400, 1800, 1.5)).toBe(false); // 150% 缩放：同样的 CSS 宽度有更多设备像素（每格 4.5）
    expect(needsWeekly(400, 1500, 1.5)).toBe(true); // 每格 3.75 → 柱宽 2
    expect(needsWeekly(14, 20, 1)).toBe(false);
  });
});

describe("几何", () => {
  it("柱宽一样、落在整像素上，不出格", () => {
    const g = colGeom(203, 1000, 1);
    expect(g.cw).toBe(3);
    for (let i = 0; i < 202; i++) {
      const a = colLeft(i, g);
      const b = colLeft(i + 1, g);
      expect(Number.isInteger(a)).toBe(true);
      expect(b - a).toBeGreaterThanOrEqual(g.cw + 1);
    }
    expect(colLeft(202, g) + g.cw).toBeLessThanOrEqual(1000);
  });

  it("宽格子空 2 CSS px、最宽 18 CSS px，居中", () => {
    const g = colGeom(14, 1000, 1);
    expect(g.gap).toBe(2);
    expect(g.cw).toBe(18);
    expect(colLeft(0, g)).toBeGreaterThan(0);
  });

  it("横坐标 → 第几格，越界夹到两端", () => {
    const g = colGeom(10, 100, 1);
    expect(colAt(-5, 10, g)).toBe(0);
    expect(colAt(15, 10, g)).toBe(1);
    expect(colAt(500, 10, g)).toBe(9);
  });

  it("堆叠按累计值取整：有值的段至少 1 像素；两段都够高才留缝；帽贴着柱顶", () => {
    const px = stackPx(
      [
        { kind: "cmp", v: 50 },
        { kind: "raw", v: 50 },
        { kind: "ghost", v: 20 },
      ],
      200,
      100,
      1,
    );
    expect(px).toEqual([
      { kind: "cmp", bottom: 0, h: 25 },
      { kind: "raw", bottom: 26, h: 24 },
      { kind: "ghost", bottom: 50, h: 10 },
    ]);
    const tiny = stackPx(
      [
        { kind: "cmp", v: 1 },
        { kind: "raw", v: 1 },
      ],
      1000,
      100,
      1,
    );
    expect(tiny).toEqual([
      { kind: "cmp", bottom: 0, h: 1 },
      { kind: "raw", bottom: 1, h: 1 },
    ]);
  });
});

describe("纵轴", () => {
  it("线性、从 0 开始、3–4 个刻度，顶端不小于最大值", () => {
    for (const v of [3 * KB, 700 * KB, 12 * MB, 380 * MB, 0.95 * GB, 1.4 * GB, 7.3 * GB]) {
      const a = axisTicks(v, "bytes");
      expect(a.ticks[0]).toBe(0);
      expect(a.ticks.length).toBeGreaterThanOrEqual(3);
      expect(a.ticks.length).toBeLessThanOrEqual(4);
      expect(a.max).toBeGreaterThanOrEqual(v);
      const step = a.ticks[1] - a.ticks[0];
      a.ticks.forEach((t, i) => expect(t).toBeCloseTo(i * step));
    }
  });

  it("一根轴一个单位；不写「1000 MB」，换成 GB", () => {
    const a = axisTicks(900 * MB, "bytes");
    expect(a.unit).toBe("GB");
    expect(a.ticks.map((v) => tickLabel(v, a))).toEqual(["0", "0.5 GB", "1 GB"]);
    const b = axisTicks(380 * MB, "bytes");
    expect(b.unit).toBe("MB");
    expect(b.ticks.map((v) => tickLabel(v, b))).toEqual(["0", "200 MB", "400 MB"]);
    for (const v of [600 * MB, 800 * MB, 850 * MB]) {
      const c = axisTicks(v, "bytes");
      for (const t of c.ticks) expect(tickLabel(t, c)).not.toMatch(/^1\d{3} MB$/);
    }
  });

  it("刻度最多两位小数；帧数用千分位", () => {
    const a = axisTicks(0.6 * GB, "bytes");
    for (const t of a.ticks) expect(tickLabel(t, a)).not.toMatch(/\.\d{3}/);
    const f = axisTicks(3200, "frames");
    expect(f.unit).toBe("");
    expect(f.ticks.map((v) => tickLabel(v, f))).toEqual(["0", "2,000", "4,000"]);
  });
});

describe("状态带", () => {
  it("已压缩 | 原图；没记录的日子跟着前一段；预览时分出将压缩", () => {
    const days = history(40, 31);
    days.splice(5, 1); // 中间缺一天
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: POLICY, rawPerFrame: 300 * KB, range: "all", recordedDays: 40 });
    const runs = laneRuns(cols, false);
    expect(runs.map((r) => [r.state, r.days])).toEqual([
      ["compressed", 9],
      ["raw", 31],
    ]);
    const pv = laneRuns(cols, true);
    expect(pv.map((r) => [r.state, r.days])).toEqual([
      ["compressed", 9],
      ["compress", 1],
      ["raw", 30],
    ]);
    expect(pv[1].frames).toBe(100);
  });

  it("占位格不进状态带", () => {
    const days = [day(addDays(TODAY, -2), 10, KB), day(TODAY, 5, KB)];
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: KB, range: "all", recordedDays: 3 });
    const runs = laneRuns(cols, false);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ state: "raw", from: 0, to: 2, days: 3 });
  });
});

describe("刻度线标签", () => {
  it("默认贴线左边；左边放不下换右边", () => {
    const p = placeMarks([{ x: 500, w: 100 }], 40, 1000);
    expect(p[0]).toEqual({ left: 394, side: "l" });
    const q = placeMarks([{ x: 80, w: 100 }], 40, 1000);
    expect(q[0]).toEqual({ left: 86, side: "r" });
  });

  it("两条线挨着：后一条的标签撞上前一条的就换到右边", () => {
    const p = placeMarks(
      [
        { x: 600, w: 120 },
        { x: 640, w: 120 },
      ],
      40,
      1000,
      6,
      12,
      [600, 640],
    );
    expect(p[0].side).toBe("l");
    expect(p[1].side).toBe("r");
    expect(p[1].left).toBeGreaterThanOrEqual(646);
  });

  it("图外的（x = null）从最左找空处，不压线、不压别的标签", () => {
    const p = placeMarks(
      [
        { x: 60, w: 100 },
        { x: null, w: 80 },
      ],
      40,
      1000,
      6,
      12,
      [60],
    );
    expect(p[0]).toEqual({ left: 66, side: "r" });
    expect(p[1].side).toBe("edge");
    expect(p[1].left).toBeGreaterThanOrEqual(66 + 100 + 12);
  });
});

describe("横轴与文字", () => {
  it("月份刻度落在含 1 号的那一格（每周一根时也算）", () => {
    const days = [day("2026-09-25", 1, KB), day(TODAY, 1, KB)];
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: KB, range: "all", recordedDays: 56 });
    expect(monthStarts(cols).map(([, k]) => k)).toEqual(["2026-10-01", "2026-11-01"]);
    expect(monthStarts(weekly(cols)).map(([, k]) => k)).toEqual(["2026-10-01", "2026-11-01"]);
  });

  it("天数按年 / 按天；日期格式", () => {
    expect(ageParts(30)).toEqual({ n: 30, unit: "day" });
    expect(ageParts(365)).toEqual({ n: 1, unit: "year" });
    expect(ageParts(730)).toEqual({ n: 2, unit: "year" });
    expect(ymd("2026-04-20")).toBe("2026/4/20");
    expect(md("2026-04-20", TODAY)).toBe("4/20");
    expect(md("2025-12-31", TODAY)).toBe("2025/12/31");
  });

  it("上次维护的时间：今天 / 昨天 + 时分，今年 M/D 时分，更早只写日期", () => {
    const at = (key: string, h: number, m: number) => {
      const [y, mo, d] = key.split("-").map(Number);
      return new Date(y, mo - 1, d, h, m).getTime();
    };
    expect(whenParts(at(TODAY, 3, 23), TODAY)).toEqual({ rel: "today", text: "03:23" });
    expect(whenParts(at("2026-11-18", 18, 26), TODAY)).toEqual({ rel: "yesterday", text: "18:26" });
    expect(whenParts(at("2026-11-16", 9, 5), TODAY)).toEqual({ rel: null, text: "11/16 09:05" });
    expect(whenParts(at("2025-11-16", 9, 5), TODAY)).toEqual({ rel: null, text: "2025/11/16" });
  });
});
