/**
 * 「模型上下文」的抓取（spec §3）：每一轮记一份只有数字和引用的清单（contextManifest.ts 的 ContextManifest），
 * 由 Ai.tsx 的 messageMetadata 写进 assistant 消息的 metadata.context。
 *
 * - API 模型：ToolLoopAgent 的 onStepStart（agent.ts 只在 API 分支挂）→ apiStep。回调里的 instructions / messages / stepTools
 *   就是这一步发给服务商的东西（工具结果已经过 toModelOutput）；429 / 5xx 重试时同一步会再回调一次，按 stepNumber 覆盖（F4）。
 *   Chat Completions 的 withToolImages 中间件在这之后才把截图挪进插进来的 user 消息、加两句约 100 B 的说明：图片仍记在对应的
 *   工具结果名下，那两句忽略不计（F24；不把抓取挪进中间件：压缩、子代理也走 buildModel）。
 * - 本机 CLI：cliModel.ts 的 startStream（交给 CLI 的 system / prompt / 工具）→ cliRequest；每个交回 CLI 的工具结果 → cliResult；
 *   主进程转来的每次请求的输入（requests 事件）→ cliStats。SDK 那一层看到的历史工具结果 CLI 并没有收到，所以不用 SDK 回调。
 *
 * 规矩：只读、同步、自己吞掉异常（errors 只计数，不打日志、不把原文带进报错，F25）；不改任何发送内容。
 * tokens 一律按 tokenEstimate.ts 估（UTF-8 字节 ÷ 4 向上取整，图片每张 IMAGE_TOKENS）。
 * 大段原文（给 AI 的说明、工具目录）只交给 sink（Ai.tsx 的内存缓存，落库见 persistMessages），清单里只放 TextRef。
 *
 * 清单的大小和深合并（F6）：客户端按键深合并 metadata，所以 results.calls 只增不减——加入时判断预算，超了只记进 more；
 * history.groups 是数组（整个替换），每次快照按预算从最旧的一组开始挪进 earlier。
 */
import {
  MANIFEST_MAX_BYTES,
  MAX_CALLS,
  MAX_GROUPS,
  TEXT_CAP_BYTES,
  capContextText,
  groupByUserStart,
  isSummaryText,
  serializeToolCatalog,
  textHash,
  type ContextManifest,
  type ContextText,
  type ContextTextKind,
  type ContextWindowSource,
  type HistoryGroup,
  type TextRef,
  type ToolCatalogEntry,
} from "./contextManifest";
import { asSchema } from "ai";
import { FILE_TOKENS, IMAGE_TOKENS, tokensOfBytes, utf8Bytes } from "./tokenEstimate";
import { FLATTEN_SEPARATOR, flattenMessage } from "./cliPrompt";
import type { AiProtocol } from "./presets";
import type { BridgeToolResult, CliKind, CliRequestStats } from "./cliTools";

/* =====================================================================
   小工具
   ===================================================================== */

/** 范围、上下文卡（pages/ai/queryContext.ts injectQueryContext 写在用户消息最前面，带一个换行） */
const QUERY_CONTEXT_RE = /<query_context>[\s\S]*?<\/query_context>\n?/g;
/** 发送时间（agent.ts stampTurnTime / TURN_TIME_TAG，写在用户消息末尾，前面带一个换行） */
const TURN_TIME_RE = /\n?<turn_time>[\s\S]*?<\/turn_time>/g;

const SEPARATOR_BYTES = utf8Bytes(FLATTEN_SEPARATOR);

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return "";
  }
}

const isImageMedia = (mediaType: unknown) => String(mediaType ?? "").toLowerCase().startsWith("image");

/** 一段文字里 <query_context> / <turn_time> / 其余各多少字节 */
function splitUserBytes(text: string): { text: number; scope: number; time: number } {
  let scope = 0;
  let time = 0;
  const rest = text
    .replace(QUERY_CONTEXT_RE, (m) => {
      scope += utf8Bytes(m);
      return "";
    })
    .replace(TURN_TIME_RE, (m) => {
      time += utf8Bytes(m);
      return "";
    });
  return { text: utf8Bytes(rest), scope, time };
}

/** system 消息 / instructions（string、SystemModelMessage 或它们的数组）→ 文字 */
function instructionsText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(instructionsText).filter(Boolean).join(FLATTEN_SEPARATOR);
  if (value && typeof value === "object") {
    const content = (value as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join("");
  }
  return "";
}

/** 一条模型消息的全部文字（text part 接起来） */
function messageText(m: any): string {
  if (typeof m?.content === "string") return m.content;
  return (m?.content ?? []).map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join("");
}

/**
 * 这条推理在历史里真的发给服务商吗（spec F5，按各家适配器的实际规则）：
 * openai-compatible 发成 reasoning_content、google 发成 thought 文字；anthropic 只发带 Anthropic 签名的 thinking 块；
 * openai（Chat Completions 不发，Responses 只发引用）和 CLI 不算
 */
export function reasoningSent(protocol: AiProtocol, part: any): boolean {
  switch (protocol) {
    case "openai-compatible":
    case "google":
      return true;
    case "anthropic": {
      const signature = part?.providerOptions?.anthropic?.signature;
      return typeof signature === "string" && signature.length > 0;
    }
    default:
      return false;
  }
}

