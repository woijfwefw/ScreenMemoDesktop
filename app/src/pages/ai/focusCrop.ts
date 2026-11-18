/**
 * D03 · 焦点裁切（规格 §3.4「焦点裁切」）：纯函数，不读 React / DOM。
 *
 * 正文里引用的截图不再整张缩小，而是以「引用它的那一行 / 那一句里提到的东西」（锚点词：数字 + 单位「5 小时 54 分」、
 * 引号里的词、≥3 个字母的拉丁词）在截图文字（OCR 框，原图像素坐标）里的位置为中心，按原图约 1:1.5–1:1.8 缩小取一块，
 * 让「5 小时 54 分」在正文栏里直接读得清。
 *
 * - anchorTerms(text)：从一行 / 一句里挑锚点词（remarkFigures 写进 data-anchors；预览卡按 chip 所在的行 / 句现算）。
 * - 强命中（isStrongHit / findHits，裁不裁的唯一判据，见下面「强命中」那一节）：锚点词在截图文字里出现，而且这个词说的是
 *   具体的东西（数字 + 单位、引号里的词、像标签一样单独出现的专名）。本轮的截图文字检索词（turn.queries）不算：它们是整轮的，
 *   不是这一处引用说的东西——对话 4 里检索词「小时」命中 Telegram 截图角落的「14小时前」，裁出来毫无意义。
 *   没有强命中 → 不裁：整张图按比例缩放，预览卡不出 OCR 那一行、改写窗口标题。
 * - focusPlan(regions, anchors, img, out)：
 *   1. 中心 = 得分最高的强命中（锚点越长越高，数字 + 单位加权；同分时选周围能一起框进来的命中多的），收拢中心周围能放进同一
 *      裁切框（按 1.8 倍算）的其它强命中 → 命中簇。
 *   2. 相关标题：命中簇上方最近的一块「标题」（字高比全图文字的中位字高大 30% 以上、横向是一行字、上方隔着一段空隙），
 *      放得进就并进来（统计卡上方的应用名「Claude」那一行）。
 *   3. 构图：裁切宽 = out.w × S、高 = out.h × S，S 在 [1.5, 1.8] 里按 0.01 挑（越接近 1.65 越好），按代价最小选 S 和位置：
 *      - 上下两条边落在两行文字之间的空隙里：切到一行字 1000；离字不到 6px、落在行距里（而不是区块之间的大空隙）加一点；
 *      - 左右两条竖边切到的字每行 60，离框里的字不到 12px 加一点；框进来的别的栏（≥ 48 宽的竖向空白隔开的侧栏、旁边的窗口）
 *        的字每块 15；
 *      - 最上面是标题时，上边贴着标题上方的空隙（标题上面那一行——面包屑 / 工具栏——不进框），剩下的高度往下排满整行；
 *        不是标题时，命中簇居中。
 *      对话 4 的两张：左 x322 / y67 / w578、右 x476 / y71 / w519，和稿子手调的框（x318 / y58 / w580、x490 / y72 / w530）一致：
 *      应用名 + 统计卡 + 「使用节律」标题，不带面包屑、不切半行字。
 *   任何一个 region 超出原图尺寸 2% 以上（压缩过但没改名、或 OCR 时的图和现在的文件对不上）、原图太小（连 1.5 倍都给不了）→ null。
 * - cropEligible(frame)：有 OCR 框、不是历史压缩出来的 *.history.jpg（压缩会缩小原图，OCR 坐标对不上，F13）。
 * - ocrLineAround(regions, hit, box)：预览卡那一行字 = 命中 region 和同一行（竖直中心差 < 0.6 行高、在裁切框里）的邻居，按 x 拼接。
 */
import { parseRegions, type OcrRegion } from "../../format";

export type Box = [x: number, y: number, w: number, h: number];
export type Size = { w: number; h: number };
export type FocusPlan = {
  box: Box;
  /** 中心那个命中 */
  hit: OcrRegion;
  /** 框进来的全部命中（含中心） */
  hits: OcrRegion[];
  /** 命中了的锚点词（预览卡标 <mark>） */
  terms: string[];
};

/** 缩小倍数（裁切宽 / 输出宽）：越接近 1.65 越好，夹在 [1.5, 1.8] */
export const CROP_SCALE = 1.65;
export const CROP_SCALE_MIN = 1.5;
export const CROP_SCALE_MAX = 1.8;
/** 命中簇外接框离裁切框边的留白（原图像素） */
const PAD = 12;
/** region 超出原图多少算「对不上」 */
const OVERFLOW = 0.02;

/* ---------------- 归一化与锚点词 ---------------- */

/** 归一化：全角转半角（NFKC）、去空白、小写 */
export function normText(text: string): string {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .toLowerCase();
}

