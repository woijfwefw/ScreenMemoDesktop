// 测试 / 本机演示用的假 Codex CLI：只回答 --version、features list 和 app-server 的 initialize / config/read / model/list，
// 以及 thread/start / turn/start（回一句固定的 {"ok":true}，用来检查传了什么模型 / 档位）。不联网、不调用模型。
// 行为由环境变量控制：
//   FAKE_CODEX_FIXTURE  fixture JSON：{ version?, features?（features list 的原文）, pages: { "": {data, nextCursor}, "<cursor>": {...} } }
//   FAKE_CODEX_MODE     ok（默认）| hang（model/list 不回）| error（model/list 回错误）| exit（initialize 后直接退出）
//                       | crash（turn/start 时在 stderr 说一句原因再以 7 退出）| vanish（turn/start 时什么都不说就以 7 退出）
//                       | midcrash（turn/start 后流出半句回答，然后在 stderr 说一句原因，不发 turn/completed 就以 7 退出）
//                       | noconfig（config/read 回 -32601，像不认这个方法的旧版）
//                       | tools（带工具的一轮，见下）| tools-fail（我们的 MCP 服务报 failed）| tools-noready（一直不报 ready）
//                       | tools-badconfig（thread/start 拒绝线程配置，像不认这些配置的版本）
//                       | leak（turn/start 后先冒出一个 commandExecution 条目，再照常回答：锁定漏了）| tools-leak（带工具的一轮里同样冒出来）
//                       | tools-nocomplete（工具调用 → final_answer → 用量，然后再也不发 turn/completed：实测会话 9 #24）
//                       | tools-nocomplete-unmarked（同上，但回答没标 phase）| tools-nocomplete-nousage（没标 phase，用量也不来）
//                       | tools-latecall（final_answer 写完后才来一次没报条目的工具调用；结果回来后再写一段、turn/completed）
//                       | tools-latecall-silent（同上，但结果回来后什么都不发）
//                       | tools-subagent（多代理没关：子代理线程的回答 / 用量 / 错误 / 轮次结束、子代理那份同名服务起不来，夹在我们的里面）
//   FAKE_CODEX_CATALOG  设了才回答 `debug models`（一份带 multi_agent_version 的目录；前面先打一行「Active code page: 65001」）。
//                       app-server 带着 -c model_catalog_json=…：ok = 读那个文件、记进日志 | reject = 在 stderr 说一句、以 1 退出（像新版不认这份目录）
//                       | unsupported = `debug models` 记一行日志后以 2 退出（像没有这个子命令的旧版）
//   FAKE_CODEX_TRIM     keys = config/read 里带上精简用的四个键（include_collaboration_mode_instructions、skills、
//                       include_permissions_instructions、tools）| reject = 同上，且 thread/start 的 config 里有这些键就回
//                       「failed to load configuration」| reject-always = 同上，但每次 thread/start 都拒
//   FAKE_CODEX_FEATURES_FAIL  features list 前 N 次失败（次数记在 FAKE_CODEX_COUNTER 文件里）。怎么失败看 FAKE_CODEX_FEATURES_FAIL_KIND：
//                             exit（默认：在 stderr 说一句原因、以 1 退出）| garbage（退出码 0，但输出一行都认不出，像格式改了 / 读到一半）
//   FAKE_CODEX_FEATURES_STALE 1：第一次 features list 多列一个 sleep_tool，app-server 却不认它（像原地升级过 Codex，清单过时了）
//   FAKE_CODEX_STDERR   warn：启动时像真 Codex 一样在 stderr 打一段「忽略了 N 个不认识的配置项」（ERROR 级日志），然后照常服务
//   FAKE_CODEX_MCP_SERVERS  config/read 里用户配的 mcp_servers（JSON）；不给时 tools* 模式是 {screenmemo:{url}, other:{command}}，其余是 {}
//   FAKE_PID_FILE       启动时把自己的 pid 写进去（测试检查子进程有没有被杀掉）
//   FAKE_LOG            每个收到的请求追加一行 JSON（测试检查调用次数 / 参数）
//   FAKE_CODEX_REJECT   turn/start 的 effort 等于它时，像真 Codex 一样回「不支持这个档位」的错误
//
// tools 模式（和真 Codex 0.167 的行为一致）：
// - thread/start：检查用户的每台服务都是 {enabled:false}、我们的叫 screenmemo_local、env_vars 带两个桥接变量、参数里没有令牌，
//   不对就回 -32600「fake assertion: …」；然后按 Codex 的做法用「白名单环境 + env + env_vars」拉起我们的 MCP 服务，
//   initialize（2025-06-18）+ tools/list，报 startupStatus starting → ready；
// - turn/start：commentary → 一个 elicitation 请求（id 0）和一个 item/tool/call 请求（id 1，必须回错误、不能打乱这一轮）→
//   MCP tools/call search_screenshots_ocr（_meta.callId = exec-fake-1）→ item/completed 回显结果（带假 base64）→
//   final_answer 把工具结果的文字原样带上 → turn/completed。
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const fixture = process.env.FAKE_CODEX_FIXTURE ? JSON.parse(readFileSync(process.env.FAKE_CODEX_FIXTURE, "utf8")) : { pages: { "": { data: [], nextCursor: null } } };
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`);
/** 写完 stderr 再退出（Windows 上管道是异步写，直接 exit 可能丢字） */
const die = (code, text = "") => (text ? process.stderr.write(text, () => process.exit(code)) : process.exit(code));

/** 真 Codex 0.167.2 `features list` 输出的一部分（sleep_tool 故意不列：只能传清单里有的；memories 标成 removed） */
const DEFAULT_FEATURES = [
  "apps                                     stable             true",
  "browser_use                              stable             true",
  "computer_use                             stable             true",
  "goals                                    stable             true",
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
  "web_search_cached                        deprecated         false",
  "guardianv2.thread_context                removed            false",
  "code_mode                                under development  false",
].join("\n");

if (argv[0] === "--version") {
  process.stdout.write(`${fixture.version ?? "codex-cli 0.0.0-fake"}\n`);
  process.exit(0);
}
if (argv[0] === "features" && argv[1] === "list") {
  // 第几次读清单（跨进程计数）。同步写完再退出：后面的顶层代码不能接着跑
  const counter = process.env.FAKE_CODEX_COUNTER;
  const nth = counter ? (existsSync(counter) ? Number(readFileSync(counter, "utf8")) || 0 : 0) + 1 : 1;
  if (counter) writeFileSync(counter, String(nth));
  log({ features: argv, nth });
  if (nth <= Number(process.env.FAKE_CODEX_FEATURES_FAIL || 0)) {
    if (process.env.FAKE_CODEX_FEATURES_FAIL_KIND === "garbage") {
      writeSync(1, "Active code page: 65001\n");
      process.exit(0);
    }
    writeSync(2, "Error: fake features list failed\n");
    process.exit(1);
  }
  const extra = process.env.FAKE_CODEX_FEATURES_STALE === "1" && nth === 1 ? "\nsleep_tool                               stable             true" : "";
  writeSync(1, `${fixture.features ?? DEFAULT_FEATURES}${extra}\n`);
  process.exit(0);
}
/** `codex debug models` 的输出（两个模型都开着多代理；顶层还有别的键） */
const DEBUG_MODELS = {
  fetched_at: "2026-11-19T00:00:00Z",
  models: [
    { slug: "gpt-fake", display_name: "GPT Fake", multi_agent_version: "v2", base_instructions: "fake instructions" },
    { slug: "gpt-other", display_name: "GPT Other", multi_agent_version: "v1" },
  ],
};
if (argv[0] === "debug" && argv[1] === "models" && process.env.FAKE_CODEX_CATALOG) {
  log({ debugModels: argv });
  if (process.env.FAKE_CODEX_CATALOG === "unsupported") {
    writeSync(2, "error: unrecognized subcommand 'models'\n");
    process.exit(2);
  }
  writeSync(1, `Active code page: 65001\r\n${JSON.stringify(DEBUG_MODELS, null, 2)}\n`);
  process.exit(0);
}
if (argv[0] !== "app-server") {
  process.stderr.write(`fake codex: unsupported command ${argv.join(" ")}\n`);
  process.exit(2);
}
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
log({ argv });
{
  // -c model_catalog_json='<TOML 字面字符串>'（路径里有单引号时是 "<TOML 基本字符串>"）
  const flag = argv.find((arg, i) => argv[i - 1] === "-c" && arg.startsWith("model_catalog_json="));
  if (flag) {
    if (process.env.FAKE_CODEX_CATALOG === "reject") {
      writeSync(2, "Error: failed to load model catalog: unknown field `multi_agent_version`\n");
      process.exit(1);
    }
    try {
      const value = flag.slice("model_catalog_json=".length);
      const literal = /^'([^']*)'$/.exec(value);
      const file = literal ? literal[1] : JSON.parse(value);
      log({ catalogFile: file, catalog: JSON.parse(readFileSync(file, "utf8")) });
    } catch (error) {
      log({ catalogError: String(error), catalogFlag: flag });
      writeSync(2, `Error: bad model_catalog_json: ${String(error)}\n`);
      process.exit(1);
    }
  }
}
const mode = process.env.FAKE_CODEX_MODE || "ok";
const toolsMode = mode.startsWith("tools");
if (toolsMode) log({ envToken: process.env.SCREENMEMO_BRIDGE_TOKEN ?? null, envBridge: process.env.SCREENMEMO_BRIDGE ?? null });
// 真 Codex 不认识的功能名会直接退出
const known = new Set((fixture.features ?? DEFAULT_FEATURES).split("\n").map((line) => line.trim().split(/\s+/)[0]));
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--disable" && !known.has(argv[i + 1])) die(1, `Error: Unknown feature flag: ${argv[i + 1]}\n`);
}
if (process.env.FAKE_CODEX_STDERR === "warn") {
  // 和真 Codex 0.167 的格式一样：带时间戳的 ERROR 日志，后面几行缩进的明细；只是提示，进程照常往下跑
  const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  process.stderr.write(
    [
      `2026-01-01T00:00:00.000000Z ERROR codex_app_server: Codex is ignoring ${keys.length} unrecognized configuration settings. Check for typos or deprecated settings.`,
      ...keys.map((key) => `  user (C:\\fake home\\.codex\\config.toml): \`mcp_servers.${key}.disabled\` is ignored.`),
      "",
    ].join("\n"),
  );
}
const userServers = process.env.FAKE_CODEX_MCP_SERVERS
  ? JSON.parse(process.env.FAKE_CODEX_MCP_SERVERS)
  : toolsMode
    ? { screenmemo: { url: "http://x", enabled: false }, other: { command: "y" } }
    : {};
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const FAKE_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==".repeat(64);

