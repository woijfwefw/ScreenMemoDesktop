/**
 * CLI 工具桥的线上格式，主进程（host.ts）和 CLI 拉起的桥接脚本（server.ts）共用。
 *
 * 两段连接：
 * - CLI ⇄ server.js：MCP stdio，一行一条 JSON-RPC 2.0。McpSession 只管协议（纯逻辑，不碰 IO），测试直接喂消息；
 * - server.js ⇄ 主进程：这一轮专用的命名管道（POSIX 是 unix socket），一行一条 JSON（ScriptToHost / HostToScript），
 *   单帧最多 MAX_FRAME_BYTES。主进程在收到带正确令牌的 hello 之前一个字节都不发。
 *
 * 这个文件只能引 node: 内置模块：server.js 由第三方 CLI 用 node 直接拉起，不能带 electron、npm 包或 ../shared/*。
 */

export const BRIDGE_PROTOCOL = 1;

/** 桥接脚本从环境变量里拿端点地址、令牌和是谁拉起的它（令牌只走进程环境：不进 argv、配置文件和协议参数） */
export const BRIDGE_ENV = "SCREENMEMO_BRIDGE";
export const BRIDGE_TOKEN_ENV = "SCREENMEMO_BRIDGE_TOKEN";
export const BRIDGE_CLIENT_ENV = "SCREENMEMO_BRIDGE_CLIENT";

export type BridgeClient = "claude" | "codex" | null;

/** 单帧上限（管道两个方向都按它截）：结果里的图片已按 RESULT_LIMITS 限过总量，正常帧远小于它 */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
/** 认证之前的第一帧（hello）上限：没过令牌的连接不许让主进程攒大块内存 */
export const HELLO_MAX_BYTES = 4096;
/** 连上后多久之内必须发来 hello */
export const HELLO_TIMEOUT_MS = 3000;
/** 脚本回 tools/list 之前最多等 welcome 多久 */
export const WELCOME_TIMEOUT_MS = 5000;
/** 单次调用默认的超时（spec.timeoutMs 不合法时用它） */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
/** 每一轮最多转几次调用（API 路径是 20 步、每步可并行多次调用） */
export const MAX_CALLS = 40;
/** 每一轮最多几条通过认证的连接（只该有一条；多出来的一律拒绝） */
export const MAX_CONNECTIONS = 4;
/** tools/list 里告诉 Claude Code 结果可以多长：超过它 Claude 会把结果存成文件，而 --tools "" 时模型读不了文件 */
export const MAX_RESULT_SIZE_CHARS = 400_000;

/** 我们认的 MCP 协议版本：CLI 要的在里面就照回（Codex 要 2025-06-18，Claude Code 要 2025-11-25），否则回默认 */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_MCP_PROTOCOL = "2025-06-18";
export const MCP_SERVER_NAME = "screenmemo";
export const MCP_SERVER_TITLE = "ScreenMemo";

// 下面几句是给模型看的（作为工具结果回给 CLI），不进界面，不用翻译
/** 这一轮已经结束（管道断了、主进程关了端点）之后的调用 */
export const RUN_ENDED_TEXT = "ScreenMemo 已结束这一轮";
/** 主进程的单次调用计时到了 */
export const TOOL_TIMEOUT_TEXT = "工具超时，没有拿到结果";
/** 这一轮的调用次数用完了 */
export const CALL_BUDGET_TEXT = "本轮工具调用次数已到上限，请根据已有结果回答";
export const INVALID_RESULT_TEXT = "invalid tool result";
export const TRUNCATED_NOTE = `\n…（结果超过 ${MAX_RESULT_SIZE_CHARS} 字，后面的已截断）`;

/** 渲染进程按 API 工具的定义算出来的一条工具说明（cli_run 带过来，主进程原样交给 openBridge） */
export interface CliToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  timeoutMs: number;
}

