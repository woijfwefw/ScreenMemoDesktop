/**
 * server.ts：进程内跑 runBridgeServer（stdin / stdout 换成 PassThrough）对着真的端点（host.ts）走完整的 MCP 握手，
 * 另外用 testing.ts 转出来的 server.js 真起一个 node 子进程跑一遍。initialize 的参数照抄自 Claude Code 2.1.198 /
 * Codex 0.167.2 的实测日志。不起 CLI、不调模型。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { bridgeAbortOf, openBridge, type BridgeCall, type BridgeEndpoint } from "./host.js";
import { LineReader, RUN_ENDED_TEXT, type BridgeToolResult, type CliToolSpec } from "./protocol.js";
import { EXIT_CONNECT_FAILED, EXIT_MISSING_ENV, EXIT_OK, EXIT_REJECTED, runBridgeServer } from "./server.js";
import { TEST_BRIDGE_VERSION, transpileBridgeScript } from "./testing.js";

const here = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === "win32";
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

const CLAUDE_INITIALIZE = {
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: { roots: {}, elicitation: {} },
    clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1.198", description: "Anthropic's agentic coding tool", websiteUrl: "https://claude.com/claude-code" },
  },
  jsonrpc: "2.0",
  id: 0,
};
const CODEX_INITIALIZE = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: { experimental: { "codex/auth-change": {} }, elicitation: { form: {}, url: {} } },
    clientInfo: { name: "codex-mcp-client", title: "Codex", version: "0.167.2" },
  },
};

const TOOLS: CliToolSpec[] = [
  {
    name: "search_screenshots_ocr",
    description: "Search screenshot text",
    inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    readOnly: true,
    timeoutMs: 120_000,
  },
  { name: "get_images", description: "Images", inputSchema: { type: "object", properties: { ids: { type: "array" } } }, readOnly: true, timeoutMs: 120_000 },
];

const endpoints: BridgeEndpoint[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()));
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function host(handler: (call: BridgeCall) => Promise<BridgeToolResult> = async (call) => ({
  content: [{ type: "text", text: `RESULT:${call.name}` }],
  isError: false,
})) {
  const calls: BridgeCall[] = [];
  const endpoint = await openBridge({
    tools: TOOLS,
    serverName: "screenmemo",
    appVersion: "9.9.9",
    onCall: (call) => {
      calls.push(call);
      return handler(call);
    },
  });
  endpoints.push(endpoint);
  return { endpoint, calls };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** 把 stdout 收成一条条 JSON-RPC 消息 */
class Lines {
  readonly messages: Record<string, any>[] = [];
  readonly reader = new LineReader((line) => this.messages.push(JSON.parse(line)), () => {});

  async byId(id: unknown): Promise<Record<string, any>> {
    await until(() => this.messages.some((message) => message.id === id));
    return this.messages.find((message) => message.id === id)!;
  }
}

function inProcess(env: Record<string, string | undefined>, extra: { connect?: () => Socket; welcomeTimeoutMs?: number } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = new Lines();
  let err = "";
  stdout.on("data", (chunk: Buffer) => out.reader.push(chunk));
  stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const started = performance.now();
  const exit = runBridgeServer({ stdin, stdout, stderr, env, version: "9.9.9", pid: 777, ...extra });
  const send = (message: unknown) => stdin.write(`${JSON.stringify(message)}\n`);
  return { stdin, out, send, exit, started, stderr: () => err };
}

