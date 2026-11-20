/**
 * 采集引擎的单实例锁与 pid 文件（从 main.ts 拆出来，方便单独测试；main.ts 一导入就会开始采集）。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

/** 认不出进程是谁时，锁 / 心跳在这么久之内动过，就当引擎还在（引擎每轮都写心跳） */
export const LOCK_FRESH_MS = 2 * 60_000;

/**
 * 开机时刻的估算误差：os.uptime() 只精确到秒左右，开机后的对时也会让墙钟小跳一下。
 * 关机 + 开机 + 登录总要几十秒，留 5 秒余量不会把上一次开机写的文件误当成这次的。
 */
const BOOT_SLACK_MS = 5_000;

/**
 * 认 pid 复用时的余量：引擎先被创建、随后（约一秒内）才写 pid 文件，两者记的都是同一个墙钟，创建时刻只可能更早。
 * 留几秒给时间精度和那一刻碰巧的对时；旧引擎总是跑过一阵才被结束、pid 才被复用，这点余量挡不住真正的复用。
 */
const PID_REUSE_SLACK_MS = 5_000;

/** 这次开机的时刻（墙钟毫秒）：上一次开机写下的 pid / 锁 / 心跳，对应的进程不可能还活着 */
export function bootTimeMs(now = Date.now(), uptimeSeconds = uptime()): number {
  return now - uptimeSeconds * 1000;
}

/**
 * 进程在不在：gone = 确定没有；alive = 在、而且本进程有权限碰它；denied = 在，但没有权限（EPERM：提升权限运行的、
 * 别的用户的进程）——这种进程的命令行多半也读不到。
 */
export type ProcessState = "gone" | "alive" | "denied";

export function processState(pid: number): ProcessState {
  if (!Number.isInteger(pid) || pid <= 0) return "gone";
  try { process.kill(pid, 0); return "alive"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" ? "denied" : "gone"; }
}

export function processAlive(pid: number): boolean {
  return processState(pid) !== "gone";
}

const normalize = (value: string, platform: string) => {
  const slashes = value.replaceAll("\\", "/");
  return platform === "win32" ? slashes.toLowerCase() : slashes;
};

/**
 * PowerShell 5.1 默认按控制台的 OEM 代码页（中文系统 936，西欧 437 / 850…）输出，Node 却按 UTF-8 解码：安装路径里
 * 有非 ASCII 字符（打包版装在 %LOCALAPPDATA%\Programs 下，中文本地账户的用户目录就是中文名）时，读回来的命令行
 * 是乱码，按入口脚本认引擎必然失败。查询前先把输出编码设成 UTF-8（开了「UTF-8 全球语言支持」的机器上看不出这个问题）。
 */
export const POWERSHELL_UTF8_OUTPUT = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ";

/** 按 pid 查到的进程 */
export interface ProcessRecord {
  /** 进程名（Windows 的 Win32_Process.Name）；别的平台为空串 */
  name: string;
  /** 可执行文件的完整路径；读不到（提升权限运行的、别的会话的进程，非提升的查询只拿得到名字）时为空串 */
  executable: string;
  /** 命令行；读不到时为空串 */
  command: string;
  /** 进程创建的时刻（墙钟毫秒）；查不到时没有这一项 */
  startedAt?: number;
}

/**
 * Windows 上按 pid 查进程的 PowerShell 参数，引擎的实例锁（这里）和应用的 engine_status（engine-control.ts）共用：
 * 有这个进程时输出一行 JSON {Name, ExecutablePath, CommandLine, StartedMs}，没有就什么都不输出。
 * CreationDate 对提升权限的、别的会话的进程也读得到（命令行读不到），用来认出「pid 已经被别的进程复用」。
 */
export function windowsProcessQueryArgs(pid: number): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_UTF8_OUTPUT
    + `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${Math.trunc(pid)}'; `
    + "if ($null -ne $p) { $started = $null; "
    + "if ($null -ne $p.CreationDate) { $started = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }; "
    + "[pscustomobject]@{ Name = $p.Name; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; StartedMs = $started } "
    + "| ConvertTo-Json -Compress }"];
}

/** 解析 windowsProcessQueryArgs 的输出：没有这个进程返回 null；输出不是那行 JSON 时抛错 */
export function parseWindowsProcess(output: string): ProcessRecord | null {
  const text = output.replace(/^﻿/, "").trim();
  if (!text) return null;
  const info = JSON.parse(text) as { Name?: unknown; ExecutablePath?: unknown; CommandLine?: unknown; StartedMs?: unknown } | null;
  if (info === null || typeof info !== "object") throw new Error("进程查询的输出格式不对");
  const record: ProcessRecord = {
    name: typeof info.Name === "string" ? info.Name : "",
    executable: typeof info.ExecutablePath === "string" ? info.ExecutablePath : "",
    command: typeof info.CommandLine === "string" ? info.CommandLine : "",
  };
  if (typeof info.StartedMs === "number" && Number.isFinite(info.StartedMs) && info.StartedMs > 0) record.startedAt = info.StartedMs;
  return record;
}

