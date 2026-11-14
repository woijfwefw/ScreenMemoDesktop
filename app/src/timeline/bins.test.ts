import { describe, expect, it } from "vitest";
import type { FrameRow } from "../types";
import {
  BIN_COUNT,
  BORROW,
  anchorBins,
  SEG_GHOST,
  SEG_OTHER,
  barLayout,
  barPx,
  binIndexOf,
  binRange,
  computeBins,
  dayEndMs,
  dayStartMs,
  hourCounts,
  hourOf,
  hourStartMs,
  mergeBins,
  rankApps,
  stackBin,
  tipRows,
  type Bin,
  type StackSeg,
} from "./bins";

const DAY = "2026-11-10";
const at = (h: number, m: number, s = 0, day = DAY) => {
  const [y, mo, d] = day.split("-").map(Number);
  return new Date(y, mo - 1, d, h, m, s).getTime();
};
let nextId = 1;
const frame = (capturedAt: number, appId: string | null): FrameRow => ({
  id: nextId++,
  capturedAt,
  absPath: "",
  appId,
  ocrText: null,
  deviceId: "dev",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1000,
});

describe("dayStartMs / dayEndMs / hourOf", () => {
  it("是本地午夜", () => {
    const s = dayStartMs(DAY);
    const d = new Date(s);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 10, 10, 0, 0]);
    expect(new Date(dayEndMs(s)).getDate()).toBe(11);
    expect(new Date(dayEndMs(s)).getHours()).toBe(0);
  });
  it("hourOf 取本地小时", () => {
    expect(hourOf(at(14, 32, 6))).toBe(14);
    expect(hourOf(at(0, 0))).toBe(0);
    expect(hourOf(at(23, 59, 59))).toBe(23);
  });
  it("hourStartMs 按钟面取整点", () => {
    const s = dayStartMs(DAY);
    expect(hourStartMs(s, 14)).toBe(at(14, 0));
    expect(hourStartMs(s, 24)).toBe(dayEndMs(s));
  });
});

describe("binIndexOf / binRange", () => {
  it("10 分钟一格", () => {
    expect(binIndexOf(at(0, 0))).toBe(0);
    expect(binIndexOf(at(0, 9, 59))).toBe(0);
    expect(binIndexOf(at(0, 10))).toBe(1);
    expect(binIndexOf(at(14, 20))).toBe(86);
    expect(binIndexOf(at(23, 59, 59))).toBe(143);
  });
  it("格子文字", () => {
    expect(binRange(86)).toEqual({ hour: 14, minute: 20, from: "14:20", to: "14:30" });
    expect(binRange(89)).toMatchObject({ from: "14:50", to: "15:00" });
    expect(binRange(143)).toMatchObject({ hour: 23, minute: 50, from: "23:50", to: "24:00" });
  });
});

describe("computeBins", () => {
  const start = dayStartMs(DAY);

  it("永远 144 格，空列表全 0", () => {
    const bins = computeBins([], start);
    expect(bins).toHaveLength(BIN_COUNT);
    expect(bins.every((b) => b.count === 0 && b.apps.length === 0)).toBe(true);
  });

  it("计数 + 每个应用的帧数（降序，未知应用不在 apps 里）", () => {
    const frames = [
      frame(at(14, 21), "code"),
      frame(at(14, 22), "wechat"),
      frame(at(14, 25), "code"),
      frame(at(14, 29, 59), null),
      frame(at(9, 14), "mail"),
    ];
    const bins = computeBins(frames, start);
    expect(bins[86]).toEqual({
      count: 4,
      apps: [
        { appId: "code", count: 2 },
        { appId: "wechat", count: 1 },
      ],
    });
    expect(bins[55]).toEqual({ count: 1, apps: [{ appId: "mail", count: 1 }] });
    expect(bins.reduce((a, b) => a + b.count, 0)).toBe(5);
  });

  it("并列时先出现的应用排在前面；只有未知应用时 apps 为空", () => {
    const bins = computeBins(
      [frame(at(10, 0), "b"), frame(at(10, 1), "a"), frame(at(10, 2), "a"), frame(at(10, 3), "b"), frame(at(11, 0), null)],
      start,
    );
    expect(bins[60].apps.map((a) => a.appId)).toEqual(["b", "a"]);
    expect(bins[66]).toEqual({ count: 1, apps: [] });
  });

  it("忽略不属于这一天的帧", () => {
    const bins = computeBins(
      [frame(at(23, 59, 0, "2026-11-09"), "x"), frame(at(0, 0, 0, "2026-11-11"), "x"), frame(at(0, 0), "y")],
      start,
    );
    expect(bins.reduce((a, b) => a + b.count, 0)).toBe(1);
    expect(bins[0]).toEqual({ count: 1, apps: [{ appId: "y", count: 1 }] });
  });

  it("hourCounts 折成 24 小时", () => {
    const bins = computeBins([frame(at(14, 1), "a"), frame(at(14, 59), "a"), frame(at(15, 0), "a")], start);
    const hours = hourCounts(bins);
    expect(hours).toHaveLength(24);
    expect(hours[14]).toBe(2);
    expect(hours[15]).toBe(1);
  });
});

