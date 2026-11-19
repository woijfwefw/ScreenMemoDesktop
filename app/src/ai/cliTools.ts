/**
 * 本机 CLI 模型（Claude Code / Codex CLI）调用 ScreenMemo 工具：渲染进程这一侧。
 *
 * - 工具只有一份：agent.ts 的 buildToolSet（execute / toModelOutput / 排除网站的筛查都在那里）。CLI 经本机工具桥
 *   （desktop/cli-bridge，MCP stdio）发来的调用由 cliModel.ts 交给这里按名字执行：白名单 → 校验参数 → execute → toModelOutput；
 * - CLI 只拿 toModelOutput 的结果（发之前按现在的规则重筛过，去掉了 exclusion_key / exclusion_check），界面的 tool part
 *   留 execute 的原始结果（useEvidence、toolPresenter 读它），和 API 模型一模一样；
 * - 和主进程（desktop/cli.ts、desktop/cli-bridge/protocol.ts）之间的 IPC 形状在这里镜像一份：src 不能 import desktop/。
 */
import { asSchema } from "ai";
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { isContextConfigured, type AiSettings } from "./provider";
import { ToolInputError, validationDetail, withConstraintHints } from "./toolArgs";

/* ---------------- 与主进程共用的形状（desktop/cli.ts、desktop/cli-bridge/protocol.ts 镜像） ---------------- */

export type CliKind = "claude" | "codex";

/** cli_run 的 args.tools 里的一项：交给桥接脚本的 tools/list（inputSchema 是 SDK 从同一份 zod 生成的 JSON Schema） */
export interface CliToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  timeoutMs: number;
}

export type BridgeContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/jpeg" | "image/png" | "image/webp" };

/** cli_tool_result 回给主进程的结果（主进程清洗后变成 MCP 的 content / isError） */
export interface BridgeToolResult {
  content: BridgeContent[];
  isError: boolean;
}

/**
 * 工具没能启动的原因（cli_run 的 error 事件 detail；desktop/cliEvents.ts 镜像）。
 * lockdown_unavailable = 读不到 Codex 的功能清单，关不掉它自己读文件的能力，这一轮不跑；
 * runner_outdated 只在渲染进程这边判：主进程比界面旧（开发时界面热更新了、主进程没重启），不认工具，要重启 ScreenMemo
 */
export type BridgeFailure =
  | "runtime_missing"
  | "endpoint_failed"
  | "flags_rejected"
  | "protocol_unsupported"
  | "mcp_start_failed"
  | "mcp_start_timeout"
  | "lockdown_unavailable"
  | "runner_outdated";

/** 同 desktop/cli.ts 的 CliUsage */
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
 * 同 desktop/cliEvents.ts 的 CliRequestStats：这一轮 CLI 每次模型请求的输入（累计值，requests 事件每次请求发一回）。
 * count = 请求次数；firstInput / lastInput = 第一次 / 最近一次请求的输入 tokens（Codex tokenUsage.last.inputTokens；
 * Claude message_start 的 input + cache_creation + cache_read）；contextWindow = CLI 报的模型上下文窗口。不知道的是 null
 */
export interface CliRequestStats {
  count: number;
  firstInput: number | null;
  lastInput: number | null;
  contextWindow: number | null;
}

/** cli_run 命令的 args.args */
export interface CliRunArgs {
  kind: string;
  path: string;
  prompt: string;
  model?: string | null;
  requestId: string;
  effort?: string;
  images?: string[];
  /** 空 / 不给 = 不带工具的一轮（对话压缩） */
  tools?: CliToolSpec[];
  /** 系统提示：Claude 写进 system.md，Codex 走 developerInstructions；不给 = 已经在 prompt 里 */
  system?: string;
}

