/**
 * 每个服务的模型列表获取状态（内存）+ 健康状态（内存 + localStorage，不进 ai.json）。
 *
 * - 同一服务同一签名（协议 | 地址 | 密钥指纹）的并发请求共用一个 promise；签名变了或强制刷新就中止旧的，
 *   seq 递增，晚到的旧响应直接丢弃。
 * - 已保存的服务（persist）：列表真的变了、且服务的地址 / 密钥 / 协议还是发请求时那一份，才写回设置；
 *   第一次拿到列表时顺带自动绑定没设置的用途。
 * - 编辑框里的草稿不 persist：结果交给调用方合并进草稿。
 * - 本机 CLI 走主进程的 cli_models（Codex：app-server / 本机缓存；Claude Code：initialize），同样的状态机：
 *   签名 = CLI 类型 | 可执行文件路径；显示名、档位、默认模型等元数据放内存（cliInfo.ts），模型 ID / 上下文 / 看图落盘。
 *   自动请求每个服务每轮会话最多一次（「拉取模型」随时可以再拉）；不会每次打开选择器都起一个 CLI 进程。
 */
import { useSyncExternalStore } from "react";
import { invoke } from "../platform";
import { apiBase } from "./endpoint";
import { listModels, type ListOptions, type ListResult } from "./modelList";
import { cliBrand, cliSignature, forgetCliMeta, listedFromCli, setCliMeta, type CliModelsResult } from "./cliInfo";
import { presetOf, protocolOf } from "./presets";
import type { ProviderEntry, SavedModel } from "./provider";
import { ProviderFailure, describeNetError, errorTone, type ErrorKind, type ProviderError } from "./providerErrors";
import { boundModelIds, mergeModels, sameModels } from "./choices";
import { getAiSettingsSnapshot, isV2, patchProvider } from "./settingsStore";

export type ListStatus = "idle" | "loading" | "ok" | "error" | "warn";
export type ListState = {
  status: ListStatus;
  error?: ProviderError;
  seq: number;
  signature: string;
  startedAt?: number;
  /** 最近一次成功的时间 / 数量 / 来源 */
  at?: number;
  count?: number;
  host?: string;
  canceled?: boolean;
};
/** sig = 得出这个结论时用的签名：编辑框里试了别的密钥，不该把已保存的服务标成「密钥无效」 */
export type Health = { ok: boolean; kind?: ErrorKind; status?: number; local?: boolean; at: number; sig?: string };

export type RefreshOutcome =
  | { kind: "ok"; result: ListResult }
  | { kind: "error"; error: ProviderError }
  | { kind: "canceled" }
  | { kind: "stale" }
  | { kind: "skipped" };

const FRESH_MS = 10 * 60 * 1000;
/** 列表没变化时，modelsAt 最多一天写一次（「上次获取」日期不至于一直停在很早以前） */
const STAMP_MS = 24 * 3600 * 1000;
const HEALTH_KEY = "sm_ai_health";

const states = new Map<string, ListState>();
type Inflight = {
  signature: string;
  seq: number;
  promise: Promise<RefreshOutcome>;
  controller: AbortController;
  /** 已保存服务的后台刷新（不是编辑框草稿发的） */
  persist: boolean;
  /** 发请求前的状态：草稿请求被丢弃时恢复 */
  prev?: ListState;
  /** 用户点的「拉取模型」（CLI：真的问了 CLI，而不是只读缓存） */
  forced?: boolean;
};
const inflight = new Map<string, Inflight>();
const seqs = new Map<string, number>();
let health = new Map<string, Health>();
let healthLoaded = false;
const listeners = new Set<() => void>();

type Lister = (entry: ProviderEntry, opts: ListOptions) => Promise<ListResult>;
/** refresh = 用户点了「拉取模型」；offline = 只读本机文件，不起 CLI 进程 */
export type CliListOptions = { refresh: boolean; offline: boolean };
type CliLister = (entry: ProviderEntry, opts: CliListOptions) => Promise<CliModelsResult>;
const invokeCliModels: CliLister = (entry, opts) =>
  invoke<CliModelsResult>("cli_models", { provider: entry.provider, path: entry.baseUrl.trim(), refresh: opts.refresh, offline: opts.offline });
