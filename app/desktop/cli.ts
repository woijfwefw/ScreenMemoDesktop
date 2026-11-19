import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import type { CommandContext } from "./shared/commands.js";
import { dataDir } from "./shared/paths.js";
import {
  effortForRun,
  isUnsupportedEffortError,
  mapClaudeInit,
  mapCodexModelList,
  newestList,
  parseClaudeHelpEfforts,
  parseClaudeSettingsModel,
  parseCodexCache,
  parseCodexConfig,
  parseListMemo,
  withCacheToolModes,
  withCodexDefaults,
  type CliModelInfo,
  type CliModelsResult,
  type CodexCache,
  type CodexConfig,
} from "./cliModels.js";
import { exitMessage, stderrReason } from "./cliStderr.js";
import {
  bridgeAbortOf,
  bridgeCommand,
  bridgeRuntimeProblem,
  openBridge,
  sanitizeToolResult,
  type BridgeCall,
  type BridgeEndpoint,
  type BridgeToolResult,
  type CliToolSpec,
} from "./cli-bridge/host.js";
import {
  answerCodexRequest,
  CLAUDE_SERVER_NAME,
  ClaudeChatParser,
  claudeChatArgv,
  claudeMcpConfig,
  claudeResultError,
  claudeSpawnEnv,
  claudeToolArgv,
  claudeUsage,
  CLAUDE_SETTINGS,
  CLI_NEVER_TOOLS,
  CODEX_READY_WAIT_MS,
  CODEX_CONFIG_TEXT,
  CODEX_LEAK_TEXT,
  CODEX_LOCKDOWN_TEXT,
  CODEX_QUIET_FINISH_MS,
  CODEX_QUIET_FINISH_STALLED_MS,
  CODEX_QUIET_FINISH_UNKNOWN_MS,
  CodexChatParser,
  codexCatalogFlag,
  codexCatalogWithoutMultiAgent,
  codexConfigInfo,
  codexDisableFlags,
  codexSpawnEnv,
  codexThreadConfig,
  codexTrimConfig,
  EMPTY_MCP_CONFIG,
  MCP_STARTUP_TIMEOUT_SEC,
  parseFeatureList,
  pickServerName,
  routeCodexLine,
  type BridgeFailure,
  type CliEvent,
  type CliUsage,
  type CodexFeatures,
} from "./cliEvents.js";

interface CliAgent {
  kind: string;
  name: string;
  path: string;
  version: string;
}

interface CliRunArgs {
  kind: string;
  path: string;
  prompt: string;
  model?: string | null;
  requestId: string;
  effort?: string;
  images?: string[];
  /** 这一轮 CLI 能调用的工具（渲染进程按 API 工具的定义算出）；空 / 不给 = 不带工具（对话压缩等） */
  tools?: CliToolSpec[];
  /** 系统提示：Claude 写进这一轮的 system.md，Codex 走 developerInstructions；不给 = 已经在 prompt 里 */
  system?: string;
}

interface CliJsonArgs extends CliRunArgs {
  schema: string;
  addDir: string;
  maxTurns: number;
}