describe("rankApps", () => {
  it("按帧数降序，忽略未知应用", () => {
    const r = rankApps([frame(1, "a"), frame(2, "b"), frame(3, "b"), frame(4, null), frame(5, "c"), frame(6, "b")]);
    expect(r).toEqual([
      { appId: "b", count: 3 },
      { appId: "a", count: 1 },
      { appId: "c", count: 1 },
    ]);
  });
});

/** 直接造一格：apps 降序，unknown = 未知应用的帧数 */
const bin = (apps: Record<string, number>, unknown = 0): Bin => {
  const list = Object.entries(apps)
    .map(([appId, count]) => ({ appId, count }))
    .sort((a, b) => b.count - a.count);
  const count = list.reduce((a, x) => a + x.count, 0) + unknown;
  return { count, apps: list };
};
const EMPTY = bin({});
/** 段高 + 段间空隙 */
const total = (segs: StackSeg[], gap: number) => segs.reduce((a, s) => a + s.px, 0) + gap * Math.max(0, segs.length - 1);

describe("barPx / barLayout", () => {
  it("柱高按 √ 压缩并取整到设备像素", () => {
    expect(barPx(0, 10, 1)).toBe(0);
    expect(barPx(10, 10, 1)).toBe(26);
    expect(barPx(10, 10, 1.25)).toBe(33); // 32.5 → 33
    expect(barPx(1, 100, 1)).toBe(Math.round(4 + 0.1 * 22));
    expect(Number.isInteger(barPx(3, 7, 1.25))).toBe(true);
  });
  it("柱子同宽、整像素、居中于格子且互不重叠", () => {
    for (const width of [960, 1227, 1452.5, 2000]) {
      const { x, w } = barLayout(width);
      expect(x).toHaveLength(BIN_COUNT);
      expect(Number.isInteger(w) && w >= 2).toBe(true);
      expect(x.every(Number.isInteger)).toBe(true);
      for (let i = 1; i < x.length; i++) expect(x[i]).toBeGreaterThanOrEqual(x[i - 1] + w);
      expect(x[0]).toBeGreaterThanOrEqual(0);
      expect(x[BIN_COUNT - 1] + w).toBeLessThanOrEqual(Math.ceil(width));
    }
  });
});

describe("mergeBins", () => {
  it("帧数相加，应用帧数相加后降序", () => {
    const m = mergeBins([bin({ a: 2, b: 1 }, 1), bin({ b: 4 }), bin({})]);
    expect(m).toEqual({
      count: 8,
      apps: [
        { appId: "b", count: 5 },
        { appId: "a", count: 2 },
      ],
    });
    expect(mergeBins([])).toEqual({ count: 0, apps: [] });
  });
});

