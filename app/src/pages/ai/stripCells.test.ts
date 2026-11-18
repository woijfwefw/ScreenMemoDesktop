/**
 * stripCells.ts（D03 §2.8）：3px 格、主导应用（按停留时长，全为 0 时按帧数）、COVER_MIN 空格、单格平滑、合并、-1 → 其他、
 * ghost（readRanges）、dim（spotlight 40%）、来源模式缩放后格宽仍 ≈3px、cellWinners 排名与 count、最多 15 个、snapToRecorded。
 */
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { CELL_W, buildCells, cellWinners, rawCells, snapToRecorded } = await import("./stripCells");
const { buildAxis } = await import("./timeAxis");
const { at, conv4Coverage, CONV4_WINDOW, CONV4_STARTED, coverageOf } = await import("./__fixtures__/coverageShape");

const MIN = 60_000;
/** 4 小时、1 分钟桶、带宽 120 → 一个日段 40 格，每格 6 分钟（6 个桶） */
const WINDOW = { start: at(11, 14, 10), end: at(11, 14, 14) };
const APPS = ["app.a", "app.b", "app.c"];

/** 每格（6 个桶）一个应用：-1 = 其他，null = 空（但两头留帧，日段铺满窗口） */
function coverageByCell(plan: (number | null)[], ms = 50_000) {
  const quads: [number, number, number, number][] = [];
  plan.forEach((app, cell) => {
    for (let b = cell * 6; b < cell * 6 + 6; b += 1) {
      if (app == null) continue;
      quads.push([b, app, 2, ms]);
    }
  });
  // 日段铺满窗口：第一个、最后一个桶有一帧（时长很短，不影响格的胜负）
  if (plan[0] == null) quads.unshift([0, 0, 1, 1000]);
  if (plan[plan.length - 1] == null) quads.push([239, 0, 1, 1000]);
  quads.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return coverageOf(WINDOW, MIN, APPS, quads);
}
const axisOf = (coverage: ReturnType<typeof coverageOf>, width = 120) => buildAxis(WINDOW, coverage, { width, weekStart: 1, now: null })!;
const fill = (n: number, app: number | null) => new Array<number | null>(n).fill(app);