let lister: Lister = listModels;
let cliLister: CliLister = invokeCliModels;
let clock = () => Date.now();
/** 测试注入 */
export function __configureModelStore(opts: { lister?: Lister | null; cliLister?: CliLister | null; now?: (() => number) | null }) {
  if (opts.lister !== undefined) lister = opts.lister ?? listModels;
  if (opts.cliLister !== undefined) cliLister = opts.cliLister ?? invokeCliModels;
  if (opts.now !== undefined) clock = opts.now ?? (() => Date.now());
}
export function __resetModelStore() {
  states.clear();
  inflight.forEach((f) => f.controller.abort());
  inflight.clear();
  seqs.clear();
  cliTried.clear();
  health = new Map();
  healthLoaded = true;
}

function emit() {
  listeners.forEach((fn) => fn());
}
export function subscribeModelStore(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/* ---------------- 签名 ---------------- */

/** FNV-1a 32 位：签名里只放密钥指纹，不放密钥本身 */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export const signatureOf = (entry: Pick<ProviderEntry, "provider" | "protocol" | "baseUrl" | "apiKey">) =>
  protocolOf(entry) === "cli" ? cliSignature(entry) : `${protocolOf(entry)}|${apiBase(entry)}|${fnv1a(entry.apiKey.trim())}`;

/** 能拉列表：CLI 填了可执行文件路径；API 地址是 http(s)、需要密钥的已经填了 */
export function canFetch(entry: ProviderEntry): boolean {
  if (protocolOf(entry) === "cli") return !!entry.baseUrl.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(apiBase(entry))) return false;
  return !!presetOf(entry.provider).keyOptional || !!entry.apiKey.trim();
}

/* ---------------- 健康状态 ---------------- */

function loadHealth() {
  if (healthLoaded) return;
  healthLoaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(HEALTH_KEY) || "{}");
    if (raw && typeof raw === "object") {
      for (const [id, h] of Object.entries(raw)) {
        // CLI 列表拉不到只算这一轮会话的事（重启后不再标红）
        if (h && typeof h === "object" && typeof (h as Health).at === "number" && (h as Health).kind !== "cli") health.set(id, h as Health);
      }
    }
  } catch {
    /* 存储不可用：只在内存里 */
  }
}
function saveHealth() {
  // 只留现有服务的记录（删掉的、从没保存过的草稿不留在 localStorage 里）
  const s = getAiSettingsSnapshot();
  if (s) {
    const ids = new Set(s.providers.map((p) => p.id));
    for (const id of [...health.keys()]) if (!ids.has(id)) health.delete(id);
  }
  try {
    localStorage.setItem(HEALTH_KEY, JSON.stringify(Object.fromEntries([...health].filter(([, h]) => h.kind !== "cli"))));
  } catch {
    /* 存储不可用 */
  }
}
export function getHealth(id: string): Health | undefined {
  loadHealth();
  return health.get(id);
}
/** 这个服务（按它现在的地址 / 密钥 / 协议）的健康状态；结论来自别的签名就当不知道 */
export function healthOf(entry: Pick<ProviderEntry, "id" | "provider" | "protocol" | "baseUrl" | "apiKey"> | undefined): Health | undefined {
  if (!entry) return undefined;
  const h = getHealth(entry.id);
  return h && (!h.sig || h.sig === signatureOf(entry)) ? h : undefined;
}
export function setHealth(id: string, h: Health | null) {
  loadHealth();
  if (h) health.set(id, h);
  else health.delete(id);
  saveHealth();
  emit();
}
/**
 * 这次请求用的是不是「已保存的那份」配置：只有它的结论才写进服务的健康状态。
 * 编辑框里试别的密钥 / 地址得出的结论只属于草稿，不覆盖已保存服务的徽标与警告。
 */
function isSavedConfig(id: string, signature: string): boolean {
  const saved = getAiSettingsSnapshot()?.providers.find((p) => p.id === id);
  return !!saved && signatureOf(saved) === signature;
}

/** 测试连接成功：认证 / 网络类的旧错误不再成立（只认已保存的那份配置） */
export function markTestOk(entry: ProviderEntry) {
  if (!isSavedConfig(entry.id, signatureOf(entry))) return;
  const h = healthOf(entry);
  if (h && !h.ok && h.kind && ["auth", "payment", "refused", "dns", "tls", "proxy", "network", "timeout", "server"].includes(h.kind)) {
    setHealth(entry.id, { ok: true, at: clock(), sig: signatureOf(entry) });
  }
}
export function forgetService(id: string) {
  states.delete(id);
  forgetCliMeta(id);
  inflight.get(id)?.controller.abort();
  inflight.delete(id);
  setHealth(id, null);
}

