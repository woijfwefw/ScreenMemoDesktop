/**
 * 上游错误 → 一句看得懂的话。
 *
 * 每条消息都带 HTTP 状态和 host；上游原文（掩码后）单独放在 upstream，界面用引用块展示。
 * 标题是中文模板（{status} / {host} / {model} 占位），界面层用 tf() 翻译 —— 本文件不引 i18n，方便在 node 里单测。
 */
import { hostOf } from "./endpoint";

export type ErrorKind =
  | "auth"
  | "payment"
  | "noList"
  | "rateLimit"
  | "server"
  | "http"
  | "notJson"
  | "paging"
  | "empty"
  | "timeout"
  | "refused"
  | "dns"
  | "tls"
  | "proxy"
  | "network"
  | "canceled"
  | "invalidUrl"
  | "needsV1"
  | "modelMissing"
  | "chatMissing"
  | "badRequest"
  /** 本机 CLI 没给出模型列表（upstream 是 CLI 的原话） */
  | "cli"
  /** 本机 CLI 拉取失败，先显示它的本机缓存 */
  | "cliFallback"
  /** 本机 CLI 拉取失败，先显示上次拉到的列表 */
  | "cliStale";

export type Tone = "danger" | "warn" | "none";

export type ProviderError = {
  kind: ErrorKind;
  status?: number;
  /** 上游原文（已掩码、≤200 字） */
  upstream?: string;
  method: string;
  url: string;
  host: string;
  ms: number;
  at: number;
  /** 本机服务（连接被拒绝时说「未启动」） */
  local?: boolean;
  /** 测试连接时用到的模型 */
  model?: string;
};
export type ModelListError = ProviderError;

/** 抛给调用方的错误对象：message 是中文标题，info 是结构化信息 */
export class ProviderFailure extends Error {
  info: ProviderError;
  constructor(info: ProviderError) {
    super(formatZh(errorTitle(info)));
    this.name = "ProviderFailure";
    this.info = info;
  }
}

/* ---------------- 上游消息 ---------------- */

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function fromJson(json: any): string | undefined {
  if (!json || typeof json !== "object") return undefined;
  const nested = Array.isArray(json) ? json[0] : json;
  if (!nested || typeof nested !== "object") return undefined;
  const detail = nested.detail;
  return (
    str(nested.error?.message) ??
    str(nested.error) ??
    str(nested.message) ??
    str(detail) ??
    (Array.isArray(detail) ? str(detail[0]?.msg) : undefined) ??
    str(nested.errors?.[0]?.message)
  );
}

/** 从响应体里挑出人话：JSON 走固定路径，其余去标签、压空白、截 200 字 */
export function readUpstreamMessage(body: string | undefined | null): string | undefined {
  const text = (body ?? "").trim();
  if (!text) return undefined;
  try {
    const hit = fromJson(JSON.parse(text));
    if (hit) return hit.slice(0, 300);
  } catch {
    /* 不是 JSON */
  }
  const plain = text
    .replace(/<(head|script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain ? plain.slice(0, 200) : undefined;
}

const last4 = (s: string) => s.slice(-4);

/** 把密钥换成 ****末四位：先换这个服务自己的密钥，再兜底常见前缀 */
export function maskSecrets(text: string, key?: string): string {
  let out = text;
  const k = key?.trim();
  if (k && k.length >= 6) out = out.split(k).join(`****${last4(k)}`);
  return out.replace(/\b(sk|gw|pk)-[A-Za-z0-9_-]{6,}/g, (m, prefix: string) => `${prefix}-****${last4(m)}`);
}

/* ---------------- 分类 ---------------- */

const AUTH_400 = /api[_ ]?key|API_KEY_INVALID|invalid.*key/i;

/** HTTP 非 2xx → 种类（列表接口的语义；测试连接另有覆盖，见 describeSdkError） */
export function kindForStatus(status: number, body?: string): ErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 400 && body && AUTH_400.test(body)) return "auth";
  if (status === 402) return "payment";
  if (status === 404 || status === 405) return "noList";
  if (status === 429) return "rateLimit";
  if (status >= 500) return "server";
  return "http";
}

const IPC_PREFIX = /Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/;

