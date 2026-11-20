/**
 * AI 助手页的后端调用（typed invoke 包装）。F 建的，M8 维护；命令在 desktop/data/queries.ts（数据 worker）和
 * desktop/app-main.ts（export_conversation：系统保存对话框）。
 *
 * 约定：
 * - 新命令可能还不存在：用户的主进程 / 数据 worker 没重启（开发时）或是老版本，报「未知桌面命令：xxx」。
 *   每个包装都要能容忍——降级（回退到旧命令 / 返回 null / "unsupported"），不要让页面崩。
 * - 函数名、参数和返回类型是契约：调用方（Ai.tsx、M1 / M2 / M6）按这里写。可以改实现，不改签名。
 */
import { invoke } from "../../platform";
import { t } from "../../i18n";
import { isContextConfigured } from "../../ai/provider";
import { getAiSettingsSnapshot } from "../../ai/settingsStore";
import type { HomeStats } from "../../types";
import type { AiLocalStats, AiScopeStats, ConversationPage, ConversationSummary } from "./types";
import {
  CONTEXT_HASH_RE,
  CONTEXT_TEXT_KINDS,
  LOAD_TEXTS_MAX,
  SAVE_TEXTS_MAX,
  TEXT_CAP_BYTES,
  type ContextText,
  type ContextTextKind,
} from "../../ai/contextManifest";
import { utf8Bytes } from "../../ai/tokenEstimate";

type HomeStatsLike = Pick<HomeStats, "days" | "dayCount" | "todayCount" | "lastCapturedAt">;

/** 老后端没有这个命令（desktop/data-client.ts 的「未知桌面命令」，经 IPC 包一层后仍在 message 里） */
export function isUnknownCommand(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.includes("未知桌面命令") || /unknown (desktop )?command/i.test(text);
}

const finiteOr = <T>(value: unknown, fallback: T): number | T => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
};
const countOf = (value: unknown) => Math.max(0, Math.round(finiteOr(value, 0)));

const normalizeRow = (row: any): ConversationSummary => ({
  id: Number(row.id),
  title: String(row.title ?? ""),
  model: row.model ?? null,
  updatedAt: Number(row.updatedAt ?? 0),
  messageCount: Number(row.messageCount ?? 0),
  pinned: !!row.pinned,
  source: typeof row.source === "string" && row.source ? row.source : null,
});

const normalizePage = (page: any): ConversationPage => ({
  items: Array.isArray(page?.items) ? page.items.map(normalizeRow) : [],
  hasMore: !!page?.hasMore,
  nextCursor: page?.nextCursor ?? null,
  ...(Array.isArray(page?.pinned) ? { pinned: page.pinned.map(normalizeRow) } : {}),
});

/* ---------------- 会话列表 ---------------- */

export type ListConversationsArgs = {
  /** 只按标题筛（旧行为）；按内容搜用 searchConversations */
  query?: string;
  beforeUpdatedAt?: number;
  beforeId?: number;
  /** 只取这一条（恢复上次打开的对话）；软删除的不返回 */
  conversationId?: number;
  limit?: number;
};

/**
 * list_conversations：按 updated_at 倒序一页，行带 pinned / source（老后端不带时按 false / null）；软删除的不返回。
 * 第一页（没有游标、没有 query、没有 conversationId）另带 pinned：全部置顶的对话（items 里可能也有，调用方按 id 去重）。
 */
export async function listConversations(args: ListConversationsArgs = {}): Promise<ConversationPage> {
  return normalizePage(await invoke("list_conversations", args));
}

/**
 * 按标题和消息内容搜（search_conversations，P0 用 LIKE；非 ASCII 的大小写也折叠）。翻页游标同 listConversations。
 * 老后端没有这个命令时退回 list_conversations 的标题搜索。
 */
