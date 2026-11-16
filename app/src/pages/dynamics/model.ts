/**
 * 动态页的纯函数：状态归类、按小时分组、连续待归纳折叠、应用占比、窗口标题清洗、网址的显示（抽屉 / 查看器共用）、
 * 逐图描述范围、老格式关键操作的时间解析、类别 / 实体 / 敏感操作的标签。不依赖 React，测试在 model.test.ts、webTitles.test.ts。
 * 渲染器读的视图模型在 eventVM.ts。
 */
import type { FrameRow } from "../../types";
import type { SegmentRow } from "../../ai/segments";
import { categoryKeyOf, type CategoryKey, type EntityType } from "../../ai/segmentResult";
import { LEADING_RANGE } from "../../timeline/segmentsView";
import { chromiumSourceMayRunIn } from "../../settings/browserModel";

/* ---------------- 状态 ---------------- */

/** 一行的显示状态（比数据库的 status 多出运行时才知道的 running / merging / queued） */
export type SegState = "running" | "merging" | "queued" | "failed" | "empty" | "done" | "pending";
/** 顶栏状态 tabs */
export type StatusFilter = "all" | "done" | "pending" | "failed";
export type StatusClass = Exclude<StatusFilter, "all">;

export type StateCtx = {
  runningId: number | null;
  mergingId: number | null;
  /** 本页「现在归纳 / 重试」这一轮里还没轮到的段 */
  queued: ReadonlySet<number>;
  /** 批量补全 / 重建正在处理这一天：这一天的待归纳段都在队列里 */
  batchDay: boolean;
};

const hasText = (s: string | null | undefined) => {
  const t = s?.trim();
  return !!t && t.toLowerCase() !== "null";
};

export function segState(seg: SegmentRow, ctx: StateCtx): SegState {
  if (ctx.runningId != null && seg.id === ctx.runningId) return "running";
  if (ctx.mergingId != null && seg.id === ctx.mergingId) return "merging";
  if (seg.status === "pending" && (ctx.queued.has(seg.id) || ctx.batchDay)) return "queued";
  if (seg.status === "failed") return "failed";
  if (seg.status === "completed") return hasSummary(seg) ? "done" : "empty";
  return "pending";
}

/** 已完成的段有没有正文：output_text，或结构化结果里的 overall_summary（与「今日动态」同一口径） */
function hasSummary(seg: SegmentRow): boolean {
  if (hasText(seg.result?.outputText)) return true;
  const json = seg.result?.structuredJson;
  if (!hasText(json) || !json!.includes("overall_summary")) return false;
  return hasText(summaryText(seg, parseStructured(json)));
}

/** tabs 的归类：归纳中 / 排队中算「待归纳」，空摘要算「失败」，正在合并的仍是「已归纳」 */
export const statusClass = (s: SegState): StatusClass =>
  s === "done" || s === "merging" ? "done" : s === "failed" || s === "empty" ? "failed" : "pending";

export const matchesFilter = (s: SegState, f: StatusFilter) => f === "all" || statusClass(s) === f;

/** 小时标题的图例计数（已归纳 / 归纳中 / 失败 / 待归纳） */
export type LegendCounts = { done: number; running: number; failed: number; pending: number };

export function legendCounts(states: readonly SegState[]): LegendCounts {
  const c: LegendCounts = { done: 0, running: 0, failed: 0, pending: 0 };
  for (const s of states) {
    if (s === "done" || s === "merging") c.done++;
    else if (s === "running") c.running++;
    else if (s === "failed" || s === "empty") c.failed++;
    else c.pending++;
  }
  return c;
}

export function filterCounts(states: readonly SegState[]): Record<StatusFilter, number> {
  const c: Record<StatusFilter, number> = { all: states.length, done: 0, pending: 0, failed: 0 };
  for (const s of states) c[statusClass(s)]++;
  return c;
}

/* ---------------- 帧数 / 应用占比 ---------------- */

/** 段内真实帧数；后端没给聚合时退到样本张数 */
export const segFrames = (seg: Pick<SegmentRow, "frameCount" | "samplesTotal">) => seg.frameCount ?? seg.samplesTotal;
export const hasFrameCount = (seg: Pick<SegmentRow, "frameCount">) => typeof seg.frameCount === "number";

export type AppShare = { appId: string | null; frames: number; pct: number };

function toShares(counts: Map<string | null, number>): AppShare[] {
  let total = 0;
  counts.forEach((n) => (total += n));
  return [...counts.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || String(a[0] ?? "￿").localeCompare(String(b[0] ?? "￿")))
    .map(([appId, frames]) => ({ appId, frames, pct: total > 0 ? frames / total : 0 }));
}

function addAppCounts(seg: SegmentRow, into: Map<string | null, number>) {
  if (seg.apps && seg.apps.length) {
    for (const a of seg.apps) into.set(a.appId ?? null, (into.get(a.appId ?? null) ?? 0) + a.frames);
  } else {
    // 样本每 20 秒一张：样本占比 ≈ 时间占比
    for (const f of seg.samples) into.set(f.appId ?? null, (into.get(f.appId ?? null) ?? 0) + 1);
  }
}

/** 一段里各应用的占比（降序）。有后端聚合用真实帧数，否则用样本张数 */
export function appShares(seg: SegmentRow): AppShare[] {
  const m = new Map<string | null, number>();
  addAppCounts(seg, m);
  return toShares(m);
}

