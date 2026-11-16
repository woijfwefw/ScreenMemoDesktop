import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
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
  withCodexDefaults,
  type CliModelInfo,
  type CliModelsResult,
  type CodexCache,
  type CodexConfig,
} from "./cliModels.js";
import { exitMessage, stderrReason } from "./cliStderr.js";

type CliEvent =
  | { type: "delta"; text: string }
  | { type: "progress"; text: string }
  | { type: "done"; ok: boolean }
  | { type: "error"; message: string };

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
}

interface CliJsonArgs extends CliRunArgs {
  schema: string;
  addDir: string;
  maxTurns: number;
}

interface CliUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costKind: string | null;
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
}

const requests = new Map<string, CliRequest>();
const ownedChildren = new Set<OwnedChild>();
let disposing = false;
let attachmentSequence = 0;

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
  const request: CliRequest = { cancelled: false };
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

function runRequest<T>(id: string, run: (request: CliRequest) => Promise<T>): Promise<T> {
  const request = beginRequest(id);
  const operation = (async () => {
    try {
      return await run(request);
    } finally {
      if (request.child) await releaseChild(request, request.child);
      if (requests.get(id) === request) requests.delete(id);
    }
  })();
  request.operation = operation;
  return operation;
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

function resultError(value: any): string | undefined {
  const subtype = typeof value.subtype === "string" ? value.subtype : "";
  const text = typeof value.result === "string" ? value.result : "";
  if (subtype === "error_max_turns") return "CLI 轮次用尽（图片较多时可调大轮次上限）";
  if (value.is_error !== true && subtype === "success") return undefined;
  if (text.includes("Not logged in") || text.includes("/login")) {
    return "该 CLI 尚未登录：请在终端运行一次 `claude`，输入 /login 完成登录后重试";
  }
  return text ? `CLI 返回失败：${text}` : `CLI 返回失败（${subtype}）`;
}

class LineParser {
  private sawDelta = false;
  private sawAny = false;
  error?: string;
  /** 收到过 Claude Code 的 result 行（回答正常结束）；没收到就退出的是半路死掉的 */
  sawResult = false;

  constructor(private readonly kind: string) {}

  push(line: string): string | undefined {
    const output = this.extract(line);
    if (output !== undefined) this.sawAny = true;
    return output;
  }

  private extract(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    let value: any;
    try { value = JSON.parse(trimmed); } catch { return `${trimmed}\n`; }
    if (!value || typeof value !== "object") return undefined;
    if (this.kind === "claude") {
      if (value.type === "stream_event") {
        const event = value.event;
        if (event?.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
          this.sawDelta = true;
          return event.delta.text;
        }
      } else if (value.type === "assistant" && !this.sawDelta) {
        const parts = Array.isArray(value.message?.content) ? value.message.content : [];
        const text = parts.filter((part: any) => part.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("");
        return text || undefined;
      } else if (value.type === "result") {
        this.sawResult = true;
        const error = resultError(value);
        if (error) this.error = error;
        else if (!this.sawAny && typeof value.result === "string") return value.result;
      }
    } else {
      if (["item.completed", "item.updated"].includes(value.type) && value.item?.type === "agent_message") {
        if (typeof value.item.text !== "string") return undefined;
        if (value.type === "item.updated") {
          this.sawDelta = true;
          return value.item.text;
        }
        if (!this.sawDelta) return value.item.text;
      }
      if (value.type === "turn.failed" && typeof value.error?.message === "string") return `\n[失败] ${value.error.message}`;
    }
    return undefined;
  }
}

function buildChatArgs(args: CliRunArgs, minimal: boolean): string[] {
  const model = args.model?.trim();
  const effort = args.effort ?? "";
  if (args.kind === "claude") {
    const argv = ["-p", "--output-format", "stream-json", "--verbose"];
    if (!minimal) argv.push("--include-partial-messages");
    argv.push("--tools", args.images?.length ? "Read" : "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}');
    if (!minimal) argv.push("--max-turns", String((args.images?.length ?? 0) + 2));
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    return argv;
  }
  // Codex 的对话走 app-server（runCodexOnce），不走这里
  throw new Error("buildChatArgs 只用于 Claude Code CLI");
}

function looksLikeBadFlag(error: string): boolean {
  const lower = error.toLowerCase();
  return ["unknown option", "unknown argument", "unrecognized", "unexpected argument", "invalid option"].some((value) => lower.includes(value));
}

async function runCliChat(args: CliRunArgs, context?: CommandContext): Promise<void> {
  return runRequest(args.requestId, async (request) => {
    try {
      if (args.kind === "codex") {
        await runCodexWithEffort(args, request, context, false);
      } else {
        await loadMemo();
        await runClaudeChat({ ...args, effort: claudeRunEffort(args.path, args.model, args.effort) }, request, context);
      }
      assertActive(request);
      emit(context, { type: "done", ok: true });
    } catch (error) {
      emit(context, { type: "error", message: request.cancelled ? "已取消" : message(error) });
    }
  });
}

async function runClaudeChat(args: CliRunArgs, request: CliRequest, context?: CommandContext): Promise<void> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  for (const minimal of [false, true]) {
    assertActive(request);
    const owned = startProcess(args.path, buildChatArgs(args, minimal), { cwd, env: path ? { ...process.env, PATH: path } : undefined });
    const parser = new LineParser(args.kind);
    let emitted = false;
    const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
    const reader = lines[Symbol.asyncIterator]();
    try {
      await attachChild(request, owned);
      await writePrompt(owned.child, args.prompt);
      for await (const line of reader) {
        assertActive(request);
        const text = parser.push(line);
        if (text !== undefined) {
          emitted = true;
          emit(context, { type: "delta", text });
        }
      }
      const result = await owned.closed;
      assertActive(request);
      if (result.error) throw result.error;
      if (parser.error) throw new Error(parser.error);
      if (emitted) {
        // 回答写到一半进程就死了（崩溃、被杀）：没有 result 行、退出码不是 0。已经输出的留着，但要报错，不能当成正常写完
        if (!parser.sawResult && (result.code !== 0 || result.signal)) throw new Error(exitMessage("Claude Code CLI", owned.stderr, result));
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

function integer(value: any, key: string): number | null {
  const raw = value?.[key];
  const number = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(number) && Number.isInteger(number) && number >= 0 ? number : null;
}

function claudeUsage(value: any): CliUsage | null {
  const raw = value.usage;
  if (!raw || typeof raw !== "object") return null;
  const cacheRead = integer(raw, "cache_read_input_tokens") ?? 0;
  const cacheWrite = integer(raw, "cache_creation_input_tokens") ?? 0;
  const input = (integer(raw, "input_tokens") ?? 0) + cacheRead + cacheWrite;
  const output = integer(raw, "output_tokens");
  const cost = typeof value.total_cost_usd === "number" && Number.isFinite(value.total_cost_usd) && value.total_cost_usd >= 0 ? value.total_cost_usd : null;
  const hasTokens = input > 0 || output !== null;
  if (!hasTokens && cost === null) return null;
  return {
    inputTokens: hasTokens ? input : null,
    outputTokens: output,
    reasoningTokens: null,
    cacheReadTokens: cacheRead > 0 ? cacheRead : null,
    cacheWriteTokens: cacheWrite > 0 ? cacheWrite : null,
    totalTokens: output === null ? null : input + output,
    costUsd: cost,
    costKind: cost === null ? null : "reported",
  };
}

function codexUsage(value: any): CliUsage | null {
  const usage: CliUsage = {
    inputTokens: integer(value, "inputTokens"),
    outputTokens: integer(value, "outputTokens"),
    reasoningTokens: integer(value, "reasoningOutputTokens"),
    cacheReadTokens: integer(value, "cachedInputTokens"),
    cacheWriteTokens: integer(value, "cacheWriteInputTokens"),
    totalTokens: integer(value, "totalTokens"),
    costUsd: null,
    costKind: null,
  };
  return usage.totalTokens !== null || usage.inputTokens !== null || usage.outputTokens !== null ? usage : null;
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

async function runClaudeJson(args: CliJsonArgs, request: CliRequest, context?: CommandContext): Promise<CliJsonResult> {
  // 纯文字的结构化调用（合并总结）没有图：不放开 Read，也不 --add-dir 一个空目录
  const readImages = !!args.addDir;
  const argv = ["-p", "--output-format", "stream-json", "--verbose", "--json-schema", args.schema, "--tools", readImages ? "Read" : "", ...(readImages ? ["--add-dir", args.addDir] : []), "--max-turns", String(args.maxTurns), "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
  if (args.model?.trim()) argv.push("--model", args.model.trim());
  if (args.effort) argv.push("--effort", args.effort);
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  assertActive(request);
  const owned = startProcess(args.path, argv, { cwd, env: path ? { ...process.env, PATH: path } : undefined });
  const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  let raw = "";
  let result: any;
  try {
    await attachChild(request, owned);
    await writePrompt(owned.child, args.prompt);
    for await (const line of reader) {
      assertActive(request);
      raw += `${line}\n`;
      const value = parseLine(line);
      if (!value) continue;
      // 只认 result 行：--verbose 的第一行是 {type:"system",subtype:"init"}，别的 system 行也带 subtype
      if (value.type === "result") result = value;
      if (value.type === "assistant" && Array.isArray(value.message?.content)) {
        for (const part of value.message.content) {
          if (part.type === "tool_use") emit(context, { type: "progress", text: "正在读取截图…" });
          else if (typeof part.text === "string") emit(context, { type: "delta", text: part.text });
        }
      }
    }
    const closed = await owned.closed;
    assertActive(request);
    if (closed.error) throw closed.error;
    if (!result) {
      // 没出 result 行就退出了：退出码不是 0 就是进程提前退出（哪怕已经输出过 init 等行），报退出码和 stderr 里的原因
      if (closed.code !== 0 || closed.signal) throw new Error(exitMessage("Claude Code CLI", owned.stderr, closed));
      throw new Error(`CLI 输出不是 JSON：${firstChars(raw, stderrReason(owned.stderr))}`);
    }
    const error = resultError(result);
    if (error) throw new Error(error);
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

function rpcError(value: any): string | undefined {
  if (value.error === undefined || value.error === null) return undefined;
  return typeof value.error.message === "string" ? value.error.message : typeof value.error === "string" ? value.error : "Codex app-server 返回错误";
}


async function runCodexOnce(
  args: CliRunArgs | CliJsonArgs,
  request: CliRequest,
  context: CommandContext | undefined,
  structured: boolean,
  effort: string,
): Promise<CliJsonResult> {
  const path = await loginShellPath();
  const cwd = await cliSandboxDir();
  let schema: unknown;
  if (structured) {
    try { schema = JSON.parse((args as CliJsonArgs).schema); }
    catch (error) { throw new Error(`JSON Schema 无效: ${message(error)}`); }
  }
  // 档位只在选了的时候按轮次传（turn/start.effort）；没选就不覆盖，用 Codex 自己的 config.toml
  const argv = ["app-server", "--stdio", ...CODEX_DISABLE_FLAGS];
  assertActive(request);
  const owned = startProcess(args.path, argv, { cwd, env: path ? { ...process.env, PATH: path } : undefined });
  const lines = createInterface({ input: owned.child.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  let streamed = "";
  let answer = "";
  let sawDelta = false;
  let completed = false;
  let lastError = "";
  let usage: CliUsage | null = null;
  try {
    await attachChild(request, owned, "启动 Codex app-server 失败");
    await writeJsonLine(owned.child, {
      method: "initialize",
      id: 1,
      params: {
        clientInfo: { name: "screenmemo", title: "ScreenMemo", version: process.env.npm_package_version ?? "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
    });
    events: for await (const line of reader) {
      assertActive(request);
      const value = parseLine(line);
      if (!value) continue;
      if (value.id !== undefined) {
        const error = rpcError(value);
        if (error) throw new Error(error);
        if (value.id === 1) {
          await writeJsonLine(owned.child, { method: "initialized" });
          await writeJsonLine(owned.child, {
            method: "thread/start",
            id: 2,
            params: {
              model: args.model?.trim() || null,
              cwd,
              approvalPolicy: "never",
              sandbox: "read-only",
              ephemeral: true,
              ...(structured ? {
                // 语言中立：输出语言由提示词决定（用户来自世界各地，界面语言不一定是中文）
                baseInstructions: "You are ScreenMemo's local summarisation executor. Complete only the current structured task; do not call tools.",
                developerInstructions: "Follow the outputSchema exactly. Use only the input text and any attached images. Do not call tools or read other files. Write in the language the task asks for.",
              } : {}),
            },
          });
        } else if (value.id === 2) {
          const threadId = value.result?.thread?.id;
          if (typeof threadId !== "string" || !threadId) throw new Error("Codex app-server 未返回 thread id");
          if (!structured) emit(context, { type: "progress", text: "正在连接模型" });
          const input = [
            { type: "text", text: args.prompt, ...(structured ? { text_elements: [] } : {}) },
            ...(args.images ?? []).map((image) => ({ type: "localImage", path: image })),
          ];
          await writeJsonLine(owned.child, {
            method: "turn/start",
            id: 3,
            params: { threadId, input, summary: "none", ...(effort ? { effort } : {}), ...(structured ? { outputSchema: schema } : {}) },
          });
        }
        continue;
      }
      const params = value.params;
      switch (value.method) {
        case "thread/tokenUsage/updated": {
          usage = codexUsage(params?.tokenUsage?.last) ?? usage;
          break;
        }
        case "item/agentMessage/delta": {
          if (typeof params?.delta === "string") {
            sawDelta = true;
            streamed += params.delta;
            emit(context, { type: "delta", text: params.delta });
          }
          break;
        }
        case "item/completed": {
          if (params?.item?.type === "agentMessage" && typeof params.item.text === "string") answer = params.item.text;
          break;
        }
        case "error": {
          lastError = typeof params?.error?.message === "string" ? params.error.message : "Codex 生成失败";
          if (params?.willRetry !== true) throw new Error(lastError);
          break;
        }
        case "turn/failed":
          throw new Error(typeof params?.error?.message === "string" ? params.error.message : "Codex 生成失败");
        case "turn/completed": {
          const status = params?.turn?.status;
          if (status === "interrupted") throw new Error("已取消");
          if (status === "failed" || (structured && status !== "completed")) {
            throw new Error(typeof params?.turn?.error?.message === "string" ? params.turn.error.message : "Codex 生成失败");
          }
          completed = true;
          break events;
        }
      }
    }
    // stdout 在 turn/completed 之前就断了 = 进程真的退出了。先等它自己退出拿到退出码（杀掉的话退出码就不是它的了）。
    // 原因只从 stderr 里挑：Codex 每次启动都会在那儿打日志 / 配置提示，开头那段不是退出的原因。
    if (!completed) await waitClosed(owned, STOP_WAIT_MS);
    await releaseChild(request, owned);
    assertActive(request);
    const earlyExit = async () => lastError || exitMessage("Codex app-server", owned.stderr, await owned.closed);
    if (structured) {
      if (!completed) throw new Error(await earlyExit());
      const raw = answer.trim() ? answer : streamed;
      const output = extractJsonBlock(raw);
      if (!output) throw new Error(`Codex 未产出 JSON：${firstChars(raw, stderrReason(owned.stderr))}`);
      return { output, usage };
    }
    if (!sawDelta && answer) emit(context, { type: "delta", text: answer });
    // 回答写到一半进程就退出了（崩溃、被杀）：已经输出的留着，但要报错，不能当成正常写完
    if (!completed) throw new Error(await earlyExit());
    if (!sawDelta && !answer) throw new Error("Codex 没有返回内容");
    return { output: answer || streamed, usage };
  } finally {
    lines.close();
    await releaseChild(request, owned);
  }
}

async function generateCliJson(args: CliJsonArgs, context?: CommandContext): Promise<CliJsonResult> {
  return runRequest(args.requestId, async (request) => {
    if (args.kind !== "codex") {
      await loadMemo();
      return runClaudeJson({ ...args, effort: claudeRunEffort(args.path, args.model, args.effort) }, request, context);
    }
    return runCodexWithEffort(args, request, context, true);
  });
}

/**
 * 按上游数据决定这次的档位：选的档位（或 config.toml 的默认档位）这个模型不支持，就改用它自己的默认档位；
 * 仍然被拒绝时再退一次（模型默认档位 → 不传档位），已经输出过内容就不重试。
 */
async function runCodexWithEffort(
  args: CliRunArgs | CliJsonArgs,
  request: CliRequest,
  context: CommandContext | undefined,
  structured: boolean,
): Promise<CliJsonResult> {
  const known = await codexKnownModels(args.path);
  const model = args.model?.trim() || known.config.model || "";
  const info = known.models.find((m) => m.id === model);
  const requested = args.effort?.trim() ?? "";
  const effort = effortForRun(info, requested, known.config.effort);
  let emitted = false;
  const tracked: CommandContext | undefined = context && {
    emit(event: unknown) {
      if ((event as CliEvent)?.type === "delta") emitted = true;
      context.emit(event);
    },
  };
  try {
    return await runCodexOnce(args, request, tracked, structured, effort);
  } catch (error) {
    assertActive(request);
    if (emitted || !isUnsupportedEffortError(message(error))) throw error;
    const fallback = info?.defaultEffort && info.defaultEffort !== effort ? info.defaultEffort : effort ? "" : undefined;
    if (fallback === undefined) throw error;
    return runCodexOnce(args, request, context, structured, fallback);
  }
}

/* ---------------- 模型列表（cli_models） ----------------
   不内置任何模型：Codex 读它自己的 models_cache.json，过期 / 缺失时自动问一次 app-server 的 model/list；
   「拉取模型」直接问 app-server。Claude Code 用 stream-json 控制协议的 initialize（不发用户消息，不调用模型）。
   每个可执行文件同一时间只有一个列表请求；子进程有总超时，任何出口都会被杀掉。 */

const CODEX_DISABLE_FLAGS = ["--disable", "plugins", "--disable", "apps", "--disable", "browser_use", "--disable", "computer_use", "--disable", "hooks", "--disable", "multi_agent"];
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
): Promise<T> {
  const shell = await loginShellPath();
  const cwd = await cliSandboxDir();
  const owned = startProcess(file, argv, { cwd, env: shell ? { ...process.env, PATH: shell } : undefined });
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
  if (!refresh) {
    const fresh = !!known && (known === memo || cacheTrusted) && !!known.fetchedAt && now - known.fetchedAt < CACHE_STALE_MS;
    if (fresh) return withCodexDefaults(withError(), config);
    // offline：只读文件，不起进程（页面刚显示时补默认值用）
    if (offline) return withCodexDefaults(withError(), config);
    const tried = autoTried.get(key);
    if (tried) return withCodexDefaults(withError(tried.error), config);
    autoTried.set(key, { at: now });
  }
  try {
    const rows = await codexAppServerModels(path);
    const result: CliModelsResult = { models: mapCodexModelList(rows, newestList(memo, cached)?.models), source: "app-server", fetchedAt: Date.now() };
    rememberList(key, result);
    autoTried.set(key, { at: Date.now() });
    return withCodexDefaults(result, config);
  } catch (error) {
    const text = message(error);
    autoTried.set(key, { at: now, error: text });
    // 拉不到：先给上次拉到的（比缓存新就用它），再给缓存
    return withCodexDefaults(withError(text), config);
  }
}

const CLAUDE_LIST_ARGS = [
  "-p",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--tools", "",
  "--settings", '{"disableAllHooks":true}',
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
      raw = await claudeInitialize(path, CLAUDE_LIST_ARGS);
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

async function cancelCli(requestId: string): Promise<void> {
  const request = requests.get(requestId);
  if (!request) return;
  request.cancelled = true;
  if (request.child) await stopChild(request.child);
}

export const cliCommands: Record<string, (args: any, context?: CommandContext) => any> = {
  detect_cli_agents: () => detectCliAgents(),
  verify_cli_agent: (args) => verifyCliAgent(args.kind, args.path),
  cli_run: (args, context) => runCliChat(args.args, context),
  cli_generate_json: (args, context) => generateCliJson(args.args, context),
  cli_cancel: (args) => cancelCli(args.requestId),
  cli_models: (args) => cliModels(args ?? {}),
  save_chat_attachment: (args) => saveChatAttachment(args.base64Data, args.mediaType),
};

export async function disposeCli(): Promise<void> {
  disposing = true;
  for (const request of requests.values()) request.cancelled = true;
  await Promise.allSettled([...ownedChildren].map(stopChild));
  await Promise.allSettled([...requests.values()].map((request) => request.operation));
}
