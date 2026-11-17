/**
 * protocol.ts：纯逻辑（MCP 会话、分行、结果清理、工具清单），不开管道、不起进程。
 * initialize 的参数照抄自 Codex 0.167.2 / Claude Code 2.1.198 的实测日志。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CALL_BUDGET_TEXT,
  DEFAULT_MCP_PROTOCOL,
  errorResult,
  INVALID_RESULT_TEXT,
  LineReader,
  MAX_RESULT_SIZE_CHARS,
  McpSession,
  negotiateProtocolVersion,
  parseBridgeAddress,
  RESULT_LIMITS,
  RUN_ENDED_TEXT,
  sanitizeToolResult,
  toMcpToolEntry,
  WELCOME_TIMEOUT_MS,
  type CliToolSpec,
  type McpToolEntry,
  type ScriptToHost,
} from "./protocol.js";

const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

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

const spec = (name: string, readOnly = true, extra: Partial<CliToolSpec> = {}): CliToolSpec => ({
  name,
  description: `${name} description`,
  inputSchema: {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
  readOnly,
  timeoutMs: 120_000,
  ...extra,
});

function session(options: { welcomeTimeoutMs?: number } = {}) {
  const sent: Record<string, unknown>[] = [];
  const frames: ScriptToHost[] = [];
  const mcp = new McpSession({ send: (m) => sent.push(m), toHost: (f) => frames.push(f), version: "1.2.3", ...options });
  const welcome = (tools: McpToolEntry[] = [toMcpToolEntry(spec("search_segments")), toMcpToolEntry(spec("get_images"))]) =>
    mcp.hostFrame({ t: "welcome", v: 1, server: { name: "screenmemo", version: "1.2.3" }, tools });
  return { mcp, sent, frames, welcome };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("initialize", () => {
  it("echoes Codex's and Claude Code's protocol versions and answers before welcome", () => {
    for (const [message, version] of [[CODEX_INITIALIZE, "2025-06-18"], [CLAUDE_INITIALIZE, "2025-11-25"]] as const) {
      const { mcp, sent, frames } = session();
      mcp.handle(message);
      expect(mcp.welcomed).toBe(false);
      expect(frames).toEqual([]);
      expect(sent).toEqual([{
        jsonrpc: "2.0",
        id: 0,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "screenmemo", title: "ScreenMemo", version: "1.2.3" },
        },
      }]);
      // 不回 instructions：完整说明走系统提示
      expect(JSON.stringify(sent[0])).not.toContain("instructions");
    }
  });

  it("falls back to 2025-06-18 for an unknown or missing version", () => {
    expect(negotiateProtocolVersion("2099-01-01")).toBe(DEFAULT_MCP_PROTOCOL);
    expect(negotiateProtocolVersion(undefined)).toBe("2025-06-18");
    expect(negotiateProtocolVersion("2025-03-26")).toBe("2025-03-26");
    expect(negotiateProtocolVersion("2024-11-05")).toBe("2024-11-05");
    const { mcp, sent } = session();
    mcp.handle({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "1999-12-31" } });
    expect((sent[0].result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
  });
});

describe("tools/list", () => {
  it("waits for welcome, then returns annotations and _meta without $schema / outputSchema", () => {
    const { mcp, sent, welcome } = session();
    mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { progressToken: 0 } } });
    expect(sent).toEqual([]);
    welcome([toMcpToolEntry(spec("search_segments")), toMcpToolEntry(spec("generate_image", false))]);
    expect(sent).toHaveLength(1);
    const tools = (sent[0].result as { tools: Record<string, unknown>[] }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["search_segments", "generate_image"]);
    expect(tools[0]).toEqual({
      name: "search_segments",
      description: "search_segments description",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_SIZE_CHARS },
    });
    expect(tools[1].annotations).toEqual({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
    const text = JSON.stringify(sent);
    expect(text).not.toContain("$schema");
    expect(text).not.toContain("outputSchema");
    expect(text).not.toContain("structuredContent");
    // welcome 之后直接回
    mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(sent).toHaveLength(2);
  });

  it("answers -32603 when welcome does not arrive within 5 s", () => {
    vi.useFakeTimers();
    const { mcp, sent, welcome } = session();
    mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    vi.advanceTimersByTime(WELCOME_TIMEOUT_MS - 1);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "ScreenMemo bridge not connected" } }]);
    // 迟到的 welcome 不会再回一次
    welcome();
    expect(sent).toHaveLength(1);
  });

  it("answers -32603 at once when the pipe is gone before welcome", () => {
    const { mcp, sent } = session();
    mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    mcp.hostGone();
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "ScreenMemo bridge not connected" } }]);
    mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(sent[1]).toMatchObject({ id: 2, error: { code: -32603 } });
  });

  it("toMcpToolEntry adds type object when the schema lacks it", () => {
    expect(toMcpToolEntry({ ...spec("current_time"), inputSchema: { properties: {} } }).inputSchema).toEqual({ properties: {}, type: "object" });
  });
});

describe("tools/call", () => {
  it("forwards a call frame with Codex's callId and maps the result (with an image) to MCP content", () => {
    const { mcp, sent, frames, welcome } = session();
    welcome();
    mcp.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        _meta: { callId: "exec-34ed7683-84b1-44db-8a87-edef3e603e70", "x-codex-turn-metadata": { model: "m" }, progressToken: 1 },
        name: "get_images",
        arguments: { query: "test" },
      },
    });
    expect(frames).toEqual([{
      t: "call",
      id: "k1",
      name: "get_images",
      arguments: { query: "test" },
      meta: { callId: "exec-34ed7683-84b1-44db-8a87-edef3e603e70" },
    }]);
    expect(sent).toEqual([]);
    mcp.hostFrame({
      t: "result",
      id: "k1",
      result: { content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }], isError: false },
    });
    expect(sent).toEqual([{
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: "frame 42" }, { type: "image", data: PNG_1x1, mimeType: "image/png" }], isError: false },
    }]);
    // 同一个结果再来一次：丢掉
    mcp.hostFrame({ t: "result", id: "k1", result: { content: [], isError: false } });
    expect(sent).toHaveLength(1);
  });

  it("carries Claude Code's toolUseId and defaults missing arguments to {}", () => {
    const { mcp, frames, welcome } = session();
    welcome();
    mcp.handle({ method: "tools/call", params: { name: "search_segments", _meta: { "claudecode/toolUseId": "toolu_probe_lookup_01", progressToken: 2 } }, jsonrpc: "2.0", id: 2 });
    expect(frames).toEqual([{ t: "call", id: "k1", name: "search_segments", arguments: {}, meta: { toolUseId: "toolu_probe_lookup_01" } }]);
  });

  it("queues a call that arrives before welcome", () => {
    const { mcp, frames, welcome } = session();
    mcp.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search_segments", arguments: { query: "x" } } });
    expect(frames).toEqual([]);
    welcome();
    expect(frames).toHaveLength(1);
  });

  it("answers an unknown tool with isError and never asks the host", () => {
    const { mcp, sent, frames, welcome } = session();
    welcome();
    mcp.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "configure_mcp_server", arguments: {} } });
    expect(frames).toEqual([]);
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 3, result: errorResult("Unknown tool: configure_mcp_server") }]);
  });

  it("answers malformed params with -32602", () => {
    const { mcp, sent, frames, welcome } = session();
    welcome();
    mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: {} } });
    mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_segments", arguments: [1, 2] } });
    mcp.handle({ jsonrpc: "2.0", id: 3, method: "tools/call" });
    expect(frames).toEqual([]);
    expect(sent.map((m) => (m.error as { code: number }).code)).toEqual([-32602, -32602, -32602]);
  });

  it("notifications/cancelled sends a cancel frame and drops the late result", () => {
    const { mcp, sent, frames, welcome } = session();
    welcome();
    mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_segments", arguments: { query: "a" } } });
    mcp.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_segments", arguments: { query: "b" } } });
    mcp.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "MCP request cancelled by caller" } });
    expect(frames[2]).toEqual({ t: "cancel", id: "k1", reason: "MCP request cancelled by caller" });
    mcp.hostFrame({ t: "result", id: "k1", result: { content: [{ type: "text", text: "late" }], isError: false } });
    expect(sent).toEqual([]);
    mcp.hostFrame({ t: "result", id: "k2", result: { content: [{ type: "text", text: "ok" }], isError: false } });
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "ok" }], isError: false } }]);
  });

  it("answers pending and later calls with isError after the host closed", () => {
    const { mcp, sent, frames, welcome } = session();
    welcome();
    mcp.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search_segments", arguments: { query: "a" } } });
    mcp.hostGone();
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: RUN_ENDED_TEXT }], isError: true } }]);
    mcp.handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "search_segments", arguments: { query: "b" } } });
    expect(sent[1]).toEqual({ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: RUN_ENDED_TEXT }], isError: true } });
    expect(frames).toHaveLength(1);
    // 之后到的结果丢掉
    mcp.hostFrame({ t: "result", id: "k1", result: { content: [], isError: false } });
    expect(sent).toHaveLength(2);
  });

  it("passes the host's isError through (call budget)", () => {
    const { mcp, sent, welcome } = session();
    welcome();
    mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_segments", arguments: { query: "a" } } });
    mcp.hostFrame({ t: "result", id: "k1", result: errorResult(CALL_BUDGET_TEXT) });
    expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: CALL_BUDGET_TEXT }], isError: true } });
  });
});

describe("other messages", () => {
  it("answers ping with {} and unknown methods with -32601; notifications get no reply", () => {
    const { mcp, sent } = session();
    mcp.handle({ jsonrpc: "2.0", id: 9, method: "ping" });
    mcp.handle({ jsonrpc: "2.0", id: 10, method: "resources/list" });
    mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    mcp.handle({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
    mcp.handle({ jsonrpc: "2.0", id: 11, result: {} });
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: 9, result: {} },
      { jsonrpc: "2.0", id: 10, error: { code: -32601, message: "Method not found: resources/list" } },
    ]);
  });

  it("answers invalid requests with -32600 and id null", () => {
    const { mcp, sent } = session();
    mcp.handle([1, 2]);
    mcp.handle({ jsonrpc: "2.0", id: null, method: "ping" });
    mcp.handle({ jsonrpc: "2.0", id: { x: 1 }, method: "ping" });
    expect(sent).toEqual(Array(3).fill({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }));
  });
});

describe("sanitizeToolResult", () => {
  it("keeps a valid result unchanged", () => {
    const result = { content: [{ type: "text" as const, text: "a" }, { type: "image" as const, data: PNG_1x1, mimeType: "image/jpeg" as const }], isError: false };
    expect(sanitizeToolResult(result)).toEqual(result);
    expect(sanitizeToolResult({ content: [] })).toEqual({ content: [], isError: false });
  });

  it("turns malformed results into invalid tool result", () => {
    const invalid = errorResult(INVALID_RESULT_TEXT);
    expect(sanitizeToolResult(null)).toEqual(invalid);
    expect(sanitizeToolResult({ content: "x" })).toEqual(invalid);
    expect(sanitizeToolResult({ content: [], isError: "yes" })).toEqual(invalid);
    expect(sanitizeToolResult({ content: [{ type: "text" }] })).toEqual(invalid);
    expect(sanitizeToolResult({ content: [{ type: "resource", uri: "file:///x" }] })).toEqual(invalid);
    expect(sanitizeToolResult({ content: [{ type: "image", data: PNG_1x1 }] })).toEqual(invalid);
  });

  it("caps items, text and images", () => {
    const many = sanitizeToolResult({ content: Array.from({ length: 40 }, (_, i) => ({ type: "text", text: String(i) })), isError: false });
    expect(many.content).toHaveLength(RESULT_LIMITS.items);

    const long = sanitizeToolResult({ content: [{ type: "text", text: "x".repeat(RESULT_LIMITS.textChars - 10) }, { type: "text", text: "y".repeat(100) }], isError: false });
    const texts = long.content.map((item) => (item.type === "text" ? item.text : ""));
    expect(texts[0].length + texts[1].length).toBe(RESULT_LIMITS.textChars);
    expect(texts.at(-1)).toContain("已截断");

    const images = sanitizeToolResult({
      content: [
        ...Array.from({ length: 14 }, () => ({ type: "image", data: PNG_1x1, mimeType: "image/png" })),
        { type: "image", data: PNG_1x1, mimeType: "image/gif" },
        { type: "image", data: "not base64!", mimeType: "image/png" },
        { type: "image", data: "A".repeat(RESULT_LIMITS.imageBase64 + 4), mimeType: "image/png" },
      ],
      isError: false,
    });
    expect(images.content.filter((item) => item.type === "image")).toHaveLength(RESULT_LIMITS.images);
    expect(images.content.at(-1)).toEqual({ type: "text", text: "（有 5 张图片过大、过多或格式不支持，没有附上）" });
  });

  it("keeps the total image size under the frame budget", () => {
    const big = "A".repeat(RESULT_LIMITS.imageBase64);
    const result = sanitizeToolResult({ content: Array.from({ length: 6 }, () => ({ type: "image", data: big, mimeType: "image/jpeg" })), isError: false });
    const kept = result.content.filter((item) => item.type === "image");
    expect(kept.length * RESULT_LIMITS.imageBase64).toBeLessThanOrEqual(RESULT_LIMITS.imagesBase64Total);
    expect(kept).toHaveLength(4);
  });
});

describe("LineReader", () => {
  it("splits lines across chunks, keeps multi-byte characters intact and drops \\r", () => {
    const lines: string[] = [];
    const reader = new LineReader((line) => lines.push(line), () => {});
    const bytes = Buffer.from('{"a":"截图"}\r\n\n{"b":1}\n{"c"', "utf8");
    for (let i = 0; i < bytes.length; i += 3) reader.push(bytes.subarray(i, i + 3));
    reader.push(":2}\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ a: "截图" }, { b: 1 }, { c: 2 }]);
  });

  it("drops an oversized line, reports it and keeps going", () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const reader = new LineReader((line) => lines.push(line), (bytes) => overflows.push(bytes), 16);
    reader.push("x".repeat(10));
    reader.push("y".repeat(10));
    reader.push("zzz\nok\n");
    reader.push(`${"q".repeat(20)}\nafter\n`);
    expect(lines).toEqual(["ok", "after"]);
    expect(overflows).toHaveLength(2);
  });

  it("stops after stop()", () => {
    const lines: string[] = [];
    const reader = new LineReader((line) => {
      lines.push(line);
      reader.stop();
    }, () => {});
    reader.push("a\nb\n");
    expect(lines).toEqual(["a"]);
  });
});

describe("parseBridgeAddress", () => {
  it("accepts pipes, sockets and loopback tcp only", () => {
    expect(parseBridgeAddress("\\\\.\\pipe\\screenmemo-cli-x")).toEqual({ path: "\\\\.\\pipe\\screenmemo-cli-x" });
    expect(parseBridgeAddress("/tmp/smcli-a/b.sock")).toEqual({ path: "/tmp/smcli-a/b.sock" });
    expect(parseBridgeAddress("tcp://127.0.0.1:4567")).toEqual({ host: "127.0.0.1", port: 4567 });
    expect(parseBridgeAddress("tcp://[::1]:80")).toEqual({ host: "::1", port: 80 });
    expect(parseBridgeAddress("tcp://10.0.0.2:4567")).toBeNull();
    expect(parseBridgeAddress("tcp://127.0.0.1:99999")).toBeNull();
    expect(parseBridgeAddress("")).toBeNull();
  });
});
