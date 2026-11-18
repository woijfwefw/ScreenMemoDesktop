/**
 * D03 · 一条回答的时间带模型（规格 §2.9；fix2 §3.1）：TurnStripProvider 在 AiAssistantMessage 里包一次，正文里 AI 放的时间带
 * （TimelineBlock → TurnTimeStrip）、过程列表的范围条（B 的步骤行）、来源落点（TurnAnchor / TimelineBlock）都从 useTurnStrip()
 * 读同一个模型。
 *
 * 画不画由 AI 决定：只有正文里写了 ```timeline-v1 块（timelineFence.ts）才有时间带；界面不再按查询窗口的长度自己画。
 * 认块和 AnswerMarkdown 画块用同一套解析（prepareAnswerText + 同样的 remark 语法），认出来的就是画出来的那个节点。
 * 范围 = 块里写的 start / end，写 {} / 写错时用这一轮查过的时间段（查询窗口）兜底；结束截到这一轮那一天结束，超过 62 天只留最后 62 天。
 * 来源落点、裸时间链接、范围条另外看 stripMountStore（TimelineBlock 真的挂上了 .aim-tlb 才算），不只信模型。
 *
 * 不在 AiAssistantMessage 里订阅 s.message（每个 token 都会重渲染整条回答）：Provider 自己订阅两个字符串签名——
 * stripSignature（工具 part：toolCallId + state + 有没有 output，加上 metadata.startedAt / finishedAt / status）和
 * blockSignature（正文里第一个 timeline-v1 块的原文；围栏没闭合、这一轮还在跑时恒为 "open"），正文 token 流式时都不变；
 * 签名变了才重读消息、重算。children 原样透传（同一批 element，React 不重渲染子树），context 值只在签名 / 覆盖数据 / 宽度变化时换新对象。
 *
 * 流程：turnTimeline(parts) → 查询窗口；块 → window = resolveStripWindow(块的范围, 查询窗口, startedAt)；激活了（时间带进视口 / 展开过程列表）
 * 才取覆盖（ai_time_coverage）；buildAxis(覆盖对应的窗口, coverage, { width ← 时间带量到的宽, weekStart, now = startedAt })。
 */