/** 多段合起来的占比（折叠行 / 小时标题 / 全天配色排名） */
export function mergedShares(segs: readonly SegmentRow[]): AppShare[] {
  const m = new Map<string | null, number>();
  for (const s of segs) addAppCounts(s, m);
  return toShares(m);
}

/** 83% / 2% / <1% / 100% */
export function fmtPct(p: number): string {
  if (p >= 0.995) return "100%";
  if (p >= 0.01) return `${Math.max(1, Math.round(p * 100))}%`;
  return p > 0 ? "<1%" : "0%";
}

/* ---------------- 窗口标题 ---------------- */

const BIDI = /[‎‏‪-‮⁦-⁩]/g;
const BROWSER_SUFFIX = /\s+[-–—]\s+(?:Google Chrome|Microsoft​?\s?Edge|Mozilla Firefox|Brave)$/i;
const UNREAD_LEAD = /^\(\d+\)\s+/;
const COUNT_TAIL = /\s+\(\d+\)$/;
/** 这些标题只是应用自己的名字，没有信息量 */
const GENERIC_TITLES = new Set(["weixin", "telegramdesktop", "新标签页", "new tab", "无标题", "untitled"]);

const exeBase = (appId: string | null | undefined) =>
  (appId ?? "").split(/[\\/]/).pop()!.replace(/\.exe$/i, "").trim().toLowerCase();

/**
 * 窗口标题 → 可读的一小段：去掉方向控制符、浏览器后缀、未读计数；
 * 和应用名 / 可执行文件名相同或是「新标签页」这类空标题时返回空串。
 */
export function cleanTitle(raw: string | null | undefined, appDisplayName?: string, appId?: string | null): string {
  if (!raw) return "";
  let t = raw.replace(BIDI, "").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 2; i++) {
    const next = t.replace(BROWSER_SUFFIX, "").replace(UNREAD_LEAD, "").replace(COUNT_TAIL, "").trim();
    if (next === t) break;
    t = next;
  }
  if (!t) return "";
  const low = t.toLowerCase();
  if (GENERIC_TITLES.has(low)) return "";
  if (appDisplayName && low === appDisplayName.trim().toLowerCase()) return "";
  if (appId && low === exeBase(appId)) return "";
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

/**
 * url / domain：浏览器扩展对上了网址的那几条（没装扩展时没有）。
 * frameIds：这一条背后的帧（后端聚合给；数样本时就是那几张样本），抽屉据此判断要不要遮挡。
 */
export type TitleCount = { appId: string | null; title: string; frames: number; url?: string; domain?: string; frameIds?: number[] };

/** 样本里的窗口标题按出现次数降序（后端没给聚合时用） */
export function titlesFromSamples(samples: readonly FrameRow[]): TitleCount[] {
  const m = new Map<string, TitleCount>();
  for (const f of samples) {
    const title = f.windowTitle?.trim();
    if (!title) continue;
    const key = `${f.appId ?? ""}\u0000${title}`;
    const cur = m.get(key);
    if (cur) {
      cur.frames++;
      cur.frameIds!.push(f.id);
    } else m.set(key, { appId: f.appId ?? null, title, frames: 1, frameIds: [f.id] });
  }
  return [...m.values()].sort((a, b) => b.frames - a.frames);
}

/** 帧数降序；帧数相同时带网址的条目排在纯窗口标题前面（截掉的总是信息更少的那条） */
const byFramesWebFirst = (a: TitleCount, b: TitleCount) => b.frames - a.frames || (b.url ? 1 : 0) - (a.url ? 1 : 0);

/** 两组帧 id 并起来（都没有时保持没有） */
const joinIds = (a: readonly number[] | undefined, b: readonly number[] | undefined): number[] | undefined =>
  a?.length ? (b?.length ? [...a, ...b] : [...a]) : b?.length ? [...b] : undefined;

/** 一段（或几段）的窗口标题计数：后端聚合优先，否则数样本 */
export function titleCounts(segs: readonly SegmentRow[]): TitleCount[] {
  const m = new Map<string, TitleCount>();
  for (const s of segs) {
    const src = s.titles && s.titles.length ? s.titles : titlesFromSamples(s.samples);
    for (const t of src) {
      const key = t.url ? `${t.appId ?? ""}\u0000url\u0000${t.url}` : `${t.appId ?? ""}\u0000${t.title}`;
      const cur = m.get(key);
      if (cur) {
        cur.frames += t.frames;
        const ids = joinIds(cur.frameIds, t.frameIds);
        if (ids) cur.frameIds = ids;
      } else {
        const ids = joinIds(t.frameIds, undefined);
        m.set(key, {
          appId: t.appId ?? null,
          title: t.title,
          frames: t.frames,
          ...(t.url ? { url: t.url, domain: t.domain } : {}),
          ...(ids ? { frameIds: ids } : {}),
        });
      }
    }
  }
  return [...m.values()].sort(byFramesWebFirst);
}

export type CleanTitle = { appId: string | null; title: string; frames: number; url?: string; domain?: string; frameIds?: number[] };

/**
 * 清洗 + 去重后的窗口标题（按帧数降序，最多 max 条）。
 * 带网址的条目：清洗后标题为空时用域名当标题；同一标题、同一网站（或没有网址）的几条并成一条，留帧数最多的网址。
 * 并起来的条目帧 id 也并起来（遮挡看的是这一条背后的所有帧）。
 */
