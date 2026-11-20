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
 * 按查询输出认引擎（engineProcess 用，单独拿出来好测）。Windows 的输出是「进程名<TAB>命令行」，别的平台是 ps 的命令行。
 *   - 什么都没有：没有这个进程 → false；
 *   - 有进程、却读不到命令行（提升权限运行的进程，非提升的查询只拿得到名字）→ null：认不出是不是引擎，
 *     交给心跳兜底（复审 guard-engine#3：以前当成「不是引擎」，新引擎抢走锁，两个引擎同时截图）；
 *   - 命令行带着本引擎的入口脚本、任何 …/engine/main.js，或旧版的 memo-engine → true，否则 false。
 */
export function engineFromQuery(output: string, entry: string, platform: string = process.platform): boolean | null {
  const text = output.replace(/\r?\n+$/, "");
  if (!text.trim()) return false;
  let command = text;
  if (platform === "win32") {
    const tab = text.indexOf("\t");
    command = tab < 0 ? "" : text.slice(tab + 1);
  }
  if (!command.trim()) return null;
  const line = normalize(command, platform);
  if (line.includes("memo-engine")) return true;
  if (entry && line.includes(normalize(entry, platform))) return true;
  return /\/engine\/main\.[cm]?js\b/.test(line);
}

/**
 * 这个 pid 现在是不是采集引擎：引擎被强制结束（关终端、断电）后，pid 可能已经被别的进程复用，
 * 光看「进程活着」会让新引擎永远起不来。按命令行认（见 engineFromQuery）。查不出来（没有 PowerShell / ps、超时、
 * 读不到命令行）返回 null。
 */
export function engineProcess(pid: number, entry = process.argv[1] ?? ""): boolean | null {
  let text: string;
  try {
    text = process.platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
        + `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${Math.trunc(pid)}'; if ($null -ne $p) { '' + $p.Name + [char]9 + $p.CommandLine }`],
      { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] })
      : execFileSync("ps", ["-p", String(Math.trunc(pid)), "-o", "command="], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps 找不到这个进程时退出码是 1
    if (process.platform !== "win32" && (error as { status?: number }).status === 1) return false;
    return null;
  }
  return engineFromQuery(text, entry);
}

/** 文件的修改时间；读不到返回 undefined */
function modifiedAt(path: string): number | undefined {
  try { return statSync(path).mtimeMs; }
  catch { return undefined; }
}

/** 写于这次开机之前（读不到的不算） */
function beforeBoot(path: string, bootedAt: number): boolean {
  const mtime = modifiedAt(path);
  return mtime !== undefined && mtime < bootedAt - BOOT_SLACK_MS;
}

/** 这次开机之后、ms 之内动过：早于开机的一律算过期——快速重启后，上一次开机留下的心跳哪怕只隔了一分钟也不算数 */
function touchedWithin(path: string, ms: number, bootedAt: number): boolean {
  const mtime = modifiedAt(path);
  return mtime !== undefined && Date.now() - mtime <= ms && mtime >= bootedAt - BOOT_SLACK_MS;
}

export type InstanceOptions = {
  /** 认进程身份；测试注入 */
  isEngine?: (pid: number) => boolean | null;
  /** 进程在不在、有没有权限；测试注入 */
  processState?: (pid: number) => ProcessState;
  /** 这次开机的时刻（墙钟毫秒）；测试注入，缺省按 os.uptime() 推算 */
  bootTime?: () => number;
};

type Probes = { isEngine: (pid: number) => boolean | null; state: (pid: number) => ProcessState; bootedAt: number };

/**
 * source（engine.pid 或锁目录里的 pid 文件）里写的那个进程是不是还在跑的引擎。
 * - source 写于这次开机之前：写它的进程早就没了，pid 即使活着也是被别的进程复用的（开机时 pid 分配很有规律，
 *   常常正好落到提升权限的系统进程上，查出来是 denied）——直接当过期，连身份都不用查。
 * - 认得出就按认的；认不出（查不了、读不到命令行），或者没有权限碰它（denied：提升权限运行的引擎，命令行读到的
 *   也未必全）而又没认出是引擎时，看心跳 / pid 文件：引擎每轮都写心跳，在跑的引擎不会被抢走锁，两个引擎不会同时
 *   截图（复审 guard-engine#3）；心跳停了很久、或者是上一次开机写的，才当锁过期。
 */
function ownerRunning(directory: string, pid: number, source: string, probes: Probes): boolean {
  if (beforeBoot(source, probes.bootedAt)) return false;
  const state = probes.state(pid);
  if (state === "gone") return false;
  const identity = probes.isEngine(pid);
  if (identity === true) return true;
  if (identity === false && state === "alive") return false;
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
  const probes: Probes = {
    isEngine: options.isEngine ?? ((other: number) => engineProcess(other)),
    state: options.processState ?? processState,
    bootedAt: options.bootTime?.() ?? bootTimeMs(),
  };
  const pidPath = join(directory, "engine.pid");
  const previous = filePid(pidPath);
  if (previous !== undefined && previous !== pid && ownerRunning(directory, previous, pidPath, probes)) return undefined;
  const lockPath = join(directory, "engine.lock");
  const ownerPath = join(lockPath, "pid");
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = filePid(ownerPath);
    // 没有 pid 文件：别的引擎刚建好锁目录、还没写 pid；放了很久的、或者上一次开机留下的空目录是崩溃留下的
    if (owner === undefined && touchedWithin(lockPath, LOCK_FRESH_MS, probes.bootedAt)) return undefined;
    if (owner !== undefined && owner !== pid && ownerRunning(directory, owner, ownerPath, probes)) return undefined;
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
