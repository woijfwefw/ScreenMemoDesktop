/**
 * 「模型上下文」的契约（第 0 步定的）：A（抓取、落库、数据接口）和 B（「本对话详情」里的「模型上下文」一节）都只 import 这里，
 * 改这里 = 改契约。只有类型、常量和纯函数，没有运行时依赖（除了同样纯的 tokenEstimate.ts）。
 *
 * - 每轮一份只有数字和引用的小清单 ContextManifest，挂在 assistant 消息的 metadata.context 上（ChatMessageMeta.context），跟消息一起落库；
 * - 大段原文（给 AI 的说明、工具目录、以后 ScreenMemo 给 CLI 的基础说明）存进 ai_context_texts，同一对话按 hash 去重；
 *   压缩摘要不另存原文（spec F14），展开时拿当前的 sum_ 消息算 hash 对得上才显示；
 * - tokens 一律是估算（tokenEstimate.ts：UTF-8 字节 ÷ 4 向上取整，图片每张 IMAGE_TOKENS），服务商 / CLI 报告的另记在 *Reported / reported。
 *
 * **深合并规则（spec F6）**：AI SDK 客户端用 mergeObjects 合并 message-metadata——对象按键合并、数组整个替换、undefined 跳过、
 * null 照写。所以清单里「没有 / 否」一律写显式值（false / null / 0），从不靠省略字段；`results.calls` 这种按键记的表只增不减，
 * 超了预算只记进 more / earlier，从不删已经发出去的键。
 */
import type { AiProtocol } from "./presets";
import type { CliKind } from "./cliTools";
import { utf8Bytes } from "./tokenEstimate";

/* =====================================================================
   段落
   ===================================================================== */

/** 各段按模型实际收到的先后排（界面按这个顺序画；不存在的段——不是 CLI、没有摘要——去掉） */
export const CONTEXT_SECTIONS = ["cli", "system", "tools", "summary", "history", "user", "results"] as const;
export type ContextSectionKind = (typeof CONTEXT_SECTIONS)[number];

/** 压缩摘要消息的文字前缀（budget.ts compactMessages 用它拼摘要消息） */
export const SUMMARY_PREFIX = "【此前对话摘要】";
/** 摘要消息：UI 消息里 id 以 sum_ 开头；模型消息里第一条 assistant 文字以 SUMMARY_PREFIX 开头 */
export const isSummaryText = (text: string): boolean => text.startsWith(SUMMARY_PREFIX);

/* =====================================================================
   上限
   ===================================================================== */

/** results.calls 最多记几条（再多的只记进 results.more） */
export const MAX_CALLS = 100;
/** history.groups 最多记几组（更早的只记进 history.earlier） */
export const MAX_GROUPS = 100;
/**
 * 一份清单 JSON.stringify 之后的 UTF-8 字节预算：加入 calls / groups 时判断，超了只进 more / earlier（不删键，见文件头）。
 * Codex 的调用 id 是 41 字符的 `exec-<uuid>`，100 条 calls ≈ 5.4 KB，所以 MAX_CALLS / MAX_GROUPS 本身不保证不超
 */
export const MANIFEST_MAX_BYTES = 8 * 1024;
/** 一段原文最多存这么多 UTF-8 字节：渲染进程按字节截到这里并标 truncated；后端遇到超长的直接拒收（spec F13），不自己截 */
export const TEXT_CAP_BYTES = 256 * 1024;
/** save_context_texts 一次最多几条 */
export const SAVE_TEXTS_MAX = 16;
/** load_context_texts 一次最多几个 hash */
export const LOAD_TEXTS_MAX = 32;

/* =====================================================================
   原文（ai_context_texts）
   ===================================================================== */

/** 存进 ai_context_texts 的原文种类（后端按这个白名单收）。摘要不另存（spec F14），但 textHash 也给它算 hash */
export type ContextTextKind = "system" | "tools" | "cli-base";
export const CONTEXT_TEXT_KINDS: readonly ContextTextKind[] = ["system", "tools", "cli-base"];