describe("buildCells", () => {
  it("一个日段切成 round(w / 3) 格；同应用相邻合并成一个矩形；-1 → null（其他）", () => {
    const coverage = coverageByCell([...fill(20, 0), ...fill(10, 1), ...fill(10, -1)]);
    const axis = axisOf(coverage);
    expect(axis.pieces.map((p) => p.kind)).toEqual(["run"]);
    expect(rawCells(axis, coverage)[0].length).toBe(40);
    const cells = buildCells(axis, coverage);
    expect(cells.map((c) => c.app)).toEqual(["app.a", "app.b", null]);
    expect(cells[0].x).toBeCloseTo(0, 9);
    expect(cells[0].w).toBeCloseTo(60, 9);
    expect(cells[1].x).toBeCloseTo(60, 9);
    expect(cells[2].x + cells[2].w).toBeCloseTo(120, 9);
    for (const cell of cells) expect(cell).toMatchObject({ ghost: false, dim: false });
  });

  it("主导应用按停留时长（帧多但时长短的输）；时长全为 0 时按帧数", () => {
    const quads: [number, number, number, number][] = [];
    for (let b = 0; b < 240; b += 1) {
      quads.push([b, 0, 5, 10_000]); // 帧多、时长短
      quads.push([b, 1, 1, 50_000]);
    }
    const coverage = coverageOf(WINDOW, MIN, APPS, quads);
    expect(buildCells(axisOf(coverage), coverage).map((c) => c.app)).toEqual(["app.b"]);
    const noMs = coverageOf(WINDOW, MIN, APPS, quads.map(([b, a, f]) => [b, a, f, 0]));
    expect(buildCells(axisOf(noMs), noMs).map((c) => c.app)).toEqual(["app.a"]);
  });

  it("COVER_MIN：格里的时长 < max(30 秒, 15% 格时长) 是空格（画底轨，不出矩形）", () => {
    // 每格 6 分钟：门槛 54 秒。第 2 格 6 个桶共 48 秒 → 空格；第 3 格 6 × 10 秒 = 60 秒 → 有格
    const quads: [number, number, number, number][] = [];
    for (let b = 0; b < 6; b += 1) quads.push([b, 0, 2, 50_000]);
    for (let b = 6; b < 12; b += 1) quads.push([b, 1, 1, 8_000]);
    for (let b = 12; b < 18; b += 1) quads.push([b, 2, 1, 10_000]);
    for (let b = 18; b < 240; b += 1) quads.push([b, 0, 2, 50_000]);
    const coverage = coverageOf(WINDOW, MIN, APPS, quads);
    const cells = buildCells(axisOf(coverage), coverage);
    expect(cells.map((c) => c.app)).toEqual(["app.a", "app.c", "app.a"]);
    expect(cells[0].w).toBeCloseTo(3, 9);
    // 中间空了一格：第二个矩形从第 3 格开始
    expect(cells[1].x).toBeCloseTo(6, 9);
  });

  it("单格平滑：夹在两侧同应用之间的单格并入两侧；两格的不并；条形码 A B A B A → 全 A", () => {
    const one = coverageByCell([...fill(10, 0), 1, ...fill(29, 0)]);
    expect(buildCells(axisOf(one), one).map((c) => c.app)).toEqual(["app.a"]);
    const two = coverageByCell([...fill(10, 0), 1, 1, ...fill(28, 0)]);
    expect(buildCells(axisOf(two), two).map((c) => c.app)).toEqual(["app.a", "app.b", "app.a"]);
    const zebra = coverageByCell([0, 1, 0, 1, 0, 1, 0, ...fill(33, 0)]);
    expect(buildCells(axisOf(zebra), zebra).map((c) => c.app)).toEqual(["app.a"]);
    // 空格隔开的不平滑
    const gap = coverageByCell([...fill(10, 0), null, 1, null, ...fill(27, 0)]);
    expect(buildCells(axisOf(gap), gap).map((c) => c.app)).toEqual(["app.a", "app.b", "app.a"]);
  });

  it("ghost：格里落在 readRanges 外的时长过半；readRanges 为空 = 全部 ghost（运行中一开始），null = 全部读到", () => {
    const coverage = coverageByCell(fill(40, 0));
    const axis = axisOf(coverage);
    const half = { start: at(11, 14, 12), end: WINDOW.end };
    const cells = buildCells(axis, coverage, { readRanges: [half] });
    expect(cells.map((c) => [c.ghost, Math.round(c.w)])).toEqual([
      [true, 60],
      [false, 60],
    ]);
    expect(buildCells(axis, coverage, { readRanges: [] }).every((c) => c.ghost)).toBe(true);
    expect(buildCells(axis, coverage, { readRanges: null }).some((c) => c.ghost)).toBe(false);
    // ghost 格保留应用（颜色在读到后换上，调色板不变）
    expect(buildCells(axis, coverage, { readRanges: [] })[0].app).toBe("app.a");
  });

  it("dim：和聚光区间重叠 < 40% 的格", () => {
    const coverage = coverageByCell(fill(40, 0));
    const axis = axisOf(coverage);
    // 12:00–12:30 = 第 20–24 格；第 25 格（12:30–12:36）重叠 0
    const cells = buildCells(axis, coverage, { spotlight: [{ start: at(11, 14, 12), end: at(11, 14, 12, 30) }] });
    expect(cells.map((c) => [c.dim, Math.round(c.x), Math.round(c.w)])).toEqual([
      [true, 0, 60],
      [false, 60, 15],
      [true, 75, 45],
    ]);
    // 只重叠 2 分钟（33%）的格算 dim，重叠 3 分钟（50%）的不算
    expect(buildCells(axis, coverage, { spotlight: [{ start: at(11, 14, 12, 4), end: at(11, 14, 12, 9) }] }).filter((c) => !c.dim).map((c) => Math.round(c.x))).toEqual([63]);
  });

  it("来源模式缩放：格宽在屏幕上仍 ≈3px，坐标是屏幕坐标，屏幕外的不给", () => {
    const coverage = coverageByCell([0, 1, 2, -1, ...fill(36, 0)]);
    const axis = axisOf(coverage);
    const raw = rawCells(axis, coverage, { view: { x0: 30, k: 4 } })[0];
    for (const cell of raw) expect(cell.w).toBeCloseTo(CELL_W, 6);
    expect(raw.length).toBe(40);
    expect(raw[0].x).toBeGreaterThanOrEqual(-CELL_W);
    expect(raw[raw.length - 1].x).toBeLessThan(120);
    const zoomed = buildCells(axis, coverage, { view: { x0: 0, k: 8 } });
    // 前 4 格（每格 6 分钟）放大 8 倍后各约 24px，切成 3px 的格：颜色不再被平滑掉
    expect(zoomed.slice(0, 4).map((c) => c.app)).toEqual(["app.a", "app.b", "app.c", null]);
    expect(zoomed[0].w).toBeCloseTo(24, 6);
    expect(zoomed[zoomed.length - 1].x + zoomed[zoomed.length - 1].w).toBeLessThanOrEqual(120 + CELL_W);
  });
});

