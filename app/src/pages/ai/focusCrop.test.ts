/**
 * 焦点裁切（focusCrop.ts，规格 §3.4 / §5.3）：用对话 4 里被引用截图的真实 OCR 框形状（__fixtures__/focusRegions.ts：只留坐标和数字文字）
 * 验证
 * - 强命中的定义：frame 14538 / 14381 按「5 小时 54 分」「4 小时 30 分」裁；frame 2755 / 2757（末段「最后一段样本显示 Telegram」）
 *   没有强命中、退回整张图（r1 里拿本轮检索词「小时」裁出了「14小时前」）；
 * - 构图：从命中上方的标题（应用名那一行）排起、不带进标题上面的面包屑；上下边落在两行字之间（不切半行）、两侧不切字、不带进侧栏；
 *   和稿子手调的框（左 x318 / y58 / w580，右 x490 / y72 / w530）差不到 20px；
 * - 缩小倍数夹在 [1.5, 1.8]、夹在图内、压缩过的文件 / region 对不上 / 原图太小时不裁，以及锚点词抽取和预览卡那一行字。
 */
import { describe, expect, it } from "vitest";
import type { OcrRegion } from "../../format";
import {
  CROP_SCALE_MAX,
  CROP_SCALE_MIN,
  anchorTerms,
  cropEligible,
  findHits,
  focusBox,
  focusPlan,
  hasStrongMatch,
  isStrongHit,
  markTerms,
  matchesTerm,
  normText,
  ocrLineAround,
  regionsOverflow,
  strongLine,
  termKind,
} from "./focusCrop";
import { FOCUS_IMG, REGIONS_14381, REGIONS_14538, REGIONS_2755, REGIONS_2757 } from "./__fixtures__/focusRegions";

const TWO_UP = { w: 346, h: 196 };
const CARD = { w: 280, h: 158 };
const WIDE = { w: 704, h: 300 };

/** 这一行（表格行除证据格外的文字）的锚点 */
const ROW_14538 = anchorTerms("Claude 11/14 17:25 24 分钟 5 小时 54 分");
const ROW_14381 = anchorTerms("ScreenMemo（Electron） 11/14 16:55 31 分钟 4 小时 30 分");
/** 末段引用 2755 / 2757 的那一句（chip 文字也在句子里），和只算「最后一段…」那半句的写法 */
const SENT_TELEGRAM = anchorTerms("首段样本显示 Claude 11/10 13:55，最后一段样本显示 Telegram 11/10 15:31 2 张，无法给该时段各应用用时。");
const HALF_TELEGRAM = anchorTerms("最后一段样本显示 Telegram 11/10 15:31 2 张，无法给该时段各应用用时。");

const inside = (box: number[], r: OcrRegion) => r[0] >= box[0] && r[1] >= box[1] && r[0] + r[2] <= box[0] + box[2] && r[1] + r[3] <= box[1] + box[3];
/** 上下两条边切到的 region（只算和框在水平方向有重叠的） */
const rowCuts = (regions: OcrRegion[], [x, y, w, h]: number[]) =>
  regions.filter((r) => r[0] < x + w && r[0] + r[2] > x && ((r[1] < y && y < r[1] + r[3]) || (r[1] < y + h && y + h < r[1] + r[3])));
/** 左右两条边切到的 region（只算和框在竖直方向有重叠的） */
const sideCuts = (regions: OcrRegion[], [x, y, w, h]: number[]) =>
  regions.filter((r) => r[1] < y + h && r[1] + r[3] > y && ((r[0] < x && x < r[0] + r[2]) || (r[0] < x + w && x + w < r[0] + r[2])));
const find = (regions: OcrRegion[], text: string) => regions.find((r) => r[4] === text)!;
const at = (regions: OcrRegion[], x: number, y: number) => regions.find((r) => r[0] === x && r[1] === y)!;

