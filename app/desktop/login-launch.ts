import { app, systemPreferences } from "electron";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "./shared/config.js";
import { dataDir } from "./shared/paths.js";
import { spawnEngineDetached, type EngineSpawnOptions } from "./engine-spawn.js";
import { engineRuntimePaths, openAtLoginAcknowledged, openAtLoginWanted, type EngineRuntimePaths } from "./engine-runtime.js";
import { bootTimeMs, filePid, processState, type ProcessState } from "./engine/instance.js";
import { captureIntervalOf, heartbeatStaleAfterMs } from "./shared/browser-policy.js";
import { APP_PID_FILE, loginItemRegisteringRecently } from "./login-item.js";

/*
 * 登录时的一次性启动器（登录项以 `ScreenMemoDesktop --background` 拉起，main.ts 分流到这里）。
 * 只做一件事：按设置拉起录制引擎，然后马上退出——不拿单实例锁、不建窗口、不等 ready（所以也不起 GPU 进程）。
 * 之后常驻的只有引擎和它的原生助手。
 *
 * 只 import electron、node:*、shared/paths、shared/config、shared/browser-policy（心跳过期的纯函数）、engine-spawn、
 * engine-runtime、engine/instance（只用读 pid / process.kill(pid, 0) 的那几个函数）、login-item（「正在注册」标记、app.pid）：
 * 碰 cli / mcp / browser-integration / data-client 会把完整应用的初始化带进来。
 * 退出一律用 app.exit：app.quit 会走 before-quit，在完整应用里那会按 stop_on_quit 停掉引擎。
 * 整个流程不起 PowerShell、不核对引擎身份（每次要 0.7 s）：engine.pid 的进程活着 + 心跳新鲜、而且之后心跳还在往前走，
 * 才当引擎已在跑，省一次 node 启动。这个检查只为省一次启动，判断一律偏向拉起：漏判只多起一次 node，随后由引擎自己的
 * 实例锁（带身份核对）去重；误判却会让整个登录会话都不录制。
 * 唯一的子进程查询是 macOS 上核对 app.pid 里的进程是不是完整应用的那一次 ps（几毫秒，只在 app.pid 的进程活着时才查）。
 */

/** 时钟误差的余量：os.uptime() 的误差 + 开机后对时（和 engine/instance.ts 的 BOOT_SLACK_MS 一致）；比 now 还晚这么多的心跳不认 */
const CLOCK_SLACK_MS = 5_000;
/** 确认心跳是否在走时，多久读一次 */
const HEARTBEAT_POLL_MS = 500;