const NUM = String.raw`\d[\d,，]*(?:\.\d+)?`;
const H = String.raw`(?:小时|(?:hours?|hrs?|h)(?![A-Za-z]))`;
const M = String.raw`(?:分钟|分|(?:minutes?|mins?|m)(?![A-Za-z]))`;
const S = String.raw`(?:秒钟|秒|(?:seconds?|secs?|s)(?![A-Za-z]))`;
/** 时长：大单位在前可连写「5 小时 54 分」「4h 30m」「1 分 20 秒」 */
const DURATION = String.raw`${NUM}\s*${H}(?:\s*${NUM}\s*${M})?(?:\s*${NUM}\s*${S})?|${NUM}\s*${M}(?:\s*${NUM}\s*${S})?|${NUM}\s*${S}`;
/** 别的计数 */
const COUNT = String.raw`${NUM}\s*(?:%|个|次|条|帧)`;
const NUM_UNIT = new RegExp(String.raw`(?<![\d.])(?:${DURATION}|${COUNT})`, "gu");
const NUM_UNIT_ONE = new RegExp(String.raw`^(?:${DURATION}|${COUNT})$`, "u");
/** 引号里的词 */
const QUOTED = /[“"「『《‘]([^”"」』》’\n]{1,24})[”"」』》’]/gu;
/** ≥3 个字母的拉丁词（应用名、界面上的英文） */
const LATIN = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9+#&-]{2,}(?![A-Za-z0-9])/gu;
/** 单独一个拉丁词（LATIN 挑出来的那种） */
const LATIN_ONE = /^[A-Za-z][A-Za-z0-9+#&-]{2,}$/u;
/** 英文回答里太常见、会到处命中的词 */
const STOP = new Set(
  "the and for with this that from into onto over under was were are has have had you your our their his her its but not all any can could would should will about after before than then them they there these those what when where which who why how only also just more most some such each both other per via".split(
    " ",
  ),
);

/** 数字 + 单位的锚点（加权） */
export const isNumUnit = (term: string) => NUM_UNIT_ONE.test(term.trim());

/**
 * 一行 / 一句里的锚点词（按出现顺序去重，最多 max 个）：数字 + 单位、引号里的词、≥3 个字母的拉丁词。
 * 「Claude 当天 24 分钟、近 7 天 5 小时 54 分」→ ["24 分钟", "5 小时 54 分", "Claude"]（数字 + 单位排在前面）
 */
export function anchorTerms(text: string, max = 8): string[] {
  const src = String(text ?? "");
  const nums: string[] = [];
  const quoted: string[] = [];
  const words: string[] = [];
  for (const m of src.matchAll(NUM_UNIT)) nums.push(m[0].trim());
  for (const m of src.matchAll(QUOTED)) if (m[1].trim()) quoted.push(m[1].trim());
  for (const m of src.matchAll(LATIN)) if (!STOP.has(m[0].toLowerCase())) words.push(m[0]);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const term of [...nums, ...quoted, ...words]) {
    const key = normText(term);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= max) break;
  }
  return out;
}

/* ---------------- 强命中 ---------------- */

const regionText = (r: OcrRegion) => String(r[4] ?? "");
const charLen = (s: string) => [...s].length;