describe("锚点词", () => {
  it("数字 + 单位（可连写）、引号里的词、≥3 个字母的拉丁词；数字 + 单位排在前面", () => {
    expect(ROW_14538).toEqual(["24 分钟", "5 小时 54 分", "Claude"]);
    expect(ROW_14381).toEqual(["31 分钟", "4 小时 30 分", "ScreenMemo", "Electron"]);
    expect(SENT_TELEGRAM).toEqual(["Claude", "Telegram"]);
    expect(HALF_TELEGRAM).toEqual(["Telegram"]);
    expect(anchorTerms("均为周六当时的滚动“近 7 天”，占 11.1%，共 1,610 帧")).toEqual(["11.1%", "1,610 帧", "近 7 天"]);
    expect(anchorTerms("You spent 4h 30m in Chrome this week")).toEqual(["4h 30m", "You", "spent", "Chrome", "week"].filter((w) => w !== "You"));
    // 「5 months」不是「5 m」；版本号里的数字不算
    expect(anchorTerms("5 months later")).toEqual(["months", "later"]);
  });

  it("归一化：全角转半角、去空白、小写", () => {
    expect(normText("４ 小时30 分")).toBe("4小时30分");
    expect(normText("Claude Code")).toBe("claudecode");
  });
});

describe("强命中：裁不裁的唯一判据", () => {
  it("锚点词的类别：数字 + 单位 / 专名（带大写或数字）/ 全小写的普通词 / 引号里的词", () => {
    expect(termKind("5 小时 54 分")).toBe("number");
    expect(termKind("24 分钟")).toBe("number");
    expect(termKind("11.1%")).toBe("number");
    expect(termKind("4h 30m")).toBe("number");
    expect(termKind("Telegram")).toBe("name");
    expect(termKind("ScreenMemo")).toBe("name");
    expect(termKind("Win11")).toBe("name");
    expect(termKind("spent")).toBe("word");
    expect(termKind("近 7 天")).toBe("quote");
  });

  it("数字 + 单位：连同单位、数字边界一起对上就算（空白可多可少）", () => {
    expect(isStrongHit("4 小时30 分", "4 小时 30 分")).toBe(true);
    expect(isStrongHit("近7天 5小时54分", "5 小时 54 分")).toBe(true);
    expect(isStrongHit("124 分钟", "24 分钟")).toBe(false);
    expect(isStrongHit("15h", "5h")).toBe(false);
  });

  it("专名：像标签一样单独出现（占这块文字一半以上）才算；顺带提到不算", () => {
    expect(isStrongHit("Claude", "Claude")).toBe(true);
    expect(isStrongHit("Claude Code", "Claude")).toBe(true);
    // 2755 右栏一条更新日志里顺带提到的「Claude」：字面上有，但不是强命中
    const mention = find(REGIONS_2755, "Claude xxxxx xxx xx xxxxxx");
    expect(matchesTerm(mention[4], "Claude")).toBe(true);
    expect(isStrongHit(mention[4], "Claude")).toBe(false);
  });

  it("全小写的普通词不算；引号里的词 ≥ 2 个字就算", () => {
    expect(isStrongHit("spent", "spent")).toBe(false);
    expect(isStrongHit("xx 近 7 天 xx", "近 7 天")).toBe(true);
    expect(isStrongHit("x", "x")).toBe(false);
  });

  it("对话 4：frame 14538 / 14381 照样按「5 小时 54 分」「4 小时 30 分」裁", () => {
    expect(hasStrongMatch(REGIONS_14538, ROW_14538)).toBe(true);
    expect(hasStrongMatch(REGIONS_14381, ROW_14381)).toBe(true);
    expect(focusPlan(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP)?.hit).toEqual(find(REGIONS_14538, "5 小时 54 分"));
    expect(focusPlan(REGIONS_14381, ROW_14381, FOCUS_IMG, TWO_UP)?.hit).toEqual(find(REGIONS_14381, "4 小时30 分"));
  });

  it("对话 4：frame 2755 / 2757（句子只提到 Telegram / Claude）没有强命中 → 不裁、预览卡没有那一行字", () => {
    for (const regions of [REGIONS_2755, REGIONS_2757]) {
      for (const anchors of [SENT_TELEGRAM, HALF_TELEGRAM]) {
        expect(hasStrongMatch(regions, anchors)).toBe(false);
        expect(focusPlan(regions, anchors, FOCUS_IMG, TWO_UP)).toBeNull();
        expect(focusPlan(regions, anchors, FOCUS_IMG, WIDE)).toBeNull();
        expect(strongLine(regions, anchors, FOCUS_IMG, TWO_UP)).toBeNull();
      }
      // r1 拿本轮检索词「小时」裁出来的那块：字面命中「14小时前」，但检索词根本不传进来
      expect(matchesTerm(at(regions, 1582, 708)[4], "小时")).toBe(true);
    }
  });

  it("FocusCrop 的尺寸档：量到的宽按 16px 一档规划（比例不变，150–704 之间不到 40 档）；整张图的缩略图按外框宽 × DPR 取 640 / 1024 / 1600", async () => {
    const { planSizeFor, thumbDimFor } = await import("./FocusCrop.tsx");
    const a = planSizeFor({ w: 301, h: 170 });
    expect(a.w).toBe(304);
    expect(a.h / a.w).toBeCloseTo(170 / 301, 9);
    const widths = new Set<number>();
    for (let w = 150; w <= 704; w += 1) widths.add(planSizeFor({ w, h: (w * 200) / 354 }).w);
    expect(widths.size).toBeLessThan(40);
    expect(thumbDimFor(280, 1)).toBe(640);
    expect(thumbDimFor(346, 1)).toBe(640);
    expect(thumbDimFor(346, 2)).toBe(1024);
    expect(thumbDimFor(704, 1)).toBe(1024);
    expect(thumbDimFor(704, 2)).toBe(1600);
    expect(thumbDimFor(704, 3)).toBe(1600);
  });

  it("强命中的结果按 region 数组 + 锚点缓存：同样的锚点（哪怕是新数组，流式时每次都是新的）不再逐框重算；预览卡排序不改缓存", () => {
    const first = findHits(REGIONS_14538, [...ROW_14538]);
    expect(first.length).toBeGreaterThan(0);
    expect(findHits(REGIONS_14538, [...ROW_14538])).toBe(first);
    // 换了锚点：重算
    expect(findHits(REGIONS_14538, ["5 小时 54 分"])).not.toBe(first);
    const before = first.map((hit) => hit.region);
    strongLine(REGIONS_14538, ROW_14538, { w: 10, h: 10 }, TWO_UP);
    expect(findHits(REGIONS_14538, ROW_14538).map((hit) => hit.region)).toEqual(before);
  });
});