/**
 * 一个工具结果（ToolResultOutput，toModelOutput 之后的）的估算 → [tokens（含图片）, 图片张数]：
 * json / error-json 按 JSON 文字，text / error-text 按文字，content 按文字项 + 每张图 IMAGE_TOKENS（别的文件按 FILE_TOKENS）
 */
export function resultSize(output: unknown): [number, number] {
  const o = output as any;
  if (!o || typeof o !== "object") return [tokensOfBytes(utf8Bytes(o == null ? "" : String(o))), 0];
  switch (o.type) {
    case "text":
    case "error-text":
      return [tokensOfBytes(utf8Bytes(String(o.value ?? ""))), 0];
    case "json":
    case "error-json":
      return [tokensOfBytes(utf8Bytes(jsonText(o.value))), 0];
    case "execution-denied":
      return [tokensOfBytes(utf8Bytes(String(o.reason ?? ""))), 0];
    case "content": {
      let bytes = 0;
      let images = 0;
      let files = 0;
      for (const item of Array.isArray(o.value) ? o.value : []) {
        if (item?.type === "text") bytes += utf8Bytes(String(item.text ?? ""));
        else if (item?.type === "file" && item.data?.type === "text") bytes += utf8Bytes(String(item.data.text ?? ""));
        else if (String(item?.type ?? "").startsWith("image") || isImageMedia(item?.mediaType)) images += 1;
        else files += 1;
      }
      return [tokensOfBytes(bytes) + images * IMAGE_TOKENS + files * FILE_TOKENS, images];
    }
    default:
      return [tokensOfBytes(utf8Bytes(jsonText(o))), 0];
  }
}

/** 交回 CLI 的结果（toBridgeResult）的估算 → [tokens（含图片）, 图片张数]。主进程可能再截短（40 万字），CLI 也可能截 */
export function bridgeResultSize(result: BridgeToolResult): [number, number] {
  let bytes = 0;
  let images = 0;
  for (const item of result?.content ?? []) {
    if (item?.type === "image") images += 1;
    else bytes += utf8Bytes(String((item as { text?: unknown })?.text ?? ""));
  }
  return [tokensOfBytes(bytes) + images * IMAGE_TOKENS, images];
}

/* =====================================================================
   一次请求 → 各段
   ===================================================================== */

/** 发给模型的一个工具定义（SDK 的 stepTools：{ type: "function", name, description, inputSchema }；CLI 的 CliToolSpec 同形） */
export type ToolDef = { name: string; description?: string; inputSchema?: unknown };

export type ToolSources = { external?: ReadonlySet<string> };

/** 工具定义 → 目录条目（名字 + 描述 + schema 的估算 tokens）；use_skill = 你装的技能，外接 MCP 的动态名 = 外接 MCP */
export function toolCatalog(defs: readonly ToolDef[], sources: ToolSources = {}): ToolCatalogEntry[] {
  const out: ToolCatalogEntry[] = [];
  for (const def of defs) {
    if (!def || typeof def.name !== "string" || !def.name) continue;
    const description = typeof def.description === "string" ? def.description : "";
    const raw = def.inputSchema;
    // SDK 的 jsonSchema 可能是 Promise（异步的 schema）：同步回调里拿不到，按没有参数记
    const inputSchema =
      raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { then?: unknown }).then !== "function"
        ? (raw as Record<string, unknown>)
        : {};
    out.push({
      name: def.name,
      description,
      inputSchema,
      source: def.name === "use_skill" ? "skill" : sources.external?.has(def.name) ? "mcp" : "builtin",
      tokens: tokensOfBytes(utf8Bytes(def.name) + utf8Bytes(description) + utf8Bytes(jsonText(inputSchema))),
    });
  }
  return out;
}

/**
 * 工具目录的原文超过 maxBytes 时按整条截（不按字节切开 JSON，存下的总能 parseToolCatalog）：从前往后放得下的整条留下；
 * 第一条放不下的去掉参数 schema、描述截到剩下的地方（名字、来源、tokens 还在），能放下就留下这一条，然后停。截了就 truncated = true
 */
export function capToolCatalog(
  entries: readonly ToolCatalogEntry[],
  maxBytes: number = TEXT_CAP_BYTES,
  body: string = serializeToolCatalog(entries),
): { body: string; truncated: boolean } {
  if (utf8Bytes(body) <= maxBytes) return { body, truncated: false };
  const kept: string[] = [];
  let used = 2; // "[" 和 "]"
  for (const entry of entries) {
    const sep = kept.length > 0 ? 1 : 0;
    const whole = JSON.stringify(entry);
    const size = utf8Bytes(whole);
    if (used + sep + size <= maxBytes) {
      kept.push(whole);
      used += sep + size;
      continue;
    }
    // JSON 转义可能让描述变长：放不下就把描述的预算减半再试，直到放下或者描述为空
    let room = maxBytes - used - sep - utf8Bytes(JSON.stringify({ ...entry, description: "", inputSchema: {} }));
    while (room >= 0) {
      const slim = JSON.stringify({ ...entry, description: capContextText(entry.description, room).body, inputSchema: {} });
      const slimSize = utf8Bytes(slim);
      if (used + sep + slimSize <= maxBytes) {
        kept.push(slim);
        used += sep + slimSize;
        break;
      }
      room = room > 0 ? Math.floor(room / 2) : -1;
    }
    break;
  }
  return { body: `[${kept.join(",")}]`, truncated: true };
}