export function cleanTitles(
  counts: readonly TitleCount[],
  appName: (id: string | null) => string,
  max = 4,
): CleanTitle[] {
  const out: CleanTitle[] = [];
  const index = new Map<string, CleanTitle>();
  for (const t of counts) {
    const c = cleanTitle(t.title, appName(t.appId), t.appId);
    const web = t.url && t.domain ? { url: t.url, domain: t.domain } : null;
    if (!c && !web) continue;
    const title = c || web!.domain;
    const key = title.toLowerCase();
    const hit = index.get(key);
    if (hit && (!web || !hit.domain || hit.domain === web.domain)) {
      hit.frames += t.frames;
      const ids = joinIds(hit.frameIds, t.frameIds);
      if (ids) hit.frameIds = ids;
      if (web && !hit.url) Object.assign(hit, web);
      continue;
    }
    if (out.length >= max) continue;
    const ids = joinIds(t.frameIds, undefined);
    const item: CleanTitle = { appId: t.appId, title, frames: t.frames, ...(web ?? {}), ...(ids ? { frameIds: ids } : {}) };
    if (!hit) index.set(key, item);
    out.push(item);
  }
  return out;
}

/**
 * 只显示文字的地方（卡片原始行、折叠行「· 窗口：…」、清单行标题）用的窗口标题：按显示文字去重，
 * 同一标题来自不同网站时只出现一次（不会写成「首页、首页」）。
 */
export function titleTexts(counts: readonly TitleCount[], appName: (id: string | null) => string, max = 4): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of cleanTitles(counts, appName, Infinity)) {
    const key = c.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c.title);
    if (out.length >= max) break;
  }
  return out;
}

/** 一段的前几个窗口标题（清洗、按显示文字去重） */
export function segTitles(seg: SegmentRow, appName: (id: string | null) => string, max = 4): string[] {
  return titleTexts(titleCounts([seg]), appName, max);
}

/**
 * 一个条目背后的帧（判断遮挡用）：后端给了 frameIds 就用它；老的主进程没给时，退到样本里同一应用、
 * 清洗后标题相同的几张，一张都对不上就算这个应用的全部样本（宁可多遮）。
 */
export function entryFrameIds(
  e: { appId: string | null; title: string; frameIds?: readonly number[] },
  samples: readonly FrameRow[],
  appName: (id: string | null) => string,
): number[] {
  if (e.frameIds && e.frameIds.length) return [...e.frameIds];
  const same = samples.filter((f) => (f.appId ?? null) === e.appId);
  const key = e.title.toLowerCase();
  const exact = same.filter((f) => cleanTitle(f.windowTitle, appName(f.appId ?? null), f.appId).toLowerCase() === key);
  return (exact.length ? exact : same).map((f) => f.id);
}

/* ---------------- 网址的显示 ---------------- */

const PUNY_BASE = 36;
const PUNY_TMIN = 1;
const PUNY_TMAX = 26;
const punyAdapt = (delta: number, points: number, first: boolean) => {
  let d = first ? Math.floor(delta / 700) : delta >> 1;
  d += Math.floor(d / points);
  let k = 0;
  while (d > ((PUNY_BASE - PUNY_TMIN) * PUNY_TMAX) >> 1) {
    d = Math.floor(d / (PUNY_BASE - PUNY_TMIN));
    k += PUNY_BASE;
  }
  return k + Math.floor(((PUNY_BASE - PUNY_TMIN + 1) * d) / (d + 38));
};
const punyDigit = (c: number) =>
  c >= 0x30 && c < 0x3a ? c - 0x16 : c >= 0x41 && c < 0x5b ? c - 0x41 : c >= 0x61 && c < 0x7b ? c - 0x61 : PUNY_BASE;

/** RFC 3492：一个 punycode 标签（不带 xn--）→ Unicode；不合法返回 null */
function punyDecode(input: string): string | null {
  const out: number[] = [];
  let n = 128;
  let i = 0;
  let bias = 72;
  const basic = Math.max(0, input.lastIndexOf("-"));
  for (let j = 0; j < basic; j++) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return null;
    out.push(c);
  }
  for (let pos = basic > 0 ? basic + 1 : 0; pos < input.length; ) {
    const old = i;
    for (let w = 1, k = PUNY_BASE; ; k += PUNY_BASE) {
      if (pos >= input.length) return null;
      const digit = punyDigit(input.charCodeAt(pos++));
      if (digit >= PUNY_BASE) return null;
      i += digit * w;
      if (i > 0x7fffffff) return null;
      const t = k <= bias ? PUNY_TMIN : k >= bias + PUNY_TMAX ? PUNY_TMAX : k - bias;
      if (digit < t) break;
      w *= PUNY_BASE - t;
      if (w > 0x7fffffff) return null;
    }
    const len = out.length + 1;
    bias = punyAdapt(i - old, len, old === 0);
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff) return null;
    out.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...out);
  } catch {
    return null;
  }
}

/** 主机名的 xn-- 标签转回 Unicode（例子.测试）；转不了的标签原样保留 */
export function hostToUnicode(host: string): string {
  return host
    .split(".")
    .map((label) => (/^xn--/i.test(label) ? punyDecode(label.slice(4).toLowerCase()) ?? label : label))
    .join(".");
}

