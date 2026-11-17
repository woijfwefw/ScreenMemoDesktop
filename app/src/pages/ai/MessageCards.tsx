/**
 * M3 Process：消息里的卡片（规格 §5.7）——压缩分隔线、错误卡，以及过程模块共用的「聊天桥」。
 *
 * - ErrorCard：消息里的错误（assistant-ui 的 MessagePrimitive.Error），文字过 chatErrorText，[重试] [去设置]；AiAssistantMessage 里挂一次。
 * - ThreadErrorFallback：出错时还没有 assistant 消息可挂（连接就失败了），挂在输入框上方（F 的 ComposerAbove 插槽）。
 *   页面级错误横幅已删掉，错误只在这两处之一出现一次（§15 #27）。
 * - CompactionDivider：「以上内容已压缩成摘要，AI 之后只看摘要 · 查看摘要」（§15 #25）。放哪由 compactionBoundary 算
 *   （AiAssistantMessage 画在这条回答的开头或末尾）。
 * - ProcessChatBridge + processStore：AiChatContext 流式时约 25 FPS 变一次；每条消息都订阅它会让整段历史跟着重渲染。
 *   桥只挂一次（ApprovalCard.tsx 的 AiToolUIs 里，F 把它放在两个 context 里面、线程外面），把每条消息要的几个值
 *   （发送时刻、压缩位置、生成图预览）放进小 store，消息按 selector 取，值不变就不重渲染。
 */
import { useLayoutEffect, useState, type FC } from "react";
import { ErrorPrimitive, MessagePrimitive, useAuiState } from "@assistant-ui/react";
import { RotateCcw, Settings2, TriangleAlert, X } from "lucide-react";
import { chatErrorText } from "../../ai/chatErrors";
import { t, useT } from "../../i18n";
import { createStore, useAiChat, useAiPageOptional, useStoreSelector } from "./context";
import { compactionBoundary, type CompactionPlacement } from "./toolPresenter";
import { AnswerMarkdown } from "./AnswerMarkdown";
import "./process.css";

/* =====================================================================
   聊天桥
   ===================================================================== */

export type ProcessBridgeState = {
  /** 本轮发送时刻（还没有 assistant 消息、正在连接时的计时起点） */
  pendingSince: number | null;
  /** 压缩分隔线的位置（没有压缩过为 null） */
  compaction: CompactionPlacement | null;
  /** 生成图大图预览（useAiChat().previewImage，是个稳定的 setState） */
  previewImage: ((src: string) => void) | null;
};

export const processStore = createStore<ProcessBridgeState>({ pendingSince: null, compaction: null, previewImage: null });

const samePlacement = (a: CompactionPlacement | null, b: CompactionPlacement | null) =>
  a === b || (a != null && b != null && a.messageId === b.messageId && a.position === b.position && a.summary === b.summary);

/** 订阅 AiChatContext、把消息要的值写进 processStore。只挂一次（AiToolUIs 里） */
export const ProcessChatBridge: FC = () => {
  const chat = useAiChat();
  const { messages, visibleMessages, pendingSince, previewImage } = chat;
  useLayoutEffect(() => {
    const compaction = compactionBoundary(messages ?? [], visibleMessages ?? []);
    processStore.set((prev) => {
      const nextCompaction = samePlacement(prev.compaction, compaction) ? prev.compaction : compaction;
      const preview = previewImage ?? null;
      if (prev.pendingSince === pendingSince && nextCompaction === prev.compaction && prev.previewImage === preview) return prev;
      return { pendingSince, compaction: nextCompaction, previewImage: preview };
    });
  }, [messages, visibleMessages, pendingSince, previewImage]);
  return null;
};

/** 这条线程消息上要不要画压缩分隔线（before / after / null） */
export function useCompactionPosition(messageId: string): "before" | "after" | null {
  return useStoreSelector(processStore, (state) => (state.compaction?.messageId === messageId ? state.compaction.position : null));
}

/* =====================================================================
   错误卡
   ===================================================================== */

const errorTextOf = (raw: unknown) => {
  if (raw == null) return "";
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return raw.message;
  if (typeof raw === "object" && typeof (raw as any).message === "string") return (raw as any).message;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
};