/** 一次请求量出来的各段（还没过预算、还没换成 TextRef） */
export type Measured = {
  /** 给 AI 的说明：tokens 含 messages 里混进来的 system 消息；body 是 instructions 原文 */
  system: { tokens: number; body: string };
  /** 工具目录；null = 这一次没量（API 只在第 0 步量） */
  tools: ToolCatalogEntry[] | null;
  /** 压缩摘要；body = 摘要消息的全部文字（textHash("summary", body) 和界面的 sum_ 消息对得上） */
  summary: { tokens: number; body: string } | null;
  /** 之前的对话，从旧到新 */
  groups: HistoryGroup[];
  user: ContextManifest["user"];
  /** 这一轮已经走过的步骤里的工具结果（按出现的顺序）：[toolCallId, tokens（含图片）, 图片张数] */
  calls: [string, number, number][];
  /** AI 在这一轮前几步自己写的（说明、真的发出去的推理、调用参数） */
  own: number;
};

const ZERO_USER: ContextManifest["user"] = { tokens: 0, text: 0, scope: 0, time: 0, images: 0, files: 0 };

/** imagesSent=false：图片照样记张数，但不算进这一次请求（Claude CLI 之后自己用 Read 读，读到的算在它报的后续请求里） */
function userTotals(text: number, scope: number, time: number, images: number, files: number, imagesSent = true): ContextManifest["user"] {
  const t = tokensOfBytes(text);
  const s = tokensOfBytes(scope);
  const tm = tokensOfBytes(time);
  const imageTokens = imagesSent ? images * IMAGE_TOKENS : 0;
  return { tokens: t + s + tm + imageTokens + files * FILE_TOKENS, text: t, scope: s, time: tm, images, files };
}

/**
 * API：onStepStart 的 instructions / messages（ModelMessage[]）/ stepTools → 各段。
 * - 摘要：messages[0] 是 assistant、文字以 SUMMARY_PREFIX 开头；
 * - 最后一条 user 之前（摘要之后）按 groupByUserStart 分组是「之前的对话」，它是「这一轮你发的」，之后是这一轮已经走过的步骤；
 * - 工具结果按 toolCallId 缓存大小（cache，跨步复用，每个结果只 stringify 一次）。
 */
export function measureApiRequest(input: {
  instructions: unknown;
  messages: readonly any[];
  toolDefs?: readonly ToolDef[] | null;
  cache?: Map<string, [number, number]>;
  protocol: AiProtocol;
  sources?: ToolSources;
}): Measured {
  const { protocol } = input;
  const cache = input.cache ?? new Map<string, [number, number]>();
  const sized = (part: any): [number, number] => {
    const id = typeof part?.toolCallId === "string" ? part.toolCallId : "";
    const hit = id ? cache.get(id) : undefined;
    if (hit) return hit;
    const size = resultSize(part?.output);
    if (id) cache.set(id, size);
    return size;
  };
  const systemBody = instructionsText(input.instructions);
  let systemBytes = utf8Bytes(systemBody);
  const messages = input.messages.filter((m) => {
    if (m?.role !== "system") return true;
    systemBytes += utf8Bytes(instructionsText(m)) + SEPARATOR_BYTES;
    return false;
  });

  let start = 0;
  let summary: Measured["summary"] = null;
  if (messages[0]?.role === "assistant" && isSummaryText(messageText(messages[0]))) {
    const body = messageText(messages[0]);
    summary = { tokens: tokensOfBytes(utf8Bytes(body)), body };
    start = 1;
  }
  let u = -1;
  for (let i = messages.length - 1; i >= start; i -= 1) {
    if (messages[i]?.role === "user") {
      u = i;
      break;
    }
  }

  // 之前的对话
  const groups: HistoryGroup[] = [];
  for (const group of groupByUserStart(messages.slice(start, u < 0 ? messages.length : u))) {
    let userBytes = 0;
    let images = 0;
    let files = 0;
    let answerBytes = 0;
    let answerExtra = 0;
    let callBytes = 0;
    let resultTokens = 0;
    let calls = 0;
    for (const m of group) {
      const parts: any[] = typeof m?.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m?.content) ? m.content : [];
      for (const part of parts) {
        if (m.role === "user") {
          if (part?.type === "text") userBytes += utf8Bytes(String(part.text ?? ""));
          else if (part?.type === "image" || (part?.type === "file" && isImageMedia(part.mediaType))) images += 1;
          else if (part?.type === "file") files += 1;
        } else if (m.role === "assistant") {
          if (part?.type === "text") answerBytes += utf8Bytes(String(part.text ?? ""));
          else if (part?.type === "reasoning") answerBytes += reasoningSent(protocol, part) ? utf8Bytes(String(part.text ?? "")) : 0;
          else if (part?.type === "tool-call") {
            calls += 1;
            callBytes += utf8Bytes(jsonText(part.input ?? {}));
          } else if (part?.type === "tool-result") resultTokens += sized(part)[0];
          else if (part?.type === "file") answerExtra += isImageMedia(part.mediaType) ? IMAGE_TOKENS : FILE_TOKENS;
        } else if (m.role === "tool" && part?.type === "tool-result") {
          resultTokens += sized(part)[0];
        }
      }
    }
    groups.push([
      tokensOfBytes(userBytes) + images * IMAGE_TOKENS + files * FILE_TOKENS,
      tokensOfBytes(answerBytes) + answerExtra,
      tokensOfBytes(callBytes) + resultTokens,
      calls,
      images,
    ]);
  }

  // 这一轮你发的
  let user = ZERO_USER;
  if (u >= 0) {
    const m = messages[u];
    const parts: any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    let text = 0;
    let scope = 0;
    let time = 0;
    let images = 0;
    let files = 0;
    for (const part of parts) {
      if (part?.type === "text") {
        const split = splitUserBytes(String(part.text ?? ""));
        text += split.text;
        scope += split.scope;
        time += split.time;
      } else if (part?.type === "image" || (part?.type === "file" && isImageMedia(part.mediaType))) images += 1;
      else if (part?.type === "file") files += 1;
    }
    user = userTotals(text, scope, time, images, files);
  }

  // 这一轮已经走过的步骤
  const calls: [string, number, number][] = [];
  let ownBytes = 0;
  let ownExtra = 0;
  for (const m of u >= 0 ? messages.slice(u + 1) : []) {
    const parts: any[] = typeof m?.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m?.content) ? m.content : [];
    for (const part of parts) {
      if (part?.type === "tool-result") {
        const [tokens, images] = sized(part);
        calls.push([String(part.toolCallId ?? ""), tokens, images]);
      } else if (m.role !== "assistant") continue;
      else if (part?.type === "text") ownBytes += utf8Bytes(String(part.text ?? ""));
      else if (part?.type === "reasoning") ownBytes += reasoningSent(protocol, part) ? utf8Bytes(String(part.text ?? "")) : 0;
      else if (part?.type === "tool-call") ownBytes += utf8Bytes(jsonText(part.input ?? {}));
      else if (part?.type === "file") ownExtra += isImageMedia(part.mediaType) ? IMAGE_TOKENS : FILE_TOKENS;
    }
  }

  return {
    system: { tokens: tokensOfBytes(systemBytes), body: systemBody },
    tools: input.toolDefs ? toolCatalog(input.toolDefs, input.sources) : null,
    summary,
    groups,
    user,
    calls: calls.filter(([id]) => id),
    own: tokensOfBytes(ownBytes) + ownExtra,
  };
}

