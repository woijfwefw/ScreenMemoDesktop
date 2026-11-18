/**
 * cliEvents.ts：CLI 输出行 → 事件、Codex 的 JSON-RPC 路由、启动参数 / 环境 / 线程配置。
 * 夹具（__fixtures__/cli-tools/）是从 codex-cli 0.167.2、claude 2.1.198 的实测日志裁出来的（base64 换成 1×1 PNG、本机路径换掉）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerCodexRequest,
  ClaudeChatParser,
  claudeChatArgv,
  claudeInitStatus,
  claudeMcpConfig,
  claudeResultError,
  claudeSpawnEnv,
  claudeToolArgv,
  CODEX_DISABLE_FEATURES,
  CodexChatParser,
  codexConfigInfo,
  codexDisableFlags,
  codexSpawnEnv,
  codexThreadConfig,
  parseFeatureList,
  pickServerName,
  routeCodexLine,
  type CliEvent,
} from "./cliEvents.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "cli-tools");
const lines = (name: string) => readFileSync(join(fixtures, name), "utf8").split(/\r?\n/).filter(Boolean);

afterEach(() => vi.restoreAllMocks());

/* ---------------- Codex ---------------- */

/** 按 cli.ts 的方式把一份 Codex 输出喂给解析器：先按 method 分路，通知交给 parser */
function runCodex(name: string, serverName: string, patch?: (value: any) => void) {
  const parser = new CodexChatParser();
  parser.serverName = serverName;
  const events: CliEvent[] = [];
  const startup: string[] = [];
  const requests: { id: unknown; method: string }[] = [];
  let completed = false;
  for (const line of lines(name)) {
    const value = JSON.parse(line);
    patch?.(value);
    const route = routeCodexLine(value);
    if (route.kind === "request") requests.push({ id: route.id, method: route.method });
    if (route.kind !== "notification") continue;
    const step = parser.notification(route.method, route.params);
    events.push(...step.events);
    if (step.startup) startup.push(step.startup.status);
    if (step.completed) completed = true;
  }
  return { parser, events, startup, requests, completed };
}

