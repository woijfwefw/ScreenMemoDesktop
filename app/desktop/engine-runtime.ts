import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * 录制引擎的运行时路径：完整应用（app-main）和登录启动器（login-launch）共用同一份算法。
 * 两边算出的 nodePath / entryPath 必须完全一致：完整应用靠核对引擎的命令行认出「启动器拉起的那个引擎」，
 * 不一致就会再起第二个。这里不 import electron，需要的 Electron 信息由调用方传进来。
 */

/** 编译后的 desktop 目录（dist-desktop）：本文件和 main.js 在同一层 */
export const DESKTOP_DIR = dirname(fileURLToPath(import.meta.url));

export interface EngineRuntimeInput {
  /** app.isPackaged */
  isPackaged: boolean;
  /** process.resourcesPath（打包版的 resources 目录） */
  resourcesPath: string;
  /** process.execPath：打包版是 ScreenMemoDesktop.exe，dev 是 electron.exe */
  execPath: string;
  /** app.getAppPath()：dev 版重新打开应用时要把它作为参数传给 electron */
  appPath: string;
  platform: NodeJS.Platform;
  /** 读 SCREENMEMO_RESOURCES / SCREENMEMO_NODE */
  env: NodeJS.ProcessEnv;
}

export interface EngineRuntimePaths {
  /** 原生助手、随包 node 所在的根目录（打包版 resources，dev 是 app 目录）；作为 SCREENMEMO_RESOURCES 传给引擎 */
  resources: string;
  nodePath: string;
  entryPath: string;
  /** 录制图标「打开 ScreenMemo」时执行的程序和参数 */
  appLaunch: { exe: string; args: string[] };
}

/** 随包的 node：resources/engine/node(.exe) */
export function bundledNodePath(resources: string, platform: NodeJS.Platform): string {
  return join(resources, "engine", platform === "win32" ? "node.exe" : "node");
}

export function engineRuntimePaths(input: EngineRuntimeInput, desktopDir: string = DESKTOP_DIR): EngineRuntimePaths {
  const resources = input.env.SCREENMEMO_RESOURCES ?? (input.isPackaged ? input.resourcesPath : resolve(desktopDir, ".."));
  return {
    resources,
    nodePath: input.isPackaged ? bundledNodePath(resources, input.platform) : input.env.SCREENMEMO_NODE ?? "node",
    entryPath: input.isPackaged
      ? join(resources, "engine", "desktop", "engine", "main.js")
      : join(desktopDir, "engine", "main.js"),
    // 打包版直接执行 ScreenMemoDesktop.exe；dev 版是 electron.exe <app 目录>
    appLaunch: input.isPackaged
      ? { exe: input.execPath, args: [] }
      : { exe: input.execPath, args: [input.appPath] },
  };
}

/* ---------------- 登录时后台录制（config.json） ----------------
   启动器和设置命令都要读，缺省值只写在这里一处。 */

/** open_at_login 的生效值：没写过（全新安装、老用户升级）视为开 */
export function openAtLoginWanted(map: Record<string, any>): boolean {
  return typeof map.open_at_login === "boolean" ? map.open_at_login : true;
}

/** 用户是否已经看到过这个选择（引导里的复选框，或升级后的一次性提示）。没看到过之前绝不注册登录项 */
export function openAtLoginAcknowledged(map: Record<string, any>): boolean {
  return map.open_at_login_ack === true;
}