/**
 * CLI：交给 CLI 的 system、prompt 原串和工具 → 各段（spec §3.3、F7）。
 * 先按消息分组（groupByUserStart），每条消息按 flattenMessage 压成的那一段量（只有工具调用的回答、空白的消息不占一段），
 * 段与段之间的分隔算在前一段里；本轮附图的说明和对不上的零头算进「这一轮你发的」——各段加起来正好是 promptText 的字节数。
 * messages = 交给 CLI 的对话（不含 system 消息，含了也跳过）；images = 本轮真正附上的图片张数。
 * kind：Codex 把图片作为 localImage 附在第一次请求里，算进「这一轮你发的」；Claude 只拿到文件路径、之后自己用 Read 读，
 * 图片不在第一次请求里（只记张数），读到的内容在 Claude 报的后续请求输入里（results.reported）
 */
export function measureCliRequest(input: {
  system: string;
  messages: readonly any[];
  promptText: string;
  tools: readonly ToolDef[];
  images: number;
  kind?: CliKind | null;
  sources?: ToolSources;
}): Measured {
  const messages = input.messages.filter((m) => m?.role !== "system");
  let start = 0;
  let summaryMessage: any = null;
  if (messages[0]?.role === "assistant" && isSummaryText(messageText(messages[0]))) {
    summaryMessage = messages[0];
    start = 1;
  }
  let u = -1;
  for (let i = messages.length - 1; i >= start; i -= 1) {
    if (messages[i]?.role === "user") {
      u = i;
      break;
    }
  }
  // 每条消息那一段的字节（含它后面的分隔）：先找出最后一个不空的段，它后面没有分隔
  const chunks = messages.map((m) => flattenMessage(m));
  let lastNonEmpty = -1;
  chunks.forEach((chunk, i) => {
    if (chunk) lastNonEmpty = i;
  });
  const bytesAt = (i: number) => (chunks[i] ? utf8Bytes(chunks[i]) + (i < lastNonEmpty ? SEPARATOR_BYTES : 0) : 0);

  let accounted = 0;
  let summary: Measured["summary"] = null;
  if (summaryMessage) {
    const bytes = bytesAt(0);
    accounted += bytes;
    summary = { tokens: tokensOfBytes(bytes), body: messageText(summaryMessage) };
  }

  const groups: HistoryGroup[] = [];
  const historyEnd = u < 0 ? messages.length : u;
  let index = start;
  for (const group of groupByUserStart(messages.slice(start, historyEnd))) {
    let userBytes = 0;
    let answerBytes = 0;
    let calls = 0;
    for (const m of group) {
      const bytes = bytesAt(index);
      index += 1;
      accounted += bytes;
      if (m.role === "user") userBytes += bytes;
      else answerBytes += bytes;
      if (m.role === "assistant" && Array.isArray(m.content)) calls += m.content.filter((p: any) => p?.type === "tool-call").length;
    }
    // CLI 只带文字：之前的工具结果、推理、图片（只剩一句占位，按文字算）都不发
    groups.push([tokensOfBytes(userBytes), tokensOfBytes(answerBytes), 0, calls, 0]);
  }

  let ownBytes = 0;
  for (let i = u + 1; u >= 0 && i < messages.length; i += 1) ownBytes += bytesAt(i);
  accounted += ownBytes;

  let user = ZERO_USER;
  if (u >= 0) {
    const chunkBytes = bytesAt(u);
    const split = splitUserBytes(chunks[u]);
    // 本轮附图的说明（和它前面的空行）、和 promptText 对不上的零头都算在「你写的话」里
    const residual = Math.max(0, utf8Bytes(input.promptText) - accounted - chunkBytes);
    const sepAndRest = chunkBytes - utf8Bytes(chunks[u]);
    user = userTotals(split.text + sepAndRest + residual, split.scope, split.time, Math.max(0, input.images), 0, input.kind !== "claude");
  }

  return {
    system: { tokens: tokensOfBytes(utf8Bytes(input.system)), body: input.system },
    tools: toolCatalog(input.tools, input.sources),
    summary,
    groups,
    user,
    calls: [],
    own: tokensOfBytes(ownBytes),
  };
}