describe("Codex：一轮带 MCP 工具的输出（实测 s6 + s7 的失败调用）", () => {
  const COMMENTARY = "msg_06aa8689714116a2016afaea1db07887d0af576c9acd4c899c";
  const FINAL = "msg_06aa8689714116a2016afaea2679f487d0a8e3ef006b80bf85";

  it("我们的服务 starting → ready；别人的名字不算", () => {
    expect(runCodex("codex-mcp-turn.jsonl", "smemo_probe").startup).toEqual(["starting", "ready"]);
    expect(runCodex("codex-mcp-turn.jsonl", "screenmemo_local").startup).toEqual([]);
  });

  it("commentary 当推理（id = itemId），final_answer 才是回答；回答里没有 commentary", () => {
    const { events, parser, completed } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const reasoning = events.filter((e): e is Extract<CliEvent, { type: "reasoning" }> => e.type === "reasoning");
    const deltas = events.filter((e): e is Extract<CliEvent, { type: "delta" }> => e.type === "delta");
    expect(new Set(reasoning.map((e) => e.id))).toEqual(new Set([COMMENTARY]));
    expect(reasoning.map((e) => e.text).join("")).toBe("I’ll look up “test”, then retrieve frame 42 and inspect its colors.\n");
    expect(new Set(deltas.map((e) => e.id))).toEqual(new Set([FINAL]));
    expect(deltas.map((e) => e.text).join("")).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(deltas.some((e) => e.text.includes("look up"))).toBe(false);
    expect(parser.answer).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(parser.answerId).toBe(FINAL);
    expect(parser.streamed).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(parser.usageTotal).toMatchObject({ inputTokens: 79989, outputTokens: 185, cacheReadTokens: 71552 });
    expect(completed).toBe(true);
  });

  it("CLI 先放弃的调用（超时 failed）→ tool-cancel cli-failed，带原因", () => {
    const { events } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const cancels = events.filter((e) => e.type === "tool-cancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ type: "tool-cancel", callId: "exec-31a1520d-6a9a-4158-ad2a-1a0166370182", reason: "cli-failed" });
    expect((cancels[0] as any).message).toContain("timed out awaiting tools/call");
  });

  it("回显结果的 mcpToolCall：不出事件，连 item.result 都不读", () => {
    let touched = 0;
    const { events } = runCodex("codex-mcp-turn.jsonl", "smemo_probe", (value) => {
      const item = value.params?.item;
      if (value.method === "item/completed" && item?.type === "mcpToolCall") {
        const original = item.result;
        Object.defineProperty(item, "result", { enumerable: true, get: () => ((touched += 1), original) });
      }
    });
    expect(touched).toBe(0);
    expect(events.some((e) => JSON.stringify(e).includes("iVBORw0KGgo"))).toBe(false);
    expect(events.filter((e) => e.type === "tool-cancel")).toHaveLength(1);
  });

  it("夹具里 id 0 的 item/tool/call 是服务端请求，不是对我们请求的答复", () => {
    const { requests } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    expect(requests).toEqual([{ id: 0, method: "item/tool/call" }]);
  });

  it("锁定之外的条目（读文件、跑命令、别的 MCP 服务）报出类型", () => {
    const parser = new CodexChatParser();
    parser.serverName = "screenmemo_local";
    expect(parser.notification("item/started", { item: { type: "commandExecution", id: "c1", command: "type screenmemo.db" } }).leak).toBe("commandExecution");
    expect(parser.notification("item/started", { item: { type: "mcpToolCall", id: "c2", server: "dida365" } }).leak).toBe("mcpToolCall");
    expect(parser.notification("item/started", { item: { type: "mcpToolCall", id: "c3", server: "screenmemo_local" } }).leak).toBeUndefined();
    expect(parser.notification("item/started", { item: { type: "webSearch", id: "w1" } }).leak).toBe("webSearch");
    expect(parser.notification("item/started", { item: { type: "imageView", id: "v1", path: "C:/data/frames/1.jpg" } }).leak).toBe("imageView");
    // 结构化调用 / 不带工具的一轮（没有我们的服务）：任何 MCP 调用都是漏了
    const plain = new CodexChatParser({ structured: true });
    expect(plain.notification("item/started", { item: { type: "mcpToolCall", id: "c4", server: "screenmemo_local" } }).leak).toBe("mcpToolCall");
  });

  it("没有 itemId 的增量（旧格式）当回答、不带 id；轮次失败 / 中断 / 不再重试的错误", () => {
    const parser = new CodexChatParser();
    expect(parser.notification("item/agentMessage/delta", { delta: "hi" }).events).toEqual([{ type: "delta", text: "hi" }]);
    expect(parser.notification("error", { error: { message: "retrying" }, willRetry: true }).fail).toBeUndefined();
    expect(parser.notification("error", { error: { message: "boom" } }).fail).toBe("boom");
    expect(parser.notification("turn/failed", { error: { message: "bad" } }).fail).toBe("bad");
    expect(parser.notification("turn/completed", { turn: { status: "interrupted" } }).fail).toBe("已取消");
    expect(new CodexChatParser({ structured: true }).notification("turn/completed", { turn: { status: "inProgress" } }).fail).toBe("Codex 生成失败");
    expect(parser.notification("turn/completed", { turn: { status: "completed" } }).completed).toBe(true);
  });

  it("startupStatus failed 带原因", () => {
    const parser = new CodexChatParser();
    parser.serverName = "screenmemo_local";
    expect(parser.notification("mcpServer/startupStatus/updated", { name: "screenmemo_local", status: "failed", error: "spawn ENOENT" }).startup)
      .toEqual({ status: "failed", message: "spawn ENOENT" });
  });
});

describe("Codex：JSON-RPC 路由和服务端请求的答复", () => {
  it("带 method 又带 id 的是请求（哪怕 id 撞上我们的 1）；只带 id 的是答复；只带 method 的是通知", () => {
    expect(routeCodexLine({ method: "item/tool/call", id: 1, params: { tool: "x" } })).toEqual({ kind: "request", id: 1, method: "item/tool/call", params: { tool: "x" } });
    expect(routeCodexLine({ id: 1, result: { ok: 1 } })).toEqual({ kind: "response", id: 1, result: { ok: 1 }, error: undefined });
    expect(routeCodexLine({ id: 3, error: { code: -32600, message: "failed to load configuration" } })).toMatchObject({ kind: "response", id: 3, error: "failed to load configuration" });
    expect(routeCodexLine({ id: 2, error: "plain" })).toMatchObject({ error: "plain" });
    expect(routeCodexLine({ method: "turn/started", params: {} })).toEqual({ kind: "notification", method: "turn/started", params: {} });
    expect(routeCodexLine([1])).toEqual({ kind: "other" });
    expect(routeCodexLine(null)).toEqual({ kind: "other" });
  });

  it("dynamic 工具调用回 -32601；elicitation、批准一律拒绝；不认识的回 -32601", () => {
    expect(answerCodexRequest("item/tool/call")).toEqual({ error: { code: -32601, message: "ScreenMemo registers no dynamic tools" } });
    expect(answerCodexRequest("mcpServer/elicitation/request")).toEqual({ result: { action: "decline", content: null, _meta: null } });
    expect(answerCodexRequest("item/commandExecution/requestApproval")).toEqual({ result: { decision: "decline" } });
    expect(answerCodexRequest("item/fileChange/requestApproval")).toEqual({ result: { decision: "decline" } });
    expect(answerCodexRequest("item/permissions/requestApproval")).toEqual({ result: { permissions: {}, scope: "turn" } });
    expect(answerCodexRequest("execCommandApproval")).toMatchObject({ result: { decision: { denied: {} } } });
    for (const method of ["item/tool/requestUserInput", "currentTime/read", "attestation/generate", "account/chatgptAuthTokens/refresh"]) {
      expect(answerCodexRequest(method)).toEqual({ error: { code: -32601, message: "unsupported" } });
    }
  });
});

describe("Codex：线程配置、服务名、功能清单、环境", () => {
  const configResult = {
    config: {
      model: "x",
      web_search: null,
      tool_output_token_limit: null,
      mcp_servers: { screenmemo: { url: "http://x", enabled: false }, other: { command: "y" }, "dotted.name": { command: "z" } },
    },
    origins: {},
  };

  it("config/read：用户配的服务名、认识的键；格式不对就当没有", () => {
    const info = codexConfigInfo(configResult);
    expect(info.servers).toEqual(["screenmemo", "other", "dotted.name"]);
    expect(info.keys.has("web_search")).toBe(true);
    expect(codexConfigInfo({})).toEqual({ servers: [], keys: new Set() });
    expect(codexConfigInfo({ config: { mcp_servers: [1] } }).servers).toEqual([]);
    expect(codexConfigInfo(null).servers).toEqual([]);
  });

  it("服务名：用户已有 screenmemo（url 型）时用 screenmemo_local；被占了就 _2、_3", () => {
    expect(pickServerName(["screenmemo", "other"])).toBe("screenmemo_local");
    expect(pickServerName(["screenmemo_local"])).toBe("screenmemo_local_2");
    expect(pickServerName(["screenmemo_local", "screenmemo_local_2"])).toBe("screenmemo_local_3");
  });

  it("用户的每台服务都 {enabled:false}，我们的令牌只按名字转发；关联网搜索、放宽结果上限", () => {
    const info = codexConfigInfo(configResult);
    const ours = { name: pickServerName(info.servers), command: "C:\\Program Files\\node.exe", args: ["C:\\app dir\\server.js"], toolTimeoutMs: 280_000 };
    const config = codexThreadConfig({ userServers: info.servers, ours, knownKeys: info.keys }) as any;
    expect(config.mcp_servers.screenmemo).toEqual({ enabled: false });
    expect(config.mcp_servers.other).toEqual({ enabled: false });
    // 带点的名字是嵌套对象里的一个键，不是路径
    expect(config.mcp_servers["dotted.name"]).toEqual({ enabled: false });
    expect(config.mcp_servers.screenmemo_local).toEqual({
      command: "C:\\Program Files\\node.exe",
      args: ["C:\\app dir\\server.js"],
      env: { SCREENMEMO_BRIDGE_CLIENT: "codex" },
      env_vars: ["SCREENMEMO_BRIDGE", "SCREENMEMO_BRIDGE_TOKEN"],
      startup_timeout_sec: 20,
      tool_timeout_sec: 310,
      enabled: true,
    });
    expect(config.web_search).toBe("disabled");
    expect(config.tool_output_token_limit).toBe(60_000);
  });

  it("这一轮有不是只读的工具：我们的服务 default_tools_approval_mode approve（不然 approvalPolicy never 下 Codex 直接拒掉）；只读的一轮不加", () => {
    const ours = { name: "screenmemo_local", command: "node", args: ["server.js"], toolTimeoutMs: 280_000 };
    const withAction = codexThreadConfig({ userServers: ["other"], ours: { ...ours, actionTools: true }, knownKeys: new Set() }) as any;
    expect(withAction.mcp_servers.screenmemo_local.default_tools_approval_mode).toBe("approve");
    // 只放行我们这一台，用户的服务照样关着
    expect(withAction.mcp_servers.other).toEqual({ enabled: false });
    const readOnly = codexThreadConfig({ userServers: [], ours: { ...ours, actionTools: false }, knownKeys: new Set() }) as any;
    expect(Object.hasOwn(readOnly.mcp_servers.screenmemo_local, "default_tools_approval_mode")).toBe(false);
  });

  it("不带工具（结构化、对话压缩）：只关用户的服务；Codex 不认识的键不加；没有服务时不写 mcp_servers", () => {
    const config = codexThreadConfig({ userServers: ["a"], knownKeys: new Set() }) as any;
    expect(config).toEqual({ mcp_servers: { a: { enabled: false } } });
    expect(codexThreadConfig({ userServers: [], knownKeys: new Set(["web_search"]) })).toEqual({ web_search: "disabled" });
    const proto = codexThreadConfig({ userServers: ["__proto__"], knownKeys: new Set() }) as any;
    expect(Object.hasOwn(proto.mcp_servers, "__proto__")).toBe(true);
    expect(JSON.stringify(proto)).toBe('{"mcp_servers":{"__proto__":{"enabled":false}}}');
  });

  const FEATURES = [
    "Active code page: 65001",
    "apps                                     stable             true",
    "browser_use                              stable             true",
    "computer_use                             stable             true",
    "goals                                    stable             true",
    "guardianv2.thread_context                removed            false",
    "hooks                                    stable             true",
    "image_generation                         stable             true",
    "memories                                 removed            false",
    "multi_agent                              stable             true",
    "plugins                                  stable             true",
    "shell_tool                               stable             true",
    "skill_search                             stable             true",
    "tool_suggest                             stable             true",
    "unified_exec                             stable             true",
    "view_image                               stable             true",
    "code_mode                                under development  false",
  ].join("\r\n");

  it("features list：名字、阶段（可带空格）、开关；对不上的行跳过", () => {
    const features = parseFeatureList(FEATURES);
    expect(features.get("code_mode")).toEqual({ stage: "under development", enabled: false });
    expect(features.get("guardianv2.thread_context")).toEqual({ stage: "removed", enabled: false });
    expect(features.has("Active")).toBe(false);
  });

  it("--disable 只传清单里有、没被移除的；拿不到清单时只传一直都有的六个", () => {
    const flags = codexDisableFlags(parseFeatureList(FEATURES));
    const names = flags.filter((_, i) => i % 2 === 1);
    expect(flags.filter((_, i) => i % 2 === 0).every((f) => f === "--disable")).toBe(true);
    expect(names).toEqual(expect.arrayContaining(["plugins", "apps", "hooks", "shell_tool", "unified_exec", "view_image", "image_generation", "goals", "skill_search", "tool_suggest"]));
    expect(names).not.toContain("memories");
    expect(names).not.toContain("sleep_tool");
    expect(codexDisableFlags(null)).toEqual(CODEX_DISABLE_FEATURES.flatMap((name) => ["--disable", name]));
  });

  it("app-server 的环境：继承来的桥接变量去掉，带工具时给这一轮的", () => {
    const base = { PATH: "p", SCREENMEMO_BRIDGE: "old", SCREENMEMO_BRIDGE_TOKEN: "old-token", OTHER: "1" };
    expect(codexSpawnEnv(base, { path: "q" })).toEqual({ PATH: "q", OTHER: "1" });
    expect(codexSpawnEnv(base, { bridgeEnv: { SCREENMEMO_BRIDGE: "a", SCREENMEMO_BRIDGE_TOKEN: "t" } })).toEqual({ PATH: "p", OTHER: "1", SCREENMEMO_BRIDGE: "a", SCREENMEMO_BRIDGE_TOKEN: "t" });
  });
});

/* ---------------- Claude Code ---------------- */

function runClaude(name: string, tools = true) {
  const parser = new ClaudeChatParser({ tools });
  const events: CliEvent[] = [];
  const inits: unknown[] = [];
  for (const line of lines(name)) {
    const step = parser.push(line);
    events.push(...step.events);
    if (step.init) inits.push(step.init);
  }
  return { parser, events, inits };
}

describe("Claude Code：stream-json → 事件", () => {
  it("A（实测 connected）：init 报工具就绪；工具前后的文字是两段（c1 / c2）；tool_use 和 assistant 行不出事件", () => {
    const { events: all, inits, parser } = runClaude("claude-A-connected.jsonl");
    // 每次请求的输入（requests）另有测试，这里只看文字和状态
    const events = all.filter((e) => e.type !== "requests");
    expect(inits).toEqual([{ ok: true }]);
    expect(events[0]).toEqual({ type: "tools", state: "ready" });
    expect(events.slice(1)).toEqual([
      { type: "delta", id: "c1", text: "Searching." },
      { type: "delta", id: "c2", text: "MOCK-FINAL: frames 42 and 43 found; image received." },
    ]);
    expect(parser.sawResult).toBe(true);
    expect(parser.error).toBeUndefined();
    expect(parser.usage).toMatchObject({ outputTokens: 51, costKind: "reported" });
  });

  it("报出输出里 tool_use 块的 id（cli.ts 等它出现再把工具桥的调用交给界面）", () => {
    const parser = new ClaudeChatParser({ tools: true });
    const ids = lines("claude-A-connected.jsonl").flatMap((line) => parser.push(line).toolUses ?? []);
    // 每个调用块在 content_block_start 和 assistant 行里各出现一次
    expect([...new Set(ids)]).toEqual(["toolu_probe_lookup_01", "toolu_probe_image_02"]);
    const codex = new CodexChatParser();
    codex.serverName = "smemo_probe";
    const codexIds = lines("codex-mcp-turn.jsonl").flatMap((line) => {
      const route = routeCodexLine(JSON.parse(line));
      return route.kind === "notification" ? codex.notification(route.method, route.params).toolUses ?? [] : [];
    });
    expect(codexIds).toEqual(["exec-34ed7683-84b1-44db-8a87-edef3e603e70", "exec-95d1bc2c-a929-41ea-b97d-66e3205d79a5"]);
  });

  it("user 行（带两遍 base64 的工具结果回显）不做 JSON.parse", () => {
    const parse = vi.spyOn(JSON, "parse");
    runClaude("claude-A-connected.jsonl");
    expect(lines("claude-A-connected.jsonl").filter((line) => line.startsWith('{"type":"user"'))).toHaveLength(2);
    expect(parse.mock.calls.some(([text]) => typeof text === "string" && text.startsWith('{"type":"user"'))).toBe(false);
    expect(parse.mock.calls.length).toBeGreaterThan(20);
  });

  it("init 里 pending（实测：没登录的真 CLI，等不到服务）→ 启动超时；没有工具就绪事件", () => {
    const { events, inits } = runClaude("claude-real-pending.jsonl");
    expect(inits).toEqual([{ ok: false, reason: "mcp_start_timeout", message: "pending" }]);
    expect(events.some((e) => e.type === "tools")).toBe(false);
  });

  it("F：另一台服务坏了不影响我们的；我们的 failed / 缺席 / connected 但没有工具 → 启动失败", () => {
    expect(runClaude("claude-F-broken.jsonl").inits).toEqual([{ ok: true }]);
    expect(claudeInitStatus({ mcp_servers: [{ name: "screenmemo", status: "failed" }], tools: [] })).toEqual({ ok: false, reason: "mcp_start_failed", message: "failed" });
    expect(claudeInitStatus({ mcp_servers: [], tools: [] })).toEqual({ ok: false, reason: "mcp_start_failed", message: "absent" });
    expect(claudeInitStatus({ mcp_servers: [{ name: "screenmemo", status: "connected" }], tools: ["Read"] })).toMatchObject({ ok: false, reason: "mcp_start_failed" });
  });

  it("G：error_max_turns → max_turns 代码", () => {
    const { parser } = runClaude("claude-G-maxturns.jsonl");
    expect(parser.errorCode).toBe("max_turns");
    expect(parser.error).toBe("CLI 轮次用尽（图片较多时可调大轮次上限）");
  });

  it("B：用户的权限规则拦下了我们的工具 → 记个数，回答照常", () => {
    const { parser, events } = runClaude("claude-B-denials.jsonl");
    expect(parser.deniedCalls).toBe(2);
    expect(parser.error).toBeUndefined();
    // 没有逐字增量（这份输出没开 --include-partial-messages）：每条 assistant 文字一段
    expect(events.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["m:msg_probe_2:1", "Searching."],
      ["m:msg_probe_4:2", "MOCK-FINAL: frames 42 and 43 found; image received."],
    ]);
  });

  /** 一串行喂给带工具的解析器，收齐事件 */
  const feed = (rows: unknown[]) => {
    const parser = new ClaudeChatParser({ tools: true });
    return rows.flatMap((row) => parser.push(JSON.stringify(row)).events);
  };
  const INIT = { type: "system", subtype: "init", tools: ["mcp__screenmemo__search_segments"], mcp_servers: [{ name: "screenmemo", status: "connected" }] };
  const stream = (event: unknown) => ({ type: "stream_event", event });
  const toolUse = { type: "tool_use", id: "toolu_1", name: "mcp__screenmemo__search_segments", input: {} };

  it("工具之后那次请求改用了非流式（只有 assistant 行、没有增量）：它的文字照样出，是新的一段", () => {
    const events = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先查一下。" } }),
      { type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "我先查一下。" }] } },
      stream({ type: "content_block_start", index: 1, content_block: toolUse }),
      { type: "assistant", message: { id: "msg_1", content: [toolUse] } },
      // Claude Code 流式失败、这一次改用非流式：msg_2 只有 assistant 行
      { type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "最终回答：你昨天在写报告。" }] } },
      { type: "result", subtype: "success", is_error: false, result: "最终回答：你昨天在写报告。" },
    ]);
    expect(events.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["c1", "我先查一下。"],
      ["m:msg_2:1", "最终回答：你昨天在写报告。"],
    ]);
  });

  it("调用了工具、之后一个字都没收到（最终回答那次请求的文字没出来）：用 result 兜底；流式出过的不重复", () => {
    const missing = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先查一下。" } }),
      stream({ type: "content_block_start", index: 1, content_block: toolUse }),
      { type: "result", subtype: "success", is_error: false, result: "最终回答：在写报告。" },
    ]);
    expect(missing.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["c1", "我先查一下。"],
      ["r", "最终回答：在写报告。"],
    ]);
    // 最终回答流式出过：result 不再出一遍
    const streamed = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: toolUse }),
      stream({ type: "message_start", message: { id: "msg_2" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "答案" } }),
      { type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "答案" }] } },
      { type: "result", subtype: "success", is_error: false, result: "答案" },
    ]);
    expect(streamed.filter((e) => e.type === "delta").map((e: any) => e.text)).toEqual(["答案"]);
  });

  it("未登录 → not_logged_in；其它失败原样", () => {
    expect(claudeResultError({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" })).toMatchObject({ code: "not_logged_in" });
    expect(claudeResultError({ type: "result", subtype: "error_during_execution", is_error: true })).toEqual({ message: "CLI 返回失败（error_during_execution）" });
    expect(claudeResultError({ type: "result", subtype: "success", is_error: false, result: "ok" })).toBeUndefined();
  });

  it("不带工具：和以前一样——文字不分段、不是 JSON 的行原样当文字、init 不判定、没有增量时用 result", () => {
    const parser = new ClaudeChatParser({ tools: false });
    expect(parser.push('{"type":"system","subtype":"init","mcp_servers":[]}')).toEqual({ events: [] });
    expect(parser.push("plain text")).toEqual({ events: [{ type: "delta", text: "plain text\n" }] });
    expect(parser.push('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}').events).toEqual([{ type: "delta", text: "x" }]);
    const quiet = new ClaudeChatParser({ tools: false });
    expect(quiet.push('{"type":"result","subtype":"success","is_error":false,"result":"only result"}').events).toEqual([{ type: "delta", text: "only result" }]);
    // 带工具时不是 JSON 的行丢掉（不能在工具就绪之前冒出文字）
    expect(new ClaudeChatParser({ tools: true }).push("Active code page: 65001")).toEqual({ events: [] });
  });
});

describe("每次模型请求的输入（requests 事件，「模型上下文」用）", () => {
  const requestEvents = (events: CliEvent[]) =>
    events.filter((e): e is Extract<CliEvent, { type: "requests" }> => e.type === "requests").map((e) => e.stats);

  it("Codex：每条 tokenUsage 通知一个 requests 事件（累计值）：次数 1→4、第一次和最近一次的输入、modelContextWindow", () => {
    const { events, parser } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const stats = requestEvents(events);
    expect(stats.map((s) => s.count)).toEqual([1, 2, 3, 4]);
    expect(stats.at(-1)).toEqual({ count: 4, firstInput: 19729, lastInput: 20187, contextWindow: 828400 });
    expect(stats[0]).toEqual({ count: 1, firstInput: 19729, lastInput: 19729, contextWindow: 828400 });
    expect(parser.requests).toEqual(stats.at(-1));
    // 用量（费用管线）照旧：合计、最近一次
    expect(parser.usageTotal).toMatchObject({ inputTokens: 79989 });
  });

  it("Codex：没有 last.inputTokens 也没有窗口的通知不出事件；只有窗口的只更新窗口", () => {
    const parser = new CodexChatParser();
    expect(parser.notification("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 5 } } }).events).toEqual([]);
    expect(parser.notification("thread/tokenUsage/updated", { tokenUsage: { modelContextWindow: 1000 } }).events).toEqual([
      { type: "requests", stats: { count: 0, firstInput: null, lastInput: null, contextWindow: 1000 } },
    ]);
  });

  it("Claude（实测 A）：每个 message_start 一个 requests 事件，输入 = input + cache_creation + cache_read；result 的 modelUsage 带来窗口", () => {
    const { events } = runClaude("claude-A-connected.jsonl");
    const stats = requestEvents(events);
    expect(stats.map((s) => s.count)).toEqual([1, 2, 3, 3]);
    expect(stats.at(-1)).toEqual({ count: 3, firstInput: 321, lastInput: 321, contextWindow: 1_000_000 });
    const parser = new ClaudeChatParser({ tools: true });
    const stream = (event: unknown) => JSON.stringify({ type: "stream_event", event });
    expect(parser.push(stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000 } } })).events).toEqual([
      { type: "requests", stats: { count: 1, firstInput: 2103, lastInput: 2103, contextWindow: null } },
    ]);
    // 没带 usage 的 message_start 不算
    expect(parser.push(stream({ type: "message_start", message: { id: "m2" } })).events).toEqual([]);
  });

  it("Claude 没有 message_start（最少参数重试，没有逐字增量）：按 assistant 行的 message.usage 记，同一条消息的几行只算一次", () => {
    const parser = new ClaudeChatParser({ tools: false });
    const line = (id: string, content: unknown[]) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: 50, cache_read_input_tokens: 10 }, content } });
    const first = parser.push(line("a1", [{ type: "text", text: "先查" }])).events;
    expect(first[0]).toEqual({ type: "requests", stats: { count: 1, firstInput: 60, lastInput: 60, contextWindow: null } });
    expect(first[1]).toMatchObject({ type: "delta", text: "先查" });
    expect(parser.push(line("a1", [{ type: "tool_use", id: "t1" }])).events.filter((e) => e.type === "requests")).toEqual([]);
    expect(parser.push(line("a2", [{ type: "text", text: "答" }])).events[0]).toEqual({
      type: "requests",
      stats: { count: 2, firstInput: 60, lastInput: 60, contextWindow: null },
    });
  });

  it("出错的一轮（error_max_turns）：之前的 requests 事件照样已经发出；失败的 result 也带来窗口", () => {
    const parser = new ClaudeChatParser({ tools: true });
    const stream = (event: unknown) => JSON.stringify({ type: "stream_event", event });
    const events: CliEvent[] = [];
    events.push(...parser.push(stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 7 } } })).events);
    events.push(...parser.push(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, modelUsage: { m: { contextWindow: 200_000 } } })).events);
    expect(parser.errorCode).toBe("max_turns");
    expect(requestEvents(events)).toEqual([
      { count: 1, firstInput: 7, lastInput: 7, contextWindow: null },
      { count: 1, firstInput: 7, lastInput: 7, contextWindow: 200_000 },
    ]);
  });
});

