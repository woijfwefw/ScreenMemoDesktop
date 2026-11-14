/**
 * 获取服务商的全部模型（设置页、选择器、对话框共用）。
 *
 * - 三类协议：OpenAI 风格 GET {base}/models、Anthropic 分页、Gemini 分页。
 *   本机 CLI 不走 HTTP：modelStore 把它分派给主进程的 cli_models（Codex app-server / 本机缓存，Claude Code initialize）。
 * - 20 秒总超时 + 调用方取消；超时与取消分得清（界面文案不同）。
 * - OpenAI 风格的根地址（没有版本段）404 时补 /v1 再试一次，成功就把改写后的 base 报给调用方，
 *   由编辑器改草稿地址 —— 运行时从不偷偷补 /v1。
 * - 能力只取 payload 里明确声明的字段，不按名字猜。
 */
import { fetch as desktopFetch } from "../desktop-http";
import { apiBase, hasVersionSegment, hostOf } from "./endpoint";
import { presetOf, protocolOf } from "./presets";
import type { ModelCaps, ProviderEntry } from "./provider";
import type { CliModelsResult } from "./cliInfo";
import { ProviderFailure, describeHttpError, describeNetError, type ProviderError } from "./providerErrors";

export type ListedModel = { id: string; caps?: ModelCaps };
export type ListResult = {
  models: ListedModel[];
  /** 实际用来请求的 base */
  base: string;
  /** /v1 重试成功：编辑器把草稿地址改成这个 */
  rewrittenBase?: string;
  url: string;
  host: string;
  ms: number;
  at: number;
  /** 本机 CLI 的完整结果（显示名、档位、默认模型、来源） */
  cli?: CliModelsResult;
};

type Fetch = typeof globalThis.fetch;
export type ListOptions = { signal?: AbortSignal; fetch?: Fetch; timeoutMs?: number; now?: () => number };

const TIMEOUT_MS = 20_000;
const MAX_PAGES = 50;

/* ---------------- 解析 ---------------- */

const posInt = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 && n <= 100_000_000 ? Math.round(n) : undefined;
};

const arr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : undefined);

/** 从一条模型记录里读出声明的能力 */
export function capsOf(m: any): ModelCaps | undefined {
  if (!m || typeof m !== "object") return undefined;
  const caps: ModelCaps = {};
  const input = arr(m.architecture?.input_modalities) ?? arr(m.input_modalities) ?? arr(m.modalities?.input);
  if (input) caps.vision = input.includes("image");
  else if (typeof m.capabilities?.vision === "boolean") caps.vision = m.capabilities.vision;
  const output = arr(m.architecture?.output_modalities) ?? arr(m.output_modalities) ?? arr(m.modalities?.output);
  if (output) caps.imageOut = output.includes("image");
  const ctx =
    posInt(m.context_length) ??
    posInt(m.context_window) ??
    posInt(m.top_provider?.context_length) ??
    posInt(m.max_context_length) ??
    posInt(m.inputTokenLimit);
  if (ctx) caps.contextTokens = ctx;
  const params = arr(m.supported_parameters);
  if (params) {
    caps.toolCall = params.includes("tools");
    caps.reasoning = params.includes("reasoning");
  }
  return Object.keys(caps).length ? caps : undefined;
}