describe("MCP handshake against a real endpoint", () => {
  it("serves Claude Code's handshake (2025-11-25) and a call carrying an image", async () => {
    const { endpoint, calls } = await host(async () => ({
      content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }],
      isError: false,
    }));
    const run = inProcess({ ...endpoint.env, SCREENMEMO_BRIDGE_CLIENT: "claude" });
    run.send(CLAUDE_INITIALIZE);
    const init = await run.out.byId(0);
    expect(init.result).toEqual({
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "screenmemo", title: "ScreenMemo", version: "9.9.9" },
    });
    run.send({ method: "notifications/initialized", jsonrpc: "2.0" });
    run.send({ method: "tools/list", jsonrpc: "2.0", id: 1 });
    const list = await run.out.byId(1);
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["search_screenshots_ocr", "get_images"]);
    expect(list.result.tools[0].inputSchema).toEqual({ type: "object", properties: { query: { type: "string" } }, required: ["query"] });
    expect(list.result.tools[0]._meta).toEqual({ "anthropic/maxResultSizeChars": 400000 });
    await endpoint.connected;

    run.send({ method: "tools/call", params: { name: "get_images", arguments: { ids: [42] }, _meta: { "claudecode/toolUseId": "toolu_fake_1", progressToken: 2 } }, jsonrpc: "2.0", id: 2 });
    const result = await run.out.byId(2);
    expect(result.result).toEqual({
      content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }],
      isError: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ callId: "toolu_fake_1", name: "get_images", args: { ids: [42] } });

    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
    expect(endpoint.stats).toEqual({ calls: 1, connections: 1, rejected: 0 });
  });

  it("serves Codex's handshake (2025-06-18) with _meta.callId", async () => {
    const { endpoint, calls } = await host();
    const run = inProcess({ ...endpoint.env, SCREENMEMO_BRIDGE_CLIENT: "codex" });
    run.send(CODEX_INITIALIZE);
    expect((await run.out.byId(0)).result.protocolVersion).toBe("2025-06-18");
    run.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    run.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { progressToken: 0 } } });
    expect((await run.out.byId(1)).result.tools).toHaveLength(2);
    run.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        _meta: { callId: "exec-fake-1", "x-codex-turn-metadata": { model: "m", sandbox_mode: "read-only" }, threadId: "t", progressToken: 1 },
        name: "search_screenshots_ocr",
        arguments: { query: "x" },
      },
    });
    expect((await run.out.byId(2)).result).toEqual({ content: [{ type: "text", text: "RESULT:search_screenshots_ocr" }], isError: false });
    expect(calls[0].callId).toBe("exec-fake-1");
    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
  });

  it("forwards notifications/cancelled as a cancel and never answers that request", async () => {
    const { endpoint, calls } = await host(() => new Promise(() => {}));
    const run = inProcess(endpoint.env);
    run.send(CODEX_INITIALIZE);
    run.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_screenshots_ocr", arguments: { query: "x" }, _meta: { callId: "exec-31a1" } } });
    await until(() => calls.length === 1);
    run.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "MCP request cancelled by caller" } });
    await until(() => calls[0].signal.aborted);
    expect(bridgeAbortOf(calls[0].signal)).toMatchObject({ kind: "cancelled", detail: "MCP request cancelled by caller" });
    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
    expect(run.out.messages.filter((message) => message.id === 2)).toEqual([]);
  });

  it("answers pending and later calls with isError once ScreenMemo ends the run, and exits only on stdin EOF", async () => {
    const { endpoint, calls } = await host(() => new Promise(() => {}));
    const run = inProcess(endpoint.env);
    run.send(CLAUDE_INITIALIZE);
    run.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await run.out.byId(1);
    run.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_screenshots_ocr", arguments: { query: "x" } } });
    await until(() => calls.length === 1);
    await endpoint.close();
    const ended = { content: [{ type: "text", text: RUN_ENDED_TEXT }], isError: true };
    expect((await run.out.byId(2)).result).toEqual(ended);
    run.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_screenshots_ocr", arguments: { query: "y" } } });
    expect((await run.out.byId(3)).result).toEqual(ended);
    let exited = false;
    void run.exit.then(() => {
      exited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(exited).toBe(false);
    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
    expect(calls).toHaveLength(1);
  });

  it("answers malformed lines with a parse error", async () => {
    const { endpoint } = await host();
    const run = inProcess(endpoint.env);
    run.stdin.write("{not json\n");
    await until(() => run.out.messages.length === 1);
    expect(run.out.messages[0]).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
  });
});