/** 清单里对一段原文的引用。hash = textHash(kind, 存下的 body)；truncated = 原文超过 TEXT_CAP_BYTES，存下的是截短的 */
export type TextRef = { hash: string; truncated: boolean };
/** 一段原文（load_context_texts 返回的一行；save_context_texts 收的一项） */
export type ContextText = { hash: string; kind: ContextTextKind; body: string };

/** textHash 的格式（后端校验用同一个写法）：14 位十六进制 + "-" + body 的 UTF-8 字节数 */
export const CONTEXT_HASH_RE = /^[0-9a-f]{14}-\d+$/;

/** cyrb53：53 位、同步、够用来按对话去重（不是安全用途） */
function cyrb53(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * 一段原文的 hash：cyrb53(kind + "\0" + body) 的 14 位十六进制 + "-" + body 的 UTF-8 字节数。同步，A 抓取时算、B 比对摘要时算。
 * 摘要（kind "summary"）的 body = 摘要消息的全部文字（含 SUMMARY_PREFIX 那一行，和发给模型的一样）
 */
export function textHash(kind: ContextTextKind | "summary", body: string): string {
  return `${cyrb53(`${kind}\0${body}`).toString(16).padStart(14, "0")}-${utf8Bytes(body)}`;
}

/** 按 UTF-8 字节把原文截到 maxBytes（不切开一个字符）；截了就 truncated = true */
export function capContextText(body: string, maxBytes: number = TEXT_CAP_BYTES): { body: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= maxBytes) return { body, truncated: false };
  let cut = Math.max(0, maxBytes);
  // 落在多字节字符中间（续字节 10xxxxxx）就往前退到这个字符的开头
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  return { body: new TextDecoder().decode(bytes.subarray(0, cut)), truncated: true };
}

/* =====================================================================
   工具目录（kind = "tools" 的原文）
   ===================================================================== */

/** kind = "tools" 的 body 是 serializeToolCatalog(ToolCatalogEntry[])（只给存储用；界面渲染成人话，不显示 JSON） */
export type ToolCatalogEntry = {
  name: string;
  description: string;
  /** 发给模型的参数 JSON Schema（CLI 的是加了 withConstraintHints 之后的） */
  inputSchema: Record<string, unknown>;
  /** 用户自己装的：skill = use_skill（描述里列着技能），mcp = 外接 MCP 工具。隐私遮挡糊这两类 */
  source: "builtin" | "skill" | "mcp";
  /** 这一个工具（名字 + 描述 + schema）的估算 tokens */
  tokens: number;
};

export const serializeToolCatalog = (entries: readonly ToolCatalogEntry[]): string => JSON.stringify(entries);

/** 存下的工具目录 → 条目；读不懂的整段返回 null，单条字段不全的跳过（界面写「原文没有留下」，绝不回退成显示 JSON） */
export function parseToolCatalog(body: string): ToolCatalogEntry[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const out: ToolCatalogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== "string" || !entry.name) continue;
    const schema = entry.inputSchema;
    out.push({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      inputSchema: schema && typeof schema === "object" && !Array.isArray(schema) ? (schema as Record<string, unknown>) : {},
      source: entry.source === "skill" || entry.source === "mcp" ? entry.source : "builtin",
      tokens: typeof entry.tokens === "number" && Number.isFinite(entry.tokens) ? Math.max(0, entry.tokens) : 0,
    });
  }
  return out;
}

/* =====================================================================
   清单
   ===================================================================== */

/**
 * 「之前的对话」里的一组：从一条用户消息开始，到下一条用户消息之前（groupByUserStart）。各项都是估算 tokens，calls / images 是个数：
 * [你问（正文 + 每张图 IMAGE_TOKENS）, AI 答（正文 + 真的发出去的推理，spec F5）, 当时的工具调用参数和结果, 工具调用次数, 你问里附的图片张数（spec F8）]
 */
export type HistoryGroup = [user: number, answer: number, tools: number, calls: number, images: number];

/** 模型窗口的来源（windowTokens 用的是哪一个）：CLI 运行时报的 > 服务商列表声明的 > models.dev 目录 > 通用兜底 */
export type ContextWindowSource = "cli" | "declared" | "catalog" | "fallback";