/**
 * 编辑框关闭：它自己发出的列表请求不再有人要，直接中止（不显示「已取消」，状态回到请求前）。
 * 已保存服务的后台刷新不受影响。forget = 这个草稿从没保存过，连状态一起丢掉。
 */
export function abortDraft(id: string, opts: { forget?: boolean } = {}) {
  const current = inflight.get(id);
  if (current && !current.persist) {
    bump(id);
    current.controller.abort(new DOMException("编辑框已关闭", "AbortError"));
    inflight.delete(id);
    if (current.prev) states.set(id, current.prev);
    else states.delete(id);
  }
  if (opts.forget && !inflight.has(id)) states.delete(id);
  emit();
}

/** 保存后：草稿最后一次获取的结论（同一份配置）就是这个服务的健康状态 */
export function adoptDraftHealth(entry: ProviderEntry) {
  const st = states.get(entry.id);
  const signature = signatureOf(entry);
  if (!st || st.signature !== signature || !isSavedConfig(entry.id, signature)) return;
  if (st.status === "ok") setHealth(entry.id, { ok: true, at: st.at ?? clock(), sig: signature });
  else if ((st.status === "error" || st.status === "warn") && st.error && st.error.kind !== "empty") {
    setHealth(entry.id, { ok: false, kind: st.error.kind, status: st.error.status, local: st.error.local, at: st.error.at, sig: signature });
  }
}

/* ---------------- 获取 ---------------- */

export const getListState = (id: string) => states.get(id);

function setState(id: string, next: ListState) {
  states.set(id, next);
  emit();
}

function bump(id: string): number {
  const seq = (seqs.get(id) ?? 0) + 1;
  seqs.set(id, seq);
  return seq;
}

/**
 * 获取 entry 的模型列表。persist = 这是一个已保存的服务（结果合并后写回设置）；
 * force = 签名相同也重新请求（「拉取模型」）；offline = CLI 只读本机文件（缓存 / 配置），不起进程。
 */
export function refresh(entry: ProviderEntry, opts: { force?: boolean; persist?: boolean; offline?: boolean } = {}): Promise<RefreshOutcome> {
  if (!canFetch(entry)) return Promise.resolve({ kind: "skipped" });
  if (protocolOf(entry) === "cli") return refreshCli(entry, opts);
  const signature = signatureOf(entry);
  const current = inflight.get(entry.id);
  if (current && current.signature === signature && !opts.force) return current.promise;
  current?.controller.abort();
  const seq = bump(entry.id);
  const controller = new AbortController();
  const prev = states.get(entry.id);
  setState(entry.id, { status: "loading", seq, signature, startedAt: clock(), at: prev?.at, count: prev?.count, host: prev?.host });
  const persist = !!opts.persist;

  const promise = (async (): Promise<RefreshOutcome> => {
    try {
      const result = await lister(entry, { signal: controller.signal });
      if (seqs.get(entry.id) !== seq) return { kind: "stale" };
      const empty = result.models.length === 0;
      setState(entry.id, {
        status: empty ? "warn" : "ok",
        error: empty ? { kind: "empty", method: "GET", url: result.url, host: result.host, ms: result.ms, at: result.at } : undefined,
        seq,
        signature,
        at: result.at,
        count: result.models.length,
        host: result.host,
      });
      if (persist) {
        if (isSavedConfig(entry.id, signature)) {
          setHealth(entry.id, result.rewrittenBase ? { ok: false, kind: "needsV1", at: result.at, sig: signature } : { ok: true, at: result.at, sig: signature });
        }
        await persistList(entry, result, signature);
      } else if (!result.rewrittenBase && isSavedConfig(entry.id, signature)) {
        setHealth(entry.id, { ok: true, at: result.at, sig: signature });
      }
      return { kind: "ok", result };
    } catch (e) {
      if (seqs.get(entry.id) !== seq) return { kind: "stale" };
      const info: ProviderError =
        e instanceof ProviderFailure
          ? e.info
          : describeNetError(e, { method: "GET", url: apiBase(entry), ms: clock() - (states.get(entry.id)?.startedAt ?? clock()), canceled: controller.signal.aborted });
      if (info.kind === "canceled") {
        setState(entry.id, { status: "idle", seq, signature, canceled: true, at: prev?.at, count: prev?.count, host: prev?.host });
        return { kind: "canceled" };
      }
      setState(entry.id, { status: errorTone(info) === "warn" ? "warn" : "error", error: info, seq, signature, at: prev?.at, count: prev?.count, host: prev?.host });
      if (isSavedConfig(entry.id, signature)) {
        setHealth(entry.id, { ok: false, kind: info.kind, status: info.status, local: info.local, at: info.at, sig: signature });
      }
      if (persist && info.kind === "noList") await persistNoList(entry, signature);
      return { kind: "error", error: info };
    } finally {
      if (inflight.get(entry.id)?.seq === seq) inflight.delete(entry.id);
    }
  })();
  inflight.set(entry.id, { signature, seq, promise, controller, persist, prev });
  return promise;
}

