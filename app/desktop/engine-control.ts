import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  const directory = dataDir();
  mkdirSync(directory, { recursive: true });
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

async function stopEngine(): Promise<EngineStatus> {
  if (starting) await starting;
  const current = await runningEngine();
  if (current === null) return status();
  if (current.kind === "legacy") {
    await stopLegacy(current);
    return status();
  }
  const path = join(dataDir(), "engine.stop");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, String(current.pid));
  renameSync(temporary, path);
  while ((await runningEngine())?.pid === current.pid) await delay(100);
  return status();
}

export const engineCommands: CommandMap = {
  engine_status: status,
  start_engine: startEngine,
  stop_engine: stopEngine,
};
