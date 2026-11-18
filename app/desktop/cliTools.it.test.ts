/**
 * 带工具的 CLI 轮次，从 cli_run 到工具桥再回来，不用真 CLI、不调用模型：
 * 假的 claude / codex（.cmd 包一个 node 脚本，放在带空格的目录里）按真 CLI 的做法读配置、拉起真的 server.js
 * （testing.ts 现转的），走 MCP 握手和 tools/call；渲染进程由测试里的 emit 扮演（收到 tool-call 就回 cli_tool_result）。
 * 数据目录带空格和中文；CODEX_HOME / CLAUDE_CONFIG_DIR 指向临时目录，最后检查一个字节都没变。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configureCliBridge } from "./cli-bridge/host.js";
import { transpileBridgeScript } from "./cli-bridge/testing.js";
import { __resetCliModels, __setCliLog, __setCodexReadyWait, cliCommands } from "./cli.js";
import { CODEX_CONFIG_TEXT, CODEX_LEAK_TEXT, CODEX_LOCKDOWN_TEXT } from "./cliEvents.js";
import type { CommandContext } from "./shared/commands.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, "__fixtures__");
const isWin = process.platform === "win32";
const RUN_TIMEOUT = 40_000;

let root = "";
let codexCmd = "";
let claudeCmd = "";
let codexHome = "";
let claudeHome = "";
let scriptPath = "";
let logFile = "";
let pidFile = "";
let homeSnapshot = "";
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "CODEX_HOME", "CLAUDE_CONFIG_DIR", "FAKE_CODEX_MODE", "FAKE_CODEX_MCP_SERVERS", "FAKE_CODEX_EXPECT_NAME", "FAKE_CLAUDE_MODE",
  "FAKE_LOG", "FAKE_PID_FILE", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_GIT_BASH_PATH", "SCREENMEMO_BRIDGE_TOKEN",
  "FAKE_CODEX_COUNTER", "FAKE_CODEX_FEATURES_FAIL", "FAKE_CODEX_FEATURES_FAIL_KIND", "FAKE_CODEX_FEATURES_STALE",
];

/** 渲染进程给的工具说明（configure_mcp_server 永远不该交给 CLI，主进程再挡一次） */
const TOOLS = [
  {
    name: "search_screenshots_ocr",
    description: "Search screenshot text",
    inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    readOnly: true,
    timeoutMs: 120_000,
  },
  { name: "configure_mcp_server", description: "needs approval", inputSchema: { type: "object", properties: {} }, readOnly: false, timeoutMs: 120_000 },
];
const SYSTEM = "SYSTEM-PROMPT 系统提示 & | < > ^ %PATH% !x!";
const PROMPT = "用户：我上午在看什么？";

function wrapper(dir: string, name: string, script: string): string {
  if (isWin) {
    const path = join(dir, `${name}.cmd`);
    writeFileSync(path, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return path;
  }
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return path;
}

const logLines = (): any[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const logged = <K extends string>(key: K) => logLines().find((l) => key in l)?.[key];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function dead(pid: number | undefined): Promise<boolean> {
  if (!pid) return false;
  for (let i = 0; i < 60 && alive(pid); i += 1) await sleep(100);
  return !alive(pid);
}
/** 端点已关：连不上 */
function refused(address: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(address);
    socket.once("connect", () => {
      socket.destroy();
      done(false);
    });
    socket.once("error", () => done(true));
  });
}
function snapshot(dir: string): string {
  return JSON.stringify(readdirSync(dir, { recursive: true, withFileTypes: false }).sort().map((name) => {
    const path = join(dir, String(name));
    try {
      return [name, readFileSync(path, "base64")];
    } catch {
      return [name, "dir"];
    }
  }));
}

interface RunOptions {
  /** 收到 tool-call 时怎么回：answer（默认）= 回 RESULT:<名字>；none = 不回（停止 / 刷新的测试） */
  answer?: "answer" | "none";
  onToolCall?: (event: any, requestId: string) => void;
  context?: Partial<CommandContext>;
  tools?: unknown[] | null;
}

