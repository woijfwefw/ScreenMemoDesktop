/**
 * M3 Process：assistant 消息整条的渲染（Thread.tsx 的 AssistantMessage 插槽；不用 assistant-ui 的 groupPartByType 分组）。
 * 一条消息只有一个过程行：全部 tool-call + reasoning 收进 TurnProcess，工具之间插的文字变成步骤说明（不进正文）。
 * 顺序：（压缩分隔线）→ TurnProcess → 正文（M4 的 AnswerText：最后一个步骤之后的文字，加上图片 / 文件 / data part）
 *       → 卡片（configure_mcp_server 的审批 / 结果卡）→ 错误卡 → AnswerFooter（M4）→（压缩分隔线）。
 *
 * 契约（F 的键盘跳转依赖它）：根元素是 MessagePrimitive.Root，保留 data-slot="aui_assistant-message-root"、data-role="assistant"
 * 和 tabIndex={-1}（Ctrl Shift ↑ / ↓ 把焦点移到这个容器上）。焦点在它本身上时：Space 开合过程，S 看本轮来源（M4 的
 * useToggleAnswerSources：右栏开着跳到来源页，关着开合来源条），M（用到的记得的事）是 P1，P0 不做事。输入框 / 按钮里的按键不处理。
 */
import { useMemo, useRef, type ComponentProps, type FC, type KeyboardEvent } from "react";
import { MessagePrimitive, useAuiState } from "@assistant-ui/react";
import { useT } from "../../i18n";
import { ProcessControlContext, TurnProcess } from "./TurnProcess";
import { AnswerText } from "./AnswerMarkdown";
import { FilePart } from "./FilePart";
import { AnswerFooter, useToggleAnswerSources } from "./AnswerFooter";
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

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']") != null);

export const AiAssistantMessage: FC = () => {
  useT();
  const messageId = useAuiState((s) => String(s.message.id));
  const signature = useAuiState((s) => partSignature(s.message.parts));
  const { body, cards } = useMemo(() => layoutMessageParts(signature), [signature]);
  const divider = useCompactionPosition(messageId);
  const processToggle = useRef<(() => void) | null>(null);
  const toggleSources = useToggleAnswerSources();
  const running = useAuiState((s) => s.message.status?.type === "running");

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 只在焦点就在回答容器本身上时（Ctrl Shift ↑ / ↓ 跳过来的）；里面的按钮、输入框照常
    if (event.target !== event.currentTarget || isEditable(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    if (event.key === " " || event.code === "Space") {
      if (!processToggle.current) return;
      event.preventDefault();
      processToggle.current();
      return;
    }
    if (!event.shiftKey && (event.key === "s" || event.key === "S") && !running) {
      // 同页脚「N 张截图 · N 段动态」：右栏开着 → 切到来源页并闪这一轮；关着 → 开合页脚下的来源条（M4）
      event.preventDefault();
      toggleSources(messageId);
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
      <ProcessControlContext.Provider value={processToggle}>
        <div data-slot="aui_assistant-message-content" className="aip-message-body">
          <TurnProcess />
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
      </ProcessControlContext.Provider>
      {divider === "after" && <CompactionDivider />}
    </MessagePrimitive.Root>
  );
};
