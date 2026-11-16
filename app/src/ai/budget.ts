/**
 * 上下文预算与自动压缩（对齐安卓 PromptBudget / AIContextBudgets / compactNow）。
 *
 * 安卓的三个关键决策，这里照搬：
 * 1. 无 tokenizer，统一按 **UTF-8 字节数 / 4** 估算（Codex 同款启发式）；
 * 2. 未知模型的上限回退 272000；超过上限的 **90%** 触发自动压缩；
 * 3. 中文场景估算普遍偏低，用 **安全系数 1.2** 收紧有效上限。
 */
import { invoke } from "../platform";
import { generateText } from "ai";
import { buildModel, resolveContext, type AiSettings } from "./provider";
import { buildCliModel, isCliProvider } from "./cliModel";
import { catalogPromptCap } from "./catalog";
import type { ProviderEntry } from "./provider";

/** 上游（列表 / CLI / models.dev）都没说上下文多大时的保守上限：通用值，不按模型名猜 */
const FALLBACK_CAP = 272_000;
/** 中文输入按字节/4 估算偏低，收紧有效窗口（安卓 CJK 默认值） */
const CJK_SAFETY = 1.2;
/** 超过上限这个比例就压缩（安卓 autoCompactTriggerTokens = cap × 0.9） */
const COMPACT_RATIO = 0.9;
/** 压缩后保留的未压缩尾部预算 */
const KEEP_TAIL_TOKENS = 6_000;
/** 摘要自身的 token 上限 */
const SUMMARY_TOKENS = 1_200;

/** UTF-8 字节数 / 4 —— 与安卓 PromptBudget 同一套启发式 */
export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 4);
}

export function capForModel(
  model: string,
  entry?: (Pick<ProviderEntry, "provider" | "baseUrl" | "name"> & Partial<Pick<ProviderEntry, "models">>) | null,
): number {
  // 上游列表明确声明了上下文长度（OpenRouter、Gemini 等）：以它为准
  const declared = entry?.models?.find((m) => m.id === model)?.caps?.contextTokens;
  if (declared && declared > 0) return Math.floor(declared / CJK_SAFETY);
  const catalogCap = model ? catalogPromptCap(model, entry) : undefined;
  if (catalogCap && catalogCap > 0) return Math.floor(catalogCap / CJK_SAFETY);
  return Math.floor(FALLBACK_CAP / CJK_SAFETY);
}

const messageText = (m: any): string =>
  (m.parts ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");

/** 对话历史进入下一轮时不只有正文：工具参数/结果与 reasoning 同样占上下文。 */
export function messageTokens(message: any): number {
  let total = 8;
  for (const part of message.parts ?? []) {
    if (part.type === "text" || part.type === "reasoning") {
      total += estimateTokens(String(part.text ?? ""));
      continue;
    }
    if (part.type === "file") {
      // 不按 base64 字符串长度误算视觉 token；按一张压缩后的输入图保守预留。
      total += typeof part.mediaType === "string" && part.mediaType.startsWith("image/") ? 1_000 : 24;
      continue;
    }
    if (typeof part.type === "string" && part.type.startsWith("tool-")) {
      const serialized = JSON.stringify({ input: part.input ?? null, output: part.output ?? null }).replace(
        /data:[^;]+;base64,[A-Za-z0-9+/=]+/g,
        "[image-data]",
      );
      total += estimateTokens(serialized);
    }
  }
  return total;
}

export function messagesTokens(messages: any[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}

/** 是否需要压缩 */
export function needsCompaction(
  messages: any[],
  model: string,
  entry?: (Pick<ProviderEntry, "provider" | "baseUrl" | "name"> & Partial<Pick<ProviderEntry, "models">>) | null,
): boolean {
  return messagesTokens(messages) > capForModel(model, entry) * COMPACT_RATIO;
}

const COMPACT_SYSTEM = [
  "你是对话压缩器。把给定的历史对话压缩成一份简洁摘要，供后续对话继续使用。",
  "严格要求：只用输入里出现过的信息，不得编造；保留用户偏好、约束、已做决定、进行中的任务、关键结论；",
  "保留形如 [frame: 数字] 的证据引用原样不动；输出纯 Markdown，不要代码块围栏。",
].join("\n");

/**
 * 压缩历史：把靠前的消息合成摘要，只保留尾部若干条。
 * 返回压缩后的消息数组（首条是摘要），失败时原样返回。
 */
export async function compactMessages(
  settings: AiSettings,
  messages: any[],
  conversationId: number | null,
  appName: (id: string | null) => string,
  prevSummary?: string | null,
): Promise<{ messages: any[]; summary: string } | null> {
  const ctx = resolveContext(settings, "chat");
  if (!ctx) return null;

  // 从尾部往前累加到 KEEP_TAIL_TOKENS，之前的都参与压缩
  let tail = 0;
  let keepFrom = messages.length;
  while (keepFrom > 0) {
    const t = messageTokens(messages[keepFrom - 1]);
    if (tail + t > KEEP_TAIL_TOKENS) break;
    tail += t;
    keepFrom -= 1;
  }
  // 至少留 2 条，至少压 2 条，否则没意义
  keepFrom = Math.min(Math.max(keepFrom, 2), Math.max(messages.length - 2, 2));
  const older = messages.slice(0, keepFrom);
  if (older.length === 0) return null;

  const transcript = older
    .map((m) => `${m.role === "user" ? "用户" : "助手"}：${messageText(m)}`)
    .join("\n\n");
  const prompt = [
    prevSummary ? `已有摘要：\n<<<\n${prevSummary}\n>>>` : "",
    "新增对话：",
    transcript,
    "",
    `只输出更新后的摘要本身（不超过约 ${SUMMARY_TOKENS} tokens）。`,
  ]
    .filter(Boolean)
    .join("\n");

  // CLI 不当屏幕记忆助手用：压缩提示不是用户的问题，不拿它去检索屏幕记忆，也不加「只依据片段回答」这类前言
  const model = isCliProvider(ctx.entry.provider)
    ? buildCliModel(ctx.entry, ctx.model, appName, undefined, { memory: false })
    : buildModel(ctx.entry, ctx.model);

  const { text } = await generateText({
    model,
    system: COMPACT_SYSTEM,
    prompt,
  });
  const summary = text.trim();
  if (!summary) return null;

  if (conversationId != null) {
    await invoke("save_conversation_summary", {
      conversationId,
      summary,
      summaryTokens: estimateTokens(summary),
    }).catch(() => {});
  }

  const summaryMsg = {
    id: `sum_${Date.now().toString(36)}`,
    role: "assistant",
    parts: [{ type: "text", text: `【此前对话摘要】\n${summary}` }],
  };
  return { messages: [summaryMsg, ...messages.slice(keepFrom)], summary };
}
