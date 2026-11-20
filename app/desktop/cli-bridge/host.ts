/**
 * CLI 工具桥的主进程一端。每一轮带工具的 CLI 运行（cli.ts）开一个只给这一轮用的本机端点：
 * - Windows 是命名管道 \\.\pipe\screenmemo-cli-<uuid>；POSIX 是 mkdtemp 出来的 0700 目录里的 b.sock（0600）；
 *   tcp://127.0.0.1:<port> 只在 V2 证明 Codex 拉起的进程打不开管道时才用；
 * - 令牌是这一轮现生成的 32 字节随机数，只经进程环境交给 CLI（CLI 再交给它拉起的 server.js），按常量时间比较；
 * - 连上后 3 秒内第一帧必须是带正确令牌的 hello，之前一个字节都不回；不对就断开，记一次 rejected；
 * - 最多 4 条通过认证的连接；只转这一轮工具清单里有的工具；单帧有上限；每次调用有超时，整轮有次数上限；
 * - close() 之后不再接受连接，还没回的调用回「ScreenMemo 已结束这一轮」。
 *
 * 调用的执行不在这里：onCall 交给 cli.ts，由它转给这一轮所在的渲染进程（和 API 模型同一套工具和守卫）。
 * 日志只写生命周期（连上、拒绝、超时、关闭），不写参数、结果和令牌。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  BRIDGE_ENV,
  BRIDGE_PROTOCOL,
  BRIDGE_TOKEN_ENV,
  CALL_BUDGET_TEXT,
  DEFAULT_TOOL_TIMEOUT_MS,
  encodeFrame,
  errorResult,
  HELLO_MAX_BYTES,
  HELLO_TIMEOUT_MS,
  isRecord,
  LineReader,
  MAX_CALLS,
  MAX_CONNECTIONS,
  MAX_FRAME_BYTES,
  RUN_ENDED_TEXT,
  sanitizeToolResult,
  TOOL_TIMEOUT_TEXT,
  toMcpToolEntry,
  type BridgeClient,
  type BridgeToolResult,
  type CliToolSpec,
  type HostToScript,
  type McpToolEntry,
} from "./protocol.js";

export type {
  BridgeClient,
  BridgeContent,
  BridgeImageMime,
  BridgeToolResult,
  CliToolSpec,
  HostToScript,
  McpToolEntry,
  ScriptToHost,
} from "./protocol.js";
export { sanitizeToolResult, toMcpToolEntry } from "./protocol.js";

// ---------- 运行时：拉起 server.js 的 node 和脚本 ----------

interface BridgeRuntime {
  nodePath: string | null;
  scriptPath: string;
}

let runtime: BridgeRuntime | null = null;

/**
 * app-main.ts 在 configureEngine 之后调用：发行版是 resources/engine/node(.exe) + resources/engine/desktop/cli-bridge/server.js，
 * 开发版是 SCREENMEMO_NODE（或 PATH 上的 node）解析出的绝对路径 + dist-desktop/cli-bridge/server.js。
 * node 只认绝对路径：CLI 在它自己的环境里起这个命令，裸命令名靠不住；不是绝对路径就当没有。
 */
export function configureCliBridge(cfg: { nodePath: string | null; scriptPath: string }): void {
  runtime = {
    nodePath: cfg.nodePath && isAbsolute(cfg.nodePath) ? resolve(cfg.nodePath) : null,
    scriptPath: resolve(cfg.scriptPath),
  };
}