describe("stackBin", () => {
  const o = { height: 30, gap: 1, min: 2 };
  const keys = (segs: StackSeg[]) => segs.map((s) => s.key);

  it("空格子没有段", () => {
    expect(stackBin(EMPTY, EMPTY, ["a"], o)).toEqual([]);
  });

  it("着色应用按调色板顺序自下而上，其余（含未知应用）并成「其他」放最上；n = 每段代表的帧数", () => {
    const b = bin({ a: 10, b: 20, x: 5 }, 5);
    const segs = stackBin(b, b, ["b", "a"], o);
    expect(keys(segs)).toEqual(["b", "a", SEG_OTHER]);
    expect(total(segs, 1)).toBe(30);
    // 40 帧分 28 像素：b 20 → 14，a 10 → 7，其他 10 → 7
    expect(segs).toEqual([
      { key: "b", px: 14, n: 20 },
      { key: "a", px: 7, n: 10 },
      { key: SEG_OTHER, px: 7, n: 10 },
    ]);
  });

  it("没有着色应用时整根是「其他」；没有空隙参数时段高之和 = 柱高", () => {
    const b = bin({ x: 3 }, 1);
    expect(stackBin(b, b, [], o)).toEqual([{ key: SEG_OTHER, px: 30, n: 4 }]);
    const c = bin({ a: 1, b: 2, c: 3 });
    const segs = stackBin(c, c, ["a", "b", "c"], { height: 17, gap: 0, min: 1 });
    expect(total(segs, 0)).toBe(17);
  });

  it("不到 min 像素的碎段向大段借像素补到 min：几帧的应用也画成自己的一小截（a 100 · b 1 · c 60）", () => {
    const b = bin({ a: 100, b: 1, c: 60 });
    const segs = stackBin(b, b, ["a", "b", "c"], o);
    // 28 像素按帧数是 17 / 1 / 10：b 补到 2，借的 1 像素从超出 min 的部分匀出来
    expect(segs).toEqual([
      { key: "a", px: 16, n: 100 },
      { key: "b", px: 2, n: 1 },
      { key: "c", px: 10, n: 60 },
    ]);
    expect(total(segs, 1)).toBe(30);
  });

  it("要借的超过可用高度的 BORROW：帧数最少的着色段并进「其他」（并列时并排在后面的），不拿邻居的颜色冒名", () => {
    const b = bin({ a: 100, b: 1, c: 1, d: 1 });
    const segs = stackBin(b, b, ["a", "b", "c", "d"], { height: 12, gap: 1, min: 2 });
    expect(segs).toEqual([
      { key: "a", px: 9, n: 100 },
      { key: SEG_OTHER, px: 2, n: 3 },
    ]);
    expect(BORROW).toBe(0.25);
    // 高一点的柱子：借得起的先画（b），借不起的才并进「其他」
    expect(keys(stackBin(b, b, ["a", "b", "c", "d"], { height: 33, gap: 2, min: 3 }))).toEqual(["a", "b", SEG_OTHER]);
    // 小段没那么悬殊：都借得起，四个应用都画出来
    const e = bin({ a: 20, b: 2, c: 2, d: 2 });
    const segs2 = stackBin(e, e, ["a", "b", "c", "d"], { height: 33, gap: 2, min: 3 });
    expect(segs2.map((x) => [x.key, x.px])).toEqual([["a", 18], ["b", 3], ["c", 3], ["d", 3]]);
  });

  it("「其他」再少也至少 min 像素", () => {
    const b = bin({ a: 300 }, 1);
    expect(stackBin(b, b, ["a"], o)).toEqual([
      { key: "a", px: 27, n: 300 },
      { key: SEG_OTHER, px: 2, n: 1 },
    ]);
  });

  it("矮柱子放不下几段：帧数少的着色段先并进「其他」；只放得下一段时整根用帧数最多的那一组", () => {
    const b = bin({ a: 3, b: 2, c: 1 });
    const segs = stackBin(b, b, ["a", "b", "c"], { height: 5, gap: 1, min: 2 });
    expect(keys(segs)).toEqual(["a", SEG_OTHER]);
    expect(segs.map((s) => s.n)).toEqual([3, 3]);
    expect(total(segs, 1)).toBe(5);
    expect(stackBin(b, b, ["a", "b", "c"], { height: 4, gap: 1, min: 2 })).toEqual([{ key: "a", px: 4, n: 6 }]);
    // 「其他」那一组最多时整根是灰的
    const g = bin({ a: 2, x: 3 });
    expect(stackBin(g, g, ["a"], { height: 4, gap: 1, min: 2 })).toEqual([{ key: SEG_OTHER, px: 4, n: 5 }]);
  });

  it("筛选：命中部分从基线长起，未命中的幽灵段在最顶上", () => {
    const all = bin({ a: 10, b: 30 });
    const hit = bin({ a: 10 });
    const segs = stackBin(all, hit, ["b", "a"], o);
    expect(keys(segs)).toEqual(["a", SEG_GHOST]);
    expect(total(segs, 1)).toBe(30);
    expect(segs[0].px).toBe(Math.round((29 * 10) / 40));
    expect(segs[1].n).toBe(30);
  });

  it("筛选命中再少也至少 min 像素，不被幽灵段吞掉", () => {
    const all = bin({ a: 1, b: 400 });
    const hit = bin({ a: 1 });
    expect(stackBin(all, hit, ["b", "a"], o)).toEqual([
      { key: "a", px: 2, n: 1 },
      { key: SEG_GHOST, px: 27, n: 400 },
    ]);
  });

  it("筛选没命中：整根幽灵；未着色的应用命中：命中段是「其他」", () => {
    const all = bin({ a: 4, x: 4 });
    expect(stackBin(all, EMPTY, ["a"], o)).toEqual([{ key: SEG_GHOST, px: 30, n: 8 }]);
    expect(keys(stackBin(all, bin({ x: 4 }), ["a"], o))).toEqual([SEG_OTHER, SEG_GHOST]);
  });

  it("任意输入：段高为正整数、多段时每段 ≥ min，段高 + 空隙 = 柱高，命中段帧数之和 = 命中帧数，着色段按调色板顺序", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const order = ["app3", "app0", "app5", "app1"];
    for (let k = 0; k < 600; k++) {
      const apps: Record<string, number> = {};
      const n = 1 + Math.floor(rnd() * 7);
      for (let j = 0; j < n; j++) apps[`app${j}`] = 1 + Math.floor(rnd() * 40);
      const all = bin(apps, Math.floor(rnd() * 5));
      const hit = rnd() < 0.5 ? all : bin({ app0: apps.app0 });
      const height = 3 + Math.floor(rnd() * 40);
      const opts = { height, gap: rnd() < 0.5 ? 1 : 2, min: 1 + Math.floor(rnd() * 3) };
      const segs = stackBin(all, hit, order, opts);
      expect(segs.length).toBeGreaterThan(0);
      expect(segs.every((s) => Number.isInteger(s.px) && s.px > 0)).toBe(true);
      expect(total(segs, opts.gap)).toBe(height);
      const hitSegs = segs.filter((s) => s.key !== SEG_GHOST);
      if (hitSegs.length > 1) expect(hitSegs.every((s) => s.px >= opts.min)).toBe(true);
      if (hitSegs.length) expect(hitSegs.reduce((a, s) => a + s.n, 0)).toBe(hit.count);
      const drawn = hitSegs.map((s) => s.key).filter((key) => key !== SEG_OTHER);
      expect(drawn).toEqual(order.filter((id) => drawn.includes(id)));
    }
  });
});