export type ContextManifest = {
  v: 1;
  path: "api" | "cli";
  /** CLI 轮次是哪个 CLI；API 轮次 null */
  cliKind: CliKind | null;
  /** protocolOf(entry)：推理在历史里发不发由它（和 chatCompletions）决定（spec F5）；CLI 轮次是 "cli" */
  protocol: AiProtocol;
  /** 第一次请求发出的时刻 */
  capturedAt: number;
  /** 发送时的有效上限（budget.capForModel，和进度条、自动压缩同一个数；自动压缩在 capTokens × COMPACT_RATIO） */
  capTokens: number;
  /** 模型上下文窗口（占比的分母，spec F17）：CLI 报的优先，其次服务商列表、models.dev 目录，都没有用通用兜底（budget.windowForModel） */
  windowTokens: number;
  windowSource: ContextWindowSource;
  /**
   * 这一轮发了几次请求（API = 步数，按 stepNumber 覆盖不追加（重试会重复回调，spec F4）；CLI = CLI 报告的请求次数，没报就是 1）。
   * first / last：估算的第一次 / 最后一次请求大小（各段之和；tools.deferred 时不含工具）。*Reported：服务商 / CLI 报告的输入 tokens，没有就是 null
   */
  requests: { count: number; first: number; last: number; firstReported: number | null; lastReported: number | null };
  // —— 各段：最后一次请求里的样子 ——
  /** 给 AI 的说明（API：onStepStart 的 instructions；CLI：交给 CLI 的 system）。text = null：原文没抓到 */
  system: { tokens: number; text: TextRef | null };
  /**
   * AI 可以用的工具。tokens = 目录里各工具的 tokens 之和；count = 工具个数。
   * deferred = Codex code mode（tool_mode "code_mode_only"，spec F1）：工具说明不放在开头，模型用到时自己在 exec 里读，
   * 读到的算在「工具结果」里——这时 tokens 不进 requests.first / last，界面的条形图和合计按 0 算，展开照样列工具
   */
  tools: { tokens: number; count: number; text: TextRef | null; deferred: boolean };
  /** 压缩摘要（模型消息开头那条 SUMMARY_PREFIX 的 assistant 文字）；没有就是 null。text.hash = textHash("summary", 摘要全文)，原文不另存 */
  summary: { tokens: number; text: TextRef | null } | null;
  history: {
    tokens: number;
    /** 从旧到新，最后一组紧挨着这一轮；最多 MAX_GROUPS 组（也受 MANIFEST_MAX_BYTES 限制），更早的合计进 earlier */
    groups: HistoryGroup[];
    earlier: { groups: number; tokens: number } | null;
    /** CLI：只带之前对话的文字，之前的工具结果、推理不发 */
    textOnly: boolean;
  };
  /** 这一轮你发的：正文 / <query_context>（范围、上下文卡）/ <turn_time> / 附件（images 是张数，files 是个数；tokens 含 images × IMAGE_TOKENS） */
  user: { tokens: number; text: number; scope: number; time: number; images: number; files: number };
  results: {
    /** API：模型看到的工具结果之和；CLI：交给 CLI 的结果之和（toBridgeResult，CLI 可能再截短，code mode 下模型只看自己打印的部分） */
    tokens: number;
    /** toolCallId → [tokens, 图片张数]。只增不减；最多 MAX_CALLS 条（也受 MANIFEST_MAX_BYTES 限制），再多的记进 more */
    calls: Record<string, [tokens: number, images: number]>;
    more: { calls: number; tokens: number } | null;
    /** AI 在这一轮前几步自己写的（说明、真的发出去的推理、调用参数）：API 每一步都会再发一遍；CLI 不知道，写 0 */
    own: number;
    /** CLI：lastReported − firstReported（≥ 0，count ≥ 2 才写），这一轮新加进上下文的全部（查到的 + AI 自己的步骤）；API 和没报的 null（spec F2） */
    reported: number | null;
  };
  /**
   * CLI 自己加的（基础指令、自带工具说明、环境说明）；API 轮次 null。
   * measured = CLI 报告的第一次请求输入 − requests.first（≥ 0，含估算误差）；previous = 「下一轮（预计）」借这段对话上一次实测的数；
   * unknown = 这版 CLI 没报每次请求的用量（tokens 为 null）。text：ScreenMemo 自己提供给 CLI 的基础说明（v1 没有，null）
   */
  cliExtra: { tokens: number | null; basis: "measured" | "previous" | "unknown"; text: TextRef | null } | null;
};

