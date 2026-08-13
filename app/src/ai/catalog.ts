/**
 * models.dev 元数据目录（与安卓 ModelsDevCatalogService 同源）。
 *
 * Logo 仍由本地 SVG 根据模型名匹配；这里仅补全上下文上限、价格和能力。
 * 目录缓存在 localStorage，离线启动也能立即拿到上一次的数据。
 */
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { ProviderEntry } from "./provider";

const URL = "https://models.dev/api.json";
const CACHE_KEY = "screenmemo.models-dev.v1";
const CACHE_MS = 7 * 24 * 60 * 60 * 1_000;

export type ModelCatalogMeta = {
  providerId: string;
  providerName: string;
  id: string;
  name: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  toolCall?: boolean;
  structuredOutput?: boolean;
  inputModalities: string[];
  outputModalities: string[];
  cost: Record<string, number>;
  contextTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
};

type CompactModelRow = [
  string,
  string,
  string,
  string,
  string | null,
  boolean | null,
  boolean | null,
  boolean | null,
  boolean | null,
  string[],
  string[],
  Record<string, number>,
  number | null,
  number | null,
  number | null,
];
type CatalogCache = { fetchedAt: number; models: CompactModelRow[] };

let loadedCache = false;
let fetchedAt = 0;
let index = new Map<string, ModelCatalogMeta[]>();
let allModels: ModelCatalogMeta[] = [];
let loading: Promise<number> | null = null;

const numberValue = (value: unknown): number | undefined => {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(number) && number > 0 ? number : undefined;
};
const record = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;

