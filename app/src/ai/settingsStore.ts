/**
 * AI 设置的唯一一份内存副本（设置页、AI 页、动态页、模型选择器共用）。
 *
 * - 乐观更新：先改内存、通知订阅者，再按顺序串行保存（一条 promise 链），保存失败保留内存状态并给出可重试的错误。
 * - 每次保存都写整份对象（promptAddons / version 不会丢）。
 * - 读入时做一次幂等迁移（动态归纳跨服务继承对话模型 → 写成显式值），有改动才保存。
 * - 后台归纳（segments.ts / merge.ts）仍然每次自己读 ai.json，不经过这里。
 */
import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "../platform";
import {
  emptySettings,
  followsChat,
  protocolOf,
  resolveContext,
  type AiSettings,
  type ContextSel,
  type ProviderEntry,
  type Purpose,
} from "./provider";
import { PURPOSES, autoBindContexts, selWithPrices, withManualModel, type Peek } from "./choices";
import { peekModelCatalog } from "./catalog";

let state: AiSettings | null = null;
let loadPromise: Promise<AiSettings> | null = null;
let saveChain: Promise<unknown> = Promise.resolve();
/** 读 ai.json 失败：界面先按空设置显示，但绝不把这份空设置写回去（会覆盖真实文件） */
let loadFailed = false;
const listeners = new Set<() => void>();

/** 界面状态（不落盘）：保存 / 读取错误、本次会话自动选择过的用途、待打开的服务编辑框 */
export type AiMeta = {
  saveError: string | null;
  autoTags: readonly Purpose[];
  editRequest: { id: string; focus?: "key"; n: number } | null;
};
let meta: AiMeta = { saveError: null, autoTags: [], editRequest: null };

/** 测试注入：models.dev 查询 */
let peek: Peek = peekModelCatalog;
export function __setPeekForTest(fn: Peek | null) {
  peek = fn ?? peekModelCatalog;
}
export function __resetForTest() {
  state = null;
  loadPromise = null;
  saveChain = Promise.resolve();
  loadFailed = false;
  meta = { saveError: null, autoTags: [], editRequest: null };
}

function emit() {
  listeners.forEach((fn) => fn());
}
function setMeta(patch: Partial<AiMeta>) {
  meta = { ...meta, ...patch };
  emit();
}

export function subscribeAiSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export const getAiSettingsSnapshot = () => state;
export const getAiMeta = () => meta;

/* ---------------- 读入与迁移 ---------------- */

function normalize(raw: any): AiSettings {
  const s: AiSettings = {
    ...(raw && typeof raw === "object" ? raw : {}),
    providers: Array.isArray(raw?.providers) ? raw.providers : [],
    contexts: raw?.contexts && typeof raw.contexts === "object" ? raw.contexts : {},
    promptAddons: raw?.promptAddons && typeof raw.promptAddons === "object" ? raw.promptAddons : {},
  };
  return s;
}

/**
 * 旧版的动态归纳：指向别的服务但没选模型时，运行时会借用对话的模型。新语义里「跟随对话」只在没指向别的服务时成立，
 * 所以把这种情况写成显式值，保持原有行为（之后服务列表里没有这个模型时会有提示）。幂等。
 */
export function migrateAiSettings(s: AiSettings): { settings: AiSettings; changed: boolean } {
  const seg = s.contexts?.segments;
  const chat = s.contexts?.chat;
  if (seg?.providerId && seg.providerId !== chat?.providerId && !seg.model?.trim() && chat?.model?.trim()) {
    const entry = s.providers.find((p) => p.id === seg.providerId);
    if (entry && protocolOf(entry) !== "cli") {
      const next: ContextSel = { ...seg, model: chat.model.trim() };
      if (next.inputPricePerMillion == null && chat.inputPricePerMillion != null) next.inputPricePerMillion = chat.inputPricePerMillion;
      if (next.outputPricePerMillion == null && chat.outputPricePerMillion != null) next.outputPricePerMillion = chat.outputPricePerMillion;
      return { settings: { ...s, contexts: { ...s.contexts, segments: next } }, changed: true };
    }
  }
  return { settings: s, changed: false };
}

export function loadAiSettings(force = false): Promise<AiSettings> {
  if (state && !force) return Promise.resolve(state);
  if (loadPromise && !force) return loadPromise;
  const p = invoke<AiSettings>("ai_settings")
    .then((raw) => ({ ok: true as const, settings: normalize(raw) }))
    .catch((e) => ({ ok: false as const, settings: emptySettings(), error: e instanceof Error ? e.message : String(e) }))
    .then((loaded) => {
      if (!loaded.ok) {
        // 读失败：先按空设置显示（不卡住界面），但标记下来，任何保存都先重新读一次，读不到就不写
        if (!state || loadFailed) {
          state = loaded.settings;
          loadFailed = true;
        }
        setMeta({ saveError: `读取失败：${loaded.error}` });
        return state;
      }
      const { settings, changed } = migrateAiSettings(loaded.settings);
      state = settings;
      if (loadFailed) {
        loadFailed = false;
        meta = { ...meta, saveError: null };
      }
      emit();
      if (changed) void persist();
      return settings;
    })
    .finally(() => {
      if (loadPromise === p) loadPromise = null;
    });
  loadPromise = p;
  return p;
}