/** 读库 / 读 metadata 时的最小形状检查（老数据、坏数据不当成清单） */
export function isContextManifest(value: unknown): value is ContextManifest {
  if (!value || typeof value !== "object") return false;
  const m = value as Partial<ContextManifest>;
  return (
    m.v === 1 &&
    (m.path === "api" || m.path === "cli") &&
    typeof m.capTokens === "number" &&
    !!m.requests &&
    typeof m.requests === "object" &&
    !!m.system &&
    !!m.tools &&
    !!m.history &&
    Array.isArray(m.history.groups) &&
    !!m.user &&
    !!m.results &&
    !!m.results.calls &&
    typeof m.results.calls === "object"
  );
}

/**
 * 一轮（assistant-ui 合并的一串 assistant UIMessage）对应的清单：取**最后一条**带清单的（spec F19；审批续写在同一条消息上接着记）。
 * 没有就是 null（这一轮在开始记录之前，界面写「这一轮没有记录模型上下文」）
 */
export function turnManifest(messages: readonly { metadata?: unknown }[]): ContextManifest | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const context = (messages[i]?.metadata as { context?: unknown } | undefined)?.context;
    if (isContextManifest(context)) return context;
  }
  return null;
}

/* =====================================================================
   「下一轮（预计）」和数据接口
   ===================================================================== */

/** 「下一轮（预计）」：按现在的设置和现在的对话现算，不落库。texts = 这份清单引用的原文（system / tools），也进了 loadTexts 的缓存 */
export type ContextPreview = { manifest: ContextManifest; texts: ContextText[] };

export type ContextPreviewResult =
  | { status: "ready"; preview: ContextPreview }
  /** 还没有选模型（界面：「还没有选模型，没法估算」） */
  | { status: "no-model" }
  /** 正在回答 / 正在压缩：不算（界面不显示「没有模型」，等回答完再取） */
  | { status: "busy" }
  /** 算的过程中切了对话或对话变了：结果作废，界面不显示（spec F20d；之后会有新的 modelContext 引用，重取即可） */
  | { status: "stale" }
  /** 算的时候出错（不会把原因、原文带出来，spec F25） */
  | { status: "failed" };

/**
 * useAiChat().modelContext（A 在 Ai.tsx 实现，B 只调用）。
 * 对象引用只在会影响结果的输入变化时才换：对话、chat.messages、设置（settingsKey）、integrations。B 按引用变化重取。
 */
export type ModelContextApi = {
  /**
   * 先查内存（这次会话里抓到的、可能还没落库的），再按当前对话查库。找不到的 hash 不在返回的 Map 里（界面：「原文没有留下」）；
   * 老后端没有这个命令时返回空 Map、不抛；真出错（IPC 失败）才 reject（界面：「没能读取原文」）
   */
  loadTexts(hashes: readonly string[]): Promise<ReadonlyMap<string, ContextText>>;
  /** 「下一轮（预计）」：只在用户选中它时才调；结果按输入缓存，同一个引用重复调返回同一个结果 */
  previewNext(): Promise<ContextPreviewResult>;
};

/* =====================================================================
   A、B 共用的分组规则
   ===================================================================== */

/** 遇到 user 就开新组；第一组可能没有 user（压缩后保留的尾部从 assistant 开始） */
export function groupByUserStart<M extends { role: string }>(messages: readonly M[]): M[][] {
  const out: M[][] = [];
  for (const m of messages) {
    if (m.role === "user" || out.length === 0) out.push([m]);
    else out[out.length - 1].push(m);
  }
  return out;
}