describe("anchorBins / keep", () => {
  it("每个应用的锚 = 它占比最高的那一格（同样高取帧数多的）；不在调色板里的应用没有锚", () => {
    const bins = [bin({ a: 10, b: 1 }), bin({ a: 2, b: 2 }), bin({}), bin({ a: 4, b: 4, x: 9 }), bin({ b: 1, a: 1 })];
    const m = anchorBins(bins, ["a", "b"]);
    expect([...m.entries()].map(([i, s]) => [i, [...s].sort()])).toEqual([
      [0, ["a"]],
      [1, ["b"]],
    ]);
    expect(anchorBins(bins, [])).toEqual(new Map());
  });

  it("要并碎段时先并不以这一格为锚的（帧数一样也是）；锚应用借得起就留下自己的颜色", () => {
    const b = bin({ a: 100, b: 1, c: 1, d: 1 });
    const o2 = { height: 33, gap: 2, min: 3 };
    expect(stackBin(b, b, ["a", "b", "c", "d"], o2).map((x) => x.key)).toEqual(["a", "b", SEG_OTHER]);
    expect(stackBin(b, b, ["a", "b", "c", "d"], { ...o2, keep: new Set(["d"]) }).map((x) => x.key)).toEqual(["a", "d", SEG_OTHER]);
    // 锚应用帧数比别人少也先留它：别人并进「其他」
    const e = bin({ a: 60, b: 3, c: 1 });
    const o3 = { height: 12, gap: 2, min: 3 };
    expect(stackBin(e, e, ["a", "b", "c"], o3).map((x) => x.key)).toEqual(["a", SEG_OTHER]);
    expect(stackBin(e, e, ["a", "b", "c"], { ...o3, keep: new Set(["c"]) }).map((x) => x.key)).toEqual(["a", SEG_OTHER]);
  });
});

