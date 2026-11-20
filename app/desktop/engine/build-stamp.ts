/**
 * 引擎的构建标识：认出「在跑的引擎是不是这一版的代码」。
 *
 * - <dist-desktop>/build-info.json：构建时由 scripts/build-desktop.mjs 写，{ "engineBuild": "<编译产物的内容哈希>" }；
 *   打包时随 dist-desktop 一起拷进 resources/engine/desktop/。引擎入口 engine/main.js 的上一层就是它。
 * - <数据目录>/engine.build：引擎拿到实例锁后写下自己启动时读到的构建标识和 pid，正常退出时删掉（只删写着自己 pid 的）。
 *
 * 引擎是独立常驻进程：应用更新（macOS 拖进「应用程序」覆盖、开发版重新编译）后旧引擎不会自己停，新版应用启动时
 * 比对 engine.build 和自己那份 build-info.json，不一样（或者没有 engine.build：更早的引擎不写它）就换上新引擎
 * （见 engine-control.ts 的 ensureCurrentEngine）。
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BUILD_INFO_FILE = "build-info.json";
export const ENGINE_BUILD_FILE = "engine.build";
/** 读不到 build-info.json 时引擎记下的构建标识 */
export const UNKNOWN_BUILD = "unknown";

/** 数据目录里 engine.build 的内容 */
export interface EngineBuildStamp {
  build: string;
  pid: number;
}

/** 读 build-info.json 的 engineBuild；没有文件、内容不对返回 null */
export function readBuildInfo(path: string): string | null {
  try {
    const info = JSON.parse(readFileSync(path, "utf8")) as { engineBuild?: unknown };
    return typeof info.engineBuild === "string" && info.engineBuild.trim() ? info.engineBuild.trim() : null;
  } catch {
    return null;
  }
}

/** 编译后的 desktop 目录（engine/main.js 的上一层）里那份 build-info.json 的路径 */
export function buildInfoPath(desktopDir: string): string {
  return join(desktopDir, BUILD_INFO_FILE);
}

/** 读数据目录里的 engine.build；没有、内容不对返回 null */
export function readEngineBuild(directory: string): EngineBuildStamp | null {
  try {
    const stamp = JSON.parse(readFileSync(join(directory, ENGINE_BUILD_FILE), "utf8")) as Partial<EngineBuildStamp>;
    if (typeof stamp.build !== "string" || !stamp.build) return null;
    if (typeof stamp.pid !== "number" || !Number.isSafeInteger(stamp.pid) || stamp.pid <= 0) return null;
    return { build: stamp.build, pid: stamp.pid };
  } catch {
    return null;
  }
}

/** 写下 engine.build（先写临时文件再改名，读的一方不会看到写了一半的内容）；失败抛错 */
export function writeEngineBuild(directory: string, build: string, pid = process.pid): void {
  const path = join(directory, ENGINE_BUILD_FILE);
  const temporary = `${path}.${pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ build, pid } satisfies EngineBuildStamp));
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * 引擎退出时删掉自己写的 engine.build：只删 pid 是自己的那份（别的引擎已经写了新的就不动）。从不抛错。
 * 要在释放实例锁之前调：放锁之后新引擎才可能写它自己的。
 */
export function clearEngineBuild(directory: string, pid = process.pid): void {
  try {
    if (readEngineBuild(directory)?.pid === pid) rmSync(join(directory, ENGINE_BUILD_FILE), { force: true });
  } catch (error) {
    console.warn("删除 engine.build 失败", error);
  }
}