/* ---------------- 本机 CLI ---------------- */

/** 这一轮会话里自动问过的 CLI（id|签名 → 问的方式）：offline 只读文件，auto 可能起一次进程 */
const cliTried = new Map<string, "offline" | "auto">();

function cliError(entry: ProviderEntry, kind: "cli" | "cliFallback" | "cliStale" | "empty", text: string | undefined, ms: number, at: number): ProviderError {
  const brand = cliBrand(entry);
  return { kind, method: "CLI", url: entry.baseUrl.trim(), host: brand, ms, at, ...(text ? { upstream: text.slice(0, 300) } : {}) };
}

/** 上游这次没声明的能力（上下文、能不能看图）沿用已保存的：拉取时没有 Codex 缓存，也不会把之前存的上下文抹掉 */
function withSavedCaps(models: ListResult["models"], saved: SavedModel[] | undefined): ListResult["models"] {
  if (!saved?.length) return models;
  const prev = new Map(saved.map((m) => [m.id, m.caps]));
  return models.map((m) => {
    const p = prev.get(m.id);
    if (!p) return m;
    const caps = { ...m.caps };
    if (caps.contextTokens === undefined && p.contextTokens) caps.contextTokens = p.contextTokens;
    if (caps.vision === undefined && typeof p.vision === "boolean") caps.vision = p.vision;
    return { ...m, caps };
  });
}

