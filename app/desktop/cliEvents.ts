/**
 * 本机 CLI（Claude Code / Codex）运行时用到的纯逻辑：输出行 → CliEvent、Codex 的 JSON-RPC 路由和服务端请求的答复、
 * 启动参数 / 环境 / 线程配置的拼装。不碰进程和文件（cli.ts 负责），测试直接喂行。
 *
 * 带工具的一轮（cli_run 带 tools）：CLI 经本机工具桥（cli-bridge/）调用 ScreenMemo 的工具，这里只管文字和状态：
 * - 回答 / 推理分段：每段文字一个 id，工具调用之后的文字换新 id（过程行把最后一步之前的当说明、之后的当回答）；
 *   Codex 的 commentary 当推理（reasoning），不混进回答；
 * - 我们的 MCP 服务起没起来（Claude 的 init 行、Codex 的 startupStatus）；
 * - CLI 回显的工具结果（Codex item/completed 里的 result、Claude 的 user 行）带着整张截图的 base64：不读、不转发。
 */
import { BRIDGE_CLIENT_ENV, BRIDGE_ENV, BRIDGE_TOKEN_ENV } from "./cli-bridge/protocol.js";

/* ---------------- 和渲染进程之间的形状（src/ai/cliTools.ts 镜像一份） ---------------- */

export interface CliUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costKind: string | null;
}

/**
 * 工具没能启动的原因（error 事件的 detail；界面按它写哪一环出了问题、怎么修）。
 * lockdown_unavailable = 读不到 Codex 的功能清单，关不掉它自己读文件 / 跑命令的能力，这一轮不跑
 */
export type BridgeFailure =
  | "runtime_missing"
  | "endpoint_failed"
  | "flags_rejected"
  | "protocol_unsupported"
  | "mcp_start_failed"
  | "mcp_start_timeout"
  | "lockdown_unavailable";

export type CliErrorCode = "bridge_unavailable" | "max_turns" | "not_logged_in";

/**
 * 这一轮 CLI 每次模型请求的输入（累计值；「模型上下文」用它量 CLI 自己加了多少、上下文窗口多大）：
 * count = 请求次数；firstInput / lastInput = 第一次 / 最近一次请求的输入 tokens；contextWindow = CLI 报的模型上下文窗口。
 * Codex：thread/tokenUsage/updated 的 last.inputTokens、modelContextWindow（每次请求一条）；
 * Claude：stream_event message_start 的 usage（input + cache_creation + cache_read），窗口在 result.modelUsage[*].contextWindow。
 * 不知道的是 null。src/ai/cliTools.ts 镜像一份
 */
export interface CliRequestStats {
  count: number;
  firstInput: number | null;
  lastInput: number | null;
  contextWindow: number | null;
}

/** 主进程经 screenmemo:cli-event 发给渲染进程的事件 */
export type CliEvent =
  | { type: "delta"; text: string; id?: string }
  | { type: "reasoning"; text: string; id: string }
  | { type: "progress"; text: string }
  | { type: "tools"; state: "ready" }
  | { type: "tool-call"; callId: string; name: string; input: unknown }
  | { type: "tool-cancel"; callId: string; reason: "timeout" | "cli-failed" | "cancelled" | "run-ended"; message?: string }
  | { type: "usage"; usage: CliUsage }
  /** 每次模型请求一回（累计值）：边跑边发，停止、出错、轮次用尽的那一轮也有（usage 只在正常结束时发） */
  | { type: "requests"; stats: CliRequestStats }
  | { type: "done"; ok: boolean }
  | { type: "error"; message: string; code?: CliErrorCode; detail?: BridgeFailure };

/* ---------------- 常量 ---------------- */

/** Claude Code 里我们这台 MCP 服务的名字（--strict-mcp-config 下只有它，不会和用户的撞名）：工具名是 mcp__screenmemo__<name> */
export const CLAUDE_SERVER_NAME = "screenmemo";
/** Codex 里我们这台 MCP 服务的名字：用户的 config.toml 里可能已有 screenmemo（url 型），同名会让 thread/start 失败 */
export const CODEX_SERVER_BASE = "screenmemo_local";
/** MCP 服务的启动上限（Codex startup_timeout_sec、Claude MCP_CONNECT_TIMEOUT_MS / MCP_TIMEOUT） */
export const MCP_STARTUP_TIMEOUT_SEC = 20;
/** 主进程等 Codex 报我们的服务 ready 的上限（比 Codex 自己的启动上限多 2 秒） */
export const CODEX_READY_WAIT_MS = 22_000;
/** CLI 一侧的单次工具超时比我们自己的多这么多：总是 ScreenMemo 先给答复 */
export const CLI_TOOL_TIMEOUT_GRACE_MS = 30_000;
/** 工具结果的 token 上限（Claude MAX_MCP_OUTPUT_TOKENS、Codex tool_output_token_limit） */
export const TOOL_OUTPUT_TOKENS = 60_000;
/** 带工具的 Claude 轮次的 --max-turns（再加上本轮附的图片数：每张图一次 Read） */
export const CLAUDE_TOOL_TURNS = 24;
/**
 * Codex 的根线程写完 phase = final_answer 的回答（协议原文：「the assistant's declared terminal answer text for the current turn」）
 * 之后，最多等这么久的 turn/completed。正常是几毫秒内就到；不到多半是模型请求的流卡在最后一个事件上（实测 Codex 2026-11-19 会话 9 #24：
 * 回答全部写完，turn/completed 一直没来，界面停在「正在写回答」直到渲染进程 4 分钟的看门狗）。过了这段还没到就按写完收尾
 */
export const CODEX_QUIET_FINISH_MS = 10_000;
/**
 * 同上，但回答没标 phase（或是 partial_answer：协议说后面还可能有输出 / 工具）：等久一点。模型写完一段文字以后可能还在生成下一段
 * exec 脚本（这段时间 app-server 什么都不发），10 秒太短；仍然比渲染进程 4 分钟的看门狗早得多
 */
export const CODEX_QUIET_FINISH_UNKNOWN_MS = 60_000;
/**
 * 兜底：回答写完了，但一直等不到上面两种情况的条件——没标 phase 的回答之后连用量都没来（流卡在最后一个事件上，response.completed
 * 和用量都不来；不产生 phase 的自定义 provider 就是这样）。等更久，仍然早于渲染进程 4 分钟（CLI_STALL_MS）的看门狗
 */
export const CODEX_QUIET_FINISH_STALLED_MS = 120_000;

/** 今天就关掉的 Codex 功能（插件、应用、浏览器、电脑操作、hooks、子代理） */
export const CODEX_DISABLE_FEATURES = ["plugins", "apps", "browser_use", "computer_use", "hooks", "multi_agent"] as const;
/**
 * 每一轮 Codex 都关掉的功能：shell / exec / view_image 能绕过排除规则直接读 screenmemo.db 和截图；image_generation 和我们的
 * generate_image 抢；memories 会把屏幕内容抄进 Codex 自己的记忆。只传 `codex features list` 里有、且没被移除的名字
 * （不认识的功能名会让 app-server 直接退出）
 */
export const CODEX_LOCKDOWN = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "image_generation",
  "memories",
  "goals",
  "skill_search",
  "tool_suggest",
  "sleep_tool",
] as const;