describe("构图", () => {
  it("frame 14538 并排图：从应用名那一行排起（不带面包屑），往下排满到「使用节律」「近 30 天」；和稿子的框差不到 20px", () => {
    const plan = focusPlan(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP)!;
    const [x, y, w] = plan.box;
    // 面包屑那一行（y19–40）在框外；应用名（y91）上方留白
    expect(y).toBeGreaterThan(40);
    expect(y).toBeLessThanOrEqual(91 - 12);
    for (const r of [at(REGIONS_14538, 435, 91), find(REGIONS_14538, "24 分钟"), find(REGIONS_14538, "5 小时 54 分"), at(REGIONS_14538, 350, 325), at(REGIONS_14538, 349, 363)]) {
      expect(inside(plan.box, r)).toBe(true);
    }
    expect(Math.abs(x - 318)).toBeLessThan(20);
    expect(Math.abs(y - 58)).toBeLessThan(20);
    expect(Math.abs(w - 580)).toBeLessThan(20);
    expect(plan.terms.sort()).toEqual(["24 分钟", "5 小时 54 分"].sort());
  });

  it("frame 14381 并排图：同样从应用名排起；右边不切「活跃日平均…」那一行、不带进左边侧栏的计数；和稿子的框差不到 20px", () => {
    const plan = focusPlan(REGIONS_14381, ROW_14381, FOCUS_IMG, TWO_UP)!;
    const [x, y, w] = plan.box;
    expect(y).toBeGreaterThan(49);
    expect(y).toBeLessThanOrEqual(101 - 12);
    for (const r of [at(REGIONS_14381, 593, 101), find(REGIONS_14381, "31 分钟"), find(REGIONS_14381, "4 小时30 分"), at(REGIONS_14381, 510, 334)]) {
      expect(inside(plan.box, r)).toBe(true);
    }
    // 侧栏的字在 x ≤ 441
    expect(x).toBeGreaterThan(441);
    expect(sideCuts(REGIONS_14381, plan.box)).toEqual([]);
    expect(Math.abs(x - 490)).toBeLessThan(20);
    expect(Math.abs(y - 72)).toBeLessThan(20);
    expect(Math.abs(w - 530)).toBeLessThan(20);
  });

  it("相关标题：锚点里没有应用名时，按字高找到上方的应用名并进来", () => {
    const plan = focusPlan(REGIONS_14538, ["24 分钟", "5 小时 54 分"], FOCUS_IMG, TWO_UP)!;
    const header = at(REGIONS_14538, 435, 91);
    expect(inside(plan.box, header)).toBe(true);
    expect(plan.hits).not.toContainEqual(header);
    expect(plan.box[1]).toBeGreaterThan(40);
  });

  it("上下不切半行、两侧不切字（并排图、整栏图、预览卡）", () => {
    for (const [regions, anchors] of [
      [REGIONS_14538, ROW_14538],
      [REGIONS_14381, ROW_14381],
    ] as const) {
      for (const out of [TWO_UP, WIDE, CARD]) {
        const box = focusBox(regions, anchors, FOCUS_IMG, out)!;
        expect(rowCuts(regions, box)).toEqual([]);
      }
      expect(sideCuts(regions, focusBox(regions, anchors, FOCUS_IMG, TWO_UP)!)).toEqual([]);
    }
  });

  it("上面没有标题：命中居中，上下边落在行间", () => {
    // 一栏等高的字（每 30px 一行、字高 20）、中间一行是命中
    const lines: OcrRegion[] = Array.from({ length: 30 }, (_, i) => [600, 40 + i * 30, 400, 20, i === 15 ? "约 12 分钟" : "x"]);
    const [, y, , h] = focusBox(lines, ["12 分钟"], FOCUS_IMG, TWO_UP)!;
    const hit = lines[15];
    expect(Math.abs(y + h / 2 - (hit[1] + hit[3] / 2))).toBeLessThan(30);
    expect(rowCuts(lines, [600, y, 400, h])).toEqual([]);
  });

  it("标题离得太远（最大倍数也框不下）就不并", () => {
    const regions: OcrRegion[] = [
      [600, 40, 200, 40, "x"],
      ...Array.from({ length: 20 }, (_, i): OcrRegion => [600, 500 + i * 26, 300, 18, i === 6 ? "8 分钟" : "x"]),
    ];
    const box = focusBox(regions, ["8 分钟"], FOCUS_IMG, TWO_UP)!;
    expect(inside(box, regions[0])).toBe(false);
    expect(inside(box, regions[7])).toBe(true);
  });

  it("缩小倍数夹在 [1.5, 1.8]；高按输出比例", () => {
    for (const [regions, anchors] of [
      [REGIONS_14538, ROW_14538],
      [REGIONS_14381, ROW_14381],
    ] as const) {
      for (const out of [TWO_UP, CARD, WIDE]) {
        const [, , w, h] = focusBox(regions, anchors, FOCUS_IMG, out)!;
        const s = w / out.w;
        expect(s).toBeGreaterThanOrEqual(CROP_SCALE_MIN - 0.01);
        expect(s).toBeLessThanOrEqual(CROP_SCALE_MAX + 0.01);
        expect(Math.abs(h / w - out.h / out.w)).toBeLessThan(0.01);
      }
    }
  });

  it("夹在图内：命中贴着图边时框也不出图", () => {
    const corner: OcrRegion[] = [[1850, 1040, 60, 30, "12 分钟"], [10, 10, 40, 20, "x"]];
    const [x, y, w, h] = focusBox(corner, ["12 分钟"], FOCUS_IMG, TWO_UP)!;
    expect(x).toBeGreaterThanOrEqual(0);
    expect(y).toBeGreaterThanOrEqual(0);
    expect(x + w).toBeLessThanOrEqual(FOCUS_IMG.w);
    expect(y + h).toBeLessThanOrEqual(FOCUS_IMG.h);
    expect(inside([x, y, w, h], corner[0])).toBe(true);
  });

  it("没有强命中 → null（没有退路：本轮检索词不参与）", () => {
    expect(focusBox(REGIONS_14538, ["没有这个词"], FOCUS_IMG, TWO_UP)).toBeNull();
    expect(focusBox(REGIONS_14538, [], FOCUS_IMG, TWO_UP)).toBeNull();
    expect(focusBox([[100, 100, 60, 20, "15h"]], ["5h"], FOCUS_IMG, TWO_UP)).toBeNull();
    // 全小写的普通词字面上命中了也不裁
    expect(focusBox([[100, 100, 60, 20, "video"]], ["video"], FOCUS_IMG, TWO_UP)).toBeNull();
  });

  it("原图太小（连 1.5 倍都给不了）不裁", () => {
    expect(focusBox(REGIONS_14538.filter((r) => r[0] + r[2] < 500 && r[1] + r[3] < 280), ["24 分钟"], { w: 500, h: 280 }, TWO_UP)).toBeNull();
  });

  it("同一组 region、锚点、尺寸只算一次", () => {
    expect(focusPlan(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP)).toBe(focusPlan(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP));
  });
});