/** 主进程是新版（能存模型列表与 protocol） */
export const isV2 = () => state?.version === 2;

/* ---------------- 保存 ---------------- */

function persist(): Promise<void> {
  const snapshot = state;
  if (!snapshot) return Promise.resolve();
  if (loadFailed) {
    setMeta({ saveError: "读取失败：没能读到现有的 AI 设置，这次修改只在本次运行里有效" });
    return Promise.resolve();
  }
  const run = saveChain.then(() => invoke("save_ai_settings", { settings: snapshot })).then(
    () => {
      if (meta.saveError) setMeta({ saveError: null });
    },
    (e) => {
      setMeta({ saveError: `保存失败：${e instanceof Error ? e.message : String(e)}` });
    },
  );
  saveChain = run;
  return run;
}

/** 「重试」：读失败时先重新读（读到了就以文件为准，本次运行里的改动丢弃）；否则重存一次 */
export async function retrySave(): Promise<void> {
  if (loadFailed) {
    await loadAiSettings(true);
    return;
  }
  return persist();
}

/** 读入失败了（界面按空设置显示，不会写盘） */
export const aiSettingsLoadFailed = () => loadFailed;

/**
 * 乐观更新 + 串行保存。fn 返回同一个对象表示没有变化（不保存）。
 * save = false：只改内存（旧版主进程存不下的模型列表）。
 */
export async function updateAiSettings(fn: (s: AiSettings) => AiSettings, opts: { save?: boolean | ((next: AiSettings) => boolean) } = {}): Promise<void> {
  const base = state ?? (await loadAiSettings());
  const next = fn(base);
  if (next === base) return;
  state = next;
  emit();
  const save = typeof opts.save === "function" ? opts.save(next) : opts.save ?? true;
  if (save) await persist();
}

const clean = <T extends Record<string, any>>(obj: T): T => {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
};

function tagAuto(bound: Purpose[]) {
  if (!bound.length) return;
  setMeta({ autoTags: [...new Set([...meta.autoTags, ...bound])] });
}
function untag(purpose: Purpose) {
  if (meta.autoTags.includes(purpose)) setMeta({ autoTags: meta.autoTags.filter((p) => p !== purpose) });
}

/**
 * 改一个服务的部分字段；autoBind = 这是它第一次拿到列表，顺带给没设置的用途挑模型（同一次保存）。
 * memoryOnly = 只改内存（旧版主进程存不下模型列表）；顺带选好了用途时照常保存。
 */
export async function patchProvider(
  id: string,
  patch: Partial<ProviderEntry>,
  opts: { autoBind?: boolean; memoryOnly?: boolean } = {},
): Promise<Purpose[]> {
  let bound: Purpose[] = [];
  await updateAiSettings(
    (s) => {
      const current = s.providers.find((p) => p.id === id);
      if (!current) return s;
      const entry = clean({ ...current, ...patch });
      let next: AiSettings = { ...s, providers: s.providers.map((p) => (p.id === id ? entry : p)) };
      if (opts.autoBind) {
        const r = autoBindContexts(next, entry, { peek });
        next = { ...next, contexts: r.contexts };
        bound = r.bound;
      }
      return next;
    },
    { save: () => !opts.memoryOnly || bound.length > 0 },
  );
  tagAuto(bound);
  return bound;
}

/**
 * 新增或保存一个服务。binds = 对话框里从模型行菜单选的「用于 …」（随保存一起生效）；
 * autoBind = 首次获取 / 新加 CLI 后替没设置的用途挑模型。返回被自动选择的用途。
 */
