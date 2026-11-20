import { execFile, type ChildProcess } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { LOCK_FRESH_MS, parseWindowsProcess, windowsProcessQueryArgs } from "./engine/instance.js";
import { buildInfoPath, readBuildInfo, readEngineBuild, type EngineBuildStamp } from "./engine/build-stamp.js";
import { spawnEngineDetached } from "./engine-spawn.js";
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
  /** 录制图标菜单里「打开 ScreenMemo」要执行的程序和参数，原样转给 spawnEngineDetached */
  appLaunch?: { exe: string; args: string[] };
}

interface EngineProcess {
  pid: number;
  kind: "node" | "legacy";
}

/** 一个进程的可执行文件和命令行；进程不在、或者查不到返回 null */
export interface ProcessInfo {
  executable: string;
  command: string;
}

/** 按 pid 读进程身份（Windows 起 PowerShell 查 Win32_Process，别的平台 ps），查询本身失败时抛错 */
export type ProcessQuery = (pid: number) => Promise<ProcessInfo | null>;

/**
 * 核对过身份的 pid 在这么久之内可以一直信任，不用再起 PowerShell；超过了而心跳也这么久没动（引擎卡住，或者早就
 * 没了、pid 被别的进程复用），才重新核对一次。和实例锁判断心跳过期用同一个阈值（引擎每轮循环都写心跳，采集间隔
 * 最长一分钟，留足了余量）。
 */
const IDENTITY_TRUST_MS = LOCK_FRESH_MS;

/** 自己拉起的引擎退出后，最多再等这么久看看是不是另一个引擎（登录启动器同时拉起的）抢先拿到了实例锁 */
const RACE_GRACE_MS = 5_000;

/**
 * 引擎拿到实例锁（写 engine.pid）之后马上写 engine.build，两者之间只有一瞬。engine.pid 是这么久之内写的，
 * 而 engine.build 还不是它的，就再等一会儿（最多 STAMP_WAIT_MS）再判定，免得把刚起来的新引擎当成旧版换掉。
 */
const STAMP_GRACE_MS = 10_000;
const STAMP_WAIT_MS = 3_000;

let runtime: EngineRuntime | undefined;
let starting: Promise<EngineStatus> | undefined;
let child: ChildProcess | undefined;
/** 正在按「关闭时停止录制」退出：不再拉起新引擎 */
let quitRequested = false;
/** 正在把旧版引擎换成本版的（见 ensureCurrentEngine） */
let upgrading: Promise<EngineUpgradeOutcome> | undefined;
/** 旧引擎已经退出、新引擎还没起来：engine_status 照样报在录，界面不闪一下「已暂停」 */
let restarting = false;
/** stop_engine 的次数：换引擎途中用户点了「停止录制」，就不再拉起新引擎 */
let stopRequests = 0;
/** 应用正在退出（不停引擎的那种，见 settleEngineUpgrade）：不再开始新的换引擎 */
let upgradesClosed = false;

/**
 * 「engine.pid 里的这个 pid 核对过了」：只认同一个 pid、同一份 engine.pid（修改时间相同）。
 * 进程没了（pid 死过一次）、engine.pid 换了 pid 或重写过，就作废重查。engine 为 null 是核对过「不是引擎」
 * （pid 被别的进程复用了）——同样只查一次，免得 start() 的等待循环每 100 ms 起一个 PowerShell。
 * 查询本身失败（超时、没有 PowerShell）不缓存，下次再查。
 */
interface VerifiedIdentity {
  pid: number;
  pidFileMtimeMs: number;
  engine: EngineProcess | null;
  verifiedAt: number;
}
let verified: VerifiedIdentity | undefined;

/**
 * 正在进行的身份查询：同一个 pid、同一份 engine.pid 的查询同时只起一个（打开应用时 engine_status 和自动启动的
 * start_engine 前后脚进来；登录时机器忙、PowerShell 超过 5 秒，窗口的轮询会叠起来），后来的都等这一个。结束（不论成败）就清掉。
 */
