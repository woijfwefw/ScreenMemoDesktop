/**
 * AI 页的对话线程：消息列表 + 吸底的输入框。assistant-ui 的原语（ThreadPrimitive / ComposerPrimitive）只管行为——
 * 自动滚动、turnAnchor、发送 / 停止、附件拖放、Enter 发送 / Esc 取消——界面和样式全是我们自己的。
 *
 * - 各块界面由页面通过插槽传进来（ThreadComponents）：消息（AssistantMessage / UserMessage 必填）、
 *   空态（Welcome / WelcomeAfterComposer）、输入框上方 / 外框里 / 操作行。
 * - DOM 名字是约定（页面 CSS、DOM 查询、隐私遮挡、测试都按它找）：.aui-thread-root、[data-slot="aui_thread-viewport"]、
 *   .aui-thread-col(.aui-thread-empty)、[data-slot="aui_message-group"]、.aui-thread-viewport-footer、
 *   form.aui-composer-root、.aui-composer-shell[data-slot="aui_composer-shell"]（cursor:text，focusPolicy 靠它认输入框外壳）、
 *   .aui-composer-input、.aui-composer-send / .aui-composer-cancel。
 * - 停止：发送 / 停止是两个按钮，按运行状态换着挂，停下来时停止键被卸掉。点了停止就把焦点放回输入框，
 *   不让它掉到 <body> 上（键盘用户按完停止接着打字，读屏也不丢位置）。
 * - 布局样式在 ai.css（Ai.tsx 引入；「线程」「输入框」「附件」几节）。
 * - D03：<ThreadRoot/> 旁边挂页内动态抽屉 SegmentDrawerHost（于是它在 .ai-main 里、是 .aui-thread-root 的兄弟）。
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type FC,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { AuiIf, ComposerPrimitive, ThreadPrimitive, useAuiEvent, useAuiState, type AssistantState } from "@assistant-ui/react";
import { ArrowDown, ArrowUp, Square } from "lucide-react";
import { useT } from "../../i18n";
import { cx } from "../../ui/cx";
import { IconButton } from "../../ui/IconButton";
import { ComposerAttachments } from "./Attachments";
import { SegmentDrawerHost } from "./SegmentDrawerHost";

/** 线程的插槽：消息两个必填，其余可选 */
export type ThreadComponents = {
  /** 一条 assistant 消息（整条，含过程、正文、页脚） */
  AssistantMessage: ComponentType;
  /** 一条用户消息（含原地编辑） */
  UserMessage: ComponentType;
  /** 空态：输入框之前（问候） */
  Welcome?: ComponentType;
  /** 空态：输入框之后（快捷任务） */
  WelcomeAfterComposer?: ComponentType;
  /** 输入框外框上方（线程级错误兜底、冲突提示、「将带上」） */
  ComposerAbove?: ComponentType;
  /** 输入框外框里、附件和输入行之前（上下文卡 + 范围 chip） */
  ComposerHeader?: ComponentType;
  /** 操作行最左边（「+」菜单） */
  ComposerAdd?: ComponentType;
  /** 操作行左侧、「+」之后（模型选择） */
  ComposerLeading?: ComponentType;
  /** 操作行右侧、发送键之前（上下文余量圆环） */
  ComposerTrailing?: ComponentType;
};

export type ThreadProps = {
  components: ThreadComponents;
  autoFocus?: boolean;
  /** 输入框的 keydown（在 assistant-ui 自己的 Enter / Esc 处理之前调用；preventDefault 可以拦下它们） */
  onComposerKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
};

type ThreadContextValue = Pick<ThreadProps, "components" | "onComposerKeyDown">;
const ThreadContext = createContext<ThreadContextValue | null>(null);

function useThreadContext(): ThreadContextValue {
  const value = useContext(ThreadContext);
  if (!value) throw new Error("Thread slots used outside <Thread>");
  return value;
}

/** 启动时有一个「载入中」的占位线程：当成新对话，输入框居中出现；启动之后的载入保持吸底布局 */
const isNewChatView = (s: AssistantState) => s.thread.messages.length === 0 && (!s.thread.isLoading || s.threads.isLoading);