describe("startup", () => {
  it("answers initialize within 50 ms of start without waiting for the pipe", async () => {
    // 连接永远连不上（也不报错）：initialize 照样马上回
    const run = inProcess({ SCREENMEMO_BRIDGE: "\\\\.\\pipe\\unused", SCREENMEMO_BRIDGE_TOKEN: "x".repeat(64) }, { connect: () => new Socket(), welcomeTimeoutMs: 100 });
    run.send(CLAUDE_INITIALIZE);
    await run.out.byId(0);
    expect(performance.now() - run.started).toBeLessThan(50);
    run.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect((await run.out.byId(1)).error).toEqual({ code: -32603, message: "ScreenMemo bridge not connected" });
    run.stdin.end();
    expect(await run.exit).toBe(EXIT_OK);
  });

  it("exits 3 when the environment variables are missing", async () => {
    for (const env of [{}, { SCREENMEMO_BRIDGE: "\\\\.\\pipe\\x" }, { SCREENMEMO_BRIDGE_TOKEN: "t" }]) {
      const run = inProcess(env);
      expect(await run.exit).toBe(EXIT_MISSING_ENV);
      expect(run.stderr()).toContain("SCREENMEMO_BRIDGE and SCREENMEMO_BRIDGE_TOKEN must be set");
    }
  });

  it("exits 4 when the endpoint cannot be reached, after answering what was asked", async () => {
    const address = isWin ? `\\\\.\\pipe\\screenmemo-cli-missing-${process.pid}` : join(tmpdir(), `smcli-missing-${process.pid}`, "b.sock");
    const run = inProcess({ SCREENMEMO_BRIDGE: address, SCREENMEMO_BRIDGE_TOKEN: "f".repeat(64) });
    run.send(CLAUDE_INITIALIZE);
    run.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(await run.exit).toBe(EXIT_CONNECT_FAILED);
    expect(run.out.messages.find((message) => message.id === 0)?.result).toBeTruthy();
    expect(run.out.messages.find((message) => message.id === 1)?.error?.code).toBe(-32603);
    expect(run.stderr()).toMatch(/cannot connect to ScreenMemo \(ENOENT\)/);
  });

  it("exits 4 for an address that is not local", async () => {
    const run = inProcess({ SCREENMEMO_BRIDGE: "tcp://10.1.2.3:80", SCREENMEMO_BRIDGE_TOKEN: "f".repeat(64) });
    expect(await run.exit).toBe(EXIT_CONNECT_FAILED);
  });

  it("exits 5 when ScreenMemo refuses the token, without leaking it to stderr", async () => {
    const { endpoint, calls } = await host();
    const wrong = "0123456789abcdef".repeat(4);
    const run = inProcess({ SCREENMEMO_BRIDGE: endpoint.address, SCREENMEMO_BRIDGE_TOKEN: wrong });
    run.send(CLAUDE_INITIALIZE);
    run.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(await run.exit).toBe(EXIT_REJECTED);
    expect(run.out.messages.find((message) => message.id === 1)?.error?.code).toBe(-32603);
    expect(endpoint.stats.rejected).toBe(1);
    expect(calls).toEqual([]);
    expect(run.stderr()).not.toContain(wrong);
    expect(run.stderr()).not.toContain(endpoint.env.SCREENMEMO_BRIDGE_TOKEN);
  });
});

describe("the script as a real process", () => {
  function script(): string {
    const dir = mkdtempSync(join(tmpdir(), "smcli-script-"));
    dirs.push(dir);
    return transpileBridgeScript(dir);
  }

  it("exits 3 within 1 s without the environment", async () => {
    const path = script();
    const env = { ...process.env };
    delete env.SCREENMEMO_BRIDGE;
    delete env.SCREENMEMO_BRIDGE_TOKEN;
    const started = Date.now();
    const child = spawn(process.execPath, [path], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect(code).toBe(EXIT_MISSING_ENV);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(stderr).toContain("must be set");
  });

  it("does the whole handshake and a call over stdio, then exits 0 on stdin EOF", async () => {
    const path = script();
    const { endpoint, calls } = await host();
    const child = spawn(process.execPath, [path], {
      env: { ...process.env, ...endpoint.env, SCREENMEMO_BRIDGE_CLIENT: "claude" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = new Lines();
    child.stdout.on("data", (chunk: Buffer) => out.reader.push(chunk));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send(CLAUDE_INITIALIZE);
    const init = await out.byId(0);
    // 版本号来自 ../../package.json（testing.ts 写的）
    expect(init.result.serverInfo).toEqual({ name: "screenmemo", title: "ScreenMemo", version: TEST_BRIDGE_VERSION });
    send({ method: "notifications/initialized", jsonrpc: "2.0" });
    send({ method: "tools/list", jsonrpc: "2.0", id: 1 });
    expect((await out.byId(1)).result.tools).toHaveLength(2);
    send({ method: "tools/call", params: { name: "search_screenshots_ocr", arguments: { query: "x" }, _meta: { "claudecode/toolUseId": "toolu_fake_1" } }, jsonrpc: "2.0", id: 2 });
    expect((await out.byId(2)).result).toEqual({ content: [{ type: "text", text: "RESULT:search_screenshots_ocr" }], isError: false });
    expect(calls[0].callId).toBe("toolu_fake_1");
    child.stdin.end();
    expect(await exited).toBe(EXIT_OK);
  });
});

describe("imports", () => {
  it("server.ts and protocol.ts import only node: built-ins and ./protocol.js", () => {
    for (const file of ["server.ts", "protocol.ts"]) {
      const source = readFileSync(join(here, file), "utf8");
      const specifiers = [
        ...source.matchAll(/\bfrom\s+["']([^"']+)["']/g),
        ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
        ...source.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
        ...source.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g),
      ].map((match) => match[1]);
      for (const specifier of specifiers) expect(specifier, `${file}: ${specifier}`).toMatch(/^(node:[a-z_/]+|\.\/protocol\.js)$/);
    }
  });
});