const idOf = (m: any): string => {
  if (typeof m === "string") return m.trim().replace(/^models\//, "");
  const raw = [m?.id, m?.slug, m?.model, m?.name].find((v) => typeof v === "string" && v.trim());
  return typeof raw === "string" ? raw.trim().replace(/^models\//, "") : "";
};

/** payload → 模型数组；形状认不出返回 null（→ notJson） */
export function parseModelPayload(json: unknown): ListedModel[] | null {
  const items = Array.isArray(json)
    ? json
    : json && typeof json === "object"
      ? ((json as any).data ?? (json as any).models ?? (json as any).items)
      : undefined;
  if (!Array.isArray(items)) return null;
  const seen = new Set<string>();
  const out: ListedModel[] = [];
  for (const item of items) {
    const id = idOf(item);
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const caps = capsOf(item);
    out.push(caps ? { id, caps } : { id });
  }
  return out;
}

/* ---------------- 请求 ---------------- */

type Ctx = {
  fetch: Fetch;
  signal: AbortSignal;
  key: string;
  local: boolean;
  timedOut: () => boolean;
  canceled: () => boolean;
  now: () => number;
  started: number;
};

type Got = { ok: true; json: unknown; status: number; url: string } | { ok: false; error: ProviderError };

async function getJson(ctx: Ctx, url: string, headers: Record<string, string>): Promise<Got> {
  let res: Response;
  try {
    res = await ctx.fetch(url, { method: "GET", headers: { Accept: "application/json", ...headers }, signal: ctx.signal });
  } catch (error) {
    return {
      ok: false,
      error: describeNetError(error, {
        method: "GET",
        url,
        ms: ctx.now() - ctx.started,
        key: ctx.key,
        local: ctx.local,
        timedOut: ctx.timedOut(),
        canceled: ctx.canceled(),
        at: ctx.now(),
      }),
    };
  }
  let text = "";
  try {
    text = await res.text();
  } catch (error) {
    return {
      ok: false,
      error: describeNetError(error, {
        method: "GET",
        url,
        ms: ctx.now() - ctx.started,
        key: ctx.key,
        local: ctx.local,
        timedOut: ctx.timedOut(),
        canceled: ctx.canceled(),
        at: ctx.now(),
      }),
    };
  }
  const ms = ctx.now() - ctx.started;
  if (!res.ok) {
    return { ok: false, error: describeHttpError(res.status, text, { method: "GET", url, ms, key: ctx.key, local: ctx.local, at: ctx.now() }) };
  }
  const type = res.headers.get("content-type") ?? "";
  const notJson = (): Got => ({
    ok: false,
    error: { ...describeHttpError(res.status, text, { method: "GET", url, ms, key: ctx.key, local: ctx.local, at: ctx.now() }), kind: "notJson" },
  });
  if (/text\/html/i.test(type)) return notJson();
  try {
    return { ok: true, json: JSON.parse(text), status: res.status, url };
  } catch {
    return notJson();
  }
}

function fail(error: ProviderError): never {
  throw new ProviderFailure(error);
}

/** OpenAI 风格：GET {base}/models[query]，根地址 404 时补 /v1 再试 */
async function listOpenAi(ctx: Ctx, base: string, entry: ProviderEntry) {
  const preset = presetOf(entry.provider);
  const query = preset.listQuery ?? "";
  const headers: Record<string, string> = ctx.key ? { Authorization: `Bearer ${ctx.key}` } : {};
  let usedBase = base;
  let got = await getJson(ctx, `${base}/models${query}`, headers);
  let rewrittenBase: string | undefined;
  if (!got.ok && (got.error.status === 404 || got.error.status === 405)) {
    const path = (() => {
      try {
        return new URL(base).pathname;
      } catch {
        return base;
      }
    })();
    if (!hasVersionSegment(path) && !/\/api\/openrouter\/?$/i.test(path)) {
      const retry = await getJson(ctx, `${base}/v1/models${query}`, headers);
      if (retry.ok) {
        got = retry;
        usedBase = `${base}/v1`;
        rewrittenBase = usedBase;
      } else if (retry.error.status !== 404 && retry.error.status !== 405) {
        // /v1 下有东西但出了别的错（比如密钥不对）：那个错误更有用
        got = retry;
        usedBase = `${base}/v1`;
      }
    }
  }
  if (!got.ok) fail(got.error);
  const models = parseModelPayload(got.json);
  if (!models) fail({ ...describeHttpError(got.status, JSON.stringify(got.json).slice(0, 300), { method: "GET", url: got.url, ms: ctx.now() - ctx.started, key: ctx.key }), kind: "notJson" });

  // 硅基流动：主列表只取了对话模型，再尽力补一次图片模型（失败不算、不影响健康状态）
  if (entry.provider === "siliconflow") {
    const extra = await getJson(ctx, `${usedBase}/models?type=image`, headers).catch(() => null);
    if (extra?.ok) {
      const images = parseModelPayload(extra.json) ?? [];
      const byId = new Map(models.map((m) => [m.id, m]));
      for (const m of images) {
        const hit = byId.get(m.id);
        if (hit) hit.caps = { ...hit.caps, kind: "image" };
        else models.push({ id: m.id, caps: { ...m.caps, kind: "image" } });
      }
    }
  }
  return { models, url: got.url, usedBase, rewrittenBase };
}

/** Anthropic：x-api-key + anthropic-version，has_more / after_id 分页 */
async function listAnthropic(ctx: Ctx, base: string) {
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (ctx.key) headers["x-api-key"] = ctx.key;
  const first = `${base}/models?limit=1000`;
  const models: ListedModel[] = [];
  const seen = new Set<string>();
  let url = first;
  let lastCursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const got = await getJson(ctx, url, headers);
    if (!got.ok) fail(got.error);
    const list = parseModelPayload(got.json);
    if (!list) fail({ ...describeHttpError(got.status, "", { method: "GET", url, ms: ctx.now() - ctx.started }), kind: "notJson" });
    for (const m of list) if (!seen.has(m.id)) (seen.add(m.id), models.push(m));
    const json = got.json as any;
    if (!json?.has_more) break;
    const cursor = typeof json.last_id === "string" && json.last_id ? json.last_id : list[list.length - 1]?.id;
    if (!cursor || cursor === lastCursor) {
      fail({ ...describeHttpError(got.status, "", { method: "GET", url, ms: ctx.now() - ctx.started }), kind: "paging" });
    }
    lastCursor = cursor;
    url = `${first}&after_id=${encodeURIComponent(cursor)}`;
  }
  return { models, url: first };
}

/** Gemini：x-goog-api-key，nextPageToken 分页；只留支持 generateContent 的 */
async function listGoogle(ctx: Ctx, base: string) {
  const headers: Record<string, string> = ctx.key ? { "x-goog-api-key": ctx.key } : {};
  const first = `${base}/models?pageSize=1000`;
  const models: ListedModel[] = [];
  const seen = new Set<string>();
  let url = first;
  let lastToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const got = await getJson(ctx, url, headers);
    if (!got.ok) fail(got.error);
    const json = got.json as any;
    const raw = Array.isArray(json?.models) ? json.models : null;
    if (!raw) fail({ ...describeHttpError(got.status, "", { method: "GET", url, ms: ctx.now() - ctx.started }), kind: "notJson" });
    const usable = raw.filter((m: any) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"));
    for (const m of parseModelPayload(usable) ?? []) if (!seen.has(m.id)) (seen.add(m.id), models.push(m));
    const token = typeof json?.nextPageToken === "string" && json.nextPageToken ? json.nextPageToken : undefined;
    if (!token) break;
    if (token === lastToken) {
      fail({ ...describeHttpError(got.status, "", { method: "GET", url, ms: ctx.now() - ctx.started }), kind: "paging" });
    }
    lastToken = token;
    url = `${first}&pageToken=${encodeURIComponent(token)}`;
  }
  return { models, url: first };
}

/**
 * 获取一个服务（或编辑中的草稿）的模型列表。失败抛 ProviderFailure（info 里是结构化错误）；
 * 空列表正常返回（调用方当「上游没有返回可用模型」提示处理）。
 */
export async function listModels(entry: ProviderEntry, opts: ListOptions = {}): Promise<ListResult> {
  const now = opts.now ?? (() => Date.now());
  const started = now();
  const protocol = protocolOf(entry);
  const base = apiBase(entry);
  const preset = presetOf(entry.provider);
  const key = entry.apiKey.trim();
  const local = !!preset.local;
  if (protocol === "cli") throw new Error("本机 CLI 的模型列表由主进程的 cli_models 提供");
  if (!/^https?:\/\/[^/\s]+/i.test(base)) {
    fail({ kind: "invalidUrl", method: "GET", url: base, host: hostOf(base), ms: 0, at: started, local });
  }

  const controller = new AbortController();
  let timedOut = false;
  let canceled = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("模型列表请求超时", "TimeoutError"));
  }, opts.timeoutMs ?? TIMEOUT_MS);
  const onAbort = () => {
    canceled = true;
    controller.abort(opts.signal?.reason);
  };
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  const ctx: Ctx = {
    fetch: opts.fetch ?? desktopFetch,
    signal: controller.signal,
    key,
    local,
    timedOut: () => timedOut,
    canceled: () => canceled && !timedOut,
    now,
    started,
  };
  try {
    if (protocol === "anthropic") {
      const r = await listAnthropic(ctx, base);
      return { models: r.models, base, url: r.url, host: hostOf(r.url), ms: now() - started, at: now() };
    }
    if (protocol === "google") {
      const r = await listGoogle(ctx, base);
      return { models: r.models, base, url: r.url, host: hostOf(r.url), ms: now() - started, at: now() };
    }
    const r = await listOpenAi(ctx, base, entry);
    return {
      models: r.models,
      base: r.usedBase,
      rewrittenBase: r.rewrittenBase,
      url: r.url,
      host: hostOf(r.url),
      ms: now() - started,
      at: now(),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