interface CliJsonResult {
  output: string;
  usage: CliUsage | null;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface OwnedChild {
  child: ChildProcessWithoutNullStreams;
  started: Promise<void>;
  closed: Promise<ProcessResult>;
  isClosed: boolean;
  stderr: string;
  stop?: Promise<void>;
}

interface CliRequest {
  cancelled: boolean;
  child?: OwnedChild;
  operation?: Promise<unknown>;
  /** 发起这一轮的渲染进程：cli_tool_result 只收它的（测试 / 进程内调用没有，不限） */
  ownerId?: number;
  /** 这一轮的工具桥端点（带工具时） */
  bridge?: BridgeEndpoint;
  /** 转给渲染进程、还在等结果的调用：callId → 交结果 */
  calls: Map<string, (result: BridgeToolResult) => void>;
  /** calls 有增减时叫一声（Codex 回答写完后的收尾计时要跟着重新算） */
  onCallsChanged?: () => void;
  /** 这一轮的临时目录（Claude 的 mcp.json / system.md），结束时删掉 */
  runDir?: string;
  /** 已经有内容到了渲染进程（文字、推理或工具调用）：之后的失败都是普通错误，不再报「工具没能启动」 */
  streamed: boolean;
  /**
   * CLI 输出里已经出现的工具调用块（Claude 的 tool_use.id、Codex 的 mcpToolCall item.id），和等着它们的桥接调用。
   * 工具桥的调用走另一条管道，可能比 CLI 输出里它前面的文字先到：等对应的块出现（最多 TOOL_SYNC_MS）再交给界面
   */
  toolUses: { seen: Set<string>; held: Map<string, (() => void)[]> };
}

type Out = (event: CliEvent) => void;

/** 带工具的一轮要交给 CLI 的东西 */
interface RunBridge {
  endpoint: BridgeEndpoint;
  /** 拉起 server.js 的命令（绝对路径） */
  command: string;
  args: string[];
  /** 这一轮最长的单次工具超时（CLI 一侧的超时在它上面再加 30 秒） */
  toolTimeoutMs: number;
  /** 这一轮有不是只读的工具（Codex 要给我们的服务放行这类调用） */
  actionTools: boolean;
}

/** 工具没能启动（这一轮还没有任何输出时报给渲染进程：这一轮不回答，界面写原因和「重试」） */
class BridgeUnavailable extends Error {
  constructor(readonly detail: BridgeFailure, message: string) {
    super(message);
    this.name = "BridgeUnavailable";
  }
}

/** 带代码的失败：界面按代码换说法（max_turns：已经写出的保留；not_logged_in：去终端登录） */
class CodedCliError extends Error {
  constructor(readonly code: "max_turns" | "not_logged_in", message: string) {
    super(message);
    this.name = "CodedCliError";
  }
}

const requests = new Map<string, CliRequest>();
const ownedChildren = new Set<OwnedChild>();
let disposing = false;
let attachmentSequence = 0;

/** 主进程的生命周期日志（不带参数、结果和令牌）；测试可以换掉 */
let cliLog: (line: string) => void = (line) => console.info(line);
export function __setCliLog(log: ((line: string) => void) | null): void {
  cliLog = log ?? ((line) => console.info(line));
}

/** 测试用：等 Codex 报我们的服务 ready 的上限（null 恢复 22 秒） */
/** 回答写完后等 turn/completed 的上限（final_answer / 没标 phase / 兜底）；测试可以缩短 */
const CODEX_QUIET_DEFAULTS = { final: CODEX_QUIET_FINISH_MS, unknown: CODEX_QUIET_FINISH_UNKNOWN_MS, stalled: CODEX_QUIET_FINISH_STALLED_MS };
let codexQuietMs = { ...CODEX_QUIET_DEFAULTS };
export function __setCodexQuietFinish(ms: { final: number; unknown: number; stalled?: number } | null): void {
  codexQuietMs = { ...CODEX_QUIET_DEFAULTS, ...ms };
}
let codexReadyWaitMs = CODEX_READY_WAIT_MS;
export function __setCodexReadyWait(ms: number | null): void {
  codexReadyWaitMs = ms ?? CODEX_READY_WAIT_MS;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emit(context: CommandContext | undefined, event: CliEvent): void {
  try {
    context?.emit(event);
  } catch {
    // The request still owns its child after the receiving window closes.
  }
}

/** 这一轮的事件出口：记下有没有内容到过渲染进程 */
function output(request: CliRequest, context: CommandContext | undefined): Out {
  return (event) => {
    if (event.type === "delta" || event.type === "reasoning" || event.type === "tool-call") request.streamed = true;
    emit(context, event);
  };
}

function parseLine(line: string): any | undefined {
  try {
    const value = JSON.parse(line.trim());
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function assertActive(request: CliRequest): void {
  if (request.cancelled || disposing) throw new Error("已取消");
}

function quoteScriptArgument(value: string): string {
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? backslashes * 2 + 1 : backslashes) + char;
    backslashes = 0;
  }
  quoted += "\\".repeat(backslashes * 2) + '"';
  return quoted.replace(/[()[\]%!^"`<>&|;, *?]/g, "^$&");
}

function startProcess(
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): OwnedChild {
  if (disposing) throw new Error("已取消");
  let executable = file;
  let argv = args;
  let windowsVerbatimArguments = false;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const command = normalize(file).replace(/[()[\]%!^"`<>&|;, *?]/g, "^$&");
    const escaped = args.map(quoteScriptArgument);
    executable = process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
    argv = ["/d", "/s", "/c", `"${[command, ...escaped].join(" ")}"`];
    windowsVerbatimArguments = true;
  }
  const child = spawn(executable, argv, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    windowsVerbatimArguments,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdin.on("error", () => {});
  let spawnError: Error | undefined;
  const owned: OwnedChild = {
    child,
    started: new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    }),
    closed: new Promise<ProcessResult>((resolve) => {
      child.on("error", (error) => { spawnError = error; });
      child.once("close", (code, signal) => {
        owned.isClosed = true;
        ownedChildren.delete(owned);
        resolve({ code, signal, error: spawnError });
      });
    }),
    isClosed: false,
    stderr: "",
  };
  child.stderr.on("data", (chunk: string) => { owned.stderr += chunk; });
  ownedChildren.add(owned);
  return owned;
}

async function stopChild(owned: OwnedChild): Promise<void> {
  if (owned.stop) return owned.stop;
  owned.stop = (async () => {
    try { await owned.started; } catch { await owned.closed; return; }
    if (owned.isClosed) return;
    const pid = owned.child.pid;
    if (pid !== undefined) {
      if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.once("error", () => resolve());
          killer.once("close", () => resolve());
        });
      } else {
        try { process.kill(-pid, "SIGTERM"); } catch {}
        try { process.kill(-pid, "SIGKILL"); } catch {}
      }
      if (!owned.isClosed) {
        try { owned.child.kill("SIGKILL"); } catch {}
      }
    }
    await owned.closed;
  })();
  return owned.stop;
}

async function capture(file: string, args: string[]): Promise<{ output: string; result: ProcessResult }> {
  const owned = startProcess(file, args);
  let output = "";
  owned.child.stdout.on("data", (chunk: string) => { output += chunk; });
  try {
    await owned.started;
    owned.child.stdin.end();
    const result = await owned.closed;
    return { output, result };
  } finally {
    await stopChild(owned);
  }
}

async function loginShellPath(): Promise<string | undefined> {
  if (process.platform === "win32") return process.env.PATH;
  try {
    const { output } = await capture(process.env.SHELL ?? "/bin/zsh", ["-lic", "echo $PATH"]);
    return output.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function npmGlobalPrefix(): Promise<string | undefined> {
  try {
    const { output } = process.platform === "win32"
      ? await capture("npm.cmd", ["prefix", "-g"])
      : await capture(process.env.SHELL ?? "/bin/zsh", ["-lc", "npm prefix -g 2>/dev/null"]);
    return output.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function searchDirs(): Promise<string[]> {
  const dirs: string[] = [];
  const push = (path: string) => { if (path && !dirs.includes(path)) dirs.push(path); };
  for (const source of [await loginShellPath(), process.env.PATH]) {
    for (const part of source?.split(delimiter) ?? []) push(part);
  }
  const home = process.env.HOME ?? homedir();
  for (const relative of [".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin", ".claude/local", ".local/share/npm/bin", "bin"]) {
    push(join(home, relative));
  }
  for (const absolute of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) push(absolute);
  if (process.platform === "win32" && process.env.APPDATA) push(join(process.env.APPDATA, "npm"));
  const prefix = await npmGlobalPrefix();
  if (prefix) push(process.platform === "win32" ? prefix : join(prefix, "bin"));
  try {
    for (const entry of await readdir(join(home, ".local/share/nodejs"))) {
      push(join(home, ".local/share/nodejs", entry, "bin"));
    }
  } catch {}
  return dirs;
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

async function probeVersion(path: string): Promise<string | undefined> {
  try {
    const { output, result } = await capture(path, ["--version"]);
    if (result.code !== 0 || result.error) return undefined;
    return output.split(/\r?\n/, 1)[0]?.trim() ?? "";
  } catch {
    return undefined;
  }
}

async function detectCliAgents(): Promise<CliAgent[]> {
  const dirs = await searchDirs();
  const found: CliAgent[] = [];
  for (const [kind, name] of [["claude", "Claude Code CLI"], ["codex", "Codex CLI"]]) {
    const names = process.platform === "win32" ? [`${kind}.exe`, `${kind}.cmd`, kind] : [kind, `${kind}.cmd`];
    let located = false;
    for (const dir of dirs) {
      for (const exe of names) {
        const path = join(dir, exe);
        if (!await isFile(path)) continue;
        const version = await probeVersion(path);
        if (version === undefined) continue;
        found.push({ kind, name, path, version });
        located = true;
        break;
      }
      if (located) break;
    }
  }
  return found;
}

async function verifyCliAgent(kind: string, path: string): Promise<CliAgent> {
  if (!await isFile(path)) throw new Error("文件不存在");
  const version = await probeVersion(path);
  if (version === undefined) throw new Error("无法执行 --version，可能不是可用的 CLI");
  return { kind, path, version, name: kind === "claude" ? "Claude Code CLI" : "Codex CLI" };
}

async function cliSandboxDir(): Promise<string> {
  const dir = join(dataDir(), "cli-sandbox");
  await mkdir(dir, { recursive: true });
  return dir;
}

/** 不带工具时给 claude 的空 MCP 配置文件（内容固定、没有秘密）：MCP 配置只走文件，不内联 */
async function emptyMcpConfigPath(): Promise<string> {
  const path = join(await cliSandboxDir(), "mcp-empty.json");
  const current = await readText(path);
  if (current !== EMPTY_MCP_CONFIG) await writeFile(path, EMPTY_MCP_CONFIG, "utf8");
  return path;
}

/* ---------------- 每一轮的临时目录：cli-sandbox/runs/<requestId> ---------------- */

/** 超过这么久的 runs/* 是上次没来得及删的（崩溃、强退），清掉 */
const RUN_DIR_STALE_MS = 24 * 3600 * 1000;
let runsSwept: Promise<void> | null = null;

function sweepRunDirs(root: string): Promise<void> {
  runsSwept ??= (async () => {
    let names: string[] = [];
    try { names = await readdir(root); } catch { return; }
    const now = Date.now();
    await Promise.all(names.map(async (name) => {
      const path = join(root, name);
      try {
        if (now - (await stat(path)).mtimeMs > RUN_DIR_STALE_MS) await rm(path, { recursive: true, force: true });
      } catch {
        // 删不掉的下次启动再说
      }
    }));
  })();
  return runsSwept;
}

/** 这一轮的目录（mcp.json、system.md；没有秘密），结束时删掉 */
async function createRunDir(request: CliRequest, requestId: string): Promise<string> {
  const root = join(await cliSandboxDir(), "runs");
  await mkdir(root, { recursive: true });
  await sweepRunDirs(root);
  const safe = /^[A-Za-z0-9_.-]{1,80}$/.test(requestId) && !/^\.+$/.test(requestId) ? requestId : `run_${Date.now().toString(36)}_${process.pid}`;
  const dir = join(root, safe);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  request.runDir = dir;
  return dir;
}

async function saveChatAttachment(base64Data: string, mediaType: string): Promise<string> {
  const raw = base64Data.includes(",") ? base64Data.slice(base64Data.indexOf(",") + 1) : base64Data;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) {
    throw new Error("附件图片数据无效");
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length === 0) throw new Error("附件图片为空");
  const ext = ["image/jpeg", "image/jpg"].includes(mediaType.toLowerCase()) ? "jpg" : mediaType.toLowerCase() === "image/webp" ? "webp" : "png";
  const dir = join(await cliSandboxDir(), "attachments");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `chat_${Date.now() * 1000}_${process.pid}_${attachmentSequence++}.${ext}`);
  await writeFile(path, bytes, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(path, 0o600);
  return path;
}

function beginRequest(id: string): CliRequest {
  if (disposing) throw new Error("已取消");
  if (requests.has(id)) throw new Error("CLI 请求正在运行");
  const request: CliRequest = { cancelled: false, calls: new Map(), streamed: false, toolUses: { seen: new Set(), held: new Map() } };
  requests.set(id, request);
  return request;
}

async function attachChild(request: CliRequest, owned: OwnedChild, label = "启动 Claude Code CLI 失败"): Promise<void> {
  request.child = owned;
  try {
    await owned.started;
  } catch (error) {
    // 全角冒号：和拉取模型的「启动 … 失败：」同一句，界面按语言重说（settings/ai/util.tsx cliReasonText）
    throw new Error(`${label}：${message(error)}`);
  }
  if (request.cancelled || disposing) {
    await stopChild(owned);
    throw new Error("已取消");
  }
}

/** 等进程自己退出，最多 ms 毫秒（不杀它） */
async function waitClosed(owned: OwnedChild, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([owned.closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  if (timer) clearTimeout(timer);
}

async function releaseChild(request: CliRequest, owned: OwnedChild): Promise<void> {
  await stopChild(owned);
  if (request.child === owned) request.child = undefined;
}

/**
 * 一个请求从开始到收尾。收尾顺序：先停进程树（桥接脚本在树里），再关这一轮的端点（还没回的调用回「已结束」、
 * 不再接受连接），最后删这一轮的临时目录
 */
function runRequest<T>(id: string, run: (request: CliRequest) => Promise<T>): Promise<T> {
  const request = beginRequest(id);
  const operation = (async () => {
    try {
      return await run(request);
    } finally {
      if (request.child) await releaseChild(request, request.child);
      if (request.bridge) await request.bridge.close().catch(() => {});
      if (request.runDir) await rm(request.runDir, { recursive: true, force: true }).catch(() => {});
      if (requests.get(id) === request) requests.delete(id);
    }
  })();
  request.operation = operation;
  return operation;
}

/** 渲染进程没了（关窗、崩溃、重新加载）：这一轮没人收结果了，取消它（不然 CLI 一直等一个没人回的工具调用） */
function cancelWhenSenderGone(context: CommandContext | undefined, requestId: string): () => void {
  try {
    return context?.onSenderGone?.(() => void cancelCli(requestId)) ?? (() => {});
  } catch {
    return () => {};
  }
}

function writeJsonLine(child: ChildProcessWithoutNullStreams, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    child.stdin.write(`${JSON.stringify(value)}\n`, "utf8", (error) => error ? reject(error) : resolve());
  });
}

function writePrompt(child: ChildProcessWithoutNullStreams, prompt: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    child.stdin.once("error", failed);
    child.stdin.end(prompt, "utf8", () => {
      child.stdin.off("error", failed);
      resolve();
    });
  });
}

function looksLikeBadFlag(error: string): boolean {
  const lower = error.toLowerCase();
  return ["unknown option", "unknown argument", "unrecognized", "unexpected argument", "invalid option"].some((value) => lower.includes(value));
}

/** 失败事件：取消的写「已取消」；还没输出过就没能启动工具的报 bridge_unavailable；max_turns / 未登录带代码 */
function errorEvent(request: CliRequest, error: unknown): CliEvent {
  if (request.cancelled) return { type: "error", message: "已取消" };
  if (error instanceof BridgeUnavailable && !request.streamed) {
    return { type: "error", message: error.message, code: "bridge_unavailable", detail: error.detail };
  }
  if (error instanceof CodedCliError) return { type: "error", message: error.message, code: error.code };
  return { type: "error", message: message(error) };
}

/* ---------------- 工具桥：端点、调用转给渲染进程、cli_tool_result ---------------- */

/** cli_run 带来的工具说明：形状不对的丢掉、同名的只留第一个、永远不给 CLI 的去掉（渲染进程已经筛过，这里再挡一次） */
function toolSpecs(raw: unknown): CliToolSpec[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const specs: CliToolSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { name, description, inputSchema, readOnly, timeoutMs } = item as Record<string, unknown>;
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name) || seen.has(name) || CLI_NEVER_TOOLS.has(name)) continue;
    if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) continue;
    seen.add(name);
    specs.push({
      name,
      description: typeof description === "string" ? description : "",
      inputSchema: inputSchema as Record<string, unknown>,
      readOnly: readOnly === true,
      timeoutMs: typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? Math.min(600_000, Math.max(1_000, Math.round(timeoutMs))) : 120_000,
    });
  }
  return specs;
}

/** 桥接调用最多等多久 CLI 输出里对应的调用块（正常是几毫秒；等不到也照样交给界面） */
const TOOL_SYNC_MS = 1_000;

/** CLI 输出里出现了这些调用块：放行等着它们的桥接调用 */
function markToolUses(request: CliRequest, ids: readonly string[] | undefined): void {
  for (const id of ids ?? []) {
    request.toolUses.seen.add(id);
    const held = request.toolUses.held.get(id);
    if (!held) continue;
    request.toolUses.held.delete(id);
    for (const release of held) release();
  }
}

/**
 * 交给界面之前，等 CLI 输出里出现这次调用的块（调用之前的文字都在它前面，已经发出去了）。
 * 端点自己编的 id（b<序号>-<随机后缀>，CLI 没带 _meta）对不上任何块，不等；重复 id 的「#2」后缀按原 id 等
 */
function whenToolUseSeen(request: CliRequest, callId: string, then: () => void): () => void {
  const id = callId.replace(/#\d+$/, "");
  if (/^b\d+-[0-9a-f]+$/.test(callId) || request.toolUses.seen.has(id)) {
    then();
    return () => {};
  }
  let done = false;
  const release = (): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    then();
  };
  const timer = setTimeout(release, TOOL_SYNC_MS);
  request.toolUses.held.set(id, [...(request.toolUses.held.get(id) ?? []), release]);
  return () => {
    done = true;
    clearTimeout(timer);
  };
}