async function run(kind: "claude" | "codex", mode: string, opts: RunOptions = {}) {
  process.env[kind === "codex" ? "FAKE_CODEX_MODE" : "FAKE_CLAUDE_MODE"] = mode;
  const requestId = `cli_t_${Math.random().toString(36).slice(2)}`;
  const events: any[] = [];
  const replies: { accepted: boolean }[] = [];
  const context: CommandContext = {
    emit(event: any) {
      events.push(event);
      if (event.type !== "tool-call") return;
      opts.onToolCall?.(event, requestId);
      if ((opts.answer ?? "answer") !== "answer") return;
      const result = { content: [{ type: "text", text: `RESULT:${event.name}` }], isError: false };
      // 别的窗口交来的结果不收；发起这一轮的那个才收；同一次调用只收一次
      replies.push(cliCommands.cli_tool_result({ requestId, callId: event.callId, result }, { emit() {}, senderId: 8 }));
      replies.push(cliCommands.cli_tool_result({ requestId, callId: event.callId, result }, { emit() {}, senderId: 7 }));
      replies.push(cliCommands.cli_tool_result({ requestId, callId: event.callId, result }, { emit() {}, senderId: 7 }));
    },
    senderId: 7,
    ...opts.context,
  };
  const args = {
    kind,
    path: kind === "codex" ? codexCmd : claudeCmd,
    prompt: PROMPT,
    model: "",
    effort: "",
    requestId,
    ...(opts.tools === null ? {} : { tools: opts.tools ?? TOOLS, system: SYSTEM }),
  };
  await cliCommands.cli_run({ args }, context);
  return { events, replies, requestId, log: logLines() };
}

const types = (events: any[]) => events.map((e) => e.type);
const answerText = (events: any[]) => events.filter((e) => e.type === "delta").map((e) => e.text).join("");
/** 这一轮所有进程（假 CLI、它拉起的 server.js）都已经不在了 */
async function treeGone(): Promise<void> {
  expect(await dead(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  const mcpPid = logged("mcpPid");
  if (mcpPid) expect(await dead(mcpPid)).toBe(true);
}
function runsLeft(): string[] {
  const dir = join(tmp.dir, "cli-sandbox", "runs");
  return existsSync(dir) ? readdirSync(dir) : [];
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sm-cli-tools-"));
  const bin = join(root, "fake cli bin");
  mkdirSync(bin, { recursive: true });
  codexCmd = wrapper(bin, "codex", join(fixtures, "fake-codex.mjs"));
  claudeCmd = wrapper(bin, "claude", join(fixtures, "fake-claude.mjs"));
  tmp.dir = join(root, "数据 dir");
  mkdirSync(tmp.dir, { recursive: true });
  codexHome = join(root, "codex home");
  claudeHome = join(root, "claude home");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.screenmemo]\nurl = "http://x"\nenabled = false\n');
  writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" }, hooks: {} }));
  homeSnapshot = snapshot(codexHome) + snapshot(claudeHome);
  scriptPath = transpileBridgeScript(join(root, "bridge build"));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  __setCliLog(() => {});
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  __setCliLog(null);
  __setCodexReadyWait(null);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await __resetCliModels();
  configureCliBridge({ nodePath: process.execPath, scriptPath });
  logFile = join(root, `log-${Math.random().toString(36).slice(2)}.jsonl`);
  pidFile = join(root, `pid-${Math.random().toString(36).slice(2)}.txt`);
  Object.assign(process.env, { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, FAKE_LOG: logFile, FAKE_PID_FILE: pidFile });
  for (const key of [
    "FAKE_CODEX_MODE", "FAKE_CODEX_MCP_SERVERS", "FAKE_CODEX_EXPECT_NAME", "FAKE_CLAUDE_MODE", "SCREENMEMO_BRIDGE_TOKEN",
    "FAKE_CODEX_FEATURES_FAIL", "FAKE_CODEX_FEATURES_FAIL_KIND", "FAKE_CODEX_FEATURES_STALE",
  ]) delete process.env[key];
  process.env.FAKE_CODEX_COUNTER = join(root, `count-${Math.random().toString(36).slice(2)}.txt`);
  // ScreenMemo 是从 Claude Code 的终端里启动的：会话标记不能带给 claude，用户自己的配置要留着
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_SESSION_ID = "outer-session";
  process.env.CLAUDE_CODE_GIT_BASH_PATH = "C:\\fake git\\bash.exe";
});