/**
 * 按进程名和命令行认引擎（inspectProcess 用，单独拿出来好测）：
 *   - 没有这个进程（null）→ false；
 *   - 有进程、却读不到命令行（提升权限运行的进程，非提升的查询只拿得到名字）→ null：认不出是不是引擎，
 *     交给创建时刻和心跳（复审 guard-engine#3：以前当成「不是引擎」，新引擎抢走锁，两个引擎同时截图）；
 *   - 命令行带着本引擎的入口脚本、任何 …/engine/main.js，或旧版的 memo-engine → true，否则 false。
 */
export function engineFromProcess(found: Pick<ProcessRecord, "command"> | null, entry: string, platform: string = process.platform): boolean | null {
  if (found === null) return false;
  if (!found.command.trim()) return null;
  const line = normalize(found.command, platform);
  if (line.includes("memo-engine")) return true;
  if (entry && line.includes(normalize(entry, platform))) return true;
  return /\/engine\/main\.[cm]?js\b/.test(line);
}

/** 查这个 pid 的进程：没有这个进程返回 null，查不了（没有 PowerShell / ps、超时、输出不对）返回 undefined */
function queryProcess(pid: number): ProcessRecord | null | undefined {
  if (process.platform === "win32") {
    try {
      return parseWindowsProcess(execFileSync("powershell.exe", windowsProcessQueryArgs(pid),
        { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }));
    } catch { return undefined; }
  }
  try {
    const command = execFileSync("ps", ["-p", String(Math.trunc(pid)), "-o", "command="],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).replace(/\r?\n+$/, "");
    return command.trim() ? { name: "", executable: "", command } : null;
  } catch (error) {
    // ps 找不到这个进程时退出码是 1
    return (error as { status?: number }).status === 1 ? null : undefined;
  }
}

/** 一个 pid 上现在的进程：是不是采集引擎（认不出为 null），以及它是什么时候创建的（查不到时没有这一项） */
export interface ProcessIdentity {
  engine: boolean | null;
  startedAt?: number;
}

/**
 * 这个 pid 现在是不是采集引擎、什么时候创建的：引擎被强制结束（关终端、断电、注销）后，pid 可能已经被别的进程复用，
 * 光看「进程活着」会让新引擎永远起不来。按命令行认（见 engineFromProcess）；查不出来时 engine 为 null。
 * 创建时刻目前只在 Windows 上查（Win32_Process.CreationDate）。
 */
export function inspectProcess(pid: number, entry = process.argv[1] ?? ""): ProcessIdentity {
  const found = queryProcess(pid);
  if (found === undefined) return { engine: null };
  const identity: ProcessIdentity = { engine: engineFromProcess(found, entry) };
  if (found?.startedAt !== undefined) identity.startedAt = found.startedAt;
  return identity;
}

/** 这个 pid 现在是不是采集引擎（见 inspectProcess）；查不出来返回 null */
export function engineProcess(pid: number, entry = process.argv[1] ?? ""): boolean | null {
  return inspectProcess(pid, entry).engine;
}

/** 文件的修改时间；读不到返回 undefined */
function modifiedAt(path: string): number | undefined {
  try { return statSync(path).mtimeMs; }
  catch { return undefined; }
}

/** 这次开机之后、ms 之内动过：早于开机的一律算过期——快速重启后，上一次开机留下的心跳哪怕只隔了一分钟也不算数 */
function touchedWithin(path: string, ms: number, bootedAt: number): boolean {
  const mtime = modifiedAt(path);
  return mtime !== undefined && Date.now() - mtime <= ms && mtime >= bootedAt - BOOT_SLACK_MS;
}

export type InstanceOptions = {
  /** 认进程身份和创建时刻；测试注入，缺省起 PowerShell / ps 查（见 inspectProcess） */
  inspect?: (pid: number) => ProcessIdentity;
  /** 只认身份、不知道创建时刻（没给 inspect 时用）；测试注入 */
  isEngine?: (pid: number) => boolean | null;
  /** 进程在不在、有没有权限；测试注入 */
  processState?: (pid: number) => ProcessState;
  /** 这次开机的时刻（墙钟毫秒）；测试注入，缺省按 os.uptime() 推算 */
  bootTime?: () => number;
};

type Probes = { inspect: (pid: number) => ProcessIdentity; state: (pid: number) => ProcessState; bootedAt: number };

