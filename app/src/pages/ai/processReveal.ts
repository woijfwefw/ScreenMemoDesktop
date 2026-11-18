/**
 * 「在过程里看 ›」（spec 5.4 / F11）：「模型上下文」的「工具结果」（或「之前的对话」里当时查到的内容）某一步 →
 * 中间区那条回答的过程列表里包含这次调用的那一行：展开过程列表 → 展开那一行就地的「交给 AI 的内容」（TurnProcess 的 openRows，
 * 和用户点开那一行同一个状态）→ 滚进视口 → `--ta-hl` 闪 600ms。
 *
 * 按 toolCallId 定位，不按行 key：buildTurnModel 的分桶在流式中会重新合并（第 3 次同名调用把前两行并成一行、失败并进后来成功的那一桶），
 * 行 key 会变；toolCallId 在 tool part 上，落库前后都不变。
 *
 * 契约（第 0 步定的）：
 * - 链接那边（ModelContext）：useCanRevealInProcess(turnId) 为真才画链接（那条回答的过程列表真的挂着，点了一定有反应）；
 *   点了调 revealInProcess(layout, turnId, toolCallIdOf(row.members[0]))。
 * - 过程列表那边（TurnProcess）：在任何提前 return 之前调 useProcessRevealConsumer(messageId)；用 useProcessRevealRequest(messageId)
 *   读到请求后找 rowForToolCall(model.items, toolCallId)，展开列表和那一行，滚进视口、闪一下，然后 clearProcessReveal(seq)
 *   （清掉，组件重挂载时不会再处理一遍）。找不到那一行（历史分页、这一步已经不在这条消息里）也清掉，什么都不做。
 */
import { useEffect } from "react";
import { createStore, useStoreSelector, type LayoutApi } from "./context";
import type { ProcessItem, ProcessRow } from "./toolPresenter";

export type ProcessRevealRequest = {
  /** 那条回答的 id（assistant-ui 的 thread message id = 这一轮第一条 assistant UIMessage 的 id = assistantTurns 的 turn.id） */
  turnId: string;
  toolCallId: string;
  /** 全页单调递增：同一行连点两次也是两次请求 */
  seq: number;
};

/** 当前的请求（只有一个；TurnProcess 处理完清成 null） */
export const processRevealStore = createStore<ProcessRevealRequest | null>(null);

/** 挂着的过程列表按回答 id 计数（同一条回答可能短暂挂两份：重挂载交接时） */
export const processRevealConsumers = createStore<Readonly<Record<string, number>>>({});

/** TurnProcess 挂载时登记、卸载时注销（必须在组件任何提前 return 之前调用） */
export function useProcessRevealConsumer(turnId: string): void {
  useEffect(() => {
    processRevealConsumers.set((prev) => ({ ...prev, [turnId]: (prev[turnId] ?? 0) + 1 }));
    return () =>
      processRevealConsumers.set((prev) => {
        const next = { ...prev };
        const count = (prev[turnId] ?? 0) - 1;
        if (count > 0) next[turnId] = count;
        else delete next[turnId];
        return next;
      });
  }, [turnId]);
}

/** 这条回答的过程列表挂着：链接点了一定有人接（只在这个布尔值变时重渲染） */
export function useCanRevealInProcess(turnId: string): boolean {
  return useStoreSelector(processRevealConsumers, (map) => (map[turnId] ?? 0) > 0);
}

/** 给这条回答的请求（别的回答的请求 → null；只在请求变时重渲染） */
export function useProcessRevealRequest(turnId: string): ProcessRevealRequest | null {
  return useStoreSelector(processRevealStore, (request) => (request?.turnId === turnId ? request : null));
}

let revealSeq = 0;

/** 点「在过程里看 ›」：右栏是盖在中间区上的覆盖层时先关掉它（不然挡着过程列表），再发请求 */
export function revealInProcess(layout: Pick<LayoutApi, "asideMode" | "closeAside">, turnId: string, toolCallId: string): void {
  if (!turnId || !toolCallId) return;
  if (layout.asideMode === "overlay") layout.closeAside();
  processRevealStore.set({ turnId, toolCallId, seq: ++revealSeq });
}

/** 处理完（或找不到那一行）：清掉这一次请求；期间又来了新请求（seq 不同）就不动 */
export function clearProcessReveal(seq: number): void {
  processRevealStore.set((current) => (current?.seq === seq ? null : current));
}

/** 一次工具调用的 toolCallId（ToolStep.part 上的；没有就是 null） */
export function toolCallIdOf(step: { part?: unknown } | null | undefined): string | null {
  const id = (step?.part as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof id === "string" && id ? id : null;
}

/** 过程列表里包含这次调用的那一行（按成员的 toolCallId 找）；找不到 null */
export function rowForToolCall(items: readonly ProcessItem[], toolCallId: string): ProcessRow | null {
  for (const item of items) {
    if (item.type === "row" && item.members.some((step) => toolCallIdOf(step) === toolCallId)) return item;
  }
  return null;
}