/* =====================================================================
   recorder
   ===================================================================== */

export type RecorderInit = {
  path: "api" | "cli";
  cliKind: CliKind | null;
  protocol: AiProtocol;
  /** budget.capForModel（进度条、自动压缩用的同一个数） */
  capTokens: number;
  /** budget.modelWindow：CLI 运行时报了窗口再改成 "cli" */
  windowTokens: number;
  windowSource: ContextWindowSource;
  /** Codex code mode（cliModelInfo(...).toolMode === "code_mode_only"，F1）；这一轮桥接来的调用 id 是 exec- 开头时也会变成 true */
  deferred?: boolean;
  /** 审批之后续写同一条消息：上一段的清单（步数、calls 接着记，第一次请求的数字保留） */
  resumeFrom?: ContextManifest | null;
  /** 测试用 */
  now?: () => number;
};

type Part = { tokens: number; text: TextRef | null };

/** 预算里给后来才变大的字段（more / earlier 从 null 变成对象、数字变长）留的余量 */
const BUDGET_SLACK = 384;

const finiteCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

/**
 * 一轮的抓取器（transport 级：Ai.tsx 每个 transport 一个，AiPageTransport.sendMessages 里 begin）。
 * snapshot() 按 rev 缓存；messageMetadata 比较 rev 决定要不要多发一个 message-metadata。
 */
export class ContextRecorder {
  /** 单调递增：清单（可能）变了就加一 */
  rev = 0;
  /** 吞掉的异常数（不打日志，F25；测试读它） */
  errors = 0;

  private external: ReadonlySet<string> = new Set();
  private init: RecorderInit | null = null;
  private captured = false;
  private capturedAt = 0;
  private system: Part = { tokens: 0, text: null };
  private tools: { tokens: number; count: number; text: TextRef | null } | null = null;
  private summary: Part | null = null;
  private groups: HistoryGroup[] = [];
  private user: ContextManifest["user"] = ZERO_USER;
  private own = 0;
  /** 记进 results.calls 的（只增不减）和超了预算、只记进 more 的 */
  private calls = new Map<string, [number, number]>();
  private callsBytes = 0;
  private more = new Map<string, [number, number]>();
  /** API：最近一步的 messages 里的工具结果合计（各段 = 最后一次请求的样子） */
  private stepResults = 0;
  private resultCache = new Map<string, [number, number]>();
  private stepOffset = 0;
  private maxStep = -1;
  private lastStep = -1;
  private firstTotal: number | null = null;
  private resumed = false;
  private resumeFirstReported: number | null = null;
  private resumeLastReported: number | null = null;
  private reported = new Map<number, number>();
  private lastReportedStep = -1;
  private stats: CliRequestStats | null = null;
  private deferred = false;
  private cached: { rev: number; manifest: ContextManifest | null } | null = null;
  /** 原文的 TextRef 按 kind 记住最近一份（同一段说明每一步都一样，不重复截短、算 hash） */
  private textMemo = new Map<ContextTextKind, { body: string; stored: string; ref: TextRef }>();
  /** 这一轮已经交给 sink 的 hash */
  private sunk = new Set<string>();