/**
 * 锁目录里的 pid 文件或 engine.pid（writtenAt 是这个文件的修改时间）里写的那个进程是不是还在跑的引擎。
 * - 认得出就按认的：确认是引擎就让着，哪怕 pid 文件看起来比推算的开机时刻还早——开机后对时把墙钟往前拨
 *   （双系统 RTC 存 UTC、CMOS 没电）时，推算的开机时刻跟着前移，这次开机写的文件也会显得「早于开机」，
 *   不能凭这个越过身份核对抢锁，否则两个引擎同时截图（复审 guard-engine#3）。
 * - 这个 pid 上的进程比 pid 文件还晚创建：一定不是写下它的那个引擎（写文件时引擎活着、占着这个 pid），是旧引擎被
 *   直接结束后 pid 被复用了。注销后马上重新登录、开着「快速启动」关机再开机时 os.uptime() 不归零，开机时刻挡不住
 *   上一个会话留下的新鲜心跳；登录时又会新建一批别的会话的系统进程（csrss、winlogon、dwm、fontdrvhost），旧 pid 正好
 *   落在它们身上时没有权限（denied）、命令行也读不到，只能按创建时刻认。
 * - 认不出（查不了、读不到命令行），或者没有权限碰它（denied：提升权限运行的引擎，命令行读到的也未必全）而又
 *   没认出是引擎时，看心跳 / pid 文件：引擎每轮都写心跳，在跑的引擎不会被抢走锁；心跳停了很久、或者是上一次开机
 *   写的，才当锁过期。
 */
function ownerRunning(directory: string, pid: number, writtenAt: number | undefined, probes: Probes): boolean {
  const state = probes.state(pid);
  if (state === "gone") return false;
  const { engine, startedAt } = probes.inspect(pid);
  if (engine === true) return true;
  if (startedAt !== undefined && writtenAt !== undefined && startedAt > writtenAt + PID_REUSE_SLACK_MS) return false;
  if (engine === false && state === "alive") return false;
  return touchedWithin(join(directory, "engine.heartbeat"), LOCK_FRESH_MS, probes.bootedAt)
    || touchedWithin(join(directory, "engine.pid"), LOCK_FRESH_MS, probes.bootedAt);
}

export function filePid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/** 拿到锁返回释放函数；已有引擎在跑返回 undefined。pid 参数只给测试用。 */
export function acquireInstance(directory: string, pid = process.pid, options: InstanceOptions = {}): (() => void) | undefined {
  const isEngine = options.isEngine;
  // engine.pid 和锁目录里通常是同一个 pid：同一次抢锁里一个 pid 只查一次（Windows 上一次查询要起一个 PowerShell）
  const inspected = new Map<number, ProcessIdentity>();
  const inspectOnce = (other: number) => {
    let identity = inspected.get(other);
    if (!identity) inspected.set(other, identity = inspectProcess(other));
    return identity;
  };
  const probes: Probes = {
    inspect: options.inspect ?? (isEngine ? ((other: number) => ({ engine: isEngine(other) })) : inspectOnce),
    state: options.processState ?? processState,
    bootedAt: options.bootTime?.() ?? bootTimeMs(),
  };
  const pidPath = join(directory, "engine.pid");
  const previous = filePid(pidPath);
  if (previous !== undefined && previous !== pid && ownerRunning(directory, previous, modifiedAt(pidPath), probes)) return undefined;
  const lockPath = join(directory, "engine.lock");
  const ownerPath = join(lockPath, "pid");
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = filePid(ownerPath);
    // 没有 pid 文件：别的引擎刚建好锁目录、还没写 pid；放了很久的、或者上一次开机留下的空目录是崩溃留下的
    if (owner === undefined && touchedWithin(lockPath, LOCK_FRESH_MS, probes.bootedAt)) return undefined;
    if (owner !== undefined && owner !== pid && ownerRunning(directory, owner, modifiedAt(ownerPath), probes)) return undefined;
    try {
      rmSync(ownerPath, { force: true });
      rmdirSync(lockPath);
      mkdirSync(lockPath);
    } catch (cleanupError) {
      if (["EEXIST", "ENOENT", "ENOTEMPTY"].includes((cleanupError as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw cleanupError;
    }
  }
  try {
    // 写着本进程 pid 的停止请求要留着：界面在本引擎还没写 engine.pid 时就退出了，会按子进程 pid 先写下它，
    // 主循环第一次检查就会照办；其余的都是过期文件
    const stopPath = join(directory, "engine.stop");
    if (filePid(stopPath) !== pid) {
      try { unlinkSync(stopPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    writeFileSync(ownerPath, String(pid));
    writeFileSync(pidPath, String(pid));
  } catch (error) {
    if (filePid(ownerPath) === pid) unlinkSync(ownerPath);
    rmdirSync(lockPath);
    throw error;
  }
  return () => {
    if (filePid(pidPath) === pid) unlinkSync(pidPath);
    if (filePid(ownerPath) === pid) {
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
    }
  };
}