/**
 * 一次桥接来的调用 → 渲染进程：发 tool-call，等 cli_tool_result。被中止（超时、CLI 取消、这一轮结束）时发 tool-cancel，
 * 端点那边已经答复了脚本，这里的返回值不再用
 */
function relayCall(request: CliRequest, call: BridgeCall, out: Out): Promise<BridgeToolResult> {
  return new Promise<BridgeToolResult>((resolve) => {
    let shown = false;
    let stopWaiting = (): void => {};
    const settle = (result: BridgeToolResult): void => {
      if (request.calls.get(call.callId) !== settle) return;
      request.calls.delete(call.callId);
      call.signal.removeEventListener("abort", onAbort);
      resolve(result);
      request.onCallsChanged?.();
    };
    const onAbort = (): void => {
      if (request.calls.get(call.callId) !== settle) return;
      request.calls.delete(call.callId);
      stopWaiting();
      const why = bridgeAbortOf(call.signal);
      // 还没交给界面就被中止：界面不知道这次调用，什么都不用说
      if (shown) out({ type: "tool-cancel", callId: call.callId, reason: why?.kind ?? "run-ended", ...(why?.detail ? { message: why.detail } : {}) });
      resolve({ content: [{ type: "text", text: "cancelled" }], isError: true });
      request.onCallsChanged?.();
    };
    request.calls.set(call.callId, settle);
    request.onCallsChanged?.();
    if (call.signal.aborted) {
      onAbort();
      return;
    }
    call.signal.addEventListener("abort", onAbort, { once: true });
    stopWaiting = whenToolUseSeen(request, call.callId, () => {
      if (request.calls.get(call.callId) !== settle) return;
      shown = true;
      out({ type: "tool-call", callId: call.callId, name: call.name, input: call.args });
    });
  });
}

/** 开这一轮的端点。node / server.js 缺了、监听失败：工具没能启动 */
async function prepareBridge(request: CliRequest, tools: CliToolSpec[], out: Out): Promise<RunBridge> {
  if (bridgeRuntimeProblem()) {
    throw new BridgeUnavailable("runtime_missing", "ScreenMemo 的工具组件不完整（找不到 node 或 cli-bridge/server.js）");
  }
  let endpoint: BridgeEndpoint;
  try {
    endpoint = await openBridge({
      tools,
      serverName: CLAUDE_SERVER_NAME,
      appVersion: process.env.npm_package_version ?? "0.1.0",
      onCall: (call) => relayCall(request, call, out),
      log: (line) => cliLog(line),
    });
  } catch (error) {
    throw new BridgeUnavailable("endpoint_failed", message(error));
  }
  request.bridge = endpoint;
  assertActive(request);
  const { command, args } = bridgeCommand();
  return {
    endpoint,
    command,
    args,
    toolTimeoutMs: Math.max(...tools.map((tool) => tool.timeoutMs)),
    actionTools: tools.some((tool) => !tool.readOnly),
  };
}

/**
 * cli_tool_result：渲染进程执行完一次调用，结果交回端点（按 §2.5 的上限清洗）。只收发起这一轮的那个渲染进程的；
 * 调用已经超时 / 被取消 / 这一轮已经结束的不收
 */
function cliToolResult(args: Record<string, any> | undefined, context?: CommandContext): { accepted: boolean } {
  const request = requests.get(String(args?.requestId ?? ""));
  if (!request) return { accepted: false };
  if (request.ownerId !== undefined && context?.senderId !== request.ownerId) return { accepted: false };
  const settle = request.calls.get(String(args?.callId ?? ""));
  if (!settle) return { accepted: false };
  settle(sanitizeToolResult(args?.result));
  return { accepted: true };
}

/* ---------------- cli_run：对话 ---------------- */

async function runCliChat(args: CliRunArgs, context?: CommandContext): Promise<void> {
  return runRequest(args.requestId, async (request) => {
    request.ownerId = context?.senderId;
    const offGone = cancelWhenSenderGone(context, args.requestId);
    const out = output(request, context);
    try {
      const tools = toolSpecs(args.tools);
      const bridge = tools.length > 0 ? await prepareBridge(request, tools, out) : null;
      if (args.kind === "codex") {
        await runCodexWithEffort(args, request, out, false, bridge);
      } else {
        await loadMemo();
        const run = { ...args, effort: claudeRunEffort(args.path, args.model, args.effort) };
        if (bridge) await runClaudeTools(run, request, out, bridge);
        else await runClaudeChat(run, request, out);
      }
      assertActive(request);
      out({ type: "done", ok: true });
    } catch (error) {
      out(errorEvent(request, error));
    } finally {
      offGone();
    }
  });
}

function parserError(parser: ClaudeChatParser): Error {
  return parser.errorCode ? new CodedCliError(parser.errorCode, parser.error ?? "") : new Error(parser.error);
}

/** 不带工具的 Claude 对话（对话压缩等）：旧版 CLI 不认某个参数时用最少的参数再试一次 */
async function runClaudeChat(args: CliRunArgs, request: CliRequest, out: Out): Promise<void> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  const mcpConfigPath = await emptyMcpConfigPath();
  const env = claudeSpawnEnv(process.env, { path });
  for (const minimal of [false, true]) {
    assertActive(request);
    const argv = claudeChatArgv({ minimal, images: args.images?.length ?? 0, mcpConfigPath, model: args.model, effort: args.effort });
    const owned = startProcess(args.path, argv, { cwd, env });
    const parser = new ClaudeChatParser({ tools: false });
    let emitted = false;
    const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
    const reader = lines[Symbol.asyncIterator]();
    try {
      await attachChild(request, owned);
      await writePrompt(owned.child, args.prompt);
      for await (const line of reader) {
        assertActive(request);
        for (const event of parser.push(line).events) {
          if (event.type === "delta") emitted = true;
          out(event);
        }
      }
      const result = await owned.closed;
      assertActive(request);
      if (result.error) throw result.error;
      if (parser.error) throw parserError(parser);
      if (emitted) {
        // 回答写到一半进程就死了（崩溃、被杀）：没有 result 行、退出码不是 0。已经输出的留着，但要报错，不能当成正常写完
        if (!parser.sawResult && (result.code !== 0 || result.signal)) throw new Error(exitMessage("Claude Code CLI", owned.stderr, result));
        if (parser.usage) out({ type: "usage", usage: parser.usage });
        return;
      }
      // stderr 里的警告（哪怕带 unrecognized 字样）不是「旧版 CLI 不认识参数」，只看去掉警告后的原因
      const reason = stderrReason(owned.stderr);
      if (!minimal && looksLikeBadFlag(reason)) continue;
      if (result.code !== 0 || result.signal) throw new Error(exitMessage("Claude Code CLI", owned.stderr, result));
      throw new Error(reason || "CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）");
    } finally {
      lines.close();
      await releaseChild(request, owned);
    }
  }
}

/**
 * 带工具的 Claude 对话：这一轮的 mcp.json（只有 ScreenMemo）和 system.md 写进 runs/<id>；端点地址和令牌只在 claude 的环境里。
 * init 行没报我们的服务 connected（或工具清单里没有）：停掉进程，这一轮报「工具没能启动」。
 * 参数被拒：--system-prompt-file 不认就去掉它、把系统提示放回 stdin 开头再跑一次；别的参数不认 = CLI 太旧，工具没能启动
 */
async function runClaudeTools(args: CliRunArgs, request: CliRequest, out: Out, bridge: RunBridge): Promise<void> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  const runDir = await createRunDir(request, args.requestId);
  const mcpConfigPath = join(runDir, "mcp.json");
  await writeFile(mcpConfigPath, claudeMcpConfig(bridge.command, bridge.args), { encoding: "utf8", mode: 0o600 });
  const system = args.system?.trim() ? args.system : "";
  const systemFile = system ? join(runDir, "system.md") : null;
  if (systemFile) await writeFile(systemFile, system, { encoding: "utf8", mode: 0o600 });
  const env = claudeSpawnEnv(process.env, { path, bridgeEnv: bridge.endpoint.env, toolTimeoutMs: bridge.toolTimeoutMs });
  const images = args.images?.length ?? 0;
  for (const useSystemFile of systemFile ? [true, false] : [false]) {
    assertActive(request);
    const argv = claudeToolArgv({ mcpConfigPath, systemPromptFile: useSystemFile ? systemFile : null, images, model: args.model, effort: args.effort });
    const prompt = system && !useSystemFile ? `${system}\n\n${args.prompt}` : args.prompt;
    const owned = startProcess(args.path, argv, { cwd, env });
    const parser = new ClaudeChatParser({ tools: true, serverName: CLAUDE_SERVER_NAME });
    let failure: BridgeUnavailable | null = null;
    const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
    const reader = lines[Symbol.asyncIterator]();
    try {
      await attachChild(request, owned);
      await writePrompt(owned.child, prompt);
      for await (const line of reader) {
        assertActive(request);
        const step = parser.push(line);
        if (step.init && !step.init.ok) {
          failure = new BridgeUnavailable(step.init.reason, step.init.message);
          break;
        }
        for (const event of step.events) out(event);
        // 先发这一行的文字，再放行等着这个调用块的桥接调用
        markToolUses(request, step.toolUses);
      }
      // 工具没起来：不等它去调模型，finally 里停掉整棵进程树
      if (failure) throw failure;
      const result = await owned.closed;
      assertActive(request);
      if (result.error) throw result.error;
      if (parser.deniedCalls > 0) cliLog(`cli: Claude Code denied ${parser.deniedCalls} ScreenMemo tool call(s) (the user's permission rules)`);
      if (parser.error) throw parserError(parser);
      if (request.streamed) {
        if (!parser.sawResult && (result.code !== 0 || result.signal)) throw new Error(exitMessage("Claude Code CLI", owned.stderr, result));
        if (parser.usage) out({ type: "usage", usage: parser.usage });
        return;
      }
      if (!parser.sawInit) {
        const reason = stderrReason(owned.stderr);
        if (looksLikeBadFlag(reason)) {
          if (useSystemFile && /system-prompt/i.test(reason)) continue;
          throw new BridgeUnavailable("flags_rejected", reason);
        }
      }
      if (result.code !== 0 || result.signal) throw new Error(exitMessage("Claude Code CLI", owned.stderr, result));
      throw new Error(stderrReason(owned.stderr) || "CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）");
    } finally {
      lines.close();
      await releaseChild(request, owned);
    }
  }
}

function extractJsonBlock(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return text.slice(start, index + 1);
  }
  return undefined;
}

function firstChars(primary: string, fallback: string): string {
  return Array.from((primary.trim() ? primary : fallback).trim()).slice(0, 300).join("");
}