/** 永远不交给 CLI 的工具（要在界面上确认的、改设置的、只在我们自己的循环里有意义的）。渲染进程已经筛过，这里再挡一次 */
export const CLI_NEVER_TOOLS: ReadonlySet<string> = new Set([
  "configure_mcp_server",
  "sync_mcp_server",
  "set_mcp_tool_options",
  "preview_mcp_config_import",
  "delegate_subagents",
]);

/* ---------------- 用量、结果行 ---------------- */

function integer(value: any, key: string): number | null {
  const raw = value?.[key];
  const number = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(number) && Number.isInteger(number) && number >= 0 ? number : null;
}

/** Claude 的 result 行（usage 是这一轮所有请求的合计）→ CliUsage */
export function claudeUsage(value: any): CliUsage | null {
  const raw = value?.usage;
  if (!raw || typeof raw !== "object") return null;
  const cacheRead = integer(raw, "cache_read_input_tokens") ?? 0;
  const cacheWrite = integer(raw, "cache_creation_input_tokens") ?? 0;
  const input = (integer(raw, "input_tokens") ?? 0) + cacheRead + cacheWrite;
  const output = integer(raw, "output_tokens");
  const cost = typeof value.total_cost_usd === "number" && Number.isFinite(value.total_cost_usd) && value.total_cost_usd >= 0 ? value.total_cost_usd : null;
  const hasTokens = input > 0 || output !== null;
  if (!hasTokens && cost === null) return null;
  return {
    inputTokens: hasTokens ? input : null,
    outputTokens: output,
    reasoningTokens: null,
    cacheReadTokens: cacheRead > 0 ? cacheRead : null,
    cacheWriteTokens: cacheWrite > 0 ? cacheWrite : null,
    totalTokens: output === null ? null : input + output,
    costUsd: cost,
    costKind: cost === null ? null : "reported",
  };
}

/** Codex 的 thread/tokenUsage（total 或 last）→ CliUsage */
export function codexUsage(value: any): CliUsage | null {
  const usage: CliUsage = {
    inputTokens: integer(value, "inputTokens"),
    outputTokens: integer(value, "outputTokens"),
    reasoningTokens: integer(value, "reasoningOutputTokens"),
    cacheReadTokens: integer(value, "cachedInputTokens"),
    cacheWriteTokens: integer(value, "cacheWriteInputTokens"),
    totalTokens: integer(value, "totalTokens"),
    costUsd: null,
    costKind: null,
  };
  return usage.totalTokens !== null || usage.inputTokens !== null || usage.outputTokens !== null ? usage : null;
}

/** 记一次模型请求的输入（firstInput 只记第一次），返回新的累计值 */
function countRequest(stats: CliRequestStats, input: number): CliRequestStats {
  return { ...stats, count: stats.count + 1, firstInput: stats.firstInput ?? input, lastInput: input };
}

/** Claude 一次请求的输入：input_tokens + cache_creation_input_tokens + cache_read_input_tokens（一个都没有就是 null） */
function claudeRequestInput(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const parts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].map((key) => integer(usage, key));
  return parts.every((n) => n === null) ? null : parts.reduce<number>((sum, n) => sum + (n ?? 0), 0);
}

/** Claude 的 result.modelUsage[*].contextWindow 里最大的那个（没有就是 null） */
function claudeContextWindow(value: any): number | null {
  const models = value?.modelUsage;
  if (!models || typeof models !== "object") return null;
  let best: number | null = null;
  for (const entry of Object.values(models)) {
    const window = integer(entry, "contextWindow");
    if (window !== null && window > 0 && (best === null || window > best)) best = window;
  }
  return best;
}

const NO_REQUESTS: CliRequestStats = Object.freeze({ count: 0, firstInput: null, lastInput: null, contextWindow: null });

export const MAX_TURNS_TEXT = "CLI 轮次用尽（图片较多时可调大轮次上限）";
export const NOT_LOGGED_IN_TEXT = "该 CLI 尚未登录：请在终端运行一次 `claude`，输入 /login 完成登录后重试";
/** 读不到 `codex features list`（重读过一次）：不带锁定就不跑（不带工具的一轮、结构化调用的报错；带工具的报 lockdown_unavailable） */
export const CODEX_LOCKDOWN_TEXT = "没能读到 Codex 的功能列表，无法关掉它自己读文件、运行命令的能力，这次没有运行。请稍后重试；一直这样就更新 Codex";
/** config/read 失败：关不掉用户在 Codex 里配的 MCP 服务和联网搜索，不跑 */
export const CODEX_CONFIG_TEXT = "Codex 版本太旧（不支持 config/read），无法关掉你在 Codex 里配置的 MCP 服务，这次没有运行。请更新 Codex 后重试";
/** 锁定之外的能力冒出来了（读文件、跑命令、联网、别的 MCP 服务）：停掉这一轮，结果不用 */
export const CODEX_LEAK_TEXT = "Codex 用了 ScreenMemo 关掉的能力（读文件、运行命令、联网或别的 MCP 服务），为了保护你的截图，这一轮已停止";

/** Claude 的 result 行是不是失败；失败时给原因（max_turns / 未登录带代码，界面按代码换说法） */
export function claudeResultError(value: any): { message: string; code?: "max_turns" | "not_logged_in" } | undefined {
  const subtype = typeof value?.subtype === "string" ? value.subtype : "";
  const text = typeof value?.result === "string" ? value.result : "";
  if (subtype === "error_max_turns") return { message: MAX_TURNS_TEXT, code: "max_turns" };
  if (value?.is_error !== true && subtype === "success") return undefined;
  if (text.includes("Not logged in") || text.includes("/login")) return { message: NOT_LOGGED_IN_TEXT, code: "not_logged_in" };
  return { message: text ? `CLI 返回失败：${text}` : `CLI 返回失败（${subtype}）` };
}

/* ---------------- Claude Code：stream-json 行 → 事件 ---------------- */

export type ClaudeInit =
  | { ok: true }
  | { ok: false; reason: "mcp_start_failed" | "mcp_start_timeout"; message: string };

/**
 * 带工具的一轮的 init 行（第一行 system/init）：我们的服务 connected、而且工具清单里有 mcp__<服务名>__ 开头的才算起来了。
 * pending = 等到 MCP_CONNECT_TIMEOUT_MS 也没连上；failed / 缺席 = 脚本没起来、令牌不对等
 */
export function claudeInitStatus(value: any, serverName = CLAUDE_SERVER_NAME): ClaudeInit {
  const servers: unknown[] = Array.isArray(value?.mcp_servers) ? value.mcp_servers : [];
  const ours = servers.find((entry: any) => entry?.name === serverName) as { status?: unknown } | undefined;
  const status = typeof ours?.status === "string" ? ours.status : "absent";
  const tools: unknown[] = Array.isArray(value?.tools) ? value.tools : [];
  const prefix = `mcp__${serverName}__`;
  const hasTools = tools.some((name) => typeof name === "string" && name.startsWith(prefix));
  if (status === "connected" && hasTools) return { ok: true };
  if (status === "pending") return { ok: false, reason: "mcp_start_timeout", message: "pending" };
  return { ok: false, reason: "mcp_start_failed", message: status === "connected" ? "no tools listed" : status };
}

