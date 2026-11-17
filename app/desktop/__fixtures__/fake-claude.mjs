// 测试 / 本机演示用的假 Claude Code CLI：回答 --version / --help、stream-json 的 initialize 控制请求，
// 以及 -p 运行（提示词从 stdin 进来，回一段固定的 stream-json）。不联网、不调用模型。环境变量：
//   FAKE_CLAUDE_FIXTURE  fixture JSON：{ version?, help?, initialize: {...} }
//   FAKE_CLAUDE_MODE     ok（默认）| hang | error | badflag（不认识 --no-session-persistence，像旧版 CLI）
//                        | crash（-p 运行读完提示词后在 stderr 说一句原因，不输出任何东西，以 7 退出）
//                        | midcrash（像真 CLI 一样先输出 system/init 行，对话再流出半句回答，然后在 stderr 说一句原因、
//                          不输出 result 行就以 7 退出）
//                        | tools（带工具的一轮，见下）| tools-badtoken（拉起 MCP 服务前把令牌换掉 → init 里 failed）
//                        | tools-maxturns（工具调用之后报 error_max_turns）| tools-nosysfile（不认 --system-prompt-file）
//                        | tools-oldcli（不认 --allowedTools）| tools-late（工具调用先于它前面的文字和 tool_use 块到达）
//                        | tools-nouse（输出里没有这次调用的 tool_use 块）
//   FAKE_CLAUDE_STDERR   warn：启动时在 stderr 打一段多行警告（里面有 unrecognized 字样），然后照常工作
//   FAKE_PID_FILE / FAKE_LOG 同 fake-codex.mjs
//
// tools 模式（和真 Claude Code 2.1.198 的行为一致）：读 --mcp-config 指的文件，用继承来的环境（令牌在里面）拉起其中的
// screenmemo 服务，MCP 握手（2025-11-25）+ tools/list，输出 init（mcp_servers 里 screenmemo 的状态）；然后流出一段文字、
// 调用 tools/call search_screenshots_ocr（_meta["claudecode/toolUseId"] = toolu_fake_1）、输出带假 base64 的 user 回显行、
// 再流出一段把工具结果文字原样带上的回答、result 行。
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const fixture = process.env.FAKE_CLAUDE_FIXTURE ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_FIXTURE, "utf8")) : { initialize: { models: [] } };
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
const mode = process.env.FAKE_CLAUDE_MODE || "ok";
/** 写完 stderr 再退出（Windows 上管道是异步写，直接 exit 可能丢字） */
const die = (code, text) => process.stderr.write(text, () => process.exit(code));

if (argv[0] === "--version") {
  process.stdout.write(`${fixture.version ?? "0.0.0 (Claude Code fake)"}\n`);
  process.exit(0);
}
if (argv[0] === "--help") {
  log({ argv });
  process.stdout.write(fixture.help ?? "Usage: claude [options]\n");
  process.exit(0);
}
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
log({ argv });
if (process.env.FAKE_CLAUDE_STDERR === "warn") {
  const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  process.stderr.write(
    [
      "Warning: ignoring unrecognized settings in C:\\fake home\\.claude\\settings.json (check for typos or deprecated settings):",
      ...keys.map((key) => `  - "${key}" is not a recognized setting and was ignored`),
      "",
    ].join("\n"),
  );
}
if (mode === "badflag" && argv.includes("--no-session-persistence")) {
  process.stderr.write("error: unknown option '--no-session-persistence'\n");
  process.exit(1);
}
if (mode === "tools-nosysfile" && argv.includes("--system-prompt-file")) {
  process.stderr.write("error: unknown option '--system-prompt-file'\n");
  process.exit(1);
}
if (mode === "tools-oldcli" && argv.includes("--allowedTools")) {
  process.stderr.write("error: unknown option '--allowedTools'\n");
  process.exit(1);
}
if (!argv.includes("-p") || !argv.includes("stream-json")) {
  process.stderr.write("fake claude: only -p with stream-json output is supported\n");
  process.exit(2);
}
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const FAKE_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==".repeat(64);

/** 拉起 mcp.json 里的 screenmemo（Claude Code 让 MCP 子进程继承自己的整个环境，再叠上配置里的 env） */
function startMcp(entry) {
  const env = { ...process.env, ...(entry.env ?? {}) };
  if (mode === "tools-badtoken") env.SCREENMEMO_BRIDGE_TOKEN = "0".repeat(64);
  const child = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  log({ mcpPid: child.pid });
  const waiting = new Map();
  let seq = 0;
  let exited = false;
  const fail = () => {
    exited = true;
    for (const resolve of waiting.values()) resolve({ error: { code: -1, message: "server exited" } });
    waiting.clear();
  };
  child.on("exit", fail);
  child.on("error", fail);
  child.stderr.on("data", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const resolve = waiting.get(msg.id);
    if (resolve) {
      waiting.delete(msg.id);
      resolve(msg);
    }
  });
  return {
    child,
    request(method, params) {
      if (exited) return Promise.resolve({ error: { code: -1, message: "server exited" } });
      const id = seq++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method) {
      if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
  };
}