/** 抛出来的网络错误（含 Electron IPC 包装）→ 种类 */
export function kindForThrown(error: unknown): ErrorKind {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = raw.replace(IPC_PREFIX, "");
  const code = message.match(/net::(ERR_[A-Z_]+)/)?.[1] ?? message.match(/\b(ERR_[A-Z_]+)\b/)?.[1] ?? "";
  if (code === "ERR_CONNECTION_REFUSED") return "refused";
  if (code === "ERR_NAME_NOT_RESOLVED" || code === "ERR_NAME_RESOLUTION_FAILED") return "dns";
  if (/^ERR_(CERT|SSL)_/.test(code)) return "tls";
  if (/^ERR_(PROXY|TUNNEL)_/.test(code)) return "proxy";
  if (/Invalid URL|需要 HTTP 或 HTTPS|Failed to parse URL/i.test(message)) return "invalidUrl";
  return "network";
}

export function describeHttpError(
  status: number,
  body: string | undefined,
  ctx: { method: string; url: string; ms: number; key?: string; local?: boolean; at?: number },
): ProviderError {
  const upstream = readUpstreamMessage(body);
  return {
    kind: kindForStatus(status, body),
    status,
    upstream: upstream ? maskSecrets(upstream, ctx.key) : undefined,
    method: ctx.method,
    url: ctx.url,
    host: hostOf(ctx.url),
    ms: ctx.ms,
    at: ctx.at ?? Date.now(),
    local: ctx.local,
  };
}

export function describeNetError(
  error: unknown,
  ctx: { method: string; url: string; ms: number; key?: string; local?: boolean; at?: number; timedOut?: boolean; canceled?: boolean },
): ProviderError {
  const kind: ErrorKind = ctx.canceled ? "canceled" : ctx.timedOut ? "timeout" : kindForThrown(error);
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const detail = raw.replace(IPC_PREFIX, "").trim();
  return {
    kind,
    method: ctx.method,
    url: ctx.url,
    host: hostOf(ctx.url),
    ms: ctx.ms,
    at: ctx.at ?? Date.now(),
    local: ctx.local,
    upstream: kind === "network" && detail ? maskSecrets(detail.slice(0, 200), ctx.key) : undefined,
  };
}

/**
 * AI SDK 抛出的错误（APICallError 等）→ ProviderError。按鸭子类型取 statusCode / responseBody / url，
 * 然后复用列表的分类，再加测试连接特有的三条覆盖（404 的两种、400）。
 */
export function describeSdkError(
  error: unknown,
  ctx: { model: string; url: string; ms: number; key?: string; local?: boolean; timedOut?: boolean; canceled?: boolean },
): ProviderError {
  const e = error as any;
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  const url = typeof e?.url === "string" && e.url ? e.url : ctx.url;
  if (status == null) {
    const info = describeNetError(error, {
      method: "POST",
      url,
      ms: ctx.ms,
      key: ctx.key,
      local: ctx.local,
      timedOut: ctx.timedOut,
      canceled: ctx.canceled && !ctx.timedOut,
    });
    // 不是网络层的错误（比如上游回了无法解析的内容）：归到「请求失败」并保留 SDK 的原话
    if (info.kind === "network" && !/net::|fetch|network|ECONN|socket|ERR_/i.test(String(e?.message ?? ""))) {
      info.kind = "http";
      if (typeof e?.message === "string" && e.message) info.upstream = maskSecrets(e.message.slice(0, 200), ctx.key);
    }
    return { ...info, model: ctx.model };
  }
  const body = typeof e?.responseBody === "string" ? e.responseBody : undefined;
  const info = describeHttpError(status, body ?? e?.message, { method: "POST", url, ms: ctx.ms, key: ctx.key, local: ctx.local });
  if (!info.upstream && typeof e?.message === "string") info.upstream = maskSecrets(e.message.slice(0, 200), ctx.key);
  if (status === 404) {
    info.kind = /model/i.test(`${body ?? ""} ${e?.message ?? ""}`) || /model_not_found/.test(body ?? "") ? "modelMissing" : "chatMissing";
  } else if (status === 400 && info.kind !== "auth") {
    info.kind = "badRequest";
  }
  return { ...info, model: ctx.model };
}

/* ---------------- 文案 ---------------- */

export type TitleSpec = { key: string; vars: Record<string, string | number> };

