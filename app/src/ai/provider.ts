/**
 * AI 模型服务装配（Vercel AI SDK 多协议 + 桌面宿主 HTTP）。
 *
 * 服务（ProviderEntry）按协议走四条路：OpenAI（官方域名用 Responses API，其余 Chat Completions）、
 * OpenAI 兼容、Anthropic、Google；本机 CLI 由调用方分流到 cliModel / cliSegments。
 * 列表、测试、调用三处共用 endpoint.apiBase，地址规则只有一份。
 * 所有请求由桌面宿主发出，不受页面 CORS 限制，密钥不经过任何中转服务。
 */
import { fetch as desktopFetch } from "../desktop-http";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ImageModel, LanguageModel } from "ai";
import { isCliProviderType, presetOf, protocolOf, type AiProtocol } from "./presets";
import { apiBase, hostOf } from "./endpoint";
import { withToolImages } from "./toolImages";

export { isCliProviderType, presetOf, protocolOf };
export type { AiProtocol };

export type ModelKind = "chat" | "image" | "embedding" | "audio" | "rerank" | "moderation" | "other";

/** 上游 /models 明确声明的能力（不按名字猜） */
export type ModelCaps = {
  kind?: ModelKind;
  vision?: boolean;
  imageOut?: boolean;
  toolCall?: boolean;
  reasoning?: boolean;
  contextTokens?: number;
};

export type SavedModel = {
  /** 去空白，1..200 字，同一服务内唯一 */
  id: string;
  /** 手动添加（拉取模型时保留） */
  manual?: true;
  /** 上游曾经列出、最近一次不再列出，因为被用着或改过能力才留下 */
  missing?: true;
  /** 只存上游声明；models.dev 的数据不落盘 */
  caps?: ModelCaps;
  /** 用户手动标记「能看图 / 不能看图」 */
  override?: { vision?: boolean };
};

/** 一个已连接的模型服务（对齐安卓 ai_providers） */
export type ProviderEntry = {
  id: string;
  name: string;
  provider: string;
  apiKey: string;
  /** API 地址；CLI 类型存可执行文件路径 */
  baseUrl: string;
  /** 本地 CLI 的推理档位（取值来自 CLI 自己报告的档位，见 cliInfo.effortChoices）；空 = 跟随 CLI 自身配置 */
  effort?: string;
  /** 只对 provider === "custom" 有意义；缺省 = openai-compatible */
  protocol?: "openai-compatible" | "anthropic";
  /** 缺省 = 从没获取过（旧文件） */
  models?: SavedModel[];
  /** 最近一次成功获取列表的时间（ms） */
  modelsAt?: number;
  /** /models 回 404/405：不自动获取，等用户点「拉取模型」 */
  noList?: true;
};

/** 某个用途绑定的服务与模型（对齐安卓 ai_contexts）。 */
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
  /** 新版主进程读写时为 2；缺省说明主进程还是旧版（新字段存不下来） */
  version?: number;
};

export type Purpose = "chat" | "segments" | "images";

export const emptySettings = (): AiSettings => ({ providers: [], contexts: {}, promptAddons: {} });

export type ResolvedContext = {
  entry: ProviderEntry;
  model: string;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  /** 动态归纳跟随对话的模型 */
  followsChat?: true;
};

/**
 * 动态归纳「跟随对话」：没有单独选模型，且没指向别的服务。
 * 本机 CLI 例外：模型 "" 是明确选了「跟随 CLI 配置」那一行（和对话用同一个 CLI 也不算跟随对话）。
 */
export function followsChat(s: AiSettings): boolean {
  const seg = s.contexts?.segments;
  if (seg?.model?.trim()) return false;
  if (!seg?.providerId) return true;
  if (seg.providerId !== s.contexts?.chat?.providerId) return false;
  const entry = s.providers.find((p) => p.id === seg.providerId);
  return !entry || protocolOf(entry) !== "cli";
}

/** 解析某用途生效的（服务, 模型）。 */
export function resolveContext(s: AiSettings, ctx: Purpose): ResolvedContext | null {
  if (ctx === "segments" && followsChat(s)) {
    const r = resolveContext(s, "chat");
    return r && { ...r, followsChat: true };
  }
  const sel = s.contexts?.[ctx];
  // 用途从没写过：对话沿用旧版的「第一个服务」；图片生成必须明确选择
  const entry = sel
    ? s.providers.find((p) => p.id === sel.providerId)
    : ctx === "images"
      ? undefined
      : s.providers[0];
  if (!entry) return null;
  return {
    entry,
    model: sel?.model?.trim() ?? "",
    inputPricePerMillion: sel?.inputPricePerMillion ?? undefined,
    outputPricePerMillion: sel?.outputPricePerMillion ?? undefined,
  };
}