describe("Claude Code：参数、mcp.json、环境", () => {
  /** 可变参数（--tools / --mcp-config / --allowedTools）后面紧跟的必须是另一个参数 */
  const variadicFollowedByFlag = (argv: string[]) =>
    ["--tools", "--mcp-config", "--allowedTools"].every((flag) => {
      const i = argv.indexOf(flag);
      return i < 0 || (argv[i + 2] ?? "--end").startsWith("--");
    });

  it("带工具：§2.2 的全部参数；MCP 配置是文件，不内联 JSON，没有 -c", () => {
    const argv = claudeToolArgv({ mcpConfigPath: "C:\\数据 dir\\runs\\r1\\mcp.json", systemPromptFile: "C:\\数据 dir\\runs\\r1\\system.md", images: 2, model: " m1 ", effort: "high" });
    expect(argv).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--no-session-persistence",
      "--permission-mode", "default",
      "--settings", '{"disableAllHooks":true}',
      "--tools", "Read",
      "--strict-mcp-config",
      "--mcp-config", "C:\\数据 dir\\runs\\r1\\mcp.json",
      "--allowedTools", "mcp__screenmemo",
      "--system-prompt-file", "C:\\数据 dir\\runs\\r1\\system.md",
      "--max-turns", "26",
      "--model", "m1",
      "--effort", "high",
    ]);
    expect(variadicFollowedByFlag(argv)).toBe(true);
    expect(argv.some((arg) => arg.includes("mcpServers"))).toBe(false);
    expect(argv).not.toContain("-c");
    const plain = claudeToolArgv({ mcpConfigPath: "x.json", images: 0 });
    expect(plain[plain.indexOf("--tools") + 1]).toBe("");
    expect(plain).not.toContain("--system-prompt-file");
    expect(plain[plain.indexOf("--max-turns") + 1]).toBe("24");
    expect(variadicFollowedByFlag(plain)).toBe(true);
  });

  it("不带工具：同样的锁定，空的 MCP 配置也是文件；最少参数只留必需的", () => {
    const full = claudeChatArgv({ minimal: false, images: 0, mcpConfigPath: "e.json", model: "", effort: "" });
    expect(full).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence", "--permission-mode", "default", "--settings", '{"disableAllHooks":true}', "--tools", "", "--strict-mcp-config", "--mcp-config", "e.json", "--max-turns", "2"]);
    expect(claudeChatArgv({ minimal: true, images: 1, mcpConfigPath: "e.json" })).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--tools", "Read", "--strict-mcp-config", "--mcp-config", "e.json"]);
    expect(variadicFollowedByFlag(full)).toBe(true);
  });

  it("mcp.json：只有 screenmemo（stdio、alwaysLoad），没有令牌和端点地址", () => {
    const text = claudeMcpConfig("C:\\node.exe", ["C:\\a b\\server.js"]);
    expect(JSON.parse(text)).toEqual({
      mcpServers: { screenmemo: { type: "stdio", command: "C:\\node.exe", args: ["C:\\a b\\server.js"], env: { SCREENMEMO_BRIDGE_CLIENT: "claude" }, alwaysLoad: true } },
    });
    expect(text).not.toMatch(/TOKEN|pipe/i);
  });

  it("环境：会话标记总是去掉；从 Claude Code 会话里启动时，会话专用的变量和宿主的代理地址也去掉，用户配置留着", () => {
    const fromSession = claudeSpawnEnv({
      PATH: "p",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CODE_SIMPLE: "1",
      CLAUDE_CODE_MESSAGING_TOKEN: "m",
      CLAUDE_AGENT_SDK_VERSION: "1",
      CLAUDE_PID: "2",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9/host-proxy",
      ANTHROPIC_API_KEY: "k",
      CLAUDE_CONFIG_DIR: "c",
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      MCP_SERVER_CONNECTION_BATCH_SIZE: "3",
      SCREENMEMO_BRIDGE_TOKEN: "inherited",
    });
    expect(fromSession).toEqual({ PATH: "p", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "c", CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe" });
    const normal = claudeSpawnEnv({ PATH: "p", ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_PROJECT_DIR: "x" }, { path: "q" });
    expect(normal).toEqual({ PATH: "q", ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_BEDROCK: "1" });
  });

  it("带工具时加上 MCP 同步连接、超时、不延迟加载工具、结果上限和这一轮的端点", () => {
    const env = claudeSpawnEnv({ PATH: "p" }, { bridgeEnv: { SCREENMEMO_BRIDGE: "\\\\.\\pipe\\x", SCREENMEMO_BRIDGE_TOKEN: "t" }, toolTimeoutMs: 280_000 });
    expect(env).toEqual({
      PATH: "p",
      MCP_CONNECTION_NONBLOCKING: "0",
      MCP_CONNECT_TIMEOUT_MS: "20000",
      MCP_TIMEOUT: "20000",
      MCP_TOOL_TIMEOUT: "310000",
      ENABLE_TOOL_SEARCH: "false",
      MAX_MCP_OUTPUT_TOKENS: "60000",
      SCREENMEMO_BRIDGE: "\\\\.\\pipe\\x",
      SCREENMEMO_BRIDGE_TOKEN: "t",
    });
  });
});
