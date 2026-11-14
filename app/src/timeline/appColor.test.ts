import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EMPTY_PALETTE,
  GRACE_MS,
  GREY_ICON,
  INK,
  INK_RGB,
  MIN_FRAMES,
  NO_ICON,
  RESERVED,
  SCRUB_A,
  SCRUB_BG,
  SCRUB_GHOST,
  SCRUB_OTHER,
  SCRUB_REST,
  SLOTS,
  SLOT_CVD,
  SLOT_DE,
  SLOT_NEAR,
  THEMES,
  assignView,
  buildPalette,
  chooseSlot,
  contrast,
  createRegistry,
  dayNumber,
  extractIcon,
  hueDeviation,
  hueDist,
  hungarian,
  oklch,
  pairDistance,
  parseRegistry,
  register,
  registerBatch,
  resolvePalette,
  serializeRegistry,
  type Entry,
  type IconInfo,
  type RankedApp,
  type Registry,
  type ResolveEnv,
  type ViewResult,
} from "./appColor";
import { barPx, stackBin, SEG_GHOST, SEG_OTHER, type Bin } from "./bins";

/* ---------------- 合成图标 ---------------- */

const S = 32;
type RGBA = [number, number, number, number];
const rgba = (hex: string, a = 255): RGBA => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
  a,
];
/** 32×32 RGBA，paint 返回 null = 透明 */
function icon(paint: (x: number, y: number) => RGBA | null): Uint8ClampedArray {
  const px = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) px.set(paint(x, y) ?? [0, 0, 0, 0], (y * S + x) * 4);
  return px;
}
const C = (S - 1) / 2;
const dist = (x: number, y: number) => Math.hypot(x - C, y - C);
const hueOf = (hex: string) => oklch(hex)[2];
const colorInfo = (info: IconInfo) => {
  if (info.kind !== "color") throw new Error(`expected color, got ${info.kind}`);
  return info.candidates;
};

/** 单色图标信息（不经过像素） */
const solid = (hex: string): IconInfo => {
  const [l, c, h] = oklch(hex);
  return { kind: "color", candidates: [{ l, c, h, share: 1, r: 0.6 }] };
};
const pick = (hex: string) => {
  const [l, c, h] = oklch(hex);
  return { l, c, h };
};

/** 用户机器上一天的典型应用（Chrome 四色、QQ 红围巾 + 黄脚、资源管理器黄文件夹 + 蓝条） */
const CHROME: IconInfo = {
  kind: "color",
  candidates: [
    { ...pick("#4285f4"), share: 0.26, r: 0.26 },
    { ...pick("#ea4335"), share: 0.28, r: 0.76 },
    { ...pick("#fbbc04"), share: 0.24, r: 0.73 },
  ],
};
const QQ: IconInfo = {
  kind: "color",
  candidates: [
    { ...pick("#e31d1c"), share: 0.76, r: 0.28 },
    { ...pick("#f7b500"), share: 0.24, r: 0.46 },
  ],
};
const INFO: Record<string, IconInfo> = {
  chrome: CHROME,
  claude: solid("#d97757"),
  electron: GREY_ICON,
  qq: QQ,
  telegram: solid("#2aabee"),
  wechat: solid("#07c160"),
  codex: GREY_ICON,
  noicon: NO_ICON,
};
const D0 = dayNumber(new Date(2026, 10, 10).getTime());
const day = (...ids: [string, number][]) => ids.map(([appId, count]) => ({ appId, count, info: INFO[appId] }));
const rank = (...ids: [string, number][]): RankedApp[] => ids.map(([appId, count]) => ({ appId, count }));
const keyOf = (view: ViewResult, id: string) => {
  const s = view.slots.get(id);
  return s === undefined ? null : SLOTS[s].key;
};
const regKey = (reg: Registry, id: string) => SLOTS[reg.map.get(id)!.slot].key;

/** 可复现的随机数 */
function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

/** 一个视图里上色的应用：槽两两不同，两个主题正常视觉 ΔE 都 ≥ floor */
function expectDistinct(view: ViewResult, floor = 11.3) {
  const ss = view.colored.map((id) => view.slots.get(id)!);
  expect(new Set(ss).size).toBe(ss.length);
  for (let i = 0; i < ss.length; i++)
    for (let j = i + 1; j < ss.length; j++) {
      const d = pairDistance(SLOTS[ss[i]], SLOTS[ss[j]]);
      for (const t of THEMES) expect(d[t].normal, `${view.colored[i]}/${view.colored[j]} ${t}`).toBeGreaterThanOrEqual(floor);
    }
}

/* ---------------- 取色 ---------------- */

describe("extractIcon", () => {
  it("单色图标：一个候选，色相就是底色", () => {
    // Telegram：天蓝圆底 + 白色纸飞机
    const px = icon((x, y) => {
      const d = dist(x, y);
      if (d > 15) return null;
      if (Math.abs(x - y) < 3 && d < 8) return rgba("#ffffff");
      return rgba("#2aabee");
    });
    const cands = colorInfo(extractIcon(px));
    expect(cands).toHaveLength(1);
    expect(hueDist(cands[0].h, hueOf("#2aabee"))).toBeLessThan(4);
    expect(cands[0].share).toBeCloseTo(1, 5);
  });

  it("多色图标（Chrome）：三个候选，首选是中心那簇", () => {
    const px = icon((x, y) => {
      const d = dist(x, y);
      if (d > 15.5) return null;
      if (d < 6) return rgba("#4285f4");
      if (d < 8) return rgba("#ffffff");
      const a = (Math.atan2(y - C, x - C) * 180) / Math.PI + 180;
      return rgba(a < 120 ? "#ea4335" : a < 240 ? "#fbbc04" : "#34a853");
    });
    const cands = colorInfo(extractIcon(px));
    expect(cands).toHaveLength(3);
    expect(hueDist(cands[0].h, hueOf("#4285f4"))).toBeLessThan(6);
    for (let i = 0; i < cands.length; i++)
      for (let j = i + 1; j < cands.length; j++) expect(hueDist(cands[i].h, cands[j].h)).toBeGreaterThanOrEqual(35);
  });

  it("主色过半的双色图标（资源管理器）：按占比，黄文件夹在前、蓝条在后", () => {
    const px = icon((x, y) => {
      if (x < 2 || x > 29 || y < 5 || y > 28) return null;
      if (y > 19 && x > 8 && x < 23) return rgba("#0078d4");
      return rgba("#ffc83d");
    });
    const cands = colorInfo(extractIcon(px));
    expect(cands.length).toBe(2);
    expect(hueDist(cands[0].h, hueOf("#ffc83d"))).toBeLessThan(8);
    expect(hueDist(cands[1].h, hueOf("#0078d4"))).toBeLessThan(8);
    expect(cands[0].share).toBeGreaterThan(0.5);
  });

  it("灰度图标：黑白灰 → grey；零星彩色像素（<6%）也算灰度", () => {
    const codex = icon((x, y) => {
      const d = dist(x, y);
      if (d > 15) return null;
      return rgba(d > 6 && d < 11 ? "#111111" : "#f4f4f4");
    });
    expect(extractIcon(codex)).toBe(GREY_ICON);
    const terminal = icon((x, y) => {
      if (x < 1 || x > 30 || y < 4 || y > 27) return null;
      if (y === 10 && x > 4 && x < 9) return rgba("#3a96dd"); // 一小撮蓝
      return rgba(y < 8 ? "#5a5a5a" : "#2b2b2b");
    });
    expect(extractIcon(terminal)).toBe(GREY_ICON);
  });

  it("透明像素不参与：全透明 → none；透明处的 RGB 再红也不算", () => {
    expect(extractIcon(icon(() => null))).toBe(NO_ICON);
    const px = icon((x, y) => (dist(x, y) < 9 ? rgba("#07c160") : rgba("#ff0000", 0)));
    const cands = colorInfo(extractIcon(px));
    expect(cands).toHaveLength(1);
    expect(hueDist(cands[0].h, hueOf("#07c160"))).toBeLessThan(4);
  });
});

/* ---------------- 调色板：15 个彩色槽 + 墨色 ---------------- */