const dequalify = (value: string) => {
  let text = value.trim().toLowerCase().replace(/^models\//, "").split(/[?#]/, 1)[0];
  const slash = text.lastIndexOf("/");
  const colon = text.lastIndexOf(":");
  if (colon > slash) text = text.slice(0, colon);
  return text;
};
const canonical = (value: string) => {
  const text = dequalify(value);
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
};
const folded = (value: string) => value.replace(/[._]+/g, "-").replace(/-{2,}/g, "-");

function claudeAlias(value: string): string | null {
  const parts = folded(canonical(value)).match(/[a-z0-9]+/g) ?? [];
  if (parts.length < 4 || parts[0] !== "claude") return null;
  const families = new Set(["sonnet", "opus", "haiku"]);
  for (let index = 2; index < parts.length; index += 1) {
    if (!families.has(parts[index]) || !parts.slice(1, index).every((item) => /^\d+$/.test(item))) continue;
    return ["claude", parts[index], ...parts.slice(1, index), ...parts.slice(index + 1)].join("-");
  }
  return null;
}

function lookupKeys(value: string): string[] {
  const raw = value.trim().toLowerCase();
  const values = [raw, raw.replace(/^models\//, ""), dequalify(raw), canonical(raw)];
  const alias = claudeAlias(raw);
  if (alias) values.push(alias);
  return [...new Set(values.flatMap((item) => [item, folded(item)]).filter(Boolean))];
}

function addIndex(key: string, meta: ModelCatalogMeta) {
  for (const value of lookupKeys(key)) {
    const rows = index.get(value) ?? [];
    if (!rows.some((item) => item.providerId === meta.providerId && item.id === meta.id)) rows.push(meta);
    index.set(value, rows);
  }
}

function parseProviders(input: unknown): number {
  const providers = record(input);
  if (!providers) return 0;
  index = new Map();
  allModels = [];
  let count = 0;
  for (const [providerId, providerRaw] of Object.entries(providers)) {
    const provider = record(providerRaw);
    const models = record(provider?.models);
    if (!provider || !models) continue;
    const providerName = String(provider.name || providerId);
    for (const [fallbackId, modelRaw] of Object.entries(models)) {
      const model = record(modelRaw);
      if (!model) continue;
      const limits = record(model.limit) ?? {};
      const modalities = record(model.modalities) ?? {};
      const rawCost = record(model.cost) ?? {};
      const cost = Object.fromEntries(
        Object.entries(rawCost)
          .map(([key, value]) => [key, Number(value)] as const)
          .filter(([, value]) => Number.isFinite(value) && value >= 0),
      );
      const id = String(model.id || fallbackId).trim();
      if (!id) continue;
      const meta: ModelCatalogMeta = {
        providerId: providerId.toLowerCase(),
        providerName,
        id,
        name: String(model.name || id),
        family: typeof model.family === "string" ? model.family : undefined,
        attachment: typeof model.attachment === "boolean" ? model.attachment : undefined,
        reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
        toolCall: typeof model.tool_call === "boolean" ? model.tool_call : undefined,
        structuredOutput: typeof model.structured_output === "boolean" ? model.structured_output : undefined,
        inputModalities: Array.isArray(modalities.input) ? modalities.input.map(String) : [],
        outputModalities: Array.isArray(modalities.output) ? modalities.output.map(String) : [],
        cost,
        contextTokens: numberValue(limits.context),
        inputTokens: numberValue(limits.input),
        outputTokens: numberValue(limits.output),
      };
      addIndex(id, meta);
      addIndex(meta.name, meta);
      addIndex(`${meta.providerId}/${id}`, meta);
      allModels.push(meta);
      count += 1;
    }
  }
  return count;
}

function compactRow(meta: ModelCatalogMeta): CompactModelRow {
  return [
    meta.providerId,
    meta.providerName,
    meta.id,
    meta.name,
    meta.family ?? null,
    meta.attachment ?? null,
    meta.reasoning ?? null,
    meta.toolCall ?? null,
    meta.structuredOutput ?? null,
    meta.inputModalities,
    meta.outputModalities,
    meta.cost,
    meta.contextTokens ?? null,
    meta.inputTokens ?? null,
    meta.outputTokens ?? null,
  ];
}

function parseCachedRows(rows: CompactModelRow[]) {
  index = new Map();
  allModels = [];
  for (const row of rows) {
    if (!Array.isArray(row) || !row[0] || !row[2]) continue;
    const meta: ModelCatalogMeta = {
      providerId: row[0],
      providerName: row[1] || row[0],
      id: row[2],
      name: row[3] || row[2],
      family: row[4] ?? undefined,
      attachment: row[5] ?? undefined,
      reasoning: row[6] ?? undefined,
      toolCall: row[7] ?? undefined,
      structuredOutput: row[8] ?? undefined,
      inputModalities: Array.isArray(row[9]) ? row[9] : [],
      outputModalities: Array.isArray(row[10]) ? row[10] : [],
      cost: record(row[11]) ?? {},
      contextTokens: numberValue(row[12]),
      inputTokens: numberValue(row[13]),
      outputTokens: numberValue(row[14]),
    };
    addIndex(meta.id, meta);
    addIndex(meta.name, meta);
    addIndex(`${meta.providerId}/${meta.id}`, meta);
    allModels.push(meta);
  }
}

function ensureLocalCache() {
  if (loadedCache) return;
  loadedCache = true;
  if (typeof localStorage === "undefined") return;
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null") as CatalogCache | null;
    if (Array.isArray(cached?.models)) {
      fetchedAt = Number(cached.fetchedAt) || 0;
      parseCachedRows(cached.models);
    }
  } catch {
    // 损坏缓存只影响元数据增强，不影响模型调用。
  }
}

export async function loadModelsDevCatalog(force = false): Promise<number> {
  ensureLocalCache();
  if (!force && index.size > 0 && Date.now() - fetchedAt < CACHE_MS) return index.size;
  if (loading) return loading;
  loading = (async () => {
    try {
      const response = await tauriFetch(URL, {
        headers: { "User-Agent": "ScreenMemo models.dev catalog client" },
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const providers = await response.json();
      const count = parseProviders(providers);
      fetchedAt = Date.now();
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({ fetchedAt, models: allModels.map(compactRow) } satisfies CatalogCache),
          );
        } catch {
          // 存储配额不足时只保留本次内存目录。
        }
      }
      return count;
    } catch {
      return index.size;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

function providerHints(entry?: Pick<ProviderEntry, "provider" | "baseUrl" | "name"> | null): string[] {
  if (!entry) return [];
  const type: Record<string, string> = { openai: "openai", claude: "anthropic", gemini: "google" };
  const hints = [type[entry.provider] ?? entry.provider, entry.name];
  const host = entry.baseUrl.toLowerCase();
  if (host.includes("anthropic")) hints.unshift("anthropic");
  else if (host.includes("google") || host.includes("generativelanguage")) hints.unshift("google");
  else if (host.includes("deepseek")) hints.unshift("deepseek");
  else if (host.includes("openrouter")) hints.unshift("openrouter");
  else if (host.includes("openai")) hints.unshift("openai");
  return [...new Set(hints.map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

export function peekModelCatalog(
  model: string,
  entry?: Pick<ProviderEntry, "provider" | "baseUrl" | "name"> | null,
): ModelCatalogMeta | null {
  ensureLocalCache();
  const hints = providerHints(entry);
  const choose = (rows?: ModelCatalogMeta[]) =>
    rows?.find((item) => hints.includes(item.providerId)) ?? rows?.[0] ?? null;
  const keys = lookupKeys(model);
  for (const key of keys) {
    const found = choose(index.get(key));
    if (found) return found;
  }
  // 中转站常在正式模型名后追加 -real/-thinking 等后缀，只做足够具体的安全前缀匹配。
  let best: { key: string; meta: ModelCatalogMeta } | null = null;
  for (const query of keys) {
    for (const [candidate, rows] of index) {
      if (candidate.length < 6 || !query.startsWith(candidate) || !/[-_.:/]/.test(query[candidate.length] || "")) continue;
      const meta = choose(rows);
      if (meta && (!best || candidate.length > best.key.length)) best = { key: candidate, meta };
    }
  }
  return best?.meta ?? null;
}

export function catalogPromptCap(
  model: string,
  entry?: Pick<ProviderEntry, "provider" | "baseUrl" | "name"> | null,
): number | undefined {
  const meta = peekModelCatalog(model, entry);
  if (!meta) return undefined;
  if (meta.inputTokens) return meta.inputTokens;
  if (meta.contextTokens && meta.outputTokens && meta.contextTokens > meta.outputTokens) {
    return meta.contextTokens - meta.outputTokens;
  }
  return meta.contextTokens;
}