/** spawnEngineDetached 返回的子进程里，启动器只用到 once */
export interface SpawnedEngine {
  readonly pid?: number;
  once(event: "spawn", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface LoginLaunchDeps {
  platform: NodeJS.Platform;
  readConfig: () => Record<string, any>;
  /** macOS 屏幕录制授权状态（systemPreferences.getMediaAccessStatus("screen")）；只在 macOS 上调用 */
  screenAccess: () => string;
  dataDir: () => string;
  runtime: () => EngineRuntimePaths;
  spawnEngine: (options: EngineSpawnOptions) => SpawnedEngine;
  exit: (code: number) => void;
  /** 记一行到 engine.log（失败不影响流程） */
  log: (message: string) => void;
  /** 等 spawn / error 事件的上限，缺省 15 s */
  timeoutMs?: number;
  /** 进程在不在（process.kill(pid, 0)）；测试注入 */
  processState?: (pid: number) => ProcessState;
  /** 墙钟毫秒；测试注入 */
  now?: () => number;
  /** 这次开机的时刻（墙钟毫秒）；测试注入，缺省按 os.uptime() 推算 */
  bootTime?: () => number;
  /** 确认心跳在走时的等待；测试注入 */
  sleep?: (ms: number) => Promise<void>;
  /** 本程序（process.execPath）：完整应用和启动器是同一个可执行文件，按它认 app.pid 里的进程；缺省 process.execPath */
  execPath?: string;
  /** 本进程的 pid（app.pid 里写的是它就不算完整应用）；缺省 process.pid */
  selfPid?: number;
  /** macOS：pid 那个进程的命令行，查不到返回 null；缺省 psCommand。测试注入 */
  commandOf?: (pid: number) => string | null;
}

/** 看一眼时 engine.pid 里的进程和它最后一次心跳（墙钟毫秒） */
export interface EngineSighting {
  pid: number;
  beat: number;
}

/** engine.heartbeat 的时刻；没有文件、或写着 0（引擎退出时没删掉）返回 null。读不出数字（正好在写）用文件修改时间 */
export function readHeartbeat(directory: string): number | null {
  const heartbeatPath = join(directory, "engine.heartbeat");
  try {
    const text = readFileSync(heartbeatPath, "utf8").trim();
    const value = Number(text);
    const beat = text !== "" && Number.isSafeInteger(value) && value >= 0 ? value : statSync(heartbeatPath).mtimeMs;
    return beat > 0 ? beat : null;
  } catch {
    return null;
  }
}

/**
 * 看一眼：同一数据目录里像是有引擎在跑——engine.pid 的进程活着，engine.heartbeat 在 staleAfterMs 之内、这次开机之后、
 * 不晚于现在（引擎每轮循环都写；停下时先删心跳）。只读文件 + process.kill(pid, 0)。光看这一眼还不够，见 heartbeatAdvances。
 * - staleAfterMs 用宿主判断「是否在录」的同一个标准 heartbeatStaleAfterMs(采集间隔)，即 max(30 s, 3 × 采集间隔)，
 *   不用引擎实例锁那个宽得多的 2 分钟。
 * - 来自未来的心跳不认：墙钟被往回拨（双系统 RTC 一个存 UTC 一个存本地时间、开机后还没对时）时 now - beat 是负数，
 *   开机时刻也跟着墙钟前移，两项检查都会放过它。
 * - EPERM（denied）不算在跑：登录时不会已有提升权限运行的引擎，碰不了的基本是 pid 被系统进程复用了。
 */
export function runningEngine(directory: string, options: {
  processState?: (pid: number) => ProcessState; now?: number; bootTime?: number; staleAfterMs?: number;
} = {}): EngineSighting | null {
  const pid = filePid(join(directory, "engine.pid"));
  if (pid === undefined) return null;
  if ((options.processState ?? processState)(pid) !== "alive") return null;
  const beat = readHeartbeat(directory);
  if (beat === null) return null;
  const now = options.now ?? Date.now();
  const bootedAt = options.bootTime ?? bootTimeMs(now);
  const staleAfterMs = options.staleAfterMs ?? heartbeatStaleAfterMs(captureIntervalOf({}));
  if (beat > now + CLOCK_SLACK_MS) return null;
  if (now - beat > staleAfterMs) return null;
  if (beat < bootedAt - CLOCK_SLACK_MS) return null;
  return { pid, beat };
}

/**
 * 再确认：看到的心跳之后还在往前走，才算引擎真在跑。
 * 注销后马上重新登录（改缩放后「注销以应用」）、或快速启动下关机后很快开机时，上一个会话被直接结束的引擎留下的
 * engine.pid / engine.heartbeat 还新鲜，os.uptime() 也不归零，旧 pid 又可能正好被登录时新起的同用户进程复用——
 * 只看一眼会把不存在的引擎当成在跑。真在跑的引擎每个采集间隔写一次心跳，通常一个间隔内就能看到它前进；
 * 等到这次看到的心跳按 staleAfterMs 过期（最多等 staleAfterMs）还没动、或者心跳被删了（引擎正在停），都当没有引擎。
 * 只按次数数等待，不看墙钟：等的过程中对时把墙钟往回拨也不会越等越久。
 */
export async function heartbeatAdvances(directory: string, seen: EngineSighting, options: {
  now: number; staleAfterMs: number; sleep?: (ms: number) => Promise<void>; pollMs?: number;
}): Promise<boolean> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? HEARTBEAT_POLL_MS;
  const waitMs = Math.max(0, Math.min(seen.beat, options.now) + options.staleAfterMs - options.now);
  for (let waited = 0; waited < waitMs; waited += pollMs) {
    await sleep(pollMs);
    const beat = readHeartbeat(directory);
    if (beat === null) return false;
    if (beat > seen.beat) return true;
  }
  return false;
}

/**
 * macOS：pid 那个进程的命令行（`ps -ww -p <pid> -o command=`，-ww 不按终端宽度截断）。没有这个进程、ps 失败或超时返回 null。
 * 只要几毫秒；Windows 上没有这样便宜的办法（要起 PowerShell），所以只在 macOS 上用。
 */
export function psCommand(pid: number): string | null {
  try {
    return execFileSync("ps", ["-ww", "-p", String(Math.trunc(pid)), "-o", "command="], {
      encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * ps 的命令行是不是完整应用：程序是本程序（execPath：完整应用和启动器是同一个可执行文件），而且没带 --background
 * （带着的是另一个启动器）。ps 给的是 argv 用空格连起来的一行，程序路径里也可能有空格，所以按前缀比。
 */
export function isFullAppCommand(command: string, execPath: string): boolean {
  const line = command.trim();
  if (!execPath || (line !== execPath && !line.startsWith(`${execPath} `))) return false;
  return !line.slice(execPath.length).split(/\s+/).includes("--background");
}

/**
 * 完整应用开着吗：<数据目录>/app.pid（完整应用启动时写、正常退出时删，见 login-item.ts）里的进程活着、不是本进程，
 * 而且它的命令行是完整应用（isFullAppCommand）。返回完整应用的 pid，不是返回 null。
 * 只看 pid 活着不够：完整应用崩溃或被强制结束会留下 app.pid，pid 又可能被别的进程复用——误判成开着会让整个登录会话
 * 都不录制，所以查不了身份（ps 失败、读不到命令行）一律当没开。
 */
export function fullAppRunning(directory: string, options: {
  execPath: string;
  selfPid: number;
  commandOf: (pid: number) => string | null;
  processState?: (pid: number) => ProcessState;
}): number | null {
  const pid = filePid(join(directory, APP_PID_FILE));
  if (pid === undefined || pid === options.selfPid) return null;
  if ((options.processState ?? processState)(pid) !== "alive") return null;
  let command: string | null;
  try { command = options.commandOf(pid); } catch { command = null; }
  return command !== null && isFullAppCommand(command, options.execPath) ? pid : null;
}

/**
 * 跑一遍启动器流程，返回退出码（已经调过 deps.exit）。
 * - macOS 刚注册登录项（数据目录里有 15 秒内的 login-item.registering）：这是 register() 让 launchd 按 RunAtLoad
 *   立刻拉起的一次，不是登录，什么都不做，退出码 0；过期的标记顺手删掉（见 login-item.ts 开头）。
 * - macOS 完整应用开着（fullAppRunning）：多半是用户在「系统设置 › 通用 › 登录项」里批准时 launchd 立刻拉起的一次，
 *   也不是登录。完整应用开着时录不录由用户在应用里决定（用户可能刚停了录制），什么都不做，退出码 0。
 *   Windows 不查：Run 键只在登录时运行一次，那时完整应用不会已经开着；核对进程身份又要起 PowerShell。
 * - 设置关了（open_at_login 生效值为 false），或用户还没看到过这个选择（未 ack）：什么都不做，退出码 0。
 *   这是兜底：正常情况下这时登录项根本没注册；注销失败、或被别的工具留下时才会走到这里。
 * - macOS 没授权屏幕录制：什么都不做（不弹授权框），退出码 0。
 * - 同一数据目录已有引擎在跑（见 runningEngine、heartbeatAdvances）：不再拉起，退出码 0。
 * - 拉起引擎：等到子进程的 spawn 事件才退出（0）；error 事件或同步抛错退出码 1。
 */
export async function runLoginLaunch(deps: LoginLaunchDeps): Promise<number> {
  const finish = (code: number): number => {
    deps.exit(code);
    return code;
  };
  const log = (message: string): void => {
    try { deps.log(message); } catch { /* 日志写不了也照常退出 */ }
  };
  const now = (): number => deps.now?.() ?? Date.now();

  let directory: string | null = null;
  // 拿不到数据目录：跳过要读数据目录的几项检查，拉起时照样会报错。
  // （launchAtLogin 在这之前设 userData 时就要用数据目录，拿不到时在那里已经以退出码 1 退出；这里的兜底给直接调用的情况）
  try { directory = deps.dataDir(); } catch { /* 见上 */ }

  if (directory !== null && loginItemRegisteringRecently(directory, now())) {
    log("登录启动器：刚注册登录项时被系统立刻拉起，不是登录，不开始录制");
    return finish(0);
  }

  if (directory !== null && deps.platform === "darwin") {
    const appPid = fullAppRunning(directory, {
      execPath: deps.execPath ?? process.execPath,
      selfPid: deps.selfPid ?? process.pid,
      commandOf: deps.commandOf ?? psCommand,
      processState: deps.processState,
    });
    if (appPid !== null) {
      log(`登录启动器：ScreenMemo 已经开着（pid ${appPid}），录不录由应用里决定，不拉起录制引擎`);
      return finish(0);
    }
  }

  let config: Record<string, any>;
  try {
    config = deps.readConfig();
  } catch {
    config = {};
  }
  if (!openAtLoginWanted(config) || !openAtLoginAcknowledged(config)) {
    log("登录启动器：「登录时后台录制」没有开启，不拉起录制引擎");
    return finish(0);
  }
  if (deps.platform === "darwin") {
    let access = "unknown";
    try { access = deps.screenAccess(); } catch { /* 查不到按未授权处理 */ }
    if (access !== "granted") {
      log(`登录启动器：尚未授权屏幕录制（${access}），登录时不开始录制`);
      return finish(0);
    }
  }

  if (directory !== null) {
    const staleAfterMs = heartbeatStaleAfterMs(captureIntervalOf(config));
    const seen = runningEngine(directory, { processState: deps.processState, now: now(), bootTime: deps.bootTime?.(), staleAfterMs });
    if (seen !== null) {
      if (await heartbeatAdvances(directory, seen, { now: now(), staleAfterMs, sleep: deps.sleep })) {
        log(`登录启动器：录制引擎已在运行（pid ${seen.pid}），不再拉起`);
        return finish(0);
      }
      log(`登录启动器：engine.pid（${seen.pid}）的进程还在，但心跳没再更新，当作没有引擎在跑`);
    }
  }

  let child: SpawnedEngine;
  try {
    const runtime = deps.runtime();
    child = deps.spawnEngine({
      nodePath: runtime.nodePath,
      entryPath: runtime.entryPath,
      dataDir: deps.dataDir(),
      launch: "login",
      appLaunch: runtime.appLaunch,
      env: { SCREENMEMO_RESOURCES: runtime.resources },
    });
  } catch (error) {
    log(`登录启动器：拉起录制引擎失败：${describe(error)}`);
    return finish(1);
  }

  const code = await new Promise<number>((settle) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      log("登录启动器：等待录制引擎启动超时");
      settle(1);
    }, deps.timeoutMs ?? 15_000);
    child.once("spawn", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log(`登录启动器：由登录启动，已拉起录制引擎（pid ${child.pid ?? "?"}）`);
      settle(0);
    });
    child.once("error", (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log(`登录启动器：拉起录制引擎失败：${describe(error)}`);
      settle(1);
    });
  });
  return finish(code);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function appendEngineLog(message: string): void {
  appendFileSync(join(dataDir(), "engine.log"), `[${new Date().toISOString()}] ${message}\n`);
}

/**
 * main.ts 带 --background 时调用：用真实的 Electron / 文件系统跑启动器。在 ready 之前开始，也在 ready 之前退出。
 * 绝不抛错：任何一步出错（典型的是登录那一刻数据目录还不可用——漫游配置重定向到的网络共享还没连上，dataDir() 的 mkdir
 * 抛 ENOENT / EACCES）都尽量记一行，然后以退出码 1 退出。否则 ESM 入口的 import 会 reject，Electron 当成未捕获异常
 * 弹「A JavaScript error occurred in the main process」，接着照常走到 ready、起 GPU 和网络进程，又因为从没建过窗口、
 * 不会触发 window-all-closed，一直挂到注销。
 */
export async function launchAtLogin(): Promise<void> {
  try {
    // 和完整应用一致：同一个应用名、同一个 Chromium 配置目录（万一走到 ready，也不会在数据目录里建一份默认配置）
    app.setName("ScreenMemoDesktop");
    app.setPath("userData", join(dataDir(), "desktop-profile"));
    if (process.platform === "darwin") app.dock?.hide();
    await runLoginLaunch({
      platform: process.platform,
      readConfig,
      screenAccess: () => systemPreferences.getMediaAccessStatus("screen"),
      dataDir,
      runtime: () => engineRuntimePaths({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        execPath: process.execPath,
        appPath: app.getAppPath(),
        platform: process.platform,
        env: process.env,
      }),
      spawnEngine: spawnEngineDetached,
      exit: (code) => app.exit(code),
      log: appendEngineLog,
    });
  } catch (error) {
    const message = `登录启动器：启动失败：${describe(error)}`;
    try { appendEngineLog(message); } catch { /* 数据目录多半正是拿不到的那个 */ }
    try { console.error(message); } catch { /* 没有控制台 */ }
    app.exit(1);
  }
}
