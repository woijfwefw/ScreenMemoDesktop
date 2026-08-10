/**
 * 上下文预算与自动压缩（对齐安卓 PromptBudget / AIContextBudgets / compactNow）。
 *
 * 安卓的三个关键决策，这里照搬：
 * 1. 无 tokenizer，统一按 **UTF-8 字节数 / 4** 估算（Codex 同款启发式）；
 * 2. 未知模型的上限回退 272000；超过上限的 **90%** 触发自动压缩；
 * 3. 中文场景估算普遍偏低，用 **安全系数 1.2** 收紧有效上限。
 */
import { invoke } from "@tauri-apps/api/core";
import { generateText } from "ai";
import { buildModel, resolveContext, type AiSettings } from "./provider";
import { buildCliModel, isCliProvider } from "./cliModel";

/** 常见模型的上下文上限（token）；匹配不到走 FALLBACK_CAP */
const MODEL_CAPS: [RegExp, number][] = [
  [/gpt-5|gpt-4\.1|o[34]/i, 272_000],
  [/claude/i, 200_000],
  [/gemini-2\.5|gemini-1\.5/i, 1_000_000],
  [/deepseek/i, 128_000],
  [/qwen|glm|kimi|moonshot/i, 128_000],
];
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

export function capForModel(model: string): number {
  const hit = MODEL_CAPS.find(([re]) => re.test(model));
  return Math.floor((hit?.[1] ?? FALLBACK_CAP) / CJK_SAFETY);
}

const messageText = (m: any): string =>
  (m.parts ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");

export function messagesTokens(messages: any[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(messageText(m)) + 8, 0);
}

/** 是否需要压缩 */
export function needsCompaction(messages: any[], model: string): boolean {
  return messagesTokens(messages) > capForModel(model) * COMPACT_RATIO;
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
    const t = estimateTokens(messageText(messages[keepFrom - 1])) + 8;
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

  const model = isCliProvider(ctx.entry.provider)
    ? buildCliModel(ctx.entry, ctx.model, appName)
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
