/**
 * 应用配色：活动条的堆叠柱、应用分布的色键都按应用图标取色。
 * 目标：尽可能让每个应用都有自己的颜色；同一天里出现的任意两个应用一定不同色；一个应用每天都是同一个颜色。
 *
 * 思路：不再给每个应用现算一个颜色、再挑出分得开的几个上色（那样一天只有 2–4 个应用有颜色），
 * 而是用一套事先验证过的**固定调色板：15 个彩色槽 + 1 个墨色**。任意两个槽两个主题都分得开，
 * 所以同一天的应用只要各占一个槽，两两不同色就是构造保证的，视图里不用再淘汰谁。
 *
 * 1 · 取色 extractIcon —— 图标缩到 32×32，在 OKLab 里按色相（36 桶 × 10°）聚类：
 *     - 透明（α<0.5）、近黑（L<0.25）、近白 / 灰（色度 C<0.05）的像素不参与；
 *     - 权重 = 不透明度 × 色度 × 位置（越靠中心越重：图标的主体一般在中间，四角常是底板）；
 *     - 最多 3 个候选色（各占彩色权重 ≥15%，色相彼此相距 ≥35°），按权重排；
 *     - 彩色像素不到不透明面积的 6% → 灰度图标（Codex、Electron、Windows Terminal 这类黑白灰图标）。
 *     多色图标（没有哪个颜色过半、又有 3 个候选）取最靠中心的那簇当首选：Chrome = 中间的蓝心。
 *
 * 2 · 槽位 SLOTS —— 色系 × 深（D）/ 中（M）/ 亮（B）三层，两个主题各自一套 hex：
 *       深：深红 墨绿 宝蓝 紫 梅；中：青 湖蓝；亮：珊瑚 琥珀 黄绿 薄荷 天蓝 长春花 兰紫 玫粉；
 *       + 墨色（浅色主题石墨、深色主题浅灰），给黑白灰图标。
 *     实测（appColor.test.ts 逐条核对）：
 *       - 任意两个槽，正常视觉 ΔE（OKLab × 100，两个主题取小）≥ 11.3；120 对里 22 对在 11.3–15 之间；
 *       - 每个槽离「其他」灰 / 幽灵段 ΔE ≥ 14（离活动条退后一档的浅灰「其他」≥ 15.6）；对活动条底色浅色 ≥ 2.26:1、深色 ≥ 3.02:1；
 *       - 彩色槽都在 dataviz 的明度带里（浅 .43–.77、深 .48–.67），色度 ≥ .10；没有棕 / 橄榄色
 *         （色相 35–70° 的 L ≥ .55，70–115° 的 L ≥ .60）。
 *     为什么是 15 + 1、地板 11：在这些约束下数值优化，槽越多最小距离越小（12 个 ≈ 13.6，16 个 ≈ 11.3，
 *     18 个只剩 ≈ 8.8，细柱上就分不清了）；原来第 16 个彩色槽是棕色（赭），去掉了。一天最多 16 个应用各有颜色。
 *     色盲（红 / 绿色盲模拟）ΔE 只做次要目标：最差的几对只有 ≈ 4，挑槽时当平手裁判；
 *     靠段间 2 个设备像素的底色空隙、悬停 / 键盘提示框、「全部应用」弹层（图例，逐行写名字）兜底，
 *     **不因为色盲距离不够就把应用变灰**。
 *
 * 3 · 登记 registerBatch —— 颜色跟着应用走，不跟着名次走（dataviz：Color follows the entity, never its rank）：
 *     应用第一次在某个视图里有 ≥ 3 帧时登记一次，从此每天都是这个槽（localStorage 持久化，存槽的键）。
 *     同一个视图里要登记的新应用**整批一起挑槽**（chooseBatch），谁先登记都一样：
 *       a. 匈牙利算法只看图标代价 iconCost：图标候选色到槽的色相差（每 8° 记 1）+ 明度层不符（≤ 1.5）
 *          + 次要候选的起步价（2–4：Chrome 的红块、黄块不该和中间的蓝心差不多便宜）；共用今天不在的应用的槽 +8 起；
 *       b. 再为了让同一天在场的应用彼此拉开（「不好分」SLOT_NEAR：ΔE 低于 15 的差值，只差色相的 7 对再 +4，按两者帧数加权）
 *          挪动 / 互换，但有图标颜色的应用只在「同色系」里挪（图标代价不超过 a 的结果 + 1.5）：只挑深浅（天蓝 / 湖蓝），
 *          从不为了拉开把应用推到别的色相去——以前一个一个登记时，Telegram 先登记拿了湖蓝，Chrome 就被挤成深红 / 琥珀。
 *     灰度 / 没图标的应用在有图标颜色的之后挑（它们对槽没有偏好，不抢图标应用想要的槽）：
 *     灰度图标第一个拿墨色；之后的灰度图标和没图标的应用按「备用顺序」取空槽（不常被图标用到的色系在前，蓝色系最后），
 *     「不好分」的代价加倍。槽被今天在场的应用占着 → 不能用；被今天不在的应用占着 → 久不出现的先让。
 *
 * 4 · 视图 assignView —— 每个视图（一天）里：
 *       d. 先数：要上色的应用比槽多（一天超过 16 个）→ 名次最靠后的并进「其他」（提示框、弹层照样列名字）；
 *       a. 已登记的应用各回各的槽；两个应用登记在同一个槽又同一天出现时，当天 ≥ 3 帧的优先，再按登记顺序；
 *       b. 被挤出来的应用在剩下的空槽里做最优分配（匈牙利算法），代价只看它的偏好表 + 和留下的应用「不好分」的程度；
 *       c. 过客（这一天只有 1–2 帧、从没到过 3 帧的应用）填剩下的空槽：上次用过的槽空着就还用它，
 *          否则按图标就近（借用今天不在的已登记应用的槽多记 3）；过客记进登记表（guest），但不占槽、不挡任何人登记。
 *     名次只决定槽用完时谁并进「其他」——名次互换、帧数变化、多了少了过客，都不会让已登记的应用换颜色。
 *     还没登记的应用（图标还在解码 / 还在等）先并进「其他」，登记后才上色。
 *     图标拿不到的应用由 App 告诉这里（markIconMissing），不用干等；等图标期间调色板会替它要一次图标（setIconRequester）。
 *
 * 图标只在要登记新应用 / 给过客挑槽时才解码（已登记的应用直接读登记表），几个图标同时解完只通知一次。
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

/* ======================= 1 · 色彩数学 ======================= */