async function runTools(prompt) {
  const configPath = flag("--mcp-config");
  const config = readFileSync(configPath, "utf8");
  const systemFile = flag("--system-prompt-file");
  log({
    mcpConfigPath: configPath,
    mcpConfig: config,
    prompt,
    systemPrompt: systemFile ? readFileSync(systemFile, "utf8") : null,
    envToken: process.env.SCREENMEMO_BRIDGE_TOKEN ?? null,
    envBridge: process.env.SCREENMEMO_BRIDGE ?? null,
    env: {
      MCP_CONNECTION_NONBLOCKING: process.env.MCP_CONNECTION_NONBLOCKING ?? null,
      ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? null,
      MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? null,
      MAX_MCP_OUTPUT_TOKENS: process.env.MAX_MCP_OUTPUT_TOKENS ?? null,
      CLAUDECODE: process.env.CLAUDECODE ?? null,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? null,
      CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH ?? null,
    },
  });
  const entry = JSON.parse(config).mcpServers?.screenmemo;
  const mcp = entry ? startMcp(entry) : null;
  let status = "failed";
  let tools = [];
  if (mcp) {
    const init = await mcp.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { roots: {}, elicitation: {} },
      clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1.198" },
    });
    if (!init.error) {
      mcp.notify("notifications/initialized");
      const list = await mcp.request("tools/list", {});
      log({ mcpTools: Array.isArray(list.result?.tools) ? list.result.tools.map((tool) => tool.name) : null });
      if (!list.error && Array.isArray(list.result?.tools) && list.result.tools.length > 0) {
        status = "connected";
        tools = list.result.tools.map((tool) => `mcp__screenmemo__${tool.name}`);
      }
    }
  }
  send({ type: "system", subtype: "init", cwd: process.cwd(), session_id: "fake", tools, mcp_servers: [{ name: "screenmemo", status }], model: "fake", permissionMode: "default" });
  const block = (text) => {
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
    send({ type: "assistant", message: { id: "msg_fake", content: [{ type: "text", text }] } });
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  };
  const finish = (code) => {
    try {
      mcp?.child.stdin.end();
    } catch {}
    process.stdout.write("", () => process.exit(code));
  };
  if (status !== "connected") {
    // 真 CLI 会不带工具照样回答：客户端看到 init 就该停掉我们
    block("answer without tools");
    send({ type: "result", subtype: "success", is_error: false, result: "answer without tools" });
    return finish(0);
  }
  const toolUse = () => {
    send({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_fake_1", name: "mcp__screenmemo__search_screenshots_ocr", input: {} } } });
    send({ type: "assistant", message: { id: "msg_fake", content: [{ type: "tool_use", id: "toolu_fake_1", name: "mcp__screenmemo__search_screenshots_ocr", input: { query: "x" } }] } });
  };
  const callTool = () => mcp.request("tools/call", { name: "search_screenshots_ocr", arguments: { query: "x" }, _meta: { "claudecode/toolUseId": "toolu_fake_1", progressToken: 2 } });
  let res;
  if (mode === "tools-late" || mode === "tools-nouse") {
    // 工具桥的调用比 stdout 上它前面的文字先到（两条管道之间没有先后保证）；nouse：输出里干脆没有这个调用块
    const pending = callTool();
    await new Promise((r) => setTimeout(r, 300));
    block("Looking.");
    if (mode === "tools-late") toolUse();
    res = await pending;
  } else {
    block("Looking.");
    toolUse();
    res = await callTool();
  }
  const text = res.result?.content?.find((item) => item.type === "text")?.text ?? `(error ${JSON.stringify(res.error ?? null)})`;
  log({ toolResult: res.result ?? res.error });
  // 工具结果的回显：图片 base64 带两遍（客户端不该解析、更不该转发）
  const echoed = [{ type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: FAKE_B64 } }];
  send({ type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_fake_1", type: "tool_result", content: echoed }] }, tool_use_result: echoed });
  if (mode === "tools-maxturns") {
    send({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 2, terminal_reason: "max_turns", errors: ["Reached maximum number of turns (1)"] });
    return finish(1);
  }
  block(`Answer: ${text}`);
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    result: `Answer: ${text}`,
    usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 },
    total_cost_usd: 0.001,
    permission_denials: [],
  });
  finish(0);
}

if (!argv.includes("--input-format")) {
  // -p 运行（cli_run / cli_generate_json）：提示词是 stdin 的全部内容，读完回一段 stream-json 后自己退出
  process.stdin.setEncoding("utf8");
  let prompt = "";
  process.stdin.on("data", (chunk) => {
    prompt += chunk;
  });
  process.stdin.on("end", () => {
    if (mode.startsWith("tools")) return void runTools(prompt);
    if (mode === "crash") return die(7, "Error: fake claude crashed\n");
    if (mode === "midcrash") {
      const lines = [{ type: "system", subtype: "init", session_id: "fake" }];
      if (!argv.includes("--json-schema")) {
        lines.push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an ans" } } });
      }
      // 先把 stdout 写完再死（Windows 上管道是异步写）
      return process.stdout.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), () => die(7, "Error: fake claude crashed mid-answer\n"));
    }
    if (argv.includes("--json-schema")) {
      send({ type: "result", subtype: "success", is_error: false, result: '{"ok":true}', structured_output: { ok: true } });
    } else {
      send({ type: "assistant", message: { content: [{ type: "text", text: "fake answer" }] } });
      send({ type: "result", subtype: "success", is_error: false, result: "fake answer" });
    }
  });
} else {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    log({ type: msg.type, request: msg.request });
    if (msg.type === "user") {
      // 列表请求从不发用户消息；收到就说明调用方错了
      process.stderr.write("fake claude: user message received\n");
      process.exit(4);
    }
    if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
      if (mode === "hang") return;
      send({ type: "keep_alive" });
      if (mode === "error") return send({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "fake: not logged in" } });
      send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: fixture.initialize } });
    }
  });
  rl.on("close", () => process.exit(0));
  setInterval(() => {}, 1 << 30);
}