export interface ClaudeStep {
  events: CliEvent[];
  /** 带工具的一轮：init 行到了（ok = 工具就绪；否则这一轮不能这样答，cli.ts 停掉进程、报 bridge_unavailable） */
  init?: ClaudeInit;
  /**
   * 输出里出现的 tool_use 块的 id（= 工具桥那边的 _meta["claudecode/toolUseId"]）。工具桥的调用走另一条管道，可能比这些行
   * 先到；cli.ts 等对应的块出现了再把调用交给界面，这样调用之前的文字一定先到、不会被当成调用之后的回答
   */
  toolUses?: string[];
}

const NO_STEP: ClaudeStep = Object.freeze({ events: [] }) as ClaudeStep;

/**
 * Claude Code 的 stream-json 输出（--verbose，带工具时还有 --include-partial-messages）。
 * - 不带工具（对话压缩等）：和以前一样，文字不分段（delta 不带 id），不是 JSON 的行原样当文字；
 * - 带工具：init 行判定工具就绪；每个文字块一个 id（c1、c2…），工具调用之后的文字自然是新的一段；
 *   tool_use 块不管（界面上的步骤由工具桥驱动）；不是 JSON 的行丢掉（不能在工具就绪之前冒出文字）。
 * user 行（工具结果回显，图片的 base64 带两遍）以 {"type":"user" 开头时连 JSON.parse 都不做。
 */
export class ClaudeChatParser {
  /** 收到过 result 行（回答正常结束）；没收到就退出的是半路死掉的 */
  sawResult = false;
  /** 收到过 init 行 */
  sawInit = false;
  /** 出过文字 */
  sawText = false;
  error?: string;
  errorCode?: "max_turns" | "not_logged_in";
  usage: CliUsage | null = null;
  /** result.permission_denials 里我们的工具被拦下的次数（用户自己的权限规则；这些调用没到工具桥） */
  deniedCalls = 0;
  /** 每次模型请求的输入（累计；「模型上下文」用），变了就出一个 requests 事件 */
  requests: CliRequestStats = { ...NO_REQUESTS };
  /** 没有 message_start 时（旧版 CLI 不认 --include-partial-messages 的最少参数重试）按 assistant 行的 message.usage 记过的消息 id */
  private readonly countedMessages = new Set<string>();
  private sawPartial = false;
  private seq = 0;
  private fallbackSeq = 0;
  /**
   * 出过逐字增量的 API 消息（message_start 的 id）：它的 assistant 行里的文字不再用。按消息记，不按整轮记——
   * 带工具的一轮要发好几次请求，Claude Code 某一次流式失败会改用非流式（「falling back to non-streaming mode」），
   * 那一次只有 assistant 行、没有增量，里面的文字（往往就是最终回答）照样要出
   */
  private readonly streamedMessages = new Set<string>();
  private currentMessage: string | null = null;
  /** 输出里出现过 message_start（能按消息 id 认）；没有时（旧版 / 别的输出）按「上一条文字行之后来过增量」认 */
  private sawMessageStart = false;
  private deltasPending = false;
  /** 出过工具调用块；最后一个工具调用块之后有没有出过文字（result 的兜底看它） */
  private sawToolUse = false;
  private textAfterTool = false;

  constructor(private readonly opts: { tools: boolean; serverName?: string }) {}

  push(line: string): ClaudeStep {
    const trimmed = line.trim();
    if (!trimmed) return NO_STEP;
    if (trimmed.startsWith('{"type":"user"')) return NO_STEP;
    let value: any;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return this.opts.tools ? NO_STEP : this.text(`${trimmed}\n`);
    }
    if (!value || typeof value !== "object") return NO_STEP;
    switch (value.type) {
      case "system":
        return value.subtype === "init" ? this.init(value) : NO_STEP;
      case "stream_event":
        return this.streamEvent(value.event);
      case "assistant":
        return this.assistant(value.message);
      case "result":
        return this.result(value);
      default:
        return NO_STEP;
    }
  }

  private init(value: any): ClaudeStep {
    if (this.sawInit || !this.opts.tools) {
      this.sawInit = true;
      return NO_STEP;
    }
    this.sawInit = true;
    const init = claudeInitStatus(value, this.opts.serverName ?? CLAUDE_SERVER_NAME);
    return init.ok ? { events: [{ type: "tools", state: "ready" }], init } : { events: [], init };
  }

  /** 记一次请求的输入，出一个 requests 事件 */
  private request(input: number): CliEvent {
    this.requests = countRequest(this.requests, input);
    return { type: "requests", stats: { ...this.requests } };
  }

  private streamEvent(event: any): ClaudeStep {
    if (event?.type === "message_start") {
      this.sawMessageStart = true;
      this.deltasPending = false;
      this.currentMessage = typeof event.message?.id === "string" ? event.message.id : null;
      const input = claudeRequestInput(event.message?.usage);
      return input === null ? NO_STEP : { events: [this.request(input)] };
    }
    if (event?.type === "content_block_start" && event.content_block?.type === "text") {
      this.seq += 1;
      return NO_STEP;
    }
    if (event?.type === "content_block_start" && event.content_block?.type === "tool_use" && typeof event.content_block.id === "string") {
      this.toolUsed();
      return { events: [], toolUses: [event.content_block.id] };
    }
    if (event?.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
      this.sawPartial = true;
      this.deltasPending = true;
      if (this.currentMessage) this.streamedMessages.add(this.currentMessage);
      return this.text(event.delta.text, `c${Math.max(1, this.seq)}`);
    }
    return NO_STEP;
  }

  /**
   * assistant 行（每个内容块一行）：报出 tool_use 块的 id；文字只在这条消息没有逐字增量时用
   * （旧版 CLI 不认 --include-partial-messages 的最少参数重试、某一次请求改用了非流式）：一条 assistant 行里的文字合成一段。
   * 认不出消息 id（没有 message_start、行里没写 id）时按「上一条文字行之后来过增量」算：来过就是这段文字的增量，不再出一遍
   */
  private assistant(message: any): ClaudeStep {
    const parts: any[] = Array.isArray(message?.content) ? message.content : [];
    const toolUses = parts.filter((part) => part?.type === "tool_use" && typeof part.id === "string").map((part) => part.id as string);
    const id = typeof message?.id === "string" && message.id ? message.id : null;
    const lineText = parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
    const streamed = this.sawMessageStart && id ? this.streamedMessages.has(id) : this.deltasPending;
    if (lineText) this.deltasPending = false;
    const text = streamed ? "" : lineText;
    let step: ClaudeStep = NO_STEP;
    // 没有 message_start（没有逐字增量的最少参数重试）：每条 API 消息按 id 记一次请求（一条消息的每个内容块各一行，usage 一样）
    const usageInput = !this.sawMessageStart && id && !this.countedMessages.has(id) ? claudeRequestInput(message?.usage) : null;
    if (usageInput !== null && id) {
      this.countedMessages.add(id);
      step = { events: [this.request(usageInput)] };
    }
    if (text) {
      this.fallbackSeq += 1;
      const textStep = this.text(text, `m:${id ?? ""}:${this.fallbackSeq}`);
      step = { events: [...step.events, ...textStep.events] };
    }
    // 同一条 assistant 行里文字在调用块前面：先出文字，再记调用块
    if (toolUses.length === 0) return step;
    this.toolUsed();
    return { ...step, toolUses };
  }

  private toolUsed(): void {
    this.sawToolUse = true;
    this.textAfterTool = false;
  }

  private result(value: any): ClaudeStep {
    const window = claudeContextWindow(value);
    const step = this.resultStep(value);
    if (window === null || window === this.requests.contextWindow) return step;
    this.requests = { ...this.requests, contextWindow: window };
    return { ...step, events: [{ type: "requests", stats: { ...this.requests } }, ...step.events] };
  }

  private resultStep(value: any): ClaudeStep {
    this.sawResult = true;
    this.usage = claudeUsage(value) ?? this.usage;
    const prefix = `mcp__${this.opts.serverName ?? CLAUDE_SERVER_NAME}__`;
    if (Array.isArray(value.permission_denials)) {
      this.deniedCalls += value.permission_denials.filter((d: any) => typeof d?.tool_name === "string" && d.tool_name.startsWith(prefix)).length;
    }
    const failure = claudeResultError(value);
    if (failure) {
      this.error = failure.message;
      this.errorCode = failure.code;
      return NO_STEP;
    }
    // 兜底：一个字都没出过，或者调用了工具、最后一个调用之后一个字都没出（最终回答那次请求的文字没收到）——result 就是最终回答
    const missing = !this.sawText || (this.sawToolUse && !this.textAfterTool);
    if (missing && typeof value.result === "string" && value.result.trim()) return this.text(value.result, "r");
    return NO_STEP;
  }

  private text(text: string, id?: string): ClaudeStep {
    this.sawText = true;
    this.textAfterTool = true;
    return { events: [this.opts.tools && id ? { type: "delta", text, id } : { type: "delta", text }] };
  }
}