/** 主进程经 screenmemo:cli-event 发来的事件 */
export type CliEvent =
  | { type: "delta"; text: string; id?: string }
  | { type: "reasoning"; text: string; id: string }
  | { type: "progress"; text: string }
  | { type: "tools"; state: "ready" }
  | { type: "tool-call"; callId: string; name: string; input: unknown }
  | { type: "tool-cancel"; callId: string; reason: "timeout" | "cli-failed" | "cancelled" | "run-ended"; message?: string }
  | { type: "usage"; usage: CliUsage }
  /** 每次模型请求一回（老主进程不发：「模型上下文」里 CLI 自己加了多少写「不知道」） */
  | { type: "requests"; stats: CliRequestStats }
  | { type: "done"; ok: boolean }
  | { type: "error"; message: string; code?: "bridge_unavailable" | "max_turns" | "not_logged_in"; detail?: BridgeFailure };

/** cli_tool_result 命令的参数（返回 { accepted: boolean }） */
export interface CliToolResultArgs {
  requestId: string;
  callId: string;
  result: BridgeToolResult;
}

/**
 * CLI 轮次的 finish（及 finish-step）上 providerMetadata.screenmemo 的形状：
 * cliTools = "on"：工具照常可用；"off"：工具没能启动，这一轮没有回答（cliToolsReason / cliToolsMessage 写原因）
 */
export interface CliToolsMeta {
  cliTools: "on" | "off";
  cliToolsReason?: BridgeFailure;
  cliToolsMessage?: string;
}

/* ---------------- 哪些工具给 CLI ---------------- */

/** 永远不给 CLI：要用户在界面上确认的、改设置的、只在我们自己的循环里有意义的 */
export const CLI_NEVER_TOOLS: ReadonlySet<string> = new Set([
  "configure_mcp_server",
  "sync_mcp_server",
  "set_mcp_tool_options",
  "preview_mcp_config_import",
  "delegate_subagents",
]);

/**
 * 不再给模型（API 和 CLI 都不给）、只为旧对话留着定义的工具：历史里的调用要靠它的定义校验和重放
 * （AI SDK 遇到没有定义、又没走完的调用会让整轮报错）。
 * - update_todos：以前提示词让模型先列计划（界面上「定了 N 步计划」），现在不要模型定计划；旧对话里的计划行照常显示。
 */
export const HISTORY_ONLY_TOOLS: ReadonlySet<string> = new Set(["update_todos"]);

/** 只读工具（MCP annotations 的 readOnlyHint）；不在这里的都算「动作」（generate_image、外部 MCP 工具） */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "search_segments",
  "get_app_usage",
  "get_segment_result",
  "get_segment_samples",
  "search_screenshots_ocr",
  "search_ai_image_meta",
  "get_images",
  "get_frame_text",
  "current_time",
  "use_skill",
  "list_mcp_servers",
]);

/**
 * 每一轮最多转几次调用（同 desktop/cli-bridge/protocol.ts MAX_CALLS：渲染进程不能 import desktop，改那边要同步改这里）。
 * 系统提示里告诉 CLI 模型这个数：超了之后的调用桥直接回「次数已到上限」，界面上看不到这些调用
 */
export const CLI_MAX_CALLS = 40;

/** 单次调用的超时（毫秒）；没写的按 DEFAULT_TOOL_TIMEOUT_MS */
export const TOOL_TIMEOUT_MS: Readonly<Record<string, number>> = { generate_image: 280_000 };
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

/**
 * Codex 在 approvalPolicy: "never" 下对非只读的 MCP 工具（规格 §11 V3，codex-cli 0.167.2 实测）：不发 elicitation，直接判失败；
 * 我们这台服务配上 default_tools_approval_mode: "approve" 后照常执行（desktop/cliEvents.ts codexThreadConfig，这一轮有动作工具时才加）。
 * 所以 Codex 和 Claude 一样拿动作工具；Claude 用 --allowedTools mcp__screenmemo 整个服务预先放行
 */
export const CODEX_ACTION_TOOLS_VERIFIED = true;

/** CLI 里工具的完整名字（mcp__<服务名>__<工具名>）的前缀；Codex 的服务名可能是 screenmemo_local_2 这样，按最长的算 */
const QUALIFIED_PREFIX: Record<CliKind, string> = {
  claude: "mcp__screenmemo__",
  codex: "mcp__screenmemo_local_99__",
};
/** 服务商的工具名规则：字母数字、下划线、连字符，最长 64 */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 这一轮 CLI 能调用的工具名（顺序同 tools）：去掉没有 execute 的、要确认的（needsApproval）、CLI_NEVER_TOOLS、HISTORY_ONLY_TOOLS；
 * 模型明确不能看图时去掉 get_images；没选图片模型时去掉 generate_image；actionTools = false 时只给只读工具；
 * 加上前缀后超过 64 个字符（或含有服务商不认的字符）的跳过
 */
