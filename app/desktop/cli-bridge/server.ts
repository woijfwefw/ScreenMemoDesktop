/**
 * CLI 工具桥的 MCP stdio 服务。编译成 dist-desktop/cli-bridge/server.js（发行版在 resources/engine/desktop/cli-bridge/），
 * Claude Code / Codex 按主进程给的配置用 ScreenMemo 自带的 node 拉起它：
 * - stdin / stdout 跟 CLI 讲 MCP（一行一条 JSON-RPC，协议本身在 protocol.ts 的 McpSession）；
 * - 经这一轮专用的命名管道（环境变量 SCREENMEMO_BRIDGE，令牌在 SCREENMEMO_BRIDGE_TOKEN）把 tools/call 转给主进程，
 *   主进程再转给这一轮所在的渲染进程，用和 API 模型同一套工具、同一套隐私守卫执行，结果原路回来。
 *
 * 只引 node: 内置模块和 ./protocol.js：第三方 CLI 拉起它，要在几十毫秒内回 initialize，不等管道连上。
 * 退出码：0 stdin 结束；3 环境变量缺失；4 连不上主进程；5 主进程在 welcome 之前就断开（令牌不对，或者这一轮已经结束）。
 * welcome 之后管道断了不退出：之后的调用一律回「ScreenMemo 已结束这一轮」，等 CLI 关 stdin。
 * stderr 只写英文的生命周期信息，不写参数、结果和令牌。
 */
import { readFileSync, realpathSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_CLIENT_ENV,
  BRIDGE_ENV,
  BRIDGE_PROTOCOL,
  BRIDGE_TOKEN_ENV,
  encodeFrame,
  isRecord,
  LineReader,
  MAX_FRAME_BYTES,
  McpSession,
  parseBridgeAddress,
  type BridgeClient,
} from "./protocol.js";

export const EXIT_OK = 0;
export const EXIT_MISSING_ENV = 3;
export const EXIT_CONNECT_FAILED = 4;
export const EXIT_REJECTED = 5;

export interface BridgeServerIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  env: Record<string, string | undefined>;
  /** 连主进程的端点（测试可换）；默认按地址用 net.connect（管道 / socket 路径，或 tcp://127.0.0.1:<port>） */
  connect?: (address: string) => Socket;
  /** initialize 回的 serverInfo.version；直接运行时读 ScreenMemo 的 package.json */
  version?: string;
  /** hello 里报的进程号（默认本进程） */
  pid?: number;
  /** tools/list 等 welcome 的上限（默认 5 秒） */
  welcomeTimeoutMs?: number;
}

function defaultConnect(address: string): Socket {
  const target = parseBridgeAddress(address);
  if (!target) throw new Error("invalid bridge address");
  return "path" in target ? netConnect({ path: target.path }) : netConnect({ host: target.host, port: target.port });
}