/** 显示用的文字里不留方向控制符和换行（防止用它们把网址排成别的样子） */
const DISPLAY_CTRL = /[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g;
const safeDecode = (s: string) => {
  let out = s;
  try {
    out = decodeURIComponent(s);
  } catch {
    try {
      out = decodeURI(s);
    } catch {
      /* 原样 */
    }
  }
  return out.replace(DISPLAY_CTRL, "");
};

/**
 * 一个网址在界面上怎么显示（抽屉的网页条目、查看器「网页」行共用）：
 * - text：「Unicode 主机 + 路径」，不带协议和 www.，查询串折成「?…」、片段折成「#…」（过长由样式省略）；
 *   不是 http(s) 的地址带上协议（ftp://…），免得看起来像网页；
 * - href：只有 http(s) 才给（点开交给系统浏览器），别的协议显示成纯文本；
 * - full：完整地址（主机用 Unicode、路径解码，给提示框）；
 * - puny：Unicode 主机和 ASCII（punycode）写法不同时给 ASCII 写法，放进提示框防同形字冒充。
 */
export type WebLinkView = { text: string; href: string | null; full: string; puny: string | null };

export function webLinkView(raw: string): WebLinkView {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    const text = raw.replace(DISPLAY_CTRL, "").trim();
    return { text, href: null, full: text, puny: null };
  }
  const web = u.protocol === "http:" || u.protocol === "https:";
  const ascii = u.hostname.toLowerCase();
  const uni = hostToUnicode(ascii);
  const port = u.port ? `:${u.port}` : "";
  const path = u.pathname === "/" ? "" : safeDecode(u.pathname);
  const host = uni.replace(/^www\./, "");
  const tail = `${u.search ? "?…" : ""}${u.hash ? "#…" : ""}`;
  const text = web
    ? `${host}${port}${path}${tail}`
    : ascii
      ? `${u.protocol}//${host}${port}${path}${tail}`
      : `${u.protocol}${safeDecode(u.pathname)}${tail}`;
  const full = ascii
    ? `${u.protocol}//${uni}${port}${safeDecode(u.pathname)}${safeDecode(u.search)}${safeDecode(u.hash)}`
    : safeDecode(u.href);
  return { text: text || full, href: web ? u.href : null, full, puny: uni !== ascii ? ascii : null };
}

/** 提示框里的地址：完整地址，Unicode 和 punycode 写法不同时另起一行写 punycode */
export const webLinkTip = (v: WebLinkView) => (v.puny ? `${v.full}\nPunycode: ${v.puny}` : v.full);

/* ---------------- 浏览器扩展 ---------------- */

/**
 * 能连 ScreenMemo 浏览器扩展的浏览器（和设置里「连接浏览器」能注册的同一组：Chrome / Edge / Chromium / Brave）。
 * Windows 是 exe 名，macOS 是 bundle id，Linux 是可执行文件名。
 */
export type ExtensionBrowser = "chrome" | "edge" | "brave" | "chromium";
const EXTENSION_BROWSERS: Record<string, ExtensionBrowser> = {
  chrome: "chrome",
  "google-chrome": "chrome",
  "google-chrome-stable": "chrome",
  "com.google.chrome": "chrome",
  "com.google.chrome.beta": "chrome",
  "com.google.chrome.canary": "chrome",
  msedge: "edge",
  "microsoft-edge": "edge",
  "microsoft-edge-stable": "edge",
  "com.microsoft.edgemac": "edge",
  "com.microsoft.edgemac.beta": "edge",
  "com.microsoft.edgemac.dev": "edge",
  brave: "brave",
  "brave-browser": "brave",
  "com.brave.browser": "brave",
  chromium: "chromium",
  "chromium-browser": "chromium",
  "org.chromium.chromium": "chromium",
};

/** 前台应用 → 能连扩展的浏览器；别的应用（包括 Firefox 这类扩展还不支持的浏览器）返回 null */
export const extensionBrowserOf = (appId: string | null | undefined): ExtensionBrowser | null =>
  (appId && Object.prototype.hasOwnProperty.call(EXTENSION_BROWSERS, exeBase(appId)) ? EXTENSION_BROWSERS[exeBase(appId)] : null) ?? null;

export const isExtensionBrowser = (appId: string | null | undefined) => extensionBrowserOf(appId) !== null;

/** 这一段里能连扩展的浏览器帧占多少（0–1）：「主要是浏览器帧却没有网址」用 */
export function extensionBrowserShare(seg: SegmentRow): number {
  return appShares(seg).reduce((n, s) => n + (isExtensionBrowser(s.appId) ? s.pct : 0), 0);
}

/** 一个扩展来源：报的品牌，和最近一次会话是不是只写守卫要用的行（browser_sources 的 guardOnly） */
export type ExtensionSource = { browser: string; guardOnly: boolean };

/**
 * 这个扩展来源可能装在这个浏览器进程里吗：报的品牌和它一样，或者扩展认不出品牌（chromium）而这个进程可能是这类浏览器
 * （chromiumSourceMayRunIn：Edge、Brave 里的扩展总报自己的品牌，报 chromium 的不可能在它们里面，复审 ui#2 ui#3）。
 * 应用详情页的连接提示（presenceCovers）和 segmentGuardOnly 共用。
 */