  constructor(private readonly sink: (text: ContextText) => void) {}

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      this.errors += 1;
    }
  }

  private now(): number {
    return this.init?.now?.() ?? Date.now();
  }

  /** 外接 MCP 工具的动态名（buildChatAgent 建好工具表时给；工具目录按它标「外接 MCP」） */
  setExternalTools(names: Iterable<string>): void {
    this.safe(() => {
      this.external = new Set(names);
    });
  }

  /** 新的一轮（或审批之后续写同一条消息）。在 AiPageTransport.sendMessages 里同步调，不在 messageMetadata 的 start 里清零 */
  begin(init: RecorderInit): void {
    this.safe(() => {
      this.init = init;
      this.captured = false;
      this.capturedAt = 0;
      this.system = { tokens: 0, text: null };
      this.tools = null;
      this.summary = null;
      this.groups = [];
      this.user = ZERO_USER;
      this.own = 0;
      this.calls = new Map();
      this.callsBytes = 0;
      this.more = new Map();
      this.stepResults = 0;
      this.resultCache = new Map();
      this.stepOffset = 0;
      this.maxStep = -1;
      this.lastStep = -1;
      this.firstTotal = null;
      this.resumed = false;
      this.resumeFirstReported = null;
      this.resumeLastReported = null;
      this.reported = new Map();
      this.lastReportedStep = -1;
      this.stats = null;
      this.deferred = !!init.deferred;
      this.sunk = new Set();
      const from = init.resumeFrom;
      if (from) {
        this.resumed = true;
        this.stepOffset = Math.max(0, finiteCount(from.requests?.count) ?? 0);
        this.capturedAt = from.capturedAt;
        this.firstTotal = finiteCount(from.requests?.first);
        this.resumeFirstReported = finiteCount(from.requests?.firstReported);
        this.resumeLastReported = finiteCount(from.requests?.lastReported);
        this.deferred = this.deferred || from.tools?.deferred === true;
        for (const [id, value] of Object.entries(from.results?.calls ?? {})) {
          if (!Array.isArray(value)) continue;
          const entry: [number, number] = [finiteCount(value[0]) ?? 0, finiteCount(value[1]) ?? 0];
          this.calls.set(id, entry);
          this.callsBytes += entryBytes(id, entry);
        }
      }
      this.rev += 1;
    });
  }

  /** API：ToolLoopAgent 的 onStepStart 事件（同步；按 stepNumber 覆盖，重试时同一步再来一次结果一样） */
  apiStep(ev: any): void {
    this.safe(() => {
      const init = this.init;
      if (!init || init.path !== "api") return;
      const step = Math.max(0, Number(ev?.stepNumber) || 0);
      const toolDefs = step === 0 || !this.tools ? apiToolDefs(ev) : null;
      const measured = measureApiRequest({
        instructions: ev?.instructions,
        messages: Array.isArray(ev?.messages) ? ev.messages : [],
        toolDefs,
        cache: this.resultCache,
        protocol: init.protocol,
        sources: { external: this.external },
      });
      this.apply(measured);
      this.own = measured.own;
      let results = 0;
      for (const [id, tokens, images] of measured.calls) {
        this.addCall(id, tokens, images);
        results += tokens;
      }
      this.stepResults = results;
      const abs = this.stepOffset + step;
      this.lastStep = abs;
      this.maxStep = Math.max(this.maxStep, abs);
      if (step === 0 && !this.resumed) this.firstTotal = this.sendTotal() + results + measured.own;
      this.markCaptured();
    });
  }

  /** API：finish-step 的 usage.inputTokens（服务商报告的这一步的输入） */
  stepUsage(inputTokens: number | undefined): void {
    this.safe(() => {
      if (this.init?.path !== "api" || this.lastStep < 0) return;
      const n = finiteCount(inputTokens);
      if (n == null) return;
      this.reported.set(this.lastStep, n);
      this.lastReportedStep = this.lastStep;
      this.bump();
    });
  }

  /**
   * CLI：工具就绪、CLI 即将发出第一次模型请求时（cliModel.ts 在 tools ready 事件上调；工具没起来的轮次不调，清单就是 null =「没有记录」）。
   * kind 不给时用 begin 时的 cliKind
   */
  cliRequest(input: { system: string; messages: readonly any[]; promptText: string; tools: readonly ToolDef[]; images: number; kind?: CliKind | null }): void {
    this.safe(() => {
      if (this.init?.path !== "cli") return;
      const measured = measureCliRequest({ ...input, kind: input.kind ?? this.init.cliKind, sources: { external: this.external } });
      this.apply(measured);
      this.own = measured.own;
      this.lastStep = Math.max(this.lastStep, 0);
      this.markCaptured();
    });
  }

  /** CLI：交回 CLI 的一个工具结果（和 invoke("cli_tool_result") 的是同一个对象） */
  cliResult(callId: string, result: BridgeToolResult): void {
    this.safe(() => {
      if (this.init?.path !== "cli" || !callId) return;
      const [tokens, images] = bridgeResultSize(result);
      this.addCall(callId, tokens, images);
      // Codex code mode 下桥接来的调用是 exec 里的嵌套调用（id 是 exec-<uuid>）：工具说明没放在开头
      if (this.init.cliKind === "codex" && callId.startsWith("exec-")) this.deferred = true;
      this.bump();
    });
  }

  /** CLI：主进程转来的每次请求的输入、请求次数、上下文窗口（累计值，后来的覆盖先来的） */
  cliStats(stats: CliRequestStats): void {
    this.safe(() => {
      if (this.init?.path !== "cli" || !stats || typeof stats !== "object") return;
      this.stats = {
        count: finiteCount(stats.count) ?? 0,
        firstInput: finiteCount(stats.firstInput),
        lastInput: finiteCount(stats.lastInput),
        contextWindow: finiteCount(stats.contextWindow),
      };
      this.bump();
    });
  }

  /** 这一轮的清单（按 rev 缓存）；begin 之后、第一次抓到之前是 null */
  snapshot(): ContextManifest | null {
    if (this.cached?.rev === this.rev) return this.cached.manifest;
    let manifest: ContextManifest | null = null;
    try {
      manifest = this.captured ? this.build() : null;
    } catch {
      this.errors += 1;
      manifest = null;
    }
    this.cached = { rev: this.rev, manifest };
    return manifest;
  }

  /* ---------------- 内部 ---------------- */

  private bump(): void {
    this.rev += 1;
  }

  private markCaptured(): void {
    if (!this.captured) {
      this.captured = true;
      if (!this.resumed || !this.capturedAt) this.capturedAt = this.now();
    }
    this.bump();
  }

  /** cap：超过 TEXT_CAP_BYTES 时怎么截（默认按字节；工具目录按整条，见 capToolCatalog） */
  private textRef(kind: ContextTextKind, body: string, cap: (body: string) => { body: string; truncated: boolean } = capContextText): TextRef {
    let memo = this.textMemo.get(kind);
    if (!memo || memo.body !== body) {
      const capped = cap(body);
      memo = { body, stored: capped.body, ref: { hash: textHash(kind, capped.body), truncated: capped.truncated } };
      this.textMemo.set(kind, memo);
    }
    if (!this.sunk.has(memo.ref.hash)) {
      this.sunk.add(memo.ref.hash);
      try {
        this.sink({ hash: memo.ref.hash, kind, body: memo.stored });
      } catch {
        this.errors += 1;
      }
    }
    return memo.ref;
  }

  private apply(m: Measured): void {
    this.system = { tokens: m.system.tokens, text: m.system.body ? this.textRef("system", m.system.body) : null };
    const tools = m.tools;
    if (tools) {
      this.tools = {
        tokens: tools.reduce((sum, entry) => sum + entry.tokens, 0),
        count: tools.length,
        // 超长时按整条截（F：按字节切开的 JSON 读不回来，整段会被当成「原文没有留下」）
        text: tools.length > 0 ? this.textRef("tools", serializeToolCatalog(tools), (body) => capToolCatalog(tools, TEXT_CAP_BYTES, body)) : null,
      };
    }
    // 摘要原文不另存（F14）：hash 按全文算，界面拿当时的 sum_ 消息比对
    this.summary = m.summary ? { tokens: m.summary.tokens, text: { hash: textHash("summary", m.summary.body), truncated: false } } : null;
    this.groups = m.groups;
    this.user = m.user;
  }

  /** 发给模型的固定部分（说明、工具（code mode 不算）、摘要、之前的对话、这一轮你发的） */
  private sendTotal(): number {
    const tools = this.deferred ? 0 : (this.tools?.tokens ?? 0);
    const history = this.groups.reduce((sum, g) => sum + g[0] + g[1] + g[2], 0);
    return this.system.tokens + tools + (this.summary?.tokens ?? 0) + history + this.user.tokens;
  }

  private addCall(id: string, tokens: number, images: number): void {
    const entry: [number, number] = [Math.max(0, tokens), Math.max(0, images)];
    const admitted = this.calls.get(id);
    if (admitted) {
      this.callsBytes += entryBytes(id, entry) - entryBytes(id, admitted);
      this.calls.set(id, entry);
      return;
    }
    if (this.more.has(id)) {
      this.more.set(id, entry);
      return;
    }
    const size = entryBytes(id, entry);
    if (this.calls.size < MAX_CALLS && this.baseBytes() + this.callsBytes + size <= MANIFEST_MAX_BYTES - BUDGET_SLACK) {
      this.calls.set(id, entry);
      this.callsBytes += size;
    } else {
      this.more.set(id, entry);
    }
  }

  /** 清单除了 calls 的条目和 history.groups 之外的字节 */
  private baseBytes(): number {
    return utf8Bytes(JSON.stringify(this.build({ calls: false, groups: false })));
  }

  private build(opts: { calls: boolean; groups: boolean } = { calls: true, groups: true }): ContextManifest {
    const init = this.init!;
    const cli = init.path === "cli";
    const stats = cli ? this.stats : null;
    const send = this.sendTotal();
    const moreTokens = [...this.more.values()].reduce((sum, [t]) => sum + t, 0);
    const allResults = [...this.calls.values()].reduce((sum, [t]) => sum + t, 0) + moreTokens;
    const results = cli ? allResults : this.stepResults;
    const last = send + results + this.own;
    const first = cli ? send : (this.firstTotal ?? last);
    const firstReported = cli
      ? (stats?.firstInput ?? null)
      : this.resumed
        ? this.resumeFirstReported
        : (this.reported.get(0) ?? null);
    const lastReported = cli ? (stats?.lastInput ?? null) : (this.reported.get(this.lastReportedStep) ?? this.resumeLastReported);
    const count = cli ? (stats && stats.count > 0 ? stats.count : 1) : Math.max(1, this.maxStep + 1);
    const window = stats?.contextWindow && stats.contextWindow > 0 ? stats.contextWindow : null;
    const historyTokens = this.groups.reduce((sum, g) => sum + g[0] + g[1] + g[2], 0);

    const manifest: ContextManifest = {
      v: 1,
      path: init.path,
      cliKind: init.cliKind,
      protocol: init.protocol,
      capturedAt: this.capturedAt,
      capTokens: Math.max(0, Math.round(init.capTokens)),
      windowTokens: window ?? Math.max(0, Math.round(init.windowTokens)),
      windowSource: window ? "cli" : init.windowSource,
      requests: { count, first, last, firstReported, lastReported },
      system: { ...this.system },
      tools: { tokens: this.tools?.tokens ?? 0, count: this.tools?.count ?? 0, text: this.tools?.text ?? null, deferred: this.deferred },
      summary: this.summary ? { ...this.summary } : null,
      history: { tokens: historyTokens, groups: [], earlier: null, textOnly: cli },
      user: { ...this.user },
      results: {
        tokens: results,
        calls: opts.calls ? Object.fromEntries(this.calls) : {},
        more: this.more.size > 0 ? { calls: this.more.size, tokens: moreTokens } : null,
        own: this.own,
        reported:
          cli && stats && stats.count >= 2 && stats.firstInput != null && stats.lastInput != null
            ? Math.max(0, stats.lastInput - stats.firstInput)
            : null,
      },
      cliExtra: cli
        ? stats?.firstInput != null
          ? { tokens: Math.max(0, stats.firstInput - first), basis: "measured", text: null }
          : { tokens: null, basis: "unknown", text: null }
        : null,
    };
    if (opts.groups) fitGroups(manifest, this.groups);
    return manifest;
  }
}

