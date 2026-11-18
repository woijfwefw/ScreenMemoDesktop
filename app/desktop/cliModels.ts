/**
 * 本机 CLI 的模型列表：只认上游给的数据，不内置任何模型 ID、默认模型或推理档位。
 *
 * - Codex：models_cache.json（Codex 自己从上游拉下来的副本）、app-server 的 model/list、config.toml 的默认值。
 * - Claude Code：stream-json 控制协议里 initialize 的 models、`--help` 里 --effort 的可选值、settings.json 的 model。
 * 这里全是纯函数（读文件 / 起进程在 cli.ts），单测见 cliModels.test.ts。
 * 缓存里的 identity（账号信息）从来不读：只按字段名取需要的几项。
 */

export type CliModelInfo = {
  id: string;
  name?: string;
  description?: string;
  contextTokens?: number;
  vision?: boolean;
  efforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  /**
   * Codex 的 tool_mode（models_cache.json；"code_mode_only" = code mode：我们的工具说明不放在请求开头，模型在 exec 里自己读，
   * 「模型上下文」据此写工具说明没有放在开头，spec F1）。只是原样带过来，不解释别的值
   */
  toolMode?: string;
};

export type CliModelsSource = "app-server" | "cache" | "cli" | "none";

export type CliModelsResult = {
  models: CliModelInfo[];
  /** CLI 不带 --model 时用的模型（Codex config.toml / Claude settings.json / CLI 自己报告的） */
  defaultModel?: string;
  /** CLI 不带档位时用的档位（Codex config.toml，或默认模型自己的默认档位） */
  defaultEffort?: string;
  /** CLI 声明的全部档位（Codex = 各模型支持档位的并集；Claude = initialize / --help） */
  effortLevels?: string[];
  source: CliModelsSource;
  fetchedAt?: number;
  error?: string;
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const posInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 100_000_000 ? Math.round(v) : undefined;
const strings = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const x of v) {
    const s = str(x);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
};

export const stripBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/**
 * 合并几份有序的档位列表，保持各自的相对顺序（低 → 高）：
 * 新出现的值插在它在原列表里前一个已知值的后面。只合并，不发明顺序。
 */
export function mergeEfforts(lists: (string[] | undefined)[]): string[] {
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    list.forEach((e, i) => {
      if (out.includes(e)) return;
      let at = -1;
      for (let j = i - 1; j >= 0; j -= 1) {
        const k = out.indexOf(list[j]);
        if (k >= 0) {
          at = k + 1;
          break;
        }
      }
      if (at < 0) {
        // 没有已知的前驱：放在它后面第一个已知值的前面，否则放最后
        const next = list.slice(i + 1).map((x) => out.indexOf(x)).find((k) => k >= 0);
        at = next ?? out.length;
      }
      out.splice(at, 0, e);
    });
  }
  return out;
}

/* ---------------- Codex：models_cache.json ---------------- */

export type CodexCache = { models: CliModelInfo[]; fetchedAt?: number; clientVersion?: string };

