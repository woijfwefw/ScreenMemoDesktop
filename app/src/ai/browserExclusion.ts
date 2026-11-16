/**
 * AI 对话发截图 / OCR 文字之前的「排除的网站」筛查。
 *
 * 「设置 › AI › 浏览器信息」的说明承诺：「设置 › 浏览器」里排除的网站，截图不会发给服务商。动态归纳和合并判定
 * 已经按数据层的 excludedFrameIds 整张拿掉这些图（segments.ts readExcludedFrames）；对话里的工具（get_images、
 * get_frame_text、搜索 OCR、事件样本、逐图描述、动态摘要）和本地 CLI 的检索上下文走同一道判断：
 * - 帧按拍摄时间切成簇（相邻两帧隔了超过 CLUSTER_GAP_MS 就另起一簇），每簇问一次数据层。检索结果可能横跨几个月，
 *   整批一起问的话数据层要把这几个月的浏览器事件全读出来对齐；分簇后每张帧照样有完整的回看窗口（数据层的 LOOKBACK_MS）。
 *   同时最多 CHECK_CONCURRENCY 簇在问：数据 worker 按到达顺序一次跑一条命令（desktop/data/dispatch.ts），
 *   一次全排进去的话时间线、动态页的命令都得排在它们后面。
 * - 数据 worker 不是把一条命令从头跑到尾才轮到下一条：删一个应用的截图、历史过期这些长任务在两批之间先跑已经排着的
 *   普通命令（dispatch.ts 的 yieldTurn）。调用方「先读帧（OCR、样本、段看过的截图），再问排除」是两条命令，删除跑着时
 *   两条之间必然隔着一批删除，问的时候帧可能已经不在了。数据层在同一条命令里读帧、判断，回复里另给
 *   missingFrameIds：请求了、已经删掉、删的时候又没确认干净（不在 deleted_clean_frames 里）的帧。这些和下面「重新筛时
 *   数据层已经没有的帧」同一条规则，按无法确认处理：不进 allowed（文字、图片都不发，Screened.missing），相关摘要扣下，
 *   结论记成 "gone"，不记成「不是排除网站」。删的时候确认干净的已删帧照旧算干净。旧版数据 worker 没有这一项，和以前一样。
 * - 关了「接收浏览器扩展的网页记录」也照样排除：数据层这时仍按当前排除清单、删记录前留下的记号和无痕页面给出
 *   excludedFrameIds（只是不再给站点、标题、搜索词），截图不发给服务商的承诺和接收开关无关。
 * - 判断读不到（命令失败）：抛 BrowserCheckError，调用方一律不发。归纳那边读不到时照常发（兼容旧版主进程）；
 *   对话取的是任意时间的帧、一次能发十几张图，宁可这一次不发。
 * - 工具结果里记下筛查时的策略指纹（exclusionKey）。之后每一轮重放历史时（AI SDK 每轮都会对历史工具结果再调一次
 *   toModelOutput），指纹没变就不用再问；用户中途改了排除规则，指纹变了，历史里的截图和文字按新规则重新筛（rescreenIds）。
 * - 重新筛的结论按「现在的指纹 + 帧 id」记在本进程里（每次真正问过数据层都会记）：同一指纹下每帧最多问一次，
 *   旧对话、改过规则的对话之后每一轮的重放都不再问数据层。记下的结论不会因为之后才到的浏览器事件而变——这和
 *   指纹没变的历史结果本来就不再重筛是同一个取舍；新调用的工具总是现问。
 * - 重新筛时数据层已经没有的帧（截图删了）：删帧会连「删记录前留下的记号」一起删，再也看不出它是不是排除的网站。
 *   数据层在删的那一刻判断一次，能确认不是排除网站的帧记进 deleted_clean_frames（ai_deleted_frames 给出），这些算干净的
 *   （rescreenIds 的 deleted）；其余（删的时候可能是排除网站的、有过网页记录的库里升级前删的）按无法确认处理
 *   （rescreenIds 的 missing），调用方一律不发。
 *   重筛只读帧 id 和拍摄时间（ai_frame_times），不读 OCR。
 * - 记下的结论只管「是不是排除的网站」：筛完以后才删的，结论照旧成立（筛的时候它还在）；筛的时候已经不在的见上面的
 *   missingFrameIds。要读图的调用方（get_images）每次读之前自己现查还在不在，不拿结论当「还在」。
 */
import { invoke } from "../platform";
import type { FrameRow } from "../types";
import { readExcludedFrames, type BrowserPolicySnapshot } from "./segments";

