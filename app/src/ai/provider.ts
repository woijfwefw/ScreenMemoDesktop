/**
 * AI 提供商装配（Vercel AI SDK 多提供商 + Tauri http 插件 fetch）。
 *
 * 对齐安卓端 ai_providers 的类型集（openai / claude / gemini / custom，OpenAI 兼容优先），
 * 再补桌面常用的 OpenAI 兼容预设。所有请求走 Tauri 的 Rust http 栈，
 * WebView 的 CORS 限制不存在，密钥也不经过任何中转服务。
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ImageModel, LanguageModel } from "ai";

/** 命名的提供商配置（对齐安卓 ai_providers） */
export type ProviderEntry = {
  id: string;
  name: string;
  provider: string;
  apiKey: string;
  baseUrl: string;
  /** 本地 CLI 的推理档位（low/medium/high/xhigh/max）；空 = 跟随 CLI 自身配置 */
  effort?: string;
};

/** CLI 推理档位选项（claude --effort / codex model_reasoning_effort 共用） */
export const EFFORT_OPTIONS = [
  { value: "", label: "跟随 CLI 配置" },
  { value: "low", label: "低（最快）" },
  { value: "medium", label: "中（推荐）" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
  { value: "max", label: "最高（部分模型不支持）" },
];

/** 某个用途绑定的提供商与模型（对齐安卓 ai_contexts）。 */
export type ContextSel = {
  providerId: string;
  model: string;
  /** 可选的本地费用估算单价；API/CLI 返回真实金额时优先使用真实值。 */
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
};

export type AiSettings = {
  providers: ProviderEntry[];
  contexts: Record<string, ContextSel>;
  /** 追加到内置模板后的短说明（与安卓 Prompt Manager 的 addon 语义一致）。 */
  promptAddons?: Record<string, string>;
};

export const emptySettings = (): AiSettings => ({ providers: [], contexts: {}, promptAddons: {} });

/** 解析某用途生效的（提供商, 模型）；providerId 失配时回退第一个提供商。 */
export function resolveContext(
  s: AiSettings,
  ctx: "chat" | "segments" | "images",
): {
  entry: ProviderEntry;
  model: string;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
} | null {
  const sel = s.contexts[ctx];
  const entry = s.providers.find((p) => p.id === sel?.providerId) ?? s.providers[0];
  if (!entry) return null;
  // segments 未单独选模型时跟随 chat
  const inherited = ctx === "segments" && !sel?.model?.trim() ? s.contexts["chat"] : undefined;
  const model = sel?.model?.trim() || inherited?.model?.trim() || "";
  return {
    entry,
    model,
    inputPricePerMillion: sel?.inputPricePerMillion ?? inherited?.inputPricePerMillion,
    outputPricePerMillion: sel?.outputPricePerMillion ?? inherited?.outputPricePerMillion,
  };
}

export function entryReady(entry: ProviderEntry): boolean {
  // CLI 提供商：baseUrl 存的是可执行文件路径，必须有
  if (isCliProviderType(entry.provider)) return !!entry.baseUrl.trim();
  const preset = presetOf(entry.provider);
  if (preset.needsKey && !entry.apiKey.trim()) return false;
  return !!(entry.baseUrl.trim() || preset.baseUrl);
}

export function isContextConfigured(s: AiSettings, ctx: "chat" | "segments" | "images"): boolean {
  const r = resolveContext(s, ctx);
  if (!r || !entryReady(r.entry)) return false;
  // CLI 可不指定模型（用其默认）；API 提供商必须选模型
  return isCliProviderType(r.entry.provider) || !!r.model;
}

export type ProviderPreset = {
  id: string;
  label: string;
  /** 预填 baseURL；空串表示必须由用户填写 */
  baseUrl: string;
  /** 输入框里的模型建议（可自由填写其他） */
  models: string[];
  needsKey: boolean;
};

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-5.1", "gpt-5-mini", "gpt-4.1-mini"],
    needsKey: true,
  },
  {
    id: "claude",
    label: "Anthropic Claude",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"],
    needsKey: true,
  },
  {
    id: "gemini",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
    needsKey: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner"],
    needsKey: true,
  },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: ["Qwen/Qwen3-VL-30B-A3B-Instruct", "zai-org/GLM-4.6", "Qwen/Qwen3-30B-A3B-Instruct-2507"],
    needsKey: true,
  },
  {
    id: "moonshot",
    label: "月之暗面 Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k2-turbo-preview", "moonshot-v1-32k-vision-preview"],
    needsKey: true,
  },
  {
    id: "ollama",
    label: "Ollama（本地）",
    baseUrl: "http://localhost:11434/v1",
    models: ["qwen3-vl", "llama3.3", "gemma3"],
    needsKey: false,
  },
  {
    id: "custom",
    label: "自定义（OpenAI 兼容）",
    baseUrl: "",
    models: [],
    needsKey: true,
  },
  // 本地 CLI：不需要 Key（复用 CLI 自身登录），baseUrl 字段复用为可执行文件路径
  {
    id: "claude-cli",
    label: "本地 Claude Code CLI",
    baseUrl: "",
    models: ["sonnet", "opus", "haiku"],
    needsKey: false,
  },
  {
    id: "codex-cli",
    label: "本地 Codex CLI",
    baseUrl: "",
    models: ["gpt-5.4-codex", "gpt-5.4"],
    needsKey: false,
  },
];