/** 解析 Codex 的模型缓存；文件坏了 / 形状不对返回 null。只取可见（visibility != hide）的，按 priority 升序。 */
export function parseCodexCache(text: string): CodexCache | null {
  let json: any;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    return null;
  }
  if (!json || typeof json !== "object" || !Array.isArray(json.models)) return null;
  const rows: { info: CliModelInfo; priority: number; index: number }[] = [];
  const seen = new Set<string>();
  json.models.forEach((m: any, index: number) => {
    if (!m || typeof m !== "object") return;
    const id = str(m.slug);
    if (!id || id.length > 200 || seen.has(id)) return;
    if (m.visibility === "hide" || m.hidden === true) return;
    seen.add(id);
    const info: CliModelInfo = { id };
    const name = str(m.display_name);
    if (name) info.name = name;
    const description = str(m.description);
    if (description) info.description = description;
    const ctx = posInt(m.context_window);
    if (ctx) info.contextTokens = ctx;
    const inputs = strings(m.input_modalities);
    if (inputs) info.vision = inputs.map((x) => x.toLowerCase()).includes("image");
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? strings(m.supported_reasoning_levels.map((l: any) => (typeof l === "string" ? l : l?.effort)))
      : undefined;
    if (efforts?.length) info.efforts = efforts;
    const def = str(m.default_reasoning_level);
    if (def) info.defaultEffort = def;
    const toolMode = str(m.tool_mode);
    if (toolMode && toolMode.length <= 64) info.toolMode = toolMode;
    const priority = typeof m.priority === "number" && Number.isFinite(m.priority) ? m.priority : Number.POSITIVE_INFINITY;
    rows.push({ info, priority, index });
  });
  rows.sort((a, b) => a.priority - b.priority || a.index - b.index);
  const fetchedAt = typeof json.fetched_at === "string" ? Date.parse(json.fetched_at) : Number.NaN;
  const out: CodexCache = { models: rows.map((r) => r.info) };
  if (Number.isFinite(fetchedAt)) out.fetchedAt = fetchedAt;
  const version = str(json.client_version);
  if (version) out.clientVersion = version;
  return out;
}

/* ---------------- Codex：config.toml ---------------- */

export type CodexConfig = { model?: string; effort?: string; provider?: string; profile?: string };

/** 一行 TOML 值：引号字符串 / 裸值；去掉行尾注释 */
function tomlValue(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i += 1) {
      const c = s[i];
      if (c === "\\" && i + 1 < s.length) {
        const n = s[++i];
        out += n === "n" ? "\n" : n === "t" ? "\t" : n;
      } else if (c === '"') return out;
      else out += c;
    }
    return undefined;
  }
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    return end > 0 ? s.slice(1, end) : undefined;
  }
  const bare = s.replace(/\s+#.*$/, "").trim();
  return bare || undefined;
}

/** 点分的键 / 表名：a."b.c".d → ["a", "b.c", "d"]（引号里的点不拆） */
function splitDotted(raw: string): string[] | null {
  const parts: string[] = [];
  let i = 0;
  const text = raw.trim();
  while (i <= text.length) {
    while (text[i] === " " || text[i] === "\t") i += 1;
    let part = "";
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i];
      const end = text.indexOf(q, i + 1);
      if (end < 0) return null;
      part = text.slice(i + 1, end);
      i = end + 1;
    } else {
      const m = text.slice(i).match(/^[A-Za-z0-9_-]+/);
      if (!m) return null;
      part = m[0];
      i += part.length;
    }
    parts.push(part);
    while (text[i] === " " || text[i] === "\t") i += 1;
    if (i >= text.length) break;
    if (text[i] !== ".") return null;
    i += 1;
  }
  return parts.length ? parts : null;
}