function refreshCli(entry: ProviderEntry, opts: { force?: boolean; persist?: boolean; offline?: boolean }): Promise<RefreshOutcome> {
  const signature = signatureOf(entry);
  const current = inflight.get(entry.id);
  if (current && current.signature === signature) {
    // CLI 进程停不下来：同一份配置正在跑就等它。只有「拉取模型」碰上后台那次（可能只读了缓存）时，等它结束再自己问一次
    if (!opts.force || current.forced) return current.promise;
    return current.promise.then(() => {
      const again = inflight.get(entry.id);
      if (again && again.signature === signature) return again.forced ? again.promise : refreshCli(entry, opts);
      return refreshCli(entry, opts);
    });
  }
  current?.controller.abort();
  const seq = bump(entry.id);
  const controller = new AbortController();
  const prev = states.get(entry.id);
  const offline = !opts.force && !!opts.offline;
  cliTried.set(`${entry.id}|${signature}`, offline ? (cliTried.get(`${entry.id}|${signature}`) ?? "offline") : "auto");
  setState(entry.id, { status: "loading", seq, signature, startedAt: clock(), at: prev?.at, count: prev?.count, host: prev?.host });
  // 编辑框里点「拉取模型」、而可执行文件还是已保存的那个：结果直接存进服务（关掉编辑框也不丢）
  const persist = !!opts.persist || isSavedConfig(entry.id, signature);
  const started = clock();

  const promise = (async (): Promise<RefreshOutcome> => {
    try {
      let result: CliModelsResult;
      try {
        result = await cliLister(entry, { refresh: !!opts.force, offline });
      } catch (e) {
        result = { models: [], source: "none", error: e instanceof Error ? e.message : String(e) };
      }
      if (seqs.get(entry.id) !== seq) return { kind: "stale" };
      const at = clock();
      setCliMeta(entry.id, entry, result, at);
      const ms = at - started;
      const brand = cliBrand(entry);
      const saved = isSavedConfig(entry.id, signature);
      if (!result.models.length && result.error) {
        const info = cliError(entry, "cli", result.error, ms, at);
        setState(entry.id, { status: "error", error: info, seq, signature, at: prev?.at, count: prev?.count, host: prev?.host });
        // 只记在这一轮会话里（不进 localStorage）：列表拉不到不影响对话 / 归纳照常跑
        if (saved) setHealth(entry.id, { ok: false, kind: "cli", at, sig: signature });
        return { kind: "error", error: info };
      }
      if (result.source === "none") {
        // 只读了默认值（offline）：列表没变，状态回到请求前
        if (prev) states.set(entry.id, prev);
        else states.delete(entry.id);
        emit();
        return { kind: "skipped" };
      }
      const listAt = result.fetchedAt ?? at;
      // 拉取失败、先给了缓存 / 上次拉到的：不是新结论，不写回设置（不会把新列表里才有的模型标成「上游未列出」）
      const fallback = result.error ? cliError(entry, result.source === "cache" ? "cliFallback" : "cliStale", result.error, ms, at) : undefined;
      const empty = result.models.length === 0;
      setState(entry.id, {
        status: fallback || empty ? "warn" : "ok",
        error: fallback ?? (empty ? cliError(entry, "empty", undefined, ms, at) : undefined),
        seq,
        signature,
        at: listAt,
        count: result.models.length,
        host: brand,
      });
      if (saved && !fallback) setHealth(entry.id, { ok: true, at, sig: signature });
      const savedEntry = getAiSettingsSnapshot()?.providers.find((p) => p.id === entry.id);
      const base = savedEntry && signatureOf(savedEntry) === signature ? savedEntry.models : entry.models;
      const listed: ListResult = {
        models: withSavedCaps(listedFromCli(result), base),
        base: entry.baseUrl.trim(),
        url: entry.baseUrl.trim(),
        host: brand,
        ms,
        at: listAt,
        cli: result,
      };
      // 比已保存的列表还旧的结果（例如重启后读到的旧缓存）也不覆盖
      const older = !!savedEntry?.modelsAt && listAt < savedEntry.modelsAt;
      if (persist && !empty && !fallback && !older) await persistList(entry, listed, signature);
      return { kind: "ok", result: listed };
    } finally {
      if (inflight.get(entry.id)?.seq === seq) inflight.delete(entry.id);
    }
  })();
  inflight.set(entry.id, { signature, seq, promise, controller, persist, prev, forced: !!opts.force });
  return promise;
}

/**
 * CLI 的后台请求，每个服务每轮会话最多一次：
 * - warm（只读文件、不起进程）：页面一显示就拿到默认模型 / 档位，用途行能写「跟随 Codex 配置：…」；
 * - auto（打开选择器 / 编辑框）：Codex 缓存缺失或过期时主进程会自动问一次 app-server；Claude 从没拉过列表时问一次 initialize。
 */
function cliBackground(entry: ProviderEntry, mode: "offline" | "auto") {
  if (!canFetch(entry)) return;
  const signature = signatureOf(entry);
  const tried = cliTried.get(`${entry.id}|${signature}`);
  if (tried === "auto" || (tried === "offline" && mode === "offline")) return;
  const running = inflight.get(entry.id);
  if (running?.signature === signature) {
    // 只读文件的那次还没回来：等它回来再决定要不要自动问 CLI
    if (mode === "auto") void running.promise.then(() => cliBackground(entry, "auto"));
    return;
  }
  // Claude 已经有保存的列表：不为了它在后台起进程（要新的就点「拉取模型」）
  const offline = mode === "offline" || (entry.provider === "claude-cli" && entry.models !== undefined);
  void refresh(entry, { persist: true, offline });
}

/** 只读本机文件，补上 CLI 的默认模型 / 档位（不起进程）。页面显示用途绑定前调用。 */
export function warmCli(entries: ProviderEntry[]) {
  for (const entry of entries) if (protocolOf(entry) === "cli") cliBackground(entry, "offline");
}

