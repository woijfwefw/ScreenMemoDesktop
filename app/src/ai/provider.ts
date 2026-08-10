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
import type { LanguageModel } from "ai";

export type AiSettings = {
  provider: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  /** 动态归纳用的视觉模型；空 = 跟随 model（对齐安卓 ai_contexts 设计） */
  segmentsModel: string;
};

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
];

export const presetOf = (id: string): ProviderPreset =>
  PROVIDER_PRESETS.find((p) => p.id === id) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

export function isConfigured(s: AiSettings): boolean {
  if (!s.model.trim()) return false;
  const preset = presetOf(s.provider);
  if (preset.needsKey && !s.apiKey.trim()) return false;
  if (!(s.baseUrl.trim() || preset.baseUrl)) return false;
  return true;
}

/** 按设置构建一个 LanguageModel；modelOverride 用于动态归纳等独立上下文。 */
export function buildModel(s: AiSettings, modelOverride?: string): LanguageModel {
  const modelId = (modelOverride ?? s.model).trim();
  const baseURL = (s.baseUrl.trim() || presetOf(s.provider).baseUrl) || undefined;
  const apiKey = s.apiKey.trim() || undefined;
  const fetch = tauriFetch as typeof globalThis.fetch;

  switch (s.provider) {
    case "openai":
      return createOpenAI({ apiKey, baseURL, fetch })(modelId);
    case "claude":
      return createAnthropic({ apiKey, baseURL, fetch })(modelId);
    case "gemini":
      return createGoogleGenerativeAI({ apiKey, baseURL, fetch })(modelId);
    default:
      // deepseek / siliconflow / moonshot / ollama / custom：统一走 OpenAI 兼容协议
      return createOpenAICompatible({
        name: s.provider,
        apiKey,
        // ollama 本地不需要 key，但兼容层要求 baseURL 一定存在
        baseURL: baseURL ?? "http://localhost:11434/v1",
        fetch,
        includeUsage: true,
      })(modelId);
  }
}