export function sourceFitsApp(sourceBrowser: string, appId: string | null | undefined): boolean {
  const family = extensionBrowserOf(appId);
  if (!family || !appId) return false;
  return sourceBrowser === family || (sourceBrowser === "chromium" && chromiumSourceMayRunIn(appId, family));
}

/**
 * 这一段的浏览器能对上的扩展来源全都只写守卫要用的行（宿主说不准这个浏览器是不是「记录范围」里排除的那个，
 * 网址、标题都不记）：网页没记是这个原因，抽屉不能说「扩展未连接」。
 * 能对上见 sourceFitsApp：报 chromium 的来源不算 Edge、Brave 的段（复审 ui#3）。
 * 一个都对不上（这个浏览器的扩展确实没连过）、或者有一个在正常记录时为 false。
 * eventsAround：这段前后（开始前 20 分钟到结束）有几条浏览器事件（useBrowserEventsAround）。guardOnly 是来源最近一次 hello 的标志，
 * 和段的时间无关；一条都没有说明那时扩展根本没连着（装扩展之前的老段），照旧说「未连接」（复审 ui#3）。null = 不知道，只看标志。
 */
export function segmentGuardOnly(
  seg: SegmentRow,
  sources: readonly ExtensionSource[] | null,
  eventsAround: number | null = null,
): boolean {
  if (!sources || eventsAround === 0) return false;
  const apps = appShares(seg).filter((s) => extensionBrowserOf(s.appId) !== null);
  if (apps.length === 0) return false;
  const relevant = sources.filter((s) => apps.some((a) => sourceFitsApp(s.browser, a.appId)));
  return relevant.length > 0 && relevant.every((s) => s.guardOnly);
}

/* ---------------- 缩略图取样 ---------------- */

/** 均匀取 n 个：idx = round(i·(len−1)/(n−1))，首尾必在 */
export function evenPick<T>(items: readonly T[], n: number): T[] {
  if (n <= 0) return [];
  if (items.length <= n) return [...items];
  if (n === 1) return [items[0]];
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(items[Math.round((i * (items.length - 1)) / (n - 1))]);
  return out;
}

/* ---------------- 按小时分组 + 连续待归纳折叠 ---------------- */

export type RowEntry = { seg: SegmentRow; state: SegState };
export type FoldEntry = { kind: "fold"; key: string; rows: RowEntry[] };
export type ListItem = ({ kind: "row" } & RowEntry) | FoldEntry;

export type HourGroup = {
  /** 这一小时的起点（本地整点，毫秒）：跨午夜的段归到前一天的 23 点，不会和当天 23 点混在一起 */
  key: number;
  hour: number;
  rows: RowEntry[];
  frames: number;
  apps: AppShare[];
  counts: LegendCounts;
};

export const hourStartOf = (ms: number) => {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
};

/** 按开始时间所在的本地小时分组；保持输入顺序（后端是开始时间倒序） */
export function groupByHour(rows: readonly RowEntry[]): HourGroup[] {
  const groups: HourGroup[] = [];
  const byKey = new Map<number, HourGroup>();
  for (const r of rows) {
    const key = hourStartOf(r.seg.startTime);
    let g = byKey.get(key);
    if (!g) {
      g = { key, hour: new Date(key).getHours(), rows: [], frames: 0, apps: [], counts: legendCounts([]) };
      byKey.set(key, g);
      groups.push(g);
    }
    g.rows.push(r);
  }
  for (const g of groups) {
    g.frames = g.rows.reduce((n, r) => n + segFrames(r.seg), 0);
    g.apps = mergedShares(g.rows.map((r) => r.seg));
    g.counts = legendCounts(g.rows.map((r) => r.state));
  }
  return groups;
}

/** 折叠行的 key：首段 id - 末段 id（按显示顺序） */
export const foldKey = (rows: readonly RowEntry[]) => `${rows[0].seg.id}-${rows[rows.length - 1].seg.id}`;

/**
 * 小时内连续 ≥ minRun 段「待归纳」折成一行（排队 / 归纳中 / 失败都会打断）。
 * enabled = 当天至少有一段已归纳、且 tabs 停在「全部 / 已归纳」；全是待归纳的日子逐段列出。
 */
export function foldPendingRuns(rows: readonly RowEntry[], enabled: boolean, minRun = 3): ListItem[] {
  const out: ListItem[] = [];
  for (let i = 0; i < rows.length; ) {
    if (enabled && rows[i].state === "pending") {
      let j = i;
      while (j < rows.length && rows[j].state === "pending") j++;
      if (j - i >= minRun) {
        const run = rows.slice(i, j);
        out.push({ kind: "fold", key: foldKey(run), rows: run });
        i = j;
        continue;
      }
    }
    out.push({ kind: "row", ...rows[i] });
    i++;
  }
  return out;
}

/* ---------------- 逐图描述 ---------------- */

export type DescRange = { from: number; to: number; text: string };
type ImageDescription = { from_file: string; to_file: string; description: string };

/**
 * image_descriptions 允许把连续图片写成一个范围。返回：按时间排好的样本、
 * 每个描述覆盖的样本序号（1 起）、以及 帧 id → 描述（大图查看器要带上）。
 */
