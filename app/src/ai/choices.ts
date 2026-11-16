/**
 * 模型「能不能用来做这件事」：能力合并、分组排序、按用途过滤、首次获取后的自动绑定。
 *
 * 能力优先级：用户标记（override）> 上游声明（caps）> models.dev 目录。认不出就是 undefined，
 * 界面显示「—」，**不按名字猜能力**。名字正则只用来分组（对话 / 图像 / 嵌入 / 语音 …）。
 * 纯函数（目录查询可注入），单测见 choices.test.ts。
 */
import { catalogRevision, peekModelCatalog, type ModelCatalogMeta } from "./catalog";
import { cliBrand, cliMetaOf, cliMetaRevision } from "./cliInfo";
import { protocolOf } from "./presets";
import {
  followsChat,
  resolveContext,
  supportsImages,
  type AiSettings,
  type ContextSel,
  type ModelKind,
  type ProviderEntry,
  type Purpose,
  type SavedModel,
} from "./provider";
import type { ListedModel } from "./modelList";

export type Peek = (id: string, entry?: Pick<ProviderEntry, "provider" | "baseUrl" | "name"> | null) => ModelCatalogMeta | null;

/* ---------------- 分组（只用于分组，不产生能力徽标） ---------------- */

export function classifyKind(id: string): ModelKind {
  if (/rerank/i.test(id)) return "rerank";
  if (/embed|bge-|\be5-|gte-/i.test(id)) return "embedding";
  if (/whisper|tts|audio|transcri|speech/i.test(id)) return "audio";
  if (/moderation|guard/i.test(id)) return "moderation";
  if (/dall-e|gpt-image|imagen|flux|kolors|stable-diffusion|sdxl|seedream|cogview|wanx|text-to-image/i.test(id)) return "image";
  return "chat";
}

const KIND_ORDER: Record<ModelKind, number> = { chat: 0, image: 1, embedding: 2, audio: 3, rerank: 4, moderation: 5, other: 6 };

/* ---------------- 能力合并 ---------------- */

export type EffectiveModel = {
  id: string;
  kind: ModelKind;
  vision?: boolean;
  imageOut?: boolean;
  toolCall?: boolean;
  reasoning?: boolean;
  contextTokens?: number;
  priceIn?: number;
  priceOut?: number;
  releaseDate?: string;
  manual?: boolean;
  missing?: boolean;
  /** 用户手动标记过能不能看图 */
  visionOverride?: boolean;
  /** CLI 的「默认模型」伪行（id = ""） */
  cliDefault?: boolean;
};

export function effectiveModel(saved: SavedModel, entry: ProviderEntry | null, peek: Peek = peekModelCatalog): EffectiveModel {
  const meta = saved.id ? peek(saved.id, entry) : null;
  const caps = saved.caps ?? {};
  const inputs = meta?.inputModalities ?? [];
  const outputs = meta?.outputModalities ?? [];
  const metaVision = meta && inputs.length ? inputs.includes("image") : undefined;
  const metaImageOut = meta && outputs.length ? outputs.includes("image") : undefined;
  const catalogKind: ModelKind | undefined = metaImageOut && !outputs.includes("text") ? "image" : undefined;
  const out: EffectiveModel = {
    id: saved.id,
    kind: caps.kind ?? catalogKind ?? classifyKind(saved.id),
    vision: saved.override?.vision ?? caps.vision ?? metaVision,
    imageOut: caps.imageOut ?? metaImageOut,
    toolCall: caps.toolCall ?? meta?.toolCall,
    reasoning: caps.reasoning ?? meta?.reasoning,
    contextTokens: caps.contextTokens ?? meta?.contextTokens,
    priceIn: meta?.cost?.input,
    priceOut: meta?.cost?.output,
    releaseDate: meta?.releaseDate,
  };
  if (saved.manual) out.manual = true;
  if (saved.missing) out.missing = true;
  if (typeof saved.override?.vision === "boolean") out.visionOverride = saved.override.vision;
  return out;
}