/** 和数据层对齐浏览器事件的回看窗口（desktop/shared/browser-align.ts LOOKBACK_MS）同长 */
export const CLUSTER_GAP_MS = 20 * 60_000;

/** 同时向数据层发几条筛查命令 */
export const CHECK_CONCURRENCY = 2;

/** 判断读不到时的说明（工具报错 / 历史重放时的说明，模型看，工具卡片上也会显示） */
export const BROWSER_CHECK_FAILED =
  "暂时无法确认这些截图是否来自「设置 › 浏览器」里排除的网站，这次没有发送它们的截图和文字，请稍后重试";

export class BrowserCheckError extends Error {
  constructor() {
    super(BROWSER_CHECK_FAILED);
    this.name = "BrowserCheckError";
  }
}

/** 跳过了 n 帧（以及涉及它们的 descriptions 条图片描述）时写进工具结果的说明：给模型看，让它如实转告用户，不去猜内容 */
export const withheldNote = (n: number, descriptions = 0) =>
  `有 ${n} 帧来自「设置 › 浏览器」里排除的网站，已跳过：它们的截图和文字${descriptions > 0 ? `（以及涉及它们的 ${descriptions} 条图片描述）` : ""}都没有发给你。` +
  "回答时如实说明这部分记录不会发给 AI，不要猜测内容，也不要换别的工具去取";

/** 历史重放时有 n 帧的截图已经删除（无法确认是不是排除的网站）、没有发的说明 */
export const deletedNote = (n: number) =>
  `有 ${n} 帧的截图已经删除，无法确认它们是否来自「设置 › 浏览器」里排除的网站，它们的截图和文字（以及涉及它们的图片描述）这次没有发给你。` +
  "回答时如实说明，不要猜测内容";

export type ScreenableFrame = Pick<FrameRow, "id" | "capturedAt" | "appId"> & { windowTitle?: string | null };

/** 只有 id 和拍摄时间的帧（ai_frame_times / ai_segment_frame_refs 的返回）当作可筛的帧：判断只用 id，时间用来分簇 */
export const timedFrame = (f: { id: number; capturedAt: number }): ScreenableFrame => ({ id: f.id, capturedAt: f.capturedAt, appId: null });

/** 这批帧里现在还在的（只读 id 和拍摄时间）；返回的不是数组时抛错（调用方当作判断读不到） */
export async function frameTimes(ids: readonly number[]): Promise<ScreenableFrame[]> {
  if (ids.length === 0) return [];
  const rows = await invoke<{ id: number; capturedAt: number }[]>("ai_frame_times", { ids });
  if (!Array.isArray(rows)) throw new Error("ai_frame_times returned no list");
  return rows.filter((r) => Number.isSafeInteger(r?.id) && Number.isFinite(r?.capturedAt)).map(timedFrame);
}

/**
 * 这批（已经不在的）帧里，删的时候数据层记下了不是浏览器的帧（不可能是排除的网站）；返回的不对时抛错，
 * 调用方当作没有记录（无法确认）
 */
export async function deletedNonBrowserFrames(ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const reply = await invoke<{ nonBrowser: number[] }>("ai_deleted_frames", { ids });
  if (!reply || typeof reply !== "object" || !Array.isArray(reply.nonBrowser)) throw new Error("ai_deleted_frames returned no list");
  const asked = new Set(ids);
  return new Set(reply.nonBrowser.map(Number).filter((id) => asked.has(id)));
}