/** 中文模板 + 占位变量；界面用 tf(key, vars)，测试用 formatZh */
export function errorTitle(e: Pick<ProviderError, "kind" | "status" | "host" | "local" | "model">): TitleSpec {
  const vars = { status: e.status ?? "", host: e.host || "?", model: e.model ?? "" };
  const key = ((): string => {
    switch (e.kind) {
      case "auth":
        return "密钥无效或没有权限（HTTP {status}）";
      case "payment":
        return "账户余额或额度不足（HTTP 402）";
      case "noList":
        return "这个地址没有模型列表接口（HTTP {status}）";
      case "rateLimit":
        return "请求太频繁（HTTP 429），稍后再试";
      case "server":
        return "服务暂时不可用（HTTP {status}）";
      case "http":
        return e.status ? "请求失败（HTTP {status}）" : "请求失败";
      case "notJson":
        return "返回的不是模型列表（像是网页），请检查 API 地址";
      case "paging":
        return "上游模型列表分页异常";
      case "empty":
        return "上游没有返回可用模型，可以在下面手动添加";
      case "timeout":
        return "连接超时（20 秒）";
      case "refused":
        return e.local ? "本机服务没有启动（{host}）" : "无法连接到 {host}：连接被拒绝";
      case "dns":
        return "找不到服务器 {host}：检查地址拼写或网络";
      case "tls":
        return "证书校验失败（{host}）";
      case "proxy":
        return "代理连接失败（{host}）";
      case "network":
        return "无法连接到 {host}：检查地址、端口和网络";
      case "canceled":
        return "已取消";
      case "invalidUrl":
        return "请输入以 http:// 或 https:// 开头的地址";
      case "needsV1":
        return "地址缺少 /v1：列表在 /v1 下，对话请求会失败";
      case "modelMissing":
        return "这个服务没有名为 {model} 的模型（HTTP 404）";
      case "chatMissing":
        return "对话接口不存在（HTTP 404）：检查 API 地址";
      case "badRequest":
        return "请求被拒绝（HTTP 400）";
      case "cli":
        return "没能从 {host} 拉取模型列表";
      case "cliFallback":
        return "没能从 {host} 拉取最新列表，先显示它在本机缓存的列表";
      case "cliStale":
        return "没能从 {host} 拉取最新列表，先显示上次拉到的列表";
    }
  })();
  return { key, vars };
}

export function errorTone(e: Pick<ProviderError, "kind" | "local">): Tone {
  switch (e.kind) {
    case "noList":
    case "rateLimit":
    case "empty":
    case "needsV1":
    case "cliFallback":
    case "cliStale":
      return "warn";
    case "refused":
      return e.local ? "warn" : "danger";
    case "canceled":
      return "none";
    default:
      return "danger";
  }
}

/** 服务行 / 选择器小节用的短标签（中文 key） */
export function healthLabel(e: Pick<ProviderError, "kind" | "local">): string {
  switch (e.kind) {
    case "auth":
      return "密钥无效";
    case "payment":
      return "余额不足";
    case "timeout":
      return "超时";
    case "server":
      return "服务异常";
    case "refused":
      return e.local ? "未启动" : "无法连接";
    case "dns":
    case "tls":
    case "proxy":
    case "network":
      return "无法连接";
    case "needsV1":
      return "地址缺少 /v1";
    case "noList":
      return "无模型列表";
    case "rateLimit":
      return "请求太频繁";
    case "notJson":
    case "paging":
      return "地址有误";
    case "invalidUrl":
      return "地址无效";
    case "cli":
    case "cliFallback":
    case "cliStale":
      return "拉取模型失败";
    default:
      return "请求失败";
  }
}

/** 不翻译的中文格式化（测试与 Error.message 用） */
export function formatZh(spec: TitleSpec): string {
  return spec.key.replace(/\{(\w+)\}/g, (m, k: string) => (k in spec.vars ? String(spec.vars[k]) : m));
}

/** 「0.4 秒」：一位小数，≥10 秒取整 */
export function secondsText(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s >= 10 ? `${Math.round(s)}` : s.toFixed(1);
}

export function clockText(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 复制给别人看的完整错误详情（已掩码）；title = 界面语言下的标题（默认中文） */
export function errorDetails(e: ProviderError, title?: string): string {
  return [
    title ?? formatZh(errorTitle(e)),
    e.upstream ? `upstream: ${e.upstream}` : "",
    `${e.method} ${e.url}`,
    e.status ? `HTTP ${e.status}` : "",
    `${secondsText(e.ms)} s · ${new Date(e.at).toISOString()}`,
  ]
    .filter(Boolean)
    .join("\n");
}