export function cliToolNames(
  tools: Record<string, any>,
  opts: { canSee: boolean | undefined; actionTools: boolean; images?: boolean; kind?: CliKind },
): string[] {
  const prefix = QUALIFIED_PREFIX[opts.kind ?? "codex"];
  return Object.keys(tools).filter((name) => {
    const def = tools[name];
    if (!def || typeof def.execute !== "function" || def.needsApproval) return false;
    if (CLI_NEVER_TOOLS.has(name) || HISTORY_ONLY_TOOLS.has(name)) return false;
    if (name === "get_images" && opts.canSee === false) return false;
    if (name === "generate_image" && opts.images === false) return false;
    if (!READ_ONLY_TOOLS.has(name) && !opts.actionTools) return false;
    return TOOL_NAME.test(`${prefix}${name}`);
  });
}

/** 这一轮 CLI 能不能用动作工具（generate_image、外部 MCP 工具） */
export const cliActionTools = (kind: CliKind) => kind === "claude" || CODEX_ACTION_TOOLS_VERIFIED;

/**
 * 当前对话模型在对话里能直接做 / 要先问你的事（界面「它能替你做的事」用）：
 * generateImage = 选了图片模型，且这个模型能调用 generate_image（CLI 看 cliActionTools）；
 * mcpSettings = 能在对话里改 MCP 设置（configure_mcp_server 要在界面上确认，本机 CLI 模型不接这个工具）
 */
export function chatToolCapabilities(
  settings: AiSettings,
  opts: { isCli: boolean; kind?: CliKind },
): { generateImage: boolean; mcpSettings: boolean } {
  const images = isContextConfigured(settings, "images");
  if (!opts.isCli) return { generateImage: images, mcpSettings: true };
  return { generateImage: images && cliActionTools(opts.kind ?? "codex"), mcpSettings: false };
}

/* ---------------- 按名字执行 ---------------- */

export type ExecResult =
  | { ok: true; input: unknown; output: unknown; modelOutput: ToolResultOutput }
  /** invalid = 工具名不认识或参数没通过校验（SDK 那边同样把这次调用判成无效） */
  | { ok: false; error: string; input?: unknown; invalid?: boolean };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 参数校验失败的说明，给 CLI 的模型看、也显示在步骤里：哪个参数、要什么、收到了什么、怎么改（toolArgs.ts validationDetail，
 * API 模型经 toolInput 收到的是同一句）
 */
function validationText(name: string, error: unknown, input: unknown): string {
  const detail = error instanceof ToolInputError ? error.detail : validationDetail(error, input);
  return `Invalid input for ${name}: ${detail}`;
}

/** 没有 toModelOutput 的工具发给模型的样子：同 AI SDK（字符串 → text，其余 → json） */
const defaultModelOutput = (output: unknown): ToolResultOutput =>
  typeof output === "string" ? { type: "text", value: output } : { type: "json", value: (output ?? null) as any };

/**
 * 工具桥按名字执行一次调用（cliModel 用；测试也走这里）：
 * 1. 白名单：只认 allowed 里、有 execute、不要确认的工具；
 * 2. 用工具自己的 inputSchema 校验参数（AI SDK 的循环在 execute 之前也做这一步）；
 * 3. execute（排除网站的筛查、UI 证据缓存 onFrames 都在工具里）；
 * 4. toModelOutput：CLI 拿到的就是 API 模型拿到的那一份。它出错时 CLI 只拿到错误说明，绝不退回原始结果
 */