/* ---------- 带工具的模式：我们的 MCP 服务 ---------- */
let serverName = null;
let mcp = null;
/** 我们发给 ScreenMemo 的服务端请求，等它答复：id → resolve */
const awaitingReply = new Map();
const serverRequest = (method, id, params) =>
  new Promise((resolve) => {
    awaitingReply.set(id, resolve);
    send({ method, id, params });
  });

/** 像 Codex 一样：子进程只拿白名单里的系统变量 + 配置里的 env + env_vars 指名从自己环境里转过去的 */
function startMcp(entry) {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, entry.env ?? {});
  for (const name of entry.env_vars ?? []) if (process.env[name] !== undefined) env[name] = process.env[name];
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
    notify(method, params) {
      if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
    },
  };
}

function checkThreadStart(params) {
  const problems = [];
  const servers = params?.config?.mcp_servers ?? {};
  for (const name of Object.keys(userServers)) {
    if (JSON.stringify(servers[name]) !== '{"enabled":false}') problems.push(`${name} is not disabled`);
  }
  const ours = Object.entries(servers).filter(([, entry]) => entry && typeof entry.command === "string");
  const expected = process.env.FAKE_CODEX_EXPECT_NAME || "screenmemo_local";
  if (ours.length !== 1 || ours[0][0] !== expected) problems.push(`our server should be the only one named ${expected}`);
  const entry = ours[0]?.[1];
  if (entry && !(entry.env_vars ?? []).includes("SCREENMEMO_BRIDGE")) problems.push("env_vars lacks SCREENMEMO_BRIDGE");
  if (entry && !(entry.env_vars ?? []).includes("SCREENMEMO_BRIDGE_TOKEN")) problems.push("env_vars lacks SCREENMEMO_BRIDGE_TOKEN");
  const token = process.env.SCREENMEMO_BRIDGE_TOKEN;
  if (!token) problems.push("app-server has no token in its env");
  else if (JSON.stringify(params).includes(token)) problems.push("token in thread/start params");
  if (params?.config?.web_search !== "disabled") problems.push("web_search not disabled");
  return { problems, name: ours[0]?.[0] ?? null, entry };
}