/** CLI 配置里的 command / args（都是绝对路径）。没配置好时抛错：调用前先看 bridgeRuntimeProblem() */
export function bridgeCommand(): { command: string; args: string[] } {
  if (!runtime?.nodePath) throw new Error("CLI tool bridge runtime is not configured");
  return { command: runtime.nodePath, args: [runtime.scriptPath] };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 每次带工具的运行之前查一遍：node、server.js 和它引的 protocol.js 都在才算齐（缺了是打包问题，重新安装能修） */
export function bridgeRuntimeProblem(): "runtime_missing" | null {
  if (!runtime?.nodePath) return "runtime_missing";
  const files = [runtime.nodePath, runtime.scriptPath, join(dirname(runtime.scriptPath), "protocol.js")];
  return files.every(isFile) ? null : "runtime_missing";
}

// ---------- 端点 ----------

export interface BridgeCall {
  /**
   * 界面上这次调用的 id：Codex 的 item id（_meta.callId），否则 Claude 的 tool_use.id，否则 b<序号>-<这一轮的随机后缀>；重复的加 #2、#3…
   * 端点每一轮新开一个、序号从 1 数起：没有随机后缀的话，下一轮（别的对话）又是 b1，界面上按 id 记的东西会串到别的调用上
   */
  callId: string;
  name: string;
  args: unknown;
  /** 超时、CLI 取消、这一轮结束时 abort，reason 是 BridgeCallAborted */
  signal: AbortSignal;
}

export interface BridgeOptions {
  tools: CliToolSpec[];
  /** welcome 里报的服务名（CLI 配置里我们这台 MCP 服务的名字） */
  serverName: string;
  appVersion: string;
  onCall(call: BridgeCall): Promise<BridgeToolResult>;
  /** 每一轮最多转几次调用，默认 40 */
  maxCalls?: number;
  /** 最多几条通过认证的连接，默认 4 */
  maxConnections?: number;
  /** 默认 pipe（POSIX 上是 unix socket）；tcp 只在 V2 证明管道不通时用 */
  transport?: "pipe" | "tcp";
  /** 只写生命周期 */
  log?(line: string): void;
}

export interface BridgeEndpoint {
  readonly address: string;
  /** 加进 CLI 的启动环境（令牌只走这里） */
  readonly env: { SCREENMEMO_BRIDGE: string; SCREENMEMO_BRIDGE_TOKEN: string };
  /** 第一条连接通过认证时 resolve；先 close() 了就 reject */
  readonly connected: Promise<void>;
  readonly stats: { calls: number; connections: number; rejected: number };
  /** 幂等 */
  close(): Promise<void>;
}

/** 调用被中止的原因（signal.reason）。cli.ts 据此发 tool-cancel：timeout / cancelled / run-ended */
export type BridgeAbortKind = "timeout" | "cancelled" | "run-ended";

export class BridgeCallAborted extends Error {
  readonly kind: BridgeAbortKind;
  /** cancelled 时是 CLI 给的原因（MCP notifications/cancelled 的 reason） */
  readonly detail: string | undefined;

  constructor(kind: BridgeAbortKind, detail?: string) {
    super(kind === "timeout" ? "tool call timed out" : kind === "cancelled" ? "tool call cancelled by the CLI" : "the run has ended");
    this.name = "BridgeCallAborted";
    this.kind = kind;
    this.detail = detail;
  }
}

/** 一次调用被中止的原因；没中止或不是桥接中止的返回 null */
export function bridgeAbortOf(signal: AbortSignal): BridgeCallAborted | null {
  return signal.aborted && signal.reason instanceof BridgeCallAborted ? signal.reason : null;
}

/** 测试用：hello 的等待时间（null 恢复默认 3 秒） */
let helloTimeoutMs = HELLO_TIMEOUT_MS;
export function __setBridgeHelloTimeout(ms: number | null): void {
  helloTimeoutMs = ms ?? HELLO_TIMEOUT_MS;
}

/** 同时在等 hello 的连接最多几条（防止没令牌的连接占着不放） */
const MAX_UNAUTHENTICATED = 16;

interface Connection {
  socket: Socket;
  reader: LineReader;
  authed: boolean;
  dead: boolean;
  helloTimer: NodeJS.Timeout | null;
  /** 这条连接上还没回的调用：call 帧 id → 调用 */
  pending: Map<string, PendingCall>;
}

interface PendingCall {
  frameId: string;
  conn: Connection;
  name: string;
  ctl: AbortController;
  timer: NodeJS.Timeout;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** _meta 里来的调用 id：只要不太长、不带控制字符的字符串 */
function cleanId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f]/.test(value) ? value : undefined;
}

function listen(server: Server, target: string | { host: string; port: number }): Promise<void> {
  return new Promise((accept, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    const ready = (): void => {
      server.off("error", onError);
      accept();
    };
    if (typeof target === "string") server.listen(target, ready);
    else server.listen(target.port, target.host, ready);
  });
}