export async function executeTool(
  tools: Record<string, any>,
  name: string,
  args: unknown,
  ctx: { toolCallId: string; abortSignal?: AbortSignal; allowed: ReadonlySet<string> },
): Promise<ExecResult> {
  const def = Object.hasOwn(tools, name) && ctx.allowed.has(name) ? tools[name] : undefined;
  if (!def || typeof def.execute !== "function" || def.needsApproval) {
    return { ok: false, error: `Unknown tool: ${name}`, input: args, invalid: true };
  }
  let input: unknown = args ?? {};
  if (def.inputSchema != null) {
    const checked = await asSchema(def.inputSchema).validate?.(input);
    if (checked && !checked.success) return { ok: false, error: validationText(name, checked.error, input), input: args, invalid: true };
    if (checked) input = checked.value;
  }
  let output: unknown;
  try {
    output = await def.execute(input, { toolCallId: ctx.toolCallId, messages: [], abortSignal: ctx.abortSignal, context: undefined });
  } catch (error) {
    return { ok: false, error: errorText(error), input };
  }
  let modelOutput: ToolResultOutput;
  try {
    modelOutput = def.toModelOutput
      ? await def.toModelOutput({ toolCallId: ctx.toolCallId, input, output })
      : defaultModelOutput(output);
  } catch (error) {
    modelOutput = { type: "error-text", value: errorText(error) };
  }
  return { ok: true, input, output, modelOutput };
}

/* ---------------- 结果 → MCP content ---------------- */

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 内联数据 → base64（data URL 去掉前缀）；读不出来为 null */
function inlineBase64(data: unknown): string | null {
  if (typeof data === "string") {
    const m = /^data:[^;,]*;base64,(.*)$/s.exec(data);
    return m ? m[1] : data;
  }
  if (data instanceof Uint8Array) return bytesToBase64(data);
  if (data instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(data));
  return null;
}

/** 媒体类型只写了大类（image、image/*）时按文件头认 */
function sniffImage(b64: string): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("iVBORw0KGgo")) return "image/png";
  if (b64.startsWith("UklGR")) return "image/webp";
  return null;
}

function imageItem(data: unknown, mediaType: unknown): BridgeContent {
  const b64 = inlineBase64(data);
  const type = String(mediaType ?? "").toLowerCase();
  if (!b64) return { type: "text", text: "[file omitted]" };
  if (IMAGE_MIME.has(type)) return { type: "image", data: b64, mimeType: type as "image/jpeg" | "image/png" | "image/webp" };
  if (type === "image" || type === "image/*" || type === "") {
    const sniffed = sniffImage(b64);
    if (sniffed) return { type: "image", data: b64, mimeType: sniffed };
  }
  return { type: "text", text: `[file omitted${type ? `: ${type}` : ""}]` };
}

/** content 型结果里的一项 → MCP content */
function contentItem(item: any): BridgeContent {
  switch (item?.type) {
    case "text":
      return { type: "text", text: String(item.text ?? "") };
    case "file": {
      const data = item.data;
      if (data?.type === "data") {
        return String(item.mediaType ?? "").toLowerCase().startsWith("image")
          ? imageItem(data.data, item.mediaType)
          : { type: "text", text: "[file omitted]" };
      }
      if (data?.type === "text") return { type: "text", text: String(data.text ?? "") };
      return { type: "text", text: "[file omitted]" };
    }
    case "file-data":
    case "image-data":
      return String(item.mediaType ?? "").toLowerCase().startsWith("image")
        ? imageItem(item.data, item.mediaType)
        : { type: "text", text: "[file omitted]" };
    default:
      return { type: "text", text: "[file omitted]" };
  }
}

const jsonText = (value: unknown) => {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return String(value);
  }
};

/**
 * 执行结果 → 回给 CLI 的 MCP content。只用 modelOutput（toModelOutput 的结果），从不碰原始 output：
 * json → JSON 文本；text → 文本；error-text / error-json / execution-denied → 文本 + isError；
 * content → 文字项 + 图片项（file / file-data / image-data 里 image/* 的内联数据），别的文件写「[file omitted]」；
 * 执行失败（ok: false）→ 错误说明 + isError
 */