async function bringUpServer(entry) {
  if (mode === "tools-fail") {
    send({ method: "mcpServer/startupStatus/updated", params: { threadId: "fake-thread", name: serverName, status: "starting", error: null, failureReason: null } });
    return send({ method: "mcpServer/startupStatus/updated", params: { threadId: "fake-thread", name: serverName, status: "failed", error: "fake: MCP client failed to start", failureReason: null } });
  }
  send({ method: "mcpServer/startupStatus/updated", params: { threadId: "fake-thread", name: serverName, status: "starting", error: null, failureReason: null } });
  mcp = startMcp(entry);
  const init = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { experimental: { "codex/auth-change": {} }, elicitation: { form: {}, url: {} } },
    clientInfo: { name: "codex-mcp-client", title: "Codex", version: "0.167.2" },
  });
  mcp.notify("notifications/initialized");
  const list = init.error ? init : await mcp.request("tools/list", { _meta: { progressToken: 0 } });
  const ok = !list.error && Array.isArray(list.result?.tools) && list.result.tools.length > 0;
  log({ mcpTools: ok ? list.result.tools.map((t) => t.name) : null });
  if (mode === "tools-noready") return;
  send({
    method: "mcpServer/startupStatus/updated",
    params: { threadId: "fake-thread", name: serverName, status: ok ? "ready" : "failed", error: ok ? null : "handshake failed", failureReason: null },
  });
}