/**
 * 这个服务上的这个模型能不能看图：用户手动标记 > 上游声明 > models.dev 目录；都没说为 undefined（不按名字猜）。
 * 只用于 API 服务（CLI 的能力看 cliInfo）
 */
export function modelVision(entry: ProviderEntry, modelId: string, peek: Peek = peekModelCatalog): boolean | undefined {
  if (!modelId) return undefined;
  const saved = entry.models?.find((m) => m.id === modelId) ?? { id: modelId };
  return effectiveModel(saved, entry, peek).vision;
}

export function sortChoices<T extends Pick<EffectiveModel, "id" | "kind" | "releaseDate">>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const k = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (k) return k;
    if (a.releaseDate !== b.releaseDate) {
      if (!a.releaseDate) return 1;
      if (!b.releaseDate) return -1;
      return a.releaseDate < b.releaseDate ? 1 : -1;
    }
    return a.id.localeCompare(b.id, undefined, { numeric: true });
  });
}

/**
 * CLI 的列表：「跟随 CLI 配置」伪行（id = ""）+ 从 CLI 拉到并保存的模型（含手动添加）。
 * 没有任何内置的模型名：从没拉过就只有默认行。
 */
export function cliModelList(entry: ProviderEntry, session?: SavedModel[]): SavedModel[] {
  return [{ id: "" }, ...(session ?? entry.models ?? []).filter((m) => m.id)];
}

/** 已知的模型列表（undefined = 从没获取过；CLI 永远至少有默认行） */
export function savedListOf(entry: ProviderEntry, session?: SavedModel[]): SavedModel[] | undefined {
  if (protocolOf(entry) === "cli") return cliModelList(entry, session);
  return session ?? entry.models;
}

/** 列表拉到过没有（CLI 看有没有保存过拉到的列表） */
export const listKnownOf = (entry: ProviderEntry, session?: SavedModel[]) => (session ?? entry.models) !== undefined;

/**
 * 结果缓存：按「已保存的列表数组」本身记住（列表不可变，换了就是新数组），
 * 再对上影响目录匹配的字段（服务商 / 地址 / 名称）和目录版本。模型表、选择器、用途行每次渲染都会调用。
 */
const effCache = new WeakMap<object, { key: string; out: EffectiveModel[] }>();

const noCatalog: Peek = () => null;

/** 一个服务的全部模型（已合并能力、已排序；CLI 的默认模型永远在第一位，其余保持 CLI 给的顺序） */
export function effectiveModels(entry: ProviderEntry, opts: { session?: SavedModel[]; peek?: Peek } = {}): EffectiveModel[] {
  const isCli = protocolOf(entry) === "cli";
  const source = opts.session ?? entry.models;
  const cacheable = !opts.peek && !!source;
  // CLI 的默认行跟着 CLI 现在的默认模型走（元数据在内存里，变了要重算）
  const key = cacheable ? `${isCli ? `cli|${cliMetaRevision()}` : "api"}|${entry.provider}|${entry.baseUrl}|${entry.name}|${catalogRevision()}` : "";
  if (cacheable) {
    const hit = effCache.get(source);
    if (hit && hit.key === key) return hit.out;
  }
  const list = savedListOf(entry, opts.session) ?? [];
  // CLI 只认它自己报告的（上下文、看图）：不拿 models.dev 的目录去套（订阅制没有单价，别名也对不上）
  const out = isCli
    ? list.map((m) => (m.id ? { ...effectiveModel(m, entry, noCatalog), kind: "chat" as ModelKind } : cliDefaultRow(entry, list)))
    : sortChoices(list.map((m) => effectiveModel(m, entry, opts.peek)));
  if (cacheable) effCache.set(source, { key, out });
  return out;
}