/** 本地 CLI 类型的提供商（走子进程而非 HTTP） */
export const isCliProviderType = (id: string) => id === "claude-cli" || id === "codex-cli";

export const presetOf = (id: string): ProviderPreset =>
  PROVIDER_PRESETS.find((p) => p.id === id) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

/** 兼容旧调用：整体可用 = 对话上下文可用。 */
export function isConfigured(s: AiSettings): boolean {
  return isContextConfigured(s, "chat");
}

/** 按提供商配置构建一个 LanguageModel。 */
export function buildModel(entry: ProviderEntry, modelId: string): LanguageModel {
  const baseURL = (entry.baseUrl.trim() || presetOf(entry.provider).baseUrl) || undefined;
  const apiKey = entry.apiKey.trim() || undefined;
  const fetch = tauriFetch as typeof globalThis.fetch;

  switch (entry.provider) {
    case "openai":
      return createOpenAI({ apiKey, baseURL, fetch })(modelId);
    case "claude":
      return createAnthropic({ apiKey, baseURL, fetch })(modelId);
    case "gemini":
      return createGoogleGenerativeAI({ apiKey, baseURL, fetch })(modelId);
    default:
      // deepseek / siliconflow / moonshot / ollama / custom：统一走 OpenAI 兼容协议
      return createOpenAICompatible({
        name: entry.provider,
        apiKey,
        // ollama 本地不需要 key，但兼容层要求 baseURL 一定存在
        baseURL: baseURL ?? "http://localhost:11434/v1",
        fetch,
        includeUsage: true,
      })(modelId);
  }
}

/** 图片生成模型。OpenAI 与 OpenAI-compatible 走 AI SDK 的 imageModel 接口。 */
export function buildImageModel(entry: ProviderEntry, modelId: string): ImageModel {
  const baseURL = (entry.baseUrl.trim() || presetOf(entry.provider).baseUrl) || undefined;
  const apiKey = entry.apiKey.trim() || undefined;
  const fetch = tauriFetch as typeof globalThis.fetch;
  if (!modelId.trim()) throw new Error("尚未配置图片生成模型");

  if (entry.provider === "openai") {
    return createOpenAI({ apiKey, baseURL, fetch }).imageModel(modelId as any);
  }
  if (entry.provider === "claude" || entry.provider === "gemini" || isCliProviderType(entry.provider)) {
    throw new Error(`${presetOf(entry.provider).label} 当前配置不支持图片生成接口`);
  }
  return createOpenAICompatible({
    name: entry.provider,
    apiKey,
    baseURL: baseURL ?? "http://localhost:11434/v1",
    fetch,
    includeUsage: true,
  }).imageModel(modelId);
}
