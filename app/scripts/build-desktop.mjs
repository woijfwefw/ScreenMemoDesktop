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

/** directory 下（含子目录）文件名满足 accept 的文件；目录不存在返回空 */
async function listFiles(directory, accept = () => true, found = []) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await listFiles(path, accept, found);
    else if (entry.isFile() && accept(entry.name)) found.push(path);
  }
  return found;
}

/** 相对路径统一成 /，Windows 和 macOS 上算出来的键一样 */
function slashed(path) {
  return path.split("\\").join("/");
}

/**
 * Windows 助手（Rust crate，app/native/windows）里决定产物的文件：清单与锁文件、build.rs、资源脚本（.rc）和它引用的清单
 * （.manifest）、工具链与 cargo 配置（rust-toolchain.toml、.cargo/config.toml），以及 src/ 下全部源码。
 * 不含 target/（编译产物；本来就放在 native/target，这里再排除一次以防有人在 crate 里直接 cargo build）、tests/、README、rustfmt.toml。
 */
async function windowsHelperSources(crateDir) {
  const top = new Set(["Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain.toml"]);
  let entries;
  try { entries = await readdir(crateDir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (top.has(entry.name) || /\.(?:rc|manifest)$/i.test(entry.name)) files.push(join(crateDir, entry.name));
  }
  files.push(...await listFiles(join(crateDir, ".cargo"), (name) => name === "config.toml" || name === "config"));
  files.push(...await listFiles(join(crateDir, "src")));
  return files;
}

/**
 * 编译产物之外、也进了引擎进程的东西，按 { key, path } 或 { key, content } 列出（key 已排好序）：
 * - 应用版本号：每次发版都换引擎。随包的 node、sharp / onnxruntime 之类运行时依赖跟着版本走，只升了它们也照样换。
 * - 原生助手（截图、OCR、录制图标都靠它，录制时常驻在引擎底下）的源码，以及 build-native.mjs 本身和 Windows 的应用图标
 *   （exe 图标和录制图标的底图都编进 exe）。只改了 Rust / Swift 的版本，光看 JS 哈希是一样的，
 *   macOS 拖拽覆盖后旧引擎和它带着的旧助手就会一直跑下去。Windows 只取决定产物的文件（见 windowsHelperSources），
 *   cargo 的 target 目录绝不能算进来：否则每编一次标识就变、引擎每次都被换掉。
 * 用源码而不是编出来的 screenmemo-native：npm run build 和 dev.mjs 都是先 build-desktop 再 build-native，
 * 这时 native/bin 里还是上一次编的；而那个可执行文件只由这几样输入决定。只取本平台的源码（打包在哪个平台就是给哪个平台）。
 */
export async function engineBuildInputs(appDir, platform = process.platform) {
  const manifest = JSON.parse(await readFile(join(appDir, "package.json"), "utf8"));
  const files = [join(appDir, "scripts", "build-native.mjs")];
  if (platform === "win32") {
    files.push(join(appDir, "build", "icon.ico"));
    files.push(...await windowsHelperSources(join(appDir, "native", "windows")));
  } else if (platform === "darwin") {
    files.push(...await listFiles(join(appDir, "native", "macos")));
  }
  const inputs = files.map((path) => ({ key: slashed(relative(appDir, path)), path }));
  inputs.push({ key: "package.json#version", content: String(manifest.version ?? "") });
  return inputs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * 构建标识（sha256 前 16 位十六进制）：dist-desktop 下全部 .js / .cjs / .mjs，按相对路径（统一成 /）排序，
 * 依次喂进「路径 \0 内容 \0」；再接上 inputs（engineBuildInputs 给的版本号、原生助手源码……），每项是「input:键 \0 内容 \0」，
 * 列出来但不存在的文件记成缺失。同样的内容永远得到同样的哈希；改一个文件、加删一个文件、改名、改版本号都会变。
 * 不按 import 关系挑引擎用到的那些：引擎还会按路径加载 OCR 子进程之类不在静态 import 里的脚本，挑漏了就认不出新旧；
 * 只改了界面那边的主进程代码时多重启一次引擎，代价只是几秒没截图。
 */
export async function engineBuildHash(desktopDir, inputs = []) {
  const files = (await listFiles(desktopDir, scriptFile))
    .map((path) => ({ path, key: slashed(relative(desktopDir, path)) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.key);
    hash.update("\0");
    hash.update(await readFile(file.path));
    hash.update("\0");
  }
  for (const input of inputs) {
    hash.update(`input:${input.key}`);
    hash.update("\0");
    hash.update(input.content ?? await readFile(input.path).catch((error) => {
      if (error.code === "ENOENT") return "\0missing";
      throw error;
    }));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * 写 <desktopDir>/build-info.json：{ "engineBuild": "<hash>" }（inputs 见 engineBuildInputs）。引擎启动时读它、记进数据目录的 engine.build；
 * 应用启动时拿自己这份比对，不一样就换上新引擎（desktop/engine-control.ts 的 ensureCurrentEngine）。
 * 先写临时文件再改名：正在跑的引擎 / 应用不会读到写了一半的文件。
 */
export async function writeBuildInfo(desktopDir, inputs = []) {
  const engineBuild = await engineBuildHash(desktopDir, inputs);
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
  const engineBuild = await writeBuildInfo(join(appDir, "dist-desktop"), await engineBuildInputs(appDir));
  console.log(`Engine build ${engineBuild}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDesktop();
}