export async function upsertProvider(
  entry: ProviderEntry,
  opts: { autoBind?: boolean; binds?: Partial<Record<Purpose, string>>; clear?: Purpose[] } = {},
): Promise<Purpose[]> {
  let bound: Purpose[] = [];
  const cleaned = clean(entry);
  await updateAiSettings((s) => {
    const exists = s.providers.some((p) => p.id === cleaned.id);
    const providers = exists ? s.providers.map((p) => (p.id === cleaned.id ? cleaned : p)) : [...s.providers, cleaned];
    let next: AiSettings = { ...s, providers };
    // 更换了服务商：绑在这个服务上、新服务商没有的模型清掉（之后的自动绑定会从新列表里重新挑）
    if (opts.clear?.length) {
      const contexts = { ...next.contexts };
      for (const p of opts.clear) contexts[p] = { providerId: "", model: "" };
      next = { ...next, contexts };
    }
    for (const [purpose, model] of Object.entries(opts.binds ?? {}) as [Purpose, string][]) {
      next = { ...next, contexts: bindContexts(next, purpose, { providerId: cleaned.id, model }) };
    }
    if (opts.autoBind) {
      const r = autoBindContexts(next, cleaned, { peek });
      next = { ...next, contexts: r.contexts };
      bound = r.bound;
    }
    return next;
  });
  for (const p of [...(Object.keys(opts.binds ?? {}) as Purpose[]), ...(opts.clear ?? [])]) untag(p);
  tagAuto(bound);
  return bound;
}

/** 删除服务：绑在它上面的用途清成空（不改绑到别的服务）；promptAddons 原样保留 */
export async function removeProvider(id: string): Promise<void> {
  const before = state;
  await updateAiSettings((s) => {
    if (!s.providers.some((p) => p.id === id)) return s;
    const contexts = { ...s.contexts };
    for (const p of PURPOSES) {
      const sel = contexts[p];
      if (sel?.providerId === id || (!sel && resolveContext(s, p)?.entry.id === id)) contexts[p] = { providerId: "", model: "" };
    }
    for (const key of Object.keys(contexts)) {
      if (contexts[key]?.providerId === id) contexts[key] = { providerId: "", model: "" };
    }
    return { ...s, providers: s.providers.filter((p) => p.id !== id), contexts };
  });
  // 被清空的用途不再显示「已自动选择」
  if (before) for (const p of PURPOSES) if (resolveContext(before, p)?.entry.id === id) untag(p);
}

/** follow-chat = 动态归纳跟随对话；none = 不使用（图片生成可以不设置） */
export type BindSelection = { providerId: string; model: string } | "follow-chat" | "none";

function bindContexts(s: AiSettings, purpose: Purpose, sel: BindSelection): Record<string, ContextSel> {
  if (sel === "follow-chat") return { ...s.contexts, segments: { providerId: "", model: "" } };
  if (sel === "none") return { ...s.contexts, [purpose]: { providerId: "", model: "" } };
  const entry = s.providers.find((p) => p.id === sel.providerId);
  if (!entry) return s.contexts;
  const contexts = { ...s.contexts, [purpose]: selWithPrices(entry, sel.model.trim(), peek) };
  // 改对话时，原本跟随对话的归纳继续跟随（旧数据里归纳可能还挂着原来的服务 id）
  if (purpose === "chat" && followsChat(s)) contexts.segments = { providerId: "", model: "" };
  return contexts;
}

/**
 * 给用途选模型：服务和模型一次写进去（一次保存），单价按 models.dev 重填（查不到就清空；CLI 不带单价）。
 * addManual = 选择器里「手动输入模型 ID」：同时把它作为手动模型加进那个服务的列表。
 */
export async function bindPurpose(purpose: Purpose, sel: BindSelection, opts: { addManual?: boolean } = {}): Promise<void> {
  await updateAiSettings((s) => {
    let next = s;
    if (opts.addManual && typeof sel === "object" && sel.model.trim()) {
      const id = sel.model.trim();
      next = {
        ...next,
        providers: next.providers.map((p) => {
          // 已经在（拉到的或手动加过的）列表里就不重复加
          if (p.id !== sel.providerId) return p;
          return { ...p, models: withManualModel(p.models, id) };
        }),
      };
    }
    return { ...next, contexts: bindContexts(next, purpose, sel) };
  });
  untag(purpose);
}

/** 修改某用途的估算单价；"auto" = 恢复 models.dev 的价格 */
export async function setPurposePrices(purpose: Purpose, prices: { input?: number; output?: number } | "auto"): Promise<void> {
  await updateAiSettings((s) => {
    const sel = s.contexts[purpose];
    if (!sel?.providerId) return s;
    const entry = s.providers.find((p) => p.id === sel.providerId);
    if (!entry) return s;
    const next: ContextSel =
      prices === "auto"
        ? selWithPrices(entry, sel.model, peek)
        : clean({ providerId: sel.providerId, model: sel.model, inputPricePerMillion: prices.input, outputPricePerMillion: prices.output });
    return { ...s, contexts: { ...s.contexts, [purpose]: next } };
  });
}

