/**
 * D03 · 一条回答的时间带模型（规格 §2.9）：TurnStripProvider 在 AiAssistantMessage 里包一次，时间带（TurnTimeStrip）、
 * 范围条（B 的步骤行）、自动展开判断（B）、TurnAnchor（D）都从 useTurnStrip() 读同一个模型。
 *
 * 不在 AiAssistantMessage 里订阅 s.message（每个 token 都会重渲染整条回答）：Provider 自己订阅，选择器只取工具 part 的签名
 * （toolCallId + state + 有没有 output，加上 metadata.startedAt / finishedAt / status）——正文 token 流式时不变；签名变了才重读消息、
 * 重算 turnTimeline。children 原样透传（同一批 element，React 不重渲染子树），context 值只在签名 / 覆盖数据 / 宽度变化时换新对象。
 *
 * 流程：turnTimeline(parts) → window；窗口在 [2h, 62 天] 里、激活了（进视口 / 展开过程列表 / 运行中）才取覆盖（ai_time_coverage）；
 * buildAxis(覆盖对应的窗口, coverage, { width ← 时间带量到的宽, weekStart, now = startedAt })。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { getExternalStoreMessages, useAui, useAuiState } from "@assistant-ui/react";
import { useStoreSelector } from "./context";
import { processStore } from "./MessageCards";
import { weekStartDay } from "./scopeResolver";
import { useTimeCoverage, type Coverage } from "./timeCoverage";
import { MAX_WINDOW_MS, MIN_WINDOW_MS, buildAxis, type TimeAxis } from "./timeAxis";
import { isToolPart, type RawPart } from "./toolPresenter";
import { turnStartOf, turnTimeline, type TurnTimeline } from "./turnTimeline";

export type TurnStripModel = {
  turnId: string;
  /** running 或 requires-action */
  running: boolean;
  /** turnStartOf(originals, processStore.pendingSince) */
  startedAt: number | null;
  timeline: TurnTimeline;
  coverage: Coverage | null;
  /** null = 不画时间带、不画范围条（窗口 < 2h / > 62 天 / 没有窗口 / 老后端 / 区间里没有帧 / tooMany） */
  axis: TimeAxis | null;
  /** 窗口在 [2h, 62 天] 里、覆盖还没有结果（含还没激活）：时间带先占位（避免跳动）；结果回来（哪怕是 null）就 false */
  pending: boolean;
  /** 时间带进视口、或过程列表展开时调用；幂等。运行中的这一轮挂载即激活 */
  activate(): void;
  /** TurnTimeStrip 量到的宽（ResizeObserver）报上来；轴按它重建，范围条和时间带共用同一条轴。默认 704 */
  setWidth(px: number): void;
};

export const TurnStripContext = createContext<TurnStripModel | null>(null);

/** 正文栏的默认宽（ai.css --ai-measure） */
export const DEFAULT_STRIP_WIDTH = 704;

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

/**
 * 只在 AiAssistantMessage 里包一次。自己订阅 assistant-ui 的 message 作用域，**选择器只取工具 part 的签名**
 * （toolCallId + state + 有没有 output，加上 metadata.startedAt / finishedAt / status）——正文 token 流式时不变；
 * 签名变了才重算 turnTimeline。children 原样透传，context 值 useMemo 稳定
 */
export const TurnStripProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const aui = useAui();
  const auiRef = useRef(aui);
  auiRef.current = aui;
  const turnId = useAuiState((s: any) => String(s.message.id));
  const status = useAuiState((s: any) => (s.message.status?.type as string | undefined) ?? "");
  const signature = useAuiState((s: any) => stripSignature(s.message));
  const running = status === "running" || status === "requires-action";
  const pendingSince = useStoreSelector(processStore, (s) => s.pendingSince);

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

  // pendingSince 只属于正在跑的这一轮（老消息没有 metadata 时不能拿它当开始时刻）
  const startedAt = turnStartOf(originals, running ? pendingSince : null);
  const timeline = useMemo(() => turnTimeline(parts, { startedAt, running }), [parts, startedAt, running]);

  const [active, setActive] = useState(running);
  useEffect(() => {
    if (running) setActive(true);
  }, [running]);
  const activate = useCallback(() => setActive(true), []);

  const [width, setWidthState] = useState(DEFAULT_STRIP_WIDTH);
  const setWidth = useCallback((px: number) => {
    if (!Number.isFinite(px) || px <= 0) return;
    setWidthState((prev) => (Math.abs(prev - px) < 0.5 ? prev : px));
  }, []);

  const queryWindow = timeline.window;
  const span = queryWindow ? queryWindow.end - queryWindow.start : 0;
  const eligible = queryWindow != null && span >= MIN_WINDOW_MS && span <= MAX_WINDOW_MS;
  // owner：上一次的覆盖只在同一轮里沿用（消息组件按下标复用，换成别的消息时不拿上一条的窗口先画）
  const { coverage, resolved, range } = useTimeCoverage(eligible ? queryWindow : null, { enabled: active || running, owner: turnId });
  // 轴按覆盖对应的那个窗口建（运行中窗口变宽、新覆盖还没回来时用上一次的，不把多出来的部分画成「没有记录」）
  const axisWindow = range ?? queryWindow;
  const axisStart = axisWindow?.start ?? null;
  const axisEnd = axisWindow?.end ?? null;
  const weekStart = useMemo(() => weekStartDay(), []);
  const axis = useMemo(
    () => (eligible && coverage && axisStart != null && axisEnd != null ? buildAxis({ start: axisStart, end: axisEnd }, coverage, { width, weekStart, now: startedAt }) : null),
    [eligible, coverage, axisStart, axisEnd, width, weekStart, startedAt],
  );
  const pending = eligible && !resolved;

  const value = useMemo<TurnStripModel>(
    () => ({ turnId, running, startedAt, timeline, coverage, axis, pending, activate, setWidth }),
    [turnId, running, startedAt, timeline, coverage, axis, pending, activate, setWidth],
  );
  return <TurnStripContext.Provider value={value}>{children}</TurnStripContext.Provider>;
};

export function useTurnStrip(): TurnStripModel | null {
  return useContext(TurnStripContext);
}