/* ---------------- Claude Code：参数、配置文件、环境 ---------------- */

/** 内联也安全的设置（没有 & | < > ^，经 claude.cmd 转一道不会坏）：不跑用户的 hooks */
export const CLAUDE_SETTINGS = '{"disableAllHooks":true}';

/**
 * 不带工具的对话（对话压缩等）：内置工具全关（附了图时只留 Read，读的范围在 cwd 之内）、只认空的 MCP 配置文件。
 * minimal = 旧版 CLI 不认某个参数时的最少参数重试
 */
export function claudeChatArgv(opts: {
  minimal: boolean;
  images: number;
  mcpConfigPath: string;
  model?: string | null;
  effort?: string;
}): string[] {
  const argv = ["-p", "--output-format", "stream-json", "--verbose"];
  if (!opts.minimal) {
    argv.push("--include-partial-messages", "--no-session-persistence", "--permission-mode", "default", "--settings", CLAUDE_SETTINGS);
  }
  // --tools / --mcp-config 都是可变参数：后面必须跟另一个参数，提示词走 stdin
  argv.push("--tools", opts.images > 0 ? "Read" : "", "--strict-mcp-config", "--mcp-config", opts.mcpConfigPath);
  if (!opts.minimal) argv.push("--max-turns", String(opts.images + 2));
  const model = opts.model?.trim();
  if (model) argv.push("--model", model);
  if (opts.effort) argv.push("--effort", opts.effort);
  return argv;
}

/**
 * 带工具的对话：内置工具全关（附了图时只留 Read），只连这一轮的 mcp.json 里的 ScreenMemo，整个服务预先放行；
 * 不留会话记录、不跑 hooks、权限模式固定为 default（盖掉用户的 bypassPermissions / plan 等默认值）；
 * 系统提示写在文件里（替换编码助手的系统提示）。MCP 配置只走文件：内联 JSON 经 claude.cmd 转一道会坏
 */
export function claudeToolArgv(opts: {
  mcpConfigPath: string;
  systemPromptFile?: string | null;
  images: number;
  model?: string | null;
  effort?: string;
  serverName?: string;
}): string[] {
  const argv = [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--no-session-persistence",
    "--permission-mode", "default",
    "--settings", CLAUDE_SETTINGS,
    "--tools", opts.images > 0 ? "Read" : "",
    "--strict-mcp-config",
    "--mcp-config", opts.mcpConfigPath,
    "--allowedTools", `mcp__${opts.serverName ?? CLAUDE_SERVER_NAME}`,
  ];
  if (opts.systemPromptFile) argv.push("--system-prompt-file", opts.systemPromptFile);
  argv.push("--max-turns", String(CLAUDE_TOOL_TURNS + opts.images));
  const model = opts.model?.trim();
  if (model) argv.push("--model", model);
  if (opts.effort) argv.push("--effort", opts.effort);
  return argv;
}

/** 不带工具时的 MCP 配置文件内容 */
export const EMPTY_MCP_CONFIG = '{"mcpServers":{}}\n';

/**
 * 这一轮的 mcp.json：只有 ScreenMemo 一台（node + server.js 的绝对路径）。没有任何秘密：
 * 端点地址和令牌在 claude 的启动环境里，MCP 子进程整个继承过去。alwaysLoad：首轮请求一定带上我们的工具
 */
export function claudeMcpConfig(command: string, args: string[], serverName = CLAUDE_SERVER_NAME): string {
  const config = {
    mcpServers: {
      [serverName]: { type: "stdio", command, args, env: { [BRIDGE_CLIENT_ENV]: "claude" }, alwaysLoad: true },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** ScreenMemo 自己是从 Claude Code 会话里启动的时候，带进来的会话标记（CLAUDE_CODE_SIMPLE=1 会强制精简模式、订阅登录失效） */
const CLAUDE_SESSION_MARKERS: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_PROJECT_DIR",
]);

/** 用户自己配的 CLAUDE_CODE_*（选云服务商、Git Bash 路径、证书和代理等）：从会话里继承来的也留着 */
const CLAUDE_CODE_USER_CONFIG: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
]);

/**
 * 从 Claude Code 会话（CLAUDECODE 等标记在）继承来、只对那个会话有效的变量：会话的内部变量、宿主的模型代理地址。
 * 带给我们拉起的 claude 会让它连到别人的代理、改走别的模式
 */
function isSessionLeak(key: string): boolean {
  if (key.startsWith("CLAUDE_CODE_")) return !CLAUDE_CODE_USER_CONFIG.has(key);
  return key.startsWith("CLAUDE_AGENT_SDK_")
    || key.startsWith("CLAUDE_PREVIEW_")
    || key === "CLAUDE_PID"
    || key === "CLAUDE_EFFORT"
    || key === "ANTHROPIC_BASE_URL"
    || key === "MCP_SERVER_CONNECTION_BATCH_SIZE"
    || key === "MCP_CONNECTION_NONBLOCKING";
}

/** 桥接变量只在带工具的一轮按这一轮的值给；继承来的一律去掉 */
function dropBridgeVars(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key === BRIDGE_ENV || key === BRIDGE_TOKEN_ENV || key === BRIDGE_CLIENT_ENV) delete env[key];
  }
}

