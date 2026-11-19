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
  chartKey,
  colAt,
  colGeom,
  colLeft,
  colTotal,
  dayEdge,
  daySlots,
  fitText,
  laneRuns,
  md,
  monthStarts,
  needsWeekly,
  placeMarks,
  rangeOptions,
  stackOf,
  stackPx,
  starsShown,
  textW,
  tickLabel,
  weekly,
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
  it("满 45 天才给 30 天，满 120 天才给 90 天；全部总在", () => {
    expect(rangeOptions(13)).toEqual(["all"]);
    expect(rangeOptions(31)).toEqual(["all"]);
    expect(rangeOptions(44)).toEqual(["all"]);
    expect(rangeOptions(45)).toEqual(["30", "all"]);
    expect(rangeOptions(119)).toEqual(["30", "all"]);
    expect(rangeOptions(120)).toEqual(["30", "90", "all"]);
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
  });

  it("有斜线的柱子不画压缩前的帽（帽只叠在没有斜线的柱子上）", () => {
    // 40 天前：一半已压缩、一半还是原图（下次维护压缩）
    const half = day(addDays(TODAY, -40), 100, 200 * KB, { compressedCount: 50, compressedBytes: 50 * 100 * KB });
    half.bytes = 50 * 100 * KB + 50 * 300 * KB;
    const days = [half, day(TODAY, 10, 300 * KB)];
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: POLICY, rawPerFrame: 300 * KB, range: "all", recordedDays: 41 });
    expect(cols[0].b.ghost).toBeGreaterThan(0);
    expect(cols[0].b.save).toBeGreaterThan(0);
    expect(stackOf(cols[0], "bytes", true).map((s) => s.kind)).toEqual(["cmp", "raw", "save"]);
  });

  it("单张目标体积影响预览估算（measuredTargetKb 传给 dayFates）", () => {
    const days = [...history(60, 50)];
    const a = buildCols({ days, frames: frames(days), today: TODAY, policy: POLICY, rawPerFrame: 300 * KB, range: "all", recordedDays: 60, measuredTargetKb: 240 });
    const b = buildCols({ days, frames: frames(days), today: TODAY, policy: { ...POLICY, compressTargetKb: 120 }, rawPerFrame: 300 * KB, range: "all", recordedDays: 60, measuredTargetKb: 240 });
    const save = (cols: typeof a) => cols.reduce((s, c) => s + c.compressSave, 0);
    expect(save(b)).toBeGreaterThan(save(a));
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

  it("大小按状态加：各段加起来 = 图例（已压缩的日子里留着的原图收藏记到原图段上）", () => {
    const days = history(60, 31).map((d, i) =>
      i < 29 ? { ...d, count: d.count + 2, bytes: d.bytes + 2 * 300 * KB, starredCount: 2, starredBytes: 2 * 300 * KB } : d,
    );
    const cols = buildCols({ days, frames: frames(days), today: TODAY, policy: null, rawPerFrame: 300 * KB, range: "all", recordedDays: 60 });
    const runs = laneRuns(cols, false);
    expect(runs.map((r) => r.state)).toEqual(["compressed", "raw"]);
    const legendCmp = cols.reduce((s, c) => s + c.compressedBytes, 0);
    const legendRaw = cols.reduce((s, c) => s + c.bytes - c.compressedBytes, 0);
    expect(runs[0].bytes).toBe(legendCmp);
    expect(runs[1].bytes).toBe(legendRaw);
    expect(runs[0].days + runs[1].days).toBe(60);
  });

  it("每周一根时段的边界按天数比例落在周柱子里：和刻度线同一个位置，天数不随宽度变", () => {
    const days = history(200, 30);
    const daily = buildCols({ days, frames: frames(days), today: TODAY, policy: POLICY, rawPerFrame: 300 * KB, range: "all", recordedDays: 200 });
    const runs = laneRuns(daily, false);
    expect(runs.map((r) => [r.state, r.days])).toEqual([
      ["compressed", 170],
      ["raw", 30],
    ]);
    const w = weekly(daily);
    const slots = daySlots(w);
    expect(slots).toHaveLength(200);
    const g = colGeom(w.length, 600, 1);
    // 压缩线在 30 天前那天的右边（RulerChart.lineX 的一周中间那支）
    const cut = slots[runs[0].to];
    expect(cut.k).toBeLessThan(cut.n - 1);
    const lineX = Math.round((cut.col + (cut.k + 1) / cut.n) * g.step) - Math.ceil(g.gap / 2);
    expect(dayEdge(cut, "r", g, 1)).toBe(lineX);
    expect(dayEdge(slots[runs[1].from], "l", g, 1)).toBe(lineX + 1);
    // 两头是柱子的边
    expect(dayEdge(slots[0], "l", g, 1)).toBe(colLeft(0, g));
    expect(dayEdge(slots[199], "r", g, 1)).toBe(colLeft(w.length - 1, g) + g.cw);
    // 每天一根时就是每格自己的边
    const dg = colGeom(daily.length, 1200, 1);
    expect(dayEdge(daySlots(daily)[5], "l", dg, 1)).toBe(colLeft(5, dg));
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

  it("状态带的字放不下就换短的：完整 → 去掉大小 → 只剩状态 → 不写（不截成「原…」）", () => {
    const v = ["原图 · 31 天 · 12.25 GB", "原图 · 31 天", "原图"];
    expect(fitText(v, 400)).toBe(v[0]);
    expect(fitText(v, textW(v[1]))).toBe(v[1]);
    expect(fitText(v, textW(v[2]) + 1)).toBe(v[2]);
    // 校准过的估算：最常见的原图段（约 145px 可用）放得下带大小的完整说法
    expect(textW("原图 · 32 天 · 12.25 GB")).toBeLessThanOrEqual(145);
    expect(fitText(v, textW(v[2]) - 1)).toBeNull();
  });
});

describe("像素星", () => {
  const cols = (n: number, starred: number) =>
    buildCols({
      days: Array.from({ length: n }, (_, i) =>
        day(addDays(TODAY, i - n + 1), 10, KB, i < starred ? { starredCount: 1, starredBytes: KB } : {}),
      ),
      frames: frames([]),
      today: TODAY,
      policy: null,
      rawPerFrame: KB,
      range: "all",
      recordedDays: n,
    });
  it("只在每天一根、柱子够宽、而且稀少（≤ 5 个或 ≤ 10%）时画", () => {
    expect(starsShown(cols(30, 5), false, true)).toBe(true);
    expect(starsShown(cols(30, 6), false, true)).toBe(false);
    expect(starsShown(cols(100, 10), false, true)).toBe(true);
    expect(starsShown(cols(100, 11), false, true)).toBe(false);
    expect(starsShown(cols(30, 1), true, true)).toBe(false); // 每周一根：每周都有收藏，成了一排珊瑚点
    expect(starsShown(cols(30, 1), false, false)).toBe(false); // 柱子太窄
  });
});

describe("键盘", () => {
  it("←/→/Home/End 换格，Enter 打开，Esc 关掉提示（没有提示时不拦）", () => {
    expect(chartKey("ArrowLeft", null, null, 9)).toEqual({ kind: "move", i: 8 });
    expect(chartKey("ArrowLeft", 0, null, 9)).toEqual({ kind: "move", i: 0 });
    expect(chartKey("ArrowRight", 9, null, 9)).toEqual({ kind: "move", i: 9 });
    expect(chartKey("ArrowRight", null, 3, 9)).toEqual({ kind: "move", i: 4 });
    expect(chartKey("Home", 5, null, 9)).toEqual({ kind: "move", i: 0 });
    expect(chartKey("End", 5, null, 9)).toEqual({ kind: "move", i: 9 });
    expect(chartKey("Enter", 5, null, 9)).toEqual({ kind: "open", i: 5 });
    expect(chartKey("Escape", 5, null, 9)).toEqual({ kind: "close" });
    expect(chartKey("Escape", null, 2, 9)).toEqual({ kind: "close" });
    expect(chartKey("Escape", null, null, 9)).toBeNull();
    expect(chartKey("a", 5, null, 9)).toBeNull();
    expect(chartKey("ArrowLeft", null, null, -1)).toBeNull();
  });
});