/** models.dev 目录到了以后：给有模型、缺单价的用途补上单价（与旧 AI 页逻辑一致） */
export async function fillMissingPrices(): Promise<void> {
  await updateAiSettings((s) => {
    let changed = false;
    const contexts = Object.fromEntries(
      Object.entries(s.contexts).map(([key, sel]) => {
        if (!sel?.model?.trim() || (sel.inputPricePerMillion != null && sel.outputPricePerMillion != null)) return [key, sel];
        const entry = s.providers.find((p) => p.id === sel.providerId);
        if (!entry || protocolOf(entry) === "cli") return [key, sel];
        const cost = peek(sel.model, entry)?.cost;
        if (!cost || (cost.input == null && cost.output == null)) return [key, sel];
        changed = true;
        return [
          key,
          { ...sel, inputPricePerMillion: sel.inputPricePerMillion ?? cost.input, outputPricePerMillion: sel.outputPricePerMillion ?? cost.output },
        ];
      }),
    );
    return changed ? { ...s, contexts } : s;
  });
}

/* ---------------- 动态归纳里的浏览器扩展信息（ai.json 的 browserContext） ---------------- */

/**
 * 存在 ai.json 的 browserContext 里（主进程的 parseAiSettings 要认这个键，否则存不下来）：
 * - use：在归纳中使用浏览器扩展信息（站点名 + 标签标题）。没写过 = 默认开；扩展从没连接过时本来就没有数据，
 *   设置页把开关禁用、写「扩展未连接」。
 * - searchesAndDownloads：包含搜索词和下载。默认关：截图里不一定有，而且会发给所选的服务商（服务商在远程时离开本机）。
 * 后台归纳（segments.ts）每次自己读 ai.json，用同一个 browserAiSettingsOf / effectiveBrowserAi 取值。
 */
export type BrowserAiSettings = { use?: boolean; searchesAndDownloads?: boolean };

export function browserAiSettingsOf(s: AiSettings | null | undefined): BrowserAiSettings {
  const raw = (s as { browserContext?: unknown } | null | undefined)?.browserContext;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: BrowserAiSettings = {};
  if (typeof r.use === "boolean") out.use = r.use;
  if (typeof r.searchesAndDownloads === "boolean") out.searchesAndDownloads = r.searchesAndDownloads;
  return out;
}

/**
 * 实际生效的值。available = 扩展连接过、而且「设置 › 浏览器」没有关掉接收（设置页按 browser_sources / browser_settings 判断）；
 * 后台归纳传 true —— 没有数据或关了接收时，数据层本来就什么都不给。
 */
export function effectiveBrowserAi(s: AiSettings | null | undefined, available = true): { use: boolean; searchesAndDownloads: boolean } {
  const b = browserAiSettingsOf(s);
  const use = available && b.use !== false;
  return { use, searchesAndDownloads: use && b.searchesAndDownloads === true };
}

/**
 * 扩展连接过：browser_sources 里有正常的来源。anon- 来源和没报浏览器的来源不算（手动冒烟测试之类），
 * 和「设置 › 浏览器」的显示规则一致。
 */
export function extensionEverConnected(rows: unknown): boolean {
  if (!Array.isArray(rows)) return false;
  return rows.some((r) => {
    if (!r || typeof r !== "object") return false;
    const { source, browser } = r as { source?: unknown; browser?: unknown };
    return typeof browser === "string" && browser.trim() !== "" && typeof source === "string" && source !== "" && !source.startsWith("anon-");
  });
}

/** 改浏览器信息的开关（整份保存，promptAddons / version 不丢） */
export async function setBrowserAi(patch: BrowserAiSettings): Promise<void> {
  await updateAiSettings((s) => {
    const cur = browserAiSettingsOf(s);
    const next = clean({ ...cur, ...patch });
    if (next.use === cur.use && next.searchesAndDownloads === cur.searchesAndDownloads) return s;
    return { ...s, browserContext: next } as AiSettings;
  });
}

/* ---------------- 跨页面请求 ---------------- */

/** 「去修复」：让设置页的 AI 分区打开这个服务的编辑框（并聚焦密钥） */
export function requestEditService(id: string, focus?: "key") {
  setMeta({ editRequest: { id, focus, n: (meta.editRequest?.n ?? 0) + 1 } });
}
export function takeEditRequest(): AiMeta["editRequest"] {
  const r = meta.editRequest;
  if (r) meta = { ...meta, editRequest: null };
  return r;
}
/* ---------------- React ---------------- */

/** 订阅 AI 设置；第一次用到时自动读入（读入前为 null；上次读失败的话再读一次） */
export function useAiSettings(): AiSettings | null {
  const s = useSyncExternalStore(subscribeAiSettings, getAiSettingsSnapshot);
  useEffect(() => {
    if (!state) void loadAiSettings();
    else if (loadFailed) void loadAiSettings(true);
  }, []);
  return s;
}

export function useAiMeta(): AiMeta {
  return useSyncExternalStore(subscribeAiSettings, getAiMeta);
}