export function entryReady(entry: ProviderEntry): boolean {
  // CLI：baseUrl 存的是可执行文件路径，必须有
  if (isCliProviderType(entry.provider)) return !!entry.baseUrl.trim();
  const preset = presetOf(entry.provider);
  return !!apiBase(entry) && (!!preset.keyOptional || !!entry.apiKey.trim());
}

/** 支持图片生成接口的协议 */
export const supportsImages = (entry: ProviderEntry) => {
  const p = protocolOf(entry);
  return p === "openai" || p === "openai-compatible";
};

export function isContextConfigured(s: AiSettings, ctx: Purpose): boolean {
  const r = resolveContext(s, ctx);
  if (!r || !entryReady(r.entry)) return false;
  if (ctx === "images") return !!s.contexts?.images?.providerId && supportsImages(r.entry) && !!r.model;
  // CLI 可不指定模型（用其默认）；API 服务必须选模型
  return protocolOf(r.entry) === "cli" || !!r.model;
}

/** 兼容旧调用：整体可用 = 对话上下文可用。 */
export function isConfigured(s: AiSettings): boolean {
  return isContextConfigured(s, "chat");
}

/**
 * 这个服务走不走 Chat Completions：OpenAI 官方域名以外的 OpenAI 协议、全部 OpenAI 兼容服务。
 * 它们的 tool 消息只能是文字，工具结果里的截图要另放（toolImages.ts）
 */
export function usesChatCompletions(entry: ProviderEntry): boolean {
  const protocol = protocolOf(entry);
  if (protocol === "openai") return hostOf(apiBase(entry)) !== "api.openai.com";
  return protocol === "openai-compatible";
}

/**
 * 按服务配置构建一个 LanguageModel。
 * Chat Completions 协议套上 toolImages 中间件：工具结果里的截图改放进紧跟的 user 消息，不再被序列化成 tool 消息里的 base64 文字
 */
export function buildModel(entry: ProviderEntry, modelId: string): LanguageModel {
  const baseURL = apiBase(entry);
  const apiKey = entry.apiKey.trim() || undefined;
  const fetch = desktopFetch;

  switch (protocolOf(entry)) {
    case "openai": {
      const p = createOpenAI({ apiKey, baseURL: baseURL || undefined, fetch });
      // 只有 OpenAI 官方域名走 Responses API；网关 / 中转大多只实现了 Chat Completions
      return usesChatCompletions(entry) ? withToolImages(p.chat(modelId)) : p(modelId);
    }
    case "anthropic":
      return createAnthropic({ apiKey, baseURL: baseURL || undefined, fetch })(modelId);
    case "google":
      return createGoogleGenerativeAI({ apiKey, baseURL: baseURL || undefined, fetch })(modelId);
    case "cli":
      throw new Error("本机 CLI 不走 HTTP 模型接口");
    default:
      return withToolImages(
        createOpenAICompatible({
          // agent.ts 按 entry.provider 给 providerOptions 起键名，这里必须一致
          name: entry.provider,
          apiKey,
          baseURL: baseURL || "http://127.0.0.1:11434/v1",
          fetch,
          includeUsage: true,
        })(modelId),
      );
  }
}

/** 图片生成模型。只有 OpenAI 与 OpenAI 兼容协议有图片接口。 */
export function buildImageModel(entry: ProviderEntry, modelId: string): ImageModel {
  const baseURL = apiBase(entry);
  const apiKey = entry.apiKey.trim() || undefined;
  const fetch = desktopFetch;
  if (!modelId.trim()) throw new Error("尚未选择图片生成模型");
  const protocol = protocolOf(entry);
  if (protocol === "openai") {
    return createOpenAI({ apiKey, baseURL: baseURL || undefined, fetch }).imageModel(modelId as any);
  }
  if (protocol !== "openai-compatible") {
    throw new Error(`${entry.name || presetOf(entry.provider).name} 不支持图片生成接口`);
  }
  return createOpenAICompatible({
    name: entry.provider,
    apiKey,
    baseURL: baseURL || "http://127.0.0.1:11434/v1",
    fetch,
    includeUsage: true,
  }).imageModel(modelId);
}

/** 对话 transport 只依赖这些字段：模型列表 / 健康状态变化不该让它重建 */
export const runtimeKey = (s: AiSettings) =>
  JSON.stringify({
    c: s.contexts,
    a: s.promptAddons,
    p: s.providers.map(({ id, name, provider, apiKey, baseUrl, effort, protocol }) => [id, name, provider, apiKey, baseUrl, effort, protocol]),
  });