import { createContext, useCallback, useContext, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { getExternalStoreMessages, useAui, useAuiState } from "@assistant-ui/react";
import { weekStartDay } from "./scopeResolver";
import { useTimeCoverage, type Coverage } from "./timeCoverage";
import { buildAxis, type TimeAxis } from "./timeAxis";
import { blockKey, firstTimelineBlock, parseTimelineRange, resolveStripWindow } from "./timelineFence";
import { isToolPart, type RawPart } from "./toolPresenter";
import { turnStartOf, turnTimeline, type TimeRange, type TurnTimeline } from "./turnTimeline";
import { bodyTextPartsOf } from "./useEvidence";
import { createStore, useStoreSelector } from "./context";

/** 正文里第一个 timeline-v1 块 */
export type StripBlock = {
  /** "open" = 围栏没闭合、这一轮还在跑；否则 blockKey(块原文) */
  key: string;
  open: boolean;
  /** parseTimelineRange(块原文, startedAt)；null = 没写 / 写错（用查询窗口兜底） */
  range: TimeRange | null;
};

export type TurnStripModel = {
  turnId: string;
  /** running 或 requires-action */
  running: boolean;
  /**
   * turnStartOf(originals)：各条 metadata.startedAt 的最小值。不再读 MessageCards 的 pendingSince（那只在还没收到首个流事件时有用，
   * 那时正文里还不会有时间带；import MessageCards 会让 useTurnStrip → AnswerMarkdown → TimelineBlock → TurnProcess 绕成一圈）
   */
  startedAt: number | null;
  /** 查询窗口（window）、帧时刻（frameTimes） */
  timeline: TurnTimeline;
  /** 正文里第一个 timeline-v1 块；null = 这条回答没有时间带 */
  block: StripBlock | null;
  /** 时间带画的范围 = resolveStripWindow(block.range, timeline.window)；没有块 / 块没闭合 → null */
  window: TimeRange | null;
  coverage: Coverage | null;
  /** null = 不画时间带、也不画范围条（没有块 / 块没闭合 / 范围和查询窗口都没有 / 老后端 / 区间里没有帧 / tooMany） */
  axis: TimeAxis | null;
  /** 有块、结果还没出来（围栏没闭合 / 覆盖没回来 / 还没激活）：时间带先占位（避免跳动）；结果回来（哪怕是 null）就 false */
  pending: boolean;
  /** 时间带进视口、或过程列表展开时调用；幂等 */
  activate(): void;
  /** TurnTimeStrip 量到的宽（ResizeObserver）报上来；轴按它重建，范围条和时间带共用同一条轴。默认 704 */
  setWidth(px: number): void;
};

export const TurnStripContext = createContext<TurnStripModel | null>(null);

/** 正文栏的默认宽（ai.css --ai-measure） */
export const DEFAULT_STRIP_WIDTH = 704;

/** 模型这一侧：这条回答有块、时间带画得出来或正在占位（TimelineBlock 按它决定画不画） */
export const stripVisible = (model: TurnStripModel | null | undefined): boolean => !!model?.block && (model.axis != null || model.pending);

/**
 * 真的挂上了的时间带（TimelineBlock 渲染 .aim-tlb 时登记，按 turnId 计数）：来源落在哪边（TurnAnchor 让不让位）、裸时间链不链接、
 * 过程列表画不画范围条都按它，而不是按模型猜——模型认的块和画出来的块万一对不上，来源照样有地方展开、不链到看不见的带（fix2 复核 F1）
 */
export const stripMountStore = createStore<Readonly<Record<string, number>>>({});

/** TimelineBlock 挂上 .aim-tlb 时登记；返回注销函数（幂等） */
export function registerStripMount(turnId: string): () => void {
  const bump = (delta: number) =>
    stripMountStore.set((prev) => {
      const n = Math.max(0, (prev[turnId] ?? 0) + delta);
      const next = { ...prev };
      if (n > 0) next[turnId] = n;
      else delete next[turnId];
      return next;
    });
  bump(1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    bump(-1);
  };
}

/** 这条回答的时间带真的画在正文里（或正在占位的骨架） */
export function useStripMounted(turnId: string | null | undefined): boolean {
  return useStoreSelector(stripMountStore, (state) => !!turnId && (state[turnId] ?? 0) > 0);
}

/** 线程消息背后的原始 UIMessage（工具 part、metadata 在这里） */
function originalsOf(message: unknown): any[] {
  if (!message) return [];
  try {
    const list = getExternalStoreMessages<any>(message as any);
    return Array.isArray(list) ? list.filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * 时间带关心的那部分消息的签名：每个工具 part 的 toolCallId + state + 有没有 output，各条的 startedAt / finishedAt，和消息状态。
 * 正文 / 推理 token 流式时不变（只改 text / reasoning part 的文字）
 */
export function stripSignature(message: any): string {
  const out: string[] = [String(message?.status?.type ?? "")];
  for (const original of originalsOf(message)) {
    const meta = original?.metadata;
    out.push(`m:${meta?.startedAt ?? ""}:${meta?.finishedAt ?? ""}`);
    for (const part of Array.isArray(original?.parts) ? original.parts : []) {
      if (!isToolPart(part)) continue;
      out.push(`${part.toolCallId ?? ""}:${part.state ?? ""}:${part.output !== undefined ? 1 : 0}`);
    }
  }
  return out.join("|");
}

/** 有没有哪个 text part 提到 timeline-v1（先便宜地看一眼，没有就不解析正文） */
function mentionsTimeline(originals: readonly any[]): boolean {
  for (const original of originals) {
    for (const part of Array.isArray(original?.parts) ? original.parts : []) {
      if (part?.type === "text" && typeof part.text === "string" && /timeline-v1/i.test(part.text)) return true;
    }
  }
  return false;
}

/**
 * 正文里第一个 timeline-v1 块的签名："" = 没有；"open" = 围栏没闭合、这一轮还在跑（JSON 一个字一个字流进来时签名不变，
 * Provider 不跟着重渲染）；否则 "c:" + 块内容。正文 = bodyTextPartsOf（和过程模型的 answerText 同一个规则：最后一个推理 / 工具之后的
 * text part），每个 part 按渲染时的样子解析（prepareAnswerText + 同样的 Markdown 语法，timelineFence.firstTimelineBlock），
 * 取第一个有块的 part 里文档顺序第一个——就是 AnswerMarkdown 标成 data-nth 0 的那个节点。
 * 这一轮已经结束、围栏却没闭合（模型漏写闭合行）→ 当作闭合，按里面写的解析
 */
export function blockSignature(message: any): string {
  const originals = originalsOf(message);
  if (!mentionsTimeline(originals)) return "";
  // 就地判断（和 AnswerFooter 的 isTurnBusy 同一个口径；不从那里 import，免得 useTurnStrip ↔ AnswerFooter 绕圈）
  const type = message?.status?.type;
  const busy = type === "running" || type === "requires-action";
  for (const text of bodyTextPartsOf(originals)) {
    const block = firstTimelineBlock(text, busy);
    if (block) return !block.closed && busy ? "open" : `c:${block.body}`;
  }
  return "";
}

/**
 * 只在 AiAssistantMessage 里包一次。自己订阅 assistant-ui 的 message 作用域，**选择器只取签名**（stripSignature、blockSignature），
 * 正文 token 流式时不变；签名变了才重算 turnTimeline / 块。children 原样透传，context 值 useMemo 稳定
 */
export const TurnStripProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const aui = useAui();
  const auiRef = useRef(aui);
  auiRef.current = aui;
  const turnId = useAuiState((s: any) => String(s.message.id));
  const status = useAuiState((s: any) => (s.message.status?.type as string | undefined) ?? "");
  const signature = useAuiState((s: any) => stripSignature(s.message));
  const blockSig = useAuiState((s: any) => blockSignature(s.message));
  const running = status === "running" || status === "requires-action";

  // 签名变了才重读消息（读的是这一刻的状态，和签名同一份快照）
  const { parts, originals } = useMemo(() => {
    let message: unknown = null;
    try {
      message = auiRef.current.message().getState();
    } catch {
      message = null;
    }
    const list = originalsOf(message);
    return { originals: list, parts: list.flatMap((m: any) => (Array.isArray(m?.parts) ? (m.parts as RawPart[]) : [])) };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- signature 决定什么时候重读（aui 走 ref：它的身份变了不代表消息变了）
  }, [signature]);

  const startedAt = turnStartOf(originals);
  const timeline = useMemo(() => turnTimeline(parts, { startedAt }), [parts, startedAt]);

  const block = useMemo<StripBlock | null>(() => {
    if (!blockSig) return null;
    if (blockSig === "open") return { key: "open", open: true, range: null };
    const body = blockSig.slice(2);
    return { key: blockKey(body), open: false, range: parseTimelineRange(body, startedAt) };
  }, [blockSig, startedAt]);

  // 只在时间带进视口 / 过程列表展开时激活（运行中不再挂载即激活：AI 还没决定要不要画）
  const [active, setActive] = useState(false);
  const activate = useCallback(() => setActive(true), []);

  const [width, setWidthState] = useState(DEFAULT_STRIP_WIDTH);
  const setWidth = useCallback((px: number) => {
    if (!Number.isFinite(px) || px <= 0) return;
    setWidthState((prev) => (Math.abs(prev - px) < 0.5 ? prev : px));
  }, []);

  const queryWindow = timeline.window;
  const rawWindow = block && !block.open ? resolveStripWindow(block.range, queryWindow, startedAt) : null;
  // 窗口按数值稳定（查询窗口 / 块的范围换了新对象但数值没变时不重取、不重建轴）
  const windowStart = rawWindow?.start ?? null;
  const windowEnd = rawWindow?.end ?? null;
  const stripWindow = useMemo<TimeRange | null>(() => (windowStart != null && windowEnd != null ? { start: windowStart, end: windowEnd } : null), [windowStart, windowEnd]);
  // owner：上一次的覆盖只在同一轮里沿用（消息组件按下标复用，换成别的消息时不拿上一条的窗口先画）
  const { coverage, resolved, range } = useTimeCoverage(stripWindow, { enabled: active && block != null && !block.open, owner: turnId });
  // 轴按覆盖对应的那个窗口建（窗口变了、新覆盖还没回来时用上一次的，不把多出来的部分画成「没有记录」）
  const axisWindow = stripWindow ? (range ?? stripWindow) : null;
  const axisStart = axisWindow?.start ?? null;
  const axisEnd = axisWindow?.end ?? null;
  const weekStart = useMemo(() => weekStartDay(), []);
  const axis = useMemo(
    () => (coverage && axisStart != null && axisEnd != null ? buildAxis({ start: axisStart, end: axisEnd }, coverage, { width, weekStart, now: startedAt }) : null),
    [coverage, axisStart, axisEnd, width, weekStart, startedAt],
  );
  const pending = !!block && (block.open || (stripWindow != null && !resolved));

  const value = useMemo<TurnStripModel>(
    () => ({ turnId, running, startedAt, timeline, block, window: stripWindow, coverage, axis, pending, activate, setWidth }),
    [turnId, running, startedAt, timeline, block, stripWindow, coverage, axis, pending, activate, setWidth],
  );
  return <TurnStripContext.Provider value={value}>{children}</TurnStripContext.Provider>;
};

export function useTurnStrip(): TurnStripModel | null {
  return useContext(TurnStripContext);
}
