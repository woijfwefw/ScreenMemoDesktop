/**
 * 本机 CLI 的模型元数据（内存，不进 ai.json）：显示名、说明、各模型支持的推理档位、默认模型 / 默认档位、来源与时间。
 *
 * 全部来自主进程的 cli_models（Codex 的 app-server / 本机缓存 / config.toml，Claude Code 的 initialize / --help /
 * settings.json）。这里不内置任何模型 ID 或档位列表；档位只有「怎么显示」的标签（认不出的原样显示）。
 * 模型 ID、上下文、能不能看图这些能存的，由 modelStore 合并进 ProviderEntry.models 落盘（重启后列表还在）。
 * 纯数据 + 纯函数（不引 React / i18n），单测见 cliInfo.test.ts。
 */
import type { ModelCaps, ProviderEntry } from "./provider";
import type { ListedModel } from "./modelList";

export type CliModelInfo = {
  id: string;
  name?: string;
  description?: string;
  contextTokens?: number;
  vision?: boolean;
  efforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  /** Codex 的 tool_mode（"code_mode_only" = code mode：工具说明不放在请求开头，「模型上下文」据此标出来，spec F1） */
  toolMode?: string;
};
export type CliModelsSource = "app-server" | "cache" | "cli" | "none";
/** 与 desktop/cliModels.ts 的 CliModelsResult 同形 */
export type CliModelsResult = {
  models: CliModelInfo[];
  defaultModel?: string;
  defaultEffort?: string;
  effortLevels?: string[];
  source: CliModelsSource;
  fetchedAt?: number;
  error?: string;
};

type Entry = Pick<ProviderEntry, "provider" | "baseUrl">;

export const isCodex = (entry: Pick<ProviderEntry, "provider">) => entry.provider === "codex-cli";
/** 界面里称呼这个 CLI 的名字（品牌名，不翻译） */
export const cliBrand = (entry: Pick<ProviderEntry, "provider">) => (isCodex(entry) ? "Codex" : "Claude Code");

/** 列表状态 / 健康状态的签名：可执行文件路径变了就是另一份列表 */
export const cliSignature = (entry: Entry) => `cli|${entry.provider}|${entry.baseUrl.trim()}`;

/* ---------------- 内存里的元数据 ---------------- */

type Meta = { result: CliModelsResult; at: number };
/**
 * 按「服务 id + 签名（CLI 类型 | 可执行文件路径）」各记一份：编辑框里试别的路径只写草稿那份，
 * 已保存服务的元数据不受影响（取消编辑后照常显示）。
 */
const metas = new Map<string, Meta>();
const metaKey = (id: string, entry: Entry) => `${id}\u0000${cliSignature(entry)}`;
const listeners = new Set<() => void>();
let revision = 0;

export function subscribeCliMeta(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export const cliMetaRevision = () => revision;

export function setCliMeta(id: string, entry: Entry, result: CliModelsResult, at = Date.now()) {
  const key = metaKey(id, entry);
  const prev = metas.get(key)?.result;
  let merged: CliModelsResult = result;
  if (prev?.models.length && !result.models.length) {
    if (result.source === "none" && !result.error) {
      // 只拿到默认值（没起进程的 offline 结果）：不要盖掉已经拉到的模型元数据
      merged = { ...prev, defaultModel: result.defaultModel ?? prev.defaultModel, defaultEffort: result.defaultEffort ?? prev.defaultEffort };
    } else if (result.error) {
      // 这次没拉到：上次拉到的显示名、档位照常用，带上这次的错误
      merged = { ...prev, error: result.error, effortLevels: prev.effortLevels ?? result.effortLevels, defaultModel: result.defaultModel ?? prev.defaultModel };
    }
  }
  metas.set(key, { result: merged, at });
  revision += 1;
  listeners.forEach((fn) => fn());
}
export function forgetCliMeta(id: string) {
  let changed = false;
  for (const key of [...metas.keys()]) if (key.startsWith(`${id}\u0000`)) changed = metas.delete(key) || changed;
  if (!changed) return;
  revision += 1;
  listeners.forEach((fn) => fn());
}
export function __resetCliMeta() {
  metas.clear();
  revision += 1;
}

/** 这个服务（按它现在的可执行文件路径）的元数据；这个路径还没问过就当不知道 */
export function cliMetaOf(entry: (Entry & { id: string }) | undefined | null): CliModelsResult | undefined {
  if (!entry) return undefined;
  return metas.get(metaKey(entry.id, entry))?.result;
}

export function cliModelInfo(entry: (Entry & { id: string }) | undefined | null, id: string): CliModelInfo | undefined {
  return id ? cliMetaOf(entry)?.models.find((m) => m.id === id) : undefined;
}

/** 实际会用的模型：选了就是它，没选（跟随 CLI 配置）就是 CLI 报告的默认模型；不知道返回 "" */
export function resolvedCliModel(entry: (Entry & { id: string }) | undefined | null, id: string): string {
  return id || cliMetaOf(entry)?.defaultModel || "";
}

/* ---------------- 列表 → 能落盘的字段 ---------------- */

/** cli_models 的结果 → 可以存进 ai.json 的模型行（kind = chat；上下文 / 看图只取上游声明） */
export function listedFromCli(result: CliModelsResult): ListedModel[] {
  return result.models.map((m) => {
    const caps: ModelCaps = { kind: "chat" };
    if (typeof m.vision === "boolean") caps.vision = m.vision;
    if (m.contextTokens) caps.contextTokens = m.contextTokens;
    return { id: m.id, caps };
  });
}

/* ---------------- 推理档位 ---------------- */

/** 档位值 → 中文标签（界面用 t() 翻译）。只是显示用的标签，选项列表来自上游；认不出的原样显示。 */
export const EFFORT_LABELS: Record<string, string> = {
  none: "不推理",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
  ultra: "极致",
};

/**
 * 推理档位的选项（不含「跟随 CLI 配置」那一项）：
 * Codex = 这个服务各模型支持档位的并集（上游顺序）；Claude = CLI 声明的档位。
 * 当前保存的值不在里面时也留着（不会因为列表没拉到就被悄悄改掉）。
 */
export function effortChoices(meta: CliModelsResult | undefined, current?: string): string[] {
  const out = [...(meta?.effortLevels ?? [])];
  for (const m of meta?.models ?? []) for (const e of m.efforts ?? []) if (!out.includes(e)) out.push(e);
  const cur = current?.trim();
  if (cur && !out.includes(cur)) out.push(cur);
  return out;
}

/**
 * 这个模型用这个档位行不行：模型的档位列表明确不包含它时返回会改用的档位（模型的默认档位；不知道就是 ""，交给 CLI）。
 * 数据不全（没拉到列表、模型没报档位）返回 null = 不知道，不提示。
 */
export function effortMismatch(
  meta: CliModelsResult | undefined,
  modelId: string,
  effort: string | undefined,
): { model: string; effort: string; fallback: string } | null {
  const model = modelId || meta?.defaultModel || "";
  const wanted = effort?.trim() || meta?.defaultEffort || "";
  if (!meta || !model || !wanted) return null;
  const info = meta.models.find((m) => m.id === model);
  if (!info?.efforts?.length || info.efforts.includes(wanted)) return null;
  // 和主进程 effortForRun 一致：改用模型自己的默认档位；模型没报默认档位就交给 CLI（""）
  return { model, effort: wanted, fallback: info.defaultEffort ?? "" };
}
