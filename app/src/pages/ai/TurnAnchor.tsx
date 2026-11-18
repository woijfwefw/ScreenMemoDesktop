/**
 * D03 · 来源的位置（规格 §2.1 / §3.5；fix2 §2.7 / §3.3）。
 *
 * 时间带不再自动摆在这里：只有 AI 在正文里写了 ```timeline-v1 块才有时间带（TimelineBlock，画在块的位置）。来源跟着时间带走——
 * - 这条回答的时间带真的挂在正文里（TimelineBlock 登记了 stripMountStore，含占位骨架）→ 来源头 + 48px 带 + 来源列表都在那个块里原地展开（TimelineBlock），
 *   这里什么都不渲染；
 * - 否则 → 来源照旧在过程行（TurnProcess）下面、正文上面的 .aim-anchor 里展开：来源头 + 来源列表（没有带、没有「滚轮缩放」提示）。
 *
 * - 来源开着 = sourceStripStore[turnId] 且右栏关着（右栏开着时来源在右栏看，页脚的 effect 会把原地的收起）；运行中 / 等确认不展开
 *   （isTurnBusy；这时来的展开请求丢掉，不等跑完再滚动、抢焦点）。来源没展开 → 整块不渲染（不留空的 .aim-anchor 和它的上下边距）。
 * - 页脚按钮 / S 键展开之后（sourcesRevealStore）：落点那一边（useSourcesReveal，这里或 TimelineBlock）把来源滚进视口
 *   （block: nearest，减弱动效时 instant），键盘触发的把焦点移到来源头的标题。
 * 导出 AnchorHead / AnchorBody / useSourcesReveal 给 TimelineBlock 用（同一个夹心）。
 * 这里只订阅消息 id 和运行状态（两个都不随正文 token 变）；来源列表开着、跑完了才订阅这一轮的证据。
 */
import { useContext, useLayoutEffect, useRef, type FC, type RefObject } from "react";
import { useAuiState } from "@assistant-ui/react";
import { t, useT } from "../../i18n";
import { turnElapsed } from "./toolPresenter";
import { turnTimingOf, useAiPage, useStoreSelector } from "./context";
import { useStripMounted } from "./useTurnStrip";
import { ProcessControlContext } from "./TurnProcess";
import { isTurnBusy, originalsOf, sourceStripStore, sourcesLabel, sourcesRevealStore, useToggleAnswerSources } from "./AnswerFooter";
import { useTurnEvidence } from "./useEvidence";
import { SourcesBody, SourcesHead } from "./SourcesSection";
import "./sources.css";

const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * 把元素滚进视口（block: nearest，减弱动效时 instant）。等两帧再滚：内容刚变高时 assistant-ui 的视口会在 ResizeObserver 里
 * 「贴着底部」再滚一次到底（用户原来在最底下点的页脚），先让它滚完；之后这次往上滚它当成用户滚的，不再追着底部
 */
function revealLater(el: () => HTMLElement | null | undefined) {
  if (typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => requestAnimationFrame(() => el()?.scrollIntoView?.({ block: "nearest", behavior: reducedMotion() ? "instant" : "smooth" })));
}

/** 这一轮（跑完的）用时：和过程行同一个口径（turnTimingOf：第一条的 startedAt 和最后一条的计时取早的，到最后一条的 finishedAt） */
export function turnElapsedMs(message: unknown): number | null {
  const list = originalsOf(message);
  if (list.length === 0) return null;
  return turnElapsed(turnTimingOf(list, { running: false, pendingSince: null }), Date.now());
}

/**
 * 页脚按钮 / S 键展开来源之后要做的事（sourcesRevealStore）：落点那一边（sourcesOpen 为真）把来源滚进视口、键盘触发的把焦点移到
 * 来源头的标题，做完清掉。运行中 / 等确认时来的（展不开）：丢掉，别等这一轮跑完才突然滚动、抢焦点。
 * TurnAnchor 和 TimelineBlock 都挂它，同一时刻只有一边 sourcesOpen（按 stripMountStore 分），所以只有落点那一边消费
 */
export function useSourcesReveal(opts: {
  turnId: string;
  sourcesOpen: boolean;
  running: boolean;
  rootRef: RefObject<HTMLElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
}): void {
  const { turnId, sourcesOpen, running, rootRef, headingRef } = opts;
  const reveal = useStoreSelector(sourcesRevealStore, (r) => (r && r.turnId === turnId ? r : null));
  useLayoutEffect(() => {
    if (!reveal) return;
    if (running) {
      sourcesRevealStore.set((current) => (current === reveal ? null : current));
      return;
    }
    if (!sourcesOpen) return;
    sourcesRevealStore.set((current) => (current === reveal ? null : current));
    if (reveal.focus) headingRef.current?.focus({ preventScroll: true });
    revealLater(() => rootRef.current);
    // rootRef / headingRef 是 ref（身份不变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal, sourcesOpen, running]);
}

/** 没有时间带时的来源落点：过程行下面、正文上面的 .aim-anchor（来源头 + 来源列表） */
export const TurnAnchor: FC = () => {
  useT();
  const page = useAiPage();
  const messageId = useAuiState((s: any) => String(s.message.id));
  const running = useAuiState((s: any) => isTurnBusy(s.message.status?.type));
  const stripOpen = useStoreSelector(sourceStripStore, (open) => !!open[messageId]);
  // 时间带真的挂在正文里了（或正在占位的骨架；TimelineBlock 登记的）：来源在它那里展开，这里不管。
  // 按「挂上了没有」而不是按模型猜：模型认的块万一没画出来，来源照样在这里展开（fix2 复核 F1）
  const inStrip = useStripMounted(messageId);
  const sourcesOpen = !inStrip && stripOpen && !page.layout.asideOpen && !running;

  const rootRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useSourcesReveal({ turnId: messageId, sourcesOpen, running, rootRef, headingRef });

  if (!sourcesOpen) return null;
  return (
    <div ref={rootRef} className="aim-anchor" data-mode="sources" role="region" aria-label={t("本回答的来源")}>
      <AnchorHead turnId={messageId} hint={false} headingRef={headingRef} />
      <AnchorBody rootRef={rootRef} />
    </div>
  );
};

/** 来源头：计数和页脚按钮同一份（sourcesLabel）；hint = 有时间带（来源模式的「滚轮缩放 · 拖动平移」提示） */
export function AnchorHead({ turnId, hint, headingRef }: { turnId: string; hint: boolean; headingRef: RefObject<HTMLHeadingElement | null> }) {
  const turn = useTurnEvidence();
  const toggleSources = useToggleAnswerSources();
  const label = sourcesLabel({ frames: turn.frames.length + turn.pendingFrameIds.length, segments: turn.segments.length, web: turn.web.length });
  return <SourcesHead label={label} hint={hint} headingRef={headingRef} onClose={() => toggleSources(turnId)} />;
}

/** 来源列表：说明行的链接打开过程列表，并把过程行滚进视口 */
export function AnchorBody({ rootRef }: { rootRef: RefObject<HTMLElement | null> }) {
  const turn = useTurnEvidence();
  const control = useContext(ProcessControlContext);
  const elapsedMs = useAuiState((s: any) => turnElapsedMs(s.optional?.message));
  const openProcess = () => {
    control?.current?.open();
    const process = rootRef.current?.closest('[data-slot="aui_assistant-message-root"]')?.querySelector<HTMLElement>(".aip-process");
    revealLater(() => process);
  };
  return <SourcesBody turn={turn} elapsedMs={elapsedMs} onOpenProcess={openProcess} />;
}