/** results.calls 里一项的字节：`"id":[tokens,images],` */
function entryBytes(id: string, [tokens, images]: [number, number]): number {
  return utf8Bytes(JSON.stringify(id)) + String(tokens).length + String(images).length + 5;
}

/** 按预算放 history.groups：最多 MAX_GROUPS 组、整份清单不超过 MANIFEST_MAX_BYTES，放不下的从最旧的一组起合计进 earlier */
function fitGroups(manifest: ContextManifest, all: readonly HistoryGroup[]): void {
  let from = Math.max(0, all.length - MAX_GROUPS);
  const place = () => {
    const kept = all.slice(from);
    const dropped = all.slice(0, from);
    manifest.history.groups = kept.map((g) => [...g] as HistoryGroup);
    manifest.history.earlier =
      dropped.length > 0 ? { groups: dropped.length, tokens: dropped.reduce((sum, g) => sum + g[0] + g[1] + g[2], 0) } : null;
  };
  place();
  let size = utf8Bytes(JSON.stringify(manifest));
  while (size > MANIFEST_MAX_BYTES && from < all.length) {
    // 一次挪掉超出的部分大约对应的组数（每组至少 12 字节），再量
    const step = Math.max(1, Math.ceil((size - MANIFEST_MAX_BYTES) / 12));
    from = Math.min(all.length, from + step);
    place();
    size = utf8Bytes(JSON.stringify(manifest));
  }
}