describe("槽位调色板", () => {
  const colourSlots = SLOTS.filter((_, i) => i !== INK);
  const pairs: [number, number][] = [];
  for (let i = 0; i < SLOTS.length; i++) for (let j = i + 1; j < SLOTS.length; j++) pairs.push([i, j]);

  it("15 个彩色槽 + 墨色，键唯一；墨色就是原来的墨色", () => {
    expect(SLOTS).toHaveLength(16);
    expect(colourSlots).toHaveLength(15);
    expect(new Set(SLOTS.map((s) => s.key)).size).toBe(16);
    expect(new Set(SLOTS.map((s) => s.spare)).size).toBe(16);
    expect(SLOTS[INK]).toMatchObject({ key: "ink", light: "#3e3d3a", dark: "#b3b1ad" });
    for (const s of SLOTS) for (const t of THEMES) expect(s[t]).toMatch(/^#[0-9a-f]{6}$/);
    expect(SLOTS.some((s) => s.key === "rust")).toBe(false);
  });

  it("任意两个槽：正常视觉 ΔE 两个主题都 ≥ 11.3（120 对里 22 对在 15 以下）；SLOT_DE 与逐对计算一致", () => {
    let below15 = 0;
    for (const [i, j] of pairs) {
      const d = pairDistance(SLOTS[i], SLOTS[j]);
      const min = Math.min(d.light.normal, d.dark.normal);
      expect(min, `${SLOTS[i].key}/${SLOTS[j].key}`).toBeGreaterThanOrEqual(11.3);
      expect(SLOT_DE[i][j]).toBeCloseTo(min, 9);
      expect(SLOT_DE[j][i]).toBe(SLOT_DE[i][j]);
      if (min < 15) below15++;
    }
    expect(pairs).toHaveLength(120);
    expect(below15).toBe(22);
    expect(Math.min(...pairs.map(([i, j]) => SLOT_DE[i][j]))).toBeCloseTo(11.31, 2);
  });

  it("色盲（红 / 绿色盲模拟）ΔE：最差 ≈ 3.9，只做挑槽时的平手裁判", () => {
    let min = Infinity;
    for (const [i, j] of pairs) {
      const d = pairDistance(SLOTS[i], SLOTS[j]);
      const cvd = Math.min(...THEMES.flatMap((t) => [d[t].protan, d[t].deutan]));
      expect(SLOT_CVD[i][j]).toBeCloseTo(cvd, 9);
      min = Math.min(min, cvd);
    }
    expect(min).toBeGreaterThanOrEqual(3.9);
    expect(min).toBeLessThan(6); // 记下现状：这是已知的取舍（见文件头），不是回归
  });

  it("每个槽离「其他」（活动条的浅灰、动态页的中灰）/ 幽灵段 ΔE ≥ 14；离活动条的浅灰 ≥ 15、色盲 ≥ 7.5", () => {
    expect(RESERVED).toEqual([
      { light: SCRUB_REST.light, dark: SCRUB_REST.dark },
      { light: SCRUB_OTHER.light, dark: SCRUB_OTHER.dark },
      { light: SCRUB_GHOST.light, dark: SCRUB_GHOST.dark },
    ]);
    expect([SCRUB_REST.light, SCRUB_OTHER.light, SCRUB_GHOST.light, SCRUB_REST.dark, SCRUB_OTHER.dark, SCRUB_GHOST.dark]).toEqual([
      "#bab8b1",
      "#a09e98",
      "#ceccc4",
      "#3f3f3d",
      "#525250",
      "#2e2e2c",
    ]);
    for (const s of SLOTS)
      for (const r of RESERVED) {
        const d = pairDistance(s, r);
        for (const t of THEMES) expect(d[t].normal, `${s.key} ${t}`).toBeGreaterThanOrEqual(14);
      }
    // 活动条的「其他」退后一档：和明度相近的亮色槽（薄荷、天蓝、珊瑚）也拉开了，红 / 绿色盲也不会把薄荷看成「其他」
    for (const s of SLOTS) {
      const d = pairDistance(s, { light: SCRUB_REST.light, dark: SCRUB_REST.dark });
      for (const t of THEMES) {
        expect(d[t].normal, `${s.key} ${t}`).toBeGreaterThanOrEqual(15);
        expect(Math.min(d[t].protan, d[t].deutan), `${s.key} ${t}`).toBeGreaterThanOrEqual(7.5);
      }
    }
  });

  it("「不好分」表：ΔE 低于 15 的差值；只差色相的 7 对（明度差 < 5、ΔE < 13）额外贵", () => {
    const key = (i: number) => SLOTS[i].key;
    const hueOnly: string[] = [];
    for (const [i, j] of pairs) {
      expect(SLOT_NEAR[i][j]).toBe(SLOT_NEAR[j][i]);
      expect(SLOT_NEAR[i][j]).toBeGreaterThanOrEqual(Math.max(0, 15 - SLOT_DE[i][j]) - 1e-9);
      if (SLOT_NEAR[i][j] > Math.max(0, 15 - SLOT_DE[i][j]) + 1e-9) hueOnly.push(`${key(i)}/${key(j)}`);
    }
    expect(hueOnly.sort()).toEqual(
      ["navy/violet", "violet/plum", "teal/azure", "coral/pink", "lime/mint", "peri/orchid", "orchid/pink"].sort(),
    );
  });

  it("对活动条底色的对比度：浅色 ≥ 2.2、深色 ≥ 3", () => {
    for (const s of SLOTS) {
      expect(contrast(s.light, SCRUB_BG.light), s.key).toBeGreaterThanOrEqual(2.2);
      expect(contrast(s.dark, SCRUB_BG.dark), s.key).toBeGreaterThanOrEqual(3);
    }
  });

  it("彩色槽在 dataviz 的明度带里（浅 .43–.77、深 .48–.67），色度 ≥ .10", () => {
    for (const s of colourSlots) {
      const [Ll, Cl] = oklch(s.light);
      const [Ld, Cd] = oklch(s.dark);
      expect(Ll, s.key).toBeGreaterThanOrEqual(0.43);
      expect(Ll, s.key).toBeLessThanOrEqual(0.77);
      expect(Ld, s.key).toBeGreaterThanOrEqual(0.48);
      expect(Ld, s.key).toBeLessThanOrEqual(0.67);
      expect(Math.min(Cl, Cd), s.key).toBeGreaterThanOrEqual(0.1);
      // 槽的色相标签和实际颜色一致（两个主题共用）
      expect(hueDist(oklch(s.light)[2], s.h), s.key).toBeLessThan(3);
    }
  });

  it("没有棕 / 橄榄色：色相 35–70° 的 L ≥ .55，70–115° 的 L ≥ .60（两个主题）", () => {
    for (const s of colourSlots)
      for (const t of THEMES) {
        const [L, , h] = oklch(s[t]);
        if (h >= 35 && h < 70) expect(L, `${s.key} ${t}`).toBeGreaterThanOrEqual(0.55);
        if (h >= 70 && h <= 115) expect(L, `${s.key} ${t}`).toBeGreaterThanOrEqual(0.6);
      }
  });
});

/* ---------------- 匈牙利算法 ---------------- */

describe("hungarian", () => {
  /** 暴力：每行选一个不同的列，总代价最小 */
  function brute(cost: number[][]): number {
    let best = Infinity;
    const used = new Set<number>();
    const go = (i: number, acc: number) => {
      if (acc >= best) return;
      if (i === cost.length) {
        best = acc;
        return;
      }
      for (let j = 0; j < cost[0].length; j++) {
        if (used.has(j)) continue;
        used.add(j);
        go(i + 1, acc + cost[i][j]);
        used.delete(j);
      }
    };
    go(0, 0);
    return best;
  }

  it("和暴力枚举一样优（200 个随机矩阵，1–4 行 × 行数–16 列）", () => {
    const rnd = rng(11);
    for (let k = 0; k < 200; k++) {
      const n = 1 + Math.floor(rnd() * 4);
      const m = n + Math.floor(rnd() * (17 - n));
      // 一半用整数（大量平手），一半用小数
      const cost = Array.from({ length: n }, () =>
        Array.from({ length: m }, () => (k % 2 ? Math.floor(rnd() * 5) : rnd() * 60)),
      );
      const pick = hungarian(cost);
      expect(pick).toHaveLength(n);
      expect(new Set(pick).size).toBe(n);
      for (const j of pick) expect(j >= 0 && j < m).toBe(true);
      const total = pick.reduce((s, j, i) => s + cost[i][j], 0);
      expect(total).toBeCloseTo(brute(cost), 9);
    }
    expect(hungarian([])).toEqual([]);
  });
});

/* ---------------- 登记：一个应用一个槽 ---------------- */

describe("登记 register / chooseSlot", () => {
  it("图标颜色 → 最近的槽：蓝 → 宝蓝 / 天蓝，红 → 深红，绿 → 薄荷", () => {
    const reg = createRegistry();
    const v = rank(["x", 9]);
    expect(["navy", "sky"]).toContain(SLOTS[chooseSlot(reg, "x", solid("#1d4ed8"), v, D0).slot].key);
    expect(["navy", "sky"]).toContain(SLOTS[chooseSlot(reg, "x", solid("#38bdf8"), v, D0).slot].key);
    expect(SLOTS[chooseSlot(reg, "x", solid("#e53935"), v, D0).slot].key).toBe("crimson");
    expect(SLOTS[chooseSlot(reg, "x", solid("#07c160"), v, D0).slot].key).toBe("mint");
    // 偏好表：前 6 个槽，按图标代价排；彩色图标的表里没有墨色
    const e = chooseSlot(reg, "x", solid("#e53935"), v, D0);
    expect(e.pref).toHaveLength(6);
    expect(e.pref[0]).toBe(e.slot);
    expect(e.pref).not.toContain(INK);
    expect(e).toMatchObject({ src: "icon", seen: D0 });
    expect(e.guest).toBeUndefined();
  });

  it("灰度图标：第一个拿墨色，第二个按备用顺序取彩色槽（两个灰度应用不共用墨色）", () => {
    const reg = createRegistry();
    const v = rank(["codex", 20], ["electron", 10]);
    const a = register(reg, "codex", GREY_ICON, v, D0)!;
    expect(a.slot).toBe(INK);
    expect(a.pref[0]).toBe(INK); // 灰度图标的偏好表墨色在第一
    const b = register(reg, "electron", GREY_ICON, v, D0)!;
    expect(b.slot).not.toBe(INK);
    expect(SLOTS[b.slot].spare).toBeLessThanOrEqual(3); // 梅、兰紫、紫、玫粉……图标少见的色系先用
    expect(b.src).toBe("grey");
  });

  it("没图标的应用：梅空着就拿梅", () => {
    const reg = createRegistry();
    const e = register(reg, "noicon", NO_ICON, rank(["noicon", 9]), D0)!;
    expect(SLOTS[e.slot].key).toBe("plum");
    expect(e.src).toBe("none");
  });

  it("同一批里先登记有图标颜色的：排在前面的无图标应用不抢绿色图标要的墨绿 / 薄荷", () => {
    // 已登记、今天也在的应用占着梅、兰紫、紫、玫粉、青、黄绿、长春花、薄荷（无图标应用的前几个备用槽 + 绿图标的首选）
    const holders = ["plum", "orchid", "violet", "pink", "teal", "lime", "peri", "mint"];
    const reg = createRegistry();
    holders.forEach((k, i) => {
      const s = SLOTS.findIndex((x) => x.key === k);
      reg.order.push(`h${i}`);
      reg.map.set(`h${i}`, { slot: s, src: "icon", seen: D0, pref: [s] });
    });
    const green: IconInfo = { kind: "color", candidates: [{ l: 0.7104, c: 0.1894, h: 151.1533, share: 1, r: 0.59 }] };
    const ranked = [
      ...holders.map((_, i) => ({ appId: `h${i}`, count: 100 - i, info: solid(SLOTS[reg.map.get(`h${i}`)!.slot].light) })),
      { appId: "search", count: 5, info: NO_ICON },
      { appId: "wcda", count: 4, info: green },
    ];
    const { view } = buildPalette(reg, ranked, D0);
    expect(reg.order.slice(-2)).toEqual(["search", "wcda"]); // 登记顺序 = 名次；挑槽时有图标颜色的先挑
    expect(regKey(reg, "wcda")).toBe("forest");
    expect(["forest", "mint"]).not.toContain(regKey(reg, "search"));
    expect(view.colored).toHaveLength(10);
    expectDistinct(view);
  });

  it("今天在场的应用的槽从不共用（有空槽时）；不在场的才可能共用，且久不出现的先让", () => {
    const rnd = rng(5);
    for (let k = 0; k < 200; k++) {
      const reg = createRegistry();
      const present: RankedApp[] = [];
      const n = Math.floor(rnd() * 14);
      for (let i = 0; i < n; i++) {
        const id = `p${i}`;
        register(reg, id, solid(SLOTS[Math.floor(rnd() * 15)].light), present, D0);
        present.push({ appId: id, count: 50 - i });
      }
      const view = [...present, { appId: "new", count: 3 }];
      const e = chooseSlot(reg, "new", solid(SLOTS[Math.floor(rnd() * 15)].light), view, D0);
      const used = new Set(present.map((p) => reg.map.get(p.appId)!.slot));
      if (used.size < 15) expect(used.has(e.slot)).toBe(false);
    }
    // 彩色槽全被今天不在的应用占着：只能共用，先让久不出现的那个的槽
    const full = (oldKey: string) => {
      const reg = createRegistry();
      SLOTS.forEach((s, i) => {
        if (i === INK) return;
        reg.order.push(`h${i}`);
        reg.map.set(`h${i}`, { slot: i, src: "icon", seen: s.key === oldKey ? D0 - 400 : D0 - 1, pref: [i] });
      });
      return SLOTS[chooseSlot(reg, "red2", solid("#e53935"), rank(["red2", 9]), D0).slot].key;
    };
    expect(full("crimson")).toBe("crimson");
    expect(full("coral")).toBe("coral");
    // 有空槽时不共用：+8 比色相偏 60° 还贵
    const reg = createRegistry();
    register(reg, "red", solid("#e53935"), rank(["red", 9]), D0 - 400);
    expect(SLOTS[chooseSlot(reg, "red2", solid("#e53935"), rank(["red2", 9]), D0).slot].key).not.toBe("crimson");
  });

  it("每个槽离它图标的某个颜色不远：真实的 12 个正式应用最差 ≈ 27°（AppFrameHost）", () => {
    const reg = walk(NEWEST_FIRST).reg;
    let worst = 0;
    for (const id of reg.order) {
      const e = reg.map.get(id)!;
      if (e.guest) continue;
      const dv = hueDeviation(REAL_ICONS[id] ?? NO_ICON, e.slot);
      if (dv) worst = Math.max(worst, dv.nearest);
    }
    expect(worst).toBeLessThan(30);
  });
});

/* ---------------- 同一天：两两不同色 ---------------- */

describe("同一天两两不同色", () => {
  /** 30 个合成应用：七成彩色图标（随机色相），一成半灰度，一成半没图标 */
  function synthApps(seed: number) {
    const rnd = rng(seed);
    return Array.from({ length: 30 }, (_, i) => {
      const r = rnd();
      const info: IconInfo =
        r < 0.7
          ? { kind: "color", candidates: [{ l: 0.5 + rnd() * 0.35, c: 0.12 + rnd() * 0.1, h: rnd() * 360, share: 1, r: 0.3 }] }
          : r < 0.85
            ? GREY_ICON
            : NO_ICON;
      return { appId: `app${i}`, info };
    });
  }

  it("500 个随机的一天（≤ 16 个应用，含 1–2 帧的过客）：每个应用都上色，槽两两不同，ΔE ≥ 11", () => {
    const apps = synthApps(3);
    const rnd = rng(17);
    const reg = createRegistry();
    for (let d = 0; d < 500; d++) {
      const k = 1 + Math.floor(rnd() * 16);
      const pool = [...apps].sort(() => rnd() - 0.5).slice(0, k);
      const ranked = pool
        .map((a) => ({ ...a, count: rnd() < 0.3 ? 1 + Math.floor(rnd() * 2) : 3 + Math.floor(rnd() * 300) }))
        .sort((a, b) => b.count - a.count);
      const { view, palette } = buildPalette(reg, ranked, D0 + d);
      expect(view.colored).toHaveLength(ranked.length);
      expect(view.grey.size).toBe(0);
      const ss = [...view.slots.values()];
      expect(new Set(ss).size).toBe(ss.length);
      let min = Infinity;
      for (let i = 0; i < ss.length; i++) for (let j = i + 1; j < ss.length; j++) min = Math.min(min, SLOT_DE[ss[i]][ss[j]]);
      expect(min).toBeGreaterThanOrEqual(11);
      // 调色板：颜色就是槽的 light-dark()，colored 按名次
      expect(palette.colored).toEqual(ranked.map((r) => r.appId));
      for (const id of palette.colored) {
        const s = SLOTS[view.slots.get(id)!];
        expect(palette.color(id)).toBe(`light-dark(${s.light}, ${s.dark})`);
      }
    }
  });

  it("一天 20 个应用：正好 16 个上色（15 个彩色槽 + 墨色），并进「其他」的是名次最靠后的", () => {
    const reg = createRegistry();
    const ranked = Array.from({ length: 20 }, (_, i) => ({
      appId: `a${i}`,
      count: 100 - i,
      info: solid(SLOTS[i % 15].light),
    }));
    const { view } = buildPalette(reg, ranked, D0);
    expect(view.colored).toHaveLength(16);
    expect([...view.grey.keys()].sort()).toEqual(["a16", "a17", "a18", "a19"]);
    for (const id of view.grey.keys()) expect(view.grey.get(id)).toBe("full");
    expectDistinct(view);
    expect(view.colored).toContain("a15");
    expect(view.slots.get("a15")).toBe(INK); // 没有灰度图标时，彩色应用最后才用墨色
  });

  it("未知应用（appId 为空）永远不上色；同样的结果 → 同一个对象", () => {
    const reg = createRegistry();
    const a = buildPalette(reg, [{ appId: "", count: 999, info: solid("#e53935") }, ...day(["chrome", 10], ["claude", 9])], D0);
    expect(a.palette.color(null)).toBeNull();
    expect(a.palette.color("")).toBeNull();
    expect(a.view.grey.get("")).toBe("unregistered");
    expect(a.palette.colored).toEqual(["chrome", "claude"]);
    const b = buildPalette(reg, day(["chrome", 50], ["claude", 40]), D0);
    expect(b.palette).toBe(a.palette);
    expect(buildPalette(reg, [], D0).palette).toBe(EMPTY_PALETTE);
  });
});

/* ---------------- 稳定：颜色跟着应用走 ---------------- */

describe("稳定", () => {
  it("名次怎么换（≥ 3 帧的应用随机改帧数），已登记的应用一个都不换槽", () => {
    const reg = walk(NEWEST_FIRST).reg;
    const rnd = rng(7);
    for (const d of DAY_KEYS) {
      const ranked = rankOf(d);
      const base = assignView(ranked, reg, realInfo);
      for (let k = 0; k < 50; k++) {
        const shuffled = ranked
          .map((r) => ({ appId: r.appId, count: r.count >= MIN_FRAMES ? MIN_FRAMES + Math.floor(rnd() * 400) : r.count }))
          .sort((a, b) => b.count - a.count);
        const v = assignView(shuffled, reg, realInfo);
        expect(v.slots).toEqual(base.slots);
      }
    }
  });

  it("多了 / 少了过客，已登记的应用一个都不换槽", () => {
    const reg = walk(NEWEST_FIRST).reg;
    for (const d of DAY_KEYS) {
      const ranked = rankOf(d);
      const strongOnly = ranked.filter((r) => r.count >= MIN_FRAMES);
      const extra = [...ranked, ...Array.from({ length: 6 }, (_, i) => ({ appId: `tmp${i}`, count: 1 }))];
      const info = (id: string) => (id.startsWith("tmp") ? solid(SLOTS[Number(id.slice(3)) * 2].light) : realInfo(id));
      const views = [ranked, strongOnly, extra].map((r) => assignView(r, reg, info));
      for (const r of strongOnly) {
        const s = views[0].slots.get(r.appId);
        expect(s).toBeDefined();
        for (const v of views) expect(v.slots.get(r.appId), `${d} ${r.appId}`).toBe(s);
      }
      for (const v of views) expectDistinct(v);
    }
  });

  it("翻看 X → Y → X：颜色一样；每天第一次打开看到的颜色 = 之后再翻回去看到的颜色", () => {
    for (const order of [NEWEST_FIRST, [...DAY_KEYS]]) {
      const w = walk(order);
      for (const d of DAY_KEYS) expect(w.final[d], d).toEqual(w.during[d]);
      // 正式应用在所有天里只有一个颜色（过客：记住的槽被要了、或会和在场的应用只差色相时当天让位）
      const per = new Map<string, Set<string>>();
      for (const d of DAY_KEYS)
        for (const [id, k] of Object.entries(w.final[d])) (per.get(id) ?? per.set(id, new Set()).get(id)!).add(k);
      expect(per.size).toBe(19);
      for (const [id, ks] of per) if (!w.reg.map.get(id)!.guest) expect([...ks], id).toHaveLength(1);
    }
  });
});

/* ---------------- 过客（1–2 帧） ---------------- */

describe("过客", () => {
  it("1 帧的应用：有空槽就上色，记成过客；以后它的槽空着就还用它", () => {
    const reg = createRegistry();
    const a = buildPalette(reg, [...day(["chrome", 50]), { appId: "tg", count: 1, info: solid("#2aabee") }], D0);
    expect(a.view.colored).toEqual(["chrome", "tg"]);
    const e = reg.map.get("tg")!;
    expect(e.guest).toBe(true);
    expect(e.slot).toBe(a.view.slots.get("tg"));
    expect(e.seen).toBe(D0);
    // 另一天，换了一批应用
    const b = buildPalette(reg, [...day(["claude", 30], ["qq", 20]), { appId: "tg", count: 2, info: solid("#2aabee") }], D0 + 3);
    expect(b.view.slots.get("tg")).toBe(e.slot);
    expect(reg.map.get("tg")!.seen).toBe(D0 + 3);
  });

  it("过客不挡人：正式应用想要过客的槽就拿走，过客当天换一个空槽", () => {
    const reg = createRegistry();
    buildPalette(reg, [{ appId: "tg", count: 1, info: solid("#2aabee") }], D0);
    const guestSlot = reg.map.get("tg")!.slot;
    const { view } = buildPalette(
      reg,
      [
        { appId: "tg2", count: 40, info: solid("#2aabee") },
        { appId: "tg", count: 1, info: solid("#2aabee") },
      ],
      D0 + 1,
    );
    expect(reg.map.get("tg2")!.slot).toBe(guestSlot);
    expect(view.slots.get("tg2")).toBe(guestSlot);
    expect(view.slots.get("tg")).not.toBe(guestSlot);
    expect(view.colored).toEqual(["tg2", "tg"]);
    expect(reg.map.get("tg")!.slot).toBe(guestSlot); // 记住的槽不变：哪天 tg2 不在就还给它
  });

  it("过客转正（某天到了 3 帧）：它的槽没被正式应用占着就原样留下，排到登记顺序最后", () => {
    const reg = createRegistry();
    buildPalette(reg, [...day(["chrome", 50]), { appId: "tg", count: 1, info: solid("#2aabee") }], D0);
    const s = reg.map.get("tg")!.slot;
    buildPalette(reg, day(["claude", 40]), D0 + 1);
    const { view } = buildPalette(reg, [...day(["qq", 30]), { appId: "tg", count: 5, info: solid("#2aabee") }], D0 + 2);
    const e = reg.map.get("tg")!;
    expect(e.guest).toBeUndefined();
    expect(e.slot).toBe(s);
    expect(reg.order.at(-1)).toBe("tg");
    expect(view.slots.get("tg")).toBe(s);
  });

  it("过客转正时槽已被正式应用占了：正式挑一个别的槽", () => {
    const reg = createRegistry();
    buildPalette(reg, [{ appId: "tg", count: 1, info: solid("#2aabee") }], D0);
    const s = reg.map.get("tg")!.slot;
    buildPalette(reg, [{ appId: "tg2", count: 40, info: solid("#2aabee") }], D0 + 1);
    expect(reg.map.get("tg2")!.slot).toBe(s);
    buildPalette(reg, [{ appId: "tg", count: 9, info: solid("#2aabee") }], D0 + 2);
    expect(reg.map.get("tg")!.guest).toBeUndefined();
    expect(reg.map.get("tg")!.slot).not.toBe(s);
  });

  it("灰度过客：和墨色同价时按备用顺序取彩色槽（墨色留给正式的灰度应用）；正式的灰度应用拿墨色", () => {
    const reg = createRegistry();
    buildPalette(reg, [...day(["chrome", 50]), { appId: "term", count: 1, info: GREY_ICON }], D0);
    expect(reg.map.get("term")).toMatchObject({ guest: true, src: "grey" });
    expect(regKey(reg, "term")).toBe("plum");
    expect(reg.map.get("term")!.pref[0]).toBe(INK);
    const { view } = buildPalette(reg, [...day(["codex", 30]), { appId: "term", count: 1, info: GREY_ICON }], D0 + 1);
    expect(reg.map.get("codex")!.slot).toBe(INK);
    expect(view.slots.get("codex")).toBe(INK);
    expect(view.slots.get("term")).not.toBe(INK);
  });
});

/* ---------------- 持久化 ---------------- */

describe("持久化", () => {
  it("序列化再解析：同样的条目和顺序（含过客标记）", () => {
    const reg = walk(NEWEST_FIRST).reg;
    expect(reg.order.some((id) => reg.map.get(id)!.guest)).toBe(true);
    const json = serializeRegistry(reg);
    expect(JSON.parse(json).v).toBe(3);
    const back = parseRegistry(json);
    expect(back.order).toEqual(reg.order);
    for (const id of reg.order) expect(back.map.get(id), id).toEqual(reg.map.get(id));
    // 存的是槽的键，不是 hex
    expect(json).not.toMatch(/#[0-9a-f]{6}/);
  });

  it("旧版本（v1 存 hex；v2 一个一个登记的槽）/ 坏数据当空表；坏条目、未知的槽键跳过", () => {
    expect(parseRegistry(JSON.stringify({ v: 2, apps: [["chrome.exe", "crimson", "icon", 1, "navy", 0]] })).order).toEqual([]);
    expect(parseRegistry(JSON.stringify({ v: 1, apps: [["chrome", "#154ebd", "#215bcb", "icon", 0, 0]] })).order).toEqual([]);
    expect(parseRegistry("{oops").order).toEqual([]);
    expect(parseRegistry(null).order).toEqual([]);
    expect(parseRegistry(JSON.stringify({ v: 3, apps: "nope" })).order).toEqual([]);
    const reg = parseRegistry(
      JSON.stringify({
        v: 3,
        apps: [
          ["a", "rust", "icon", 5, "rust", 0], // 删掉的槽：这个应用重新登记
          ["b", "navy", "icon", 7, "navy,sky,bogus", 0],
          [42, "navy", "icon", 1, "", 0],
          "garbage",
          ["c", "sky", "weird", 1, "", 0],
          ["", "sky", "icon", 1, "", 0],
          ["d", "ink", "grey", 3, "", 1],
          ["b", "sky", "icon", 9, "", 0], // 重复：留第一个
        ],
      }),
    );
    expect(reg.order).toEqual(["b", "d"]);
    expect(reg.map.get("b")).toEqual({ slot: SLOTS.findIndex((s) => s.key === "navy"), src: "icon", seen: 7, pref: [2, 11] });
    expect(reg.map.get("d")).toEqual({ slot: INK, src: "grey", seen: 3, pref: [INK], guest: true });
  });

  it("超过上限：先丢最久没出现的过客，再丢最久没出现的正式应用", () => {
    const reg = createRegistry();
    const put = (id: string, seen: number, guest: boolean) => {
      reg.order.push(id);
      reg.map.set(id, { slot: 0, src: "icon", seen, pref: [0], ...(guest ? { guest: true } : {}) } as Entry);
    };
    for (let i = 0; i < 6; i++) put(`s${i}`, 100 + i, false); // 正式应用登记在前（优先级高）
    for (let i = 0; i < 6; i++) put(`g${i}`, 200 - i, true); // 过客最近都出现过
    const ids = (json: string) => parseRegistry(json).order;
    expect(ids(serializeRegistry(reg, 9))).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "g0", "g1", "g2"]);
    expect(ids(serializeRegistry(reg, 4))).toEqual(["s2", "s3", "s4", "s5"]);
    expect(ids(serializeRegistry(reg))).toHaveLength(12);
    expect(reg.order).toHaveLength(12); // 只影响存下来的那份
  });
});