/** 锁定漏了：模型在跑命令读数据库（真 Codex 关了 shell_tool / unified_exec 后不该出现） */
const LEAK_ITEM = { type: "commandExecution", id: "call_leak", command: "type screenmemo.db", status: "inProgress" };

async function runToolTurn(msg) {
  send({ id: msg.id, result: { turn: { id: "fake-turn", status: "inProgress" } } });
  const thread = { threadId: "fake-thread", turnId: "fake-turn" };
  send({ method: "item/started", params: { ...thread, item: { type: "agentMessage", id: "msg_c1", text: "", phase: "commentary" } } });
  send({ method: "item/agentMessage/delta", params: { ...thread, itemId: "msg_c1", delta: "Let me look." } });
  send({ method: "item/completed", params: { ...thread, item: { type: "agentMessage", id: "msg_c1", text: "Let me look.", phase: "commentary" } } });
  if (mode === "tools-leak") {
    send({ method: "item/started", params: { ...thread, item: LEAK_ITEM } });
    send({ method: "item/started", params: { ...thread, item: { type: "agentMessage", id: "msg_f1", text: "", phase: "final_answer" } } });
    send({ method: "item/agentMessage/delta", params: { ...thread, itemId: "msg_f1", delta: "LEAKED: secret row" } });
    send({ method: "item/completed", params: { ...thread, item: { type: "agentMessage", id: "msg_f1", text: "LEAKED: secret row", phase: "final_answer" } } });
    return send({ method: "turn/completed", params: { ...thread, turn: { id: "fake-turn", status: "completed" } } });
  }
  // 服务端请求：id 从 0 开始，和客户端自己的请求 id 撞号；客户端必须按 method 认出来并答复
  log({ elicitationReply: await serverRequest("mcpServer/elicitation/request", 0, { threadId: "fake-thread", serverName, mode: "form", message: "allow?" }) });
  log({ dynamicToolReply: await serverRequest("item/tool/call", 1, { ...thread, callId: "exec-dyn", namespace: null, tool: "x", arguments: {} }) });
  const call = { type: "mcpToolCall", id: "exec-fake-1", server: serverName, tool: "search_screenshots_ocr", arguments: { query: "x" } };
  send({ method: "item/started", params: { ...thread, item: { ...call, status: "inProgress", result: null, error: null } } });
  const res = await mcp.request("tools/call", {
    _meta: { callId: "exec-fake-1", progressToken: 1, threadId: "fake-thread", "x-codex-turn-metadata": { turn_id: "fake-turn" } },
    name: "search_screenshots_ocr",
    arguments: { query: "x" },
  });
  const text = res.result?.content?.find((item) => item.type === "text")?.text ?? `(error ${JSON.stringify(res.error ?? null)})`;
  log({ toolResult: res.result ?? res.error });
  send({
    method: "item/completed",
    params: { ...thread, item: { ...call, status: "completed", error: null, result: { content: [{ type: "text", text }, { type: "image", data: FAKE_B64, mimeType: "image/png" }], structuredContent: null } } },
  });
  send({ method: "item/started", params: { ...thread, item: { type: "agentMessage", id: "msg_f1", text: "", phase: "final_answer" } } });
  send({ method: "item/agentMessage/delta", params: { ...thread, itemId: "msg_f1", delta: "Answer: " } });
  send({ method: "item/agentMessage/delta", params: { ...thread, itemId: "msg_f1", delta: text } });
  send({ method: "item/completed", params: { ...thread, item: { type: "agentMessage", id: "msg_f1", text: `Answer: ${text}`, phase: "final_answer" } } });
  send({ method: "thread/tokenUsage/updated", params: { ...thread, tokenUsage: { total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 }, last: { totalTokens: 12, inputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 0 } } } });
  send({ method: "turn/completed", params: { ...thread, turn: { id: "fake-turn", status: "completed" } } });
}