export function describeRanges(
  samples: readonly FrameRow[],
  descriptions: readonly ImageDescription[] | null | undefined,
): { ordered: FrameRow[]; ranges: DescRange[]; byFrameId: Map<string, string> } {
  const ordered = [...samples].sort((a, b) => a.capturedAt - b.capturedAt);
  const byFrameId = new Map<string, string>();
  const ranges: DescRange[] = [];
  for (const item of descriptions ?? []) {
    if (!item || typeof item.description !== "string") continue;
    const from = ordered.findIndex((f) => String(f.id) === String(item.from_file));
    const to = ordered.findIndex((f) => String(f.id) === String(item.to_file));
    let start = -1;
    let end = -1;
    if (from >= 0 && to >= 0) {
      [start, end] = from <= to ? [from, to] : [to, from];
    } else {
      // 合并事件在列表接口里被均匀截断，范围端点未必在这 24 张里。
      // screenshot id 随采集递增，用数值范围仍可把描述挂到可见的中间帧。
      const a = Number(item.from_file);
      const b = Number(item.to_file);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        ordered.forEach((f, i) => {
          if (f.id >= lo && f.id <= hi) {
            if (start < 0) start = i;
            end = i;
          }
        });
      }
    }
    if (start < 0) continue;
    for (const f of ordered.slice(start, end + 1)) byFrameId.set(String(f.id), item.description);
    ranges.push({ from: start + 1, to: end + 1, text: item.description });
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return { ordered, ranges, byFrameId };
}

/* ---------------- 关键操作 ---------------- */

const KEY_ACTION_LABELS: Record<string, string> = {
  login: "登录",
  logout: "退出",
  register: "注册",
  oauth_authorize: "授权登录",
  payment: "支付",
  pay: "支付",
  purchase: "购买",
  transfer: "转账",
  password: "密码",
  captcha: "验证码",
  download: "下载",
  upload: "上传",
  delete: "删除",
  install: "安装",
  permission: "授权",
  permission_grant: "授权",
  account_change: "账户设置",
  share: "分享",
  other: "其他",
};

/** key_actions.type → 中文标签；没见过的类型原样显示 */
export const keyActionLabel = (type: string) => KEY_ACTION_LABELS[type?.trim().toLowerCase()] ?? type;

/**
 * 真正有风险、值得用警示色的操作：付款 / 下单 / 转账、删除、授权、改账户、安装。
 * 下载、上传、分享、登录这些日常操作照样列在「敏感操作」里，但用普通的颜色（设计师分享一个原型链接、
 * 上班族附一个表格，不该被标成警报）。
 */
const RISKY_ACTIONS = new Set(["pay", "purchase", "transfer", "delete", "permission_grant", "oauth_authorize", "account_change", "install"]);
export const isRiskyAction = (type: string) => RISKY_ACTIONS.has(type?.trim().toLowerCase());

/* ---------------- v2 的类别键 / 实体类型：中文原文（界面再过 t()） ---------------- */

/** 类别键 → 中文标签（i18n 的 key）。键是语言无关的，标签随界面语言翻译 */
export const CATEGORY_LABEL: Record<CategoryKey, string> = {
  coding: "开发",
  writing: "写作",
  office: "办公",
  design: "设计",
  study: "学习",
  reading: "阅读",
  research: "查资料",
  browsing: "浏览",
  social: "社交媒体",
  chat: "聊天",
  email: "邮件",
  meeting: "会议",
  video: "视频",
  music: "音乐",
  gaming: "游戏",
  shopping: "购物",
  finance: "理财",
  travel: "出行",
  files: "文件",
  system: "系统",
  idle: "离开",
  other: "其他",
};

/**
 * 一个类别标签的显示文字（中文原文，界面用 t() 翻译）：v2 的键查 CATEGORY_LABEL；
 * 老数据里本来就是中文的标签原样返回（它们是当时的模型写的，翻译不了也不该改）。
 */
export function categoryLabel(raw: string): { key: CategoryKey | null; label: string } {
  const t = raw.trim();
  const key = categoryKeyOf(t);
  // 只有本身就是键（coding / video …）才换成标签；「开发」「视频」这类老标签原样显示
  if (key && t.toLowerCase() === key) return { key, label: CATEGORY_LABEL[key] };
  return { key, label: t };
}

/** 实体类型 → 中文提示（i18n 的 key；与类别标签同名的复用同一条译文） */
export const ENTITY_TYPE_LABEL: Record<EntityType, string> = {
  person: "人物",
  group: "群组",
  message: "消息",
  file: "文件",
  page: "网页",
  media: "媒体",
  project: "项目",
  product: "商品",
  place: "地点",
  course: "课程",
  game: "游戏",
  other: "其他",
};

const HM = /(\d{1,2}):(\d{2})(?::\d{2})?/g;

/** 「14:05:12-14:20:30：在 …」→ { range: "14:05–14:20", start: "14:05", text: "在 …" } */
export function splitLeadingRange(item: string): { range: string | null; start: string | null; text: string } {
  const m = LEADING_RANGE.exec(item);
  if (!m || !m[0].trim()) return { range: null, start: null, text: item };
  const times = [...m[0].matchAll(HM)].map((x) => `${x[1].padStart(2, "0")}:${x[2]}`);
  if (!times.length) return { range: null, start: null, text: item };
  const text = item.slice(m[0].length).trim();
  if (!text) return { range: null, start: null, text: item };
  return { range: times.length > 1 && times[1] !== times[0] ? `${times[0]}–${times[1]}` : times[0], start: times[0], text };
}