class Endpoint implements BridgeEndpoint {
  readonly stats = { calls: 0, connections: 0, rejected: 0 };
  readonly connected: Promise<void>;
  private resolveConnected!: () => void;
  private rejectConnected!: (error: Error) => void;
  private readonly specs = new Map<string, CliToolSpec>();
  private readonly entries: McpToolEntry[];
  private readonly connections = new Set<Connection>();
  private readonly usedCallIds = new Set<string>();
  private callSeq = 0;
  /** 自己编的调用 id 的后缀（CLI 没带 _meta 时）：每个端点（= 每一轮）不同 */
  private readonly callNonce = randomBytes(4).toString("hex");
  private closed = false;
  private closing: Promise<void> | null = null;
  readonly #token: string;
  readonly #tokenDigest: Buffer;

  constructor(
    readonly address: string,
    token: string,
    private readonly server: Server,
    private readonly socketDir: string | null,
    private readonly opts: BridgeOptions,
  ) {
    this.#token = token;
    this.#tokenDigest = digest(token);
    for (const spec of opts.tools) this.specs.set(spec.name, spec);
    this.entries = [...this.specs.values()].map(toMcpToolEntry);
    this.connected = new Promise<void>((accept, reject) => {
      this.resolveConnected = accept;
      this.rejectConnected = reject;
    });
    // 没人等也不算未处理的拒绝
    this.connected.catch(() => {});
    server.on("connection", (socket) => this.accept(socket));
  }

  /** 原型上的 getter：JSON.stringify / console.log 这个对象都不会带出令牌 */
  get env(): { SCREENMEMO_BRIDGE: string; SCREENMEMO_BRIDGE_TOKEN: string } {
    return { [BRIDGE_ENV]: this.address, [BRIDGE_TOKEN_ENV]: this.#token } as { SCREENMEMO_BRIDGE: string; SCREENMEMO_BRIDGE_TOKEN: string };
  }

  toJSON(): Record<string, unknown> {
    return { address: this.address, stats: { ...this.stats } };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.rejectConnected(new Error("CLI tool bridge closed"));
    this.closing = new Promise<void>((accept) => {
      for (const conn of this.connections) {
        for (const call of [...conn.pending.values()]) this.abort(call, new BridgeCallAborted("run-ended"), errorResult(RUN_ENDED_TEXT));
        if (conn.authed) conn.socket.end();
        else this.drop(conn);
      }
      // 脚本卡住不关自己那头时，过一会儿直接断
      const force = setTimeout(() => {
        for (const conn of this.connections) conn.socket.destroy();
      }, 1000);
      force.unref();
      this.server.close(() => {
        clearTimeout(force);
        if (this.socketDir) {
          try {
            rmSync(this.socketDir, { recursive: true, force: true });
          } catch {
            // 临时目录删不掉不影响这一轮
          }
        }
        this.log(`closed (calls ${this.stats.calls}, connections ${this.stats.connections}, rejected ${this.stats.rejected})`);
        accept();
      });
    });
    return this.closing;
  }

  private log(line: string): void {
    try {
      this.opts.log?.(`cli-bridge: ${line}`);
    } catch {
      // 日志失败不影响调用
    }
  }

  private accept(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const unauthenticated = [...this.connections].filter((conn) => !conn.authed && !conn.dead).length;
    const conn: Connection = {
      socket,
      reader: new LineReader(
        (line) => this.onLine(conn, line),
        () => {
          if (conn.authed) {
            this.log("closing a connection that sent an oversized frame");
            socket.destroy();
          } else {
            this.reject(conn, "oversized first frame");
          }
        },
        HELLO_MAX_BYTES,
      ),
      authed: false,
      dead: false,
      helloTimer: null,
      pending: new Map(),
    };
    this.connections.add(conn);
    socket.on("data", (chunk: Buffer) => {
      if (!conn.dead) conn.reader.push(chunk);
    });
    socket.on("error", () => {
      // 随后会有 close
    });
    socket.on("close", () => {
      conn.dead = true;
      conn.reader.stop();
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      this.connections.delete(conn);
      // 脚本那头没了：还在跑的调用中止（没人收结果了）
      for (const call of [...conn.pending.values()]) this.abort(call, new BridgeCallAborted("run-ended"), null);
    });
    if (unauthenticated >= MAX_UNAUTHENTICATED) {
      this.reject(conn, "too many unauthenticated connections");
      return;
    }
    conn.helloTimer = setTimeout(() => this.reject(conn, "no hello in time"), helloTimeoutMs);
  }

  /** 拒绝一条连接：一个字节都不回，直接断开 */
  private reject(conn: Connection, why: string): void {
    if (conn.dead) return;
    this.stats.rejected += 1;
    this.log(`rejected a connection (${why})`);
    this.drop(conn);
  }

  private drop(conn: Connection): void {
    conn.dead = true;
    conn.reader.stop();
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.socket.destroy();
  }

  private onLine(conn: Connection, line: string): void {
    if (conn.dead) return;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      if (conn.authed) {
        this.log("closing a connection that sent malformed JSON");
        conn.socket.destroy();
      } else {
        this.reject(conn, "malformed first frame");
      }
      return;
    }
    if (!conn.authed) {
      this.hello(conn, frame);
      return;
    }
    if (!isRecord(frame)) return;
    if (frame.t === "call") this.call(conn, frame);
    else if (frame.t === "cancel") this.cancel(conn, frame);
  }