/* ---------------- hook 的纯函数部分 ---------------- */

describe("resolvePalette", () => {
  function envOf(reg: Registry, decoded: Record<string, IconInfo | undefined>, missing: Record<string, number> = {}): ResolveEnv {
    return { registry: reg, decoded: (id) => decoded[id], missingSince: (id) => missing[id] };
  }
  const icons = { chrome: "c", claude: "l", wechat: "w", qq: "q", codex: "x", telegram: "t" };
  const NOW = new Date(2026, 10, 11, 9).getTime();

  it("已登记的应用不等图标：图标数据都还没到也直接上色；顺手更新最近出现的日子", () => {
    const reg = createRegistry();
    buildPalette(reg, day(["chrome", 3], ["claude", 3]), D0 - 5);
    const r = resolvePalette(envOf(reg, {}), {}, rank(["chrome", 10], ["claude", 9]), NOW);
    expect(r.palette.colored).toEqual(["chrome", "claude"]);
    expect(r.need).toEqual([]);
    expect(r.waiting).toEqual([]);
    expect(r.changed).toBe(true);
    expect(reg.map.get("chrome")!.seen).toBe(dayNumber(NOW));
    // StrictMode 第二次渲染：同一个对象，没有改动
    const r2 = resolvePalette(envOf(reg, {}), {}, rank(["chrome", 10], ["claude", 9]), NOW);
    expect(r2.palette).toBe(r.palette);
    expect(r2.changed).toBe(false);
  });

  it("新应用整批登记（登记顺序 = 名次）；挑槽时灰度 / 没图标的排在有图标颜色的后面", () => {
    const reg = createRegistry();
    const env = envOf(reg, { codex: GREY_ICON, chrome: CHROME, claude: INFO.claude }, { noicon: NOW - GRACE_MS - 1 });
    const r = resolvePalette(env, icons, rank(["codex", 20], ["noicon", 15], ["chrome", 10], ["claude", 9]), NOW);
    expect(reg.order).toEqual(["codex", "noicon", "chrome", "claude"]);
    expect(regKey(reg, "chrome")).toBe("navy");
    expect(regKey(reg, "claude")).toBe("coral");
    expect(reg.map.get("codex")!.slot).toBe(INK);
    expect(reg.map.get("noicon")!.src).toBe("none");
    expect(r.palette.colored).toEqual(["codex", "noicon", "chrome", "claude"]);
    expect(r.need).toEqual([]);
    expect(r.changed).toBe(true);
    expect(resolvePalette(env, icons, rank(["codex", 20], ["noicon", 15], ["chrome", 10], ["claude", 9]), NOW).changed).toBe(false);
  });

  it("排在前面的新应用还在解码：后面的新应用先不登记（不抢槽），新过客也先不上色、不记；解完再一起登记", () => {
    const reg = createRegistry();
    const rk = rank(["chrome", 10], ["claude", 9], ["wechat", 1]);
    const r1 = resolvePalette(envOf(reg, { claude: INFO.claude, wechat: INFO.wechat }), icons, rk, NOW);
    expect(r1.need).toEqual(["chrome"]);
    expect(reg.order).toEqual([]);
    expect(r1.palette.colored).toEqual([]);
    expect(r1.palette.color("claude")).toBeNull();
    const env2 = envOf(reg, { chrome: CHROME, claude: INFO.claude, wechat: INFO.wechat });
    const r2 = resolvePalette(env2, icons, rk, NOW);
    expect(reg.order).toEqual(["chrome", "claude", "wechat"]);
    expect(reg.map.get("wechat")!.guest).toBe(true);
    expect(r2.changed).toBe(true);
    expect(r2.palette.colored).toEqual(["chrome", "claude", "wechat"]);
    // 已经记下的过客：前面有新应用在解码时照样用它记住的槽
    const r3 = resolvePalette(envOf(reg, { claude: INFO.claude, wechat: INFO.wechat }), icons, rank(["qq", 30], ["wechat", 1]), NOW);
    expect(r3.need).toEqual(["qq"]);
    expect(r3.palette.color("wechat")).toBe(r2.palette.color("wechat"));
  });

  it("没有图标数据的应用：宽限期内挡着后面的新应用；过了宽限期按「没图标」登记，也上色", () => {
    const reg = createRegistry();
    const rk = rank(["noicon", 20], ["claude", 9]);
    const env = envOf(reg, { claude: INFO.claude }, { noicon: NOW - GRACE_MS + 1 });
    const r1 = resolvePalette(env, icons, rk, NOW);
    expect(r1.waiting).toEqual(["noicon"]);
    expect(r1.palette.colored).toEqual([]);
    expect(reg.order).toEqual([]);
    const r2 = resolvePalette(env, icons, rk, NOW + 1);
    expect(r2.waiting).toEqual([]);
    expect(reg.order).toEqual(["noicon", "claude"]);
    expect(r2.palette.colored).toEqual(["noicon", "claude"]);
    expect(regKey(reg, "claude")).toBe("coral");
    // 第一次看到（还没记下时间）也算在等
    expect(resolvePalette(envOf(createRegistry(), {}), {}, rank(["x", 9]), NOW).waiting).toEqual(["x"]);
  });

  it("没图标登记的应用，图标后来到了：解码后重新登记一次（按图标挑槽）", () => {
    const reg = createRegistry();
    resolvePalette(envOf(reg, {}, { qq: NOW - GRACE_MS }), {}, rank(["qq", 20]), NOW);
    expect(reg.map.get("qq")!.src).toBe("none");
    const r1 = resolvePalette(envOf(reg, {}), icons, rank(["qq", 20]), NOW);
    expect(r1.need).toEqual(["qq"]);
    expect(r1.palette.colored).toEqual(["qq"]); // 解码期间照样用旧槽
    const r2 = resolvePalette(envOf(reg, { qq: QQ }), icons, rank(["qq", 20]), NOW);
    expect(r2.changed).toBe(true);
    expect(regKey(reg, "qq")).toBe("crimson");
    expect(reg.map.get("qq")!.src).toBe("icon");
    // 图标解出来还是什么都没有：不再重登
    resolvePalette(envOf(reg, {}, { noicon: 0 }), {}, rank(["noicon", 9]), NOW);
    const before = reg.map.get("noicon");
    expect(resolvePalette(envOf(reg, { noicon: NO_ICON }), { noicon: "n" }, rank(["noicon", 9]), NOW).changed).toBe(false);
    expect(reg.map.get("noicon")).toBe(before);
  });

  it("过客的图标：要解码（need），但不挡任何人；解出来才上色", () => {
    const reg = createRegistry();
    const rk = rank(["claude", 9], ["qq", 2], ["wechat", 1]);
    const r1 = resolvePalette(envOf(reg, { claude: INFO.claude, wechat: INFO.wechat }), icons, rk, NOW);
    expect(r1.need).toEqual(["qq"]);
    expect(reg.order).toEqual(["claude", "wechat"]);
    expect(r1.palette.colored).toEqual(["claude", "wechat"]);
    const r2 = resolvePalette(envOf(reg, { claude: INFO.claude, wechat: INFO.wechat, qq: QQ }), icons, rk, NOW);
    expect(r2.palette.colored).toEqual(["claude", "qq", "wechat"]);
    expect(r2.palette.color("wechat")).toBe(r1.palette.color("wechat"));
    // 没图标数据的过客：宽限期内先不上色（不挡人），过了按「没图标」上色
    const r3 = resolvePalette(envOf(reg, { claude: INFO.claude }), {}, rank(["claude", 9], ["tmp", 1]), NOW);
    expect(r3.waiting).toEqual(["tmp"]);
    expect(r3.palette.colored).toEqual(["claude"]);
    const r4 = resolvePalette(envOf(reg, { claude: INFO.claude }, { tmp: 0 }), {}, rank(["claude", 9], ["tmp", 1]), NOW);
    expect(r4.palette.colored).toEqual(["claude", "tmp"]);
  });

  it("换一天：不沿用前一天的调色板；只解码需要登记的应用", () => {
    const reg = createRegistry();
    const env = envOf(reg, { chrome: CHROME, claude: INFO.claude });
    const a = resolvePalette(env, icons, rank(["chrome", 10], ["claude", 9]), NOW).palette;
    const b = resolvePalette(envOf(reg, {}), icons, rank(["qq", 10], ["wechat", 9], ["chrome", 3]), NOW);
    expect(b.palette).not.toBe(a);
    expect(b.need).toEqual(["qq", "wechat"]); // 已登记的 chrome 不用解码
    expect(b.palette.colored).toEqual(["chrome"]); // 新应用解出来之前不上色
    const c = resolvePalette(envOf(reg, { qq: QQ }), icons, rank(["qq", 10], ["wechat", 9], ["chrome", 3]), NOW);
    expect(c.need).toEqual(["wechat"]);
    expect(reg.order).toEqual(["chrome", "claude", "qq"]); // 排在前面的 qq 先登记；wechat 还在解码，下次再说
    expect(c.palette.colored).toEqual(["qq", "chrome"]);
  });

  it("和 buildPalette 结果一致（真实的几天，图标都已解码）", () => {
    const reg = createRegistry();
    const reg2 = createRegistry();
    const all = Object.keys(REAL_ICONS);
    const decoded = Object.fromEntries(all.map((id) => [id, REAL_ICONS[id]]));
    const ic = Object.fromEntries(all.map((id) => [id, "b64"]));
    const missing = new Proxy({}, { get: () => 0 }) as Record<string, number>;
    for (const d of NEWEST_FIRST) {
      const now = new Date(`${d}T12:00:00`).getTime();
      const r = resolvePalette(envOf(reg, decoded, missing), ic, rankOf(d), now);
      const { palette } = buildPalette(reg2, rankOf(d).map((x) => ({ ...x, info: realInfo(x.appId) })), dayNumber(now));
      expect(r.palette, d).toBe(palette);
    }
    expect(serializeRegistry(reg)).toBe(serializeRegistry(reg2));
  });
});