type Vec3 = [number, number, number];
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const s2lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function linToOklab([r, g, b]: Vec3): Vec3 {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const hueOf = (a: number, b: number) => ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;

function hexToLin(hex: string): Vec3 {
  const n = parseInt(hex.slice(1, 7), 16);
  return [s2lin(((n >> 16) & 255) / 255), s2lin(((n >> 8) & 255) / 255), s2lin((n & 255) / 255)];
}

/** hex → [L, C, h]（OKLCH） */
export function oklch(hex: string): Vec3 {
  const [L, a, b] = linToOklab(hexToLin(hex));
  return [L, Math.hypot(a, b), hueOf(a, b)];
}

const luminance = ([r, g, b]: Vec3) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** WCAG 2 对比度 */
export function contrast(a: string, b: string): number {
  const x = luminance(hexToLin(a));
  const y = luminance(hexToLin(b));
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Machado, Oliveira & Fernandes (2009)，严重度 1.0，作用在线性 RGB 上（与 dataviz 校验脚本一致） */
const MACHADO = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
} as const;

export type Vision = "normal" | "protan" | "deutan";

const labCache = new Map<string, Record<Vision, Vec3>>();
function labs(hex: string): Record<Vision, Vec3> {
  let v = labCache.get(hex);
  if (!v) {
    const rgb = hexToLin(hex);
    const sim = (M: readonly (readonly number[])[]): Vec3 => [
      clamp(M[0][0] * rgb[0] + M[0][1] * rgb[1] + M[0][2] * rgb[2], 0, 1),
      clamp(M[1][0] * rgb[0] + M[1][1] * rgb[1] + M[1][2] * rgb[2], 0, 1),
      clamp(M[2][0] * rgb[0] + M[2][1] * rgb[1] + M[2][2] * rgb[2], 0, 1),
    ];
    v = {
      normal: linToOklab(rgb),
      protan: linToOklab(sim(MACHADO.protan)),
      deutan: linToOklab(sim(MACHADO.deutan)),
    };
    labCache.set(hex, v);
  }
  return v;
}

/** OKLab 欧氏距离 × 100；vision 给定时先做色觉缺陷模拟 */
export function deltaE(a: string, b: string, vision: Vision = "normal"): number {
  const p = labs(a)[vision];
  const q = labs(b)[vision];
  return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

export const hueDist = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/* ======================= 2 · 底色与保留色 ======================= */

export type Theme = "light" | "dark";
export const THEMES: readonly Theme[] = ["light", "dark"];

/**
 * 活动条用到的不透明色，按 theme.css 的 token 公式算出来（墨色 × 占比 合成到 --scrub-bg）。
 * 这几个数是 theme.css 里 --bg-canvas / --ink / --scrub-a-bar / --scrub-a-rest / --scrub-a-ghost 的副本：
 * appColor.test.ts 会解析 theme.css 核对，改了 token 忘了改这里测试就会挂。
 */
export const INK_RGB: Readonly<Record<Theme, Vec3>> = { light: [20, 20, 19], dark: [250, 249, 245] };
export const SCRUB_A: Readonly<Record<Theme, { bar: number; rest: number; ghost: number }>> = {
  light: { bar: 0.36, rest: 0.24, ghost: 0.15 },
  dark: { bar: 0.3, rest: 0.22, ghost: 0.15 },
};
export const SCRUB_BG: Readonly<Record<Theme, string>> = { light: "#efece3", dark: "#0a0a09" };
function mixInk(theme: Theme, a: number): string {
  const bg = parseInt(SCRUB_BG[theme].slice(1), 16);
  const ch = [(bg >> 16) & 255, (bg >> 8) & 255, bg & 255];
  return `#${INK_RGB[theme]
    .map((c, i) =>
      Math.round(c * a + ch[i] * (1 - a))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
/** 中性灰柱（--scrub-bar）：动态页的「其他」、活动条筛选时命中的「其他」段。彩色必须和它分得开 */
export const SCRUB_OTHER: Readonly<Record<Theme, string>> = {
  light: mixInk("light", SCRUB_A.light.bar),
  dark: mixInk("dark", SCRUB_A.dark.bar),
};
/** 活动条的「其他」段（--scrub-rest，比 --scrub-bar 退后一档）：彩色必须和它分得开 */
export const SCRUB_REST: Readonly<Record<Theme, string>> = {
  light: mixInk("light", SCRUB_A.light.rest),
  dark: mixInk("dark", SCRUB_A.dark.rest),
};
/** 幽灵段（--scrub-ghost，筛选未命中的部分） */
export const SCRUB_GHOST: Readonly<Record<Theme, string>> = {
  light: mixInk("light", SCRUB_A.light.ghost),
  dark: mixInk("dark", SCRUB_A.dark.ghost),
};

/** 一对颜色（两个主题） */
export type Pair = { light: string; dark: string };

/** 「其他」（两种灰）、幽灵段：每个视图都有，彩色不许靠近 */
export const RESERVED: readonly Pair[] = [
  { light: SCRUB_REST.light, dark: SCRUB_REST.dark },
  { light: SCRUB_OTHER.light, dark: SCRUB_OTHER.dark },
  { light: SCRUB_GHOST.light, dark: SCRUB_GHOST.dark },
];

/** 两个颜色在两个主题、三种视觉下的距离 */
export function pairDistance(a: Pair, b: Pair): Record<Theme, Record<Vision, number>> {
  const one = (t: Theme) => ({
    normal: deltaE(a[t], b[t]),
    protan: deltaE(a[t], b[t], "protan"),
    deutan: deltaE(a[t], b[t], "deutan"),
  });
  return { light: one("light"), dark: one("dark") };
}

/* ======================= 3 · 取色 ======================= */

export type Candidate = {
  /** 图标里这一簇颜色的 OKLCH（加权平均） */
  l: number;
  c: number;
  h: number;
  /** 占全部彩色权重的比例 */
  share: number;
  /** 离图标中心的平均距离（0 = 正中，1 = 内切圆边） */
  r: number;
};

/** color = 有彩色候选；grey = 黑白灰图标；none = 没有图标 / 解不出来 */
export type IconInfo =
  | { kind: "color"; candidates: readonly Candidate[] }
  | { kind: "grey" }
  | { kind: "none" };

export const GREY_ICON: IconInfo = Object.freeze({ kind: "grey" });
export const NO_ICON: IconInfo = Object.freeze({ kind: "none" });

const HUE_BINS = 36;
const PIXEL_MIN_L = 0.25;
const PIXEL_MIN_C = 0.05;
const GREY_AREA = 0.06;
const MIN_SHARE = 0.15;
const MIN_HUE_GAP = 35;
const CENTER_BOOST = 1.5;
/** 首选占比低于这个、又有 3 个候选 = 多色图标，改取最靠中心的那簇 */
const DOMINANT = 0.5;

/**
 * RGBA 像素（行优先，默认正方形）→ 图标的颜色信息。纯函数，测试与对照图直接喂合成像素。
 */
export function extractIcon(px: ArrayLike<number>, width = Math.round(Math.sqrt(px.length / 4))): IconInfo {
  const n = Math.floor(px.length / 4);
  const w = Math.max(1, width);
  const hgt = Math.max(1, Math.ceil(n / w));
  const cx = (w - 1) / 2;
  const cy = (hgt - 1) / 2;
  const R = Math.max(1, Math.min(w, hgt) / 2);

  const W = new Float64Array(HUE_BINS);
  const SL = new Float64Array(HUE_BINS);
  const SA = new Float64Array(HUE_BINS);
  const SB = new Float64Array(HUE_BINS);
  const SC = new Float64Array(HUE_BINS);
  const SR = new Float64Array(HUE_BINS);
  let opaque = 0;
  let colourArea = 0;
  let total = 0;

  for (let p = 0; p < n; p++) {
    const i = p * 4;
    const alpha = px[i + 3] / 255;
    if (alpha < 0.5) continue;
    opaque += alpha;
    const [L, a, b] = linToOklab([s2lin(px[i] / 255), s2lin(px[i + 1] / 255), s2lin(px[i + 2] / 255)]);
    const C = Math.hypot(a, b);
    if (L < PIXEL_MIN_L || C < PIXEL_MIN_C) continue;
    colourArea += alpha;
    const r = Math.hypot((p % w) - cx, Math.floor(p / w) - cy) / R;
    const weight = alpha * Math.min(C, 0.25) * (1 + CENTER_BOOST * Math.max(0, 1 - r));
    const k = Math.floor(hueOf(a, b) / (360 / HUE_BINS)) % HUE_BINS;
    W[k] += weight;
    SL[k] += L * weight;
    SA[k] += a * weight;
    SB[k] += b * weight;
    SC[k] += C * weight;
    SR[k] += r * weight;
    total += weight;
  }
  if (!opaque) return NO_ICON;
  if (colourArea < opaque * GREY_AREA || total <= 0) return GREY_ICON;

  const at = (k: number) => (k + HUE_BINS) % HUE_BINS;
  const used = new Uint8Array(HUE_BINS);
  const out: Candidate[] = [];
  for (let guard = 0; guard < HUE_BINS && out.length < 3; guard++) {
    // 平滑后的峰：相邻桶各算一半，避免一簇颜色正好跨在桶边上被劈成两半
    let best = -1;
    let bestV = 0;
    for (let k = 0; k < HUE_BINS; k++) {
      if (used[k]) continue;
      const v = W[k] + 0.5 * ((used[at(k - 1)] ? 0 : W[at(k - 1)]) + (used[at(k + 1)] ? 0 : W[at(k + 1)]));
      if (v > bestV) {
        bestV = v;
        best = k;
      }
    }
    if (best < 0) break;
    let cw = 0;
    let cl = 0;
    let ca = 0;
    let cb = 0;
    let cc = 0;
    let cr = 0;
    for (let d = -2; d <= 2; d++) {
      const k = at(best + d);
      if (used[k]) continue;
      used[k] = 1;
      cw += W[k];
      cl += SL[k];
      ca += SA[k];
      cb += SB[k];
      cc += SC[k];
      cr += SR[k];
    }
    if (cw <= 0) continue;
    const cand: Candidate = { l: cl / cw, c: cc / cw, h: hueOf(ca, cb), share: cw / total, r: cr / cw };
    const near = out.find((o) => hueDist(o.h, cand.h) < MIN_HUE_GAP);
    if (near) {
      near.share += cand.share; // 同一色系的渐变尾巴：并进去，不单独占一个候选
      continue;
    }
    if (out.length && cand.share < MIN_SHARE) break;
    out.push(cand);
  }
  out.sort((p, q) => q.share - p.share);
  if (out.length >= 3 && out[0].share < DOMINANT) {
    // 多色图标：最靠中心的那簇提到第一（Chrome 的蓝心），其余仍按占比
    let k = 0;
    for (let j = 1; j < out.length; j++) if (out[j].r < out[k].r) k = j;
    if (k) out.unshift(...out.splice(k, 1));
  }
  return { kind: "color", candidates: out };
}

/* ======================= 4 · 槽位调色板 ======================= */

/** D = 深、M = 中、B = 亮、N = 墨色 */
export type Tier = "D" | "M" | "B" | "N";
export type Slot = Pair & {
  /** 持久化用的键：以后微调 hex 键不变，登记表照样有效 */
  key: string;
  /** 中文色名（对照图 / 调试用） */
  name: string;
  tier: Tier;
  /** OKLCH 色相（两个主题共用） */
  h: number;
  /** 灰度图标 / 没图标的应用取空槽时的先后：小的先用（图标少见的色系在前，蓝色系最后） */
  spare: number;
};

/**
 * 15 个彩色槽 + 墨色。两个主题的值分别调过（数值优化后取整到 hex，再逐对核对），注释：OKLCH L / C · 对底色对比度。
 * 顺序就是平手时的先后。改任何一个值都要重跑 appColor.test 的调色板核对
 * （任意两槽 ΔE ≥ 11、离「其他」/ 幽灵 ≥ 14、对比度、明度带、色度、不出棕 / 橄榄）。
 */
export const SLOTS: readonly Slot[] = Object.freeze(
  (
    [
      // key        名字      层   色相    浅色主题    深色主题   备用序
      ["crimson", "深红", "D", 21.5, "#c22336", "#cb2d3d", 10], // L .53 C .192 4.96:1 · L .55 C .193 3.76:1
      ["forest", "墨绿", "D", 141.8, "#0a6600", "#107303", 7], //   L .44 C .149 6.10:1 · L .48 C .160 3.28:1
      ["navy", "宝蓝", "D", 261.9, "#154ebd", "#215bcb", 14], //    L .46 C .184 6.22:1 · L .50 C .184 3.23:1
      ["violet", "紫", "D", 302.3, "#6b34a4", "#7742b2", 2], //     L .46 C .173 6.70:1 · L .50 C .172 3.02:1
      ["plum", "梅", "D", 343.3, "#822c65", "#953e76", 0], //       L .44 C .135 7.12:1 · L .50 C .135 3.05:1
      ["teal", "青", "M", 171.5, "#008569", "#00896d", 4], //       L .55 C .107 3.90:1 · L .56 C .109 4.53:1
      ["azure", "湖蓝", "M", 232.6, "#0081af", "#007eab", 13], //   L .57 C .116 3.74:1 · L .56 C .114 4.31:1
      ["coral", "珊瑚", "B", 35.6, "#ef7e61", "#de7054", 9], //    L .71 C .146 2.27:1 · L .67 C .144 6.18:1
      ["amber", "琥珀", "B", 78.6, "#b37e00", "#ae7900", 8], //     L .63 C .131 3.01:1 · L .61 C .128 5.22:1
      ["lime", "黄绿", "B", 119.2, "#92a818", "#8ba100", 5], //     L .69 C .156 2.27:1 · L .67 C .157 6.79:1
      ["mint", "薄荷", "B", 162.8, "#00b47d", "#00af7a", 11], //    L .68 C .148 2.27:1 · L .67 C .144 6.99:1
      ["sky", "天蓝", "B", 231.8, "#00aae4", "#00a2d9", 12], //     L .69 C .141 2.26:1 · L .67 C .136 6.76:1
      ["peri", "长春花", "B", 274.4, "#6d7dec", "#6878e7", 6], //   L .63 C .166 3.07:1 · L .61 C .167 5.12:1
      ["orchid", "兰紫", "B", 316.1, "#ae6cc7", "#ab63c6", 1], //   L .64 C .148 3.08:1 · L .62 C .161 5.03:1
      ["pink", "玫粉", "B", 354.9, "#e45396", "#de4d91", 3], //     L .65 C .190 2.97:1 · L .64 C .191 5.26:1
      // 墨色：灰度图标专用。浅色石墨 L .36、深色浅灰 L .76：在彩色明度带外，离「其他」灰 ΔE ≥ 30，深色下也不至于比彩色亮一大截
      ["ink", "墨", "N", 85, "#3e3d3a", "#b3b1ad", 15],
    ] as const
  ).map(([key, name, tier, h, light, dark, spare]) => Object.freeze({ key, name, tier, h, light, dark, spare } as Slot)),
);

const SLOT_COUNT = SLOTS.length;
/** 墨色槽的下标 */
export const INK = SLOTS.findIndex((s) => s.key === "ink");
const SLOT_BY_KEY = new Map(SLOTS.map((s, i) => [s.key, i]));

/** 槽与槽在两个主题里正常视觉 ΔE 的较小值（预先算好） */
export const SLOT_DE: readonly (readonly number[])[] = SLOTS.map((a) =>
  SLOTS.map((b) => (a === b ? 0 : Math.min(deltaE(a.light, b.light), deltaE(a.dark, b.dark)))),
);

/** 槽与槽在两个主题、红 / 绿色盲模拟下 ΔE 的最小值（只做次要目标：挑槽时的平手裁判） */
export const SLOT_CVD: readonly (readonly number[])[] = SLOTS.map((a) =>
  SLOTS.map((b) =>
    a === b ? 0 : Math.min(...THEMES.flatMap((t) => [deltaE(a[t], b[t], "protan"), deltaE(a[t], b[t], "deutan")])),
  ),
);

/** 调参集中在这里（理由见文件头） */
const TUNE = {
  /** 当天帧数达到这个才登记（几帧散在各处的一次性程序当过客，不占槽） */
  minFrames: 3,
  /** 同一天在场的两个应用希望拉开到的 ΔE（低于它按差值记罚分） */
  touch: 15,
  touchW: 0.8,
  /** 只差色相的一对（明度差 < hueOnlyL、ΔE < hueOnlyDE：兰紫 / 长春花、宝蓝 / 紫这类）在 6px 宽的细柱上最难分：再记这么多（ΔE 单位） */
  hueOnly: 4,
  hueOnlyL: 5,
  hueOnlyDE: 13,
  /** 色盲 ΔE 低于 cvd 时的小罚分：只在几个槽代价相近时起作用，从不让应用变灰 */
  cvd: 8,
  cvdW: 0.15,
  /** 图标代价：色相每差这么多度记 1 */
  hueStep: 8,
  /** 图标代价：明度层完全不符（深 ↔ 亮）记这么多 */
  tierW: 1.5,
  /** 图标代价：用次要候选色（Chrome 的红 / 黄、QQ 的黄脚）的起步价，按占比再加 0–2 */
  second: 2,
  /** 「同色系」：图标代价比自己的最优槽多不到这么多（≈ 色相差 12°）。为了和别的应用拉开，只在同色系里挑深浅，不换色相 */
  family: 1.5,
  /** 槽已被（今天不在的）应用占用：+share；占用者最近出现过再加 recent × e^(−天数 / 30) */
  share: 8,
  recent: 4,
  /** 空槽备用顺序每一位记这么多（灰度 / 没图标的应用） */
  spareW: 0.35,
  /** 视图里被挤出来 / 过客：和已经占了槽的应用「不好分」每一点记这么多（不按帧数加权，和名次无关） */
  nearW: 0.25,
  nearCvdW: 0.05,
  /** 过客借用一个（今天不在的）已登记应用的槽：多记这么多（≈ 色相偏 24°），先用谁都没登记过的空槽 */
  borrow: 3,
  /** 偏好表留几个槽 */
  prefLen: 6,
};
export const MIN_FRAMES = TUNE.minFrames;

/** 槽与槽在两个主题里明度差（OKLCH L × 100）的较小值 */
const SLOT_DL: readonly (readonly number[])[] = SLOTS.map((a) =>
  SLOTS.map((b) => Math.min(...THEMES.map((t) => Math.abs(oklch(a[t])[0] - oklch(b[t])[0]) * 100))),
);

/**
 * 两个槽同一天出现时「不好分」的程度（ΔE 单位，0 = 分得开）：ΔE 低于 touch 的差值；只差色相的一对再 + hueOnly。
 * SLOT_NEAR_CVD：色盲 ΔE 低于 cvd 的差值（次要）。
 */
export const SLOT_NEAR: readonly (readonly number[])[] = SLOTS.map((_, i) =>
  SLOTS.map((__, j) =>
    i === j
      ? 0
      : Math.max(0, TUNE.touch - SLOT_DE[i][j]) +
        (SLOT_DL[i][j] < TUNE.hueOnlyL && SLOT_DE[i][j] < TUNE.hueOnlyDE ? TUNE.hueOnly : 0),
  ),
);
const SLOT_NEAR_CVD: readonly (readonly number[])[] = SLOTS.map((_, i) =>
  SLOTS.map((__, j) => (i === j ? 0 : Math.max(0, TUNE.cvd - SLOT_CVD[i][j]))),
);

/** 槽的明度在彩色明度带里的位置（0 深 – 1 亮），按浅色主题算 */
const slotPos = SLOTS.map((s) => clamp((oklch(s.light)[0] - 0.43) / 0.29, 0, 1));
/** 图标原本的明度 → 0–1 */
const iconPos = (L: number) => clamp((L - 0.45) / 0.4, 0, 1);

/** 图标到槽的代价：0 = 槽就是图标首选色；每 8° 色相 ≈ 1；明度层不符 ≤ 1.5；次要候选按占比 +2–4 */
export function iconCost(info: IconInfo, slot: number): number {
  if (slot === INK) return info.kind === "grey" ? 0 : 50;
  if (info.kind !== "color" || !info.candidates.length) return TUNE.spareW * SLOTS[slot].spare;
  const top = Math.max(...info.candidates.map((c) => c.share), 1e-9);
  let best = Infinity;
  info.candidates.forEach((cd, k) => {
    // 次要候选：起步价 second（Chrome 的红块、黄块不该和中间的蓝心差不多便宜），占比越小越贵（文件夹上的蓝条）
    const base = k === 0 ? 0 : TUNE.second + 2 * (1 - Math.min(1, cd.share / top));
    const cost =
      base + hueDist(cd.h, SLOTS[slot].h) / TUNE.hueStep + Math.abs(iconPos(cd.l) - slotPos[slot]) * TUNE.tierW;
    if (cost < best) best = cost;
  });
  return best;
}

/** 槽离图标颜色多远（度）：首选候选 / 最近的候选。灰度、没图标、墨色 = null */
export function hueDeviation(info: IconInfo, slot: number): { primary: number; nearest: number } | null {
  if (info.kind !== "color" || !info.candidates.length || slot === INK) return null;
  const ds = info.candidates.map((c) => hueDist(c.h, SLOTS[slot].h));
  return { primary: ds[0], nearest: Math.min(...ds) };
}

/* ======================= 5 · 登记表 ======================= */

export type IconSource = "icon" | "grey" | "none";
export type Entry = {
  /** SLOTS 的下标 */
  slot: number;
  /** 登记时用的是什么：图标颜色 / 灰度图标 / 没有图标（图标后来到了会重新登记一次） */
  src: IconSource;
  /** 最近一次出现的日子（那一天的日序号 dayNumber，不是哪天看的）：槽要共用时先回收久不出现的应用的；登记表满了先丢久不出现的 */
  seen: number;
  /** 偏好表：按图标代价排好的前几个槽（被挤出来时用，不用再解码图标）；灰度图标墨色在第一 */
  pref: readonly number[];
  /** 过客：从没在哪天到过 3 帧。只记住上次用的槽（下次空着就还用它），不占槽、不挡任何人登记 */
  guest?: boolean;
};

/** appId → 槽；order = 登记顺序（= 优先级：同槽的两个应用同一天出现，先登记的留下） */
export type Registry = { readonly order: string[]; readonly map: Map<string, Entry> };

export function createRegistry(entries: readonly (readonly [string, Entry])[] = []): Registry {
  const reg: Registry = { order: [], map: new Map() };
  for (const [id, e] of entries) {
    if (!id || reg.map.has(id)) continue;
    reg.order.push(id);
    reg.map.set(id, e);
  }
  return reg;
}

export type RankedApp = { appId: string; count: number };
export type ViewApp = RankedApp;

const sourceOf = (info: IconInfo): IconSource =>
  info.kind === "color" && info.candidates.length ? "icon" : info.kind === "grey" ? "grey" : "none";

/** 偏好表：只看图标。墨色只进灰度图标的表（排第一）；同价按下标 */
function prefOf(info: IconInfo): number[] {
  const grey = sourceOf(info) === "grey";
  const cost = SLOTS.map((_, i) => iconCost(info, i));
  return SLOTS.map((_, i) => i)
    .filter((i) => i !== INK || grey)
    .sort((a, b) => cost[a] - cost[b] || (a === INK ? -1 : b === INK ? 1 : a - b))
    .slice(0, TUNE.prefLen);
}

function dropEntry(reg: Registry, appId: string) {
  const k = reg.order.indexOf(appId);
  if (k >= 0) reg.order.splice(k, 1);
  reg.map.delete(appId);
}

/** 要登记的一个应用和它的图标信息 */
export type Want = { appId: string; info: IconInfo };

/**
 * 一批新应用一起挑槽（纯函数，不改 reg；返回和 wants 一一对应的条目）。view = 这一天的应用（帧数降序），today = 日序号。
 * 只看正式登记的应用（过客看不见：它们不挡任何人）。分两轮：先有图标颜色的，再灰度 / 没图标的（它们对槽没有偏好，
 * 不抢图标应用想要的槽；灰度图标：墨色谁都没占时第一个拿墨色）。每一轮：
 *   1. 匈牙利：只看图标代价（+ 共用今天不在的应用的槽的代价），整批一起挑——谁先登记都一样，
 *      不会因为排在前面的应用先挑走了一个槽，后面的应用一路被挤到别的色相去；
 *   2. 局部调整：为了让同一天在场的应用彼此拉开（「不好分」的代价，按两者帧数加权），挪动 / 互换槽，
 *      但有图标颜色的应用只在「同色系」里挪（图标代价不超过第 1 步的结果 + family）：只挑深浅，从不换色相。
 *      没有图标偏好的应用哪个槽都行，「不好分」的代价加倍。
 * 槽被今天在场的正式应用占着 → 不能用；今天在场的应用把彩色槽都占满了 → 按偏好登记（视图里会被挤出来）。
 */
function chooseBatch(reg: Registry, wants: readonly Want[], view: readonly ViewApp[], today: number): Entry[] {
  const out: Entry[] = new Array(wants.length);
  const ids = new Set(wants.map((w) => w.appId));
  const countOf = new Map<string, number>();
  let top = 1;
  for (const v of view) {
    if (!v.appId || countOf.has(v.appId)) continue;
    countOf.set(v.appId, v.count);
    top = Math.max(top, v.count);
  }
  const holders: string[][] = SLOTS.map(() => []);
  for (const [id, e] of reg.map) if (!e.guest && !ids.has(id)) holders[e.slot].push(id);
  const usable = SLOTS.map((_, s) => !holders[s].some((id) => countOf.has(id)));
  const shareCost = SLOTS.map((_, s) =>
    holders[s].reduce((c, id) => c + TUNE.recent * Math.exp(-Math.max(0, today - reg.map.get(id)!.seen) / 30), holders[s].length ? TUNE.share : 0),
  );
  // 已经定下来、今天在场的槽：正式应用 + 这批里前一轮挑好的
  const fixed: { slot: number; count: number }[] = [];
  for (const [id, count] of countOf) {
    const e = reg.map.get(id);
    if (e && !e.guest && !ids.has(id)) fixed.push({ slot: e.slot, count });
  }
  // 同一天出现的频率：在场就有一半的分量（今天少不代表以后少），再按两者里帧数少的那个占当天第一名的比例（开方）加到 1
  const wOf = (a: number, b: number) => 0.5 + 0.5 * Math.sqrt(Math.min(a, b) / top);
  const near = (s: number, t: number) => TUNE.touchW * SLOT_NEAR[s][t] + TUNE.cvdW * SLOT_NEAR_CVD[s][t];
  const taken = new Set<number>();
  const settle = (i: number, slot: number) => {
    const info = wants[i].info;
    out[i] = { slot, src: sourceOf(info), seen: today, pref: prefOf(info) };
    taken.add(slot);
    fixed.push({ slot, count: countOf.get(wants[i].appId) ?? 1 });
  };

  const round = (idx: readonly number[], icon: boolean) => {
    const cols = SLOTS.map((_, s) => s).filter((s) => s !== INK && usable[s] && !taken.has(s));
    // 彩色槽不够（今天在场的应用占满了）：名次靠后的先按偏好登记
    const rows = idx.slice(0, cols.length);
    for (const i of idx.slice(cols.length)) out[i] = { slot: prefOf(wants[i].info)[0], src: sourceOf(wants[i].info), seen: today, pref: prefOf(wants[i].info) };
    if (!rows.length) return;
    const U = rows.map((i) => cols.map((s) => iconCost(wants[i].info, s) + shareCost[s]));
    let at = hungarian(U.map((r) => r.map((c, j) => c + cols[j] * 1e-6)));
    const cap = rows.map((_, r) => (icon ? U[r][at[r]] + TUNE.family + 1e-9 : Infinity));
    const cnt = rows.map((i) => countOf.get(wants[i].appId) ?? 1);
    const mult = icon ? 1 : 2;
    const T = rows.map((_, r) => cols.map((s) => mult * fixed.reduce((c, f) => c + wOf(cnt[r], f.count) * near(s, f.slot), 0)));
    const total = (a: readonly number[]) => {
      let c = 0;
      for (let r = 0; r < a.length; r++) {
        c += U[r][a[r]] + T[r][a[r]];
        for (let q = r + 1; q < a.length; q++) c += mult * wOf(cnt[r], cnt[q]) * near(cols[a[r]], cols[a[q]]);
      }
      return c;
    };
    // 最速下降：每步挑最省的一次挪动（挪到空槽）或互换，直到省不下来
    let cur = total(at);
    for (let guard = 0; guard < 100; guard++) {
      let best = cur - 1e-9;
      let next: number[] | null = null;
      for (let r = 0; r < rows.length; r++)
        for (let j = 0; j < cols.length; j++) {
          if (j === at[r] || U[r][j] > cap[r]) continue;
          const q = at.indexOf(j);
          if (q >= 0 && U[q][at[r]] > cap[q]) continue;
          const cand = at.slice();
          cand[r] = j;
          if (q >= 0) cand[q] = at[r];
          const c = total(cand);
          if (c < best) {
            best = c;
            next = cand;
          }
        }
      if (!next) break;
      at = next;
      cur = best;
    }
    rows.forEach((i, r) => settle(i, cols[at[r]]));
  };

  const all = wants.map((_, i) => i);
  round(
    all.filter((i) => sourceOf(wants[i].info) === "icon"),
    true,
  );
  const rest = all.filter((i) => sourceOf(wants[i].info) !== "icon");
  // 灰度图标：墨色谁都没占（今天不在的也算占着：两个灰度应用不共用墨色）→ 第一个拿墨色
  const g = rest.find((i) => sourceOf(wants[i].info) === "grey");
  if (g !== undefined && !holders[INK].length) settle(g, INK);
  round(
    rest.filter((i) => out[i] === undefined),
    false,
  );
  return out;
}

/**
 * 一批应用登记（按 wants 的顺序排到登记顺序最后）。已正式登记的跳过。
 * 过客转正：它记住的槽没有正式应用占着、登记时的图标来源和现在一样（或那时就有图标 / 灰度），就原样留下——转正不换色；
 * 灰度过客转正时墨色空着就拿墨色；其余和新应用一起挑（chooseBatch）。
 */
export function registerBatch(reg: Registry, wants: readonly Want[], view: readonly ViewApp[], today: number): void {
  const todo: Want[] = [];
  const done: string[] = [];
  for (const w of wants) {
    if (!w.appId || done.includes(w.appId)) continue;
    const hit = reg.map.get(w.appId);
    if (hit && !hit.guest) continue;
    done.push(w.appId);
    if (!hit) {
      todo.push(w);
      continue;
    }
    dropEntry(reg, w.appId);
    const src = sourceOf(w.info);
    const held = (s: number) => [...reg.map.values()].some((x) => !x.guest && x.slot === s);
    const slot =
      src === "grey" && !held(INK)
        ? INK
        : !held(hit.slot) && (hit.src === src || hit.src !== "none") && (hit.slot !== INK || src === "grey")
          ? hit.slot
          : -1;
    if (slot < 0) todo.push(w);
    // 先放进表里：后面一起挑槽的应用把它当成已占着的槽
    else reg.map.set(w.appId, { slot, src, seen: today, pref: prefOf(w.info) });
  }
  if (todo.length) {
    const es = chooseBatch(reg, todo, view, today);
    todo.forEach((w, i) => reg.map.set(w.appId, es[i]));
  }
  // 登记顺序 = 这一批的名次
  for (const id of done) reg.order.push(id);
}

/** 登记一个应用（registerBatch 的单个版本）；返回它的条目 */
export function register(reg: Registry, appId: string, info: IconInfo, view: readonly ViewApp[], today: number): Entry | null {
  if (!appId) return null;
  registerBatch(reg, [{ appId, info }], view, today);
  return reg.map.get(appId) ?? null;
}

/** 给一个还没登记的应用挑槽（不改 reg）：= 单独登记它会拿到的条目 */
export function chooseSlot(reg: Registry, appId: string, info: IconInfo, view: readonly ViewApp[], today: number): Entry {
  return chooseBatch(reg, [{ appId, info }], view, today)[0];
}

/**
 * 持久化格式的版本：v1 = 每个应用存 hex（旧方案）；v2 = 存槽的键，但新应用一个一个登记（先打开哪天会把 Chrome 挤成红色这类）；
 * v3 = 同样的格式，整批登记（chooseBatch）。旧版本的表作废重来：每个应用按新规则换一次颜色，以后不再变
 */
const REGISTRY_VERSION = 3;
const REGISTRY_MAX = 256;

/**
 * 登记表 → JSON：[id, 槽键, src, seen, 偏好槽键（逗号分隔）, 过客 ? 1 : 0]，按登记顺序。
 * 超过 max 条时先丢最久没出现的过客，再丢最久没出现的正式应用（同样久的先丢后登记的）。
 */
export function serializeRegistry(reg: Registry, max = REGISTRY_MAX): string {
  let ids = reg.order;
  if (ids.length > max) {
    const drop = new Set(
      ids
        .map((id, i) => ({ id, i, e: reg.map.get(id)! }))
        .sort((a, b) => Number(!a.e.guest) - Number(!b.e.guest) || a.e.seen - b.e.seen || b.i - a.i)
        .slice(0, ids.length - max)
        .map((x) => x.id),
    );
    ids = ids.filter((id) => !drop.has(id));
  }
  const apps = ids.map((id) => {
    const e = reg.map.get(id)!;
    return [id, SLOTS[e.slot].key, e.src, e.seen, e.pref.map((s) => SLOTS[s].key).join(","), e.guest ? 1 : 0];
  });
  return JSON.stringify({ v: REGISTRY_VERSION, apps });
}

/** 解析失败 / 版本不对都当空表；坏条目、未知的槽键（调色板删了槽 = 那个应用重新登记）跳过 */
export function parseRegistry(json: string | null | undefined): Registry {
  const entries: [string, Entry][] = [];
  try {
    const data = JSON.parse(json || "null") as { v?: unknown; apps?: unknown } | null;
    if (data && data.v === REGISTRY_VERSION && Array.isArray(data.apps)) {
      for (const row of data.apps) {
        if (!Array.isArray(row)) continue;
        const [id, key, src, seen, pref, guest] = row as unknown[];
        const slot = typeof key === "string" ? SLOT_BY_KEY.get(key) : undefined;
        if (typeof id !== "string" || !id || slot === undefined) continue;
        if (src !== "icon" && src !== "grey" && src !== "none") continue;
        const p =
          typeof pref === "string"
            ? pref
                .split(",")
                .map((k) => SLOT_BY_KEY.get(k))
                .filter((x): x is number => x !== undefined)
            : [];
        const day = Number(seen);
        entries.push([
          id,
          { slot, src, seen: Number.isFinite(day) ? day : 0, pref: p.length ? p : [slot], ...(guest === 1 ? { guest: true } : {}) },
        ]);
      }
    }
  } catch {
    /* 坏数据：从空表开始 */
  }
  return createRegistry(entries);
}

/* ======================= 6 · 视图：每个应用占一个槽 ======================= */

/**
 * 匈牙利算法（Kuhn–Munkres，行 ≤ 列）：cost[i][j] → 每行一个不同的列，总代价最小。返回每行的列号。
 * 行列都很少（被挤出来的应用 / 过客 × 空槽，通常 0–6 × ≤ 16），O(n²m) 足够。
 */
export function hungarian(cost: readonly (readonly number[])[]): number[] {
  const n = cost.length;
  if (!n) return [];
  const m = cost[0].length;
  const INF = 1e18;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(INF);
    const used = new Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const out = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}

/** unregistered = 还没登记、图标还没解出来（或 appId 为空）；full = 槽用完了（一天超过 16 个应用，名次最靠后的） */
export type GreyReason = "unregistered" | "full";
export type ViewResult = {
  /** 上色的应用 → 槽号 */
  slots: Map<string, number>;
  /** 不上色的应用和原因 */
  grey: Map<string, GreyReason>;
  /** 上色的应用，按名次（= 堆叠 / 图例顺序） */
  colored: string[];
};

/** 偏好表里的位置（不在表里 = 表长 + 备用顺序 × 0.1） */
const prefCost = (e: Entry, s: number) => {
  const k = e.pref.indexOf(s);
  return k >= 0 ? k : e.pref.length + SLOTS[s].spare * 0.1;
};

/**
 * 纯函数：这个视图里每个应用占哪个槽。ranked = 当天的应用（帧数降序）；只读登记表。
 * infoOf = 没登记的应用 / 过客的图标信息（undefined = 还在解码）。
 * 名次只决定槽用完时谁并进「其他」；其余都按登记顺序与图标代价，名次互换不会让任何已登记的应用换颜色。
 */
export function assignView(
  ranked: readonly ViewApp[],
  reg: Registry,
  infoOf: (appId: string) => IconInfo | undefined = () => undefined,
): ViewResult {
  const slots = new Map<string, number>();
  const grey = new Map<string, GreyReason>();
  const rankOf = new Map<string, number>();
  const few = new Set<string>();
  let strong: string[] = [];
  let trans: string[] = [];
  for (const r of ranked) {
    if (!r.appId) {
      grey.set("", "unregistered");
      continue;
    }
    if (rankOf.has(r.appId)) continue;
    rankOf.set(r.appId, rankOf.size);
    if (r.count < TUNE.minFrames) few.add(r.appId);
    const e = reg.map.get(r.appId);
    if (e && !e.guest) strong.push(r.appId);
    else if (e || infoOf(r.appId) !== undefined) trans.push(r.appId);
    else grey.set(r.appId, "unregistered");
  }
  // d. 要上色的应用比槽多（一天超过 16 个）：先按名次把最靠后的并进「其他」，剩下的再分槽——
  //    不能让名次靠前的应用因为和别人共用一个槽、又排在后面，被挤成灰色
  if (strong.length + trans.length > SLOT_COUNT) {
    const keep = new Set([...strong, ...trans].sort((a, b) => rankOf.get(a)! - rankOf.get(b)!).slice(0, SLOT_COUNT));
    for (const id of [...strong, ...trans]) if (!keep.has(id)) grey.set(id, "full");
    strong = strong.filter((id) => keep.has(id));
    trans = trans.filter((id) => keep.has(id));
  }
  const prio = new Map(reg.order.map((id, i) => [id, i]));
  // a. 正式应用各回各的槽；同槽的：当天 ≥ 3 帧的优先，再按登记顺序（与名次无关）
  const owner = new Map<number, string>();
  const displaced: string[] = [];
  strong.sort((a, b) => Number(few.has(a)) - Number(few.has(b)) || prio.get(a)! - prio.get(b)!);
  for (const id of strong) {
    const s = reg.map.get(id)!.slot;
    if (owner.has(s)) displaced.push(id);
    else owner.set(s, id);
  }
  /** 把 ids 放进还空着的槽（匈牙利，总代价最小）。d 步之后要上色的应用不比槽多，空槽一定够 */
  const place = (ids: readonly string[], costOf: (id: string, s: number) => number) => {
    if (!ids.length) return;
    const free = SLOTS.map((_, i) => i).filter((i) => !owner.has(i));
    const rows = ids.slice(0, free.length);
    for (const id of ids.slice(free.length)) grey.set(id, "full");
    if (!rows.length) return;
    // 和已经占了槽的应用（a 步留下的 + 前面放好的）「不好分」的槽多记分（只差色相的一对额外贵）
    const taken = [...owner.keys()];
    const near = free.map((s) => {
      let c = 0;
      for (const o of taken) c += TUNE.nearW * SLOT_NEAR[s][o] + TUNE.nearCvdW * SLOT_NEAR_CVD[s][o];
      return c;
    });
    const pick = hungarian(rows.map((id) => free.map((s, j) => costOf(id, s) + near[j] + s * 1e-6)));
    rows.forEach((id, k) => owner.set(free[pick[k]], id));
  };
  // b. 被挤出来的正式应用：按它登记时的偏好表；墨色只留给灰度图标（彩色应用实在没槽了才用）
  place(displaced, (id, s) => {
    const e = reg.map.get(id)!;
    return prefCost(e, s) + (s === INK && e.src !== "grey" ? 50 : 0);
  });
  // c. 过客：上次用过的槽空着就还用它；否则按图标就近，借用今天不在的正式应用的槽多记分
  const held = new Set<number>();
  for (const e of reg.map.values()) if (!e.guest) held.add(e.slot);
  place(trans, (id, s) => {
    const e = reg.map.get(id);
    if (e && s === e.slot) return 0;
    const info = infoOf(id);
    return 0.5 + (info ? iconCost(info, s) : e ? prefCost(e, s) : 0) + (held.has(s) ? TUNE.borrow : 0);
  });
  for (const [s, id] of owner) slots.set(id, s);
  const colored = [...rankOf.keys()].filter((id) => slots.has(id));
  return { slots, grey, colored };
}

/* ======================= 7 · 调色板对象 ======================= */

export type AppPalette = {
  /** 这个应用在当前视图里的颜色（"light-dark(浅色, 深色)"），不上色（没登记 / 槽用完 / 未知应用）时 null */
  color(appId: string | null): string | null;
  /** 上色的应用，按堆叠 / 图例顺序：ranked 的子集，相对顺序不变 */
  colored: readonly string[];
};

export const EMPTY_PALETTE: AppPalette = Object.freeze({
  color: () => null,
  colored: Object.freeze([]) as readonly string[],
});

/** 同样的上色结果 → 同一个对象（活动条、标题栏的应用分布、动态页各拿一次也是同一份；轮询刷新不换对象） */
const paletteCache = new Map<string, AppPalette>();

/** 上色应用 + 各自的槽 → 调色板对象（按内容缓存） */
function paletteOf(view: ViewResult): AppPalette {
  if (!view.colored.length) return EMPTY_PALETTE;
  const sig = view.colored.map((id) => `${id}\u0001${SLOTS[view.slots.get(id)!].key}`).join("\u0000");
  const hit = paletteCache.get(sig);
  if (hit) return hit;
  const css = new Map<string, string>();
  for (const id of view.colored) {
    const s = SLOTS[view.slots.get(id)!];
    css.set(id, `light-dark(${s.light}, ${s.dark})`);
  }
  const pal: AppPalette = Object.freeze({
    color: (appId: string | null) => (appId ? css.get(appId) ?? null : null),
    colored: Object.freeze([...view.colored]),
  });
  paletteCache.set(sig, pal);
  if (paletteCache.size > 64) paletteCache.delete(paletteCache.keys().next().value as string);
  return pal;
}

/** 日序号：本地日期距 1970-01-01 的天数 */
export const dayNumber = (ms: number) => {
  const d = new Date(ms);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
};

/** 一个应用的图标现在什么状态：解出来了 / 有图标数据但还在解码 / 没有图标数据、还在等 */
type Look = IconInfo | "decoding" | "waiting";

/**
 * 登记 + 分配（resolvePalette 与 buildPalette 共用）。look(id) 只在需要时调用。today = 这个视图那一天的日序号。
 * 第一轮（当天 ≥ 3 帧的应用，按名次）：
 *   - 已正式登记的直接用（登记时没图标、现在图标解出来了的除外：重新登记）；
 *   - 新应用 / 过客：图标还在解码、或还在等图标数据 → 挡住排在后面的新应用登记（登记顺序 = 优先级）；
 *   - 排在第一个「挡住」之前的新应用整批一起登记（registerBatch：谁先谁后都一样，见 chooseBatch）；
 *   - 有应用要按图标重新登记时，今天在场、按「没图标」登记的其他正式应用也一起重新挑：
 *     它们对槽没有偏好，不该占着刚到的图标想要的槽。
 * 第二轮（< 3 帧、没正式登记的过客）：解出来的给 assignView 挑槽；还在解码 / 等图标的这次不上色，但不挡任何人。
 *   第一轮被挡住时，新过客先不上色也不记（等正式应用登记完再挑，免得同一次会话里颜色变一次）。
 * 分配完，第一次上色的过客记进登记表（guest）。
 */
function resolveView(
  reg: Registry,
  ranked: readonly ViewApp[],
  today: number,
  look: (appId: string) => Look,
): { view: ViewResult; need: string[]; waiting: string[]; changed: boolean } {
  const need: string[] = [];
  const waiting: string[] = [];
  let blocked = false;
  let changed = false;
  const settle = (e: Entry) => {
    if (e.seen < today) {
      e.seen = today;
      changed = true;
    }
  };
  const batch: Want[] = [];
  let redo = false;
  const seen = new Set<string>();
  let k = 0;
  for (; k < ranked.length; k++) {
    const r = ranked[k];
    const id = r.appId;
    if (!id || seen.has(id)) continue;
    if (r.count < TUNE.minFrames) break;
    seen.add(id);
    const e = reg.map.get(id);
    if (e && !e.guest && e.src !== "none") {
      settle(e);
      continue;
    }
    const l = look(id);
    if (e && !e.guest && (l === "waiting" || (l !== "decoding" && sourceOf(l) === "none"))) {
      settle(e); // 登记时没图标，现在也还是没有
      continue;
    }
    if (l === "decoding") {
      need.push(id);
      blocked = true;
    } else if (l === "waiting") {
      waiting.push(id);
      blocked = true;
    } else if (!blocked) {
      if (e && !e.guest) redo = true;
      batch.push({ appId: id, info: l });
    }
  }
  if (redo) {
    // 今天在场、按「没图标」登记的正式应用（不论帧数）：一起重新挑
    const inBatch = new Set(batch.map((w) => w.appId));
    for (const r of ranked) {
      const e = r.appId ? reg.map.get(r.appId) : undefined;
      if (!e || e.guest || e.src !== "none" || inBatch.has(r.appId)) continue;
      const l = look(r.appId);
      if (l === "decoding" || l === "waiting") continue;
      inBatch.add(r.appId);
      batch.push({ appId: r.appId, info: l });
    }
  }
  if (batch.length) {
    for (const w of batch) {
      const e = reg.map.get(w.appId);
      if (e && !e.guest) dropEntry(reg, w.appId); // 重新登记：登记顺序排到最后，颜色换一次
    }
    registerBatch(reg, batch, ranked, today);
    changed = true;
  }

  const infos = new Map<string, IconInfo>();
  for (; k < ranked.length; k++) {
    const id = ranked[k].appId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let e = reg.map.get(id);
    if (e && !e.guest) continue; // 正式应用今天帧少：照样用自己的槽
    const l = look(id);
    if (l === "decoding") need.push(id);
    else if (l === "waiting") waiting.push(id);
    else {
      if (e && e.src === "none" && sourceOf(l) !== "none") {
        dropEntry(reg, id); // 没图标的过客图标到了：按图标重新挑、重新记
        changed = true;
        e = undefined;
      }
      if (!e && blocked) continue; // 新过客：等前面的新应用登记完
      infos.set(id, l);
    }
  }

  const view = assignView(ranked, reg, (id) => infos.get(id));
  // 今天在场的过客：更新最近出现的日子（登记表满了先丢久不出现的过客）
  for (const r of ranked) {
    const e = r.appId ? reg.map.get(r.appId) : undefined;
    if (e?.guest) settle(e);
  }
  for (const id of view.colored) {
    if (reg.map.has(id)) continue;
    const info = infos.get(id) ?? NO_ICON;
    reg.order.push(id);
    reg.map.set(id, { slot: view.slots.get(id)!, src: sourceOf(info), seen: today, pref: prefOf(info), guest: true });
    changed = true;
  }
  return { view, need, waiting, changed };
}

/** 纯函数版：已经知道每个应用的图标信息时，一步登记 + 分配（测试 / 对照图用）。改 reg。today = 这一天的日序号 */
export function buildPalette(
  reg: Registry,
  ranked: readonly (ViewApp & { info: IconInfo })[],
  today: number,
): { palette: AppPalette; view: ViewResult } {
  const infos = new Map(ranked.map((r) => [r.appId, r.info]));
  const { view } = resolveView(reg, ranked, today, (id) => infos.get(id) ?? NO_ICON);
  return { palette: paletteOf(view), view };
}

/**
 * 没有图标数据、也没人说过「这个应用没有图标」的应用最多等多久，才按「没图标」登记 / 上色。
 * 正常用不到：App 拿不到图标（没有路径 / 取图标失败）时会调 markIconMissing，当场就按「没图标」处理；
 * 这只是图标请求一直没回音时的兜底。等的时候挡着排在后面的新应用登记。
 */
export const GRACE_MS = 5000;

export type ResolveEnv = {
  registry: Registry;
  /** 这份图标数据解出来的信息；undefined = 还没解码（或图标换了还没重新解码） */
  decoded(appId: string, b64: string): IconInfo | undefined;
  /** 这个应用从什么时候起一直没有图标数据（ms）；undefined = 刚看到 */
  missingSince(appId: string): number | undefined;
  /** 已经确定拿不到图标（markIconMissing）：不用等 */
  noIcon?(appId: string): boolean;
};

/**
 * 视图的调色板（hook 的纯函数部分）：
 *   - 已登记的应用直接用登记的槽，不用等图标解码；
 *   - 新应用按名次顺序登记（见 resolveView），排在前面的新应用图标还在解码 / 还在等时，后面的新应用先不登记，
 *     这一会儿并进「其他」，登记后才上色；已经上色的应用颜色不会变；
 *   - 确定没有图标（markIconMissing），或等了 GRACE_MS 还没有 = 按「没图标」登记（取空槽），以后图标到了重新登记一次；
 *   - need = 要解码的图标（新应用、过客），waiting = 还没有图标数据、在等的应用。
 * now = 现在（算等了多久）；day = 这个视图是哪一天（那天里任意一个时间戳，默认 = now）：登记表按它记「最近出现的日子」。
 */
export function resolvePalette(
  env: ResolveEnv,
  icons: Readonly<Record<string, string>>,
  ranked: readonly ViewApp[],
  now: number,
  day: number = now,
): { palette: AppPalette; need: string[]; waiting: string[]; changed: boolean } {
  const look = (id: string): Look => {
    const b64 = icons[id];
    if (b64) return env.decoded(id, b64) ?? "decoding";
    if (env.noIcon?.(id)) return NO_ICON;
    const since = env.missingSince(id);
    return since === undefined || now - since < GRACE_MS ? "waiting" : NO_ICON;
  };
  const { view, need, waiting, changed } = resolveView(env.registry, ranked, dayNumber(day), look);
  return { palette: paletteOf(view), need, waiting, changed };
}

/* ======================= 8 · 解码、持久化与 hook ======================= */

const STORE_KEY = "sm_app_colors";

function loadRegistry(): Registry {
  try {
    if (typeof localStorage === "undefined") return createRegistry();
    return parseRegistry(localStorage.getItem(STORE_KEY));
  } catch {
    return createRegistry();
  }
}

const registry = loadRegistry();
/** 登记表有还没落盘的改动 */
let unsaved = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      localStorage.setItem(STORE_KEY, serializeRegistry(registry));
    } catch {
      /* 隐私模式 / 存储被禁：这次会话里颜色照样稳定，只是下次启动重新登记 */
    }
  }, 300);
}

const infos = new Map<string, IconInfo>();
/** 每个应用上一次取色用的图标数据：图标换了（重新提取）才重算 */
const sources = new Map<string, string>();
const inflight = new Set<string>();
/** 没有图标数据的应用第一次出现的时间（图标到了就清掉） */
const missing = new Map<string, number>();
/** 确定拿不到图标的应用（markIconMissing） */
const iconless = new Set<string>();

let version = 0;
const listeners = new Set<() => void>();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;
/** 几个图标几乎同时解码完：合并成一次通知 */
function notifySoon() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    version += 1;
    listeners.forEach((fn) => fn());
  }, 16);
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const getVersion = () => version;

/**
 * 取图标的入口（App 的 requestIcons，自己去重）：调色板在等谁的图标就替谁要一次——
 * 动态页这类只给一部分应用要了图标的视图，排在后面的应用也不会干等到兜底时间。
 */
let requester: ((ids: string[]) => void) | null = null;
let requesterGen = 0;
export function setIconRequester(fn: ((ids: string[]) => void) | null) {
  if (requester === fn) return;
  requester = fn;
  requesterGen += 1;
  notifySoon();
}

/** App 告诉调色板：这个应用拿不到图标（没有路径 / 取图标失败）。不用再等，直接按「没图标」登记 */
export function markIconMissing(appId: string) {
  if (!appId || iconless.has(appId)) return;
  iconless.add(appId);
  notifySoon();
}

const SAMPLE = 32;

function decode(b64: string): Promise<IconInfo> {
  return new Promise((resolve) => {
    if (typeof document === "undefined" || typeof Image === "undefined") return resolve(NO_ICON);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = SAMPLE;
        canvas.height = SAMPLE;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(NO_ICON);
        ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
        resolve(extractIcon(ctx.getImageData(0, 0, SAMPLE, SAMPLE).data, SAMPLE));
      } catch {
        resolve(NO_ICON);
      }
    };
    img.onerror = () => resolve(NO_ICON);
    img.src = `data:image/png;base64,${b64}`;
  });
}

const env: ResolveEnv = {
  registry,
  decoded: (id, b64) => (sources.get(id) === b64 ? infos.get(id) : undefined),
  missingSince: (id) => missing.get(id),
  noIcon: (id) => iconless.has(id),
};

/**
 * 视图的调色板。ranked = 这个视图里的应用，按帧数降序；day = 这个视图是哪一天（那天里任意一个时间戳，默认现在）。
 * 上色结果（谁上色、什么颜色）没变就返回同一个对象。
 * 登记在渲染里同步进行（每个视图 < 0.1 ms，第一次登记 30 个应用也只要几 ms）：StrictMode 第二次渲染时条目已经在了，结果一样。
 */
export function useAppPalette(icons: Record<string, string>, ranked: readonly RankedApp[], day?: number): AppPalette {
  const ver = useSyncExternalStore(subscribe, getVersion, getVersion);
  const now = Date.now();
  const { palette, need, waiting, changed } = resolvePalette(env, icons, ranked, now, day ?? now);

  const iconsRef = useRef(icons);
  iconsRef.current = icons;

  // 依赖带上 ver：某个图标解码期间图标数据又换了，解完（通知一次）还会再看一遍，不会一直卡在 need 里
  const needKey = need.join("\u0000");
  useEffect(() => {
    if (!needKey) return;
    for (const id of needKey.split("\u0000")) {
      const b64 = iconsRef.current[id];
      if (!b64 || sources.get(id) === b64 || inflight.has(id)) continue;
      inflight.add(id);
      missing.delete(id);
      void decode(b64).then((info) => {
        infos.set(id, info);
        sources.set(id, b64);
        inflight.delete(id);
        notifySoon();
      });
    }
  }, [needKey, ver]);

  const waitKey = waiting.join("\u0000");
  const gen = requesterGen;
  useEffect(() => {
    if (!waitKey) return;
    const ids = waitKey.split("\u0000");
    requester?.(ids);
    const t = Date.now();
    let fresh = false;
    for (const id of ids) {
      if (missing.has(id)) continue;
      missing.set(id, t);
      fresh = true;
    }
    // 兜底：到点重算一次，还没图标的应用按「没图标」登记 / 上色，不再挡着后面的新应用
    if (fresh) setTimeout(notifySoon, GRACE_MS + 50);
  }, [waitKey, gen]);

  // 登记表有改动就落盘。标记放在模块里：StrictMode 下第一次渲染登记、第二次渲染已经没有改动（changed = false），
  // 不能只看提交那次渲染的 changed
  if (changed) unsaved = true;
  useEffect(() => {
    if (!unsaved) return;
    unsaved = false;
    scheduleSave();
  });

  return palette;
}