/** onStepStart 事件里的工具定义：优先运行时的 stepTools（已经按 activeTools 筛过、schema 是 JSON Schema），没有时用 tools + activeTools */
function apiToolDefs(ev: any): ToolDef[] {
  if (Array.isArray(ev?.stepTools)) {
    return ev.stepTools
      .filter((t: any) => t && (t.type === undefined || t.type === "function") && typeof t.name === "string")
      .map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }
  const tools = ev?.tools && typeof ev.tools === "object" ? (ev.tools as Record<string, any>) : {};
  const active: string[] | undefined = Array.isArray(ev?.activeTools) ? ev.activeTools : undefined;
  return Object.keys(tools)
    .filter((name) => !active || active.includes(name))
    .map((name) => {
      const def = tools[name];
      let inputSchema: unknown = {};
      try {
        // 和 SDK 的 prepareTools 一样经 asSchema 转成 JSON Schema；是异步的 schema 时 toolCatalog 按没有参数记
        inputSchema = def?.inputSchema != null ? asSchema(def.inputSchema).jsonSchema : {};
      } catch {
        inputSchema = {};
      }
      return { name, description: typeof def?.description === "string" ? def.description : "", inputSchema };
    });
}

/**
 * 出错 / 中止时把最新的清单放在结束块前面：toUIMessageStream 把 error 那一步的 message-metadata 排在 error 块后面，
 * AbstractChat 处理到 error 块就抛出，后面的合并不进来——被拒的第一次请求就成了「没有记录」，后面的被拒请求显示的是上一次。
 * latest() 返回要合并的 metadata（没有就 undefined，不多发）；只多加 message-metadata 块，别的块原样转发。出错吞掉
 */
export function contextBeforeEnd<T extends { type: string }>(
  stream: ReadableStream<T>,
  latest: () => Record<string, unknown> | undefined,
): ReadableStream<T> {
  return stream.pipeThrough(
    new TransformStream<T, T>({
      transform(chunk, controller) {
        if (chunk?.type === "error" || chunk?.type === "abort") {
          let metadata: Record<string, unknown> | undefined;
          try {
            metadata = latest();
          } catch {
            metadata = undefined;
          }
          if (metadata) controller.enqueue({ type: "message-metadata", messageMetadata: metadata } as unknown as T);
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/* =====================================================================
   原文的内存缓存（Ai.tsx：组件级，不随 transport 重建、不随切换对话清空）
   ===================================================================== */

/** 按 hash 记最近用过的原文（LRU）：抓到的、读库读到的、「下一轮（预计）」算出来的 */
export class ContextTextCache {
  private readonly map = new Map<string, ContextText>();
  constructor(private readonly limit = 32) {}

  get(hash: string): ContextText | undefined {
    const hit = this.map.get(hash);
    if (hit) {
      this.map.delete(hash);
      this.map.set(hash, hit);
    }
    return hit;
  }

  set(text: ContextText): void {
    this.map.delete(text.hash);
    this.map.set(text.hash, text);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  has(hash: string): boolean {
    return this.map.has(hash);
  }

  get size(): number {
    return this.map.size;
  }
}

/** 一份清单引用的、要存进 ai_context_texts 的原文 hash（说明、工具目录、CLI 基础说明；摘要不另存） */
export function storedTextHashes(manifest: ContextManifest): string[] {
  return [manifest.system?.text?.hash, manifest.tools?.text?.hash, manifest.cliExtra?.text?.hash].filter(
    (hash): hash is string => typeof hash === "string" && !!hash,
  );
}