describe("cellWinners", () => {
  it("至少赢下一格的应用，按窗口里的帧数降序，count = 帧数；其他（null）不算", () => {
    const coverage = coverageByCell([...fill(20, 0), ...fill(10, 1), ...fill(10, -1)]);
    const cells = buildCells(axisOf(coverage), coverage);
    // app.a 20 格 × 6 桶 × 2 帧；app.b 10 × 6 × 2；app.c 一格都没赢
    expect(cellWinners(cells, coverage)).toEqual([
      { appId: "app.a", count: 240 },
      { appId: "app.b", count: 120 },
    ]);
  });

  it("最多 15 个", () => {
    const apps = Array.from({ length: 20 }, (_, i) => `app.${String(i).padStart(2, "0")}`);
    const quads: [number, number, number, number][] = [];
    for (let b = 0; b < 240; b += 1) quads.push([b, Math.floor(b / 12), 1 + Math.floor(b / 12), 50_000]);
    const coverage = coverageOf(WINDOW, MIN, apps, quads);
    const cells = buildCells(axisOf(coverage, 600), coverage);
    expect(new Set(cells.map((c) => c.app)).size).toBe(20);
    const winners = cellWinners(cells, coverage);
    expect(winners.length).toBe(15);
    expect(winners[0].appId).toBe("app.19");
    expect(winners.map((w) => w.count)).toEqual([...winners.map((w) => w.count)].sort((a, b) => b - a));
  });

  it("调色板只吃完成态格子：运行中（ghost）、来源缩放的格子给出的名单可能不同，所以容器一律用 buildCells(axis, coverage)", () => {
    const coverage = conv4Coverage();
    const axis = buildAxis(CONV4_WINDOW, coverage, { width: 704, weekStart: 1, now: CONV4_STARTED })!;
    const done = cellWinners(buildCells(axis, coverage), coverage);
    expect(done.length).toBeGreaterThan(3);
    // 运行中：ghost 格保留应用 → 用完成态格子算的名单和全部 ghost 时一样
    expect(cellWinners(buildCells(axis, coverage, { readRanges: [] }), coverage)).toEqual(done);
    // 放大到 8 倍只看得到一小段：名单变短（不能拿它去配色）
    const zoomed = cellWinners(buildCells(axis, coverage, { view: { x0: 0, k: 8 } }), coverage);
    expect(zoomed.length).toBeLessThanOrEqual(done.length);
  });
});

describe("snapToRecorded", () => {
  it("落在有帧的桶里 → 那个桶的中点；空白处 → 最近的有帧的桶的中点；没有帧 → null", () => {
    const coverage = coverageOf(WINDOW, MIN, APPS, [
      [10, 0, 1, 30_000],
      [100, 1, 1, 30_000],
    ]);
    expect(snapToRecorded(coverage, at(11, 14, 10, 10, 20))).toBe(at(11, 14, 10, 10, 30));
    expect(snapToRecorded(coverage, at(11, 14, 10, 30))).toBe(at(11, 14, 10, 10, 30));
    expect(snapToRecorded(coverage, at(11, 14, 11, 30))).toBe(at(11, 14, 11, 40, 30));
    expect(snapToRecorded(coverage, at(11, 14, 13, 50))).toBe(at(11, 14, 11, 40, 30));
    expect(snapToRecorded(coverageOf(WINDOW, MIN, APPS, []), at(11, 14, 11))).toBeNull();
    expect(snapToRecorded(coverage, NaN)).toBeNull();
  });
});