  private hello(conn: Connection, frame: unknown): void {
    if (!isRecord(frame) || frame.t !== "hello" || frame.v !== BRIDGE_PROTOCOL || typeof frame.token !== "string") {
      this.reject(conn, "first frame is not a hello");
      return;
    }
    // 两边都先做 SHA-256 再比：长度固定，比较时间和令牌内容无关
    if (!timingSafeEqual(digest(frame.token), this.#tokenDigest)) {
      this.reject(conn, "wrong token");
      return;
    }
    if (this.closed) {
      this.drop(conn);
      return;
    }
    if (this.stats.connections >= (this.opts.maxConnections ?? MAX_CONNECTIONS)) {
      this.reject(conn, "too many connections");
      return;
    }
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    conn.authed = true;
    conn.reader.maxBytes = MAX_FRAME_BYTES;
    this.stats.connections += 1;
    const client: BridgeClient = frame.client === "claude" || frame.client === "codex" ? frame.client : null;
    const pid = typeof frame.pid === "number" && Number.isSafeInteger(frame.pid) ? frame.pid : "?";
    this.log(`connected (client ${client ?? "unknown"}, pid ${pid})`);
    this.send(conn, {
      t: "welcome",
      v: BRIDGE_PROTOCOL,
      server: { name: this.opts.serverName, version: this.opts.appVersion },
      tools: this.entries,
    });
    this.resolveConnected();
  }

  private call(conn: Connection, frame: Record<string, unknown>): void {
    const frameId = frame.id;
    if (typeof frameId !== "string" || !frameId || frameId.length > 64 || conn.pending.has(frameId)) {
      this.log("ignored a malformed call frame");
      return;
    }
    if (this.closed) {
      this.result(conn, frameId, errorResult(RUN_ENDED_TEXT));
      return;
    }
    const name = typeof frame.name === "string" ? frame.name : "";
    const spec = this.specs.get(name);
    if (!spec) {
      this.result(conn, frameId, errorResult(`Unknown tool: ${name.slice(0, 128)}`));
      return;
    }
    if (this.stats.calls >= (this.opts.maxCalls ?? MAX_CALLS)) {
      this.result(conn, frameId, errorResult(CALL_BUDGET_TEXT));
      return;
    }
    this.stats.calls += 1;
    const callId = this.callIdFor(frame.meta);
    const timeoutMs = Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_TOOL_TIMEOUT_MS;
    const ctl = new AbortController();
    const call: PendingCall = {
      frameId,
      conn,
      name,
      ctl,
      timer: setTimeout(() => {
        this.log(`a call to ${name} timed out`);
        this.abort(call, new BridgeCallAborted("timeout"), errorResult(TOOL_TIMEOUT_TEXT));
      }, timeoutMs),
    };
    call.timer.unref();
    conn.pending.set(frameId, call);
    let running: Promise<BridgeToolResult>;
    try {
      running = Promise.resolve(this.opts.onCall({ callId, name, args: frame.arguments ?? {}, signal: ctl.signal }));
    } catch (error) {
      running = Promise.reject(error);
    }
    running.then(
      (result) => this.settle(call, sanitizeToolResult(result)),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.settle(call, errorResult(`工具执行失败：${message.slice(0, 1000)}`));
      },
    );
  }