/* ---------------- 真实的几天（用户机器上的图标信息与每天的帧数） ---------------- */

const real = (...cs: [number, number, number, number, number][]): IconInfo => ({
  kind: "color",
  candidates: cs.map(([l, c, h, share, r]) => ({ l, c, h, share, r })),
});
/** 13 个有图标的应用（其余 6 个没有图标）；数值来自对照图里解码的真实图标 */
const REAL_ICONS: Record<string, IconInfo> = {
  "applicationframehost.exe": real([0.5972, 0.1434, 247.5643, 1, 0.3337]),
  "chatgpt.exe": GREY_ICON,
  "chrome.exe": real([0.628, 0.175, 258.3919, 0.2635, 0.2561], [0.6187, 0.199, 29.4783, 0.2828, 0.7646], [0.8441, 0.1621, 87.0846, 0.2373, 0.7349]),
  "claude.exe": real([0.6816, 0.1336, 39.0966, 1, 0.7954]),
  "docker desktop.exe": real([0.6562, 0.1595, 248.914, 1, 0.7397]),
  "electron.exe": GREY_ICON,
  "explorer.exe": real([0.8522, 0.1544, 87.6424, 0.8291, 0.6104], [0.5499, 0.147, 248.8268, 0.1677, 0.726]),
  "qq.exe": real([0.5757, 0.1961, 25.2137, 0.7611, 0.2789], [0.6443, 0.1206, 79.7749, 0.2389, 0.4555]),
  "telegram.exe": real([0.6431, 0.1282, 237.3041, 1, 0.613]),
  "wechatdataanalysis.exe": real([0.7104, 0.1894, 151.1533, 1, 0.5869]),
  "weixin.exe": real([0.7714, 0.1936, 151.6388, 1, 0.7983]),
  "windowsterminal.exe": GREY_ICON,
  "wxwork.exe": real([0.6622, 0.1748, 250.0098, 0.73, 0.7463]),
};
const realInfo = (id: string) => REAL_ICONS[id] ?? NO_ICON;
/** 每天每个应用的帧数（降序） */
const REAL_DAYS: Record<string, [string, number][]> = {
  "2026-10-20": [
    ["qq.exe", 236],
    ["chrome.exe", 214],
    ["telegram.exe", 201],
    ["chatgpt.exe", 114],
    ["weixin.exe", 62],
    ["explorer.exe", 28],
    ["applicationframehost.exe", 9],
    ["searchhost.exe", 5],
    ["wechatdataanalysis.exe", 4],
    ["un.exe", 2],
    ["msrdc.exe", 2],
    ["weixin_4.1.13.12 (1).exe", 1],
    ["pickerhost.exe", 1],
    ["ssh.exe", 1],
    ["docker desktop.exe", 1],
  ],
  "2026-10-21": [
    ["telegram.exe", 65],
    ["chatgpt.exe", 38],
    ["chrome.exe", 38],
    ["qq.exe", 16],
    ["explorer.exe", 8],
  ],
  "2026-10-24": [
    ["weixin.exe", 407],
    ["telegram.exe", 199],
    ["qq.exe", 153],
    ["chatgpt.exe", 118],
    ["chrome.exe", 107],
    ["explorer.exe", 15],
    ["electron.exe", 8],
    ["wxwork.exe", 4],
    ["applicationframehost.exe", 2],
    ["searchhost.exe", 1],
  ],
  "2026-10-25": [
    ["chatgpt.exe", 92],
    ["weixin.exe", 91],
    ["chrome.exe", 35],
    ["qq.exe", 27],
    ["telegram.exe", 7],
    ["explorer.exe", 2],
    ["windowsterminal.exe", 1],
    ["pickerhost.exe", 1],
  ],
  "2026-11-10": [
    ["chrome.exe", 174],
    ["claude.exe", 162],
    ["electron.exe", 32],
    ["qq.exe", 28],
    ["telegram.exe", 19],
    ["weixin.exe", 13],
    ["chatgpt.exe", 10],
    ["explorer.exe", 5],
  ],
};
const DAY_KEYS = Object.keys(REAL_DAYS).sort();
/** 升级后的真实路径：先打开今天，再往前翻 */
const NEWEST_FIRST = [...DAY_KEYS].reverse();
const rankOf = (d: string): RankedApp[] => REAL_DAYS[d].map(([appId, count]) => ({ appId, count }));
const dayOf = (d: string) => dayNumber(new Date(`${d}T12:00:00`).getTime());