/* ---------------- 展开卡片：标题 / 原始事件的时间窗 ---------------- */

/** 去掉开头的时间区间（行上已经有时间列）：定义挪到了 timeline/segmentsView（src/ai 也要用，不该反过来依赖 pages） */
export { stripTitleRange } from "../../timeline/segmentsView";

const CLOCK = /(\d{1,2}):(\d{2})(?::(\d{2}))?/g;

/** 关键操作条目开头的时间 / 时间区间 → { start, end }（"HH:MM" 或 "HH:MM:SS"，小时补零）；没有就 null */
export function parseClockRange(item: string): { start: string; end: string | null } | null {
  const m = LEADING_RANGE.exec(item.trim());
  if (!m || !m[0].trim()) return null;
  const times: string[] = [];
  for (const x of m[0].matchAll(CLOCK)) {
    if (Number(x[1]) > 23 || Number(x[2]) > 59 || (x[3] != null && Number(x[3]) > 59)) return null;
    times.push(`${x[1].padStart(2, "0")}:${x[2]}${x[3] != null ? `:${x[3]}` : ""}`);
  }
  if (!times.length) return null;
  return { start: times[0], end: times[1] ?? null };
}

/** 一段老格式正文覆盖的时间：第一条关键操作的开始 → 最后一条的结束（没写结束就用它的开始）；任一端读不出来就 null */
export function partSpanOf(items: readonly string[]): { from: string; to: string } | null {
  if (!items.length) return null;
  const first = parseClockRange(items[0]);
  const last = parseClockRange(items[items.length - 1]);
  if (!first || !last) return null;
  return { from: first.start, to: last.end ?? last.start };
}

/**
 * "HH:MM(:SS)" → 毫秒：落在 anchor 所在的本地日；离 anchor 超过 12 小时就挪到前一天 / 后一天（跨午夜）。
 * roundUp：当作这一分钟 / 这一秒的末尾（区间的结束端用）。读不出来返回 NaN。
 */
export function clockToMs(clock: string, anchorMs: number, roundUp = false): number {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(clock.trim());
  if (!m) return NaN;
  const d = new Date(anchorMs);
  d.setHours(Number(m[1]), Number(m[2]), m[3] != null ? Number(m[3]) : 0, 0);
  const HALF_DAY = 12 * 3_600_000;
  if (d.getTime() - anchorMs > HALF_DAY) d.setDate(d.getDate() - 1);
  else if (anchorMs - d.getTime() > HALF_DAY) d.setDate(d.getDate() + 1);
  return d.getTime() + (roundUp ? (m[3] != null ? 999 : 59_999) : 0);
}

/* ---------------- 视图 / 逐图描述范围 ---------------- */

/** 列表视图：detail = 已归纳的段默认展开（日记卡片 / 清单两行）；compact = 全部收起（一段一行） */
export type SegView = "detail" | "compact";

/** 一条描述覆盖的时间与样本数（大图查看器的提示：「14:21:15 – 14:22:16 · 4 张共用」）；毫秒、毫秒、张数 */
export type AiRange = { from: number; to: number; n: number };

/** 按时间排好的样本里第 index 张（0 起）落在哪条描述的范围里；没有就 null */
export function rangeOfFrame(ranges: readonly DescRange[], index: number): DescRange | null {
  if (index < 0) return null;
  const k = index + 1;
  return ranges.find((r) => r.from <= k && k <= r.to) ?? null;
}

const KEYWORDS_LINE = /^(?:关键词|关键字|keywords?)\s*[:：]/i;
const KEYWORDS_TAIL = /(?:^|[。！？.!?]\s*)((?:关键词|关键字|keywords?)\s*[:：][^\n。！？]*[。！？]?)\s*$/i;

/** 逐图描述末尾的「关键词：…」拆成单独一行（原样保留）；没有就 kw = null */
export function splitKeywords(text: string): { body: string; kw: string | null } {
  const t = text.trim();
  const lines = t.split(/\r?\n/);
  const last = lines[lines.length - 1].trim();
  if (KEYWORDS_LINE.test(last)) return { body: lines.slice(0, -1).join("\n").trim(), kw: last };
  const m = KEYWORDS_TAIL.exec(t);
  if (m) return { body: t.slice(0, m.index + m[0].indexOf(m[1])).trim(), kw: m[1].trim() };
  return { body: t, kw: null };
}

/* ---------------- 结构化结果 ---------------- */

export type Structured = {
  /** 2 = v2 结果（标题 + 纯文本正文 + 结构化字段）；老格式没有 */
  v?: unknown;
  lang?: unknown;
  title?: unknown;
  overall_summary?: unknown;
  categories?: unknown;
  key_actions?: unknown;
  image_descriptions?: unknown;
};

export function parseStructured(json: string | null | undefined): Structured | null {
  if (!hasText(json)) return null;
  try {
    const v = JSON.parse(json!);
    return v && typeof v === "object" ? (v as Structured) : null;
  } catch {
    return null;
  }
}

/** 归纳正文（结构化的 overall_summary 优先，退到 output_text） */
export function summaryText(seg: SegmentRow, s: Structured | null): string {
  const fromStructured = typeof s?.overall_summary === "string" ? s.overall_summary : "";
  return hasText(fromStructured) ? fromStructured : hasText(seg.result?.outputText) ? seg.result!.outputText! : "";
}

