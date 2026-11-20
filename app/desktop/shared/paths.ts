import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 已经建过的数据目录：同一个目录只 mkdir 一次（frameRow 这类每行都要拼路径的地方原来每次都 mkdir，一天 3.8k 帧白花约 400 ms）。
 *  SCREENMEMO_DATA_DIR 换了（测试里会换）就是另一个目录，照样先建出来 */
let madeDir: string | undefined;

export function dataDir(): string {
  const root = process.env.SCREENMEMO_DATA_DIR ?? (
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "ScreenMemoDesktop")
      : process.platform === "win32"
        ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ScreenMemoDesktop")
        : join(homedir(), ".local", "share", "ScreenMemoDesktop")
  );
  if (root !== madeDir) {
    mkdirSync(root, { recursive: true });
    madeDir = root;
  }
  return root;
}

/**
 * 没有 SCREENMEMO_RESOURCES 时，从这个模块所在的目录（<根>/<编译输出>/shared）推出资源根。
 * - 开发布局：app/dist-desktop/shared → app（原生助手在 app/native/）。
 * - 打包布局：resources/engine/desktop/shared → 推出来是 resources/engine，但原生助手在 resources/native/；
 *   这时往上再退一层用 resources。登录项拉起的引擎没有 Electron 主进程设的环境变量，也要能找到原生助手
 *   （resources/engine/package.json 还在，nativeModule 照样找得到 sharp / onnxruntime）。
 */
export function inferResourcesDir(moduleDir: string, exists: (path: string) => boolean = existsSync): string {
  const near = resolve(moduleDir, "../..");
  if (exists(join(near, "native"))) return near;
  const packaged = resolve(moduleDir, "../../..");
  if (exists(join(packaged, "native"))) return packaged;
  return near;
}

let inferredResources: string | undefined;

export function resourcesDir(): string {
  const configured = process.env.SCREENMEMO_RESOURCES;
  if (configured) return configured;
  inferredResources ??= inferResourcesDir(dirname(fileURLToPath(import.meta.url)));
  return inferredResources;
}