/** 切到的对话还在取历史：显示「正在载入对话…」，不显示空态 */
const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 && s.thread.isLoading && !s.thread.isDisabled && !s.threads.isLoading;

export const Thread: FC<ThreadProps> = ({ components, autoFocus = true, onComposerKeyDown }) => {
  useT();
  const isEmpty = useAuiState(isNewChatView);
  return (
    <ThreadContext.Provider value={{ components, onComposerKeyDown }}>
      <ThreadRoot isEmpty={isEmpty} autoFocus={autoFocus} />
      {/* D03：页内动态抽屉（.aim-segdr 绝对定位在 .ai-main 右侧，见 SegmentDrawerHost） */}
      <SegmentDrawerHost />
    </ThreadContext.Provider>
  );
};

/**
 * 新对话（空态）总是从顶上看起：放得下时整块垂直居中（ai.css），放不下时问候和输入框在最上面。
 * 从一段滚到底的长对话切过来时，视口的 scrollTop 还停在原处（内容变短后被夹到最大值）——空态内容比视口高时
 * 就落在中间，问候和输入框上半截被挡住；assistant-ui 切对话时的「滚到底」也是同一个效果（Viewport 上已关掉）。
 * 这里在空态出现、以及空态下又切了一次对话时，立刻并在随后两帧里把视口滚回顶（instant：视口是平滑滚动）。
 * 程序往上滚会被 assistant-ui 当成「用户往上滚」，它就不再追着底部滚。输入框自己聚焦时带 preventScroll，不会再滚下去。
 */
