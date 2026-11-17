/**
 * 对话工具的参数：写法、宽容的取值、校验失败时给模型的说明（agent.ts buildToolSet 用；cliTools.ts 用后两样）。
 *
 * 为什么要单独一份：模型不一定看得到我们写在 schema 里的约束。Codex CLI（0.167.2 实测：本机假服务端抓它发给模型的请求）
 * 把 MCP 工具 JSON Schema 里的 minimum / maximum / exclusiveMinimum / minLength / maxLength / minItems / maxItems 全部去掉，
 * 只留 type、description、enum、required。对话里 search_segments 传 limit: 100、search_screenshots_ocr 传 query: ""
 * 失败，就是因为模型根本看不到「最多 50」「不能为空」。所以：
 * 1. 范围写进参数说明（describe），哪家服务商都看得到；
 * 2. 意图明确的越界值收进范围，不判失败：limit 100 → 50（结果照常给 has_more / next_offset）、null 当没填、"12" 当 12；
 * 3. 还是不对的，报错只说哪个参数、该怎么改（validationDetail）：API 模型（toolInput 的 validate）和 CLI 模型（cliTools.ts）收到同一句；
 * 4. 交给 CLI 的工具说明再按 schema 把范围补进 description（withConstraintHints），外部 MCP 工具也一样。
 */
import { asSchema, jsonSchema, type Schema } from "ai";
import { z } from "zod";

/** 列表 / 搜索工具每页最多几条（数据层 ai_search_segments / ai_search_image_meta / ai_search_frames 也按它截） */
export const PAGE_MAX = 50;
export const PAGE_DEFAULT = 20;
export const OFFSET_MAX = 1_000_000;

const isBlank = (value: unknown) => value === null || (typeof value === "string" && value.trim() === "");

/** "12" / " 12 " → 12；别的原样（交给 zod 报类型错） */
function numeric(value: unknown): unknown {
  return typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
}

/** 整数参数收进 [lo, hi]：越界按边界算、小数取整、"12" 当 12；null / 空字符串当没填；不是数的原样交给 zod 报错 */
export const clampInt = (lo: number, hi: number) => (value: unknown): unknown => {
  if (isBlank(value)) return undefined;
  const n = numeric(value);
  if (typeof n !== "number" || !Number.isFinite(n)) return value;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
};

/** 可选整数参数：JSON Schema 照写 [lo, hi]（看得到约束的模型照着传），越界的值收进范围而不是判失败 */
export const intParam = (lo: number, hi: number, description: string) =>
  z.preprocess(clampInt(lo, hi), z.number().int().min(lo).max(hi).optional()).optional().describe(description);

export const pageLimit = (max = PAGE_MAX, def = PAGE_DEFAULT) =>
  intParam(1, max, `每页条数，1–${max}，默认 ${def}。大于 ${max} 按 ${max} 返回；要更多就用 offset 翻页`);

export const pageOffset = () =>
  intParam(0, OFFSET_MAX, "从第几条开始（0 起），默认 0。翻页时传上一页结果里的 next_offset");

/** 可选文字参数：null 当没填 */
export const optionalText = (description: string) =>
  z.preprocess((value) => (value === null ? undefined : value), z.string().optional()).optional().describe(description);

/** 可选布尔参数：null 当没填，"true" / "false" 照认 */
export const optionalFlag = (description: string) =>
  z
    .preprocess((value) => (value === null ? undefined : value === "true" ? true : value === "false" ? false : value), z.boolean().optional())
    .optional()
    .describe(description);

export const startLocalParam = (unset = "不限") =>
  optionalText(`开始时间，本地时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（24 小时制）；不填 = ${unset}`);

export const endLocalParam = () =>
  optionalText("结束时间（不含这一刻），本地时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm；只写日期时包含那一整天；不填 = 到现在");

/** 必填的正整数 id："12" 当 12 */
export const idParam = (description: string) => z.preprocess(numeric, z.number().int().positive()).describe(description);

/**
 * 一组正整数 id：单个数当一项、"12" 当 12、重复的去掉。不在 schema 里写上限：工具一次只处理前若干个，
 * 多出来的在结果里列出（not_loaded_ids），模型看不到 maxItems 时也不会整次失败
 */
export const idListParam = (description: string) =>
  z
    .preprocess((value) => {
      const list = Array.isArray(value) ? value : typeof value === "number" || typeof value === "string" ? [value] : value;
      return Array.isArray(list) ? [...new Set(list.map(numeric))] : list;
    }, z.array(z.number().int().positive()).min(1))
    .describe(description);

/* ---------------- 本地时间 ---------------- */