/** 按 order 依次打开各天（登记），再把每天重新看一遍 */
function walk(order: readonly string[]) {
  const reg = createRegistry();
  const during: Record<string, Record<string, string>> = {};
  for (const d of order) {
    const { view } = buildPalette(reg, rankOf(d).map((r) => ({ ...r, info: realInfo(r.appId) })), dayOf(d));
    during[d] = Object.fromEntries(view.colored.map((id) => [id, keyOf(view, id)!]));
  }
  const final: Record<string, Record<string, string>> = {};
  for (const d of DAY_KEYS) {
    const view = assignView(rankOf(d), reg, realInfo);
    final[d] = Object.fromEntries(view.colored.map((id) => [id, keyOf(view, id)!]));
  }
  return { reg, during, final };
}

describe("真实的几天", () => {
  it("10-20（15 个应用）第一次打开：15 个都上色，两两 ΔE ≥ 11.3；Chrome 宝蓝、QQ 深红、Telegram 天蓝、微信薄荷、资源管理器琥珀", () => {
    const reg = createRegistry();
    const { view } = buildPalette(reg, rankOf("2026-10-20").map((r) => ({ ...r, info: realInfo(r.appId) })), dayOf("2026-10-20"));
    expect(view.colored).toHaveLength(15);
    expect(view.grey.size).toBe(0);
    expectDistinct(view, 11.3);
    expect(keyOf(view, "chrome.exe")).toBe("navy");
    expect(keyOf(view, "qq.exe")).toBe("crimson");
    expect(keyOf(view, "telegram.exe")).toBe("sky");
    expect(keyOf(view, "weixin.exe")).toBe("mint");
    expect(keyOf(view, "explorer.exe")).toBe("amber");
    expect(keyOf(view, "chatgpt.exe")).toBe("ink");
    expect(keyOf(view, "wechatdataanalysis.exe")).toBe("forest");
  });

  it("从最近一天往前翻：每天每个应用都上色；登记表 = 12 个正式应用 + 7 个过客", () => {
    const { reg, final } = walk(NEWEST_FIRST);
    for (const d of DAY_KEYS) expect(Object.keys(final[d]).sort(), d).toEqual(REAL_DAYS[d].map(([id]) => id).sort());
    const strong = Object.fromEntries(reg.order.filter((id) => !reg.map.get(id)!.guest).map((id) => [id, regKey(reg, id)]));
    expect(strong).toEqual({
      "chrome.exe": "navy",
      "claude.exe": "coral",
      "qq.exe": "crimson",
      "telegram.exe": "sky",
      "weixin.exe": "mint",
      "explorer.exe": "amber",
      "electron.exe": "ink",
      "chatgpt.exe": "orchid",
      "wxwork.exe": "azure",
      "applicationframehost.exe": "peri",
      "wechatdataanalysis.exe": "forest",
      "searchhost.exe": "plum",
    });
    expect(reg.order.filter((id) => reg.map.get(id)!.guest)).toHaveLength(7);
    // 每天：两两 ΔE ≥ 11.3
    for (const d of DAY_KEYS) expectDistinct(assignView(rankOf(d), reg, realInfo));
  });

  it("从最早一天往后翻：覆盖一样（每天每个应用都上色）", () => {
    const { final } = walk(DAY_KEYS);
    for (const d of DAY_KEYS) expect(Object.keys(final[d])).toHaveLength(REAL_DAYS[d].length);
  });
});