/** 结构化调用（动态归纳、合并总结）也锁定：不留会话记录、不跑 hooks、权限模式固定、只认空的 MCP 配置文件 */
function claudeJsonArgv(args: CliJsonArgs, mcpConfigPath: string, minimal: boolean): string[] {
  // 纯文字的结构化调用（合并总结）没有图：不放开 Read，也不 --add-dir 一个空目录
  const readImages = !!args.addDir;
  const argv = ["-p", "--output-format", "stream-json", "--verbose"];
  if (!minimal) argv.push("--no-session-persistence", "--permission-mode", "default", "--settings", CLAUDE_SETTINGS);
  argv.push("--json-schema", args.schema, "--tools", readImages ? "Read" : "", ...(readImages ? ["--add-dir", args.addDir] : []), "--max-turns", String(args.maxTurns), "--strict-mcp-config", "--mcp-config", mcpConfigPath);
  if (args.model?.trim()) argv.push("--model", args.model.trim());
  if (args.effort) argv.push("--effort", args.effort);
  return argv;
}

async function runClaudeJson(args: CliJsonArgs, request: CliRequest, out: Out): Promise<CliJsonResult> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  const mcpConfigPath = await emptyMcpConfigPath();
  const env = claudeSpawnEnv(process.env, { path });
  for (const minimal of [false, true]) {
    assertActive(request);
    const owned = startProcess(args.path, claudeJsonArgv(args, mcpConfigPath, minimal), { cwd, env });
    const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
    const reader = lines[Symbol.asyncIterator]();
    let raw = "";
    let result: any;
    let sawAny = false;
    try {
      await attachChild(request, owned);
      await writePrompt(owned.child, args.prompt);
      for await (const line of reader) {
        assertActive(request);
        raw += `${line}\n`;
        const value = parseLine(line);
        if (!value) continue;
        sawAny = true;
        // 只认 result 行：--verbose 的第一行是 {type:"system",subtype:"init"}，别的 system 行也带 subtype
        if (value.type === "result") result = value;
        if (value.type === "assistant" && Array.isArray(value.message?.content)) {
          for (const part of value.message.content) {
            if (part.type === "tool_use") out({ type: "progress", text: "正在读取截图…" });
            else if (typeof part.text === "string") out({ type: "delta", text: part.text });
          }
        }
      }
      const closed = await owned.closed;
      assertActive(request);
      if (closed.error) throw closed.error;
      if (!result) {
        // 旧版 CLI 不认识新加的锁定参数：一行 JSON 都没出就退出了，用最少的参数再试一次
        if (!minimal && !sawAny && looksLikeBadFlag(stderrReason(owned.stderr))) continue;
        // 没出 result 行就退出了：退出码不是 0 就是进程提前退出（哪怕已经输出过 init 等行），报退出码和 stderr 里的原因
        if (closed.code !== 0 || closed.signal) throw new Error(exitMessage("Claude Code CLI", owned.stderr, closed));
        throw new Error(`CLI 输出不是 JSON：${firstChars(raw, stderrReason(owned.stderr))}`);
      }
      const error = claudeResultError(result);
      if (error) throw new Error(error.message);
      const output = result.structured_output !== undefined && result.structured_output !== null
        ? JSON.stringify(result.structured_output)
        : extractJsonBlock(typeof result.result === "string" ? result.result : "");
      if (!output) throw new Error(`CLI 未产出结构化结果：${firstChars(typeof result.result === "string" ? result.result : "", stderrReason(owned.stderr))}`);
      return { output, usage: claudeUsage(result) };
    } finally {
      lines.close();
      await releaseChild(request, owned);
    }
  }
  throw new Error("CLI 没有返回任何内容");
}

/* ---------------- Codex app-server ---------------- */

/**
 * `codex features list`（一次进程启动、不调模型）。只记住读到了的清单，按可执行文件的大小和修改时间认（原地换了文件就重读）；
 * 读不到（超时、退出码不是 0、一行都认不出）不记：冷启动时一次超时不能让之后每一轮都少了 shell / exec / view_image 的锁定
 */
const featureMemo = new Map<string, { stamp: string; features: Promise<CodexFeatures | null> }>();
const FEATURE_LIST_TIMEOUT_MS = 15_000;

async function fileStamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "";
  }
}

/**
 * `codex features list` 起不来（spawn 失败：可执行文件被卸载 / 挪走）或自己报错退出（退出码不是 0：config.toml 坏了之类）：
 * 和 app-server 起不来是同一回事，照实报原因（界面按「启动 … 失败：」「… 提前退出（退出码 …）：…」认），不说成「清单读不到」
 */
class CodexLaunchError extends Error {
  constructor(message: string, readonly spawn: boolean) {
    super(message);
    this.name = "CodexLaunchError";
  }
}

async function codexFeatures(path: string, opts: { fresh?: boolean } = {}): Promise<CodexFeatures | null> {
  const key = pathKey("codex", path);
  const stamp = await fileStamp(path);
  const cached = featureMemo.get(key);
  if (cached && cached.stamp === stamp && !opts.fresh) return cached.features;
  // 起不来 / 报错退出的照实往外抛；别的意外（读输出出错之类）当读不到
  const entry = { stamp, features: readCodexFeatures(path).catch((error) => (error instanceof CodexLaunchError ? Promise.reject(error) : null)) };
  featureMemo.set(key, entry);
  try {
    const features = await entry.features;
    if (!features && featureMemo.get(key) === entry) featureMemo.delete(key);
    return features;
  } catch (error) {
    if (featureMemo.get(key) === entry) featureMemo.delete(key);
    throw error;
  }
}

/**
 * 这一轮要传的功能清单：读不到（超时、认不出）或报错退出就马上重读一次；还是读不到 = 没法锁定，返回 null（调用方不跑）；
 * 还是报错退出 / 根本起不来（不重读）：抛出原因
 */
async function codexLockdownFeatures(path: string, opts: { fresh?: boolean } = {}): Promise<CodexFeatures | null> {
  try {
    const features = await codexFeatures(path, opts);
    if (features) return features;
  } catch (error) {
    if (!(error instanceof CodexLaunchError) || error.spawn) throw error;
  }
  cliLog("cli: codex features list unavailable; reading it once more");
  return codexFeatures(path, { fresh: true });
}

/** 记住的功能清单里有这个 Codex 不认的名字（原地升级过 Codex，app-server 一启动就以「Unknown feature flag」退出）：重读清单再跑一次 */
class StaleFeatureList extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleFeatureList";
  }
}

async function readCodexFeatures(path: string): Promise<CodexFeatures | null> {
  const shell = await loginShellPath();
  const cwd = await cliSandboxDir();
  const owned = startProcess(path, ["features", "list"], { cwd, env: codexSpawnEnv(process.env, { path: shell }) });
  let text = "";
  owned.child.stdout.on("data", (chunk: string) => { text += chunk; });
  let timer: NodeJS.Timeout | undefined;
  try {
    try {
      await owned.started;
    } catch (error) {
      // 和 app-server 起不来同一句（全角冒号：界面按它认，settings/ai/util.tsx cliReasonText）
      throw new CodexLaunchError(`启动 Codex app-server 失败：${message(error)}`, true);
    }
    owned.child.stdin.end();
    const result = await Promise.race([
      owned.closed,
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), FEATURE_LIST_TIMEOUT_MS))),
    ]);
    if (!result) return null;
    if (result.code !== 0) throw new CodexLaunchError(exitMessage("Codex", owned.stderr, result), false);
    const features = parseFeatureList(text);
    return features.size > 0 ? features : null;
  } finally {
    if (timer) clearTimeout(timer);
    await stopChild(owned);
  }
}

/** app-server 带着关掉多代理的模型目录一启动就退出（目录文件坏了 / 被删了 / 新版 Codex 不认这个格式）：不带目录再跑一次 */
class RejectedCatalog extends Error {
  constructor(message: string, readonly choice: CatalogChoice) {
    super(message);
    this.name = "RejectedCatalog";
  }
}

/**
 * 关掉多代理的模型目录（-c model_catalog_json，见 codexCatalogWithoutMultiAgent）。来源是 `codex debug models`（不调模型；
 * 可能顺手刷新一次远端目录，最多等 FEATURE_LIST_TIMEOUT_MS），按可执行文件（路径 + 文件戳）记：
 * - 读到了：记 catalogTtlMs（1 小时）；过期以后这一轮先接着用旧的，后台再读一次，不让轮次等它；
 * - 不支持（退出码不是 0、输出认不出）：记到可执行文件变了为止；超时 / 起不来：记 CATALOG_RETRY_MS。读不到就不传目录，照旧跑
 *   （多代理还开着，ScreenMemo 这边仍只认根线程的输出），但不会每一轮都再起一个注定失败的进程、再等一遍超时。
 * 每份来源按「从缓存补进来的那个模型」（"" = 只有 debug models）各写一个文件（数据目录下 cli-catalog/）：别的轮次的 app-server
 * 可能正开着旧文件，Windows 上不能原地替换。app-server 带着某个文件一启动就退出：这份来源内不再传它（不是每一轮都重来一遍
 * debug models + 一次注定失败的启动 + 一个新文件）
 */
interface CatalogSource {
  debugText: string;
  slugs: Set<string>;
}
interface CatalogFile {
  path: string;
  slugs: Set<string>;
}
interface CatalogEntry {
  stamp: string;
  /** 过了这个时间要重读（来源还没读完时是 Infinity） */
  until: number;
  source: Promise<CatalogSource | null>;
  files: Map<string, Promise<CatalogFile | null>>;
  /** app-server 带着它一启动就退出过的文件（按 variant） */
  rejected: Set<string>;
  refreshing: boolean;
}
/** runCodexOnce 这一轮用的目录（被拒时按它记） */
interface CatalogChoice {
  entry: CatalogEntry;
  variant: string;
  path: string;
}

const catalogMemo = new Map<string, CatalogEntry>();
/** 交给过 app-server 的目录文件 → 最近一次交出去的时间（清理时不删两小时内用过的） */
const catalogUsed = new Map<string, number>();
const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_RETRY_MS = 10 * 60_000;
const CATALOG_KEEP_MS = 2 * 60 * 60_000;
let catalogTtlMs = CATALOG_TTL_MS;
let catalogSequence = 0;
/** 测试用：缩短目录来源的有效期（null 恢复 1 小时） */
export function __setCodexCatalogTtl(ms: number | null): void {
  catalogTtlMs = ms ?? CATALOG_TTL_MS;
}

const fileExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

async function readCatalogSource(path: string): Promise<{ source: CatalogSource | null; keepMs: number }> {
  const shell = await loginShellPath();
  const cwd = await cliSandboxDir();
  const owned = startProcess(path, ["debug", "models"], { cwd, env: codexSpawnEnv(process.env, { path: shell }) });
  let text = "";
  owned.child.stdout.on("data", (chunk: string) => { text += chunk; });
  let timer: NodeJS.Timeout | undefined;
  try {
    await owned.started;
    owned.child.stdin.end();
    const result = await Promise.race([
      owned.closed,
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), FEATURE_LIST_TIMEOUT_MS))),
    ]);
    if (!result) return { source: null, keepMs: CATALOG_RETRY_MS };
    const catalog = result.code === 0 ? codexCatalogWithoutMultiAgent(text) : null;
    // 没有 debug models（旧版）/ 输出认不出：同一个可执行文件再跑也一样
    if (!catalog) return { source: null, keepMs: Infinity };
    return { source: { debugText: text, slugs: new Set(catalog.slugs) }, keepMs: catalogTtlMs };
  } finally {
    if (timer) clearTimeout(timer);
    await stopChild(owned);
  }
}