describe("这一帧能不能裁", () => {
  const frame = (absPath: string, regions: OcrRegion[] | null) => ({ absPath, ocrRegions: regions ? JSON.stringify(regions) : null });

  it("压缩过的文件（*.history.jpg）不裁：OCR 坐标对不上", () => {
    expect(cropEligible(frame("C:/shots/2026/11/14/172513.webp", REGIONS_14538))).toBe(true);
    expect(cropEligible(frame("C:/shots/2026/11/14/172513.history.jpg", REGIONS_14538))).toBe(false);
    expect(cropEligible(frame("C:/shots/2026/11/14/172513.HISTORY.JPEG", REGIONS_14538))).toBe(false);
    expect(cropEligible(frame("C:/shots/a.webp", null))).toBe(false);
    expect(cropEligible(frame("C:/shots/a.webp", []))).toBe(false);
  });

  it("region 超出原图尺寸 2% 以上不裁（压缩过但没改名、或文件换过）", () => {
    expect(regionsOverflow(REGIONS_14538, FOCUS_IMG)).toBe(false);
    const half = { w: 960, h: 540 };
    expect(regionsOverflow(REGIONS_14538, half)).toBe(true);
    expect(focusBox(REGIONS_14538, ROW_14538, half, CARD)).toBeNull();
    // 2% 以内的误差照样裁
    expect(regionsOverflow([[1900, 10, 50, 20, "x"]], FOCUS_IMG)).toBe(false);
  });
});