  private cancel(conn: Connection, frame: Record<string, unknown>): void {
    const call = typeof frame.id === "string" ? conn.pending.get(frame.id) : undefined;
    if (!call) return;
    const reason = typeof frame.reason === "string" ? frame.reason.slice(0, 500) : undefined;
    // 按 MCP，被取消的请求不回
    this.abort(call, new BridgeCallAborted("cancelled", reason), null);
  }

  /** onCall 给出结果：还在等的才回（已超时、已取消、已结束的丢掉） */
  private settle(call: PendingCall, result: BridgeToolResult): void {
    if (call.conn.pending.get(call.frameId) !== call) return;
    clearTimeout(call.timer);
    call.conn.pending.delete(call.frameId);
    this.result(call.conn, call.frameId, result);
  }

  /** 中止一次调用；reply 不为空时按它回给脚本 */
  private abort(call: PendingCall, reason: BridgeCallAborted, reply: BridgeToolResult | null): void {
    if (call.conn.pending.get(call.frameId) !== call) return;
    clearTimeout(call.timer);
    call.conn.pending.delete(call.frameId);
    call.ctl.abort(reason);
    if (reply) this.result(call.conn, call.frameId, reply);
  }

  private callIdFor(meta: unknown): string {
    const fields = isRecord(meta) ? meta : {};
    const base = cleanId(fields.callId) ?? cleanId(fields.toolUseId) ?? `b${++this.callSeq}-${this.callNonce}`;
    let id = base;
    for (let n = 2; this.usedCallIds.has(id); n += 1) id = `${base}#${n}`;
    this.usedCallIds.add(id);
    return id;
  }

  private result(conn: Connection, id: string, result: BridgeToolResult): void {
    let frame = encodeFrame({ t: "result", id, result });
    if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES) {
      frame = encodeFrame({ t: "result", id, result: errorResult("tool result too large") });
    }
    this.write(conn, frame);
  }

  private send(conn: Connection, frame: HostToScript): void {
    this.write(conn, encodeFrame(frame));
  }

  private write(conn: Connection, data: string): void {
    if (conn.dead || conn.socket.destroyed || !conn.socket.writable) return;
    conn.socket.write(data);
  }
}

/**
 * 开这一轮的端点。监听失败时 reject（cli.ts 按 endpoint_failed 处理）。
 * 工具名重复、为空时抛 TypeError：工具清单由渲染进程按同一份定义算出，不该出现。
 */
export async function openBridge(opts: BridgeOptions): Promise<BridgeEndpoint> {
  const names = new Set<string>();
  for (const spec of opts.tools) {
    if (!isRecord(spec) || typeof spec.name !== "string" || !spec.name || names.has(spec.name)) {
      throw new TypeError("CLI tool bridge: tool names must be unique non-empty strings");
    }
    names.add(spec.name);
  }
  const token = randomBytes(32).toString("hex");
  const server = createServer();
  let socketDir: string | null = null;
  let address: string;
  try {
    if (opts.transport === "tcp") {
      await listen(server, { host: "127.0.0.1", port: 0 });
      address = `tcp://127.0.0.1:${(server.address() as AddressInfo).port}`;
    } else if (process.platform === "win32") {
      address = `\\\\.\\pipe\\screenmemo-cli-${randomUUID()}`;
      await listen(server, address);
    } else {
      // 放在 0700 的临时目录里，socket 本身 0600；路径短，不碰 104 字符的上限
      socketDir = mkdtempSync(join(tmpdir(), "smcli-"));
      chmodSync(socketDir, 0o700);
      address = join(socketDir, "b.sock");
      await listen(server, address);
      chmodSync(address, 0o600);
    }
  } catch (error) {
    server.close();
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
    throw error;
  }
  const endpoint = new Endpoint(address, token, server, socketDir, opts);
  try {
    opts.log?.(`cli-bridge: listening (${opts.transport === "tcp" ? "tcp" : process.platform === "win32" ? "pipe" : "unix socket"}, ${names.size} tools)`);
  } catch {
    // 日志失败不影响端点
  }
  return endpoint;
}