/** YYYY-MM-DD / YYYY-MM-DD HH:mm(:ss) / ISO 8601 按本地时区解析；纯日期的 end 取次日零点。没填或读不出来为 null */
export function parseLocal(raw: string | undefined | null, endOfDate = false): number | null {
  const value = raw?.trim();
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T00:00:00` : value.replace(" ", "T"));
  if (!Number.isFinite(parsed.getTime())) return null;
  if (dateOnly && endOfDate) parsed.setDate(parsed.getDate() + 1);
  return parsed.getTime();
}

const clip = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * 工具的 start_local / end_local → 本地毫秒 [start, end)。写了但读不出来、开始不早于结束时报错（说清怎么改），
 * 不悄悄当成「不限」——那样会搜遍全部记录、给出和问题对不上的结果
 */
export function localRange(startLocal?: string | null, endLocal?: string | null): { start: number | null; end: number | null } {
  const start = parseLocal(startLocal);
  const end = parseLocal(endLocal, true);
  const format = "写本地时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm，例如 2026-11-16 或 2026-11-16 09:30";
  if (startLocal?.trim() && start == null) throw new Error(`start_local「${clip(startLocal.trim())}」读不懂：${format}`);
  if (endLocal?.trim() && end == null) throw new Error(`end_local「${clip(endLocal.trim())}」读不懂：${format}`);
  if (start != null && end != null && start >= end) {
    throw new Error(`start_local（${startLocal!.trim()}）要早于 end_local（${endLocal!.trim()}）；只写日期的 end_local 包含那一整天`);
  }
  return { start, end };
}

/* ---------------- 校验失败的说明 ---------------- */

type Issue = {
  code?: string;
  path?: readonly PropertyKey[];
  message?: string;
  expected?: string;
  origin?: string;
  minimum?: unknown;
  maximum?: unknown;
  inclusive?: boolean;
  values?: readonly unknown[];
  keys?: readonly string[];
};

const TYPE_NAMES: Record<string, string> = {
  number: "数字",
  int: "整数",
  integer: "整数",
  string: "文字",
  boolean: "true 或 false",
  array: "数组",
  object: "对象",
};

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<PropertyKey, unknown>)[key as string];
  }
  return current;
}

const shown = (value: unknown) => {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return clip(text);
};

/** 一个出错的参数 → 一句话：哪个参数、要什么、收到了什么 */
function issueText(issue: Issue, input: unknown): string {
  const path = (issue.path ?? []).map(String).join(".");
  const name = path || "参数";
  const got = valueAt(input, issue.path ?? []);
  const received = got === undefined ? "" : `（收到 ${shown(got)}）`;
  const bound = (value: unknown) => Number(value);
  const collection = issue.origin === "array" || issue.origin === "set";
  switch (issue.code) {
    case "invalid_type": {
      const type = TYPE_NAMES[String(issue.expected)] ?? String(issue.expected ?? "");
      if (got === undefined) return path ? `缺少 ${path}（${type}）` : "参数要是一个 JSON 对象";
      return `${name} 要是${type}${received}`;
    }
    case "too_big":
      if (collection) return `${name} 一次最多 ${bound(issue.maximum)} 项${Array.isArray(got) ? `（收到 ${got.length} 项）` : ""}，多的分几次调用`;
      if (issue.origin === "string") return `${name} 最多 ${bound(issue.maximum)} 个字符`;
      return `${name} ${issue.inclusive === false ? "要小于" : "不能大于"} ${bound(issue.maximum)}${received}`;
    case "too_small":
      if (collection) return `${name} 至少要 ${bound(issue.minimum)} 项`;
      if (issue.origin === "string") return bound(issue.minimum) <= 1 ? `${name} 不能为空` : `${name} 至少 ${bound(issue.minimum)} 个字符`;
      return `${name} ${issue.inclusive === false ? "要大于" : "不能小于"} ${bound(issue.minimum)}${received}`;
    case "invalid_value":
      return `${name} 只能是 ${(issue.values ?? []).map((value) => JSON.stringify(value)).join(" / ")}${received}`;
    case "unrecognized_keys":
      return `不认识的参数 ${(issue.keys ?? []).join("、")}`;
    default:
      return `${name}：${issue.message ?? "格式不对"}`;
  }
}

/**
 * 参数没通过校验的说明（不带工具名，调用方加前缀）：每个出错的参数一句，最多 4 句，最后告诉模型怎么办。
 * error 是 zod 的错误（带 issues）；别的错误用它自己的 message
 */
export function validationDetail(error: unknown, input: unknown): string {
  const issues = (error as { issues?: Issue[] } | null)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return error instanceof Error ? error.message : String(error);
  const lines = [...new Set(issues.map((issue) => issueText(issue, input)))];
  const head = lines.slice(0, 4).join("；");
  return `${head}${lines.length > 4 ? `；另有 ${lines.length - 4} 处` : ""}。按工具说明改好参数后再调用`;
}

/** toolInput 校验失败时的错误：message 就是 validationDetail 的那句 */
export class ToolInputError extends Error {
  constructor(
    readonly detail: string,
    readonly issues: unknown,
  ) {
    super(detail);
    this.name = "ToolInputError";
  }
}

/**
 * 工具的 inputSchema：JSON Schema 和 AI SDK 从 zod 生成的一字不差；校验失败时 error 是 ToolInputError（一句可照着改的说明），
 * API 模型收到「Invalid input for tool …: Type validation failed: …Error message: <这句>」，不是一整段 zod issues JSON
 */
export function toolInput<T extends z.ZodType>(schema: T): Schema<z.output<T>> {
  const base = asSchema(schema as any);
  return jsonSchema<z.output<T>>(() => base.jsonSchema, {
    validate: async (value) => {
      const result = await schema.safeParseAsync(value);
      return result.success
        ? { success: true, value: result.data }
        : { success: false, error: new ToolInputError(validationDetail(result.error, value), result.error.issues) };
    },
  });
}

/* ---------------- 交给 CLI 的 schema：范围写进说明 ---------------- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** 写进说明里的数：太大的（zod 给整数写的 ±2^53 边界）不算约束 */
const bound = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER ? value : null;

function typeOf(schema: Record<string, unknown>): string | undefined {
  const type = schema.type;
  if (typeof type === "string") return type;
  return Array.isArray(type) ? (type.find((t) => t !== "null") as string | undefined) : undefined;
}

/** 一个 schema 自己的取值范围写成一句（没有约束为 null） */
export function rangeHint(schema: Record<string, unknown>): string | null {
  const type = typeOf(schema);
  if (type === "integer" || type === "number") {
    const min = bound(schema.minimum);
    const max = bound(schema.maximum);
    const xmin = bound(schema.exclusiveMinimum);
    const xmax = bound(schema.exclusiveMaximum);
    if (min != null && max != null) return `取值 ${min}–${max}`;
    if (type === "integer" && xmin === 0 && max == null && xmax == null) return "正整数";
    const parts = [
      min != null ? `≥ ${min}` : xmin != null ? `> ${xmin}` : null,
      max != null ? `≤ ${max}` : xmax != null ? `< ${xmax}` : null,
    ].filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join("，") : null;
  }
  if (type === "string") {
    const min = bound(schema.minLength) ?? 0;
    const max = bound(schema.maxLength);
    if (max != null) return min >= 1 ? `不能为空，最多 ${max} 个字符` : `最多 ${max} 个字符`;
    if (min >= 2) return `至少 ${min} 个字符`;
    return min === 1 ? "不能为空" : null;
  }
  if (type === "array") {
    const min = bound(schema.minItems) ?? 0;
    const max = bound(schema.maxItems);
    if (max != null) return min >= 1 ? `${min}–${max} 项` : `最多 ${max} 项`;
    return min >= 1 ? `至少 ${min} 项` : null;
  }
  return null;
}

/** 说明里已经写了这个范围（同一句；或范围里的数都单独写了，「不能为空」也写了）就不再补。「12」不算写了「1」 */
function covered(description: string, hint: string): boolean {
  if (description.includes(hint)) return true;
  if (hint.includes("不能为空") && !/不能为空|非空|必填/.test(description)) return false;
  const numbers = hint.match(/\d+/g);
  return !!numbers && numbers.every((n) => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(description));
}

/**
 * JSON Schema 里的取值范围补进各级的 description（返回副本）。Codex CLI 只把 type / description / enum / required 交给模型，
 * 范围不写进说明模型就看不到；看得到 schema 的模型（Claude Code）多读一句也无妨
 */
export function withConstraintHints<T>(schema: T, depth = 0): T {
  if (!isRecord(schema) || depth > 8) return schema;
  const out: Record<string, unknown> = { ...schema };
  if (isRecord(out.properties)) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([key, value]) => [key, withConstraintHints(value, depth + 1)]));
  }
  if (Array.isArray(out.items)) out.items = out.items.map((item) => withConstraintHints(item, depth + 1));
  else if (isRecord(out.items)) out.items = withConstraintHints(out.items, depth + 1);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = out[key];
    if (Array.isArray(list)) out[key] = list.map((item) => withConstraintHints(item, depth + 1));
  }
  if (isRecord(out.additionalProperties)) out.additionalProperties = withConstraintHints(out.additionalProperties, depth + 1);
  const hint = rangeHint(out);
  if (hint) {
    const description = typeof out.description === "string" ? out.description.trim() : "";
    if (!covered(description, hint)) out.description = description ? `${description}（${hint}）` : hint;
  }
  return out as T;
}
