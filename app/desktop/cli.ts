import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import type { CommandContext } from "./shared/commands.js";
import { dataDir } from "./shared/paths.js";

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

async function attachChild(request: CliRequest, owned: OwnedChild, label = "启动 CLI 失败"): Promise<void> {
  request.child = owned;
  try {
    await owned.started;
  } catch (error) {
    throw new Error(`${label}: ${message(error)}`);
  }
  if (request.cancelled || disposing) {
    await stopChild(owned);
    throw new Error("已取消");
  }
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
  const argv = ["exec", "--json"];
  if (model) argv.push("--model", model);
  if (model || effort) argv.push("-c", `model_reasoning_effort=${JSON.stringify(effort || "medium")}`);
  argv.push("--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--color", "never", "-");
  return argv;
}

function looksLikeBadFlag(error: string): boolean {
  const lower = error.toLowerCase();
  return ["unknown option", "unknown argument", "unrecognized", "unexpected argument", "invalid option"].some((value) => lower.includes(value));
}

async function runCliChat(args: CliRunArgs, context?: CommandContext): Promise<void> {
  return runRequest(args.requestId, async (request) => {
    try {
      if (args.kind === "codex") {
        await runCodexOnce(args, request, context, false, args.effort?.trim() || "medium");
      } else {
        await runClaudeChat(args, request, context);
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
      if (emitted) return;
      if (!minimal && looksLikeBadFlag(owned.stderr)) continue;
      throw new Error(owned.stderr.trim() || "CLI 没有返回任何内容（可能未登录，请先在终端运行一次该 CLI 完成登录）");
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
  const argv = ["-p", "--output-format", "stream-json", "--verbose", "--json-schema", args.schema, "--tools", "Read", "--add-dir", args.addDir, "--max-turns", String(args.maxTurns), "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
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
      if (value.type === "result" || value.subtype !== undefined) result = value;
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
    if (!result) throw new Error(`CLI 输出不是 JSON：${firstChars(raw, owned.stderr)}`);
    const error = resultError(result);
    if (error) throw new Error(error);
    const output = result.structured_output !== undefined && result.structured_output !== null
      ? JSON.stringify(result.structured_output)
      : extractJsonBlock(typeof result.result === "string" ? result.result : "");
    if (!output) throw new Error(`CLI 未产出结构化结果：${firstChars(typeof result.result === "string" ? result.result : "", owned.stderr)}`);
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

function unsupportedEffortFallback(error: string): string | undefined {
  if (!error.includes("reasoning.effort") && !error.includes("model_reasoning_effort")) return undefined;
  return ["high", "medium", "low"].find((candidate) => error.includes(`'${candidate}'`)) ?? "medium";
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
  const argv = ["app-server", "--stdio", "--disable", "plugins", "--disable", "apps", "--disable", "browser_use", "--disable", "computer_use", "--disable", "hooks", "--disable", "multi_agent", "-c", `model_reasoning_effort=${JSON.stringify(structured ? "medium" : effort)}`];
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
                baseInstructions: "你是 ScreenMemo 的本地视觉归纳执行器。只完成当前结构化任务，不调用工具。",
                developerInstructions: "严格遵守 outputSchema；只依据输入文本与所附图片；不要调用工具或访问其他文件。",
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
            params: { threadId, input, summary: "none", ...(structured ? { effort, outputSchema: schema } : {}) },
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
    await releaseChild(request, owned);
    assertActive(request);
    if (structured) {
      if (!completed) throw new Error(lastError || `Codex app-server 提前退出：${firstChars("", owned.stderr)}`);
      const raw = answer.trim() ? answer : streamed;
      const output = extractJsonBlock(raw);
      if (!output) throw new Error(`Codex 未产出 JSON：${firstChars(raw, owned.stderr)}`);
      return { output, usage };
    }
    if (!sawDelta && answer) emit(context, { type: "delta", text: answer });
    if (!sawDelta && !answer) {
      const lastLine = owned.stderr.trim().split(/\r?\n/).reverse().find((line) => line.trim());
      throw new Error(lastLine || "Codex 没有返回内容");
    }
    return { output: answer || streamed, usage };
  } finally {
    lines.close();
    await releaseChild(request, owned);
  }
}

async function generateCliJson(args: CliJsonArgs, context?: CommandContext): Promise<CliJsonResult> {
  return runRequest(args.requestId, async (request) => {
    if (args.kind !== "codex") return runClaudeJson(args, request, context);
    const effort = args.effort?.trim() || "medium";
    try {
      return await runCodexOnce(args, request, context, true, effort);
    } catch (error) {
      assertActive(request);
      const fallback = unsupportedEffortFallback(message(error));
      if (!fallback || fallback === effort) throw error;
      return runCodexOnce(args, request, context, true, fallback);
    }
  });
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
  save_chat_attachment: (args) => saveChatAttachment(args.base64Data, args.mediaType),
};

export async function disposeCli(): Promise<void> {
  disposing = true;
  for (const request of requests.values()) request.cancelled = true;
  await Promise.allSettled([...ownedChildren].map(stopChild));
  await Promise.allSettled([...requests.values()].map((request) => request.operation));
}
