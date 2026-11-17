/**
 * host.ts：真开一个端点（Windows 命名管道 / POSIX unix socket，另测一次 tcp），用 net 直接连上去扮演桥接脚本。
 * 不起 CLI、不调模型。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __setBridgeHelloTimeout,
  bridgeAbortOf,
  bridgeCommand,
  bridgeRuntimeProblem,
  configureCliBridge,
  openBridge,
  type BridgeCall,
  type BridgeEndpoint,
  type BridgeOptions,
} from "./host.js";
import {
  CALL_BUDGET_TEXT,
  LineReader,
  parseBridgeAddress,
  RUN_ENDED_TEXT,
  TOOL_TIMEOUT_TEXT,
  type BridgeToolResult,
  type CliToolSpec,
} from "./protocol.js";

const isWin = process.platform === "win32";
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

const TOOLS: CliToolSpec[] = [
  {
    name: "search_segments",
    description: "Search segments",
    inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { query: { type: "string" } } },
    readOnly: true,
    timeoutMs: 120_000,
  },
  { name: "slow_tool", description: "Slow", inputSchema: { type: "object", properties: {} }, readOnly: true, timeoutMs: 80 },
  { name: "generate_image", description: "Generate", inputSchema: { type: "object", properties: {} }, readOnly: false, timeoutMs: 280_000 },
];

/** 所有端点的日志和令牌：最后检查日志里没有任何令牌 */
const logs: string[] = [];
const tokens: string[] = [];
const endpoints: BridgeEndpoint[] = [];

type Handler = (call: BridgeCall) => Promise<BridgeToolResult>;
const ok = (text: string): BridgeToolResult => ({ content: [{ type: "text", text }], isError: false });

async function open(handler: Handler = async (call) => ok(`RESULT:${call.name}`), extra: Partial<BridgeOptions> = {}) {
  const calls: BridgeCall[] = [];
  const endpoint = await openBridge({
    tools: TOOLS,
    serverName: "screenmemo_local",
    appVersion: "9.9.9",
    onCall: (call) => {
      calls.push(call);
      return handler(call);
    },
    log: (line) => logs.push(line),
    ...extra,
  });
  endpoints.push(endpoint);
  tokens.push(endpoint.env.SCREENMEMO_BRIDGE_TOKEN);
  return { endpoint, calls };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class Client {
  readonly socket: Socket;
  readonly frames: Record<string, any>[] = [];
  bytes = 0;
  closedFlag = false;
  readonly closed: Promise<void>;
  readonly ready: Promise<void>;

  constructor(address: string) {
    const target = parseBridgeAddress(address)!;
    this.socket = "path" in target ? connect({ path: target.path }) : connect({ host: target.host, port: target.port });
    const reader = new LineReader((line) => this.frames.push(JSON.parse(line)), () => {});
    this.socket.on("data", (chunk: Buffer) => {
      this.bytes += chunk.length;
      reader.push(chunk);
    });
    this.socket.on("error", () => {});
    this.closed = new Promise((resolve) => this.socket.on("close", () => {
      this.closedFlag = true;
      resolve();
    }));
    this.ready = new Promise((resolve, reject) => {
      this.socket.once("connect", () => resolve());
      this.socket.once("error", reject);
    });
  }

  send(frame: unknown): void {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  hello(token: string): void {
    this.send({ t: "hello", v: 1, token, pid: 4242, client: "codex" });
  }

  async frame(predicate: (frame: Record<string, any>) => boolean): Promise<Record<string, any>> {
    await until(() => this.frames.some(predicate));
    return this.frames.find(predicate)!;
  }

  result(id: string): Promise<Record<string, any>> {
    return this.frame((frame) => frame.t === "result" && frame.id === id);
  }
}

async function authed(endpoint: BridgeEndpoint): Promise<Client> {
  const client = new Client(endpoint.address);
  await client.ready;
  client.hello(endpoint.env.SCREENMEMO_BRIDGE_TOKEN);
  await client.frame((frame) => frame.t === "welcome");
  return client;
}

const call = (id: string, name: string, args: unknown = {}, meta: Record<string, string> = {}) => ({ t: "call", id, name, arguments: args, meta });

beforeEach(() => {
  __setBridgeHelloTimeout(null);
});

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()));
});

afterAll(() => {
  __setBridgeHelloTimeout(null);
  // 令牌从不进日志
  expect(logs.length).toBeGreaterThan(0);
  for (const token of tokens) for (const line of logs) expect(line).not.toContain(token);
});