/** 编辑框里的 CLI 草稿：这一轮会话还没问过就问一次（offline = 只读文件） */
export function ensureCli(entry: ProviderEntry, opts: { persist?: boolean } = {}) {
  if (protocolOf(entry) !== "cli" || !canFetch(entry)) return Promise.resolve<RefreshOutcome>({ kind: "skipped" });
  const signature = signatureOf(entry);
  const current = inflight.get(entry.id);
  if (current && current.signature === signature) return current.promise;
  if (cliTried.get(`${entry.id}|${signature}`) === "auto") return Promise.resolve<RefreshOutcome>({ kind: "skipped" });
  const offline = entry.provider === "claude-cli" && entry.models !== undefined;
  return refresh(entry, { persist: opts.persist, offline });
}

/** 用户点「取消」：中止请求，状态回到空闲并显示「已取消」，晚到的响应丢弃 */
export function cancel(id: string) {
  const current = inflight.get(id);
  if (!current) return;
  bump(id);
  current.controller.abort(new DOMException("已取消", "AbortError"));
  inflight.delete(id);
  const prev = states.get(id);
  setState(id, { status: "idle", seq: seqs.get(id)!, signature: current.signature, canceled: true, at: prev?.at, count: prev?.count, host: prev?.host });
}

async function persistList(entry: ProviderEntry, result: ListResult, signature: string) {
  const s = getAiSettingsSnapshot();
  const saved = s?.providers.find((p) => p.id === entry.id);
  // 请求期间地址 / 密钥 / 协议改了：这份结果不属于现在的服务
  if (!s || !saved || signatureOf(saved) !== signature) return;
  const merged = mergeModels(saved.models, result.models, boundModelIds(s, saved.id));
  const first = saved.models === undefined;
  // 旧版主进程（重启前）存不下模型列表：只改内存；第一次拿到列表顺带选好的用途照常保存
  const memoryOnly = !isV2();
  if (sameModels(saved.models, merged) && !saved.noList) {
    // 列表没变：本次会话的新鲜度记在内存（ListState.at）；modelsAt 很旧时才补写一次（一天最多一次）
    if (!memoryOnly && (!saved.modelsAt || result.at - saved.modelsAt > STAMP_MS)) await patchProvider(saved.id, { modelsAt: result.at });
    return;
  }
  await patchProvider(saved.id, { models: merged, modelsAt: result.at, noList: undefined }, { autoBind: first && merged.length > 0, memoryOnly });
}

async function persistNoList(entry: ProviderEntry, signature: string) {
  const s = getAiSettingsSnapshot();
  const saved = s?.providers.find((p) => p.id === entry.id);
  if (!saved || signatureOf(saved) !== signature || saved.noList) return;
  await patchProvider(saved.id, { noList: true }, { memoryOnly: !isV2() });
}

/** 后台刷新：只刷从没获取过或超过 10 分钟的；跳过无模型列表的网关、缺密钥的；CLI 每轮会话最多自动问一次 */
export function refreshStale(entries: ProviderEntry[]) {
  const now = clock();
  for (const entry of entries) {
    if (protocolOf(entry) === "cli") {
      cliBackground(entry, "auto");
      continue;
    }
    if (!canFetch(entry) || entry.noList) continue;
    if (entry.modelsAt && now - entry.modelsAt < FRESH_MS) continue;
    const st = states.get(entry.id);
    if (st?.status === "loading") continue;
    // 这一轮会话里刚成功获取过（同一签名）：列表没变时 modelsAt 不会每次都写，新鲜度看内存
    if (st?.status === "ok" && st.at && st.signature === signatureOf(entry) && now - st.at < FRESH_MS) continue;
    // 这一轮会话里已经失败过（同一签名）：不在后台反复打
    if (st && (st.status === "error" || st.status === "warn") && st.signature === signatureOf(entry)) continue;
    void refresh(entry, { persist: true });
  }
}

export const isFresh = (entry: ProviderEntry) => !!entry.modelsAt && clock() - entry.modelsAt < FRESH_MS;

/* ---------------- React ---------------- */

export function useListState(id: string | undefined): ListState | undefined {
  return useSyncExternalStore(subscribeModelStore, () => (id ? states.get(id) : undefined));
}

export function useHealth(entry: ProviderEntry | undefined): Health | undefined {
  return useSyncExternalStore(subscribeModelStore, () => healthOf(entry));
}

/** 订阅整个 store（选择器 / 服务列表一次读很多服务时用） */
let version = 0;
subscribeModelStore(() => {
  version += 1;
});
export function useModelStoreVersion(): number {
  return useSyncExternalStore(subscribeModelStore, () => version);
}