/**
 * claude 的启动环境：从 process.env 出发，去掉 Claude Code 会话的标记（ScreenMemo 是从 Claude Code 的终端里启动时才有）；
 * 有这些标记时，会话专用的变量（CLAUDE_CODE_* 里不是用户配置的、宿主的 ANTHROPIC_BASE_URL）一起去掉。
 * 不是从会话里启动的：ANTHROPIC_* / CLAUDE_CODE_* 都是用户自己的配置，原样保留。
 * 带工具时加上：MCP 同步连接（首轮请求一定带工具）、启动和单次调用的超时、不延迟加载工具、结果上限、这一轮的端点和令牌
 */
export function claudeSpawnEnv(
  base: NodeJS.ProcessEnv,
  opts: { path?: string; bridgeEnv?: Record<string, string>; toolTimeoutMs?: number } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const fromSession = env.CLAUDECODE !== undefined || env.CLAUDE_CODE_ENTRYPOINT !== undefined || env.CLAUDE_CODE_SESSION_ID !== undefined;
  for (const key of Object.keys(env)) {
    if (CLAUDE_SESSION_MARKERS.has(key) || (fromSession && isSessionLeak(key))) delete env[key];
  }
  dropBridgeVars(env);
  if (opts.path) env.PATH = opts.path;
  if (opts.bridgeEnv) {
    const startupMs = String(MCP_STARTUP_TIMEOUT_SEC * 1000);
    Object.assign(env, {
      MCP_CONNECTION_NONBLOCKING: "0",
      MCP_CONNECT_TIMEOUT_MS: startupMs,
      MCP_TIMEOUT: startupMs,
      MCP_TOOL_TIMEOUT: String((opts.toolTimeoutMs ?? 120_000) + CLI_TOOL_TIMEOUT_GRACE_MS),
      ENABLE_TOOL_SEARCH: "false",
      MAX_MCP_OUTPUT_TOKENS: String(TOOL_OUTPUT_TOKENS),
      ...opts.bridgeEnv,
    });
  }
  return env;
}

/* ---------------- Codex app-server：JSON-RPC 路由 ---------------- */

export type CodexLine =
  /** 服务端发来的请求（id 是它自己的计数，从 0 开始）：必须答，不然这一轮卡住 */
  | { kind: "request"; id: string | number; method: string; params: unknown }
  /** 对我们请求的答复 */
  | { kind: "response"; id: string | number; result: unknown; error?: string }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "other" };

function rpcErrorText(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === "string") return error;
  const text = (error as { message?: unknown }).message;
  return typeof text === "string" && text ? text : "Codex app-server 返回错误";
}

/** 一行 → 请求 / 答复 / 通知。先看 method：带 method 又带 id 的是服务端的请求，不是对我们请求的答复 */
export function routeCodexLine(value: unknown): CodexLine {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "other" };
  const message = value as Record<string, unknown>;
  const id = message.id;
  const hasId = typeof id === "string" || typeof id === "number";
  if (typeof message.method === "string") {
    return hasId
      ? { kind: "request", id: id as string | number, method: message.method, params: message.params }
      : { kind: "notification", method: message.method, params: message.params };
  }
  if (hasId) return { kind: "response", id: id as string | number, result: message.result, error: rpcErrorText(message.error) };
  return { kind: "other" };
}

/**
 * 服务端请求的答复（不含 id）。我们不注册 dynamicTools；elicitation、各种批准一律拒绝（approvalPolicy 是 never，
 * 正常不会来）；不认识的回 -32601，这一轮不会一直等我们
 */
export function answerCodexRequest(method: string): { result: unknown } | { error: { code: number; message: string } } {
  switch (method) {
    case "item/tool/call":
      return { error: { code: -32601, message: "ScreenMemo registers no dynamic tools" } };
    case "mcpServer/elicitation/request":
      return { result: { action: "decline", content: null, _meta: null } };
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { result: { decision: "decline" } };
    case "item/permissions/requestApproval":
      // 这个请求没有「拒绝」：一项权限都不给
      return { result: { permissions: {}, scope: "turn" } };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { result: { decision: { denied: { rejection: "ScreenMemo does not allow this" } } } };
    default:
      return { error: { code: -32601, message: "unsupported" } };
  }
}

/* ---------------- Codex app-server：通知 → 事件 ---------------- */

export interface CodexStep {
  events: CliEvent[];
  /** 我们这台 MCP 服务的启动状态（只报我们的名字） */
  startup?: { status: string; message?: string };
  /** turn/completed 且状态正常 */
  completed?: boolean;
  /** 这一轮失败了（turn/failed、不再重试的 error、被中断）：cli.ts 抛它 */
  fail?: string;
  /** 锁定之外的能力冒出来了（只报条目类型，不带内容）：cli.ts 马上停掉这一轮、报错，已有的回答不用 */
  leak?: string;
  /** 我们服务的 mcpToolCall 开始了（item.id = 工具桥那边的 _meta.callId）：见 ClaudeStep.toolUses */
  toolUses?: string[];
  /** Codex 起了子代理（多代理没关掉）：只报条目类型，cli.ts 记一行日志；子代理的文字、轮次结束都不算我们的 */
  subAgent?: string;
}

/** 这些条目出现说明锁定漏了（模型在读文件、跑命令、上网、生成图片）。不管出现在哪个线程（子代理和根线程共用一台 app-server 的锁定） */
const LEAK_ITEMS: ReadonlySet<string> = new Set(["commandExecution", "fileChange", "webSearch", "imageGeneration", "imageView", "dynamicToolCall"]);
/** 多代理的条目（spawn_agent / send_message … 和子代理的活动）：模型目录关掉多代理以后不该再出现 */
const SUB_AGENT_ITEMS: ReadonlySet<string> = new Set(["collabAgentToolCall", "subAgentActivity"]);
/**
 * 不算「开着」的条目：userMessage / contextCompaction 不是模型在干活；reasoning 只是这次回复流的一部分（不会在回答写完以后还在跑），
 * 有的版本、summary none 时它只报 item/started 不报 item/completed，记成开着就永远收不了尾
 */
const NOT_OPEN_ITEMS: ReadonlySet<string> = new Set(["userMessage", "contextCompaction", "reasoning"]);
/** 开着时连兜底的计时也不起：工具调用、exec、等子代理真的可能要跑很久（结束了自然会再报） */
const WORK_ITEM = /tool|exec|command|agent(?!Message)/i;

function startupMessage(params: any): string | undefined {
  const error = params?.error;
  if (typeof error === "string" && error) return error;
  if (typeof error?.message === "string" && error.message) return error.message;
  return typeof params?.failureReason === "string" ? params.failureReason : undefined;
}