/**
 * CLI 的「跟随 CLI 配置」行：能力跟着 CLI 现在的默认模型（已保存的那一行优先，其次内存里的元数据）。
 * 不知道默认模型是谁时什么都不标（不按名字猜）。
 */
function cliDefaultRow(entry: ProviderEntry, list: SavedModel[]): EffectiveModel {
  const row: EffectiveModel = { id: "", kind: "chat", cliDefault: true };
  const meta = cliMetaOf(entry);
  const id = meta?.defaultModel;
  if (!id) return row;
  const saved = list.find((m) => m.id === id);
  const info = meta.models.find((m) => m.id === id);
  const vision = saved?.override?.vision ?? saved?.caps?.vision ?? info?.vision;
  const ctx = saved?.caps?.contextTokens ?? info?.contextTokens;
  if (typeof vision === "boolean") row.vision = vision;
  if (ctx) row.contextTokens = ctx;
  return row;
}

/** 选择器 / 模型表搜索用的文字：默认行按它显示的内容（品牌、默认模型）也能搜到 */
export function modelSearchText(m: EffectiveModel, entry: ProviderEntry): string {
  if (!m.cliDefault) return `${m.id} ${entry.name}`;
  const meta = cliMetaOf(entry);
  return `${cliBrand(entry)} 跟随 配置 follow config default ${meta?.defaultModel ?? ""} ${entry.name}`;
}

/* ---------------- 合并获取结果 ---------------- */

/**
 * 上游列表 + 已保存列表 → 新列表：
 * 上游顺序为准并带上游 caps、保留用户的 override；上游不再列出的，被用着或改过能力就标 missing 留下，否则丢弃；
 * 手动添加的没被列出就留在后面，被列出了就转成上游项（去掉 manual）。
 */
export function mergeModels(saved: SavedModel[] | undefined, upstream: ListedModel[], boundIds: Set<string>): SavedModel[] {
  const prev = new Map((saved ?? []).map((m) => [m.id, m]));
  const listed = new Set(upstream.map((m) => m.id));
  const out: SavedModel[] = upstream.map((u) => {
    const item: SavedModel = { id: u.id };
    if (u.caps && Object.keys(u.caps).length) item.caps = { ...u.caps };
    const p = prev.get(u.id);
    if (p?.override && typeof p.override.vision === "boolean") item.override = { vision: p.override.vision };
    return item;
  });
  for (const p of saved ?? []) {
    if (listed.has(p.id)) continue;
    if (p.manual) {
      const item: SavedModel = { id: p.id, manual: true };
      if (p.caps) item.caps = p.caps;
      if (p.override) item.override = p.override;
      out.push(item);
    } else if (boundIds.has(p.id) || p.override) {
      const item: SavedModel = { id: p.id, missing: true };
      if (p.caps) item.caps = p.caps;
      if (p.override) item.override = p.override;
      out.push(item);
    }
  }
  return out;
}