/** 主进程的浏览器设置；读不到（旧版主进程）为 null，这时以数据层自己读到的策略为准 */
export async function readBrowserPolicy(): Promise<BrowserPolicySnapshot | null> {
  const policy = await invoke<BrowserPolicySnapshot>("browser_settings").catch(() => null);
  return policy && typeof policy === "object" ? policy : null;
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * 影响「哪些帧算排除」的那部分策略（排除清单 + 跳过无痕，以及接收开关）的指纹；不把清单原文写进工具结果。
 * 接收开关本身不改变排除哪些帧，算进来只是让切换之后历史结果重筛一次（便宜，而且不依赖数据层两种状态的细节）。
 * 前缀 v2：这一版起关着接收也排除、无痕页面也算排除，之前记下的指纹都对不上，历史结果会按现在的规则重筛一次。
 */
export function exclusionKey(policy: BrowserPolicySnapshot | null): string {
  if (!policy) return "unknown";
  const domains = [...new Set((Array.isArray(policy.excludedDomains) ? policy.excludedDomains : []).map((d) => String(d).trim().toLowerCase()))]
    .filter(Boolean)
    .sort();
  const receiving = policy.enabled === false ? "off" : "on";
  const incognito = policy.skipIncognito === false ? "0" : "1";
  return `v2:${receiving}:${incognito}:${domains.length}:${fnv1a(domains.join("\n"))}`;
}

/** 按拍摄时间排序后切簇：相邻两帧隔了超过 gap 就另起一簇 */
export function timeClusters<T extends { capturedAt: number }>(frames: readonly T[], gap = CLUSTER_GAP_MS): T[][] {
  const sorted = [...frames].sort((a, b) => a.capturedAt - b.capturedAt);
  const out: T[][] = [];
  for (const frame of sorted) {
    const last = out[out.length - 1];
    if (last && frame.capturedAt - last[last.length - 1].capturedAt <= gap) last.push(frame);
    else out.push([frame]);
  }
  return out;
}

/** 按顺序对每项跑 fn，同时最多 limit 个在跑；任何一个失败整体失败 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/* ---------------- 按指纹记下的结论 ---------------- */

/** 最多记几个指纹的结论（改来改去时旧的先丢）、每个指纹最多记多少帧 */
const VERDICT_KEYS = 4;
const VERDICT_FRAMES = 50_000;
/**
 * 一帧的结论：true = 属于排除的网站，false = 不是，"gone" = 数据层已经没有这一帧（截图删了，无法确认），
 * "deleted" = 截图删了，删的时候记下了不是浏览器的帧（不可能是排除的网站）。删掉的 id 不会再用，两种结论都不会过期
 */
type Verdict = boolean | "gone" | "deleted";
/** 指纹 → 帧 id → 结论 */
const verdicts = new Map<string, Map<number, Verdict>>();

/** 读不到策略（"unknown"）时不记：那时数据层用的是它自己读到的策略，指纹看不出它变没变 */
function verdictTable(key: string, create: boolean): Map<number, Verdict> | null {
  if (key === "unknown") return null;
  let table = verdicts.get(key);
  if (table) {
    verdicts.delete(key);
    verdicts.set(key, table);
    return table;
  }
  if (!create) return null;
  table = new Map();
  verdicts.set(key, table);
  while (verdicts.size > VERDICT_KEYS) verdicts.delete(verdicts.keys().next().value!);
  return table;
}

function rememberVerdicts(key: string, ids: Iterable<number>, verdict: (id: number) => Verdict) {
  const table = verdictTable(key, true);
  if (!table) return;
  for (const id of ids) {
    table.delete(id);
    table.set(id, verdict(id));
  }
  while (table.size > VERDICT_FRAMES) table.delete(table.keys().next().value!);
}

/** 清掉记下的结论（单测用） */
export function clearScreeningCache() {
  verdicts.clear();
}

export type Screened<T> = {
  /** 可以发的帧（保持传入顺序） */
  allowed: T[];
  /** 属于排除网站、跳过的帧 id（去重、保持传入顺序） */
  withheld: number[];
  /**
   * 问排除的时候已经删掉、删的时候没确认干净的帧 id（数据层的 missingFrameIds；去重、保持传入顺序）：
   * 看不出是不是排除的网站，不在 allowed 里，调用方按「截图已经删除、无法确认」写明（deletedNote）
   */
  missing: number[];
  /** 筛查时的策略指纹 */
  key: string;
};

/**
 * 筛掉属于当前被排除的网站的帧，以及问的时候已经删掉、删的时候没确认干净的帧（missing）。
 * policy 不传就现读一次（传 null = 已经读过但没读到）。
 * 总是现问数据层（不用记下的结论），问到的结论记下来给历史重放用（missing 记成 "gone"）。判断读不到时抛 BrowserCheckError。
 */
export async function screenFrames<T extends ScreenableFrame>(
  frames: readonly T[],
  policy?: BrowserPolicySnapshot | null,
): Promise<Screened<T>> {
  const snapshot = policy === undefined ? await readBrowserPolicy() : policy;
  const key = exclusionKey(snapshot);
  if (frames.length === 0) return { allowed: [], withheld: [], missing: [], key };
  let parts: Awaited<ReturnType<typeof readExcludedFrames>>[];
  try {
    parts = await mapLimit(timeClusters(frames), CHECK_CONCURRENCY, (cluster) =>
      readExcludedFrames(cluster, cluster[0].capturedAt, cluster[cluster.length - 1].capturedAt, snapshot),
    );
  } catch {
    throw new BrowserCheckError();
  }
  const excluded = new Set(parts.flatMap((part) => [...part.excluded]));
  const missing = new Set(parts.flatMap((part) => [...part.missing]));
  // 已经删掉的帧不记成「不是排除网站」：删掉的 id 不会再用，"gone" 不会过期
  rememberVerdicts(key, frames.map((f) => f.id), (id) => (missing.has(id) ? "gone" : excluded.has(id)));
  const ids = (set: Set<number>) => [...new Set(frames.filter((f) => set.has(f.id)).map((f) => f.id))];
  return {
    allowed: frames.filter((f) => !excluded.has(f.id) && !missing.has(f.id)),
    withheld: ids(excluded),
    missing: ids(missing),
    key,
  };
}

const uniqueIds = (ids: readonly unknown[]) => [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id)))];

