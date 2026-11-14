import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { CommandMap } from "./shared/commands.js";
import { dataDir } from "./shared/paths.js";

const execute = promisify(execFile);

export interface EngineStatus {
  running: boolean;
  pid: number | null;
  lastHeartbeatMs: number | null;
}

interface EngineRuntime {
  nodePath: string;
  entryPath: string;
}

interface EngineProcess {
  pid: number;
  kind: "node" | "legacy";
}

let runtime: EngineRuntime | undefined;
let starting: Promise<EngineStatus> | undefined;
let child: ChildProcess | undefined;
/** 正在按「关闭时停止录制」退出：不再拉起新引擎 */
let quitRequested = false;

export function configureEngine(options: EngineRuntime): void {
  const nodePath = isAbsolute(options.nodePath) || /[\\/]/.test(options.nodePath)
    ? resolve(options.nodePath)
    : options.nodePath;
  runtime = { nodePath, entryPath: resolve(options.entryPath) };
}

function readNumber(path: string): number | null {
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch { return null; }
}

function normalize(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function runningEngine(): Promise<EngineProcess | null> {
  const pid = readNumber(join(dataDir(), "engine.pid"));
  if (pid === null) return null;
  if (!processAlive(pid)) return null;
  try {
    let executable: string;
    let command: string;
    if (process.platform === "win32") {
      const result = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$engineProcess = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -ne $engineProcess) { $engineProcess | Select-Object Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress }`],
      { windowsHide: true });
      const info = JSON.parse(result.stdout) as { Name?: string; ExecutablePath?: string; CommandLine?: string };
      executable = info.ExecutablePath ?? info.Name ?? "";
      command = info.CommandLine ?? "";
    } else {
      const [image, args] = await Promise.all([
        execute("ps", ["-p", String(pid), "-o", "comm="]),
        execute("ps", ["-p", String(pid), "-o", "command="]),
      ]);
      executable = image.stdout.trim();
      command = args.stdout;
    }
    const name = basename(normalize(executable));
    if (name === "memo-engine" || name === "memo-engine.exe") return { pid, kind: "legacy" };
    const line = normalize(command);
    return runtime && line.includes(normalize(runtime.entryPath)) && line.includes(normalize(basename(runtime.nodePath)))
      ? { pid, kind: "node" } : null;
  } catch { return null; }
}

async function status(): Promise<EngineStatus> {
  const engine = await runningEngine();
  return {
    running: engine !== null,
    pid: engine?.pid ?? null,
    lastHeartbeatMs: readNumber(join(dataDir(), "engine.heartbeat")),
  };
}

async function stopLegacy(engine: EngineProcess): Promise<void> {
  const confirmed = await runningEngine();
  if (confirmed?.pid !== engine.pid || confirmed.kind !== "legacy") return;
  try { process.kill(engine.pid, process.platform === "win32" ? "SIGTERM" : "SIGINT"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  while (processAlive(engine.pid)) await delay(100);
}

async function start(): Promise<EngineStatus> {
  if (!runtime) throw new Error("采集引擎运行时尚未配置");
  const current = await runningEngine();
  if (current?.kind === "node") return status();
  if (current?.kind === "legacy") await stopLegacy(current);
  if (quitRequested) throw new Error("ScreenMemo 正在退出，不再启动采集引擎");
  const directory = dataDir();
  mkdirSync(directory, { recursive: true });
  // 马上要拉起新引擎，之前留下的停止请求都已过期（新引擎会保留写着自己 pid 的停止请求，不能让旧文件碰巧撞上）
  rmSync(join(directory, "engine.stop"), { force: true });
  const log = openSync(join(directory, "engine.log"), "a");
  let failure: Error | undefined;
  let exited = false;
  let started: ChildProcess;
  try {
    started = spawn(runtime.nodePath, [runtime.entryPath], {
      cwd: directory,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, SCREENMEMO_DATA_DIR: directory },
    });
  } finally { closeSync(log); }
  child = started;
  started.once("error", (error) => { failure = error; });
  started.once("exit", () => {
    exited = true;
    if (child === started) child = undefined;
  });
  started.unref();
  while (true) {
    if (failure) throw new Error(`启动采集引擎失败：${failure.message}`);
    const next = await status();
    if (next.running) return next;
    if (exited) throw new Error("采集引擎未能启动，请查看 engine.log");
    await delay(100);
  }
}

async function startEngine(): Promise<EngineStatus> {
  if (!starting) starting = start().finally(() => { starting = undefined; });
  return starting;
}

/** 停止请求：引擎只认写着自己 pid 的 engine.stop（见 engine/main.ts），写给别的 pid 也无害。 */
function writeStopFile(pid: number): void {
  const path = join(dataDir(), "engine.stop");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, String(pid));
  renameSync(temporary, path);
}

/** 写下停止控制文件并等引擎退出；signal 中止时不再等。 */
async function requestStop(signal?: AbortSignal): Promise<"stopped" | "not-running"> {
  // 启动失败不影响停止：照样去看还有没有引擎在跑
  if (starting) await starting.catch(() => undefined);
  if (signal?.aborted) throw signal.reason;
  const current = await runningEngine();
  if (current === null) return "not-running";
  if (current.kind === "legacy") {
    await stopLegacy(current);
    return "stopped";
  }
  writeStopFile(current.pid);
  while ((await runningEngine())?.pid === current.pid) {
    if (signal?.aborted) throw signal.reason;
    await delay(100);
  }
  return "stopped";
}

async function stopEngine(): Promise<EngineStatus> {
  await requestStop();
  return status();
}

/**
 * 不等进程身份核对（Windows 上每次都要起一个 PowerShell，可能很慢甚至卡住），马上把停止请求写给眼下的引擎：
 * 本进程刚拉起、还没写 engine.pid 的子进程优先，否则用 engine.pid 里还活着的进程。返回写给了谁。
 */
function requestStopNow(): number | null {
  const recorded = readNumber(join(dataDir(), "engine.pid"));
  const booting = child?.pid !== undefined && child.exitCode === null && child.signalCode === null && child.pid !== recorded
    ? child.pid : null;
  const target = booting ?? (recorded !== null && processAlive(recorded) ? recorded : null);
  if (target !== null) writeStopFile(target);
  return target;
}

export type QuitStopOutcome = "stopped" | "not-running" | "timeout" | "failed";

/**
 * 退出 ScreenMemo 时停止引擎，从不抛错，最多等 timeoutMs，免得卡住或打断退出。
 * 一进来就同步写下停止请求、并拒绝再拉起新引擎，所以即使等不到（超时）、或退出时引擎正在启动，
 * 引擎也会在下一次检查时自己退出；随后的等待用的是和「停止录制」按钮相同的核对流程（兼顾旧版引擎）。
 */
export async function stopEngineForQuit(timeoutMs = 8000): Promise<QuitStopOutcome> {
  if (!runtime) return "not-running";
  quitRequested = true;
  let target: number | null = null;
  try { target = requestStopNow(); } catch (error) { console.warn("退出时写入引擎停止请求失败", error); }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 用 race 兜底：正在启动、或某次进程查询本身卡住时，也按时放行
  const timeout = new Promise<QuitStopOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error("timeout"));
      resolve("timeout");
    }, timeoutMs);
  });
  const attempt = requestStop(controller.signal).then(
    // 引擎在第一次核对前就已按停止请求退出
    (outcome): QuitStopOutcome => (outcome === "not-running" && target !== null ? "stopped" : outcome),
    (error): QuitStopOutcome => {
      if (controller.signal.aborted) return "timeout";
      console.warn("退出时停止采集引擎失败", error);
      return "failed";
    },
  );
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const engineCommands: CommandMap = {
  engine_status: status,
  start_engine: startEngine,
  stop_engine: stopEngine,
};