export const sameModels = (a: SavedModel[] | undefined, b: SavedModel[] | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** 在 list 里加一个手动模型（已存在就原样返回） */
export function withManualModel(list: SavedModel[] | undefined, id: string): SavedModel[] {
  const clean = id.trim();
  const base = list ?? [];
  if (!clean || base.some((m) => m.id === clean)) return base;
  return [...base, { id: clean, manual: true }];
}

/* ---------------- 用途 ---------------- */

export const PURPOSES: Purpose[] = ["chat", "segments", "images"];

/** 某服务上被用途绑定的模型 id（跟随对话时算对话那条） */
export function boundModelIds(s: AiSettings, providerId: string): Set<string> {
  const ids = new Set<string>();
  for (const p of PURPOSES) {
    const r = resolveContext(s, p);
    if (r && r.entry.id === providerId && r.model && (p !== "images" || s.contexts?.images?.providerId)) ids.add(r.model);
  }
  return ids;
}

/** 哪些用途正在用这个服务（徽标、删除确认用） */
export function purposesUsing(s: AiSettings, providerId: string): Purpose[] {
  return PURPOSES.filter((p) => {
    const r = resolveContext(s, p);
    if (!r || r.entry.id !== providerId) return false;
    if (p === "images") return !!s.contexts?.images?.providerId && !!r.model;
    return protocolOf(r.entry) === "cli" || !!r.model;
  });
}

export type Bucket = "show" | "unknown" | "hidden";

/** 用途的默认过滤（only = 筛选开关开着） */
export function bucketFor(purpose: Purpose, m: EffectiveModel, entry: ProviderEntry, only: boolean): Bucket {
  if (!only) return "show";
  if (purpose === "chat") return m.kind === "chat" ? "show" : "hidden";
  if (purpose === "images") return m.kind === "image" ? "show" : "hidden";
  // 动态归纳：要能看图；CLI 只有明确说了不能看图的才藏起来（默认行和没声明的照常显示）
  if (protocolOf(entry) === "cli") return m.vision === false ? "hidden" : "show";
  if (m.kind !== "chat") return "hidden";
  if (m.vision === true) return "show";
  if (m.vision === false) return "hidden";
  return "unknown";
}

export function recommend(purpose: Purpose, models: EffectiveModel[]): EffectiveModel | undefined {
  if (purpose === "chat") return models.find((m) => m.kind === "chat" && m.toolCall === true) ?? models.find((m) => m.kind === "chat");
  if (purpose === "segments") return models.find((m) => m.kind === "chat" && m.vision === true);
  return models.find((m) => m.kind === "image");
}

/** 绑定写入的 ContextSel：带上 models.dev 单价（CLI 不带） */
export function selWithPrices(entry: ProviderEntry, model: string, peek: Peek = peekModelCatalog): ContextSel {
  const sel: ContextSel = { providerId: entry.id, model };
  if (protocolOf(entry) === "cli" || !model) return sel;
  const cost = peek(model, entry)?.cost;
  if (cost?.input != null) sel.inputPricePerMillion = cost.input;
  if (cost?.output != null) sel.outputPricePerMillion = cost.output;
  return sel;
}

/**
 * 对话用途「没设置」：解析不到，或者解析到的 API 服务没有模型。
 * entryId：从没写过对话用途、靠「第一个服务」兜底解析到的正是这个服务时，也当没设置（写成显式绑定）。
 */
export function chatUnset(s: AiSettings, entryId?: string): boolean {
  const r = resolveContext(s, "chat");
  if (!r) return true;
  if (protocolOf(r.entry) !== "cli" && !r.model) return true;
  return !!entryId && !s.contexts?.chat?.providerId && r.entry.id === entryId;
}

/**
 * 图片生成「没设置」（可以替用户挑一个）：从没写过，或者旧数据里挂着服务却没有模型 / 服务已不存在。
 * 写成空的 `{providerId: ""}`（用户选了「不使用」，或者删掉了原来的服务）算用户的决定：
 * 生图会花钱，不再自动替他打开。
 */
export function imagesUnset(s: AiSettings): boolean {
  const sel = s.contexts?.images;
  if (!sel) return true;
  if (!sel.providerId) return false;
  return !sel.model?.trim() || !s.providers.some((p) => p.id === sel.providerId);
}

/**
 * 服务第一次拿到模型列表（或新加了 CLI）后，替还没设置的用途挑一个：
 * 1. 对话没设置：API 选第一个能调工具的对话模型（没有就第一个对话模型）；CLI 用默认模型。
 * 2. 只有本次刚绑了对话、且动态归纳跟随对话时：对话模型不确定能看图、这个服务又有确定能看图的模型，就给归纳单独选它。
 * 3. 图片生成没设置、协议支持：选第一个图片模型。
 */
export function autoBindContexts(
  s: AiSettings,
  entry: ProviderEntry,
  opts: { session?: SavedModel[]; peek?: Peek } = {},
): { contexts: Record<string, ContextSel>; bound: Purpose[] } {
  const contexts = { ...s.contexts };
  const bound: Purpose[] = [];
  const isCli = protocolOf(entry) === "cli";
  const models = effectiveModels(entry, opts);
  const segFollowed = followsChat(s);

  if (chatUnset(s, entry.id)) {
    if (isCli) {
      contexts.chat = { providerId: entry.id, model: "" };
      bound.push("chat");
    } else {
      const pick = recommend("chat", models);
      if (pick) {
        contexts.chat = selWithPrices(entry, pick.id, opts.peek);
        bound.push("chat");
        if (segFollowed) {
          // 保持「跟随对话」：旧数据里归纳可能还挂着原来的服务 id
          contexts.segments = { providerId: "", model: "" };
          if (pick.vision !== true) {
            const vision = recommend("segments", models);
            if (vision) {
              contexts.segments = selWithPrices(entry, vision.id, opts.peek);
              bound.push("segments");
            }
          }
        }
      }
    }
    if (isCli && segFollowed) contexts.segments = { providerId: "", model: "" };
  }

  if (imagesUnset(s) && supportsImages(entry)) {
    const pick = recommend("images", models);
    if (pick) {
      contexts.images = selWithPrices(entry, pick.id, opts.peek);
      bound.push("images");
    }
  }
  return { contexts, bound };
}

/* ---------------- 选择器小节 ---------------- */

export type ChoiceSection = {
  entry: ProviderEntry;
  /** 列表拉到过（CLI 没拉过时只有默认行） */
  listKnown: boolean;
  shown: EffectiveModel[];
  /** 动态归纳：能力未知的放折叠区 */
  unknown: EffectiveModel[];
  hidden: number;
  total: number;
};

export function matchesQuery(text: string, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = text.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/**
 * 某用途在选择器里的全部小节。图片生成只列支持图片接口的服务（其余计入 unsupported）。
 * 搜索按「模型 id + 服务名」匹配，所有词都要命中。
 */
export function choiceSections(
  s: AiSettings,
  purpose: Purpose,
  opts: { only: boolean; query?: string; peek?: Peek; sessionOf?: (id: string) => SavedModel[] | undefined } = { only: true },
): { sections: ChoiceSection[]; hiddenTotal: number; unsupported: number } {
  const sections: ChoiceSection[] = [];
  let hiddenTotal = 0;
  let unsupported = 0;
  const query = opts.query?.trim() ?? "";
  for (const entry of s.providers) {
    if (purpose === "images" && !supportsImages(entry)) {
      unsupported += 1;
      continue;
    }
    const session = opts.sessionOf?.(entry.id);
    const listKnown = listKnownOf(entry, session);
    const all = effectiveModels(entry, { session, peek: opts.peek });
    const section: ChoiceSection = { entry, listKnown, shown: [], unknown: [], hidden: 0, total: all.length };
    for (const m of all) {
      if (query && !matchesQuery(modelSearchText(m, entry), query)) continue;
      const bucket = bucketFor(purpose, m, entry, opts.only);
      if (bucket === "show") section.shown.push(m);
      else if (bucket === "unknown") section.unknown.push(m);
      else section.hidden += 1;
    }
    hiddenTotal += section.hidden;
    sections.push(section);
  }
  return { sections, hiddenTotal, unsupported };
}

/* ---------------- 展示 ---------------- */

/** 128K / 1M / — */
export function contextText(tokens?: number): string {
  if (!tokens) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  const k = tokens / 1000;
  return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
}

const money = (v: number) => {
  if (v === 0) return "0";
  if (v >= 10) return String(Number(v.toFixed(1)));
  if (v >= 1) return String(Number(v.toFixed(2)));
  return String(Number(v.toPrecision(2)));
};

/** $1.25 / $10，未知返回 null */
export function priceText(input?: number, output?: number): string | null {
  if (input == null && output == null) return null;
  return `$${input != null ? money(input) : "—"} / $${output != null ? money(output) : "—"}`;
}