/** 类别标签：结构化结果优先，退到 categories 列（JSON 数组或逗号分隔的老数据） */
export function segCategories(seg: SegmentRow, s: Structured | null): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (Array.isArray(v)) v.forEach((x) => typeof x === "string" && x.trim() && out.push(x.trim()));
  };
  push(s?.categories);
  const raw = seg.result?.categories;
  if (!out.length && hasText(raw)) {
    try {
      push(JSON.parse(raw!));
    } catch {
      push(raw!.split(/[,，、]/));
    }
  }
  return [...new Set(out)];
}

/**
 * 逐图描述。v2 把关键词放在单独的 keywords[] 里：这里拼回「…\n关键词：a、b」（英文结果是 "Keywords: a, b"），
 * 大图查看器的 splitKeywords 照旧把它拆成单独一行，老结果（关键词写在描述末尾）原样返回。
 */
export function imageDescriptionsOf(s: Structured | null): ImageDescription[] {
  if (!Array.isArray(s?.image_descriptions)) return [];
  const zh = typeof s?.lang !== "string" || /^zh/i.test(s.lang);
  return (s!.image_descriptions as unknown[])
    .filter(
      (d): d is ImageDescription & { keywords?: unknown } =>
        !!d && typeof d === "object" && typeof (d as ImageDescription).description === "string",
    )
    .map((d) => {
      const kw = Array.isArray(d.keywords)
        ? d.keywords.filter((k): k is string => typeof k === "string" && !!k.trim()).map((k) => k.trim())
        : [];
      if (!kw.length || splitKeywords(d.description).kw) return d;
      const line = zh ? `关键词：${kw.join("、")}` : `Keywords: ${kw.join(", ")}`;
      return { from_file: d.from_file, to_file: d.to_file, description: `${d.description.trim()}\n${line}` };
    });
}

/* ---------------- 文本 ---------------- */

/** 错误信息的第一行（行内只放得下一行） */
export const firstLine = (s: string | null | undefined) => (s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

/* ---------------- 轮询结果的结构共享 ---------------- */

const sameList = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined, eq: (x: T, y: T) => boolean) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false;
  return true;
};

/** 两次 day_segments 读到的同一段在页面上看起来是否一样（不比 OCR 全文：样本只比 id / 收藏 / 备注） */
export function sameSegmentRow(a: SegmentRow, b: SegmentRow): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.status !== b.status ||
    a.error !== b.error ||
    a.startTime !== b.startTime ||
    a.endTime !== b.endTime ||
    a.samplesTotal !== b.samplesTotal ||
    a.merged !== b.merged ||
    a.mergeAttempted !== b.mergeAttempted ||
    a.mergeForced !== b.mergeForced ||
    a.mergePrevId !== b.mergePrevId ||
    a.mergeDecisionReason !== b.mergeDecisionReason ||
    a.frameCount !== b.frameCount
  )
    return false;
  const ra = a.result;
  const rb = b.result;
  if (!ra !== !rb) return false;
  if (
    ra &&
    rb &&
    (ra.outputText !== rb.outputText ||
      ra.structuredJson !== rb.structuredJson ||
      ra.categories !== rb.categories ||
      ra.aiModel !== rb.aiModel ||
      ra.aiProvider !== rb.aiProvider)
  )
    return false;
  const ua = a.usage;
  const ub = b.usage;
  if (!ua !== !ub) return false;
  if (
    ua &&
    ub &&
    (ua.requests !== ub.requests ||
      ua.usageRequests !== ub.usageRequests ||
      ua.inputTokens !== ub.inputTokens ||
      ua.outputTokens !== ub.outputTokens ||
      ua.reportedCostUsd !== ub.reportedCostUsd ||
      ua.estimatedCostUsd !== ub.estimatedCostUsd)
  )
    return false;
  return (
    sameList(a.samples, b.samples, (x, y) => x.id === y.id && x.starred === y.starred && x.note === y.note && x.windowTitle === y.windowTitle) &&
    sameList(a.apps, b.apps, (x, y) => x.appId === y.appId && x.frames === y.frames) &&
    sameList(
      a.titles,
      b.titles,
      // 网址 / 域名也要比：一次轮询只补上或改了网址（标题、帧数没变）时，下一次轮询就该显示新对上的网页；
      // 帧 id 变了遮挡可能跟着变
      (x, y) =>
        x.appId === y.appId &&
        x.title === y.title &&
        x.frames === y.frames &&
        x.url === y.url &&
        x.domain === y.domain &&
        sameList(x.frameIds, y.frameIds, (p, q) => p === q),
    )
  );
}

/**
 * 轮询 / 刷新拿到的新列表：没变的段沿用上一次的对象（memo 的行就不重画、不重新解析），
 * 全部没变时直接返回上一次的数组本身（下游的 useMemo 全部命中）。
 */
export function shareSegmentRows(prev: readonly SegmentRow[] | null, next: SegmentRow[]): SegmentRow[] {
  if (!prev) return next;
  const byId = new Map(prev.map((r) => [r.id, r]));
  let same = prev.length === next.length;
  const out = next.map((r, i) => {
    const p = byId.get(r.id);
    const keep = p && sameSegmentRow(p, r) ? p : r;
    if (keep !== prev[i]) same = false;
    return keep;
  });
  return same ? (prev as SegmentRow[]) : out;
}