interface PendingLookup {
  pid: number;
  pidFileMtimeMs: number;
  promise: Promise<ProcessInfo | null>;
}
let pending: PendingLookup | undefined;

async function defaultProcessQuery(pid: number): Promise<ProcessInfo | null> {
  if (process.platform === "win32") {
    // 和引擎的实例锁同一条查询：输出编码设成了 UTF-8，安装路径里有中文用户名之类的非 ASCII 字符时命令行才不会变成乱码
    // （乱码会让在录的引擎一直被认成「不是引擎」：状态显示没在录、停不掉、再点开始报「未能启动」）
    const result = await execute("powershell.exe", windowsProcessQueryArgs(pid), { windowsHide: true, timeout: 15_000 });
    const found = parseWindowsProcess(result.stdout);
    return found && { executable: found.executable || found.name, command: found.command };
  }
  const [image, args] = await Promise.all([
    execute("ps", ["-p", String(Math.trunc(pid)), "-o", "comm="], { timeout: 5_000 }),
    execute("ps", ["-p", String(Math.trunc(pid)), "-o", "command="], { timeout: 5_000 }),
  ]);
  return { executable: image.stdout.trim(), command: args.stdout };
}

let queryProcess: ProcessQuery = defaultProcessQuery;

/** 换掉进程身份查询（测试用，不给就恢复默认）；顺带清掉已核对的缓存 */
export function setProcessQuery(query?: ProcessQuery): void {
  queryProcess = query ?? defaultProcessQuery;
  verified = undefined;
  pending = undefined;
}

export function configureEngine(options: EngineRuntime): void {
  const nodePath = isAbsolute(options.nodePath) || /[\\/]/.test(options.nodePath)
    ? resolve(options.nodePath)
    : options.nodePath;
  runtime = {
    nodePath,
    entryPath: resolve(options.entryPath),
    ...(options.appLaunch ? { appLaunch: { exe: options.appLaunch.exe, args: [...options.appLaunch.args] } } : {}),
  };
  // 认引擎要看入口脚本和 node 的名字，换了运行时之前的结论就不算数了
  verified = undefined;
}

function readNumber(path: string): number | null {
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch { return null; }
}

function modifiedAt(path: string): number | null {
  try { return statSync(path).mtimeMs; }
  catch { return null; }
}