/* ---------------- 首开顺序与时序：颜色不该看运气 ---------------- */

/** 全排列 */
function perms<T>(a: readonly T[]): T[][] {
  if (a.length <= 1) return [[...a]];
  return a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((q) => [x, ...q]));
}
const strongKeys = (reg: Registry) =>
  Object.fromEntries(reg.order.filter((id) => !reg.map.get(id)!.guest).map((id) => [id, regKey(reg, id)]));

describe("首开顺序与时序", () => {
  it("5 天的 120 种首开顺序：有图标颜色的应用每种顺序都拿同一个贴着图标的槽；每天每个应用都上色、两两不同", () => {
    const fixed: Record<string, string> = {
      "chrome.exe": "navy",
      "claude.exe": "coral",
      "qq.exe": "crimson",
      "telegram.exe": "sky",
      "weixin.exe": "mint",
      "explorer.exe": "amber",
      "wechatdataanalysis.exe": "forest",
    };
    const orders = perms(DAY_KEYS);
    expect(orders).toHaveLength(120);
    for (const order of orders) {
      const { reg, final } = walk(order);
      const k = strongKeys(reg);
      for (const [id, key] of Object.entries(fixed)) expect(k[id], `${order.join(",")} ${id}`).toBe(key);
      // 两个蓝色图标（AppFrameHost、企业微信）谁先登记谁拿湖蓝，另一个长春花：都是蓝
      expect(["azure", "peri"]).toContain(k["applicationframehost.exe"]);
      expect(["azure", "peri"]).toContain(k["wxwork.exe"]);
      for (const id of reg.order) {
        const dv = hueDeviation(REAL_ICONS[id] ?? NO_ICON, reg.map.get(id)!.slot);
        if (dv) expect(dv.nearest, `${order.join(",")} ${id}`).toBeLessThan(30);
      }
      for (const d of DAY_KEYS) {
        expect(Object.keys(final[d]), d).toHaveLength(REAL_DAYS[d].length);
        expectDistinct(assignView(rankOf(d), reg, realInfo));
      }
    }
  });

  it("排在前面的应用先登记也一样：Telegram 比 Chrome 多的一天先打开，Chrome 还是宝蓝（不为了和湖蓝拉开换成红 / 琥珀）", () => {
    for (const first of ["2026-10-21", "2026-10-24"]) {
      const reg = createRegistry();
      buildPalette(reg, rankOf(first).map((r) => ({ ...r, info: realInfo(r.appId) })), dayOf(first));
      expect(regKey(reg, "chrome.exe"), first).toBe("navy");
      expect(regKey(reg, "telegram.exe"), first).toBe("sky");
      expect(regKey(reg, "qq.exe"), first).toBe("crimson");
      expect(regKey(reg, "explorer.exe"), first).toBe("amber");
    }
  });

  it("一天超过 16 个应用、登记表里两个应用共用一个槽：并进「其他」的仍是名次最靠后的", () => {
    const reg = createRegistry();
    const col = Array.from({ length: 15 }, (_, i) => ({ appId: `a${i}`, info: solid(SLOTS[i].light) }));
    const g = { appId: "g", info: GREY_ICON };
    const fresh = { appId: "new", info: solid(SLOTS[0].light) };
    buildPalette(reg, [...col, g].map((a, i) => ({ ...a, count: 100 - i })), D0);
    // 第 2 天 a0 不在：new 登记，和 a0 共用深红
    buildPalette(reg, [fresh, ...col.slice(1), g].map((a, i) => ({ ...a, count: 100 - i })), D0 + 1);
    expect(reg.map.get("new")!.slot).toBe(reg.map.get("a0")!.slot);
    // 第 3 天 17 个都在，new 帧数最多
    const ranked = [{ ...fresh, count: 900 }, ...[...col, g].map((a, i) => ({ ...a, count: 100 - i }))];
    const { view } = buildPalette(reg, ranked, D0 + 2);
    expect([...view.grey]).toEqual([["g", "full"]]);
    expect(view.colored).toHaveLength(16);
    expect(view.colored[0]).toBe("new");
    expectDistinct(view);
  });

  it("过客转正：当过客时没图标、现在有图标颜色 → 按图标重挑；灰度过客转正时墨色空着就拿墨色", () => {
    const reg = createRegistry();
    buildPalette(reg, [{ appId: "wx", count: 1, info: NO_ICON }], D0);
    expect(reg.map.get("wx")).toMatchObject({ guest: true, src: "none" });
    expect(regKey(reg, "wx")).toBe("plum");
    buildPalette(reg, [{ appId: "wx", count: 30, info: solid("#07c160") }], D0 + 1);
    expect(reg.map.get("wx")).toMatchObject({ src: "icon" });
    expect(reg.map.get("wx")!.guest).toBeUndefined();
    expect(regKey(reg, "wx")).toBe("mint");
    // 灰度过客：当过客时取了梅（墨色留给正式的灰度应用），转正时墨色没人用 → 墨色
    const reg2 = createRegistry();
    buildPalette(reg2, [...day(["chrome", 50]), { appId: "term", count: 1, info: GREY_ICON }], D0);
    expect(regKey(reg2, "term")).toBe("plum");
    buildPalette(reg2, [{ appId: "term", count: 40, info: GREY_ICON }], D0 + 1);
    expect(reg2.map.get("term")!.slot).toBe(INK);
    // 有图标颜色的过客转正：图标来源没变，记住的槽没人占 → 原样留下
    const reg3 = createRegistry();
    buildPalette(reg3, [{ appId: "tg", count: 1, info: solid("#2aabee") }], D0);
    const s = reg3.map.get("tg")!.slot;
    registerBatch(reg3, [{ appId: "tg", info: solid("#2aabee") }], rank(["tg", 9]), D0 + 1);
    expect(reg3.map.get("tg")).toMatchObject({ slot: s, src: "icon" });
  });

  describe("hook 的时序（resolvePalette）", () => {
    const NOW = new Date(2026, 10, 11, 9).getTime();
    const envOf = (reg: Registry, dec: Record<string, IconInfo | undefined>, miss: Record<string, number> = {}, none: string[] = []): ResolveEnv => ({
      registry: reg,
      decoded: (id) => dec[id],
      missingSince: (id) => miss[id],
      noIcon: (id) => none.includes(id),
    });
    const allIcons = Object.fromEntries(Object.keys(REAL_ICONS).map((id) => [id, "b64"]));
    const ideal = (d: string) => {
      const reg = createRegistry();
      buildPalette(reg, rankOf(d).map((r) => ({ ...r, info: realInfo(r.appId) })), dayOf(d));
      return reg;
    };

    it("图标晚到（等过了兜底时间，先按「没图标」登记）：图标到了以后，有图标颜色的应用都回到按图标挑的槽", () => {
      for (const d of ["2026-11-10", "2026-10-20", "2026-10-24"]) {
        const rk = rankOf(d);
        const reg = createRegistry();
        const miss = Object.fromEntries(rk.map((r) => [r.appId, NOW - GRACE_MS - 1]));
        resolvePalette(envOf(reg, {}, miss), {}, rk, NOW, dayOf(d) * 86400000);
        expect(Object.values(strongKeys(reg)).length).toBeGreaterThan(0);
        // 图标陆续到了、都解码好了
        for (let i = 0; i < 3; i++) resolvePalette(envOf(reg, REAL_ICONS, miss), allIcons, rk, NOW + 1000 * (i + 1));
        const want = strongKeys(ideal(d));
        const got = strongKeys(reg);
        for (const id of Object.keys(want)) if (REAL_ICONS[id]?.kind === "color") expect(got[id], `${d} ${id}`).toBe(want[id]);
        expectDistinct(assignView(rk, reg, realInfo));
      }
    });

    it("过客的图标先解完、正式应用还在解码：过客先不记槽；都解完后每个应用的槽和一次解完一样", () => {
      for (const d of ["2026-10-20", "2026-10-24", "2026-10-25"]) {
        const rk = rankOf(d);
        const early: Record<string, IconInfo> = {};
        for (const r of rk) if (r.count < 3 && REAL_ICONS[r.appId]) early[r.appId] = REAL_ICONS[r.appId];
        const none = rk.filter((r) => !REAL_ICONS[r.appId]).map((r) => r.appId);
        const reg = createRegistry();
        const r1 = resolvePalette(envOf(reg, early, {}, none), allIcons, rk, NOW);
        for (const id of r1.palette.colored) expect(reg.map.get(id)?.guest, `${d} ${id}`).not.toBe(true);
        resolvePalette(envOf(reg, REAL_ICONS, {}, none), allIcons, rk, NOW);
        const want = ideal(d);
        for (const id of want.order) expect(regKey(reg, id), `${d} ${id}`).toBe(regKey(want, id));
      }
    });

    it("App 说了「拿不到图标」（markIconMissing）的应用不用等：当场按「没图标」登记，不挡后面的应用", () => {
      const reg = createRegistry();
      const rk = rank(["searchhost", 20], ["claude", 9]);
      const waiting = resolvePalette(envOf(reg, { claude: INFO.claude }), { claude: "l" }, rk, NOW);
      expect(waiting.waiting).toEqual(["searchhost"]);
      expect(waiting.palette.colored).toEqual([]);
      const r = resolvePalette(envOf(reg, { claude: INFO.claude }, {}, ["searchhost"]), { claude: "l" }, rk, NOW);
      expect(r.waiting).toEqual([]);
      expect(r.palette.colored).toEqual(["searchhost", "claude"]);
      expect(reg.map.get("searchhost")!.src).toBe("none");
    });

    it("「最近出现的日子」记的是视图那一天，不是哪天看的；翻看更早的一天不会往回改", () => {
      const reg = createRegistry();
      const env = envOf(reg, { chrome: CHROME });
      const d1 = new Date(2026, 9, 20, 12).getTime();
      resolvePalette(env, { chrome: "c" }, rank(["chrome", 9]), NOW, d1);
      expect(reg.map.get("chrome")!.seen).toBe(dayNumber(d1));
      const d2 = new Date(2026, 10, 10, 12).getTime();
      resolvePalette(env, { chrome: "c" }, rank(["chrome", 9]), NOW, d2);
      expect(reg.map.get("chrome")!.seen).toBe(dayNumber(d2));
      resolvePalette(env, { chrome: "c" }, rank(["chrome", 9]), NOW, d1);
      expect(reg.map.get("chrome")!.seen).toBe(dayNumber(d2));
    });
  });
});