/**
 * Codex 的通知 → 事件：
 * - 只认我们的根线程 / 这一轮（threadId、turnId 定下来以后）：同一台 app-server 上还可能有子代理的线程（Codex 的多代理，
 *   spawn_agent 起的 /root/xxx），它们的回答、轮次结束、错误、用量一律不算我们的——不然子代理写给根代理的「建议怎么写」会被当成回答
 *   流给用户，子代理的 turn/completed 会提前结束这一轮（实测 2026-11-19 会话 9 #28）。锁定检查（LEAK_ITEMS、别的 MCP 服务）不分线程；
 * - agentMessage 的 phase 记在 item/started（增量只带 itemId）：commentary 当推理（id = itemId），final_answer / 没写 phase 的当回答；
 * - 我们服务的 mcpToolCall 只看失败（CLI 先放弃了这次调用 → tool-cancel）；item.result 是回显的整张截图，碰都不碰；
 * - 用量、错误、轮次结束；回答写完、没有开着的条目时报 quietFinish（cli.ts 按它决定等多久的 turn/completed）。
 */
export class CodexChatParser {
  /** config/read 之后才定下来（screenmemo_local / _2 …）；不带工具的一轮是 null */
  serverName: string | null = null;
  /** 我们的根线程（thread/start 的答复）、这一轮（turn/start 的答复）。没定下来、或者通知里没带 id 的都当是我们的（旧版 / 假 CLI） */
  threadId: string | null = null;
  turnId: string | null = null;
  /** 最后一条完整的回答（没有逐字增量时用它） */
  answer = "";
  answerId: string | undefined;
  /** 出过回答的逐字增量 */
  sawAnswerDelta = false;
  /** 回答增量拼起来（结构化输出用；commentary 不算） */
  streamed = "";
  lastError = "";
  /** 最近一次请求的用量 / 这一轮（线程）的合计 */
  usageLast: CliUsage | null = null;
  usageTotal: CliUsage | null = null;
  /** 每次模型请求的输入和上下文窗口（累计；「模型上下文」用），每条 tokenUsage 通知出一个 requests 事件 */
  requests: CliRequestStats = { ...NO_REQUESTS };
  private readonly phases = new Map<string, string>();
  /** 根线程上开始了还没结束的条目（工具调用、exec、回答本身 …）：id → 类型 */
  private readonly open = new Map<string, string>();
  /**
   * 根线程最近写完的一段回答：final = phase final_answer；unknown = 没标 phase / partial_answer。
   * 之后又开始了新条目、或者又有一次模型请求结束了（回答之后的第二条用量）就清掉
   */
  private answerDone: "final" | "unknown" | null = null;
  /** 回答写完以后根线程又报了一次用量（= 这次模型请求整个结束了，同一次回复里要是还有工具调用，这时已经开始了） */
  private sampledAfterAnswer = false;
  private sawSubAgent = false;

  constructor(private readonly opts: { structured?: boolean } = {}) {}

  /**
   * 回答写完了、根线程上没有开着的条目：这时 turn/completed 随时该到。
   * final = 模型自己声明的最终回答（phase final_answer）；unknown = 没标 phase / partial_answer，还要等这次模型请求结束（用量到了）才算。
   * 工具桥上还有没回的调用由 cli.ts 自己再看
   */
  get quietFinish(): "final" | "unknown" | null {
    if (!this.answerDone || this.open.size > 0) return null;
    return this.answerDone === "final" || this.sampledAfterAnswer ? this.answerDone : null;
  }

  /**
   * 兜底（CODEX_QUIET_FINISH_STALLED_MS）：回答写完了，quietFinish 却还是 null——没标 phase 的回答之后一直没有用量，
   * 或者根线程上还有开始了没报结束的条目（不是工具调用 / exec / 等子代理这种真可能跑很久的）
   */
  get quietFallback(): boolean {
    if (!this.answerDone || this.quietFinish) return false;
    for (const type of this.open.values()) if (WORK_ITEM.test(type)) return false;
    return true;
  }

  /** 这条通知属于别的线程 / 别的轮次（子代理）：id 都定下来了、通知里也带了 id 才判断，否则当是我们的 */
  private foreign(params: any): boolean {
    const thread = params?.threadId;
    if (this.threadId && typeof thread === "string" && thread !== this.threadId) return true;
    const turn = typeof params?.turnId === "string" ? params.turnId : typeof params?.turn?.id === "string" ? params.turn.id : undefined;
    return !!(this.turnId && turn && turn !== this.turnId);
  }

  /** 第一次见到子代理的东西时报一次（cli.ts 记日志） */
  private subAgent(type: string): Pick<CodexStep, "subAgent"> {
    if (this.sawSubAgent) return {};
    this.sawSubAgent = true;
    return { subAgent: type };
  }

