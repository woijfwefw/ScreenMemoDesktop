/**
 * 地址规整：列表、测试、真实调用三处共用同一个 base（apiBase），不再出现「列表能拉、对话 404」。
 *
 * - cleanBase：API 地址输入框失焦时调用，去掉误粘进来的端点后缀、查询串和尾斜杠。
 * - apiBase：Anthropic 协议没有版本段时补 /v1（AI SDK 只认官方域名）；
 *   OpenAI 风格协议**运行时不补** /v1 —— 现有能用的网关不能因为升级坏掉。根地址的问题在编辑时修（见 modelList 的 /v1 重试）。
 */
import { presetOf, protocolOf } from "./presets";

type EndpointEntry = { provider: string; protocol?: string; baseUrl: string };

const SUFFIX = /\/(?:chat\/completions|completions|responses|messages|models)$/i;

export function cleanBase(url: string): string {
  let s = (url ?? "").trim();
  if (!s) return "";
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
  // 粘贴的完整端点：…/v1/chat/completions → …/v1；去一次后缀后可能又露出尾斜杠
  for (let i = 0; i < 2 && SUFFIX.test(s); i += 1) s = s.replace(SUFFIX, "").replace(/\/+$/, "");
  return s;
}

/** URL 的 host（含端口）；解析不了返回空串 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** 路径里任何位置有 /v1、/v4、/v1beta 这类版本段 */
export function hasVersionSegment(pathOrUrl: string): boolean {
  const path = /^https?:\/\//i.test(pathOrUrl) ? pathOf(pathOrUrl) : pathOrUrl;
  return /\/v\d+[a-z0-9]*(?=\/|$)/i.test(path);
}

/** 本机回环地址 */
export function isLocalHost(host: string): boolean {
  const h = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0" || /^127\./.test(h);
}

/** 局域网 / 回环（明文 HTTP 不提示风险的范围） */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return (
    isLocalHost(host) ||
    h.endsWith(".local") ||
    h.endsWith(".lan") ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^f[cd][0-9a-f]{2}:/.test(h)
  );
}

export const isHttpUrl = (url: string) => /^https?:\/\/[^/\s]+/i.test(url.trim());

/** 列表、测试、调用共用的 base（不带尾斜杠） */
export function apiBase(entry: EndpointEntry): string {
  const protocol = protocolOf(entry);
  if (protocol === "cli") return "";
  const base = cleanBase(entry.baseUrl) || cleanBase(presetOf(entry.provider).baseUrl);
  if (!base) return "";
  if (protocol === "anthropic") return /\/v\d+$/i.test(pathOf(base)) ? base : `${base}/v1`;
  return base;
}

/** OpenAI 官方域名才走 Responses API；其他宿主（网关、mock、中转）走 Chat Completions */
export const usesResponsesApi = (entry: EndpointEntry) =>
  protocolOf(entry) === "openai" && hostOf(apiBase(entry)) === "api.openai.com";

export type EndpointHint = { method: "GET" | "POST"; url: string; short: string };

/** 只留 base 的最后两段路径 + 端点，完整地址放 title */
function shorten(base: string, endpoint: string): string {
  const segments = pathOf(base).split("/").filter(Boolean).slice(-2);
  return `…/${[...segments, endpoint.replace(/^\//, "")].join("/")}`;
}

/** 「实际请求」那一行 */
export function endpointHints(entry: EndpointEntry): { chat: EndpointHint; list: EndpointHint } | null {
  const protocol = protocolOf(entry);
  const base = apiBase(entry);
  if (protocol === "cli" || !base) return null;
  const chatPath =
    protocol === "anthropic"
      ? "/messages"
      : protocol === "google"
        ? "/models/{model}:generateContent"
        : usesResponsesApi(entry)
          ? "/responses"
          : "/chat/completions";
  return {
    chat: { method: "POST", url: base + chatPath, short: shorten(base, chatPath) },
    list: { method: "GET", url: `${base}/models`, short: shorten(base, "/models") },
  };
}
