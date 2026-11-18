/**
 * D03 · 时间带与来源的位置（规格 §2.1 / §3.5）：过程行（TurnProcess）下面、正文上面的 .aim-anchor。
 *
 *   [来源头]（展开来源时）
 *   <TurnTimeStrip mode>（A：完成态 20px；展开来源时原地加高到 48px；运行中自己切 running）
 *   [来源列表]（展开来源时：动态 Day One 行、截图网格、网页记录、说明行）
 *
 * - 三块按固定的位置排（来源头 / 列表不出时那一格是空的），展开、收起时时间带是同一个实例（不重挂，高度过渡才有）。
 * - mode = 来源开着 ? "sources" : "done"；完成态点带 = 和页脚「来源 ›」、S 键同一个动作（useToggleAnswerSources）。
 *   这一轮没有来源（页脚不出「来源 ›」，sourcesPresentStore）时带子不可点。
 * - 来源开着 = sourceStripStore[turnId] 且右栏关着（右栏开着时来源在右栏看，页脚的 effect 会把原地的收起）；运行中 / 等确认不展开
 *   （isTurnBusy；这时来的展开请求丢掉，不等跑完再滚动、抢焦点）。
 * - 时间带不显示（axis 为 null）时来源照样展开，只是没有带和「滚轮缩放」提示；
 *   没有时间带（axis == null && !pending）且来源没展开 → 整块不渲染（不留空的 .aim-anchor 和它的上下边距）。
 * - 页脚按钮 / S 键展开之后（sourcesRevealStore）：把 .aim-anchor 滚进视口（block: nearest，减弱动效时 instant），
 *   键盘触发的把焦点移到来源头的标题。
 * 这里只订阅消息 id 和运行状态（两个都不随正文 token 变）；来源列表开着、跑完了才订阅这一轮的证据。
 */
import { useContext, useLayoutEffect, useRef, type FC, type RefObject } from "react";
import { useAuiState } from "@assistant-ui/react";
import { t, useT } from "../../i18n";
import { turnElapsed } from "./toolPresenter";
import { turnTimingOf, useAiPage, useStoreSelector } from "./context";
import { useTurnStrip } from "./useTurnStrip";
import { TurnTimeStrip } from "./TimeStrip";
import { ProcessControlContext } from "./TurnProcess";
import { isTurnBusy, originalsOf, sourceStripStore, sourcesLabel, sourcesRevealStore, useHasSources, useToggleAnswerSources } from "./AnswerFooter";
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

export const TurnAnchor: FC = () => {
  useT();
  const page = useAiPage();
  const strip = useTurnStrip();
  const messageId = useAuiState((s: any) => String(s.message.id));
  const running = useAuiState((s: any) => isTurnBusy(s.message.status?.type));
  const toggleSources = useToggleAnswerSources();
  const hasSources = useHasSources(messageId);
  const stripOpen = useStoreSelector(sourceStripStore, (open) => !!open[messageId]);
  const sourcesOpen = stripOpen && !page.layout.asideOpen && !running;
  const hasStrip = !!strip && (strip.axis != null || strip.pending);

  const rootRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const reveal = useStoreSelector(sourcesRevealStore, (r) => (r && r.turnId === messageId ? r : null));
  useLayoutEffect(() => {
    if (!reveal) return;
    // 运行中 / 等确认时来的（展不开）：丢掉，别等这一轮跑完才突然滚动、抢焦点
    if (running) {
      sourcesRevealStore.set((current) => (current === reveal ? null : current));
      return;
    }
    if (!sourcesOpen) return;
    sourcesRevealStore.set((current) => (current === reveal ? null : current));
    if (reveal.focus) headingRef.current?.focus({ preventScroll: true });
    revealLater(() => rootRef.current);
  }, [reveal, sourcesOpen, running]);

  if (!hasStrip && !sourcesOpen) return null;
  return (
    <div
      ref={rootRef}
      className="aim-anchor"
      data-mode={sourcesOpen ? "sources" : running ? "running" : "done"}
      data-running={running || undefined}
      role={sourcesOpen ? "region" : undefined}
      aria-label={sourcesOpen ? t("本回答的来源") : undefined}
    >
      {sourcesOpen ? <AnchorHead turnId={messageId} hint={!!strip?.axis} headingRef={headingRef} /> : null}
      {/* 完成态点带 = 页脚「来源 ›」：页脚不出按钮（没有来源）时带子也不可点 */}
      {hasStrip ? <TurnTimeStrip mode={sourcesOpen ? "sources" : "done"} onOpenSources={hasSources ? () => toggleSources(messageId) : undefined} /> : null}
      {sourcesOpen ? <AnchorBody rootRef={rootRef} /> : null}
    </div>
  );
};

/** 来源头：计数和页脚按钮同一份（sourcesLabel） */
function AnchorHead({ turnId, hint, headingRef }: { turnId: string; hint: boolean; headingRef: RefObject<HTMLHeadingElement | null> }) {
  const turn = useTurnEvidence();
  const toggleSources = useToggleAnswerSources();
  const label = sourcesLabel({ frames: turn.frames.length + turn.pendingFrameIds.length, segments: turn.segments.length, web: turn.web.length });
  return <SourcesHead label={label} hint={hint} headingRef={headingRef} onClose={() => toggleSources(turnId)} />;
}

/** 来源列表：说明行的链接打开过程列表，并把过程行滚进视口 */
function AnchorBody({ rootRef }: { rootRef: RefObject<HTMLDivElement | null> }) {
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