export function toBridgeResult(r: ExecResult): BridgeToolResult {
  if (!r.ok) return { content: [{ type: "text", text: r.error }], isError: true };
  const out = r.modelOutput as any;
  switch (out?.type) {
    case "text":
      return { content: [{ type: "text", text: String(out.value ?? "") }], isError: false };
    case "json":
      return { content: [{ type: "text", text: jsonText(out.value) }], isError: false };
    case "error-text":
      return { content: [{ type: "text", text: String(out.value ?? "") }], isError: true };
    case "error-json":
      return { content: [{ type: "text", text: jsonText(out.value) }], isError: true };
    case "execution-denied":
      return { content: [{ type: "text", text: String(out.reason ?? "Tool execution denied.") }], isError: true };
    case "content": {
      const items: BridgeContent[] = (Array.isArray(out.value) ? out.value : []).map(contentItem);
      return { content: items.length > 0 ? items : [{ type: "text", text: "" }], isError: false };
    }
    default:
      return { content: [{ type: "text", text: "invalid tool result" }], isError: true };
  }
}

/* ---------------- doStream 的 options.tools → 工具桥的 specs ---------------- */

/**
 * LanguageModelV4 调用里的 tools（SDK 按 activeTools 筛过，inputSchema 是从同一份 zod 生成的 JSON Schema）→ CliToolSpec。
 * 顶层的 $schema 去掉（MCP 的 inputSchema 不要它）；不是 function 的、名字不对的跳过。
 * 取值范围（最多 50 条、不能为空、最多 12 项……）补进各参数的 description（withConstraintHints）：Codex CLI 把 schema 里的
 * minimum / maximum / minLength / maxItems 等去掉才交给模型（0.167.2 实测），不写进说明模型就看不到
 */
export function toolSpecsFromCallOptions(tools: unknown, readOnly: ReadonlySet<string>): CliToolSpec[] {
  if (!Array.isArray(tools)) return [];
  const out: CliToolSpec[] = [];
  for (const item of tools) {
    if (!item || item.type !== "function" || typeof item.name !== "string" || !TOOL_NAME.test(item.name)) continue;
    const schema = item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
      ? (item.inputSchema as Record<string, unknown>)
      : { type: "object", properties: {} };
    const { $schema: _drop, ...inputSchema } = schema;
    out.push({
      name: item.name,
      description: typeof item.description === "string" ? item.description : "",
      inputSchema: withConstraintHints(inputSchema),
      readOnly: readOnly.has(item.name),
      timeoutMs: TOOL_TIMEOUT_MS[item.name] ?? DEFAULT_TOOL_TIMEOUT_MS,
    });
  }
  return out;
}

/**
 * 工具表 + 这一轮给模型的工具名 → SDK 交给模型的 tools（同 AI SDK prepareTools 的形状：{ type: "function", name, description, inputSchema }，
 * 顺序同工具表，schema 经 asSchema 转成 JSON Schema）。activeNames 不给 = 全部。「下一轮（预计）」用它算工具清单，
 * 和真实发送时 SDK 交给 cliModel / 服务商的是同一份
 */
export async function toolCallOptions(
  tools: Record<string, any>,
  activeNames: readonly string[] | undefined,
): Promise<{ type: "function"; name: string; description?: string; inputSchema: Record<string, unknown> }[]> {
  const active = activeNames ? new Set(activeNames) : null;
  const out: { type: "function"; name: string; description?: string; inputSchema: Record<string, unknown> }[] = [];
  for (const name of Object.keys(tools)) {
    if (active && !active.has(name)) continue;
    const def = tools[name];
    if (!def || (def.type !== undefined && def.type !== "function" && def.type !== "dynamic")) continue;
    const inputSchema = (await asSchema(def.inputSchema).jsonSchema) as Record<string, unknown>;
    out.push({
      type: "function",
      name,
      inputSchema,
      ...(typeof def.description === "string" ? { description: def.description } : {}),
    });
  }
  return out;
}

/** 这一轮交给 CLI 的工具 specs（spec F20b）：先按 SDK 的形状转（toolCallOptions），再走 cliModel 用的同一个 toolSpecsFromCallOptions */
export async function cliToolSpecs(
  tools: Record<string, any>,
  activeNames: readonly string[] | undefined,
  readOnly: ReadonlySet<string>,
): Promise<CliToolSpec[]> {
  return toolSpecsFromCallOptions(await toolCallOptions(tools, activeNames), readOnly);
}