export async function searchConversations(
  query: string,
  args: { beforeUpdatedAt?: number; beforeId?: number; limit?: number } = {},
): Promise<ConversationPage> {
  try {
    return normalizePage(await invoke("search_conversations", { query, ...args }));
  } catch (error) {
    if (!isUnknownCommand(error)) throw error;
    return listConversations({ query, ...args });
  }
}

/** 置顶 / 取消置顶（不改 updatedAt）。返回 false = 后端还不支持（调用方回滚乐观更新）；对话不存在时抛错 */
export async function setConversationPinned(conversationId: number, pinned: boolean): Promise<boolean> {
  try {
    await invoke("set_conversation_pinned", { conversationId, pinned });
    return true;
  } catch (error) {
    if (isUnknownCommand(error)) return false;
    throw error;
  }
}

export async function renameConversation(conversationId: number, title: string): Promise<void> {
  await invoke("rename_conversation", { conversationId, title });
}

/**
 * 新建对话，返回 id。source：对话从哪来——从别的页面「问 AI」开的写 "ask:timeline" / "ask:dynamics" / "ask:search"
 * （会话栏和本对话详情据此标来源）；手动开的省略。后端只收 `前缀[:标识]` 这样的短标记，别的写法当手动开的。
 * 老后端不认 source，照样建、不记来源。
 */
// Ai.tsx persistMessages 建对话时调它：第一条消息带着「问 AI」的上下文卡发出时 source = `ask:${attachment.source}`，否则省略。
export async function createConversation(args: { title?: string | null; model?: string | null; source?: string | null } = {}): Promise<number> {
  return Number(await invoke("create_conversation", { title: args.title ?? null, model: args.model ?? null, source: args.source ?? null }));
}

/**
 * 软删除（soft_delete_conversation 标 deleted_at，列表 / 搜索 / 导出不再返回）。
 * "unsupported" = 老后端：调用方自己延后 10 秒再硬删（期间可撤销）。
 */
export async function softDeleteConversation(conversationId: number): Promise<"soft" | "unsupported"> {
  try {
    await invoke("soft_delete_conversation", { conversationId });
    return "soft";
  } catch (error) {
    if (isUnknownCommand(error)) return "unsupported";
    throw error;
  }
}

/**
 * 撤销软删除。返回 false = 后端不支持。已经真正删掉了时后端什么都不做（这里仍返回 true，调用方照常刷新列表，那一行不会回来）
 */
export async function undoDeleteConversation(conversationId: number): Promise<boolean> {
  try {
    await invoke("undo_delete_conversation", { conversationId });
    return true;
  } catch (error) {
    if (isUnknownCommand(error)) return false;
    throw error;
  }
}

/**
 * 真正删除软删除的对话（连消息和工具调用留痕）。ids 省略 = 全部软删除的（AI 页挂载时）；给了 ids 只删其中还在软删除状态的。
 * 主进程启动后还会自己清一次上次没删完的。老后端：静默跳过
 */
export async function purgeDeletedConversations(ids?: number[]): Promise<void> {
  if (ids && ids.length === 0) return;
  try {
    await invoke("purge_deleted_conversations", ids ? { ids } : {});
  } catch (error) {
    if (!isUnknownCommand(error)) throw error;
  }
}

/** 立即硬删（旧命令 delete_conversation；连工具调用留痕） */
export async function deleteConversationNow(conversationId: number): Promise<void> {
  await invoke("delete_conversation", { conversationId });
}

/* ---------------- 模型上下文的原文（ai_context_texts，schema 18） ---------------- */

const isTextKind = (kind: unknown): kind is ContextTextKind => CONTEXT_TEXT_KINDS.includes(kind as ContextTextKind);

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/**
 * 把这一轮清单引用的大段原文（给 AI 的说明、工具目录）存进这个对话（save_context_texts，同一对话按 hash 去重，INSERT OR IGNORE）。
 * 一次最多 SAVE_TEXTS_MAX 条，这里按批发；hash 格式不对、kind 不在白名单、body 超过 TEXT_CAP_BYTES 的不发（后端会整批拒收，
 * 调用方应先用 capContextText 截短）。"unsupported" = 老后端没有这个命令；"failed" = 写失败（只记一下，不挡后面的 save_messages）。不抛
 */
