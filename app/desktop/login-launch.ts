import { app, systemPreferences } from "electron";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "./shared/config.js";
import { dataDir } from "./shared/paths.js";
import { spawnEngineDetached, type EngineSpawnOptions } from "./engine-spawn.js";
import { engineRuntimePaths, openAtLoginAcknowledged, openAtLoginWanted, type EngineRuntimePaths } from "./engine-runtime.js";
import { bootTimeMs, filePid, LOCK_FRESH_MS, processState, type ProcessState } from "./engine/instance.js";
import { loginItemRegisteringRecently } from "./login-item.js";

/*
 * 登录时的一次性启动器（登录项以 `ScreenMemoDesktop --background` 拉起，main.ts 分流到这里）。
 * 只做一件事：按设置拉起录制引擎，然后马上退出——不拿单实例锁、不建窗口、不等 ready（所以也不起 GPU 进程）。
 * 之后常驻的只有引擎和它的原生助手。
 *
 * 只 import electron、node:*、shared/paths、shared/config、engine-spawn、engine-runtime、engine/instance（只用读 pid /
 * process.kill(pid, 0) 的那几个函数）、login-item（「正在注册」标记）：
 * 碰 cli / mcp / browser-integration / data-client 会把完整应用的初始化带进来。
 * 退出一律用 app.exit：app.quit 会走 before-quit，在完整应用里那会按 stop_on_quit 停掉引擎。
 * 整个流程不起 PowerShell、不核对引擎身份（每次要 0.7 s）：只看 engine.pid 的进程活着 + 心跳新鲜就当引擎已在跑，
 * 省一次 node 启动；看不准的（引擎刚起来还没写心跳）照样拉起，两个引擎同时起来时由引擎自己的实例锁去重。
 */

/** 引擎启动时刻之前多久的心跳不算这次开机的（os.uptime() 的误差 + 开机后对时），和 engine/instance.ts 一致 */
const BOOT_SLACK_MS = 5_000;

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
}

/**
 * 同一数据目录里已经有引擎在跑：engine.pid 的进程还在（EPERM 也算在），而且 engine.heartbeat 在 LOCK_FRESH_MS 之内、
 * 这次开机之后更新过（引擎每轮循环都写；停下时先删心跳）。返回它的 pid，否则 null。只读文件 + process.kill(pid, 0)。
 * 上一次开机留下的 engine.pid 可能正好被别的进程复用，所以心跳必须是这次开机之后写的。
 */
export function runningEngine(directory: string, options: {
  processState?: (pid: number) => ProcessState; now?: number; bootTime?: number;
} = {}): number | null {
  const pid = filePid(join(directory, "engine.pid"));
  if (pid === undefined) return null;
  if ((options.processState ?? processState)(pid) === "gone") return null;
  const heartbeatPath = join(directory, "engine.heartbeat");
  let beat: number;
  try {
    // 读不出数字（正好在写）用文件修改时间；写着 0 是引擎退出时没删掉心跳，当作过期
    const text = readFileSync(heartbeatPath, "utf8").trim();
    const value = Number(text);
    beat = text !== "" && Number.isSafeInteger(value) && value >= 0 ? value : statSync(heartbeatPath).mtimeMs;
  } catch {
    return null;
  }
  const now = options.now ?? Date.now();
  const bootedAt = options.bootTime ?? bootTimeMs(now);
  return now - beat <= LOCK_FRESH_MS && beat >= bootedAt - BOOT_SLACK_MS ? pid : null;
}

/**
 * 跑一遍启动器流程，返回退出码（已经调过 deps.exit）。
 * - macOS 刚注册登录项（数据目录里有 15 秒内的 login-item.registering）：这是 register() 让 launchd 按 RunAtLoad
 *   立刻拉起的一次，不是登录，什么都不做，退出码 0；过期的标记顺手删掉（见 login-item.ts 开头）。
 * - 设置关了（open_at_login 生效值为 false），或用户还没看到过这个选择（未 ack）：什么都不做，退出码 0。
 *   这是兜底：正常情况下这时登录项根本没注册；注销失败、或被别的工具留下时才会走到这里。
 * - macOS 没授权屏幕录制：什么都不做（不弹授权框），退出码 0。
 * - 同一数据目录已有引擎在跑（见 runningEngine）：不再拉起，退出码 0。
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
  try { directory = deps.dataDir(); } catch { /* 拿不到数据目录：跳过两项检查，拉起时照样会报错 */ }

  if (directory !== null && loginItemRegisteringRecently(directory, now())) {
    log("登录启动器：刚注册登录项时被系统立刻拉起，不是登录，不开始录制");
    return finish(0);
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
    const pid = runningEngine(directory, { processState: deps.processState, now: now(), bootTime: deps.bootTime?.() });
    if (pid !== null) {
      log(`登录启动器：录制引擎已在运行（pid ${pid}），不再拉起`);
      return finish(0);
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

/** main.ts 带 --background 时调用：用真实的 Electron / 文件系统跑启动器。在 ready 之前开始，也在 ready 之前退出。 */
export async function launchAtLogin(): Promise<void> {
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
}