/* ---------------- cliModel 用的工具桥 ---------------- */

export interface CliBridge {
  /** 执行一次桥接来的调用（agent.ts 里绑好了工具表和这一轮的白名单，就是 executeTool） */
  execute(name: string, args: unknown, ctx: { toolCallId: string; abortSignal: AbortSignal }): Promise<ExecResult>;
  readOnly: ReadonlySet<string>;
}

/* ---------------- 工具没能启动时给用户看的原因 ---------------- */

/** Codex 的 startup_timeout_sec / Claude 的 MCP_CONNECT_TIMEOUT_MS（秒） */
export const BRIDGE_STARTUP_TIMEOUT_SEC = 20;

/** 我们自己写的英文说明（主进程 / cliModel 里的），不是 CLI 或系统的原话：不放进给用户看的那一行 */
const INTERNAL_DETAILS: ReadonlySet<string> = new Set([
  "no tools listed",
  "no tools for this turn",
  "the cli runner did not start screenmemo's tools",
]);

/**
 * detail 值不值得写给用户看：CLI / 系统的原话（「listen EACCES …」「fake: MCP client failed to start」）写；
 * 光秃秃的状态词（failed、pending、absent、needs-auth …）、原因代码、我们自己的英文说明不写——中文句子里夹一个
 * 「failed」既看不懂也没法照着修
 */
export function meaningfulDetail(detail: string | undefined, reason?: string): string | null {
  const d = detail?.trim() ?? "";
  if (!d || d === reason) return null;
  if (/^[a-z][a-z_-]*$/.test(d)) return null;
  if (INTERNAL_DETAILS.has(d.toLowerCase())) return null;
  return d;
}

/**
 * cliToolsReason → 过程行展开后那一行的说明（说清是哪一环、怎么修，不说模型不行）：返回中文 key 和占位符，界面用
 * tf(key, vars) 显示（英文在 pages/ai/strings/process.ts）。这里不 import i18n：对话压缩等不带界面的调用也会载入这个模块。
 * detail 是主进程带来的原文（错误、状态）：只有 CLI / 系统的原话才写进去（meaningfulDetail）；cli 是 cliBrand(entry)（「Claude Code」/「Codex」）
 */
export function bridgeFailureCopy(
  reason: BridgeFailure | string | undefined,
  detail: string | undefined,
  cli: string,
): { key: string; vars: Record<string, string | number> } {
  const d = meaningfulDetail(detail, reason);
  switch (reason) {
    case "runtime_missing":
      return { key: "ScreenMemo 的工具组件不完整，重新安装 ScreenMemo 可以修复", vars: {} };
    case "runner_outdated":
      return { key: "ScreenMemo 需要重启才能为这一轮启动工具", vars: {} };
    case "flags_rejected":
    case "protocol_unsupported":
      return { key: "{cli} 不支持外部工具，可能版本太旧。更新 {cli} 后重试", vars: { cli } };
    case "lockdown_unavailable":
      return { key: "没能读到 {cli} 的功能列表，无法关掉它自己读文件、运行命令的能力，所以这一轮没有运行。稍后重试；一直这样就更新 {cli}", vars: { cli } };
    case "mcp_start_failed":
      return d
        ? { key: "{cli} 没能启动 ScreenMemo 的工具：{detail}", vars: { cli, detail: d } }
        : { key: "{cli} 没能启动 ScreenMemo 的工具。重试一次；一直这样就重启 ScreenMemo", vars: { cli } };
    case "mcp_start_timeout":
      return { key: "{cli} 等了 {s} 秒也没连上 ScreenMemo 的工具", vars: { cli, s: BRIDGE_STARTUP_TIMEOUT_SEC } };
    case "endpoint_failed":
    default:
      return d
        ? { key: "ScreenMemo 没能为这一轮准备工具：{detail}", vars: { detail: d } }
        : { key: "ScreenMemo 没能为这一轮准备工具。重试一次；一直这样就重启 ScreenMemo", vars: {} };
  }
}
