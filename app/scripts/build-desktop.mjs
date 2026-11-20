import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 构建标识文件：dist-desktop/build-info.json，stage-runtime 原样拷进打包后的 resources/engine/desktop/ */
export const BUILD_INFO_FILE = "build-info.json";

/** 参与构建标识的文件：编译出来的脚本（引擎和它 import 的 shared/、OCR 子进程……都在里面），不含 source map */
function scriptFile(name) {
  return /\.(?:js|cjs|mjs)$/.test(name);
}

async function listScripts(root, directory = root, found = []) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await listScripts(root, path, found);
    else if (entry.isFile() && scriptFile(entry.name)) found.push(path);
  }
  return found;
}

/**
 * 编译产物的内容哈希（sha256 前 16 位十六进制）：dist-desktop 下全部 .js / .cjs / .mjs，按相对路径（统一成 /）排序，
 * 依次喂进「路径 \0 内容 \0」。同样的内容永远得到同样的哈希；改一个文件、加删一个文件、改名都会变。
 * 不按 import 关系挑引擎用到的那些：引擎还会按路径加载 OCR 子进程之类不在静态 import 里的脚本，挑漏了就认不出新旧；
 * 只改了界面那边的主进程代码时多重启一次引擎，代价只是几秒没截图。
 */
export async function engineBuildHash(desktopDir) {
  const files = (await listScripts(desktopDir))
    .map((path) => ({ path, key: relative(desktopDir, path).split("\\").join("/") }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.key);
    hash.update("\0");
    hash.update(await readFile(file.path));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * 写 <desktopDir>/build-info.json：{ "engineBuild": "<hash>" }。引擎启动时读它、记进数据目录的 engine.build；
 * 应用启动时拿自己这份比对，不一样就换上新引擎（desktop/engine-control.ts 的 ensureCurrentEngine）。
 * 先写临时文件再改名：正在跑的引擎 / 应用不会读到写了一半的文件。
 */
export async function writeBuildInfo(desktopDir) {
  const engineBuild = await engineBuildHash(desktopDir);
  const path = join(desktopDir, BUILD_INFO_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ engineBuild })}\n`);
  await rename(temporary, path);
  return engineBuild;
}

export async function buildDesktop() {
  const compiler = join(appDir, "node_modules", "typescript", "bin", "tsc");
  await new Promise((accept, reject) => {
    const child = spawn(process.execPath, [compiler, "-p", "tsconfig.desktop.json"], {
      cwd: appDir,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Desktop compilation failed (${signal ?? code})`));
    });
  });
  const engineBuild = await writeBuildInfo(join(appDir, "dist-desktop"));
  console.log(`Engine build ${engineBuild}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDesktop();
}
