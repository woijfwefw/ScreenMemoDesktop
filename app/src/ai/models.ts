/**
 * 拉取提供商的可用模型列表（填入 key/URL 后自动刷新，方便下拉选择）。
 *
 * 走 Tauri http 插件（无 CORS），三类协议：
 * - OpenAI 兼容（openai/deepseek/siliconflow/moonshot/ollama/custom）：GET {base}/models
 * - Anthropic：GET {base}/v1/models（x-api-key + anthropic-version）
 * - Gemini：GET {base}/models?key=…，过滤支持 generateContent 的条目
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { presetOf, type ProviderEntry } from "./provider";

const trimSlash = (s: string) => s.replace(/\/+$/, "");

export async function fetchModels(s: ProviderEntry): Promise<string[]> {
  const base = trimSlash(s.baseUrl.trim() || presetOf(s.provider).baseUrl);
  if (!base) throw new Error("请先填写 API 地址");
  const key = s.apiKey.trim();

  if (s.provider === "claude") {
    // base 形如 https://api.anthropic.com（不带 /v1）
    const url = `${base}${base.endsWith("/v1") ? "" : "/v1"}/models?limit=1000`;
    const res = await tauriFetch(url, {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { id: string }[] };
    return (json.data ?? []).map((m) => m.id);
  }

  if (s.provider === "gemini") {
    // base 形如 https://generativelanguage.googleapis.com/v1beta；key 走请求头，不进 URL
    const url = `${base}/models?pageSize=1000`;
    const res = await tauriFetch(url, { headers: { "x-goog-api-key": key } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      models?: { name: string; supportedGenerationMethods?: string[] }[];
    };
    return (json.models ?? [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent") ?? true)
      .map((m) => m.name.replace(/^models\//, ""));
  }

  // OpenAI 兼容；硅基流动带过滤参数只取聊天模型
  const query = s.provider === "siliconflow" ? "?type=text&sub_type=chat" : "";
  const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  const tryList = async (b: string) => {
    const res = await tauriFetch(`${b}/models${query}`, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { id: string }[] };
    return (json.data ?? []).map((m) => m.id);
  };
  try {
    return await tryList(base);
  } catch (e) {
    // 自定义网关可能填的是不带 /v1 的根地址，按惯例补 /v1 再试一次
    if (!/\/v\d+$/.test(base)) return tryList(`${base}/v1`);
    throw e;
  }
}

/** 轻排序：常用对话模型靠前（含 chat/instruct/最新代号的），嵌入/音频/图像类沉底。 */
export function sortModels(ids: string[]): string[] {
  const deprioritize = /embed|whisper|tts|audio|dall-e|image|rerank|moderation|vector/i;
  return [...new Set(ids)].sort((a, b) => {
    const da = deprioritize.test(a) ? 1 : 0;
    const db = deprioritize.test(b) ? 1 : 0;
    if (da !== db) return da - db;
    return a.localeCompare(b);
  });
}
