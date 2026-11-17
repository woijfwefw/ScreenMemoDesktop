/**
 * M1 Rail：按对话存的输入框草稿（规格 §3.1「离开前把输入框草稿按对话存下来」、§4「草稿 · 来自时间线」）。
 *
 * F 已经在 Ai.tsx 里接好：切对话 / 开新对话 / 离开 AI 页前 setDraft(draftKey(旧对话), { text })，切过去后用 getDraft 恢复；
 * 发送时 clearDraft；「问 AI」开新对话时 setDraft(draftKey(null), { text, origin })。
 * 这里负责存储（本机 localStorage，读写都 try/catch：存不进去就只在本次运行有效）；会话栏用 useDrafts 画草稿标记。
 *
 * 导出名和签名是契约（F 在用）。
 */
import { useSyncExternalStore } from "react";
import type { DraftOrigin } from "./types";

export type Draft = {
  text: string;
  /** 草稿从哪来（「草稿 · 来自时间线」）；null = 自己在这个对话里写的 */
  origin?: DraftOrigin | null;
  updatedAt: number;
};

const KEY = "sm_ai_drafts";
/** 最多留这么多条（按最后修改时间留新的；"new" 永远保留）：删掉的对话 F 会清，这里兜底防止无限长 */
export const MAX_DRAFTS = 100;
const ORIGINS: ReadonlySet<string> = new Set<DraftOrigin>(["timeline", "dynamics", "search"]);

const listeners = new Set<() => void>();

/** 本机存的东西可能是旧版本 / 被改坏的：逐条校验，坏的丢掉 */
function sanitize(raw: unknown): Record<string, Draft> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Draft> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = value as Partial<Draft>;
    if (typeof item.text !== "string") continue;
    const origin = typeof item.origin === "string" && ORIGINS.has(item.origin) ? (item.origin as DraftOrigin) : null;
    if (!item.text.trim() && !origin) continue;
    out[key] = { text: item.text, origin, updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : 0 };
  }
  return out;
}

function load(): Record<string, Draft> {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? sanitize(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

let drafts: Record<string, Draft> = load();

function prune(source: Record<string, Draft>): Record<string, Draft> {
  const keys = Object.keys(source);
  if (keys.length <= MAX_DRAFTS) return source;
  const keep = new Set(
    keys
      .filter((key) => key !== "new")
      .sort((a, b) => source[b].updatedAt - source[a].updatedAt)
      .slice(0, MAX_DRAFTS - (source.new ? 1 : 0)),
  );
  if (source.new) keep.add("new");
  const next: Record<string, Draft> = {};
  for (const key of keys) if (keep.has(key)) next[key] = source[key];
  return next;
}

function omit(source: Record<string, Draft>, key: string): Record<string, Draft> {
  const next = { ...source };
  delete next[key];
  return next;
}

function commit(next: Record<string, Draft>) {
  drafts = prune(next);
  try {
    if (Object.keys(drafts).length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(drafts));
  } catch {
    /* 存不进去（配额满 / 被禁用）就只在本次运行有效 */
  }
  listeners.forEach((fn) => fn());
}

/** 草稿的 key：对话 id；还没落库的新对话是 "new" */
export const draftKey = (conversationId: number | null | undefined): string =>
  conversationId == null ? "new" : String(conversationId);

export function getDraft(key: string): Draft | null {
  return drafts[key] ?? null;
}

/**
 * 存一条草稿。origin 省略 = 保留原来的来源（切对话时 F 只传文字）；传 null = 清掉来源。
 * 文字为空且没有来源时删掉这条。
 */
export function setDraft(key: string, draft: { text: string; origin?: DraftOrigin | null }): void {
  const previous = drafts[key];
  const origin = draft.origin === undefined ? (previous?.origin ?? null) : draft.origin;
  if (!draft.text.trim() && !origin) {
    if (previous) commit(omit(drafts, key));
    return;
  }
  if (previous && previous.text === draft.text && (previous.origin ?? null) === origin) return;
  commit({ ...drafts, [key]: { text: draft.text, origin, updatedAt: Date.now() } });
}

export function clearDraft(key: string): void {
  if (!drafts[key]) return;
  commit(omit(drafts, key));
}

/** 新对话落库拿到 id 后把 "new" 的草稿挪过去（目标已有草稿时以挪过来的为准） */
export function moveDraft(fromKey: string, toKey: string): void {
  const draft = drafts[fromKey];
  if (!draft || fromKey === toKey) return;
  commit({ ...omit(drafts, fromKey), [toKey]: draft });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => drafts;

/** 全部草稿（key → Draft），变化时重渲染。返回的对象只在有改动时换引用 */
export function useDrafts(): Record<string, Draft> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