/** 卡片里的内容：翻译后的报错 + [重试] [去设置]（+ 可选的关闭） */
const ErrorBody: FC<{ text: string; onRetry?: () => void; onDismiss?: () => void }> = ({ text, onRetry, onDismiss }) => {
  useT();
  const page = useAiPageOptional();
  return (
    <div className="aip-card aip-error" role="alert">
      <TriangleAlert className="aip-error-ic" size={16} aria-hidden />
      <div className="aip-error-main">
        <div className="aip-error-title">{t("出错了")}</div>
        <div className="aip-error-text" title={text}>
          {text}
        </div>
        <div className="aip-error-acts">
          {onRetry && (
            <button type="button" className="sh-btn aip-btn aip-btn-sm" onClick={onRetry}>
              <RotateCcw size={14} aria-hidden />
              {t("重试")}
            </button>
          )}
          {page && (
            <button type="button" className="sh-btn aip-btn aip-btn-sm aip-btn-ghost" onClick={() => page.nav.openSettings("set-b-ai-services")}>
              <Settings2 size={14} aria-hidden />
              {t("去设置")}
            </button>
          )}
        </div>
      </div>
      {onDismiss && (
        <button type="button" className="sh-btn-icon sm aip-error-close" aria-label={t("关闭")} title={t("关闭")} onClick={onDismiss}>
          <X size={14} aria-hidden />
        </button>
      )}
    </div>
  );
};

/** 有错时才挂：只有出错的那条消息订阅 AiChatContext（拿 retry） */
const MessageErrorInner: FC<{ text: string }> = ({ text }) => {
  const chat = useAiChat();
  return <ErrorBody text={text} onRetry={() => chat.retry()} />;
};

/** 消息里的错误（只显示一次，按界面语言重说） */
export const ErrorCard: FC = () => {
  useT();
  const raw = useAuiState((s) => {
    const status = s.message.status;
    return status?.type === "incomplete" && status.reason === "error" ? status.error : undefined;
  });
  const text = chatErrorText(errorTextOf(raw)) || t("出错了");
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aip-error-wrap">
        <MessageErrorInner text={text} />
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

/** 线程级兜底：useChat 报错，但最后一条可见消息是用户消息（错误没地方挂）——挂在输入框上方 */
export const ThreadErrorFallback: FC = () => {
  useT();
  const chat = useAiChat();
  if (!chat.error || chat.busy) return null;
  const last = chat.visibleMessages[chat.visibleMessages.length - 1];
  if (last && last.role === "assistant") return null;
  const text = chatErrorText(errorTextOf(chat.error)) || t("出错了");
  return (
    <div className="aip-thread-error">
      <ErrorBody text={text} onRetry={() => chat.retry()} onDismiss={() => chat.clearError()} />
    </div>
  );
};

/* =====================================================================
   压缩分隔线
   ===================================================================== */

/**
 * 「以上内容已压缩成摘要，AI 之后只看摘要 · 查看摘要」。给了 onViewSummary 就交给调用方，否则原地展开摘要
 * （摘要里保留了 [frame: id] 引用，用 M4 的 AnswerMarkdown 渲染）。summary 不给时读 processStore 里的。
 */
export const CompactionDivider: FC<{ onViewSummary?: () => void; summary?: string }> = ({ onViewSummary, summary }) => {
  useT();
  const stored = useStoreSelector(processStore, (state) => state.compaction?.summary ?? "");
  const text = (summary ?? stored).trim();
  const [open, setOpen] = useState(false);
  const canView = onViewSummary != null || text.length > 0;
  return (
    <div className="aip-compact">
      <div className="aip-compact-line">
        <span className="aip-compact-text">{t("以上内容已压缩成摘要，AI 之后只看摘要")}</span>
        {canView && (
          <>
            <span className="aip-sep" aria-hidden>
              ·
            </span>
            <button
              type="button"
              className="aip-textbtn"
              aria-expanded={onViewSummary ? undefined : open}
              onClick={() => (onViewSummary ? onViewSummary() : setOpen((value) => !value))}
            >
              {open ? t("收起摘要") : t("查看摘要")}
            </button>
          </>
        )}
      </div>
      {open && text && (
        <div className="aip-compact-body">
          <AnswerMarkdown text={text} messageId="summary" running={false} />
        </div>
      )}
    </div>
  );
};