export async function saveContextTexts(conversationId: number, texts: readonly ContextText[]): Promise<"saved" | "unsupported" | "failed"> {
  const valid = texts.filter(
    (text) => CONTEXT_HASH_RE.test(text.hash) && isTextKind(text.kind) && typeof text.body === "string" && utf8Bytes(text.body) <= TEXT_CAP_BYTES,
  );
  try {
    for (const batch of chunks(valid, SAVE_TEXTS_MAX)) {
      await invoke("save_context_texts", { conversationId, texts: batch.map(({ hash, kind, body }) => ({ hash, kind, body })) });
    }
    return "saved";
  } catch (error) {
    return isUnknownCommand(error) ? "unsupported" : "failed";
  }
}

/**
 * 按 hash 读这个对话存下的原文（load_context_texts，一次最多 LOAD_TEXTS_MAX 个，这里按批读）。找不到的 hash 不在结果里。
 * 老后端没有这个命令时返回 []；别的错误照常抛（界面写「没能读取原文」）
 */
export async function loadContextTexts(conversationId: number, hashes: readonly string[]): Promise<ContextText[]> {
  const wanted = [...new Set(hashes.filter((hash) => CONTEXT_HASH_RE.test(hash)))];
  const out: ContextText[] = [];
  try {
    for (const batch of chunks(wanted, LOAD_TEXTS_MAX)) {
      const rows = await invoke<unknown>("load_context_texts", { conversationId, hashes: batch });
      for (const row of Array.isArray(rows) ? rows : []) {
        const { hash, kind, body } = (row ?? {}) as Record<string, unknown>;
        if (typeof hash === "string" && batch.includes(hash) && isTextKind(kind) && typeof body === "string") out.push({ hash, kind, body });
      }
    }
    return out;
  } catch (error) {
    if (isUnknownCommand(error)) return [];
    throw error;
  }
}

export type ExportConversationResult =
  | { status: "saved"; path: string }
  | { status: "canceled" }
  | { status: "unsupported" };

/**
 * 整段导出成 Markdown（export_conversation：主进程弹系统保存对话框、写文件；默认在「文档」里，文件名 = 对话标题）。
 * 文件里只有用户写的话和 AI 的回答文字（每条带时间），小标题按界面语言（你 / AI）。
 * "unsupported" = 老后端，调用方用前端拼的 Markdown 走下载兜底。
 */
export async function exportConversation(conversationId: number): Promise<ExportConversationResult> {
  try {
    const result = await invoke<{ path?: string | null } | null>("export_conversation", {
      conversationId,
      labels: { user: t("你"), assistant: "AI", untitled: t("新对话") },
    });
    return result?.path ? { status: "saved", path: result.path } : { status: "canceled" };
  } catch (error) {
    if (isUnknownCommand(error)) return { status: "unsupported" };
    throw error;
  }
}

/* ---------------- 本地统计（ai_local_stats；P0 界面上暂时没有地方显示） ---------------- */

/** getAiLocalStats 的结果（lastCapturedAt 已并进 types.ts 的 AiLocalStats；别名留给已有的调用方） */
export type AiLocalStatsResult = AiLocalStats;

/**
 * 自动整理开没开：数据层不知道（看的是对话设置里「动态」有没有配好可用的模型，同 src/ai/segments.ts autoRunDay），
 * 这里按已经载入的 AI 设置补；设置还没载入时为 null（界面按「不知道」处理）。
 */
function autoSummariesEnabled(): boolean | null {
  const settings = getAiSettingsSnapshot();
  if (!settings) return null;
  try {
    return isContextConfigured(settings, "segments");
  } catch {
    return null;
  }
}