/** 跑一个桥接服务，结束时给出退出码（stdout / stderr 都已写完） */
export function runBridgeServer(io: BridgeServerIo): Promise<number> {
  const note = (text: string, done?: () => void): void => {
    try {
      io.stderr.write(`screenmemo cli-bridge: ${text}\n`, () => done?.());
    } catch {
      done?.();
    }
  };
  const address = io.env[BRIDGE_ENV];
  const token = io.env[BRIDGE_TOKEN_ENV];
  if (!address || !token) {
    return new Promise((resolve) => note(`${BRIDGE_ENV} and ${BRIDGE_TOKEN_ENV} must be set`, () => resolve(EXIT_MISSING_ENV)));
  }
  const clientEnv = io.env[BRIDGE_CLIENT_ENV];
  const client: BridgeClient = clientEnv === "claude" || clientEnv === "codex" ? clientEnv : null;

  return new Promise<number>((resolve) => {
    let finished = false;
    let stdoutOpen = true;
    /** 管道连上了（发过 hello） */
    let connected = false;
    let welcomed = false;
    /** 管道还能写 */
    let hostOpen = false;
    let socket: Socket | null = null;
    let socketError = "";

    const send = (message: Record<string, unknown>): void => {
      if (!stdoutOpen) return;
      try {
        io.stdout.write(encodeFrame(message));
      } catch {
        stdoutOpen = false;
      }
    };
    const session = new McpSession({
      send,
      toHost: (frame) => {
        if (hostOpen && socket) socket.write(encodeFrame(frame));
      },
      version: io.version ?? "0.0.0",
      welcomeTimeoutMs: io.welcomeTimeoutMs,
    });

    const reader = new LineReader((line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      session.handle(message);
    }, () => note("skipped an oversized message from the CLI"));
    const onData = (chunk: Buffer | string): void => reader.push(chunk);
    const onEnd = (): void => finish(EXIT_OK);
    const onStdoutError = (): void => {
      // CLI 已经走了（EPIPE）：没人收回复了，收尾退出
      stdoutOpen = false;
      finish(EXIT_OK);
    };

    function finish(code: number, why?: string): void {
      if (finished) return;
      finished = true;
      // 还没回的请求先回掉（welcome 之前的回 -32603，转出去的调用回「已结束」），再断管道
      session.hostGone();
      session.dispose();
      reader.stop();
      io.stdin.off("data", onData);
      io.stdin.off("end", onEnd);
      io.stdin.off("close", onEnd);
      hostOpen = false;
      socket?.destroy();
      const flush = (): void => {
        if (!stdoutOpen) {
          resolve(code);
          return;
        }
        try {
          io.stdout.write("", () => resolve(code));
        } catch {
          resolve(code);
        }
      };
      if (why) note(why, flush);
      else flush();
    }

    // stdin 先开始收：initialize 不等管道
    io.stdin.on("data", onData);
    io.stdin.on("end", onEnd);
    io.stdin.on("close", onEnd);
    io.stdin.on("error", onEnd);
    io.stdout.on("error", onStdoutError);

    try {
      socket = (io.connect ?? defaultConnect)(address);
    } catch {
      finish(EXIT_CONNECT_FAILED, "cannot connect to ScreenMemo (invalid address)");
      return;
    }
    const host = socket;
    const hostReader = new LineReader((line) => {
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        host.destroy();
        return;
      }
      if (!welcomed) {
        // 第一帧必须是同一版协议的 welcome；不是就当被拒（下面 close 时按退出码 5 处理）
        if (!isRecord(frame) || frame.t !== "welcome" || frame.v !== BRIDGE_PROTOCOL) {
          host.destroy();
          return;
        }
        welcomed = true;
      }
      session.hostFrame(frame);
    }, () => host.destroy(), MAX_FRAME_BYTES);
    host.on("connect", () => {
      connected = true;
      hostOpen = true;
      host.write(encodeFrame({ t: "hello", v: BRIDGE_PROTOCOL, token, pid: io.pid ?? process.pid, client }));
    });
    host.on("data", (chunk: Buffer) => hostReader.push(chunk));
    host.on("error", (error: NodeJS.ErrnoException) => {
      socketError = error.code ?? "error";
    });
    host.on("close", () => {
      hostOpen = false;
      hostReader.stop();
      if (finished) return;
      if (!connected) {
        finish(EXIT_CONNECT_FAILED, `cannot connect to ScreenMemo (${socketError || "closed"})`);
        return;
      }
      if (!welcomed) {
        finish(EXIT_REJECTED, "ScreenMemo closed the connection before welcome (wrong token, or the run has ended)");
        return;
      }
      note("ScreenMemo ended the run; further tool calls fail until the CLI closes stdin");
      session.hostGone();
    });
  });
}

/** ScreenMemo 的版本：开发版 dist-desktop/cli-bridge/../../package.json，发行版 engine/desktop/cli-bridge/../../package.json */
function packageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest: unknown = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8"));
    return isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** 被 node 直接运行（而不是被测试 import）：两边都取真实路径再比，Windows 不分大小写（盘符大小写、8.3 短名都可能不同） */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const main = realpathSync(entry);
    return process.platform === "win32" ? self.toLowerCase() === main.toLowerCase() : self === main;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const env = { ...process.env };
  // 令牌只留在这次运行的副本里
  delete process.env[BRIDGE_TOKEN_ENV];
  void runBridgeServer({ stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env, version: packageVersion() })
    .then((code) => process.exit(code), () => process.exit(1));
}