describe("authentication", () => {
  it("gives a wrong token zero bytes and destroys the socket", async () => {
    const { endpoint, calls } = await open();
    const client = new Client(endpoint.address);
    await client.ready;
    client.hello("0".repeat(64));
    client.send(call("k1", "search_segments"));
    await client.closed;
    expect(client.bytes).toBe(0);
    expect(endpoint.stats).toEqual({ calls: 0, connections: 0, rejected: 1 });
    expect(calls).toEqual([]);
  });

  it("rejects a first frame that is not a hello", async () => {
    const { endpoint } = await open();
    const client = new Client(endpoint.address);
    await client.ready;
    client.send(call("k1", "search_segments"));
    await client.closed;
    expect(client.bytes).toBe(0);
    expect(endpoint.stats.rejected).toBe(1);
  });

  it("rejects malformed JSON and an oversized first frame", async () => {
    const { endpoint } = await open();
    const bad = new Client(endpoint.address);
    await bad.ready;
    bad.socket.write("{nope\n");
    await bad.closed;
    const big = new Client(endpoint.address);
    await big.ready;
    big.socket.write(`{"t":"hello","v":1,"token":"${"a".repeat(5000)}"`);
    await big.closed;
    expect(bad.bytes + big.bytes).toBe(0);
    expect(endpoint.stats.rejected).toBe(2);
  });

  it("closes a connection that sends no hello in time", async () => {
    __setBridgeHelloTimeout(60);
    const { endpoint } = await open();
    const client = new Client(endpoint.address);
    await client.ready;
    await client.closed;
    expect(client.bytes).toBe(0);
    expect(endpoint.stats.rejected).toBe(1);
  });

  it("answers the right token with welcome carrying the run's tools", async () => {
    const { endpoint } = await open();
    const client = new Client(endpoint.address);
    await client.ready;
    client.hello(endpoint.env.SCREENMEMO_BRIDGE_TOKEN);
    const welcome = await client.frame((frame) => frame.t === "welcome");
    await endpoint.connected;
    expect(welcome.v).toBe(1);
    expect(welcome.server).toEqual({ name: "screenmemo_local", version: "9.9.9" });
    expect(welcome.tools.map((tool: { name: string }) => tool.name)).toEqual(["search_segments", "slow_tool", "generate_image"]);
    expect(welcome.tools[0].inputSchema.$schema).toBeUndefined();
    expect(welcome.tools[0].annotations.readOnlyHint).toBe(true);
    expect(welcome.tools[2].annotations.readOnlyHint).toBe(false);
    expect(endpoint.stats).toEqual({ calls: 0, connections: 1, rejected: 0 });
    expect(endpoint.env.SCREENMEMO_BRIDGE).toBe(endpoint.address);
    expect(endpoint.env.SCREENMEMO_BRIDGE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses more than 4 authenticated connections", async () => {
    const { endpoint } = await open();
    const clients = [];
    for (let i = 0; i < 4; i += 1) clients.push(await authed(endpoint));
    const fifth = new Client(endpoint.address);
    await fifth.ready;
    fifth.hello(endpoint.env.SCREENMEMO_BRIDGE_TOKEN);
    await fifth.closed;
    expect(fifth.bytes).toBe(0);
    expect(endpoint.stats).toMatchObject({ connections: 4, rejected: 1 });
    expect(clients.every((client) => !client.closedFlag)).toBe(true);
  });

  it("uses a fresh token and address per run and never shows the token when the endpoint is logged", async () => {
    const a = (await open()).endpoint;
    const b = (await open()).endpoint;
    expect(a.env.SCREENMEMO_BRIDGE_TOKEN).not.toBe(b.env.SCREENMEMO_BRIDGE_TOKEN);
    expect(a.address).not.toBe(b.address);
    if (isWin) expect(a.address).toMatch(/^\\\\\.\\pipe\\screenmemo-cli-[0-9a-f-]{36}$/);
    const token = a.env.SCREENMEMO_BRIDGE_TOKEN;
    expect(JSON.stringify(a)).not.toContain(token);
    expect(inspect(a, { depth: 5 })).not.toContain(token);
  });
});

describe("calls", () => {
  it("round-trips a call with Codex's callId and the raw arguments", async () => {
    const { endpoint, calls } = await open(async () => ({
      content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }],
      isError: false,
    }));
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments", { query: "猫" }, { callId: "exec-34ed7683" }));
    const result = await client.result("k1");
    expect(result.result).toEqual({
      content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }],
      isError: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ callId: "exec-34ed7683", name: "search_segments", args: { query: "猫" } });
    expect(calls[0].signal.aborted).toBe(false);
    expect(endpoint.stats.calls).toBe(1);
  });

  it("runs 3 calls concurrently and matches results by id", async () => {
    const gates: Array<() => void> = [];
    const { endpoint, calls } = await open((c) => new Promise((resolve) => gates.push(() => resolve(ok(`R:${(c.args as { query: string }).query}`)))));
    const client = await authed(endpoint);
    for (const id of ["k1", "k2", "k3"]) client.send(call(id, "search_segments", { query: id }, { toolUseId: `toolu_${id}` }));
    await until(() => gates.length === 3);
    expect(calls.map((c) => c.callId)).toEqual(["toolu_k1", "toolu_k2", "toolu_k3"]);
    for (const gate of [...gates].reverse()) gate();
    for (const id of ["k1", "k2", "k3"]) expect((await client.result(id)).result).toEqual(ok(`R:${id}`));
  });

  it("times out a slow call: isError to the script, the call's signal aborted with kind timeout", async () => {
    let finish: (() => void) | undefined;
    const { endpoint, calls } = await open((c) => new Promise((resolve) => {
      finish = () => resolve(ok("late"));
      void c;
    }));
    const client = await authed(endpoint);
    client.send(call("k1", "slow_tool"));
    const result = await client.result("k1");
    expect(result.result).toEqual({ content: [{ type: "text", text: TOOL_TIMEOUT_TEXT }], isError: true });
    expect(calls[0].signal.aborted).toBe(true);
    expect(bridgeAbortOf(calls[0].signal)?.kind).toBe("timeout");
    finish?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.frames.filter((frame) => frame.t === "result")).toHaveLength(1);
  });

  it("refuses the 41st call of a run without calling onCall", async () => {
    const { endpoint, calls } = await open();
    const client = await authed(endpoint);
    for (let i = 1; i <= 41; i += 1) client.send(call(`k${i}`, "search_segments", { query: String(i) }));
    const last = await client.result("k41");
    expect(last.result).toEqual({ content: [{ type: "text", text: CALL_BUDGET_TEXT }], isError: true });
    await until(() => client.frames.filter((frame) => frame.t === "result").length === 41);
    expect(calls).toHaveLength(40);
    expect(endpoint.stats.calls).toBe(40);
  });

  it("refuses a tool outside the run's list without calling onCall", async () => {
    const { endpoint, calls } = await open();
    const client = await authed(endpoint);
    client.send(call("k1", "configure_mcp_server", { action: "remove" }));
    expect((await client.result("k1")).result).toEqual({ content: [{ type: "text", text: "Unknown tool: configure_mcp_server" }], isError: true });
    expect(calls).toEqual([]);
    expect(endpoint.stats.calls).toBe(0);
  });

  it("cancel aborts the call with the CLI's reason and sends no result", async () => {
    const { endpoint, calls } = await open(() => new Promise(() => {}));
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments"));
    await until(() => calls.length === 1);
    client.send({ t: "cancel", id: "k1", reason: "MCP request cancelled by caller" });
    await until(() => calls[0].signal.aborted);
    const abort = bridgeAbortOf(calls[0].signal);
    expect(abort?.kind).toBe("cancelled");
    expect(abort?.detail).toBe("MCP request cancelled by caller");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.frames.filter((frame) => frame.t === "result")).toEqual([]);
  });

  it("fixes call ids: callId, then toolUseId, then b<n>-<per-endpoint nonce>; duplicates get #2", async () => {
    const { endpoint, calls } = await open();
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments", {}, { callId: "exec-1", toolUseId: "toolu_1" }));
    client.send(call("k2", "search_segments", {}, { toolUseId: "toolu_2" }));
    client.send(call("k3", "search_segments"));
    client.send(call("k4", "search_segments", {}, { callId: "exec-1" }));
    client.send(call("k5", "search_segments", {}, { callId: "exec-1" }));
    await until(() => calls.length === 5);
    const ids = calls.map((c) => c.callId);
    expect([ids[0], ids[1], ids[3], ids[4]]).toEqual(["exec-1", "toolu_2", "exec-1#2", "exec-1#3"]);
    expect(ids[2]).toMatch(/^b1-[0-9a-f]{8}$/);
  });

  it("made-up call ids differ between endpoints (each CLI turn opens a new one and counts from 1 again)", async () => {
    const a = await open();
    const b = await open();
    (await authed(a.endpoint)).send(call("k1", "search_segments"));
    (await authed(b.endpoint)).send(call("k1", "search_segments"));
    await until(() => a.calls.length === 1 && b.calls.length === 1);
    expect(a.calls[0].callId).toMatch(/^b1-/);
    expect(b.calls[0].callId).toMatch(/^b1-/);
    expect(a.calls[0].callId).not.toBe(b.calls[0].callId);
  });

  it("turns an onCall failure into an isError result and sanitises malformed results", async () => {
    const { endpoint } = await open(async (c) => {
      if (c.name === "generate_image") throw new Error("boom");
      return { content: "nope" } as unknown as BridgeToolResult;
    });
    const client = await authed(endpoint);
    client.send(call("k1", "generate_image"));
    client.send(call("k2", "search_segments"));
    expect((await client.result("k1")).result).toEqual({ content: [{ type: "text", text: "工具执行失败：boom" }], isError: true });
    expect((await client.result("k2")).result).toEqual({ content: [{ type: "text", text: "invalid tool result" }], isError: true });
  });

  it("aborts pending calls with run-ended when the script disconnects", async () => {
    const { endpoint, calls } = await open(() => new Promise(() => {}));
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments"));
    await until(() => calls.length === 1);
    client.socket.destroy();
    await until(() => calls[0].signal.aborted);
    expect(bridgeAbortOf(calls[0].signal)?.kind).toBe("run-ended");
  });

  it("works over loopback tcp too", async () => {
    const { endpoint } = await open(undefined, { transport: "tcp" });
    expect(endpoint.address).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/);
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments"));
    expect((await client.result("k1")).result).toEqual(ok("RESULT:search_segments"));
  });
});