function tableName(line: string): string[] | null {
  const m = line.match(/^\[\s*(.+?)\s*\]\s*(?:#.*)?$/);
  return m ? splitDotted(m[1]) : null;
}

/** 一行里 `键 = 值` 的键部分（裸键 / 引号键 / 点分键） */
function keyOf(line: string): { path: string[]; rest: string } | null {
  let i = 0;
  let inQuote = "";
  for (; i < line.length; i += 1) {
    const c = line[i];
    if (inQuote) {
      if (c === inQuote) inQuote = "";
    } else if (c === '"' || c === "'") inQuote = c;
    else if (c === "=") break;
  }
  if (i >= line.length) return null;
  const path = splitDotted(line.slice(0, i));
  return path ? { path, rest: line.slice(i + 1) } : null;
}

/** 多行字符串（三个引号）从这一行开始、没在这一行结束：返回结束符 */
function opensMultiline(rest: string): string | null {
  const v = rest.trim();
  for (const q of ['"""', "'".repeat(3)]) {
    if (v.startsWith(q)) return v.indexOf(q, 3) >= 0 ? null : q;
  }
  return null;
}

/**
 * 只读顶层的 model / model_reasoning_effort / model_provider / profile，以及选中 profile 的覆盖值
 * （[profiles.x] 表、[profiles."a.b"]、顶层的 profiles.x.model 点分键都认）。多行字符串里的内容跳过。
 */
export function parseCodexConfig(text: string): CodexConfig {
  const top: Record<string, string> = {};
  const profiles: Record<string, Record<string, string>> = {};
  let table: string[] | null = [];
  let multiline: string | null = null;
  const put = (path: string[], value: string) => {
    if (path.length === 1) top[path[0]] = value;
    else if (path.length === 3 && path[0] === "profiles") (profiles[path[1]] ??= {})[path[2]] = value;
  };
  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    if (multiline) {
      if (rawLine.includes(multiline)) multiline = null;
      continue;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      table = line.startsWith("[[") ? null : tableName(line);
      continue;
    }
    const kv = keyOf(line);
    if (!kv) continue;
    multiline = opensMultiline(kv.rest);
    if (multiline) continue;
    if (!table) continue;
    const value = tomlValue(kv.rest);
    if (value === undefined) continue;
    put([...table, ...kv.path], value);
  }
  const profile = top.profile;
  const over = profile ? (profiles[profile] ?? {}) : {};
  const out: CodexConfig = {};
  const model = over.model ?? top.model;
  const effort = over.model_reasoning_effort ?? top.model_reasoning_effort;
  const provider = over.model_provider ?? top.model_provider;
  if (model) out.model = model;
  if (effort) out.effort = effort;
  if (provider) out.provider = provider;
  if (profile) out.profile = profile;
  return out;
}

/* ---------------- Codex：app-server model/list ---------------- */

/** app-server Model[] → 列表（去掉 hidden，保持服务端顺序；上下文按 slug 从缓存补） */
export function mapCodexModelList(data: unknown, cache?: CliModelInfo[]): CliModelInfo[] {
  if (!Array.isArray(data)) return [];
  const byId = new Map((cache ?? []).map((m) => [m.id, m]));
  const seen = new Set<string>();
  const out: CliModelInfo[] = [];
  for (const m of data as any[]) {
    if (!m || typeof m !== "object" || m.hidden === true) continue;
    const id = str(m.model) ?? str(m.id);
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const cached = byId.get(id);
    const info: CliModelInfo = { id };
    const name = str(m.displayName) ?? cached?.name;
    if (name) info.name = name;
    const description = str(m.description) ?? cached?.description;
    if (description) info.description = description;
    const ctx = posInt(m.contextWindow) ?? cached?.contextTokens;
    if (ctx) info.contextTokens = ctx;
    const inputs = strings(m.inputModalities);
    if (inputs) info.vision = inputs.map((x) => x.toLowerCase()).includes("image");
    else if (cached?.vision !== undefined) info.vision = cached.vision;
    const efforts = Array.isArray(m.supportedReasoningEfforts)
      ? strings(m.supportedReasoningEfforts.map((e: any) => (typeof e === "string" ? e : (e?.reasoningEffort ?? e?.effort))))
      : undefined;
    if (efforts?.length) info.efforts = efforts;
    else if (cached?.efforts) info.efforts = cached.efforts;
    const def = str(m.defaultReasoningEffort) ?? cached?.defaultEffort;
    if (def) info.defaultEffort = def;
    if (m.isDefault === true) info.isDefault = true;
    const toolMode = str(m.toolMode) ?? cached?.toolMode;
    if (toolMode && toolMode.length <= 64) info.toolMode = toolMode;
    out.push(info);
  }
  return out;
}

/**
 * 补上 Codex 缓存（models_cache.json）里的 tool_mode：app-server 的 model/list 不报它，上次拉到的列表（cli-models.json）可能是
 * 这个字段出现之前存的。只补没有的，不改别的字段
 */
export function withCacheToolModes(result: CliModelsResult, cache: readonly CliModelInfo[] | undefined): CliModelsResult {
  const modes = new Map((cache ?? []).filter((m) => m.toolMode).map((m) => [m.id, m.toolMode!]));
  if (modes.size === 0 || !result.models.some((m) => !m.toolMode && modes.has(m.id))) return result;
  return { ...result, models: result.models.map((m) => (!m.toolMode && modes.has(m.id) ? { ...m, toolMode: modes.get(m.id) } : m)) };
}

/** 补上默认模型 / 默认档位 / 档位并集（config.toml 优先，其次上游标的默认模型和它的默认档位） */
export function withCodexDefaults(result: CliModelsResult, config: CodexConfig): CliModelsResult {
  const out: CliModelsResult = { ...result };
  const defaultModel = config.model ?? result.models.find((m) => m.isDefault)?.id;
  if (defaultModel) out.defaultModel = defaultModel;
  else delete out.defaultModel;
  const defaultEffort = config.effort ?? result.models.find((m) => m.id === defaultModel)?.defaultEffort;
  if (defaultEffort) out.defaultEffort = defaultEffort;
  else delete out.defaultEffort;
  const levels = mergeEfforts(result.models.map((m) => m.efforts));
  if (levels.length) out.effortLevels = levels;
  else delete out.effortLevels;
  return out;
}

/* ---------------- Claude Code：initialize ---------------- */

export type ClaudeInit = {
  models: CliModelInfo[];
  /** value = "default" 那一行解析到的模型（resolvedModel / current_model） */
  resolvedDefault?: string;
  effortLevels?: string[];
};

/**
 * initialize 控制请求的响应 → 列表。只读 models / current_model；account 等字段一律不碰。
 * value = "default" 的那行是「跟随 CLI 配置」，不进列表（对应我们的默认行）。
 */
export function mapClaudeInit(response: unknown): ClaudeInit {
  const r = response && typeof response === "object" ? (response as any) : {};
  const rows = Array.isArray(r.models) ? r.models : [];
  const models: CliModelInfo[] = [];
  const seen = new Set<string>();
  let resolvedDefault: string | undefined;
  const levelLists: (string[] | undefined)[] = [];
  for (const m of rows) {
    if (!m || typeof m !== "object" || m.disabled === true) continue;
    const value = str(m.value);
    if (!value) continue;
    // supportsEffort === false：明确不支持档位（记成空列表，界面显示「—」，运行时不传）
    const efforts = m.supportsEffort === false ? [] : strings(m.supportedEffortLevels);
    levelLists.push(efforts);
    if (value === "default") {
      resolvedDefault = str(m.resolvedModel) ?? resolvedDefault;
      continue;
    }
    if (value.length > 200 || seen.has(value)) continue;
    seen.add(value);
    const info: CliModelInfo = { id: value };
    const name = str(m.displayName);
    if (name && name !== value) info.name = name;
    const description = str(m.description);
    if (description) info.description = description;
    if (efforts && (efforts.length || m.supportsEffort === false)) info.efforts = efforts;
    models.push(info);
  }
  const current = str(r.current_model);
  const out: ClaudeInit = { models };
  const def = current ?? resolvedDefault;
  if (def) out.resolvedDefault = def;
  const levels = mergeEfforts(levelLists);
  if (levels.length) out.effortLevels = levels;
  return out;
}

/** `claude --help` 里 `--effort <level>  …(low, medium, …)` 的可选值（帮助文本会折行，先拼起来） */
export function parseClaudeHelpEfforts(help: string): string[] | undefined {
  const flat = help.replace(/\s+/g, " ");
  const m = flat.match(/--effort <[^>]+>[^(]*\(([^)]+)\)/);
  if (!m) return undefined;
  const values = m[1]
    .replace(/^\s*choices\s*:\s*/i, "")
    .split(/[,|/]|\bor\b/)
    .map((s) => s.trim().replace(/^["'`]|["'`]$/g, ""))
    .filter((s) => /^[A-Za-z][\w-]{0,30}$/.test(s));
  return values.length ? [...new Set(values)] : undefined;
}

/** ~/.claude/settings.json 的 model（没有就 undefined） */
export function parseClaudeSettingsModel(text: string): string | undefined {
  try {
    const json = JSON.parse(stripBom(text));
    return str(json?.model);
  } catch {
    return undefined;
  }
}

/* ---------------- 运行时档位 ---------------- */

/**
 * 实际要传给 CLI 的档位（"" = 不传，用 CLI 自己的配置）。
 * 选的档位（没选就是 CLI 配置的默认档位）这个模型明确不支持时，改用这个模型自己的默认档位；数据不全就原样。
 */
export function effortForRun(
  info: CliModelInfo | undefined,
  requested: string,
  configured?: string,
): string {
  const effective = requested || configured || "";
  if (!effective || !info?.efforts?.length || info.efforts.includes(effective)) return requested;
  // 和界面的提示（cliInfo.effortMismatch）一致：改用模型自己的默认档位；模型没报默认档位就不传，交给 CLI
  return info.defaultEffort ?? "";
}

/* ---------------- 本次 / 上次拉到的列表 ---------------- */

/** 两份列表里较新的那份（按 fetchedAt；没有时间的算最旧） */
export function newestList(a: CliModelsResult | null | undefined, b: CliModelsResult | null | undefined): CliModelsResult | null {
  const ok = (r: CliModelsResult | null | undefined): r is CliModelsResult => !!r && r.models.length > 0;
  if (!ok(a)) return ok(b) ? b : null;
  if (!ok(b)) return a;
  return (b.fetchedAt ?? 0) > (a.fetchedAt ?? 0) ? b : a;
}

const cleanModel = (m: any): CliModelInfo | null => {
  const id = str(m?.id);
  if (!id || id.length > 200) return null;
  const out: CliModelInfo = { id };
  const name = str(m.name);
  if (name) out.name = name;
  const description = str(m.description);
  if (description) out.description = description.slice(0, 500);
  const ctx = posInt(m.contextTokens);
  if (ctx) out.contextTokens = ctx;
  if (typeof m.vision === "boolean") out.vision = m.vision;
  const efforts = strings(m.efforts);
  if (efforts) out.efforts = efforts;
  const def = str(m.defaultEffort);
  if (def) out.defaultEffort = def;
  if (m.isDefault === true) out.isDefault = true;
  const toolMode = str(m.toolMode);
  if (toolMode && toolMode.length <= 64) out.toolMode = toolMode;
  return out;
};

/** 数据目录里 cli-models.json 的内容（上次拉到的列表）；坏了 / 形状不对就当没有 */
export function parseListMemo(text: string): Map<string, { result: CliModelsResult; at: number }> {
  const out = new Map<string, { result: CliModelsResult; at: number }>();
  let json: any;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    return out;
  }
  const lists = json && typeof json === "object" && json.lists && typeof json.lists === "object" ? json.lists : {};
  for (const [key, raw] of Object.entries<any>(lists)) {
    const r = raw?.result;
    if (!/^(codex|claude)\|/.test(key) || !r || !Array.isArray(r.models)) continue;
    if (r.source !== "app-server" && r.source !== "cli") continue;
    const models = (r.models as unknown[]).slice(0, 1000).map(cleanModel).filter((m): m is CliModelInfo => !!m);
    if (!models.length) continue;
    const result: CliModelsResult = { models, source: r.source };
    const fetchedAt = typeof r.fetchedAt === "number" && Number.isFinite(r.fetchedAt) ? r.fetchedAt : undefined;
    if (fetchedAt) result.fetchedAt = fetchedAt;
    const def = str(r.defaultModel);
    if (def) result.defaultModel = def;
    const levels = strings(r.effortLevels);
    if (levels?.length) result.effortLevels = levels;
    out.set(key, { result, at: typeof raw.at === "number" ? raw.at : (fetchedAt ?? 0) });
  }
  return out;
}

/** 档位不被支持的报错（字段名，不是档位列表） */
export const isUnsupportedEffortError = (error: string) => /reasoning[._]effort|model_reasoning_effort/i.test(error);