function useEmptyViewStartsAtTop(viewportRef: RefObject<HTMLDivElement | null>, isEmpty: boolean) {
  const emptyRef = useRef(isEmpty);
  emptyRef.current = isEmpty;
  const frame = useRef(0);
  const toTop = useCallback(() => {
    const el = viewportRef.current;
    if (el && el.scrollTop !== 0) el.scrollTo({ top: 0, behavior: "instant" });
  }, [viewportRef]);
  const reset = useCallback(() => {
    toTop();
    cancelAnimationFrame(frame.current);
    let left = 2;
    const tick = () => {
      toTop();
      if (--left > 0) frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [toTop]);
  useLayoutEffect(() => {
    if (isEmpty) reset();
  }, [isEmpty, reset]);
  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);
  useAuiEvent("threads.selectionChanged", () => {
    if (emptyRef.current) reset();
  });
}

const ThreadRoot: FC<{ isEmpty: boolean; autoFocus: boolean }> = ({ isEmpty, autoFocus }) => {
  const t = useT();
  const { components } = useThreadContext();
  const { Welcome, WelcomeAfterComposer, ComposerAbove } = components;
  const viewportRef = useRef<HTMLDivElement>(null);
  useEmptyViewStartsAtTop(viewportRef, isEmpty);

  return (
    <ThreadPrimitive.Root className="aui-root aui-thread-root">
      {/* 切对话时不由 assistant-ui 滚到底：AI 页切对话总是先清空再载入，载入后的「初次滚到底」
          （scrollToBottomOnInitialize）已经覆盖；切到新对话时它会把空态滚到中间（见 useEmptyViewStartsAtTop） */}
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        turnAnchor="top"
        scrollToBottomOnThreadSwitch={false}
        data-slot="aui_thread-viewport"
        className="aui-thread-viewport"
      >
        {/* 正文栏宽度和两侧留白由 ai.css 的 .aui-thread-col 给。空态（.aui-thread-empty）：问候、输入框、快捷任务这一整块
            用 auto 外边距在视口里垂直居中；正文栏至少和视口一样高，内容更高时从顶上开始滚 */}
        <div className={cx("aui-thread-col", isEmpty && "aui-thread-empty")}>
          {Welcome && (
            <AuiIf condition={isNewChatView}>
              <Welcome />
            </AuiIf>
          )}
          <AuiIf condition={isHistoryLoadingView}>
            <p role="status" className="aui-thread-loading">
              {t("正在载入对话…")}
            </p>
          </AuiIf>

          <div data-slot="aui_message-group" className="aui-thread-messages">
            <ThreadPrimitive.Messages>{() => <ThreadMessage />}</ThreadPrimitive.Messages>
          </div>

          <ThreadPrimitive.ViewportFooter className={cx("aui-thread-viewport-footer", !isEmpty && "is-docked")}>
            <ThreadScrollToBottom />
            {ComposerAbove && <ComposerAbove />}
            <Composer autoFocus={autoFocus} />
            {WelcomeAfterComposer && (
              <AuiIf condition={isNewChatView}>
                <WelcomeAfterComposer />
              </AuiIf>
            )}
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
};

const ThreadMessage: FC = () => {
  const { components } = useThreadContext();
  const role = useAuiState((s) => s.message.role);
  const { AssistantMessage, UserMessage } = components;
  return role === "user" ? <UserMessage /> : <AssistantMessage />;
};

/** 回到底部：已经在底部时 assistant-ui 把它设成 disabled，CSS 把 disabled 的藏起来（仍占位，不跳动） */
const ThreadScrollToBottom: FC = () => {
  const t = useT();
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <IconButton
        className="aui-thread-scroll-to-bottom"
        size="lg"
        round
        variant="outline"
        label={t("回到底部")}
        icon={<ArrowDown strokeWidth={1.75} />}
      />
    </ThreadPrimitive.ScrollToBottom>
  );
};

const Composer: FC<{ autoFocus: boolean }> = ({ autoFocus }) => {
  const t = useT();
  const { components, onComposerKeyDown } = useThreadContext();
  const { ComposerHeader } = components;
  const isEmpty = useAuiState(isNewChatView);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 规格 §6.1：空态 / 有对话 / 运行中三种占位
  const placeholder = isRunning
    ? t("AI 回答时也可以先写下一句…")
    : isEmpty
      ? t("问点什么，比如「我昨天看的那个视频叫什么？」")
      : t("接着问…");
  return (
    <ComposerPrimitive.Root className="aui-composer-root">
      <ComposerPrimitive.AttachmentDropzone asChild>
        <div data-slot="aui_composer-shell" className="aui-composer-shell">
          {ComposerHeader && <ComposerHeader />}
          <ComposerAttachments />
          <ComposerPrimitive.Input
            ref={inputRef}
            placeholder={placeholder}
            className="aui-composer-input"
            rows={1}
            autoFocus={autoFocus}
            enterKeyHint="send"
            aria-label={t("问屏幕记忆")}
            onKeyDown={onComposerKeyDown}
          />
          <ComposerActions inputRef={inputRef} />
        </div>
      </ComposerPrimitive.AttachmentDropzone>
    </ComposerPrimitive.Root>
  );
};

const ComposerActions: FC<{ inputRef: RefObject<HTMLTextAreaElement | null> }> = ({ inputRef }) => {
  const t = useT();
  const { components } = useThreadContext();
  const { ComposerAdd, ComposerLeading, ComposerTrailing } = components;
  return (
    <div className="aui-composer-action-wrapper">
      <div className="aui-composer-actions-start">
        {ComposerAdd && <ComposerAdd />}
        {ComposerLeading && <ComposerLeading />}
      </div>
      <div className="aui-composer-actions-end">
        {ComposerTrailing && <ComposerTrailing />}
        <AuiIf condition={(s) => !s.thread.isRunning}>
          <ComposerPrimitive.Send asChild>
            <IconButton
              className="aui-composer-send"
              size="lg"
              round
              variant="solid"
              label={t("发送")}
              icon={<ArrowUp strokeWidth={1.75} />}
            />
          </ComposerPrimitive.Send>
        </AuiIf>
        <AuiIf condition={(s) => s.thread.isRunning}>
          <ComposerPrimitive.Cancel asChild>
            <IconButton
              className="aui-composer-cancel"
              size="lg"
              round
              variant="solid"
              label={t("停止 · Esc")}
              icon={<Square strokeWidth={1.75} />}
              // 停下来后这个按钮就被卸掉（换成发送键）：焦点先放回输入框，别掉到 <body> 上
              onClick={() => inputRef.current?.focus({ preventScroll: true })}
            />
          </ComposerPrimitive.Cancel>
        </AuiIf>
      </div>
    </div>
  );
};