  notification(method: string, params: any): CodexStep {
    switch (method) {
      case "mcpServer/startupStatus/updated": {
        // 服务按名字认（报 starting 时 thread/start 还没答复，那时也不会有子代理）
        if (!this.serverName || params?.name !== this.serverName || typeof params?.status !== "string") return { events: [] };
        // 子代理的线程按继承来的配置也起一份同名服务（工具桥的连接数满了就起不来、子代理关掉时报 cancelled）：不是我们的服务
        if (this.threadId && typeof params?.threadId === "string" && params.threadId !== this.threadId) return { events: [], ...this.subAgent("mcpServer") };
        return { events: [], startup: { status: params.status, message: startupMessage(params) } };
      }
      case "item/started": {
        const item = params?.item;
        const type = typeof item?.type === "string" ? item.type : "";
        // 锁定不分线程：子代理读文件、跑命令一样是漏了
        if (LEAK_ITEMS.has(type) || (type === "mcpToolCall" && item.server !== this.serverName)) return { events: [], leak: type };
        const toolUses = type === "mcpToolCall" && typeof item.id === "string" ? { toolUses: [item.id as string] } : {};
        if (this.foreign(params)) return { events: [], ...toolUses, ...this.subAgent(type || "item") };
        if (SUB_AGENT_ITEMS.has(type)) Object.assign(toolUses, this.subAgent(type));
        if (typeof item?.id === "string" && type !== "userMessage" && type !== "contextCompaction") {
          if (!NOT_OPEN_ITEMS.has(type)) this.open.set(item.id, type);
          this.answerDone = null;
        }
        if (type === "agentMessage" && typeof item.id === "string") {
          this.phases.set(item.id, typeof item.phase === "string" ? item.phase : "");
          return { events: [] };
        }
        return { events: [], ...toolUses };
      }
      case "item/agentMessage/delta": {
        if (this.foreign(params)) return { events: [], ...this.subAgent("agentMessage") };
        const delta = params?.delta;
        if (typeof delta !== "string" || !delta) return { events: [] };
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        if (itemId && this.phases.get(itemId) === "commentary") return { events: [{ type: "reasoning", id: itemId, text: delta }] };
        this.sawAnswerDelta = true;
        this.streamed += delta;
        return { events: [itemId ? { type: "delta", id: itemId, text: delta } : { type: "delta", text: delta }] };
      }
      case "item/completed": {
        const item = params?.item;
        const type = typeof item?.type === "string" ? item.type : "";
        // CLI 先放弃了的调用：按 callId 认，哪个线程发起的都一样（界面上那张调用卡要收起来）
        const cancel: CliEvent[] = type === "mcpToolCall" && this.serverName && item.server === this.serverName && item.status === "failed" && typeof item.id === "string"
          ? [{ type: "tool-cancel", callId: item.id, reason: "cli-failed", ...(typeof item.error?.message === "string" ? { message: item.error.message } : {}) }]
          : [];
        if (this.foreign(params)) return { events: cancel, ...this.subAgent(type || "item") };
        if (typeof item?.id === "string") this.open.delete(item.id);
        if (type === "agentMessage") {
          const id = typeof item.id === "string" ? item.id : undefined;
          const phase = typeof item.phase === "string" ? item.phase : id ? this.phases.get(id) : undefined;
          if (phase !== "commentary" && typeof item.text === "string") {
            this.answer = item.text;
            this.answerId = id;
            this.answerDone = phase === "final_answer" ? "final" : "unknown";
            this.sampledAfterAnswer = false;
          }
          return { events: [] };
        }
        return { events: cancel };
      }
      case "turn/started": {
        // turn/start 的答复里已经有轮次 id；这里只补没拿到的情况（只认根线程的）
        const id = params?.turn?.id;
        if (!this.turnId && typeof id === "string" && !(this.threadId && params?.threadId && params.threadId !== this.threadId)) this.turnId = id;
        return { events: [] };
      }
      case "thread/tokenUsage/updated": {
        if (this.foreign(params)) return { events: [] };
        // 回答之后的第一条用量 = 写回答的那次请求结束了；再来一条 = 之后又跑完了一次模型请求（code mode 的 exec、没摘要的推理都可能
        // 不报条目），那段回答已经不是这一轮最后的话了：清掉，等下一段回答
        if (this.answerDone && this.sampledAfterAnswer) {
          this.answerDone = null;
          this.sampledAfterAnswer = false;
        } else if (this.answerDone) this.sampledAfterAnswer = true;
        this.usageLast = codexUsage(params?.tokenUsage?.last) ?? this.usageLast;
        this.usageTotal = codexUsage(params?.tokenUsage?.total) ?? this.usageTotal;
        // 每次模型请求一条：last.inputTokens 是这一次请求的输入，modelContextWindow 是 Codex 实际用的窗口
        const input = integer(params?.tokenUsage?.last, "inputTokens");
        const window = integer(params?.tokenUsage, "modelContextWindow");
        if (input === null && (window === null || window === 0)) return { events: [] };
        if (input !== null) this.requests = countRequest(this.requests, input);
        if (window !== null && window > 0) this.requests = { ...this.requests, contextWindow: window };
        return { events: [{ type: "requests", stats: { ...this.requests } }] };
      }
      case "error": {
        // 子代理自己的错误不让我们这一轮失败
        if (this.foreign(params)) return { events: [] };
        this.lastError = typeof params?.error?.message === "string" ? params.error.message : "Codex 生成失败";
        return params?.willRetry === true ? { events: [] } : { events: [], fail: this.lastError };
      }
      case "turn/failed":
        if (this.foreign(params)) return { events: [] };
        return { events: [], fail: typeof params?.error?.message === "string" ? params.error.message : "Codex 生成失败" };
      case "turn/completed": {
        // 子代理的轮次结束不是我们的：实测会话 9 #28 就是子代理写完「建议覆盖清单」、它的轮次结束，把我们这一轮也收了
        if (this.foreign(params)) return { events: [] };
        const status = params?.turn?.status;
        if (status === "interrupted") return { events: [], fail: "已取消" };
        if (status === "failed" || (this.opts.structured && status !== "completed")) {
          return { events: [], fail: typeof params?.turn?.error?.message === "string" ? params.turn.error.message : "Codex 生成失败" };
        }
        return { events: [], completed: true };
      }
      default:
        return { events: [] };
    }
  }
}

/* ---------------- Codex：线程配置、服务名、功能清单、环境 ---------------- */

/** 我们的服务名：screenmemo_local，被用户占了就 _2、_3 … */
export function pickServerName(existing: Iterable<string>, base = CODEX_SERVER_BASE): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

/**
 * config/read 的结果里用户配的 MCP 服务名、Codex 认识的配置键。格式不对就当没有（没有可关的服务、不加新键）
 */
export function codexConfigInfo(result: unknown): { servers: string[]; keys: Set<string> } {
  const config = (result as { config?: unknown } | null | undefined)?.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return { servers: [], keys: new Set() };
  const servers = (config as Record<string, unknown>).mcp_servers;
  return {
    servers: servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : [],
    keys: new Set(Object.keys(config)),
  };
}

export interface CodexOwnServer {
  name: string;
  command: string;
  args: string[];
  /** 我们这边最长的单次工具超时（毫秒） */
  toolTimeoutMs: number;
  /** 这一轮有不是只读的工具（generate_image、外部 MCP 工具） */
  actionTools?: boolean;
}

/**
 * thread/start 的 config（只对这个线程生效，按层深合并到 config.toml 上）：
 * - 用户配的每台 MCP 服务都 {enabled:false}（空表不会清掉它们；只能关 config/read 里有的名字，没定义过的名字会让配置加载失败）；
 * - 带工具时加上我们的：令牌只按名字从 app-server 自己的环境转过去（env_vars），不写进这里；
 * - 这一轮有不是只读的工具时，我们这台服务 default_tools_approval_mode: "approve"：approvalPolicy 是 never 时，
 *   Codex 0.167.2 直接拒掉没标 readOnlyHint 的 MCP 调用（「MCP tool call requires approval, but approval policy is never」，
 *   不发 elicitation）；加了这一项照常执行（实测，规格 §11 V3）。只读工具不受影响，只读的一轮不加；
 * - Codex 认识 web_search 键时关掉联网搜索；带工具时放宽工具结果的 token 上限。
 * - trim（默认开）：不发和我们无关的 Codex 上下文——协作模式说明（<collaboration_mode>，讲 Plan / Default 模式和 request_user_input）、
 *   skills 清单（含用户自己装的）、沙箱 / 审批说明、request_user_input 两个工具。只加 config/read 里有的键（实测 0.167.2：
 *   aiux/prefix R1-recommended）。类型一变 thread/start 会报 failed to load configuration，cli.ts 那边不精简再开一次线程。
 * 绝不能放 features：线程配置里只要出现 features 表（哪怕只是 {multi_agent:false}），app-server 命令行上的 --disable 全部失效，
 * exec_command / write_stdin / view_image / goals / sleep 都回来了（实测 C1 / C2）。功能开关只走 argv；多代理靠模型目录（codexCatalogWithoutMultiAgent）
 * 服务名可能带点号，所以全用嵌套对象，不用带点的键
 */
export function codexThreadConfig(opts: { userServers: readonly string[]; ours?: CodexOwnServer | null; knownKeys: ReadonlySet<string>; trim?: boolean }): Record<string, unknown> {
  const entries: [string, unknown][] = opts.userServers.filter((name) => name !== opts.ours?.name).map((name) => [name, { enabled: false }]);
  if (opts.ours) {
    entries.push([opts.ours.name, {
      command: opts.ours.command,
      args: opts.ours.args,
      env: { [BRIDGE_CLIENT_ENV]: "codex" },
      env_vars: [BRIDGE_ENV, BRIDGE_TOKEN_ENV],
      startup_timeout_sec: MCP_STARTUP_TIMEOUT_SEC,
      tool_timeout_sec: Math.ceil((opts.ours.toolTimeoutMs + CLI_TOOL_TIMEOUT_GRACE_MS) / 1000),
      enabled: true,
      ...(opts.ours.actionTools ? { default_tools_approval_mode: "approve" } : {}),
    }]);
  }
  const config: Record<string, unknown> = {};
  // fromEntries：服务名是 __proto__ 之类时也是普通的键
  if (entries.length > 0) config.mcp_servers = Object.fromEntries(entries);
  if (opts.knownKeys.has("web_search")) config.web_search = "disabled";
  if (opts.ours && opts.knownKeys.has("tool_output_token_limit")) config.tool_output_token_limit = TOOL_OUTPUT_TOKENS;
  if (opts.trim !== false) Object.assign(config, codexTrimConfig(opts.knownKeys));
  return config;
}