export type BridgeImageMime = "image/jpeg" | "image/png" | "image/webp";
export type BridgeContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: BridgeImageMime };
export interface BridgeToolResult {
  content: BridgeContent[];
  isError: boolean;
}

/** tools/list 里的一项（MCP Tool）。不带 outputSchema / structuredContent：Claude 会拿 structuredContent 顶掉文字结果 */
export interface McpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint: boolean; openWorldHint: boolean };
  _meta: { "anthropic/maxResultSizeChars": number };
}

export type ScriptToHost =
  | { t: "hello"; v: 1; token: string; pid: number; client: BridgeClient }
  | { t: "call"; id: string; name: string; arguments: unknown; meta: { callId?: string; toolUseId?: string } }
  | { t: "cancel"; id: string; reason: string };

export type HostToScript =
  | { t: "welcome"; v: 1; server: { name: string; version: string }; tools: McpToolEntry[] }
  | { t: "result"; id: string; result: BridgeToolResult };

/** 结果的上限（主进程发回脚本前、脚本回给 CLI 前各按它清一遍）。图片总量另限，保证一帧装得下 */
export const RESULT_LIMITS = {
  items: 32,
  textChars: MAX_RESULT_SIZE_CHARS,
  images: 12,
  imageBase64: 6 * 1024 * 1024,
  imagesBase64Total: 24 * 1024 * 1024,
} as const;

const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function encodeFrame(value: unknown): string {
  // JSON.stringify 不会输出裸换行，一条消息正好一行
  return `${JSON.stringify(value)}\n`;
}

export function errorResult(text: string): BridgeToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * 端点地址：Windows 是命名管道路径（\\.\pipe\…），POSIX 是 socket 文件路径；只有 V2 证明管道不通时才用的
 * tcp://127.0.0.1:<port>。tcp 只认本机回环地址。
 */
export function parseBridgeAddress(address: string): { path: string } | { host: string; port: number } | null {
  if (!address) return null;
  const tcp = /^tcp:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})$/.exec(address);
  if (tcp) {
    const port = Number(tcp[2]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host: tcp[1] === "[::1]" ? "::1" : tcp[1], port };
  }
  if (address.startsWith("tcp:")) return null;
  return { path: address };
}

/** CLI 要的 MCP 版本在我们认的里面就照回，否则回默认 */
export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_MCP_PROTOCOL;
}

/** 一条工具说明 → tools/list 的一项：去掉顶层 $schema，补 type:"object"，按只读与否写提示 */
export function toMcpToolEntry(spec: CliToolSpec): McpToolEntry {
  const schema: Record<string, unknown> = isRecord(spec.inputSchema) ? { ...spec.inputSchema } : {};
  delete schema.$schema;
  const inputSchema: Record<string, unknown> = schema.type === "object" ? schema : { ...schema, type: "object" };
  // 只读工具明说「不破坏、可重复、不碰外部」；动作工具（生成图片、用户接的外部 MCP 工具）不知道副作用，
  // destructiveHint 不写（MCP 默认按可能有破坏性对待）
  const annotations: McpToolEntry["annotations"] = spec.readOnly
    ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    : { readOnlyHint: false, idempotentHint: false, openWorldHint: true };
  return {
    name: spec.name,
    description: spec.description,
    inputSchema,
    annotations,
    _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_SIZE_CHARS },
  };
}

/**
 * 清一遍工具结果再发出去：最多 32 项、文字合计 40 万字（超了截断并注明）、图片最多 12 张、每张 base64 不超过 6 MB、
 * 合计不超过 24 MB、只认 jpeg/png/webp（不合格的图片丢掉并注明）。结构不对（不是 {content:[…], isError?} 或有不认识的项）
 * 整个换成 isError 的「invalid tool result」。
 */