describe("tipRows", () => {
  it("和柱子一致：每个着色应用（调色板顺序，画成独立色段的 drawn）+「其他」（未着色的应用，列出名字）", () => {
    const b = bin({ chrome: 7, claude: 19, electron: 13, qq: 7, wechat: 8, explorer: 4, codex: 1 }, 1);
    const order = ["chrome", "claude", "electron", "qq", "wechat"];
    const segs = stackBin(b, b, order, { height: 33, gap: 2, min: 3 });
    const r = tipRows(b, order, segs);
    expect(r.rows.filter((x) => x.drawn).map((x) => x.appId)).toEqual(segs.filter((s) => s.key !== SEG_OTHER).map((s) => s.key));
    expect(r.rows.map((x) => x.appId)).toEqual(order);
    expect(r.rows.find((x) => x.appId === "chrome")?.n).toBe(7);
    expect(r.restApps.map((a) => a.appId)).toEqual(expect.arrayContaining(["explorer", "codex"]));
    expect(r.restDrawn).toBe(true);
    // 行里的帧数 + 其他 = 命中帧数；「其他」= 柱子里灰色那段代表的帧数
    expect(r.rows.reduce((a, x) => a + x.n, 0) + r.rest).toBe(b.count);
    expect(r.rest + r.rows.filter((x) => !x.drawn).reduce((a, x) => a + x.n, 0)).toBe(segs.find((s) => s.key === SEG_OTHER)!.n);
  });

  it("碎段并进了「其他」：那个应用照样单列（自己的颜色、空心色键 drawn = false），不算进「其他」那行", () => {
    const b = bin({ a: 100, b: 1, c: 1, d: 1 }, 2);
    const segs = stackBin(b, b, ["a", "b", "c", "d"], { height: 12, gap: 1, min: 2 });
    expect(segs.map((x) => x.key)).toEqual(["a", SEG_OTHER]);
    const r = tipRows(b, ["a", "b", "c", "d"], segs);
    expect(r.rows).toEqual([
      { appId: "a", n: 100, drawn: true },
      { appId: "b", n: 1, drawn: false },
      { appId: "c", n: 1, drawn: false },
      { appId: "d", n: 1, drawn: false },
    ]);
    // 「其他」那行只剩未着色 / 未知应用的帧；灰色那段 = 它们 + 没画出来的应用
    expect(r.rest).toBe(2);
    expect(r.restApps).toEqual([]);
    expect(r.restDrawn).toBe(true);
    expect(segs[1].n).toBe(r.rest + 3);
  });

  it("矮柱子整根用了某个应用的颜色：「其他」那行没有灰色段（restDrawn = false）", () => {
    const b = bin({ a: 3, x: 1 });
    const segs = stackBin(b, b, ["a"], { height: 4, gap: 1, min: 2 });
    expect(segs).toEqual([{ key: "a", px: 4, n: 4 }]);
    const r = tipRows(b, ["a"], segs);
    expect(r.rows).toEqual([{ appId: "a", n: 3, drawn: true }]);
    expect(r.rest).toBe(1);
    expect(r.restDrawn).toBe(false);
  });

  it("不给段（键盘按小时汇总）：每个着色应用都列，「其他」照常有色键", () => {
    const b = bin({ a: 1, b: 9, z: 2 }, 3);
    const r = tipRows(b, ["a", "b"], null);
    expect(r.rows).toEqual([
      { appId: "a", n: 1, drawn: true },
      { appId: "b", n: 9, drawn: true },
    ]);
    expect(r.rest).toBe(5);
    expect(r.restDrawn).toBe(true);
    expect(tipRows(bin({}, 5), ["a"], null)).toEqual({ rows: [], rest: 5, restApps: [], restDrawn: true });
  });
});