describe("Claude Code：带工具的一轮", () => {
  it("就绪 → 文字 → 工具调用 → 结果回到 CLI → 新一段回答；令牌只在环境里；收尾干净", async () => {
    const { events, replies, log } = await run("claude", "tools");
    expect(types(events)).toEqual(["tools", "delta", "tool-call", "delta", "usage", "done"]);
    expect(events[2]).toEqual({ type: "tool-call", callId: "toolu_fake_1", name: "search_screenshots_ocr", input: { query: "x" } });
    expect(events[1]).toEqual({ type: "delta", id: "c1", text: "Looking." });
    expect(events[3].id).not.toBe(events[1].id);
    expect(events[3].text).toBe("Answer: RESULT:search_screenshots_ocr");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    expect(replies.map((r) => r.accepted)).toEqual([false, true, false]);
    // 回显的 base64 不转发
    expect(JSON.stringify(events)).not.toContain("iVBORw0KGgo");
    // CLI 拿到的是清洗过的结果
    expect(logged("toolResult")).toEqual({ content: [{ type: "text", text: "RESULT:search_screenshots_ocr" }], isError: false });
    expect(logged("mcpTools")).toEqual(["search_screenshots_ocr"]);

    const argv: string[] = log.find((l) => l.argv)!.argv;
    const configPath = logged("mcpConfigPath") as string;
    expect(argv).toEqual(expect.arrayContaining(["--no-session-persistence", "--strict-mcp-config", "--include-partial-messages", "--system-prompt-file"]));
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(argv[argv.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("mcp__screenmemo");
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("24");
    expect(argv[argv.indexOf("--mcp-config") + 1]).toBe(configPath);
    expect(configPath.startsWith(join(tmp.dir, "cli-sandbox", "runs"))).toBe(true);
    // 系统提示走文件（特殊字符原样），不进 stdin
    expect(logged("systemPrompt")).toBe(SYSTEM);
    expect(logged("prompt")).toBe(PROMPT);

    const token = logged("envToken") as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(argv)).not.toContain(token);
    expect(logged("mcpConfig")).not.toContain(token);
    expect(JSON.parse(logged("mcpConfig")).mcpServers.screenmemo).toMatchObject({ type: "stdio", alwaysLoad: true, command: process.execPath });
    expect(JSON.stringify(events)).not.toContain(token);
    expect(logged("env")).toEqual({
      MCP_CONNECTION_NONBLOCKING: "0",
      ENABLE_TOOL_SEARCH: "false",
      MCP_TOOL_TIMEOUT: "150000",
      MAX_MCP_OUTPUT_TOKENS: "60000",
      CLAUDECODE: null,
      CLAUDE_CODE_SESSION_ID: null,
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\fake git\\bash.exe",
    });

    await treeGone();
    expect(existsSync(dirname(configPath))).toBe(false);
    expect(runsLeft()).toEqual([]);
    expect(await refused(logged("envBridge"))).toBe(true);
  }, RUN_TIMEOUT);

  it("工具调用比 CLI 输出里它前面的文字先到：等 tool_use 块出现再交给界面，调用之前的文字不会落到调用之后", async () => {
    const { events } = await run("claude", "tools-late");
    expect(types(events)).toEqual(["tools", "delta", "tool-call", "delta", "usage", "done"]);
    expect(events[1]).toEqual({ type: "delta", id: "c1", text: "Looking." });
    expect(events[3]).toMatchObject({ type: "delta", id: "c2", text: "Answer: RESULT:search_screenshots_ocr" });
  }, RUN_TIMEOUT);

  it("输出里一直没有这次调用的块：最多等一会儿，照样交给界面", async () => {
    const started = Date.now();
    const { events } = await run("claude", "tools-nouse");
    expect(types(events)).toEqual(["tools", "delta", "tool-call", "delta", "usage", "done"]);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, RUN_TIMEOUT);

  it("令牌不对（脚本连不上）：init 里 failed → 一个字都没出就报 bridge_unavailable / mcp_start_failed", async () => {
    const { events } = await run("claude", "tools-badtoken");
    expect(types(events)).toEqual(["error"]);
    expect(events[0]).toMatchObject({ type: "error", code: "bridge_unavailable", detail: "mcp_start_failed", message: "failed" });
    await treeGone();
    expect(runsLeft()).toEqual([]);
  }, RUN_TIMEOUT);

  it("步骤用完（error_max_turns）：已经出的文字留着，报 max_turns", async () => {
    const { events } = await run("claude", "tools-maxturns");
    expect(types(events)).toEqual(["tools", "delta", "tool-call", "error"]);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "max_turns" });
  }, RUN_TIMEOUT);

  it("不认 --system-prompt-file：去掉它、把系统提示放回 stdin 开头再跑一次", async () => {
    const { events, log } = await run("claude", "tools-nosysfile");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    const runs = log.filter((l) => l.argv);
    expect(runs).toHaveLength(2);
    expect(runs[1].argv).not.toContain("--system-prompt-file");
    expect(logged("prompt")).toBe(`${SYSTEM}\n\n${PROMPT}`);
  }, RUN_TIMEOUT);

  it("CLI 太旧（不认 --allowedTools）：工具没能启动，flags_rejected", async () => {
    const { events } = await run("claude", "tools-oldcli");
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "flags_rejected" })]);
    expect(runsLeft()).toEqual([]);
  }, RUN_TIMEOUT);

  it("工具组件缺了（node / server.js 找不到）：不起 CLI，runtime_missing", async () => {
    configureCliBridge({ nodePath: null, scriptPath });
    const { events, log } = await run("claude", "tools");
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "runtime_missing" })]);
    expect(log.filter((l) => l.argv)).toHaveLength(0);
    configureCliBridge({ nodePath: process.execPath, scriptPath: join(root, "nope", "server.js") });
    expect((await run("claude", "tools")).events[0]).toMatchObject({ code: "bridge_unavailable", detail: "runtime_missing" });
  }, RUN_TIMEOUT);

  it("工具调用还在等结果时 cli_cancel：调用被答复（run-ended）、进程树没了、端点关了", async () => {
    let cancelling: Promise<unknown> | undefined;
    const { events } = await run("claude", "tools", {
      answer: "none",
      onToolCall: (_event, requestId) => {
        cancelling = cliCommands.cli_cancel({ requestId });
      },
    });
    await cancelling;
    expect(events).toContainEqual({ type: "tool-cancel", callId: "toolu_fake_1", reason: "run-ended" });
    expect(events.at(-1)).toEqual({ type: "error", message: "已取消" });
    await treeGone();
    expect(await refused(logged("envBridge"))).toBe(true);
    expect(runsLeft()).toEqual([]);
  }, RUN_TIMEOUT);

  it("渲染进程没了（关窗 / 重新加载）：这一轮被取消，订阅也退掉", async () => {
    let gone: (() => void) | undefined;
    let unsubscribed = 0;
    const { events } = await run("claude", "tools", {
      answer: "none",
      context: {
        onSenderGone: (cb) => {
          gone = cb;
          return () => {
            unsubscribed += 1;
          };
        },
      },
      onToolCall: () => gone?.(),
    });
    expect(events.at(-1)).toEqual({ type: "error", message: "已取消" });
    expect(unsubscribed).toBe(1);
    await treeGone();
    expect(await refused(logged("envBridge"))).toBe(true);
  }, RUN_TIMEOUT);

  it("不带工具（对话压缩）：照旧的参数加上锁定；空的 MCP 配置也是文件；不带桥接变量", async () => {
    process.env.SCREENMEMO_BRIDGE_TOKEN = "inherited-should-not-pass";
    const { events, log } = await run("claude", "ok", { tools: null });
    expect(events).toEqual([{ type: "delta", text: "fake answer" }, { type: "done", ok: true }]);
    const argv: string[] = log.find((l) => l.argv)!.argv;
    expect(argv).toEqual(expect.arrayContaining(["--no-session-persistence", "--strict-mcp-config"]));
    expect(argv).not.toContain("--allowedTools");
    expect(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).toBe('{"mcpServers":{}}\n');
  }, RUN_TIMEOUT);
});