export function sanitizeToolResult(value: unknown): BridgeToolResult {
  if (!isRecord(value) || !Array.isArray(value.content)) return errorResult(INVALID_RESULT_TEXT);
  if (value.isError !== undefined && typeof value.isError !== "boolean") return errorResult(INVALID_RESULT_TEXT);
  const content: BridgeContent[] = [];
  let textChars = 0;
  let images = 0;
  let imageChars = 0;
  let droppedImages = 0;
  let truncated = false;
  for (const item of value.content.slice(0, RESULT_LIMITS.items)) {
    if (!isRecord(item)) return errorResult(INVALID_RESULT_TEXT);
    if (item.type === "text") {
      if (typeof item.text !== "string") return errorResult(INVALID_RESULT_TEXT);
      const room = RESULT_LIMITS.textChars - textChars;
      if (room <= 0) {
        if (item.text) truncated = true;
        continue;
      }
      const text = item.text.length > room ? item.text.slice(0, room) : item.text;
      if (text.length < item.text.length) truncated = true;
      textChars += text.length;
      content.push({ type: "text", text });
    } else if (item.type === "image") {
      if (typeof item.data !== "string" || typeof item.mimeType !== "string") return errorResult(INVALID_RESULT_TEXT);
      const fits = IMAGE_MIMES.has(item.mimeType)
        && item.data.length > 0
        && item.data.length <= RESULT_LIMITS.imageBase64
        && images < RESULT_LIMITS.images
        && imageChars + item.data.length <= RESULT_LIMITS.imagesBase64Total
        && BASE64.test(item.data);
      if (!fits) {
        droppedImages += 1;
        continue;
      }
      images += 1;
      imageChars += item.data.length;
      content.push({ type: "image", data: item.data, mimeType: item.mimeType as BridgeImageMime });
    } else {
      return errorResult(INVALID_RESULT_TEXT);
    }
  }
  const notes = [
    ...(truncated ? [TRUNCATED_NOTE.trimStart()] : []),
    ...(droppedImages > 0 ? [`（有 ${droppedImages} 张图片过大、过多或格式不支持，没有附上）`] : []),
  ];
  if (notes.length > 0) {
    if (content.length >= RESULT_LIMITS.items) content.length = RESULT_LIMITS.items - 1;
    content.push({ type: "text", text: notes.join("\n") });
  }
  return { content, isError: value.isError === true };
}

/**
 * 按换行切任意切分的字节流（UTF-8 多字节字符跨块也不会切坏）。一行超过 maxBytes：这一行整行丢掉（字节读过去就扔，
 * 不攒在内存里），报给 onOverflow，后面的行照常切。空行跳过，行尾的 \r 去掉。
 */
export class LineReader {
  private parts: Buffer[] = [];
  private size = 0;
  /** 正在丢一条超长的行，读到下一个换行为止 */
  private skipping = false;
  private stopped = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onOverflow: (bytes: number) => void,
    /** 认证之后可以放宽（主进程把 hello 之前的 4 KB 换成 32 MB） */
    public maxBytes: number = MAX_FRAME_BYTES,
  ) {}

  push(chunk: Buffer | string): void {
    let rest = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    while (rest.length > 0 && !this.stopped) {
      const newline = rest.indexOf(10);
      if (newline < 0) {
        if (this.skipping) return;
        this.parts.push(rest);
        this.size += rest.length;
        if (this.size > this.maxBytes) {
          const bytes = this.size;
          this.reset();
          this.skipping = true;
          this.onOverflow(bytes);
        }
        return;
      }
      const head = rest.subarray(0, newline);
      rest = rest.subarray(newline + 1);
      if (this.skipping) {
        this.skipping = false;
        continue;
      }
      const total = this.size + head.length;
      if (total > this.maxBytes) {
        this.reset();
        this.onOverflow(total);
        continue;
      }
      const line = this.parts.length === 0 ? head : Buffer.concat([...this.parts, head], total);
      this.reset();
      let text = line.toString("utf8");
      if (text.endsWith("\r")) text = text.slice(0, -1);
      if (text.trim()) this.onLine(text);
    }
  }

  /** 不再处理后面的字节（连接已经判死） */
  stop(): void {
    this.stopped = true;
    this.reset();
  }

  private reset(): void {
    this.parts = [];
    this.size = 0;
  }
}