function normalize(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** 按可执行文件和命令行认引擎：旧版的 memo-engine，或者命令行带着本应用的入口脚本和 node */
function identify(pid: number, info: ProcessInfo | null): EngineProcess | null {
  if (info === null) return null;
  const name = basename(normalize(info.executable));
  if (name === "memo-engine" || name === "memo-engine.exe") return { pid, kind: "legacy" };
  const line = normalize(info.command);
  return runtime && line.includes(normalize(runtime.entryPath)) && line.includes(normalize(basename(runtime.nodePath)))
    ? { pid, kind: "node" } : null;
}

/**
 * engine.pid 里那个进程是不是在跑的引擎。同一个 pid 只核对一次身份（Windows 上一次 PowerShell 要 0.7 CPU-s、
 * 80 多 MB），之后只看进程还在不在（kill(pid, 0)，不到 1 ms）和心跳；窗口每 5 秒一次的 engine_status、
 * start() 的等待循环都走这里（requestStop() 的等待循环连这里都不走，见下）。缓存没命中时，同时进来的调用共用一次查询。
 */
async function runningEngine(): Promise<EngineProcess | null> {
  const directory = dataDir();
  const pidPath = join(directory, "engine.pid");
  const pid = readNumber(pidPath);
  if (pid === null) return null;
  if (!processAlive(pid)) {
    // pid 死过一次：之后哪怕被复用，也不再是核对过的那个进程
    if (verified?.pid === pid) verified = undefined;
    return null;
  }
  const pidFileMtimeMs = modifiedAt(pidPath) ?? 0;
  const now = Date.now();
  const cached = verified;
  if (cached && cached.pid === pid && cached.pidFileMtimeMs === pidFileMtimeMs) {
    // 刚核对过，或者引擎还在按时写心跳：信任之前的结论
    if (now - cached.verifiedAt <= IDENTITY_TRUST_MS) return cached.engine;
    if (cached.engine !== null) {
      const heartbeatPath = join(directory, "engine.heartbeat");
      const heartbeat = readNumber(heartbeatPath);
      if (heartbeat !== null && now - heartbeat <= IDENTITY_TRUST_MS) return cached.engine;
      // 正在退出：引擎收尾的第一步就删心跳，要等 worker、数据库都关好才删 engine.pid。心跳没了、停止请求写的是它、
      // 而且是刚写的，就是在退出途中，照旧信任（崩溃会留下旧心跳；停止请求放久了也不算，免得 pid 复用后一直认错）
      const stopPath = join(directory, "engine.stop");
      const stopAt = modifiedAt(stopPath);
      if (modifiedAt(heartbeatPath) === null && readNumber(stopPath) === pid
        && stopAt !== null && now - stopAt <= IDENTITY_TRUST_MS) return cached.engine;
    }
  }
  let lookup = pending;
  if (!lookup || lookup.pid !== pid || lookup.pidFileMtimeMs !== pidFileMtimeMs) {
    const started: PendingLookup = { pid, pidFileMtimeMs, promise: Promise.resolve().then(() => queryProcess(pid)) };
    const clear = () => { if (pending === started) pending = undefined; };
    started.promise.then(clear, clear);
    pending = lookup = started;
  }
  let info: ProcessInfo | null;
  try { info = await lookup.promise; }
  catch { return null; }
  const engine = identify(pid, info);
  // 查询期间 engine.pid 可能已经换了（新引擎刚写下）：只缓存和查询时对得上的结论
  if (readNumber(pidPath) === pid && (modifiedAt(pidPath) ?? 0) === pidFileMtimeMs) {
    verified = { pid, pidFileMtimeMs, engine, verifiedAt: Date.now() };
  }
  return engine;
}

async function status(): Promise<EngineStatus> {
  const engine = await runningEngine();
  return {
    running: engine !== null,
    pid: engine?.pid ?? null,
    lastHeartbeatMs: readNumber(join(dataDir(), "engine.heartbeat")),
  };
}

/** 界面轮询的 engine_status：换引擎的空档（旧的已退出、新的还没写 engine.pid）也算在录，pid 为 null */
async function engineStatus(): Promise<EngineStatus> {
  const current = await status();
  return !current.running && restarting ? { ...current, running: true } : current;
}

async function stopLegacy(engine: EngineProcess): Promise<void> {
  const confirmed = await runningEngine();
  if (confirmed?.pid !== engine.pid || confirmed.kind !== "legacy") return;
  try { process.kill(engine.pid, process.platform === "win32" ? "SIGTERM" : "SIGINT"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  while (processAlive(engine.pid)) await delay(100);
}

/**
 * 别的引擎看起来正在起来、或者已经起来了（ownPid 是自己拉起、已经退出的那个）：
 * 锁目录刚建好还没写 pid，或者锁目录 / engine.pid 里写着另一个活着、还没被认定「不是引擎」的进程。
 */
function anotherEngineLikely(directory: string, ownPid: number | undefined): boolean {
  const lockPath = join(directory, "engine.lock");
  const lockMtime = modifiedAt(lockPath);
  if (lockMtime === null) return false;
  const candidates = [readNumber(join(lockPath, "pid")), readNumber(join(directory, "engine.pid"))];
  if (candidates[0] === null && Date.now() - lockMtime <= RACE_GRACE_MS) return true;
  return candidates.some((pid) => pid !== null && pid !== ownPid && processAlive(pid)
    && !(verified?.pid === pid && verified.engine === null));
}

async function start(): Promise<EngineStatus> {
  if (!runtime) throw new Error("采集引擎运行时尚未配置");
  const current = await runningEngine();
  if (current?.kind === "node") return status();
  if (current?.kind === "legacy") await stopLegacy(current);
  if (quitRequested) throw new Error("ScreenMemo 正在退出，不再启动采集引擎");
  const directory = dataDir();
  let failure: Error | undefined;
  let exited = false;
  // 建目录、删掉过期的停止请求（新引擎会保留写着自己 pid 的停止请求，不能让旧文件碰巧撞上）、日志都在里面
  const started = spawnEngineDetached({
    nodePath: runtime.nodePath,
    entryPath: runtime.entryPath,
    dataDir: directory,
    launch: "app",
    ...(runtime.appLaunch ? { appLaunch: runtime.appLaunch } : {}),
  });
  child = started;
  started.once("error", (error) => { failure = error; });
  started.once("exit", () => {
    exited = true;
    if (child === started) child = undefined;
  });
  while (true) {
    if (failure) throw new Error(`启动采集引擎失败：${failure.message}`);
    const next = await status();
    if (next.running) return next;
    if (exited) {
      // 自己拉起的引擎退出了，未必是失败：登录启动器和用户点开应用可能同时拉起引擎，另一个先拿到了实例锁，
      // 这一个看到后就退出。再确认一下有没有别的引擎在跑（或正在起来），有就当成功
      const deadline = Date.now() + RACE_GRACE_MS;
      while (Date.now() < deadline && anotherEngineLikely(directory, started.pid)) {
        await delay(100);
        const again = await status();
        if (again.running) return again;
      }
      throw new Error("采集引擎未能启动，请查看 engine.log");
    }
    await delay(100);
  }
}

async function startEngine(): Promise<EngineStatus> {
  if (!starting) starting = start().finally(() => { starting = undefined; });
  return starting;
}

/** 记一行到 engine.log（和登录启动器同样的格式）并打到控制台；写不了日志不影响流程 */
function logEngine(message: string): void {
  console.info(message);
  try { appendFileSync(join(dataDir(), "engine.log"), `[${new Date().toISOString()}] ${message}\n`); }
  catch { /* 日志写不了照常继续 */ }
}

export type EngineUpgradeOutcome =
  /** 没有引擎在跑（或运行时没配置、正在退出、核对版本的途中引擎自己退出了）：什么都不做，不会因此开始录制 */
  | "not-running"
  /** 在跑的就是本版的引擎 */
  | "current"
  /** 旧版的 memo-engine：沿用原来的处理（点开始录制时 start() 停掉它、换成 node 引擎） */
  | "legacy"
  /** 读不到本应用的 build-info.json，没法比对，不动 */
  | "unknown"
  /**
   * 有人已经在停它，或者换的途中用户停了录制、应用开始退出：没有拉起新的。还没动旧的时就停手（这时开始不停引擎的
   * 退出，旧的接着录）；已经让旧的停了的，是用户停了录制或按「关闭时停止录制」退出
   */
  | "skipped"
  | "restarted"
  /** 旧的停了，新的没起来（详情在 engine.log） */
  | "failed";

/**
 * 在跑的 node 引擎的 engine.build（只认写着它 pid 的那份）。刚起来的引擎可能还没来得及写，见 STAMP_GRACE_MS。
 * 返回 null：没有（更早的引擎不写它）、或者是别的引擎留下的。cancelled() 为真（等的途中用户停了录制、应用开始退出）就不再等。
 */
async function engineStamp(directory: string, pid: number, cancelled: () => boolean): Promise<EngineBuildStamp | null> {
  const deadline = Date.now() + STAMP_WAIT_MS;
  while (true) {
    const stamp = readEngineBuild(directory);
    if (stamp?.pid === pid) return stamp;
    const pidAt = modifiedAt(join(directory, "engine.pid"));
    if (pidAt === null || Date.now() - pidAt > STAMP_GRACE_MS || Date.now() >= deadline || cancelled()) return null;
    await delay(100);
  }
}

/**
 * 应用更新后换上新引擎。引擎是独立常驻进程：Windows 覆盖安装前安装器会停掉它，但 macOS 拖拽覆盖没有这样的钩子，
 * 开发版每次 npm run dev 都重新编译——新版应用启动后认出的「在跑的引擎」可能还是旧代码。
 * 比对数据目录里的 engine.build（引擎启动时记下的构建标识）和本应用入口脚本旁边的 build-info.json：
 * 不同、或者没有 engine.build（更早的引擎不写它），就按停止协议停掉旧的、以 launch=app 拉起新的。
 * - 只在原来就有引擎在跑时才换；没在跑就什么都不做（不会因此开始录制）。旧版的 memo-engine 不在这里处理。
 * - 换的途中用户点了「停止录制」（按钮或录制图标菜单）、或者按「关闭时停止录制」退出：不再拉起新的。
 *   不停引擎的那种退出（settleEngineUpgrade）：还没动旧的就不动了，旧的接着录；已经在停旧的，就照样拉起新的。
 * - 用户点「开始录制」和这里拉起共用同一次 start()，不会起两个。
 * 从不抛错；同时只跑一次。app-main 在窗口出来后调一次。
 */
export function ensureCurrentEngine(): Promise<EngineUpgradeOutcome> {
  if (!upgrading) {
    upgrading = upgradeEngine().catch((error): EngineUpgradeOutcome => {
      logEngine(`检查录制引擎版本失败：${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }).finally(() => { upgrading = undefined; });
  }
  return upgrading;
}

/**
 * 退出时（不停止引擎的那种）等正在进行的换引擎做完，最多 timeoutMs：旧引擎已经收到停止请求，这时不等就退出，
 * 新引擎就没人拉起了，后台录制会就此停下。没在换就马上返回。从不抛错。
 * 调了它就是在退出：之后再调 ensureCurrentEngine 什么都不做（返回 not-running）——不然退出途中才开始的换引擎
 * 停了旧的、还没来得及拉起新的，应用就退出了，用户选了「关闭时不停止录制」，录制却停了。
 */
export async function settleEngineUpgrade(timeoutMs = 10_000): Promise<void> {
  upgradesClosed = true;
  const pending = upgrading;
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function upgradeEngine(): Promise<EngineUpgradeOutcome> {
  // 一进来、任何 await 之前就记下：之后（等 start()、核对身份、等 engine.build 的这几秒）用户点的「停止录制」都要算上
  const generation = stopRequests;
  if (!runtime || quitRequested || upgradesClosed) return "not-running";
  // 正在拉起（自动启动、用户点了开始）：拉起的要么是在跑的那个，要么是本版的新引擎，等它有了结果再看
  if (starting) await starting.catch(() => undefined);
  const current = await runningEngine();
  if (current === null) return "not-running";
  if (current.kind === "legacy") return "legacy";
  const infoPath = buildInfoPath(dirname(dirname(runtime.entryPath)));
  const expected = readBuildInfo(infoPath);
  if (expected === null) {
    logEngine(`读不到本应用的引擎构建标识（${infoPath}），不核对在跑的录制引擎是不是新版`);
    return "unknown";
  }
  const directory = dataDir();
  const cancelled = () => stopRequests !== generation || quitRequested || upgradesClosed;
  const stamp = await engineStamp(directory, current.pid, cancelled);
  if (stamp?.build === expected) return "current";
  // 上面等的这段时间里用户点了「停止录制」、或者应用开始退出：不插手，也不拉起
  // （引擎可能已经停好、连停止请求都删了，下面光看 engine.stop 认不出来；不停引擎的退出则让旧的接着录）
  if (cancelled()) return "skipped";
  // 引擎已经自己退出了（录制图标菜单里的「停止录制」、崩溃）：没有要换的，也不因此开始录制。
  // 从这里到 stopProcess 写下停止请求之间没有 await，不会再错过
  if (!processAlive(current.pid) || readNumber(join(directory, "engine.pid")) !== current.pid) return "not-running";
  // 已经有人在停它（停止请求写的就是它，比如录制图标菜单）：不插手，也不再拉起
  if (readNumber(join(directory, "engine.stop")) === current.pid) return "skipped";
  logEngine(stamp
    ? `在跑的录制引擎（pid ${current.pid}）是旧版（构建 ${stamp.build}，本应用 ${expected}），换成新版`
    : `在跑的录制引擎（pid ${current.pid}）没有记下构建标识，是更早的版本，换成新版（构建 ${expected}）`);
  await stopProcess(current);
  // 等旧引擎退出的这段时间里用户停了录制、或者按「关闭时停止录制」退出应用：不再拉起。
  // 不停引擎的那种退出（upgradesClosed）照样拉起：旧的已经停了，settleEngineUpgrade 正等着新的起来
  if (stopRequests !== generation || quitRequested) {
    logEngine("旧版录制引擎已停止；期间录制被停止或应用正在退出，不再拉起新版");
    return "skipped";
  }
  restarting = true;
  try {
    // 和 start_engine 共用同一次 start()：用户刚好在这时点了开始，也只起一个
    const next = await startEngine();
    logEngine(`已换上新版录制引擎（pid ${next.pid ?? "?"}）`);
    return "restarted";
  } catch (error) {
    logEngine(`换新版录制引擎失败：${error instanceof Error ? error.message : String(error)}`);
    return "failed";
  } finally {
    restarting = false;
  }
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
  await stopProcess(current, signal);
  return "stopped";
}

/**
 * 停掉核对过身份的这个引擎并等它退出。current 在循环前已经核对过身份，等待时每轮只看 engine.pid
 * 还是不是这一份（引擎退出前最后一步删掉它）、进程还在不在（读文件 + kill(pid, 0)，不到 1 ms），不再查身份。
 */
async function stopProcess(current: EngineProcess, signal?: AbortSignal): Promise<void> {
  if (current.kind === "legacy") {
    await stopLegacy(current);
    return;
  }
  writeStopFile(current.pid);
  const pidPath = join(dataDir(), "engine.pid");
  const pidFileMtimeMs = modifiedAt(pidPath);
  let confirmedAt = Date.now();
  // engine.pid 被删掉或改写（正常退出最后一步删它）、或者进程没了（崩溃），就是退出了
  while (readNumber(pidPath) === current.pid && modifiedAt(pidPath) === pidFileMtimeMs && processAlive(current.pid)) {
    if (signal?.aborted) throw signal.reason;
    // 退出卡了很久：偶尔走一次完整核对，兜住「崩溃留下 engine.pid、两轮检查之间 pid 又被别的进程复用」这种情况
    if (Date.now() - confirmedAt > IDENTITY_TRUST_MS) {
      if ((await runningEngine())?.pid !== current.pid) break;
      confirmedAt = Date.now();
    }
    await delay(100);
  }
}

async function stopEngine(): Promise<EngineStatus> {
  // 同步记下：正在换引擎的话，旧的停了就不再拉起新的（已经拉起的，下面的 requestStop 等它起来后停掉）
  stopRequests += 1;
  await requestStop();
  return status();
}

/**
 * 不等进程身份核对（缓存没命中时 Windows 上要起一个 PowerShell，可能很慢甚至卡住），马上把停止请求写给眼下的引擎：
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
  engine_status: engineStatus,
  start_engine: startEngine,
  stop_engine: stopEngine,
};