/* ---------------- 和 stackBin 一起：柱子里真正挨着的两段 ---------------- */

describe("活动条里挨着的两段", () => {
  it("按 stackBin 实际切出来的段（DPR 1.25 的几何）：挨着的两个应用两个主题 ΔE 都 ≥ 11", () => {
    const { reg } = walk(NEWEST_FIRST);
    const rnd = rng(3);
    let pairs = 0;
    for (const d of DAY_KEYS) {
      const ranked = rankOf(d);
      const view = assignView(ranked, reg, realInfo);
      const total = ranked.reduce((s, r) => s + r.count, 0);
      for (let k = 0; k < 150; k++) {
        // 一根柱子：按当天的帧数比例抽 1–40 帧
        const n = 1 + Math.floor(rnd() * 40);
        const counts = new Map<string, number>();
        for (let f = 0; f < n; f++) {
          let x = rnd() * total;
          const r = ranked.find((a) => (x -= a.count) < 0) ?? ranked[0];
          counts.set(r.appId, (counts.get(r.appId) ?? 0) + 1);
        }
        const apps = [...counts].map(([appId, count]) => ({ appId, count })).sort((a, b) => b.count - a.count);
        const bin: Bin = { count: n, apps };
        const segs = stackBin(bin, bin, view.colored, { height: barPx(n, 40, 1.25), gap: 2, min: 3 });
        const keys = segs.filter((s) => s.key !== SEG_GHOST).map((s) => s.key);
        for (let i = 1; i < keys.length; i++) {
          if (keys[i] === SEG_OTHER || keys[i - 1] === SEG_OTHER) continue;
          const dd = pairDistance(SLOTS[view.slots.get(keys[i - 1])!], SLOTS[view.slots.get(keys[i])!]);
          for (const t of THEMES) expect(dd[t].normal, `${d} ${keys[i - 1]}/${keys[i]} ${t}`).toBeGreaterThanOrEqual(11);
          pairs++;
        }
      }
    }
    expect(pairs).toBeGreaterThan(200);
  });
});