describe("close", () => {
  it("fails pending calls, refuses new connections and is idempotent", async () => {
    const { endpoint, calls } = await open(() => new Promise(() => {}));
    const client = await authed(endpoint);
    client.send(call("k1", "search_segments"));
    await until(() => calls.length === 1);
    const first = endpoint.close();
    expect(endpoint.close()).toBe(first);
    await first;
    expect((await client.result("k1")).result).toEqual({ content: [{ type: "text", text: RUN_ENDED_TEXT }], isError: true });
    expect(bridgeAbortOf(calls[0].signal)?.kind).toBe("run-ended");
    await client.closed;
    const late = new Client(endpoint.address);
    await expect(late.ready).rejects.toMatchObject({ code: expect.stringMatching(/ENOENT|ECONNREFUSED/) });
    if (!isWin) expect(existsSync(dirname(endpoint.address))).toBe(false);
  });

  it("rejects connected when closed before anyone connected", async () => {
    const { endpoint } = await open();
    await endpoint.close();
    await expect(endpoint.connected).rejects.toThrow(/closed/);
  });

  it.skipIf(isWin)("puts the POSIX socket in a private directory", async () => {
    const { endpoint } = await open();
    expect(statSync(dirname(endpoint.address)).mode & 0o777).toBe(0o700);
    expect(statSync(endpoint.address).mode & 0o777).toBe(0o600);
  });
});

describe("runtime", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("reports runtime_missing until node, server.js and protocol.js all exist", () => {
    dir = mkdtempSync(join(tmpdir(), "smcli-runtime-"));
    const node = join(dir, isWin ? "node.exe" : "node");
    const script = join(dir, "cli-bridge", "server.js");
    configureCliBridge({ nodePath: null, scriptPath: script });
    expect(bridgeRuntimeProblem()).toBe("runtime_missing");
    expect(() => bridgeCommand()).toThrow();
    configureCliBridge({ nodePath: "node", scriptPath: script });
    expect(bridgeRuntimeProblem()).toBe("runtime_missing");
    configureCliBridge({ nodePath: node, scriptPath: script });
    expect(bridgeRuntimeProblem()).toBe("runtime_missing");
    writeFileSync(node, "");
    expect(bridgeRuntimeProblem()).toBe("runtime_missing");
    mkdirSync(join(dir, "cli-bridge"));
    writeFileSync(script, "");
    expect(bridgeRuntimeProblem()).toBe("runtime_missing");
    writeFileSync(join(dir, "cli-bridge", "protocol.js"), "");
    expect(bridgeRuntimeProblem()).toBeNull();
    expect(bridgeCommand()).toEqual({ command: node, args: [script] });
  });
});