/** 一个锚点在一段（已归一化的）region 文字里出现：以数字 / 拉丁字母开头的锚点前面不能紧跟数字 / 字母（「5h」不算命中「15h」） */
function contains(hay: string, needle: string): boolean {
  if (!needle) return false;
  const first = needle[0];
  const guardLeft = /[0-9a-z]/.test(first);
  const guardRight = /[0-9]/.test(needle[needle.length - 1]);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = at > 0 ? hay[at - 1] : "";
    const after = hay[at + needle.length] ?? "";
    if (guardLeft && /[0-9a-z]/.test(before)) continue;
    if (guardRight && /[0-9]/.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * 锚点词是哪一类：
 * - number：数字 + 单位（「5 小时 54 分」「24 分钟」「11.1%」「4h 30m」「1,610 帧」）；
 * - name：单个拉丁词，带大写字母或数字——应用名、产品名（「Telegram」「ScreenMemo」「GitHub」「Win11」）；
 * - word：单个全小写的拉丁词（英文回答里的普通词「spent」「video」、行内代码里的「false」）；
 * - quote：其余的（anchorTerms 只会从引号里挑出这种：「近 7 天」「Select a folder」）。
 */
export type TermKind = "number" | "name" | "word" | "quote";
export function termKind(term: string): TermKind {
  const t = String(term ?? "").trim();
  if (isNumUnit(t)) return "number";
  if (LATIN_ONE.test(t)) return /[A-Z0-9]/.test(t) ? "name" : "word";
  return "quote";
}

/** 专名要「像标签一样」出现：占 region 文字（归一化后）的一半以上 */
export const LABEL_SHARE = 0.5;

/** 松的命中（只看字面）：归一化后 region 文字包含锚点，或锚点包含 ≥4 字的 region 文字（OCR 把一个数拆成两块时） */
export function matchesTerm(text: string, term: string): boolean {
  const hay = normText(text);
  const norm = normText(term);
  if (!hay || !norm) return false;
  return contains(hay, norm) || (charLen(hay) >= 4 && norm.includes(hay));
}

/**
 * 强命中：一块截图文字（一个 OCR region）和引用它的那一行 / 那一句的一个锚点词，满足
 *   1. 字面命中（matchesTerm），并且
 *   2. 这个词说的是具体的东西：
 *      - number：一律算（数字连同单位一起对上，「24 分钟」不会命中「124 分钟」）；
 *      - quote：归一化后 ≥ 2 个字；
 *      - name：像标签一样单独出现——词占这块文字的一半以上（应用页标题「Claude」、侧栏的「ScreenMemo」算；
 *        Telegram 截图里一条更新日志「Claude … in GitHub Copilot」里顺带提到的「Claude」不算）；
 *      - word：不算（全小写的普通词到处都有）。
 * 本轮的截图文字检索词从来不算强命中（不传进来）。一帧有没有强命中，决定它裁不裁。
 */
export function isStrongHit(text: string, term: string): boolean {
  if (!matchesTerm(text, term)) return false;
  const norm = normText(term);
  switch (termKind(term)) {
    case "number":
      return true;
    case "quote":
      return charLen(norm) >= 2;
    case "name":
      return charLen(norm) >= LABEL_SHARE * charLen(normText(text));
    default:
      return false;
  }
}

type Hit = { region: OcrRegion; score: number; terms: string[] };

/** 锚点的权重：归一化后的字数，数字 + 单位 ×2 */
export const termWeight = (term: string) => [...normText(term)].length * (isNumUnit(term) ? 2 : 1);

/**
 * findHits 的结果缓存：同一组 region（regionsOfFrame 按 JSON 缓存，同一帧是同一个数组）× 同样的锚点只算一次。
 * 正文图组每次重渲染（流式 token、帧补水、图标载入、整段对话的索引变了）都要判断「有没有强命中」，一帧几百个框 × 每个锚点要
 * normText 好几遍，不缓存时一张密集的屏幕要几毫秒。key 用锚点拼成的字符串（流式时锚点数组每次都是新的）
 */
const hitCache = new WeakMap<readonly OcrRegion[], Map<string, readonly Hit[]>>();
const HIT_CACHE_PER_FRAME = 24;

/** 强命中的 region（得分 = 命中的锚点里分最高的：锚点越长越高，数字 + 单位 ×2）。结果按 region 数组 + 锚点缓存，调用方不要改它 */
export function findHits(regions: readonly OcrRegion[], anchors: readonly string[]): readonly Hit[] {
  const key = anchors.join("\u0001");
  let cache = hitCache.get(regions);
  const hit = cache?.get(key);
  if (hit) return hit;
  const out = computeHits(regions, anchors);
  if (!cache) {
    cache = new Map();
    hitCache.set(regions, cache);
  }
  cache.set(key, out);
  if (cache.size > HIT_CACHE_PER_FRAME) cache.delete(cache.keys().next().value as string);
  return out;
}

function computeHits(regions: readonly OcrRegion[], anchors: readonly string[]): Hit[] {
  const terms = anchors.filter((term) => normText(term)).map((term) => ({ term, weight: termWeight(term) }));
  if (terms.length === 0) return [];
  const out: Hit[] = [];
  for (const region of regions) {
    if (!validRegion(region)) continue;
    const text = regionText(region);
    if (!normText(text)) continue;
    let score = 0;
    const matched: string[] = [];
    for (const a of terms) {
      if (!isStrongHit(text, a.term)) continue;
      matched.push(a.term);
      score = Math.max(score, a.weight);
    }
    if (score > 0) out.push({ region, score, terms: matched });
  }
  return out;
}

/** 这一帧的截图文字里有没有强命中（决定正文图按裁切排还是整张图、预览卡出 OCR 那一行还是窗口标题） */
export function hasStrongMatch(regions: readonly OcrRegion[], anchors: readonly string[]): boolean {
  return findHits(regions, anchors).length > 0;
}

const validRegion = (r: unknown): r is OcrRegion =>
  Array.isArray(r) && r.length >= 4 && [0, 1, 2, 3].every((i) => Number.isFinite(Number(r[i]))) && Number(r[2]) > 0 && Number(r[3]) > 0;

/* ---------------- 几何 ---------------- */

type Rect = { x0: number; y0: number; x1: number; y1: number };
const rectOf = (r: OcrRegion): Rect => ({ x0: r[0], y0: r[1], x1: r[0] + r[2], y1: r[1] + r[3] });
const union = (a: Rect, b: Rect): Rect => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
const centerDist = (a: Rect, b: Rect) => Math.hypot((a.x0 + a.x1 - b.x0 - b.x1) / 2, (a.y0 + a.y1 - b.y0 - b.y1) / 2);
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/**
 * 以 center 为中心，能和它一起放进 maxW × maxH 的命中：先收带来新锚点的（离得近的先收：一行里「今天 24 分钟」「近 7 天 5 小时 54 分」
 * 两个数都框进来，比框两遍同一个数有用），再收剩下的里面和已收的在同几行的（旁边一格「近 30 天 5 小时 54 分」；
 * 下面列表里又出现一次的同一个数不收，不然框会被拖着往下走）。得分 = 框进来的不同锚点的权重之和
 */
function clusterAround(center: Hit, hits: readonly Hit[], weights: ReadonlyMap<string, number>, maxW: number, maxH: number): { members: Hit[]; rect: Rect; score: number } {
  const c = rectOf(center.region);
  let rect = c;
  const members = [center];
  const covered = new Set(center.terms);
  const others = hits.filter((h) => h !== center).sort((a, b) => centerDist(c, rectOf(a.region)) - centerDist(c, rectOf(b.region)));
  const fits = (h: Hit) => {
    const next = union(rect, rectOf(h.region));
    return next.x1 - next.x0 + 2 * PAD <= maxW && next.y1 - next.y0 + 2 * PAD <= maxH ? next : null;
  };
  for (const pass of [0, 1]) {
    for (const h of others) {
      if (members.includes(h)) continue;
      if (pass === 0 && h.terms.every((term) => covered.has(term))) continue;
      if (pass === 1 && (h.region[1] >= rect.y1 || h.region[1] + h.region[3] <= rect.y0)) continue;
      const next = fits(h);
      if (!next) continue;
      rect = next;
      members.push(h);
      h.terms.forEach((term) => covered.add(term));
    }
  }
  let score = 0;
  covered.forEach((term) => (score += weights.get(term) ?? 0));
  return { members, rect, score };
}

/** 有 region 超出原图尺寸 2% 以上：OCR 时的图和现在的文件对不上，不能按坐标裁 */
export function regionsOverflow(regions: readonly OcrRegion[], img: Size): boolean {
  return regions.some((r) => validRegion(r) && (r[0] + r[2] > img.w * (1 + OVERFLOW) || r[1] + r[3] > img.h * (1 + OVERFLOW)));
}

/* ---------------- 构图：标题、行间空隙 ---------------- */

/** 标题字：比全图文字的中位字高大 30% 以上 */
export const HEADING_RATIO = 1.3;
/** 边离字至少这么远（原图像素） */
const CLEAR = 6;
/** 行间空隙到这么大算区块之间（边落在这里最好） */
const SECTION_GAP = 48;
/** 标题上方留白的上限 */
const HEAD_MARGIN = 24;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 像一行标题：字高 ≥ 中位字高 × 1.3、横向是一行字（宽 ≥ 1.5 × 高，排除图标、单个符号） */
const isHeadingLike = (r: OcrRegion, medianH: number) => medianH > 0 && r[3] >= HEADING_RATIO * medianH && r[2] >= 1.5 * r[3];

/** 和横向区间 [x0, x1) 有重叠的 region */
const inColumn = (r: OcrRegion, x0: number, x1: number) => r[0] < x1 && r[0] + r[2] > x0;

/** 竖直方向被文字占着的带：和 [x0, x1) 有横向重叠的 region 按竖直重叠合并，按 top 排序 */
type Band = [top: number, bottom: number];
function bandsIn(regions: readonly OcrRegion[], x0: number, x1: number): Band[] {
  const spans = regions
    .filter((r) => inColumn(r, x0, x1))
    .map((r): Band => [r[1], r[1] + r[3]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Band[] = [];
  for (const [top, bottom] of spans) {
    const last = out[out.length - 1];
    if (last && top < last[1]) last[1] = Math.max(last[1], bottom);
    else out.push([top, bottom]);
  }
  return out;
}

/**
 * 一条横边放在 e 的代价：切到一行字 → 1000；离字不到 6px → 每差 1px 加 4；落在行距里（空隙 < 48）比落在区块之间贵，最多加 24。
 * 图的上下边缘不算切。
 */
function edgeCost(bands: readonly Band[], e: number, limit: number): number {
  if (e <= 0 || e >= limit) return 0;
  let above = -Infinity;
  let below = Infinity;
  for (const [top, bottom] of bands) {
    if (top < e && e < bottom) return 1000;
    if (bottom <= e) above = Math.max(above, bottom);
    else if (top >= e) below = Math.min(below, top);
  }
  let cost = 0;
  const clear = Math.min(e - above, below - e);
  if (clear < CLEAR) cost += (CLEAR - clear) * 4;
  const gap = below - above;
  if (gap < SECTION_GAP) cost += (1 - gap / SECTION_GAP) * 24;
  return cost;
}

/** region 上方（在 column 里）最近一块文字的下沿；上面没有字 → -Infinity */
function bottomAbove(regions: readonly OcrRegion[], r: OcrRegion, column: [number, number]): number {
  let above = -Infinity;
  for (const o of regions) {
    if (o === r || !inColumn(o, column[0], column[1])) continue;
    const bottom = o[1] + o[3];
    if (bottom <= r[1]) above = Math.max(above, bottom);
  }
  return above;
}

/**
 * 标题：标题字，而且上方（在 column 里）隔着一段空隙（≥ 12、≥ 0.6 字高）——一段内容的开头。
 * 列表 / 侧栏里挨着排的选中项字也可能大，但上面紧贴着别的字，不算
 */
const isHeading = (regions: readonly OcrRegion[], r: OcrRegion, medianH: number, column: [number, number]) =>
  isHeadingLike(r, medianH) && r[1] - bottomAbove(regions, r, column) >= Math.max(PAD, 0.6 * r[3]);

/**
 * 命中簇上方最近的标题（相关标题）：标题、在框的这一栏里（横向和 column 有重叠）、整个在命中簇上面，
 * 并进命中簇后用最大倍数还放得下
 */
function headingAbove(regions: readonly OcrRegion[], keep: Rect, medianH: number, maxW: number, maxH: number, column: [number, number]): OcrRegion | null {
  const candidates = regions
    .filter((r) => isHeadingLike(r, medianH) && inColumn(r, column[0], column[1]) && r[1] + r[3] <= keep.y0 + 1)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  for (const r of candidates) {
    const u = union(keep, rectOf(r));
    if (u.x1 - u.x0 + 2 * PAD > maxW || u.y1 - u.y0 + 2 * PAD > maxH) continue;
    if (isHeading(regions, r, medianH, column)) return r;
  }
  return null;
}

/* ---------------- 方案 ---------------- */

const planCache = new WeakMap<readonly OcrRegion[], Map<string, FocusPlan | null>>();

/**
 * 焦点裁切的方案（框 + 中心命中 + 框进来的命中）；没有强命中、原图太小、region 对不上 → null。
 * 同一组 region（regionsOfFrame 按 JSON 缓存，同一帧是同一个数组）、同样的锚点和尺寸只算一次。
 */
export function focusPlan(regions: readonly OcrRegion[], anchors: readonly string[], img: Size, out: Size): FocusPlan | null {
  if (!(img.w > 0 && img.h > 0 && out.w > 0 && out.h > 0) || regions.length === 0) return null;
  const key = `${anchors.join("\u0001")}|${img.w}x${img.h}|${out.w}x${out.h}`;
  let cache = planCache.get(regions);
  if (cache?.has(key)) return cache.get(key) ?? null;
  const plan = computePlan(regions, anchors, img, out);
  if (!cache) {
    cache = new Map();
    planCache.set(regions, cache);
  }
  cache.set(key, plan);
  if (cache.size > 24) cache.delete(cache.keys().next().value as string);
  return plan;
}

function computePlan(regions: readonly OcrRegion[], anchors: readonly string[], img: Size, out: Size): FocusPlan | null {
  if (regionsOverflow(regions, img)) return null;
  // 原图能给的最大倍数
  const fit = Math.min(img.w / out.w, img.h / out.h);
  if (fit < CROP_SCALE_MIN) return null;
  const hits = findHits(regions, anchors);
  if (hits.length === 0) return null;
  const maxScale = Math.min(CROP_SCALE_MAX, fit);
  const maxW = out.w * maxScale;
  const maxH = out.h * maxScale;

  // 1. 中心：得分最高；同分时选周围能一起框进来的总分高的；再一样取靠上靠左的（结果稳定）
  const weights = new Map(anchors.map((term) => [term, termWeight(term)]));
  let best: { center: Hit; members: Hit[]; rect: Rect; score: number } | null = null;
  for (const hit of hits) {
    const c = clusterAround(hit, hits, weights, maxW, maxH);
    if (
      !best ||
      hit.score > best.center.score ||
      (hit.score === best.center.score &&
        (c.score > best.score || (c.score === best.score && (hit.region[1] < best.center.region[1] || (hit.region[1] === best.center.region[1] && hit.region[0] < best.center.region[0])))))
    ) {
      best = { center: hit, ...c };
    }
  }
  if (!best) return null;

  // 2. 相关标题：命中簇上方最近的标题字，放得下就并进来
  const valid = regions.filter(validRegion);
  const medianH = median(valid.map((r) => r[3]));
  let keep = best.rect;
  const column: [number, number] = [(keep.x0 + keep.x1) / 2 - maxW / 2, (keep.x0 + keep.x1) / 2 + maxW / 2];
  const heading = headingAbove(valid, keep, medianH, maxW, maxH, column);
  if (heading) keep = union(keep, rectOf(heading));
  // 最上面那块字：是标题、上面隔着一段空隙 → 上边贴着它上方的空隙，剩下的高度往下排；否则命中簇居中
  const top = [...best.members.map((m) => m.region), ...(heading ? [heading] : [])].reduce((a, b) => (b[1] < a[1] ? b : a));
  const headed = isHeading(valid, top, medianH, column);
  const aboveHead = bottomAbove(valid, top, column);
  const headTop = top[1] - Math.min(HEAD_MARGIN, Math.max(PAD, (top[1] - aboveHead) / 2));

  // 3. 构图：S 在 [1.5, 最大倍数] 里按 0.01 挑，上下边落在行间空隙里
  const keepW = keep.x1 - keep.x0;
  const keepH = keep.y1 - keep.y0;
  const needS = Math.max(CROP_SCALE_MIN, (keepW + 2 * PAD) / out.w, (keepH + 2 * PAD) / out.h);
  const scales: number[] = [];
  for (let s = CROP_SCALE_MIN; s <= maxScale + 1e-9; s = Math.round((s + 0.01) * 100) / 100) if (s >= needS - 1e-9) scales.push(s);
  if (scales.length === 0) scales.push(maxScale);
  const cy = (keep.y0 + keep.y1) / 2;
  let chosen: { x: number; y: number; w: number; h: number; cost: number } | null = null;
  for (const s of scales) {
    const w = Math.min(img.w, Math.round(out.w * s));
    const h = Math.min(img.h, Math.round(out.h * s));
    const target = headed ? headTop : cy - h / 2;
    const pull = headed ? 1 : 0.12;
    const scaleCost = Math.abs(s - CROP_SCALE) * 100;
    const pad = keepH + 2 * PAD <= h ? PAD : Math.max(0, (h - keepH) / 2);
    let lo = Math.max(0, Math.ceil(keep.y1 + pad - h));
    const hi = Math.min(img.h - h, Math.floor(keep.y0 - pad));
    if (lo > hi) continue;
    // 上面是标题：标题上方那一行（面包屑、工具栏、窗口顶上透出的壁纸）不进框——放得下的话
    if (headed && Math.ceil(aboveHead) + 1 <= hi) lo = Math.max(lo, Math.ceil(aboveHead) + 1);
    // 左右：命中簇居中，按大致的上下范围平移到两条竖边切到的字最少、别的栏（侧栏、旁边的窗口）的字最少、离字不太近
    const { x, margin } = placeX(valid, keep, w, img.w, [target, target + h]);
    const bands = bandsIn(valid, x, x + w);
    const sides = sideRegions(valid, x, w);
    const foreign = foreignRegions(valid, keep, x, w, [target, target + h]);
    for (let y = lo; y <= hi; y += 1) {
      const cost =
        edgeCost(bands, y, img.h) + edgeCost(bands, y + h, img.h) + rowsIn(sides, y, h) * SIDE_CUT + rowsIn(foreign, y, h) * FOREIGN + margin + scaleCost + Math.abs(y - target) * pull;
      if (!chosen || cost < chosen.cost - 1e-9) chosen = { x, y, w, h, cost };
    }
  }
  if (!chosen) {
    // 放不下（不该发生）：按最大倍数居中
    const w = Math.round(maxW);
    const h = Math.round(maxH);
    chosen = { x: Math.round(clamp((keep.x0 + keep.x1) / 2 - w / 2, 0, img.w - w)), y: Math.round(clamp(cy - h / 2, 0, img.h - h)), w, h, cost: 0 };
  }
  // 左右按真的上下范围再挑一次：总代价（上下边 + 左右）不能因此变大
  const { y, w, h } = chosen;
  let { x } = chosen;
  const again = placeX(valid, keep, w, img.w, [y, y + h]).x;
  if (again !== x) {
    const costAt = (at: number) => {
      const bands = bandsIn(valid, at, at + w);
      return (
        edgeCost(bands, y, img.h) +
        edgeCost(bands, y + h, img.h) +
        rowsIn(sideRegions(valid, at, w), y, h) * SIDE_CUT +
        rowsIn(foreignRegions(valid, keep, at, w, [y, y + h]), y, h) * FOREIGN +
        sideMargin(valid, at, w, [y, y + h])
      );
    };
    if (costAt(again) <= costAt(x)) x = again;
  }
  const terms = [...new Set(best.members.flatMap((m) => m.terms))];
  return { box: [x, y, w, h], hit: best.center.region, hits: best.members.map((m) => m.region), terms };
}

/** 左右两条竖边（x、x + w）横穿的 region */
const sideRegions = (regions: readonly OcrRegion[], x: number, w: number) =>
  regions.filter((r) => (r[0] < x && x < r[0] + r[2]) || (r[0] < x + w && x + w < r[0] + r[2]));

/** 竖边切到的字：每行 60（读得出半句，比切掉半行字轻，但也要避开：稿子右图为此少框了「近 30 天」那一行） */
const SIDE_CUT = 60;
/** 栏间的竖向空白到这么宽算分栏（侧栏和内容区之间、两个窗口之间） */
const GUTTER = 48;
/** 框进来的别的栏的一块字：每块 15（读的人会以为侧栏的计数、旁边窗口的字和这里说的是一回事） */
const FOREIGN = 15;

/** list 里和 [y, y + h] 竖向有重叠的块数 */
function rowsIn(list: readonly OcrRegion[], y: number, h: number): number {
  let n = 0;
  for (const r of list) if (r[1] < y + h && r[1] + r[3] > y) n += 1;
  return n;
}

/** 框 [x, x + w] 里、整块在命中簇那一栏外面的字（栏按 span 这几行算） */
function foreignRegions(regions: readonly OcrRegion[], keep: Rect, x: number, w: number, span: [number, number]): OcrRegion[] {
  const [left, right] = columnOf(regions, keep, span);
  return regions.filter((r) => r[0] + r[2] > x && r[0] < x + w && (r[0] + r[2] <= left || r[0] >= right));
}

/**
 * 命中簇所在的那一栏 [L, R]：把 span 这几行里的字投到横轴上，命中簇左右最近的、≥ 48 宽的整条竖向空白就是栏界
 */
function columnOf(regions: readonly OcrRegion[], keep: Rect, span: [number, number]): [number, number] {
  const spans = regions
    .filter((r) => r[1] < span[1] && r[1] + r[3] > span[0])
    .map((r): [number, number] => [r[0], r[0] + r[2]])
    .sort((a, b) => a[0] - b[0]);
  let left = -Infinity;
  let right = Infinity;
  let end = -Infinity;
  for (const [x0, x1] of spans) {
    if (end > -Infinity && x0 - end >= GUTTER) {
      if (x0 <= keep.x0) left = Math.max(left, end);
      else if (end >= keep.x1) right = Math.min(right, x0);
    }
    end = Math.max(end, x1);
  }
  return [left, right];
}

/** 竖边离框里的字至少这么远（原图像素），近了每差 1px 加 1.5（「‹」返回箭头不贴着边） */
const CLEAR_X = 12;

/** 两条竖边离框里（span 这几行）最近的字太近的代价 */
function sideMargin(regions: readonly OcrRegion[], x: number, w: number, span: [number, number]): number {
  let left = Infinity;
  let right = Infinity;
  for (const r of regions) {
    if (r[1] >= span[1] || r[1] + r[3] <= span[0]) continue;
    if (r[0] >= x && r[0] + r[2] <= x + w) {
      left = Math.min(left, r[0] - x);
      right = Math.min(right, x + w - r[0] - r[2]);
    }
  }
  return (Math.max(0, CLEAR_X - left) + Math.max(0, CLEAR_X - right)) * 1.5;
}

/**
 * 框的 x：命中簇（留 12 边）放得下的范围里，两条竖边切到的字（每行 60）+ 别的栏的字（每块 15）+ 离字太近 + 离居中的距离（每 px 0.1）最少。
 * margin = 离字太近和离居中的代价（构图时按这个 x 一起比）
 */
function placeX(regions: readonly OcrRegion[], keep: Rect, w: number, limit: number, span: [number, number]): { x: number; margin: number } {
  const centered = clamp((keep.x0 + keep.x1) / 2 - w / 2, 0, limit - w);
  const pad = keep.x1 - keep.x0 + 2 * PAD <= w ? PAD : Math.max(0, (w - (keep.x1 - keep.x0)) / 2);
  const lo = Math.max(0, Math.ceil(keep.x1 + pad - w));
  const hi = Math.min(limit - w, Math.floor(keep.x0 - pad));
  if (lo > hi) return { x: Math.round(centered), margin: 0 };
  const [left, right] = columnOf(regions, keep, span);
  const rows = regions.filter((r) => r[1] < span[1] && r[1] + r[3] > span[0]);
  const foreign = rows.filter((r) => r[0] + r[2] <= left || r[0] >= right);
  let best = { x: Math.round(clamp(centered, lo, hi)), margin: 0 };
  let bestCost = Infinity;
  for (let x = lo; x <= hi; x += 1) {
    const margin = sideMargin(rows, x, w, span) + Math.abs(x - centered) * 0.1;
    let cost = margin;
    for (const r of rows) if ((r[0] < x && x < r[0] + r[2]) || (r[0] < x + w && x + w < r[0] + r[2])) cost += SIDE_CUT;
    for (const r of foreign) if (r[0] + r[2] > x && r[0] < x + w) cost += FOREIGN;
    if (cost < bestCost - 1e-9) {
      best = { x, margin };
      bestCost = cost;
    }
  }
  return best;
}

/** focusPlan 的框（规格 §3.4 的签名） */
export function focusBox(regions: readonly OcrRegion[], anchors: readonly string[], img: Size, out: Size): Box | null {
  return focusPlan(regions, anchors, img, out)?.box ?? null;
}

/* ---------------- 帧能不能裁 ---------------- */

/** 历史压缩重编码出来的文件（*.history.jpg）：可能缩小过，OCR 坐标对不上（F13） */
export const isCompressedPath = (path: string | null | undefined) => /\.history\.jpe?g$/i.test(String(path ?? ""));

/** 这一帧能不能按 OCR 坐标裁：有 OCR 框、不是压缩过的文件（原图尺寸要等图加载完再查 regionsOverflow） */
export function cropEligible(frame: { absPath: string; ocrRegions: string | null }): boolean {
  return !isCompressedPath(frame.absPath) && regionsOfFrame(frame).length > 0;
}

const regionCache = new Map<string, OcrRegion[]>();
/** 帧的 OCR 框（按 JSON 文字缓存：同一帧拿到的是同一个数组，focusPlan 按它缓存方案） */
export function regionsOfFrame(frame: { ocrRegions: string | null }): OcrRegion[] {
  const json = frame.ocrRegions;
  if (!json) return [];
  const hit = regionCache.get(json);
  if (hit) return hit;
  const list = parseRegions(json).filter(validRegion);
  regionCache.set(json, list);
  if (regionCache.size > 200) regionCache.delete(regionCache.keys().next().value as string);
  return list;
}

/** 原图尺寸还不知道时（预览卡先排文字）：按全部 region 的外包估一个 */
export function regionExtent(regions: readonly OcrRegion[]): Size {
  let w = 0;
  let h = 0;
  for (const r of regions) {
    w = Math.max(w, r[0] + r[2]);
    h = Math.max(h, r[1] + r[3]);
  }
  return { w, h };
}

/* ---------------- 预览卡那一行字 ---------------- */

/**
 * 命中 region 和同一行（竖直中心差 < 0.6 行高、水平中心在裁切框里）的邻居，按 x 排序拼接；
 * 两块之间隔得远（> 2 个行高）用「 · 」隔开，近的用空格
 */
export function ocrLineAround(regions: readonly OcrRegion[], hit: OcrRegion, box?: Box | null): string {
  const cy = hit[1] + hit[3] / 2;
  const lineH = Math.max(1, hit[3]);
  const row = regions.filter((r) => {
    if (r === hit) return true;
    if (!validRegion(r) || !regionText(r).trim()) return false;
    if (Math.abs(r[1] + r[3] / 2 - cy) >= 0.6 * lineH) return false;
    if (box) {
      const cx = r[0] + r[2] / 2;
      if (cx < box[0] || cx > box[0] + box[2]) return false;
    }
    return true;
  });
  row.sort((a, b) => a[0] - b[0]);
  let text = "";
  let prevEnd: number | null = null;
  for (const r of row) {
    const piece = regionText(r).trim();
    if (!piece) continue;
    if (prevEnd != null) text += r[0] - prevEnd > 2 * lineH ? " · " : " ";
    text += piece;
    prevEnd = r[0] + r[2];
  }
  return text;
}

/**
 * 预览卡那一行字（只在有强命中时）：按裁切方案的中心命中和框取同一行；方案给不出来（原图太小、压缩过的文件对不上坐标）
 * 但有强命中时，取得分最高、靠上靠左的那个命中所在的一整行。没有强命中 → null（卡上改写窗口标题）
 */
export function strongLine(regions: readonly OcrRegion[], anchors: readonly string[], img: Size, out: Size): { text: string; terms: string[] } | null {
  const plan = focusPlan(regions, anchors, img, out);
  if (plan) return { text: ocrLineAround(regions, plan.hit, plan.box), terms: plan.terms };
  // findHits 的结果是缓存里的那一份：复制了再排
  const [top] = [...findHits(regions, anchors)].sort((a, b) => b.score - a.score || a.region[1] - b.region[1] || a.region[0] - b.region[0]);
  return top ? { text: ocrLineAround(regions, top.region), terms: top.terms } : null;
}

/**
 * 一段文字按锚点词切开（空白可多可少：「5 小时 54 分」也能标出「5小时 54分」），给 <mark> 用。
 * 返回 [文字, 是不是命中] 的片段
 */
export function markTerms(text: string, terms: readonly string[]): [string, boolean][] {
  const sources = terms
    .map((term) => [...normText(term)])
    .filter((chars) => chars.length > 0)
    .sort((a, b) => b.length - a.length)
    .map((chars) => chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(String.raw`\s*`));
  if (sources.length === 0 || !text) return [[text, false]];
  const re = new RegExp(`(${sources.join("|")})`, "giu");
  const out: [string, boolean][] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m[0].length === 0) continue;
    const at = m.index ?? 0;
    if (at > last) out.push([text.slice(last, at), false]);
    out.push([text.slice(at, at + m[0].length), true]);
    last = at + m[0].length;
  }
  if (last < text.length) out.push([text.slice(last), false]);
  return out;
}