function newCatalogEntry(path: string, stamp: string): CatalogEntry {
  const entry: CatalogEntry = { stamp, until: Infinity, source: Promise.resolve(null), files: new Map(), rejected: new Set(), refreshing: false };
  entry.source = readCatalogSource(path)
    .catch(() => ({ source: null, keepMs: CATALOG_RETRY_MS }))
    .then(({ source, keepMs }) => {
      entry.until = Date.now() + keepMs;
      return source;
    });
  return entry;
}

async function codexCatalogEntry(path: string): Promise<CatalogEntry> {
  const key = pathKey("codex", path);
  const stamp = await fileStamp(path);
  const cached = catalogMemo.get(key);
  if (cached && cached.stamp === stamp) {
    if (Date.now() < cached.until) return cached;
    // 过期了：读到过的这一轮先接着用，后台重读（读到了才换；没读到就过一会儿再试）
    if (await cached.source) {
      if (!cached.refreshing) {
        cached.refreshing = true;
        const next = newCatalogEntry(path, stamp);
        void next.source.then((source) => {
          cached.refreshing = false;
          if (catalogMemo.get(key) !== cached) return;
          if (source) catalogMemo.set(key, next);
          else cached.until = Date.now() + CATALOG_RETRY_MS;
        });
      }
      return cached;
    }
  }
  const entry = newCatalogEntry(path, stamp);
  catalogMemo.set(key, entry);
  return entry;
}

/**
 * 这一轮用的目录文件。model 在 debug models 里：整份 debug models（variant ""）；不在、但 fromCache（用户自己选的模型）：
 * 从 models_cache.json 补这一个（variant = model）。拿不到 / 被拒过：null
 */
async function codexCatalogFor(path: string, model: string, opts: { fromCache: boolean }): Promise<CatalogChoice | null> {
  const entry = await codexCatalogEntry(path);
  const source = await entry.source;
  if (!source) return null;
  const variant = source.slugs.has(model) ? "" : opts.fromCache ? model : null;
  if (variant === null || entry.rejected.has(variant)) return null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let job = entry.files.get(variant);
    if (!job) {
      job = writeCatalogFile(path, source, variant).catch(() => null);
      entry.files.set(variant, job);
    }
    const file = await job;
    if (!file || !file.slugs.has(model)) return null;
    // 文件被删了（别处清理过数据目录）：再写一份
    if (!(await fileExists(file.path))) {
      if (entry.files.get(variant) === job) entry.files.delete(variant);
      continue;
    }
    catalogUsed.set(file.path, Date.now());
    return { entry, variant, path: file.path };
  }
  return null;
}

async function writeCatalogFile(path: string, source: CatalogSource, variant: string): Promise<CatalogFile | null> {
  const cacheText = variant ? await readText(join(codexHomeDir(), "models_cache.json")) : null;
  const catalog = codexCatalogWithoutMultiAgent(source.debugText, cacheText, variant || null);
  if (!catalog || (variant && !catalog.slugs.includes(variant))) return null;
  const dir = join(dataDir(), "cli-catalog");
  await mkdir(dir, { recursive: true });
  const prefix = createHash("sha1").update(pathKey("codex", path)).digest("hex").slice(0, 12);
  const file = join(dir, `${prefix}-${Date.now()}-${catalogSequence++}.json`);
  await writeFile(file, catalog.json, "utf8");
  await cleanCatalogDir(dir, file);
  return { path: file, slugs: new Set(catalog.slugs) };
}

/**
 * 删掉 cli-catalog/ 下两小时没交给过 app-server 的目录文件（按文件名里的时间和这次运行里最近一次使用算）。
 * 不分可执行文件：换了路径的 Codex（npm prefix 变了、按版本号装的目录）留下的也删；认不出名字的文件不碰
 */
async function cleanCatalogDir(dir: string, keep: string): Promise<void> {
  const now = Date.now();
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const made = Number(/^[0-9a-f]{12}-(\d+)(?:-\d+)?\.json$/.exec(name)?.[1] ?? NaN);
    const file = join(dir, name);
    if (!Number.isFinite(made) || file === keep) continue;
    if (now - Math.max(made, catalogUsed.get(file) ?? 0) <= CATALOG_KEEP_MS) continue;
    await rm(file, { force: true }).catch(() => {});
    catalogUsed.delete(file);
  }
}

/** app-server 带着这份目录一启动就退出：这份来源内不再传它（文件不见了的话只是下次重写） */
async function rejectCatalog(choice: CatalogChoice): Promise<void> {
  if (await fileExists(choice.path)) choice.entry.rejected.add(choice.variant);
  else choice.entry.files.delete(choice.variant);
}