const ROOT = { threadId: "fake-thread", turnId: "fake-turn" };
const SUB = { threadId: "fake-sub-thread", turnId: "fake-sub-turn" };
const usage = (input, output) => ({
  totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0,
});
const tokenUsage = (ids, input, output) => send({ method: "thread/tokenUsage/updated", params: { ...ids, tokenUsage: { total: usage(input, output), last: usage(input, output) } } });
/** 像 Codex 的 exec 脚本一样经我们的 MCP 服务调一次 search_screenshots_ocr；返回结果里的文字 */
async function callTool(callId) {
  const res = await mcp.request("tools/call", {
    _meta: { callId, progressToken: 1, threadId: "fake-thread", "x-codex-turn-metadata": { turn_id: "fake-turn" } },
    name: "search_screenshots_ocr",
    arguments: { query: "x" },
  });
  log({ toolResult: res.result ?? res.error });
  return res.result?.content?.find((item) => item.type === "text")?.text ?? `(error ${JSON.stringify(res.error ?? null)})`;
}
function answer(ids, id, text, phase) {
  const extra = phase ? { phase } : {};
  send({ method: "item/started", params: { ...ids, item: { type: "agentMessage", id, text: "", ...extra } } });
  send({ method: "item/agentMessage/delta", params: { ...ids, itemId: id, delta: text } });
  send({ method: "item/completed", params: { ...ids, item: { type: "agentMessage", id, text, ...extra } } });
}

/** 回答写完、用量也报了，turn/completed 却一直不来（实测 Codex 2026-11-19 会话 9 #24） */
async function runQuietTurn(msg) {
  send({ id: msg.id, result: { turn: { id: "fake-turn", status: "inProgress" } } });
  const call = { type: "mcpToolCall", id: "exec-fake-1", server: serverName, tool: "search_screenshots_ocr", arguments: { query: "x" } };
  send({ method: "item/started", params: { ...ROOT, item: { ...call, status: "inProgress", result: null, error: null } } });
  const text = await callTool("exec-fake-1");
  send({ method: "item/completed", params: { ...ROOT, item: { ...call, status: "completed", error: null, result: { content: [{ type: "text", text }], structuredContent: null } } } });
  answer(ROOT, "msg_f1", `Answer: ${text}`, mode === "tools-nocomplete" ? "final_answer" : undefined);
  // nousage：流卡在最后一个事件上，连这次请求的用量都不来
  if (mode !== "tools-nocomplete-nousage") tokenUsage(ROOT, 20, 10);
  log({ quietTurnWritten: true });
}

/** 回答写完以后才来一次工具调用（Codex 没报 mcpToolCall 条目，只有工具桥知道它还在等） */
async function runLateCallTurn(msg) {
  send({ id: msg.id, result: { turn: { id: "fake-turn", status: "inProgress" } } });
  answer(ROOT, "msg_f1", "Answer: part one.", "final_answer");
  tokenUsage(ROOT, 20, 10);
  const text = await callTool("exec-late-1");
  if (mode === "tools-latecall-silent") return log({ lateCallSilent: true });
  answer(ROOT, "msg_f2", ` More: ${text}`, "final_answer");
  tokenUsage(ROOT, 30, 12);
  send({ method: "turn/completed", params: { ...ROOT, turn: { id: "fake-turn", status: "completed" } } });
}

/**
 * 多代理没关：根线程 spawn_agent，子代理在自己的线程 / 轮次上写「给根代理的建议」、报用量、出错、结束自己的轮次；
 * 这些都夹在我们的通知中间（实测会话 9 #28：子代理的文字被当成回答、子代理的 turn/completed 收了我们这一轮）
 */