/* ---------------- 确定性与速度 ---------------- */

describe("确定性与速度", () => {
  it("同样的翻看顺序 → 一模一样的登记表", () => {
    expect(serializeRegistry(walk(NEWEST_FIRST).reg)).toBe(serializeRegistry(walk(NEWEST_FIRST).reg));
  });

  it("每个视图远低于 1 ms；第一次登记 30 个应用也很快（在渲染里同步跑）", () => {
    const { reg } = walk(NEWEST_FIRST);
    const ranked = rankOf("2026-10-20");
    let t0 = performance.now();
    for (let i = 0; i < 500; i++) assignView(ranked, reg, realInfo);
    expect((performance.now() - t0) / 500).toBeLessThan(1);
    const rnd = rng(9);
    const apps = Array.from({ length: 30 }, (_, i) => ({
      appId: `n${i}`,
      count: 300 - i * 9,
      info: i % 7 === 3 ? GREY_ICON : solid(SLOTS[Math.floor(rnd() * 15)].light),
    }));
    t0 = performance.now();
    buildPalette(createRegistry(), apps, D0);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

/* ---------------- theme.css 同步 ---------------- */

describe("和 theme.css 的 token 一致", () => {
  const css = readFileSync(new URL("../theme.css", import.meta.url), "utf8");
  const block = (sel: string) => {
    const i = css.indexOf(`${sel} {`);
    expect(i, sel).toBeGreaterThanOrEqual(0);
    return css.slice(i, css.indexOf("\n}", i));
  };
  const val = (b: string, name: string) => {
    const m = new RegExp(`${name}:\\s*([^;]+);`).exec(b);
    expect(m, name).not.toBeNull();
    return m![1].trim();
  };
  it("活动条底色、墨色、「其他」（两种灰）/ 幽灵的墨色占比；活动条的「其他」用 --scrub-rest", () => {
    for (const [theme, sel] of [
      ["light", ':root[data-theme="light"]'],
      ["dark", ':root[data-theme="dark"]'],
    ] as const) {
      let b = block(sel);
      if (theme === "light" && !b.includes("--bg-canvas")) b = block(":root");
      expect(val(b, "--bg-canvas").toLowerCase()).toBe(SCRUB_BG[theme]);
      expect(val(b, "--ink").split(/\s+/).map(Number)).toEqual([...INK_RGB[theme]]);
      expect(Number(val(b, "--scrub-a-bar"))).toBe(SCRUB_A[theme].bar);
      expect(Number(val(b, "--scrub-a-rest"))).toBe(SCRUB_A[theme].rest);
      expect(Number(val(b, "--scrub-a-ghost"))).toBe(SCRUB_A[theme].ghost);
    }
    expect(css).toMatch(/--scrub-rest:\s*color-mix\(in srgb, rgb\(var\(--ink\)\) calc\(var\(--scrub-a-rest\) \* 100%\), var\(--scrub-bg\)\);/);
    const tl = readFileSync(new URL("./timeline.css", import.meta.url), "utf8");
    expect(tl).toMatch(/\.sc-s\.o \{ background: var\(--scrub-rest\); \}/);
  });
});
