import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";

/** 引擎从哪里被拉起：用户点开应用 / 登录时的启动器。引擎据此决定要不要推迟 OCR（见 engine/main.ts）。 */
export type EngineLaunchKind = "app" | "login";

export interface EngineSpawnOptions {
  /** node 可执行文件（打包版是 resources/engine/node(.exe)，dev 是系统 node） */
  nodePath: string;
  /** 引擎入口 main.js 的绝对路径 */
  entryPath: string;
  /** 数据目录：cwd、engine.log、engine.stop 都在这里 */
  dataDir: string;
  launch: EngineLaunchKind;
  /**
   * 「打开 ScreenMemo」时要执行的程序和参数（录制图标菜单用）。
   * 打包版是 [ScreenMemoDesktop.exe]；dev 是 [electron.exe, app 目录]。不给就不传，图标菜单里不出现「打开」。
   */
  appLaunch?: { exe: string; args: string[] };
  /** 额外环境变量，覆盖在 process.env 之上 */
  env?: NodeJS.ProcessEnv;
}

/** 引擎和录制图标约定的环境变量名（两边都从这里取，别各写一份字符串）。 */
export const ENGINE_ENV = {
  dataDir: "SCREENMEMO_DATA_DIR",
  resources: "SCREENMEMO_RESOURCES",
  launch: "SCREENMEMO_LAUNCH",
  appExe: "SCREENMEMO_APP_EXE",
  /** JSON 字符串数组 */
  appArgs: "SCREENMEMO_APP_ARGS",
} as const;

/**
 * 引擎的 node 参数（放在入口脚本之前）：不打印 ExperimentalWarning。引擎和 OCR 子进程用 node:sqlite，
 * 不加的话每次启动都往 engine.log 写两行「SQLite is an experimental feature」。
 * --disable-warning 从 Node 21.3 / 20.11 起就有，node:sqlite 要 22.5 以上，能跑引擎的 node 都认得它
 * （打包版随包的是 Node 24，见 scripts/stage-runtime.mjs）。只按类型关掉这一类警告，别的警告照常进日志。
 */
export const ENGINE_NODE_FLAGS: readonly string[] = ["--disable-warning=ExperimentalWarning"];

/**
 * 拉起引擎的完整参数：node 参数在前，入口脚本在后。命令行里照样带着 node 和入口脚本的路径，
 * engine-control 按「命令行包含入口脚本和 node 的名字」认引擎、引擎实例锁按入口脚本认，都不受影响。
 */
export function engineArgs(entryPath: string): string[] {
  return [...ENGINE_NODE_FLAGS, entryPath];
}

/**
 * 以脱离父进程的方式拉起录制引擎，返回子进程。不等它就绪、不核对身份——那是调用方的事。
 * - spawn 之前先删掉 engine.stop：之前留下的停止请求都已过期（新引擎只认写着自己 pid 的停止请求）。
 * - stdout / stderr 追加写进 engine.log；windowsHide，不弹控制台窗口。
 * - 已经 unref，父进程退出不会带走它。spawn 失败通过子进程的 "error" 事件报告。
 */
export function spawnEngineDetached(options: EngineSpawnOptions): ChildProcess {
  const directory = options.dataDir;
  mkdirSync(directory, { recursive: true });
  rmSync(join(directory, "engine.stop"), { force: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    [ENGINE_ENV.dataDir]: directory,
    [ENGINE_ENV.launch]: options.launch,
  };
  if (options.appLaunch) {
    env[ENGINE_ENV.appExe] = options.appLaunch.exe;
    env[ENGINE_ENV.appArgs] = JSON.stringify(options.appLaunch.args);
  } else {
    delete env[ENGINE_ENV.appExe];
    delete env[ENGINE_ENV.appArgs];
  }
  const log = openSync(join(directory, "engine.log"), "a");
  try {
    const child = spawn(options.nodePath, engineArgs(options.entryPath), {
      cwd: directory,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env,
    });
    child.unref();
    return child;
  } finally { closeSync(log); }
}