/** 等一个不归这一轮所有的任务（共享的 debug models 进程）：这一轮被取消就不等了 */
async function whileActive<T>(request: CliRequest, job: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    const check = (): void => {
      try {
        assertActive(request);
        timer = setTimeout(check, 100);
      } catch (error) {
        reject(error);
      }
    };
    check();
  });
  try {
    return await Promise.race([job, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function rpcError(value: any): string | undefined {
  if (value.error === undefined || value.error === null) return undefined;
  return typeof value.error.message === "string" ? value.error.message : typeof value.error === "string" ? value.error : "Codex app-server 返回错误";
}

/** 我们发给 app-server 的请求 id */
const RPC = { initialize: 1, configRead: 2, threadStart: 3, turnStart: 4 } as const;

/**
 * 跑一轮 Codex（对话或结构化）。顺序：initialize → initialized → config/read → thread/start（关掉用户配的每台 MCP 服务、
 * 带工具时加上我们的）→ 带工具时等我们的服务 ready（最多 22 秒）→ turn/start。
 * stdout 的每一行先按 method 分：服务端的请求马上答（不然这一轮卡住），答复只认我们的 1–4 号，其余是通知
 */
async function runCodexOnce(
  args: CliRunArgs | CliJsonArgs,
  request: CliRequest,
  out: Out,
  structured: boolean,
  effort: string,
  bridge: RunBridge | null,
  opts: {
    freshFeatures?: boolean;
    noCatalog?: boolean;
    /** 按哪个模型挑目录（选的模型 / config.toml 的 / 列表里标了默认的）；空 = 不知道 Codex 会用哪个，不传目录 */
    catalogModel?: string;
    /** 这个模型是用户自己选的：debug models 里没有时可以从 models_cache.json 补它（默认模型不补，免得改了 Codex 挑默认模型的结果） */
    catalogFromCache?: boolean;
  } = {},
): Promise<CliJsonResult> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  let schema: unknown;
  if (structured) {
    try { schema = JSON.parse((args as CliJsonArgs).schema); }
    catch (error) { throw new Error(`JSON Schema 无效: ${message(error)}`); }
  }
  // 关掉多代理的模型目录和功能清单一起读（各起一个不调模型的 codex 进程）。只在这一轮的模型在目录里时才传：
  // 不在目录里的模型 Codex 会退回通用元数据（实测 D6），比开着多代理更糟
  const catalogJob = opts.noCatalog || !opts.catalogModel
    ? Promise.resolve(null)
    : codexCatalogFor(args.path, opts.catalogModel, { fromCache: !!opts.catalogFromCache }).catch(() => null);
  // 锁定（关 shell / exec / view_image / memories …）靠功能清单：读不到就不跑，不能只带那六个基本的 --disable 去跑
  // （read-only 沙箱照样能读 cwd 旁边的 screenmemo.db 和截图，绕过排除规则）
  const features = await codexLockdownFeatures(args.path, { fresh: opts.freshFeatures });
  assertActive(request);
  if (!features) {
    cliLog("cli: codex features list unavailable; the run is refused (no lockdown)");
    if (bridge) throw new BridgeUnavailable("lockdown_unavailable", CODEX_LOCKDOWN_TEXT);
    throw new Error(CODEX_LOCKDOWN_TEXT);
  }
  // 第一次读目录时要等 debug models（共享的进程，不归这一轮）：这一轮被取消就不等了
  const choice = await whileActive(request, catalogJob);
  assertActive(request);
  const catalog = choice?.path ?? null;
  if (!catalog && !opts.noCatalog) cliLog(`cli: codex model catalog without multi-agent unavailable for ${opts.catalogModel || "(default model)"}; sub-agents stay possible, only the root thread is read`);
  // 档位只在选了的时候按轮次传（turn/start.effort）；没选就不覆盖，用 Codex 自己的 config.toml。
  // 模型目录只能走 argv（放进 thread/start 的 config 不生效，实测 aiux/prefix B2）
  const argv = ["app-server", "--stdio", ...codexDisableFlags(features), ...(catalog ? codexCatalogFlag(catalog) : [])];
  assertActive(request);
  const owned = startProcess(args.path, argv, { cwd, env: codexSpawnEnv(process.env, { path, bridgeEnv: bridge?.endpoint.env }) });
  const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  const parser = new CodexChatParser({ structured });
  let completed = false;
  let threadId: string | null = null;
  let ready = !bridge;
  let turnStarted = false;
  let readyTimer: NodeJS.Timeout | undefined;
  /** 等 ready 超时（计时器里写，循环里读） */
  const startup: { failure: BridgeUnavailable | null } = { failure: null };
  /** 精简用的线程配置被这个版本的 Codex 拒了：不精简再开一次线程（只一次） */
  let threadTrim = true;
  let startThread: ((trim: boolean) => Promise<void>) | null = null;
  /**
   * 回答写完后等 turn/completed（见 CODEX_QUIET_FINISH_MS）。规则：根线程写完了一段回答（final_answer 等 10 秒，没标 phase 等 60 秒）、
   * 根线程上没有开着的条目（工具调用、exec、等子代理 …）、工具桥上没有没回的调用——三条一直成立到时间到，就关掉读取、按写完收尾。
   * 中间又开始了新条目 / 来了新的工具调用就撤掉计时，重新等。工具桥上的调用（Codex 不一定报条目）开始、答完、被中止都重新算一遍：
   * 调用在的时候不计时，答完以后从答完的那一刻重新计（调用期间来了又走的也一样，不从回答写完那一刻算）。
   * 都不满足、但回答已经写完（没标 phase 的回答之后一直没有用量之类）：按 CODEX_QUIET_FINISH_STALLED_MS 兜底
   */
  type QuietKind = "final" | "unknown" | "stalled";
  const quiet: { timer?: NodeJS.Timeout; kind: QuietKind | null; fired: boolean } = { kind: null, fired: false };
  const quietKind = (): QuietKind | null => {
    if (request.calls.size > 0) return null;
    return parser.quietFinish ?? (parser.quietFallback ? "stalled" : null);
  };
  const watchQuiet = (restart = false): void => {
    if (quiet.fired) return;
    const kind = quietKind();
    if (kind === quiet.kind && !restart) return;
    if (quiet.timer) clearTimeout(quiet.timer);
    quiet.timer = undefined;
    quiet.kind = kind;
    if (!kind) return;
    const ms = codexQuietMs[kind];
    quiet.timer = setTimeout(() => {
      quiet.timer = undefined;
      if (quietKind() !== kind) {
        // 期间情况变了（照理每次变化都已经重新算过）：按现在的情况重新计，不就此放弃
        quiet.kind = null;
        watchQuiet();
        return;
      }
      quiet.fired = true;
      cliLog(`cli: codex sent no turn/completed within ${ms} ms after the ${kind === "final" ? "final answer" : "answer"}; finishing the turn`);
      lines.close();
    }, ms);
  };
  // 工具桥上的调用来了 / 答完了 / 被中止了：重新算（调用答完以后从这一刻重新计时）
  const onCallsChanged = (): void => watchQuiet(true);
  request.onCallsChanged = onCallsChanged;
  const startTurn = async (): Promise<void> => {
    if (turnStarted || !threadId || !ready) return;
    turnStarted = true;
    if (readyTimer) clearTimeout(readyTimer);
    const input = [
      { type: "text", text: args.prompt, ...(structured ? { text_elements: [] } : {}) },
      ...(args.images ?? []).map((image) => ({ type: "localImage", path: image })),
    ];
    await writeJsonLine(owned.child, {
      method: "turn/start",
      id: RPC.turnStart,
      params: { threadId, input, summary: "none", ...(effort ? { effort } : {}), ...(structured ? { outputSchema: schema } : {}) },
    });
  };
  try {
    await attachChild(request, owned, "启动 Codex app-server 失败");
    await writeJsonLine(owned.child, {
      method: "initialize",
      id: RPC.initialize,
      params: {
        clientInfo: { name: "screenmemo", title: "ScreenMemo", version: process.env.npm_package_version ?? "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    events: for await (const line of reader) {
      assertActive(request);
      if (startup.failure) break;
      const value = parseLine(line);
      if (!value) continue;
      const route = routeCodexLine(value);
      if (route.kind === "request") {
        await writeJsonLine(owned.child, { id: route.id, ...answerCodexRequest(route.method) });
        continue;
      }
      if (route.kind === "response") {
        switch (route.id) {
          case RPC.initialize: {
            if (route.error) throw new Error(route.error);
            await writeJsonLine(owned.child, { method: "initialized" });
            await writeJsonLine(owned.child, { method: "config/read", id: RPC.configRead, params: { includeLayers: false, cwd } });
            break;
          }
          case RPC.configRead: {
            // 读不到配置 = 没法关掉用户配的 MCP 服务和联网搜索（approvalPolicy 是 never，只读的工具直接就能调）：
            // 带工具时报工具没能启动（CLI 太旧）；不带工具的一轮、结构化调用（动态归纳带着截图）也不跑
            if (route.error) {
              if (bridge) throw new BridgeUnavailable("protocol_unsupported", route.error);
              throw new Error(CODEX_CONFIG_TEXT);
            }
            const info = codexConfigInfo(route.result);
            parser.serverName = bridge ? pickServerName(info.servers) : null;
            const ours = bridge && parser.serverName
              ? { name: parser.serverName, command: bridge.command, args: bridge.args, toolTimeoutMs: bridge.toolTimeoutMs, actionTools: bridge.actionTools }
              : null;
            // 没有一个精简用的键是这个 Codex 认识的：被拒也不是精简的锅，不用再试
            if (Object.keys(codexTrimConfig(info.keys)).length === 0) threadTrim = false;
            startThread = async (trim: boolean) => {
              const config = codexThreadConfig({ userServers: info.servers, ours, knownKeys: info.keys, trim });
              await writeJsonLine(owned.child, {
                method: "thread/start",
                id: RPC.threadStart,
                params: {
                  model: args.model?.trim() || null,
                  cwd,
                  approvalPolicy: "never",
                  sandbox: "read-only",
                  ephemeral: true,
                  ...(Object.keys(config).length > 0 ? { config } : {}),
                  ...(structured ? {
                    // 语言中立：输出语言由提示词决定（用户来自世界各地，界面语言不一定是中文）
                    baseInstructions: "You are ScreenMemo's local summarisation executor. Complete only the current structured task; do not call tools.",
                    developerInstructions: "Follow the outputSchema exactly. Use only the input text and any attached images. Do not call tools or read other files. Write in the language the task asks for.",
                  } : bridge && args.system?.trim() ? { developerInstructions: args.system } : {}),
                },
              });
            };
            await startThread(threadTrim);
            break;
          }
          case RPC.threadStart: {
            if (route.error) {
              // 这个版本的 Codex 改了某个精简用配置项的类型（failed to load configuration）：不精简再开一次线程，只一次
              if (threadTrim && startThread && /failed to load configuration/i.test(route.error)) {
                threadTrim = false;
                cliLog(`cli: codex rejected the trimmed thread config; starting the thread without it (${route.error.split("\n")[0]})`);
                await startThread(false);
                break;
              }
              // 带工具时线程配置被拒（多半是 CLI 太旧、不认这些配置）：工具没能启动
              if (bridge && /config|mcp_servers|web_search|tool_output/i.test(route.error)) throw new BridgeUnavailable("protocol_unsupported", route.error);
              throw new Error(route.error);
            }
            const id = (route.result as { thread?: { id?: unknown } } | undefined)?.thread?.id;
            if (typeof id !== "string" || !id) throw new Error("Codex app-server 未返回 thread id");
            threadId = id;
            // 之后只认这个线程的回答 / 轮次结束（子代理在别的线程上）
            parser.threadId = id;
            if (!structured) out({ type: "progress", text: "正在连接模型" });
            if (!ready && !readyTimer) {
              readyTimer = setTimeout(() => {
                startup.failure = new BridgeUnavailable("mcp_start_timeout", `no ready status within ${MCP_STARTUP_TIMEOUT_SEC} s`);
                void stopChild(owned);
              }, codexReadyWaitMs);
            }
            await startTurn();
            break;
          }
          case RPC.turnStart: {
            if (route.error) throw new Error(route.error);
            const turn = (route.result as { turn?: { id?: unknown } } | undefined)?.turn?.id;
            if (typeof turn === "string" && turn) parser.turnId = turn;
            break;
          }
          default:
            // 不是我们发的请求的答复：不管
            break;
        }
        continue;
      }
      if (route.kind !== "notification") continue;
      const step = parser.notification(route.method, route.params);
      if (step.startup) {
        if (step.startup.status === "ready" && !ready) {
          ready = true;
          out({ type: "tools", state: "ready" });
          await startTurn();
        } else if (step.startup.status === "failed" || step.startup.status === "cancelled") {
          throw new BridgeUnavailable("mcp_start_failed", step.startup.message || step.startup.status);
        }
      }
      if (step.leak) {
        // 锁定漏了（读文件、跑命令、联网、别的 MCP 服务、看图）：马上停掉整棵进程树（finally 里），这一轮报错，
        // 已经拿到的回答一律不用——不能把排除规则没筛过的内容当回答交出去
        cliLog(`cli: Codex produced a ${step.leak} item despite the lockdown; the run is stopped`);
        throw new Error(CODEX_LEAK_TEXT);
      }
      if (step.subAgent) cliLog(`cli: Codex started a sub-agent (${step.subAgent}); only the root thread's answer and turn end are used`);
      for (const event of step.events) out(event);
      markToolUses(request, step.toolUses);
      if (step.fail) throw new Error(step.fail);
      if (step.completed) {
        completed = true;
        break events;
      }
      watchQuiet();
    }
    // 回答写完后迟迟没有 turn/completed，按写完收尾（见 watchQuiet）
    if (quiet.fired && !startup.failure) completed = true;
    if (startup.failure) throw startup.failure;
    // stdout 在 turn/completed 之前就断了 = 进程真的退出了。先等它自己退出拿到退出码（杀掉的话退出码就不是它的了）。
    // 原因只从 stderr 里挑：Codex 每次启动都会在那儿打日志 / 配置提示，开头那段不是退出的原因。
    if (!completed) await waitClosed(owned, STOP_WAIT_MS);
    await releaseChild(request, owned);
    assertActive(request);
    const earlyExit = async () => parser.lastError || exitMessage("Codex app-server", owned.stderr, await owned.closed);
    if (structured) {
      if (!completed) throw new Error(await earlyExit());
      const raw = parser.answer.trim() ? parser.answer : parser.streamed;
      const output = extractJsonBlock(raw);
      if (!output) throw new Error(`Codex 未产出 JSON：${firstChars(raw, stderrReason(owned.stderr))}`);
      return { output, usage: parser.usageLast };
    }
    if (!parser.sawAnswerDelta && parser.answer) {
      out(parser.answerId ? { type: "delta", id: parser.answerId, text: parser.answer } : { type: "delta", text: parser.answer });
    }
    // 回答写到一半进程就退出了（崩溃、被杀）：已经输出的留着，但要报错，不能当成正常写完
    if (!completed) {
      // 工具在等 ready 时进程就退出了（脚本没起来、Codex 自己崩了）：还没有任何输出，算工具没能启动
      if (bridge && threadId && !ready && !request.streamed) throw new BridgeUnavailable("mcp_start_failed", await earlyExit());
      throw new Error(await earlyExit());
    }
    if (!parser.sawAnswerDelta && !parser.answer) throw new Error("Codex 没有返回内容");
    const usage = parser.usageTotal ?? parser.usageLast;
    if (usage) out({ type: "usage", usage });
    return { output: parser.answer || parser.streamed, usage };
  } catch (error) {
    // 线程还没开起来 app-server 就退出了：看是不是记住的功能清单过时了（原地升级过 Codex，新版不认里面的某个名字）。
    // 进程还活着（config/read 报错之类）就不是这种情况，只等一小会儿让退出码和 stderr 收齐
    if (!threadId && !request.streamed && !request.cancelled && !(error instanceof BridgeUnavailable)) {
      if (!owned.isClosed) await waitClosed(owned, 500);
      if (owned.isClosed && /unknown feature flag/i.test(owned.stderr)) throw new StaleFeatureList(message(error));
      // 带着模型目录、线程还没开就退出了（文件坏了 / 没了 / 新版不认；stderr 里不一定有 model_catalog_json 字样）：不带目录再跑一次
      if (owned.isClosed && choice) throw new RejectedCatalog(message(error), choice);
    }
    throw error;
  } finally {
    if (readyTimer) clearTimeout(readyTimer);
    if (request.onCallsChanged === onCallsChanged) request.onCallsChanged = undefined;
    quiet.fired = true;
    if (quiet.timer) clearTimeout(quiet.timer);
    lines.close();
    await releaseChild(request, owned);
  }
}

async function generateCliJson(args: CliJsonArgs, context?: CommandContext): Promise<CliJsonResult> {
  return runRequest(args.requestId, async (request) => {
    request.ownerId = context?.senderId;
    const offGone = cancelWhenSenderGone(context, args.requestId);
    const out = output(request, context);
    try {
      if (args.kind !== "codex") {
        await loadMemo();
        return await runClaudeJson({ ...args, effort: claudeRunEffort(args.path, args.model, args.effort) }, request, out);
      }
      return await runCodexWithEffort(args, request, out, true, null);
    } finally {
      offGone();
    }
  });
}

/**
 * 按上游数据决定这次的档位：选的档位（或 config.toml 的默认档位）这个模型不支持，就改用它自己的默认档位；
 * 仍然被拒绝时再退一次（模型默认档位 → 不传档位），已经输出过内容就不重试。
 */
async function runCodexWithEffort(
  args: CliRunArgs | CliJsonArgs,
  request: CliRequest,
  out: Out,
  structured: boolean,
  bridge: RunBridge | null,
): Promise<CliJsonResult> {
  const known = await codexKnownModels(args.path);
  const model = args.model?.trim() || known.config.model || "";
  const info = known.models.find((m) => m.id === model);
  const requested = args.effort?.trim() ?? "";
  const effort = effortForRun(info, requested, known.config.effort);
  // 挑目录用的模型：没选、config.toml 里也没写时，Codex 用的是它标了默认的那个（model/list 的 isDefault），目录照样关得掉它的多代理
  const catalogModel = model || known.models.find((m) => m.isDefault)?.id || "";
  // 记住的功能清单过时了（app-server 不认里面的某个名字，一启动就退出）：重读清单再跑一次，只一次。
  // 带着关掉多代理的模型目录一启动就退出：记下这份目录被拒（之后的轮次不再传它），不带目录再跑一次
  const once = async (runEffort: string): Promise<CliJsonResult> => {
    const attempt = async (opts: { freshFeatures?: boolean; noCatalog?: boolean }): Promise<CliJsonResult> => {
      try {
        return await runCodexOnce(args, request, out, structured, runEffort, bridge, { ...opts, catalogModel, catalogFromCache: !!model });
      } catch (error) {
        if (error instanceof RejectedCatalog && !opts.noCatalog) {
          assertActive(request);
          await rejectCatalog(error.choice);
          cliLog(`cli: codex exited at startup with the model catalog; running once more without it (${error.message.split("\n")[0]})`);
          return attempt({ ...opts, noCatalog: true });
        }
        if (error instanceof StaleFeatureList && !opts.freshFeatures) {
          assertActive(request);
          cliLog("cli: codex rejected a remembered feature name; reading the feature list again");
          return attempt({ ...opts, freshFeatures: true });
        }
        throw error;
      }
    };
    return attempt({});
  };
  try {
    return await once(effort);
  } catch (error) {
    assertActive(request);
    if (request.streamed || !isUnsupportedEffortError(message(error))) throw error;
    const fallback = info?.defaultEffort && info.defaultEffort !== effort ? info.defaultEffort : effort ? "" : undefined;
    if (fallback === undefined) throw error;
    return once(fallback);
  }
}

/* ---------------- 模型列表（cli_models） ----------------
   不内置任何模型：Codex 读它自己的 models_cache.json，过期 / 缺失时自动问一次 app-server 的 model/list；
   「拉取模型」直接问 app-server。Claude Code 用 stream-json 控制协议的 initialize（不发用户消息，不调用模型）。
   每个可执行文件同一时间只有一个列表请求；子进程有总超时，任何出口都会被杀掉。 */

/** 拉取模型列表的 app-server：只关一直都有的那六个（列表请求不开线程，不会起任何 MCP 服务） */
const CODEX_DISABLE_FLAGS = codexDisableFlags(null);
const MODEL_LIST_PAGES = 10;
/** 列表子进程超时后等它退出的上限 */
const STOP_WAIT_MS = 3_000;
/** Codex 缓存超过这个时间就自动向 app-server 问一次（一次运行一次） */
const CACHE_STALE_MS = 24 * 3600 * 1000;
let modelListTimeoutMs = 15_000;
/** 测试用：缩短列表请求的超时 */
export function __setCliModelsTimeout(ms: number | null): void {
  modelListTimeoutMs = ms ?? 15_000;
}

type ListMemo = { result: CliModelsResult; at: number };
/**
 * 向 CLI 成功问到的列表（app-server / initialize），按可执行文件记。
 * 也写进数据目录的 cli-models.json（只有模型 / 默认值 / 档位，没有账号信息）：
 * 重启后 Claude 的显示名、档位还在；Codex 刚拉到的新列表也不会被更旧的 models_cache.json 盖回去。
 */
const listMemo = new Map<string, ListMemo>();
let memoLoaded: Promise<void> | null = null;
let memoWrite: Promise<void> = Promise.resolve();
/** 本次运行里自动问过的（不管成败）：自动拉取每个可执行文件只做一次 */
const autoTried = new Map<string, { at: number; error?: string }>();
type ListJob = { promise: Promise<CliModelsResult>; refresh: boolean };
const listInflight = new Map<string, ListJob>();
/** claude --help 里的档位（每个可执行文件读一次） */
const helpEfforts = new Map<string, string[] | null>();

const memoFile = () => join(dataDir(), "cli-models.json");

function loadMemo(): Promise<void> {
  memoLoaded ??= (async () => {
    const text = await readText(memoFile());
    if (!text) return;
    for (const [key, memo] of parseListMemo(text)) if (!listMemo.has(key)) listMemo.set(key, memo);
  })().catch(() => {});
  return memoLoaded;
}

function rememberList(key: string, result: CliModelsResult): void {
  const { error: _error, ...clean } = result;
  listMemo.set(key, { result: clean, at: Date.now() });
  const snapshot = JSON.stringify({ version: 1, lists: Object.fromEntries(listMemo) });
  memoWrite = memoWrite
    .then(async () => {
      await mkdir(dataDir(), { recursive: true });
      const tmp = `${memoFile()}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, "utf8");
      await rename(tmp, memoFile());
    })
    .catch(() => {});
}

/** 测试用：清掉本次运行的列表缓存（disk = 连 cli-models.json 一起；false = 模拟重启，文件留着） */
export async function __resetCliModels(opts: { disk?: boolean } = {}): Promise<void> {
  await memoWrite;
  listMemo.clear();
  memoLoaded = null;
  autoTried.clear();
  listInflight.clear();
  helpEfforts.clear();
  featureMemo.clear();
  catalogMemo.clear();
  catalogUsed.clear();
  catalogTtlMs = CATALOG_TTL_MS;
  if (opts.disk !== false) await writeFile(memoFile(), "", "utf8").catch(() => {});
}

const pathKey = (kind: string, path: string) => `${kind}|${normalize(path.trim()).toLowerCase()}`;

function codexHomeDir(): string {
  return process.env.CODEX_HOME?.trim() || join(process.env.USERPROFILE || process.env.HOME || homedir(), ".codex");
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(process.env.USERPROFILE || process.env.HOME || homedir(), ".claude");
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function readCodexConfig(): Promise<CodexConfig> {
  const text = await readText(join(codexHomeDir(), "config.toml"));
  return text ? parseCodexConfig(text) : {};
}

async function readCodexCache(): Promise<CodexCache | null> {
  const text = await readText(join(codexHomeDir(), "models_cache.json"));
  return text ? parseCodexCache(text) : null;
}

/** 运行时用：已知的 Codex 模型（本次问到的列表优先，其次缓存）+ config.toml */
async function codexKnownModels(path: string): Promise<{ models: CliModelInfo[]; config: CodexConfig }> {
  const [config, cache] = await Promise.all([readCodexConfig(), readCodexCache(), loadMemo()]);
  const memo = listMemo.get(pathKey("codex", path))?.result;
  const cached: CliModelsResult | null = cache?.models.length ? { models: cache.models, source: "cache", fetchedAt: cache.fetchedAt } : null;
  return { models: newestList(memo, cached)?.models ?? [], config };
}

/** Claude：本次问到的列表里，这个模型明确不支持选的档位时就不传（Claude 不报默认档位，交给 CLI 自己决定） */
function claudeRunEffort(path: string, model: string | null | undefined, effort: string | undefined): string {
  const requested = effort?.trim() ?? "";
  const memo = listMemo.get(pathKey("claude", path));
  const id = model?.trim() || memo?.result.defaultModel || "";
  const info = memo?.result.models.find((m) => m.id === id);
  if (!requested || !info?.efforts?.length || info.efforts.includes(requested)) return requested;
  return info.defaultEffort ?? "";
}

/** 起一个列表用的子进程，按行读 stdout 交给 onLine；onLine 返回值即结果。总超时、任何出口都杀掉子进程。 */
async function withListChild<T>(
  file: string,
  argv: string[],
  label: string,
  start: (owned: OwnedChild) => Promise<void>,
  onLine: (value: any, owned: OwnedChild) => Promise<T | undefined>,
  makeEnv: (path: string | undefined) => NodeJS.ProcessEnv = (path) => (path ? { ...process.env, PATH: path } : process.env),
): Promise<T> {
  const shell = await loginShellPath();
  const cwd = await cliSandboxDir();
  const owned = startProcess(file, argv, { cwd, env: makeEnv(shell) });
  const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 没有在 ${Math.max(1, Math.round(modelListTimeoutMs / 1000))} 秒内返回模型列表`)), modelListTimeoutMs);
  });
  const work = (async () => {
    try {
      await owned.started;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      throw new Error(code === "ENOENT" ? `找不到可执行文件：${file}` : `启动 ${label} 失败：${message(error)}`);
    }
    await start(owned);
    for await (const line of lines) {
      const value = parseLine(line);
      if (!value) continue;
      const done = await onLine(value, owned);
      if (done !== undefined) return done;
    }
    const closed = await owned.closed;
    if (closed.error) throw new Error(`启动 ${label} 失败：${message(closed.error)}`);
    throw new Error(exitMessage(label, owned.stderr, closed));
  })();
  work.catch(() => {});
  timeout.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
    // 杀进程也有上限：管道被孙进程占着、close 迟迟不来时，不让这个可执行文件的列表槽一直卡住
    let stopTimer: NodeJS.Timeout | undefined;
    await Promise.race([stopChild(owned), new Promise<void>((resolve) => (stopTimer = setTimeout(resolve, STOP_WAIT_MS)))]);
    if (stopTimer) clearTimeout(stopTimer);
  }
}

/** codex app-server：initialize → initialized → model/list（跟着 nextCursor 翻页，最多 MODEL_LIST_PAGES 页） */
async function codexAppServerModels(path: string): Promise<unknown[]> {
  const data: unknown[] = [];
  let page = 0;
  return withListChild<unknown[]>(
    path,
    ["app-server", "--stdio", ...CODEX_DISABLE_FLAGS],
    "Codex",
    async (owned) => {
      await writeJsonLine(owned.child, {
        method: "initialize",
        id: 1,
        params: {
          clientInfo: { name: "screenmemo", title: "ScreenMemo", version: process.env.npm_package_version ?? "0.1.0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
      });
    },
    async (value, owned) => {
      // 只认对我们请求的响应：通知没有 id，服务端发来的请求带 method
      if (value.id === undefined || value.method !== undefined) return undefined;
      const error = rpcError(value);
      if (error) throw new Error(value.id === 1 ? `Codex 初始化失败：${error}` : `Codex 返回错误：${error}`);
      const listPage = (cursor: string | null) =>
        writeJsonLine(owned.child, { method: "model/list", id: 2 + page, params: { includeHidden: false, limit: 100, cursor } });
      if (value.id === 1) {
        await writeJsonLine(owned.child, { method: "initialized" });
        await listPage(null);
        return undefined;
      }
      if (value.id !== 2 + page) return undefined;
      const rows = value.result?.data;
      if (!Array.isArray(rows)) throw new Error("Codex 返回的模型列表格式不对");
      data.push(...rows);
      const next = typeof value.result?.nextCursor === "string" && value.result.nextCursor ? value.result.nextCursor : null;
      page += 1;
      if (!next || page >= MODEL_LIST_PAGES) return data;
      await listPage(next);
      return undefined;
    },
  );
}

async function codexModels(path: string, refresh: boolean, offline: boolean): Promise<CliModelsResult> {
  const key = pathKey("codex", path);
  const [config, cache] = await Promise.all([readCodexConfig(), readCodexCache(), loadMemo()]);
  const now = Date.now();
  const memo = listMemo.get(key)?.result;
  const cached: CliModelsResult | null = cache?.models.length
    ? { models: cache.models, source: "cache", ...(cache.fetchedAt ? { fetchedAt: cache.fetchedAt } : {}) }
    : null;
  // 缓存是 Codex 从 OpenAI 拉下来的；换了 model_provider 时缓存不代表现在的列表（只在拉不到时兜底）
  const cacheTrusted = !config.provider || config.provider === "openai";
  /** 已知最新的列表：上次拉到的（含重启前）和 Codex 缓存里较新的那份 */
  const known = newestList(memo, cacheTrusted ? cached : null) ?? memo ?? cached;
  const withError = (error?: string): CliModelsResult =>
    known ? { ...known, ...(error ? { error } : {}) } : { models: [], source: "none", ...(error ? { error } : {}) };
  // 各模型的 tool_mode 只有 Codex 缓存里有（app-server 不报）：都从缓存补上（「模型上下文」认 code mode 用）
  const finish = (result: CliModelsResult) => withCodexDefaults(withCacheToolModes(result, cache?.models), config);
  if (!refresh) {
    const fresh = !!known && (known === memo || cacheTrusted) && !!known.fetchedAt && now - known.fetchedAt < CACHE_STALE_MS;
    if (fresh) return finish(withError());
    // offline：只读文件，不起进程（页面刚显示时补默认值用）
    if (offline) return finish(withError());
    const tried = autoTried.get(key);
    if (tried) return finish(withError(tried.error));
    autoTried.set(key, { at: now });
  }
  try {
    const rows = await codexAppServerModels(path);
    const result: CliModelsResult = { models: mapCodexModelList(rows, newestList(memo, cached)?.models), source: "app-server", fetchedAt: Date.now() };
    rememberList(key, result);
    autoTried.set(key, { at: Date.now() });
    return finish(result);
  } catch (error) {
    const text = message(error);
    autoTried.set(key, { at: now, error: text });
    // 拉不到：先给上次拉到的（比缓存新就用它），再给缓存
    return finish(withError(text));
  }
}

/** 列表请求的参数：MCP 配置只走（空的）文件，不内联 JSON */
const claudeListArgs = (mcpConfigPath: string) => [
  "-p",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config", "--mcp-config", mcpConfigPath,
  "--tools", "",
  "--settings", CLAUDE_SETTINGS,
];
const CLAUDE_LIST_ARGS_MINIMAL = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];

/** claude 的 initialize 控制请求：只要 models / current_model，不发用户消息 */
async function claudeInitialize(path: string, argv: string[]): Promise<unknown> {
  const requestId = `models_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
  return withListChild<unknown>(
    path,
    argv,
    "Claude Code CLI",
    async (owned) => {
      await writeJsonLine(owned.child, { type: "control_request", request_id: requestId, request: { subtype: "initialize" } });
    },
    async (value, owned) => {
      if (value.type !== "control_response" || value.response?.request_id !== requestId) return undefined;
      if (value.response.subtype === "error") {
        throw new Error(`Claude Code CLI 返回错误：${typeof value.response.error === "string" ? value.response.error : "initialize 失败"}`);
      }
      owned.child.stdin.end();
      const body = value.response.response ?? {};
      // 只留需要的两项（account 等账号信息不往外带）
      return { models: body.models, current_model: body.current_model };
    },
    (shell) => claudeSpawnEnv(process.env, { path: shell }),
  );
}

async function claudeHelpEfforts(path: string): Promise<string[] | undefined> {
  const key = pathKey("claude", path);
  if (helpEfforts.has(key)) return helpEfforts.get(key) ?? undefined;
  let output = "";
  await withListChild<true>(
    path,
    ["--help"],
    "Claude Code CLI",
    async (owned) => {
      owned.child.stdout.on("data", (chunk: string) => {
        output += chunk;
      });
      owned.child.stdin.end();
    },
    async () => undefined,
    (shell) => claudeSpawnEnv(process.env, { path: shell }),
  ).catch(() => undefined);
  const found = parseClaudeHelpEfforts(output);
  helpEfforts.set(key, found ?? null);
  return found;
}

async function claudeDefaultModel(): Promise<string | undefined> {
  const text = await readText(join(claudeConfigDir(), "settings.json"));
  return (text ? parseClaudeSettingsModel(text) : undefined) ?? (process.env.ANTHROPIC_MODEL?.trim() || undefined);
}

async function claudeModels(path: string, refresh: boolean, offline: boolean): Promise<CliModelsResult> {
  const key = pathKey("claude", path);
  const [configured] = await Promise.all([claudeDefaultModel(), loadMemo()]);
  // CLI 自己报告的默认模型已经算进了 settings.local / 托管设置 / 环境变量；没有它时才用 settings.json
  const decorate = (r: CliModelsResult): CliModelsResult => (configured && !r.defaultModel ? { ...r, defaultModel: configured } : r);
  const memo = listMemo.get(key)?.result;
  if (!refresh) {
    if (memo) return decorate(memo);
    const tried = autoTried.get(key);
    if (offline || tried) return decorate({ models: [], source: "none", ...(tried?.error ? { error: tried.error } : {}) });
    autoTried.set(key, { at: Date.now() });
  }
  try {
    let raw: unknown;
    try {
      raw = await claudeInitialize(path, claudeListArgs(await emptyMcpConfigPath()));
    } catch (error) {
      // 旧版 CLI 不认识某个参数：用最少的参数再试一次
      if (!looksLikeBadFlag(message(error))) throw error;
      raw = await claudeInitialize(path, CLAUDE_LIST_ARGS_MINIMAL);
    }
    const init = mapClaudeInit(raw);
    const levels = init.effortLevels ?? (await claudeHelpEfforts(path));
    const result: CliModelsResult = { models: init.models, source: "cli", fetchedAt: Date.now() };
    if (init.resolvedDefault) result.defaultModel = init.resolvedDefault;
    if (levels?.length) result.effortLevels = levels;
    rememberList(key, result);
    autoTried.set(key, { at: Date.now() });
    return decorate(result);
  } catch (error) {
    const text = message(error);
    autoTried.set(key, { at: Date.now(), error: text });
    // 拉不到：上次拉到的列表（显示名、档位）照常给，带上错误
    if (memo) return decorate({ ...memo, error: text });
    const levels = await claudeHelpEfforts(path);
    return decorate({ models: [], source: "none", error: text, ...(levels?.length ? { effortLevels: levels } : {}) });
  }
}

/** cli_models：{provider: "codex-cli" | "claude-cli", path, refresh?, offline?} */
async function cliModels(args: { provider?: string; kind?: string; path?: string; refresh?: boolean; offline?: boolean }): Promise<CliModelsResult> {
  const kind =
    args.kind === "claude" || args.provider === "claude-cli" ? "claude" : args.kind === "codex" || args.provider === "codex-cli" ? "codex" : "";
  const path = typeof args.path === "string" ? args.path.trim() : "";
  if (!kind) return { models: [], source: "none", error: "不认识的 CLI 类型" };
  if (!path) return { models: [], source: "none", error: "请先填写可执行文件路径" };
  if (disposing) return { models: [], source: "none", error: "已取消" };
  const key = pathKey(kind, path);
  const refresh = !!args.refresh;
  const offline = !refresh && !!args.offline;
  const run = (r: boolean, o: boolean) => (kind === "codex" ? codexModels(path, r, o) : claudeModels(path, r, o));
  let running = listInflight.get(key);
  // offline 只读文件，不和正在跑的拉取抢同一个槽
  if (offline && !running) return run(false, true);
  // 「拉取模型」碰上后台那次（可能只读了缓存）：等它结束再自己真的问一次；碰上另一次拉取就共用
  while (running && refresh && !running.refresh) {
    await running.promise.catch(() => undefined);
    running = listInflight.get(key);
  }
  if (running) return running.promise;
  const promise: Promise<CliModelsResult> = run(refresh, false).finally(() => {
    if (listInflight.get(key)?.promise === promise) listInflight.delete(key);
  });
  listInflight.set(key, { promise, refresh });
  return promise;
}

/** 停止一轮：先关端点（还在等的工具调用马上回「已结束」，不再接受连接），再停整棵进程树 */
async function cancelCli(requestId: string): Promise<void> {
  const request = requests.get(requestId);
  if (!request) return;
  request.cancelled = true;
  const closing = request.bridge?.close().catch(() => {});
  if (request.child) await stopChild(request.child);
  await closing;
}

export const cliCommands: Record<string, (args: any, context?: CommandContext) => any> = {
  detect_cli_agents: () => detectCliAgents(),
  verify_cli_agent: (args) => verifyCliAgent(args.kind, args.path),
  cli_run: (args, context) => runCliChat(args.args, context),
  cli_generate_json: (args, context) => generateCliJson(args.args, context),
  cli_cancel: (args) => cancelCli(args.requestId),
  cli_tool_result: (args, context) => cliToolResult(args, context),
  cli_models: (args) => cliModels(args ?? {}),
  save_chat_attachment: (args) => saveChatAttachment(args.base64Data, args.mediaType),
};

export async function disposeCli(): Promise<void> {
  disposing = true;
  for (const request of requests.values()) request.cancelled = true;
  await Promise.allSettled([...ownedChildren].map(stopChild));
  await Promise.allSettled([...requests.values()].map((request) => request.operation));
}
