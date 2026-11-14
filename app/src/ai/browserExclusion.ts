/**
 * AI 对话发截图 / OCR 文字之前的「排除的网站」筛查。
 *
 * 「设置 › AI › 浏览器信息」的说明承诺：「设置 › 浏览器」里排除的网站，截图不会发给服务商。动态归纳和合并判定
 * 已经按数据层的 excludedFrameIds 整张拿掉这些图（segments.ts readExcludedFrames）；对话里的工具（get_images、
 * get_frame_text、搜索 OCR、事件样本、逐图描述）和本地 CLI 的检索上下文走同一道判断：
 * - 帧按拍摄时间切成簇（相邻两帧隔了超过 CLUSTER_GAP_MS 就另起一簇），每簇问一次数据层。检索结果可能横跨几个月，
 *   整批一起问的话数据层要把这几个月的浏览器事件全读出来对齐；分簇后每张帧照样有完整的回看窗口（数据层的 LOOKBACK_MS）。
 * - 关了「接收浏览器扩展的网页记录」：和归纳一样不按网站排除。
 * - 判断读不到（命令失败）：抛 BrowserCheckError，调用方一律不发。归纳那边读不到时照常发（兼容旧版主进程）；
 *   对话取的是任意时间的帧、一次能发十几张图，宁可这一次不发。
 * - 工具结果里记下筛查时的策略指纹（exclusionKey）。之后每一轮重放历史时（AI SDK 每轮都会对历史工具结果再调一次
 *   toModelOutput），指纹没变就不用再问；用户中途加了排除规则，指纹变了，历史里的截图和文字按新规则重新筛（rescreenIds）。
 */
import { invoke } from "../platform";
import type { FrameRow } from "../types";
import { readExcludedFrames, type BrowserPolicySnapshot } from "./segments";

/** 和数据层对齐浏览器事件的回看窗口（desktop/shared/browser-align.ts LOOKBACK_MS）同长 */
export const CLUSTER_GAP_MS = 20 * 60_000;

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

export type ScreenableFrame = Pick<FrameRow, "id" | "capturedAt" | "appId"> & { windowTitle?: string | null };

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

/** 影响「哪些帧算排除」的那部分策略（接收开关 + 排除清单）的指纹；不把清单原文写进工具结果 */
export function exclusionKey(policy: BrowserPolicySnapshot | null): string {
  if (!policy) return "unknown";
  if (policy.enabled === false) return "off";
  const domains = [...new Set((Array.isArray(policy.excludedDomains) ? policy.excludedDomains : []).map((d) => String(d).trim().toLowerCase()))]
    .filter(Boolean)
    .sort();
  return `on:${domains.length}:${fnv1a(domains.join("\n"))}`;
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

export type Screened<T> = {
  /** 可以发的帧（保持传入顺序） */
  allowed: T[];
  /** 属于排除网站、跳过的帧 id（去重、保持传入顺序） */
  withheld: number[];
  /** 筛查时的策略指纹 */
  key: string;
};

/**
 * 筛掉属于当前被排除网站的帧。policy 不传就现读一次（传 null = 已经读过但没读到）。
 * 判断读不到时抛 BrowserCheckError。
 */
export async function screenFrames<T extends ScreenableFrame>(
  frames: readonly T[],
  policy?: BrowserPolicySnapshot | null,
): Promise<Screened<T>> {
  const snapshot = policy === undefined ? await readBrowserPolicy() : policy;
  const key = exclusionKey(snapshot);
  if (frames.length === 0 || snapshot?.enabled === false) return { allowed: [...frames], withheld: [], key };
  let sets: Set<number>[];
  try {
    sets = await Promise.all(
      timeClusters(frames).map((cluster) =>
        readExcludedFrames(cluster, cluster[0].capturedAt, cluster[cluster.length - 1].capturedAt, snapshot),
      ),
    );
  } catch {
    throw new BrowserCheckError();
  }
  const excluded = new Set(sets.flatMap((set) => [...set]));
  return {
    allowed: frames.filter((f) => !excluded.has(f.id)),
    withheld: [...new Set(frames.filter((f) => excluded.has(f.id)).map((f) => f.id))],
    key,
  };
}

/**
 * 历史里的工具结果再发之前：筛查时的指纹和现在一样就什么都不用做；不一样（中途改了排除规则）就按现在的规则重新筛。
 * 重新筛读不到判断时 unsure = true，这些 id 全部当作不能发。
 */
export async function rescreenIds(
  ids: readonly number[],
  key: unknown,
): Promise<{ withheld: Set<number>; unsure: boolean }> {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id)))];
  if (unique.length === 0) return { withheld: new Set(), unsure: false };
  const policy = await readBrowserPolicy();
  if (typeof key === "string" && key === exclusionKey(policy)) return { withheld: new Set(), unsure: false };
  try {
    const frames = await invoke<FrameRow[]>("frames_by_ids", { ids: unique });
    const screened = await screenFrames(Array.isArray(frames) ? frames : [], policy);
    return { withheld: new Set(screened.withheld), unsure: false };
  } catch {
    return { withheld: new Set(unique), unsure: true };
  }
}