type RpcId = string | number;

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** _meta 里的调用 id：只要不太长、不带控制字符的字符串 */
function metaId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f]/.test(value) ? value : undefined;
}

export interface McpSessionOptions {
  /** 写给 CLI 的一条 JSON-RPC 消息（stdout） */
  send(message: Record<string, unknown>): void;
  /** 写给主进程的一帧。只在 welcome 之后、管道没断时调用 */
  toHost(frame: ScriptToHost): void;
  /** initialize 回的 serverInfo.version（ScreenMemo 的版本） */
  version: string;
  /** welcome 之前收到的 tools/list、tools/call 最多等多久 */
  welcomeTimeoutMs?: number;
}

interface Waiting {
  id: RpcId;
  run(): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * MCP 服务端（CLI 一侧），不碰 IO：
 * - initialize 马上回、不等主进程（Claude Code 启动时 initialize 慢了，第一轮请求就可能不带我们的工具）；不回 instructions
 *   （完整的说明已经走系统提示，Claude 会把 instructions 再插一遍）；
 * - tools/list、tools/call 等主进程的 welcome，最多 welcomeTimeoutMs，过了回 -32603；
 * - tools/call 转成 call 帧交给主进程，结果回来按 MCP content 回给 CLI；
 * - notifications/cancelled：转成 cancel 帧，之后到的结果丢掉（按 MCP，被取消的请求不回）；
 * - 管道断了（hostGone）：还没回的调用、之后的调用一律回 isError「ScreenMemo 已结束这一轮」。
 */
export class McpSession {
  private tools: Map<string, McpToolEntry> | null = null;
  private gone = false;
  private seq = 0;
  /** 已转给主进程、还没回的调用：call 帧 id → JSON-RPC id */
  private readonly pending = new Map<string, RpcId>();
  /** welcome 之前收到的请求 */
  private waiting: Waiting[] = [];
  private readonly welcomeTimeoutMs: number;

  constructor(private readonly options: McpSessionOptions) {
    this.welcomeTimeoutMs = options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS;
  }

  /** 收到过 welcome */
  get welcomed(): boolean {
    return this.tools !== null;
  }

  /** CLI 发来的一条消息（已经 JSON.parse 过） */
  handle(message: unknown): void {
    if (!isRecord(message)) {
      this.fail(null, -32600, "Invalid Request");
      return;
    }
    const method = message.method;
    // 没有 method：是对某个请求的回复（我们不向 CLI 发请求），忽略
    if (typeof method !== "string") return;
    if (message.id === undefined) {
      this.notification(method, message.params);
      return;
    }
    const id = message.id;
    if (!isRpcId(id)) {
      this.fail(null, -32600, "Invalid Request");
      return;
    }
    switch (method) {
      case "initialize": {
        const params = isRecord(message.params) ? message.params : {};
        this.reply(id, {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, title: MCP_SERVER_TITLE, version: this.options.version },
        });
        return;
      }
      case "ping":
        this.reply(id, {});
        return;
      case "tools/list":
        this.afterWelcome(id, () => this.reply(id, { tools: [...(this.tools?.values() ?? [])] }));
        return;
      case "tools/call":
        this.call(id, message.params);
        return;
      default:
        this.fail(id, -32601, `Method not found: ${method.slice(0, 100)}`);
    }
  }

  /** 主进程发来的一帧 */
  hostFrame(frame: unknown): void {
    if (!isRecord(frame)) return;
    if (frame.t === "welcome") this.welcome(frame);
    else if (frame.t === "result") this.result(frame);
  }

