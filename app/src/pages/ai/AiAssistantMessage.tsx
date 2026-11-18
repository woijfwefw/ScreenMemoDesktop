/**
 * M3 Process：assistant 消息整条的渲染（Thread.tsx 的 AssistantMessage 插槽；不用 assistant-ui 的 groupPartByType 分组）。
 * 一条消息只有一个过程行：全部 tool-call + reasoning 收进 TurnProcess，工具之间插的文字变成步骤说明（不进正文）。
 * 顺序（D03 §2.1；fix2）：（压缩分隔线）→ TurnProcess（一句话 / 活标题、步骤列表）
 *       → TurnAnchor（.aim-anchor：没有时间带时原地展开的来源；平时不渲染）
 *       → TurnLiveReason（运行中、列表收起时活标题下最新一整句推理）
 *       → 正文（M4 的 AnswerText：最后一个步骤之后的文字，加上图片 / 文件 / data part；AI 写的 ```timeline-v1 时间带在正文里，
 *         画了时间带时来源在它那里展开）
 *       → 卡片（configure_mcp_server 的审批 / 结果卡）→ 错误卡 → AnswerFooter（来源 › / 复制 / 重答 / ⋯ / 追问）→（压缩分隔线）。
 * D03：body 外包 TurnStripProvider（时间带模型：它自己订阅工具 part 的签名、children 原样透传；这里不订阅整个 s.message，
 * 否则每个 token 都重渲染整条回答，F32）；ProcessControlContext 的 ref 是 { toggle, open }（来源说明行的链接用 open）。
 *
 * 契约（F 的键盘跳转依赖它）：根元素是 MessagePrimitive.Root，保留 data-slot="aui_assistant-message-root"、data-role="assistant"
 * 和 tabIndex={-1}（Ctrl Shift ↑ / ↓ 把焦点移到这个容器上）。焦点在它本身上时：Space 开合过程，S 看本轮来源（M4 的
 * useToggleAnswerSources：右栏开着跳到来源页，关着原地开合来源（有时间带在带那里，没有在正文上方），展开时焦点移到来源头的标题；这一轮没有来源、
 * 运行中 / 等确认时不响应，和页脚「来源 ›」同一个条件），
 * M（用到的记得的事）是 P1，P0 不做事。输入框 / 按钮里的按键不处理。
 */
import { useMemo, useRef, type ComponentProps, type FC, type KeyboardEvent } from "react";
import { MessagePrimitive, useAuiState } from "@assistant-ui/react";
import { useT } from "../../i18n";
import { ProcessControlContext, TurnProcess, type ProcessControl } from "./TurnProcess";
import { TurnStripProvider } from "./useTurnStrip";
import { TurnLiveReason } from "./LiveTitle";
import { TurnAnchor } from "./TurnAnchor";
import { AnswerText } from "./AnswerMarkdown";
import { FilePart } from "./FilePart";
import { AnswerFooter, isTurnBusy, useHasSources, useToggleAnswerSources } from "./AnswerFooter";
import { CompactionDivider, ErrorCard, useCompactionPosition } from "./MessageCards";
import { ApprovalCard } from "./ApprovalCard";
import { layoutMessageParts, partSignature } from "./toolPresenter";
import "./process.css";

type PartComponents = NonNullable<ComponentProps<typeof MessagePrimitive.PartByIndex>["components"]>;

/** 正文里渲染的 part（工具和推理归 TurnProcess；来源 part 归页脚）。
 *  AI SDK 的转换器把图片也转成 file part，所以只有文件条，没有单独的图片 part */
const BODY_COMPONENTS: PartComponents = {
  Text: AnswerText,
  File: FilePart,
  Reasoning: () => null,
  Source: () => null,
  tools: { Override: () => null },
};

/** 卡片：按工具名注册的 toolUI（AiToolUIs）优先，没注册时也用 ApprovalCard */
const CARD_COMPONENTS: PartComponents = { tools: { Fallback: ApprovalCard } };

/** 输入框 / 可编辑区里的按键不当快捷键（isContentEditable 对编辑区里的每个元素都是 true，不必再找 [contenteditable] 祖先） */
const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select") != null);

export const AiAssistantMessage: FC = () => {
  useT();
  const messageId = useAuiState((s) => String(s.message.id));
  const signature = useAuiState((s) => partSignature(s.message.parts));
  const { body, cards } = useMemo(() => layoutMessageParts(signature), [signature]);
  const divider = useCompactionPosition(messageId);
  const processControl = useRef<ProcessControl | null>(null);
  const toggleSources = useToggleAnswerSources();
  // 运行中 / 等确认（requires-action）：S 不响应（来源这时展不开，和 TurnAnchor、页脚同一个口径）
  const busy = useAuiState((s) => isTurnBusy(s.message.status?.type));
  // 这一轮没有来源（页脚不出「来源 ›」）：S 不响应，不展开一个空的来源区
  const hasSources = useHasSources(messageId);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 只在焦点就在回答容器本身上时（Ctrl Shift ↑ / ↓ 跳过来的）；里面的按钮、输入框照常
    if (event.target !== event.currentTarget || isEditable(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    if (event.key === " " || event.code === "Space") {
      if (!processControl.current) return;
      event.preventDefault();
      processControl.current.toggle();
      return;
    }
    if (!event.shiftKey && (event.key === "s" || event.key === "S") && !busy && hasSources) {
      // 同页脚「来源 N 张截图 · N 段动态 ›」：右栏开着 → 切到来源页并闪这一轮；关着 → 时间带那里原地开合来源，
      // 键盘打开的：焦点移到来源头的标题
      event.preventDefault();
      toggleSources(messageId, { focus: true });
    }
    // M：用到的记得的事（P1）
  };

  return (
    <MessagePrimitive.Root
      data-slot="aui_assistant-message-root"
      data-role="assistant"
      tabIndex={-1}
      className="aip-message"
      onKeyDown={onKeyDown}
    >
      {divider === "before" && <CompactionDivider />}
      <ProcessControlContext.Provider value={processControl}>
        {/* 时间带模型（D03）：Provider 自己订阅工具 part 的签名，children 原样透传，正文 token 流式时这里不重渲染。
            不按消息 id 加 key：运行中先是 assistant-ui 的占位消息（另一个 id），换成真消息时整块重挂会丢掉停止键上的焦点；
            按下标复用到别的消息时，覆盖数据按 turnId 认（useTimeCoverage 的 owner），不拿上一条的窗口先画 */}
        <TurnStripProvider>
          <div data-slot="aui_assistant-message-content" className="aip-message-body">
            <TurnProcess />
            <TurnAnchor />
            <TurnLiveReason />
            {body.length > 0 && (
              <div className="aip-answer">
                {body.map((index) => (
                  <MessagePrimitive.PartByIndex key={index} index={index} components={BODY_COMPONENTS} />
                ))}
              </div>
            )}
            {cards.map((index) => (
              <MessagePrimitive.PartByIndex key={`card-${index}`} index={index} components={CARD_COMPONENTS} />
            ))}
            <ErrorCard />
            <AnswerFooter />
          </div>
        </TurnStripProvider>
      </ProcessControlContext.Provider>
      {divider === "after" && <CompactionDivider />}
    </MessagePrimitive.Root>
  );
};