describe("预览卡那一行字", () => {
  it("命中 region 和同一行、在裁切框里的邻居按 x 拼接；隔得远用「 · 」", () => {
    const plan = focusPlan(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP)!;
    expect(ocrLineAround(REGIONS_14538, plan.hit, plan.box)).toBe("24 分钟 · 5 小时 54 分");
    expect(strongLine(REGIONS_14538, ROW_14538, FOCUS_IMG, TWO_UP)).toEqual({ text: "24 分钟 · 5 小时 54 分", terms: plan.terms });
    // 不限框：同一行更远的那一处也拼上
    expect(ocrLineAround(REGIONS_14538, plan.hit)).toContain("5 小时 54 分 · 5 小时 54 分");
  });

  it("裁不了（原图太小）但有强命中：取得分最高的那个命中的整行", () => {
    expect(strongLine(REGIONS_14538, ROW_14538, { w: 500, h: 280 }, TWO_UP)?.text).toContain("5 小时 54 分");
  });

  it("<mark> 的切分：空白可多可少", () => {
    expect(markTerms("24 分钟 · 5小时 54分", ["5 小时 54 分"])).toEqual([
      ["24 分钟 · ", false],
      ["5小时 54分", true],
    ]);
    expect(markTerms("没有", ["5 小时"])).toEqual([["没有", false]]);
  });
});