  /** 管道断了或者连不上：还没回的调用回「已结束」，等 welcome 的请求回 -32603 */
  hostGone(): void {
    if (this.gone) return;
    this.gone = true;
    for (const id of this.pending.values()) this.reply(id, errorResult(RUN_ENDED_TEXT));
    this.pending.clear();
    const waiting = this.waiting;
    this.waiting = [];
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      this.notConnected(entry.id);
    }
  }

  /** 收尾：清掉计时器 */
  dispose(): void {
    for (const entry of this.waiting) clearTimeout(entry.timer);
    this.waiting = [];
  }

  private welcome(frame: Record<string, unknown>): void {
    if (this.tools || this.gone) return;
    const tools = new Map<string, McpToolEntry>();
    for (const entry of Array.isArray(frame.tools) ? frame.tools : []) {
      if (isRecord(entry) && typeof entry.name === "string" && entry.name) tools.set(entry.name, entry as unknown as McpToolEntry);
    }
    this.tools = tools;
    const waiting = this.waiting;
    this.waiting = [];
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      entry.run();
    }
  }

  private result(frame: Record<string, unknown>): void {
    if (typeof frame.id !== "string") return;
    const id = this.pending.get(frame.id);
    // 已取消或已按「已结束」回过的调用：结果丢掉
    if (id === undefined) return;
    this.pending.delete(frame.id);
    this.reply(id, sanitizeToolResult(frame.result));
  }

  private notification(method: string, params: unknown): void {
    if (method !== "notifications/cancelled" || !isRecord(params) || !isRpcId(params.requestId)) return;
    const requestId = params.requestId;
    const reason = typeof params.reason === "string" ? params.reason.slice(0, 500) : "cancelled";
    for (const [key, id] of this.pending) {
      if (id !== requestId) continue;
      this.pending.delete(key);
      if (!this.gone) this.options.toHost({ t: "cancel", id: key, reason });
    }
    this.waiting = this.waiting.filter((entry) => {
      if (entry.id !== requestId) return true;
      clearTimeout(entry.timer);
      return false;
    });
  }

  private call(id: RpcId, params: unknown): void {
    if (!isRecord(params) || typeof params.name !== "string" || !params.name) {
      this.fail(id, -32602, "Invalid params: name is required");
      return;
    }
    const args = params.arguments;
    if (args !== undefined && args !== null && !isRecord(args)) {
      this.fail(id, -32602, "Invalid params: arguments must be an object");
      return;
    }
    const name = params.name;
    const meta = isRecord(params._meta) ? params._meta : {};
    const callId = metaId(meta.callId);
    const toolUseId = metaId(meta["claudecode/toolUseId"]);
    this.afterWelcome(id, () => {
      if (this.gone) {
        this.reply(id, errorResult(RUN_ENDED_TEXT));
        return;
      }
      if (!this.tools?.has(name)) {
        this.reply(id, errorResult(`Unknown tool: ${name.slice(0, 128)}`));
        return;
      }
      const key = `k${++this.seq}`;
      this.pending.set(key, id);
      this.options.toHost({
        t: "call",
        id: key,
        name,
        arguments: args ?? {},
        meta: { ...(callId ? { callId } : {}), ...(toolUseId ? { toolUseId } : {}) },
      });
    });
  }

  private afterWelcome(id: RpcId, run: () => void): void {
    if (this.tools) {
      run();
      return;
    }
    if (this.gone) {
      this.notConnected(id);
      return;
    }
    const entry: Waiting = {
      id,
      run,
      timer: setTimeout(() => {
        this.waiting = this.waiting.filter((other) => other !== entry);
        this.notConnected(id);
      }, this.welcomeTimeoutMs),
    };
    this.waiting.push(entry);
  }

  private notConnected(id: RpcId): void {
    this.fail(id, -32603, "ScreenMemo bridge not connected");
  }

  private reply(id: RpcId, result: unknown): void {
    this.options.send({ jsonrpc: "2.0", id, result });
  }

  private fail(id: RpcId | null, code: number, message: string): void {
    this.options.send({ jsonrpc: "2.0", id, error: { code, message } });
  }
}