async function runSubAgentTurn(msg) {
  send({ id: msg.id, result: { turn: { id: "fake-turn", status: "inProgress" } } });
  const collab = { type: "collabAgentToolCall", id: "collab-1", tool: "spawn_agent", status: "inProgress" };
  send({ method: "item/started", params: { ...ROOT, item: collab } });
  send({ method: "thread/started", params: { thread: { id: SUB.threadId } } });
  send({ method: "turn/started", params: { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "inProgress" } } });
  // 子代理按继承来的配置再起一份同名服务；工具桥的连接数满了就起不来（server.ts 退出码 5），Codex 按子代理的线程报 failed
  send({ method: "mcpServer/startupStatus/updated", params: { threadId: SUB.threadId, name: serverName, status: "starting", error: null, failureReason: null } });
  send({ method: "mcpServer/startupStatus/updated", params: { threadId: SUB.threadId, name: serverName, status: "failed", error: "MCP client for `screenmemo_local` failed to start", failureReason: null } });
  send({ method: "item/started", params: { ...SUB, item: { type: "agentMessage", id: "msg_s1", text: "", phase: "final_answer" } } });
  send({ method: "item/agentMessage/delta", params: { ...SUB, itemId: "msg_s1", delta: "建议覆盖清单：开头可写" } });
  tokenUsage(SUB, 99_999, 999);
  send({ method: "item/completed", params: { ...SUB, item: { type: "agentMessage", id: "msg_s1", text: "建议覆盖清单：开头可写…", phase: "final_answer" } } });
  send({ method: "turn/completed", params: { ...SUB, turn: { id: SUB.turnId, status: "completed" } } });
  send({ method: "item/completed", params: { ...ROOT, item: { ...collab, status: "completed" } } });
  // 我们的回答，中间夹着子代理的第二段文字和一个不再重试的错误
  send({ method: "item/started", params: { ...ROOT, item: { type: "agentMessage", id: "msg_f1", text: "", phase: "final_answer" } } });
  send({ method: "item/agentMessage/delta", params: { ...ROOT, itemId: "msg_f1", delta: "Root " } });
  send({ method: "item/started", params: { ...SUB, item: { type: "agentMessage", id: "msg_s2", text: "" } } });
  send({ method: "item/agentMessage/delta", params: { ...SUB, itemId: "msg_s2", delta: "SUB-LEAK" } });
  send({ method: "error", params: { ...SUB, error: { message: "sub-agent failed" }, willRetry: false } });
  send({ method: "item/agentMessage/delta", params: { ...ROOT, itemId: "msg_f1", delta: "answer." } });
  send({ method: "item/completed", params: { ...SUB, item: { type: "agentMessage", id: "msg_s2", text: "SUB-LEAK" } } });
  send({ method: "item/completed", params: { ...ROOT, item: { type: "agentMessage", id: "msg_f1", text: "Root answer.", phase: "final_answer" } } });
  send({ method: "turn/failed", params: { ...SUB, error: { message: "sub-agent turn failed" } } });
  // 子代理关掉时它那份服务还在起：cancelled
  send({ method: "mcpServer/startupStatus/updated", params: { threadId: SUB.threadId, name: serverName, status: "cancelled", error: null, failureReason: null } });
  tokenUsage(ROOT, 20, 10);
  send({ method: "turn/completed", params: { ...ROOT, turn: { id: "fake-turn", status: "completed" } } });
}