/** codexThreadConfig 的精简部分（只含 Codex 认识的键；一个都不认识就是空对象，cli.ts 据此判断被拒时值不值得不精简再试） */
export function codexTrimConfig(knownKeys: ReadonlySet<string>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (knownKeys.has("include_collaboration_mode_instructions")) config.include_collaboration_mode_instructions = false;
  if (knownKeys.has("skills")) config.skills = { include_instructions: false };
  if (knownKeys.has("include_permissions_instructions")) config.include_permissions_instructions = false;
  // 必须是表（{enabled:false}）：写成 false 会让 thread/start 报 failed to load configuration（实测 D3）
  if (knownKeys.has("tools")) config.tools = { experimental_request_user_input: { enabled: false } };
  return config;
}

/* ---------------- Codex：模型目录（关掉多代理） ---------------- */

type CatalogModel = Record<string, unknown> & { slug: string };

/** 目录的 JSON 对象。经 .cmd 起的 CLI 在 Windows 上可能先打一行「Active code page: 65001」（features list 的实测输出就有）：从第一行以 { 开头的地方起再认一次 */
function catalogObject(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null;
  const parse = (value: string): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  };
  let value = parse(text);
  if (value === undefined) {
    const at = text.search(/^[ \t]*\{/m);
    if (at > 0) value = parse(text.slice(at));
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function catalogModels(value: Record<string, unknown> | null): CatalogModel[] | null {
  const models = value?.models;
  if (!Array.isArray(models)) return null;
  // display_name 是 Codex 解析目录时的必填字段（缺了 app-server 一启动就退出，实测 D4）
  return models.filter((m): m is CatalogModel => !!m && typeof m === "object" && typeof m.slug === "string" && !!m.slug && typeof m.display_name === "string");
}

/**
 * 给 app-server 的 -c model_catalog_json：每个模型都 multi_agent_version: null。Codex 0.167.2 的多代理（collaboration 命名空间里
 * spawn_agent / send_message / wait_agent …，<multi_agent_role> 和「Proactive multi-agent delegation is active」）只跟模型元数据走，
 * --disable multi_agent / multi_agent_v2、features.multi_agent_v2.* 都关不掉（实测 aiux/prefix s01–s23）；目录里改成 null 就没了（A2 / R1）。
 * - debugText：`codex debug models` 的输出（Codex 这一刻按自己的规则用的目录：远端 / 缓存 / 内置），整份照用；
 * - cacheText + selected：~/.codex/models_cache.json（只读）。只在这一轮选的模型 debug models 里没有时，从缓存补它这一个：Codex 的远端刷新
 *   超时又碰上缓存版本对不上时（两个版本的 Codex 轮流写这个文件），debug models 只剩内置目录，用户选的新模型就成了「Unknown model … fallback metadata」。
 *   别的缓存条目一概不补：它们是另一个版本的 Codex 写的，字段对不上的话一条就让整份目录被拒（Codex 整份严格解析）；
 *   用户自己在 config.toml 里指定了目录时，也不该把他删掉的模型加回去。
 * 必须是整份目录：选中的模型不在里面时 Codex 退回通用元数据（不是 code mode、换一份基础指令，实测 D6），所以 cli.ts 只在选中的模型在目录里时才传。
 * 认不出 / 一个模型都没有：null（不传目录，照旧跑；ScreenMemo 这边仍只认根线程的输出）
 */
export function codexCatalogWithoutMultiAgent(debugText: string, cacheText?: string | null, selected?: string | null): { json: string; slugs: string[] } | null {
  const base = catalogObject(debugText);
  const models = catalogModels(base);
  if (!base || !models || models.length === 0) return null;
  const extra = selected && !models.some((m) => m.slug === selected)
    ? (catalogModels(catalogObject(cacheText)) ?? []).filter((m) => m.slug === selected).slice(0, 1)
    : [];
  const all = [...models, ...extra].map((m) => ({ ...m, multi_agent_version: null }));
  return { json: JSON.stringify({ ...base, models: all }), slugs: all.map((m) => m.slug) };
}

/**
 * app-server 的 -c model_catalog_json=<TOML 字符串>。路径里没有单引号（和控制字符）时用 TOML 字面字符串 '<路径>'：参数里没有内嵌的双引号。
 * npm 装的 codex.cmd 用 %* 把参数再交给 cmd 解析一遍，内嵌的 \" 会切换引号状态，路径里的 & 就成了命令分隔符、^ 被吞掉
 * （数据目录在用户目录下，用户名里可以有 & ^）。只有路径里有单引号时才退回基本字符串（JSON.stringify 的 \\ \" \uXXXX 转义 TOML 都认）
 */
export function codexCatalogFlag(file: string): string[] {
  const literal = !/['\u0000-\u001f\u007f]/.test(file);
  return ["-c", `model_catalog_json=${literal ? `'${file}'` : JSON.stringify(file)}`];
}

export type CodexFeatures = Map<string, { stage: string; enabled: boolean }>;

/** `codex features list` 的输出：「名字  阶段（可能带空格，如 under development）  true|false」；对不上的行跳过 */
export function parseFeatureList(text: string): CodexFeatures {
  const features: CodexFeatures = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.-]+)\s+(\S.*?)\s+(true|false)\s*$/.exec(line.trim());
    if (match) features.set(match[1], { stage: match[2], enabled: match[3] === "true" });
  }
  return features;
}

/**
 * app-server 的 --disable 参数。拿到了功能清单：清单里有、没被移除的才传（不认识的名字会让 app-server 退出）；
 * 拿不到清单时只剩一直都有的那六个——不够：shell / exec / view_image 还开着。cli.ts 读不到清单就不跑（不会传 null 进来）
 */
export function codexDisableFlags(features: CodexFeatures | null): string[] {
  const names: readonly string[] = features
    ? [...CODEX_DISABLE_FEATURES, ...CODEX_LOCKDOWN].filter((name) => {
        const feature = features.get(name);
        return !!feature && feature.stage !== "removed";
      })
    : CODEX_DISABLE_FEATURES;
  return names.flatMap((name) => ["--disable", name]);
}

/** app-server 的启动环境：继承来的桥接变量去掉，带工具时加上这一轮的（MCP 子进程按 env_vars 拿到它们） */
export function codexSpawnEnv(base: NodeJS.ProcessEnv, opts: { path?: string; bridgeEnv?: Record<string, string> } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  dropBridgeVars(env);
  if (opts.path) env.PATH = opts.path;
  if (opts.bridgeEnv) Object.assign(env, opts.bridgeEnv);
  return env;
}