export type Rescreened = {
  /** 现在属于排除网站的帧（判断读不到时是全部 id） */
  withheld: Set<number>;
  /** 判断读不到 */
  unsure: boolean;
  /** 数据层已经没有的帧（截图删了），而且看不出是不是排除的网站（浏览器的帧、记录之前删的）：调用方一律不发 */
  missing: Set<number>;
  /** 数据层已经没有的帧，删的时候记下了不是浏览器的帧：不可能是排除的网站，文字照常发；图已经读不出来 */
  deleted: Set<number>;
};

const nothing = (unsure = false): Rescreened => ({ withheld: new Set(), unsure, missing: new Set(), deleted: new Set() });

/**
 * 历史里的工具结果再发之前：筛查时的指纹和现在一样就什么都不用做；不一样（中途改了排除规则 / 老结果没有指纹）
 * 就按现在的规则重新筛，现在的指纹下记过结论的帧直接用结论，只问没问过的。
 * ids 可以是一个函数（指纹一样时根本不用算要查哪些帧，比如要先问数据层一段有哪些样本）。
 * 判断读不到时 unsure = true：ids 是数组时这些 id 全部算作不能发；ids 是函数、而且它自己失败了时 withheld 是空的，
 * 调用方要按 unsure 把整条结果当作不能发。
 * 数据层已经没有的帧放在 missing 里（也记下结论，下一轮不再为它们问）：删帧时连记号一起删了，看不出它是不是
 * 排除的网站，和判断读不到一样当作不能发。其中删的时候记下了不是浏览器的，放在 deleted 里：不可能是排除的网站。
 * 问「记下了没有」失败时这些帧照样算 missing，但不记结论，下一轮再问。
 * ai_frame_times 时还在、问排除时已经删掉（中间隔着一批删除）的帧：数据层的 missingFrameIds 给出（screenFrames 的 missing），
 * 同样放进 missing；删的时候确认干净的照旧算干净。
 */
export async function rescreenIds(
  ids: readonly number[] | (() => Promise<readonly number[]>),
  key: unknown,
): Promise<Rescreened> {
  let unique = typeof ids === "function" ? null : uniqueIds(ids);
  if (unique && unique.length === 0) return nothing();
  const policy = await readBrowserPolicy();
  const now = exclusionKey(policy);
  if (typeof key === "string" && key === now) return nothing();
  if (!unique) {
    try {
      unique = uniqueIds(await (ids as () => Promise<readonly number[]>)());
    } catch {
      return nothing(true);
    }
    if (unique.length === 0) return nothing();
  }
  const table = verdictTable(now, false);
  const out = nothing();
  const ask: number[] = [];
  for (const id of unique) {
    const verdict = table?.get(id);
    if (verdict === undefined) ask.push(id);
    else if (verdict === "gone") out.missing.add(id);
    else if (verdict === "deleted") out.deleted.add(id);
    else if (verdict) out.withheld.add(id);
  }
  if (ask.length === 0) return out;
  let gone: number[];
  try {
    const frames = await frameTimes(ask);
    const screened = await screenFrames(frames, policy);
    for (const id of screened.withheld) out.withheld.add(id);
    for (const id of screened.missing) out.missing.add(id);
    const found = new Set(frames.map((f) => f.id));
    gone = ask.filter((id) => !found.has(id));
  } catch {
    return { ...nothing(true), withheld: new Set(unique) };
  }
  if (gone.length === 0) return out;
  const clean = await deletedNonBrowserFrames(gone).catch(() => null);
  for (const id of gone) (clean?.has(id) ? out.deleted : out.missing).add(id);
  if (clean) rememberVerdicts(now, gone, (id) => (clean.has(id) ? "deleted" : "gone"));
  return out;
}