function normalizeLocalStats(raw: any): AiLocalStatsResult {
  const nullableCount = (value: unknown) => (value == null ? null : countOf(value));
  const time = (value: unknown) => (value == null ? null : finiteOr(value, null));
  const browser = raw?.browserExtension;
  return {
    earliestDay: typeof raw?.earliestDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.earliestDay) ? raw.earliestDay : null,
    daysWithData: countOf(raw?.daysWithData),
    todayScreenshots: countOf(raw?.todayScreenshots),
    todaySegments: countOf(raw?.todaySegments),
    lastSummarizedAt: time(raw?.lastSummarizedAt),
    autoSummaries: typeof raw?.autoSummaries === "boolean" ? raw.autoSummaries : autoSummariesEnabled(),
    browserExtension:
      browser && typeof browser === "object"
        ? { connected: browser.connected === true, todayRecords: countOf(browser.todayRecords) }
        : null,
    excludedApps: nullableCount(raw?.excludedApps),
    excludedSites: nullableCount(raw?.excludedSites),
    lastCapturedAt: time(raw?.lastCapturedAt),
  };
}

/**
 * ai_local_stats：最早截图日期、有数据的天数、今天截图数（不算排除的应用）、今天已归纳的动态段数、动态最后整理到的时刻、
 * 自动整理开没开、浏览器扩展连着没有 + 今天能给 AI 看的网页记录数、排除的应用 / 网站数，以及最近一帧的时刻。只有数字。
 * 老后端退回 home_stats 能算出的部分（其余为 null，界面按「不知道」处理、不显示那一行的数字）。
 */
export async function getAiLocalStats(): Promise<AiLocalStatsResult> {
  try {
    return normalizeLocalStats(await invoke("ai_local_stats"));
  } catch (error) {
    if (!isUnknownCommand(error)) throw error;
    const stats = await invoke<HomeStatsLike>("home_stats").catch(() => null);
    const days = (stats?.days ?? []).map((d) => d.day).sort();
    return normalizeLocalStats({
      earliestDay: days[0] ?? null,
      daysWithData: stats?.dayCount ?? days.length,
      todayScreenshots: stats?.todayCount ?? 0,
      todaySegments: 0,
      lastSummarizedAt: null,
      browserExtension: null,
      excludedApps: null,
      excludedSites: null,
      lastCapturedAt: stats?.lastCapturedAt ?? null,
    });
  }
}

function normalizeScopeStats(raw: any, start: number, end: number): AiScopeStats {
  const perApp = Array.isArray(raw?.perApp) ? raw.perApp : [];
  return {
    start: finiteOr(raw?.start, start),
    end: finiteOr(raw?.end, end),
    screenshots: countOf(raw?.screenshots),
    segments: countOf(raw?.segments),
    perApp: perApp
      .filter((row: any) => typeof row?.appId === "string" && row.appId)
      .map((row: any) => ({
        appId: row.appId as string,
        screenshots: countOf(row.screenshots),
        segments: countOf(row.segments),
        ...(row.durationMs == null ? {} : { durationMs: countOf(row.durationMs) }),
      })),
  };
}

/**
 * 一个时间范围（本地毫秒，[start, end)）里的截图张数、已归纳的动态段数，按应用细分（durationMs = 估算的使用时长，
 * 范围里帧太多时不给）。apps：只看这些应用。排除的应用不列、不算。
 * 范围不对（不是数字、end ≤ start）或老后端时返回 null（界面不显示这一节的数字）。
 */
export async function getAiScopeStats(args: { start: number; end: number; apps?: string[] }): Promise<AiScopeStats | null> {
  const { start, end } = args;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  try {
    return normalizeScopeStats(await invoke("ai_scope_stats", args), start, end);
  } catch (error) {
    if (isUnknownCommand(error)) return null;
    throw error;
  }
}