describe("Codex：带工具的一轮", () => {
  it("关掉用户的服务、挂上 screenmemo_local、等 ready 再开轮；服务端请求都答了；commentary 当推理；结果回到 CLI", async () => {
    const { events, log } = await run("codex", "tools");
    expect(types(events).filter((t) => t !== "progress" && t !== "requests")).toEqual(["tools", "reasoning", "tool-call", "delta", "delta", "usage", "done"]);
    // 每次模型请求的输入（tokenUsage.last）边跑边转给渲染进程（「模型上下文」用）；假 Codex 没报窗口
    expect(events.filter((e) => e.type === "requests")).toEqual([{ type: "requests", stats: { count: 1, firstInput: 8, lastInput: 8, contextWindow: null } }]);
    expect(events.find((e) => e.type === "reasoning")).toEqual({ type: "reasoning", id: "msg_c1", text: "Let me look." });
    expect(events.find((e) => e.type === "tool-call")).toEqual({ type: "tool-call", callId: "exec-fake-1", name: "search_screenshots_ocr", input: { query: "x" } });
    const deltas = events.filter((e) => e.type === "delta");
    expect(new Set(deltas.map((e) => e.id))).toEqual(new Set(["msg_f1"]));
    expect(answerText(events)).toBe("Answer: RESULT:search_screenshots_ocr");
    expect(answerText(events)).not.toContain("Let me look");
    expect(events.find((e) => e.type === "usage").usage).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(JSON.stringify(events)).not.toContain("iVBORw0KGgo");

    // 服务端请求（id 0 / 1，和我们的请求撞号）都答了，没有打乱这一轮
    expect(logged("elicitationReply")).toEqual({ id: 0, result: { action: "decline", content: null, _meta: null } });
    expect(logged("dynamicToolReply")).toMatchObject({ id: 1, error: { code: -32601 } });
    const methods = log.filter((l) => l.method).map((l) => l.method);
    expect(methods).toEqual(["initialize", "initialized", "config/read", "thread/start", "turn/start"]);
    // turn/start 在我们的服务 ready 之后
    const order = log.map((l) => (l.mcpTools ? "ready" : l.method === "turn/start" ? "turn" : "")).filter(Boolean);
    expect(order).toEqual(["ready", "turn"]);
    expect(logged("mcpTools")).toEqual(["search_screenshots_ocr"]);

    const thread = log.find((l) => l.method === "thread/start").params;
    expect(thread.config.mcp_servers.screenmemo).toEqual({ enabled: false });
    expect(thread.config.mcp_servers.other).toEqual({ enabled: false });
    expect(thread.config.web_search).toBe("disabled");
    expect(thread.developerInstructions).toBe(SYSTEM);
    expect(thread).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", ephemeral: true });
    const token = logged("envToken") as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(log.filter((l) => l.params || l.argv))).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(token);

    const argv: string[] = log.find((l) => l.argv).argv;
    const disabled = argv.filter((_, i) => argv[i - 1] === "--disable");
    expect(disabled).toEqual(expect.arrayContaining(["plugins", "apps", "hooks", "shell_tool", "unified_exec", "view_image", "image_generation", "goals", "skill_search", "tool_suggest"]));
    // 清单里没有的 / 已移除的不传（真 Codex 不认识的功能名会直接退出）
    expect(disabled).not.toContain("sleep_tool");
    expect(disabled).not.toContain("memories");
    expect(argv.join(" ")).not.toMatch(/(^| )-c( |$)|mcp_servers/);

    await treeGone();
    expect(await refused(logged("envBridge"))).toBe(true);
  }, RUN_TIMEOUT);

  it("服务名被用户占了：用 screenmemo_local_2", async () => {
    process.env.FAKE_CODEX_MCP_SERVERS = JSON.stringify({ screenmemo_local: { command: "old" }, "dotted.name": { url: "http://y" } });
    process.env.FAKE_CODEX_EXPECT_NAME = "screenmemo_local_2";
    const { events } = await run("codex", "tools");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    expect(answerText(events)).toContain("RESULT:search_screenshots_ocr");
  }, RUN_TIMEOUT);

  it("我们的服务报 failed：不开轮，一个字都没出就报 bridge_unavailable / mcp_start_failed", async () => {
    const { events, log } = await run("codex", "tools-fail");
    expect(events.filter((e) => e.type !== "progress")).toEqual([
      { type: "error", code: "bridge_unavailable", detail: "mcp_start_failed", message: "fake: MCP client failed to start" },
    ]);
    expect(log.some((l) => l.method === "turn/start")).toBe(false);
    await treeGone();
  }, RUN_TIMEOUT);

  it("一直等不到 ready：mcp_start_timeout，不开轮", async () => {
    __setCodexReadyWait(1_500);
    try {
      const { events, log } = await run("codex", "tools-noready");
      expect(events.filter((e) => e.type !== "progress")).toEqual([expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "mcp_start_timeout" })]);
      expect(log.some((l) => l.method === "turn/start")).toBe(false);
      await treeGone();
    } finally {
      __setCodexReadyWait(null);
    }
  }, RUN_TIMEOUT);

  it("不认 config/read（旧版）：关不掉用户的 MCP 服务——带工具时 protocol_unsupported；不带工具、结构化调用也不跑", async () => {
    const { events } = await run("codex", "noconfig");
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "protocol_unsupported" })]);
    const plain = await run("codex", "noconfig", { tools: null });
    expect(plain.events.filter((e) => e.type !== "progress")).toEqual([{ type: "error", message: CODEX_CONFIG_TEXT }]);
    expect(plain.log.some((l) => l.method === "thread/start")).toBe(false);
    process.env.FAKE_CODEX_MODE = "noconfig";
    await expect(
      cliCommands.cli_generate_json({
        args: { kind: "codex", path: codexCmd, prompt: "p", model: "", effort: "", requestId: `jn${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
      }),
    ).rejects.toThrow(CODEX_CONFIG_TEXT);
  }, RUN_TIMEOUT);

  it("功能清单两次都读不到：这一轮不跑（不只带基本的 --disable 去跑）；读不到不记，下一轮重新读、锁定照样带上", async () => {
    process.env.FAKE_CODEX_FEATURES_FAIL = "2";
    process.env.FAKE_CODEX_FEATURES_FAIL_KIND = "garbage";
    const first = await run("codex", "tools");
    expect(first.events.filter((e) => e.type !== "progress")).toEqual([
      expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "lockdown_unavailable" }),
    ]);
    // app-server 根本没起
    expect(first.log.some((l) => l.argv)).toBe(false);
    expect(first.log.filter((l) => l.features)).toHaveLength(2);

    const second = await run("codex", "tools");
    expect(second.events.at(-1)).toEqual({ type: "done", ok: true });
    const argv: string[] = second.log.find((l) => l.argv).argv;
    expect(argv.filter((_, i) => argv[i - 1] === "--disable")).toEqual(expect.arrayContaining(["shell_tool", "unified_exec", "view_image"]));
  }, RUN_TIMEOUT);

  it("features list 两次都报错退出：照实报 Codex 退出的原因（不是「清单读不到」），app-server 不起", async () => {
    process.env.FAKE_CODEX_FEATURES_FAIL = "2";
    const { events, log } = await run("codex", "tools");
    expect(events.filter((e) => e.type !== "progress")).toEqual([{ type: "error", message: "Codex 提前退出（退出码 1）：Error: fake features list failed" }]);
    expect(log.some((l) => l.argv)).toBe(false);
  }, RUN_TIMEOUT);

  it("功能清单一次没读到（冷启动超时之类）：同一轮马上重读，锁定照样带上；结构化调用读不到也不跑", async () => {
    process.env.FAKE_CODEX_MODE = "ok";
    process.env.FAKE_CODEX_FEATURES_FAIL = "1";
    const json = (id: string) =>
      cliCommands.cli_generate_json({
        args: { kind: "codex", path: codexCmd, prompt: "p", model: "", effort: "", requestId: id, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
      });
    expect((await json(`jf${Math.random()}`)).output).toBe('{"ok":true}');
    const argv: string[] = logLines().find((l) => l.argv).argv;
    expect(argv).toEqual(expect.arrayContaining(["shell_tool", "unified_exec", "view_image"]));

    // 再读不到两次（清单没被记成「读不到」：这一轮照样去读）→ 结构化调用不跑
    await __resetCliModels();
    writeFileSync(process.env.FAKE_CODEX_COUNTER!, "0");
    process.env.FAKE_CODEX_FEATURES_FAIL = "2";
    process.env.FAKE_CODEX_FEATURES_FAIL_KIND = "garbage";
    await expect(json(`jf${Math.random()}`)).rejects.toThrow(CODEX_LOCKDOWN_TEXT);
    expect(logLines().filter((l) => l.argv)).toHaveLength(1);
  }, RUN_TIMEOUT);

  it("记住的功能清单过时了（原地升级过 Codex，app-server 不认里面的名字）：重读清单再跑一次", async () => {
    process.env.FAKE_CODEX_FEATURES_STALE = "1";
    const { events, log } = await run("codex", "tools");
    expect(events.at(-1)).toEqual({ type: "done", ok: true });
    const runs = log.filter((l) => l.argv).map((l) => l.argv as string[]);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toContain("sleep_tool");
    expect(runs[1]).not.toContain("sleep_tool");
    expect(runs[1]).toEqual(expect.arrayContaining(["shell_tool", "unified_exec"]));
  }, RUN_TIMEOUT);

  it("锁定漏了（冒出 commandExecution）：马上停掉，报错，后面的回答一个字都不交出去", async () => {
    const { events } = await run("codex", "tools-leak");
    expect(events.at(-1)).toEqual({ type: "error", message: CODEX_LEAK_TEXT });
    expect(types(events)).not.toContain("done");
    expect(JSON.stringify(events)).not.toContain("LEAKED");
    await treeGone();

    process.env.FAKE_CODEX_MODE = "leak";
    await expect(
      cliCommands.cli_generate_json({
        args: { kind: "codex", path: codexCmd, prompt: "p", model: "", effort: "", requestId: `jl${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
      }),
    ).rejects.toThrow(CODEX_LEAK_TEXT);
  }, RUN_TIMEOUT);

  it("thread/start 拒绝线程配置：protocol_unsupported，带着 Codex 的原话", async () => {
    const { events, log } = await run("codex", "tools-badconfig");
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "bridge_unavailable", detail: "protocol_unsupported" })]);
    expect(events[0].message).toContain("failed to load configuration");
    expect(log.some((l) => l.method === "turn/start")).toBe(false);
  }, RUN_TIMEOUT);

  it("结构化调用也锁定：关掉用户的服务、关联网搜索、关 shell 等功能，不挂我们的服务", async () => {
    process.env.FAKE_CODEX_MODE = "ok";
    process.env.FAKE_CODEX_MCP_SERVERS = JSON.stringify({ dida365: { command: "d" }, render: { url: "http://r" } });
    const out = await cliCommands.cli_generate_json({
      args: { kind: "codex", path: codexCmd, prompt: "p", model: "", effort: "", requestId: `j${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
    });
    expect(out.output).toBe('{"ok":true}');
    const log = logLines();
    const thread = log.find((l) => l.method === "thread/start").params;
    expect(thread.config).toEqual({ mcp_servers: { dida365: { enabled: false }, render: { enabled: false } }, web_search: "disabled" });
    const argv: string[] = log.find((l) => l.argv).argv;
    expect(argv).toEqual(expect.arrayContaining(["shell_tool", "unified_exec", "view_image"]));
  }, RUN_TIMEOUT);

  it("Claude 的结构化调用也锁定：不留会话记录、不跑 hooks、MCP 配置是空文件", async () => {
    process.env.FAKE_CLAUDE_MODE = "ok";
    const out = await cliCommands.cli_generate_json({
      args: { kind: "claude", path: claudeCmd, prompt: "p", model: "", effort: "", requestId: `jc${Math.random()}`, schema: '{"type":"object"}', addDir: "", maxTurns: 1 },
    });
    expect(out.output).toBe('{"ok":true}');
    const argv: string[] = logLines().find((l) => l.argv).argv;
    expect(argv).toEqual(expect.arrayContaining(["--no-session-persistence", "--strict-mcp-config", "--permission-mode", "default"]));
    expect(argv.some((arg) => arg.includes("mcpServers"))).toBe(false);
  }, RUN_TIMEOUT);
});

describe("其它", () => {
  it("不认识的请求 / 调用：cli_tool_result 不收", () => {
    expect(cliCommands.cli_tool_result({ requestId: "nope", callId: "x", result: { content: [], isError: false } })).toEqual({ accepted: false });
    expect(cliCommands.cli_tool_result(undefined)).toEqual({ accepted: false });
  });

  it("用户的 CODEX_HOME / CLAUDE_CONFIG_DIR 一个字节都没变", () => {
    expect(snapshot(codexHome) + snapshot(claudeHome)).toBe(homeSnapshot);
  });
});