const TOOL_TURNS = {
  tools: runToolTurn,
  "tools-leak": runToolTurn,
  "tools-nocomplete": runQuietTurn,
  "tools-nocomplete-unmarked": runQuietTurn,
  "tools-nocomplete-nousage": runQuietTurn,
  "tools-latecall": runLateCallTurn,
  "tools-latecall-silent": runLateCallTurn,
  "tools-subagent": runSubAgentTurn,
};
/** config/read 里带上的精简用的键（FAKE_CODEX_TRIM）；值不重要，ScreenMemo 只看有没有这个键 */
const TRIM_KEYS = ["include_collaboration_mode_instructions", "skills", "include_permissions_instructions", "tools"];
const trimMode = process.env.FAKE_CODEX_TRIM || "";

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // 对我们发出的服务端请求的答复
  if (msg.method === undefined && msg.id !== undefined) {
    log({ reply: msg });
    const resolve = awaitingReply.get(msg.id);
    if (resolve) {
      awaitingReply.delete(msg.id);
      resolve(msg);
    }
    return;
  }
  log({ method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === "initialize") {
    // 先来一条通知、一条服务端请求：客户端都应该忽略
    send({ method: "account/updated", params: {} });
    send({ method: "item/tool/requestUserInput", id: 99, params: {} });
    send({ id: msg.id, result: { codexHome: "fake", platformFamily: "windows", platformOs: "windows", userAgent: "fake-codex" } });
    if (mode === "exit") process.exit(3);
    return;
  }
  if (msg.method === "config/read") {
    if (mode === "noconfig") return send({ id: msg.id, error: { code: -32601, message: "Method not found: config/read" } });
    const trimKeys = trimMode ? Object.fromEntries(TRIM_KEYS.map((key) => [key, null])) : {};
    return send({ id: msg.id, result: { config: { model: null, web_search: null, tool_output_token_limit: null, ...trimKeys, mcp_servers: userServers }, origins: {} } });
  }
  if (msg.method === "thread/start") {
    const config = msg.params?.config ?? {};
    if (trimMode === "reject-always" || (trimMode === "reject" && TRIM_KEYS.some((key) => Object.hasOwn(config, key)))) {
      // 像改了某个配置项类型的新版 Codex（实测 D3 的原话格式）
      return send({ id: msg.id, error: { code: -32600, message: "failed to load configuration: invalid type: boolean `false`, expected struct ToolToggle\nin `tools.experimental_request_user_input`\n" } });
    }
    if (!toolsMode) return send({ id: msg.id, result: { thread: { id: "fake-thread" } } });
    if (mode === "tools-badconfig") {
      // 真 Codex 0.167.2 拒绝线程配置时的原话（实测 s4）
      return send({ id: msg.id, error: { code: -32600, message: "failed to load configuration: url is not supported for stdio\nin `mcp_servers.screenmemo_local`\n" } });
    }
    const { problems, name, entry } = checkThreadStart(msg.params);
    if (problems.length) return send({ id: msg.id, error: { code: -32600, message: `fake assertion: ${problems.join("; ")}` } });
    serverName = name;
    send({ id: msg.id, result: { thread: { id: "fake-thread" } } });
    void bringUpServer(entry);
    return;
  }
  if (msg.method === "turn/start") {
    if (toolsMode) {
      const turn = TOOL_TURNS[mode];
      if (!turn) {
        // tools-fail / tools-noready：真 Codex 会不带我们的工具照样回答；客户端本不该走到这里
        send({ id: msg.id, result: {} });
        send({ method: "item/agentMessage/delta", params: { delta: "answer without tools" } });
        return send({ method: "turn/completed", params: { turn: { status: "completed" } } });
      }
      void turn(msg);
      return;
    }
    if (mode === "crash") return die(7, "Error: fake codex crashed after turn/start\n");
    if (mode === "vanish") return die(7);
    if (mode === "midcrash") {
      const lines = [{ id: msg.id, result: {} }, { method: "item/agentMessage/delta", params: { delta: "half an ans" } }];
      // 先把 stdout 写完再死（Windows 上管道是异步写）
      return process.stdout.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), () => die(7, "Error: fake codex crashed mid-answer\n"));
    }
    if (process.env.FAKE_CODEX_REJECT && msg.params?.effort === process.env.FAKE_CODEX_REJECT) {
      return send({ id: msg.id, error: { code: -32000, message: `Unsupported value: '${msg.params.effort}' is not supported with this model for 'reasoning.effort'` } });
    }
    send({ id: msg.id, result: {} });
    if (mode === "leak") send({ method: "item/started", params: { item: LEAK_ITEM } });
    send({ method: "item/agentMessage/delta", params: { delta: '{"ok":true}' } });
    send({ method: "item/completed", params: { item: { type: "agentMessage", text: '{"ok":true}' } } });
    return send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
  if (msg.method === "model/list") {
    if (mode === "hang") return;
    if (mode === "error") return send({ id: msg.id, error: { code: -32000, message: "fake: not logged in" } });
    const page = fixture.pages[msg.params?.cursor ?? ""] ?? { data: [], nextCursor: null };
    return send({ id: msg.id, result: page });
  }
});
// stdin 关了：像真 app-server 一样收尾（我们的 MCP 服务跟着收到 EOF 退出）
rl.on("close", () => {
  try {
    mcp?.child.stdin.end();
  } catch {}
});
setInterval(() => {}, 1 << 30);
