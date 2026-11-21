import { spawn, spawnSync } from "node:child_process";
import { access, copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const appDir = resolve(dirname(scriptPath), "..");

// 原生助手由后台录制进程常驻使用（关窗后录制照常继续），Windows 不允许覆盖正在运行的 exe。
// 所以：产物没变就不动；要换时先写到同目录的临时名，再换上去——目标被占用就把旧文件改名挪开
// （运行中的 exe 可以改名，进程不受影响），挪开的旧文件等下次构建时再删。
const LOCKED = new Set(["EPERM", "EACCES", "EBUSY"]);
// 暂存的前缀：Windows 是同目录下的临时文件（screenmemo-native.new-<pid>.exe），macOS 是同名目录（里面用最终的文件名编译）。
// 清理时凡是这个前缀的都删。
const STAGING = "screenmemo-native.new";

/** 编 Windows 助手的 Rust 目标（native/windows/rust-toolchain.toml 钉住的就是这个主机三元组的工具链）。 */
export const WINDOWS_TARGET = "x86_64-pc-windows-msvc";
/** Windows 助手的 crate。cargo 必须以它为工作目录：rust-toolchain.toml（工具链）和 .cargo/config.toml（crt-static）都按工作目录找。 */
export const WINDOWS_CRATE = join(appDir, "native", "windows");
/** cargo 的 target 目录：在 native/windows 之外（build-desktop.mjs 的引擎构建标识会哈希 native/windows 下的源码）。 */
export const CARGO_TARGET_DIR = join(appDir, "native", "target");

/** 没装 Rust 时告诉开发者装什么（和 native/windows/README.md 一致）。 */
export const RUST_SETUP =
  "Building the Windows native helper (app/native/windows) needs Rust and the MSVC build tools:\n" +
  "  1. rustup (https://rustup.rs), then: rustup toolchain install 1.95.0-x86_64-pc-windows-msvc\n" +
  "  2. Visual Studio 2022 Build Tools (or Community) with the \"Desktop development with C++\" workload " +
  "(MSVC linker and the Windows 10/11 SDK, which provides rc.exe)\n" +
  "Open a new terminal afterwards so cargo is on PATH (or set CARGO to the full path of cargo.exe).";

/** --locked 拦下了过期的 Cargo.lock（改了 Cargo.toml 的依赖或版本、没更新锁文件）。 */
export const LOCK_HINT =
  "Cargo.lock in app/native/windows is out of date (Cargo.toml changed). In that directory run " +
  "`cargo update --workspace` (or one `cargo build` without --locked), then commit the updated Cargo.lock.";

/** cargo 的输出里表明「工具没装」的几种说法：rustup 没装钉住的工具链、没装这个目标的标准库、找不到 MSVC 链接器、rc.exe 编资源失败（build.rs）。 */
const MISSING_TOOLS = [
  /toolchain '[^']+' is not installed/i,
  /target may not be installed/i,
  /linker `[^`]+` not found/i,
  /`link\.exe` was not found/i,
  /screenmemo-native\.rc\) failed/i,
];
const STALE_LOCK = /--locked was passed/i;

/**
 * cargo 失败时附在错误后面的提示（按 stderr 的内容判断）：缺工具链 / 链接器 / rc.exe → 安装说明；Cargo.lock 过期 → 怎么更新；
 * 其余（编译错误、测试失败……）不加——真正的原因就在上面 cargo 的输出里，安装说明只会误导。
 */
export function cargoFailureHint(output) {
  if (MISSING_TOOLS.some((pattern) => pattern.test(output))) return RUST_SETUP;
  if (STALE_LOCK.test(output)) return LOCK_HINT;
  return "";
}

/**
 * 不能透传给 cargo 的环境变量：有任何一个时 cargo 整个不用 .cargo/config.toml 里的 rustflags（优先级
 * CARGO_ENCODED_RUSTFLAGS > RUSTFLAGS > target.<triple>.rustflags，互斥），crt-static 就没了，产物悄悄依赖 VCRUNTIME140.dll，
 * 没装 VC++ 运行库的机器上助手起不来（build.rs 也会拦下这种构建）。
 */
const OVERRIDING_FLAGS = new Set(["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS"]);

/**
 * 给 cargo 的环境：去掉 OVERRIDING_FLAGS（Windows 的环境变量名不分大小写，展开后的对象保留原来的大小写，所以按大写比），
 * target 目录指到 CARGO_TARGET_DIR。dropped 是去掉的变量名。
 */
export function cargoEnvironment(source = process.env, { color = false } = {}) {
  const env = {};
  const dropped = [];
  for (const [name, value] of Object.entries(source)) {
    const upper = name.toUpperCase();
    if (OVERRIDING_FLAGS.has(upper)) dropped.push(name);
    else if (upper !== "CARGO_TARGET_DIR") env[name] = value;
  }
  env.CARGO_TARGET_DIR = CARGO_TARGET_DIR;
  // stderr 经管道转给终端，cargo 看不到终端就不上色：终端本来能上色时照样上色（开发者自己设了就不动）
  if (color && !Object.keys(env).some((name) => name.toUpperCase() === "CARGO_TERM_COLOR")) env.CARGO_TERM_COLOR = "always";
  return { env, dropped };
}

/**
 * 发行包里不该带构建机的路径：panic 的位置信息会把依赖源码（CARGO_HOME\registry\src\…）和标准库（rustup 工具链）的
 * 绝对路径编进 exe，默认装法下是 C:\Users\<用户名>\.cargo、C:\Users\<用户名>\.rustup。按这台机器的实际位置把它们
 * 映射成固定的 /cargo、/rust-sysroot（也让不同机器编出的产物一致）。返回给 cargo 的 --config 参数；位置查不到就少映射一项。
 */
export function remapPathConfig({ cargoHome, sysroot }) {
  const flags = [];
  if (cargoHome) flags.push(`--remap-path-prefix=${cargoHome}=/cargo`);
  if (sysroot) flags.push(`--remap-path-prefix=${sysroot}=/rust-sysroot`);
  if (flags.length === 0) return [];
  // --config 的值是 TOML：用 JSON 字符串写数组元素（反斜杠、引号的转义规则和 TOML 基本字符串一致）
  return ["--config", `target.${WINDOWS_TARGET}.rustflags=[${flags.map((flag) => JSON.stringify(flag)).join(",")}]`];
}

/** cargo 的家目录（registry 源码所在）：CARGO_HOME，否则 rustup / cargo 的默认位置 ~/.cargo。 */
function cargoHome(cargo) {
  if (process.env.CARGO_HOME) return process.env.CARGO_HOME;
  // cargo.exe 通常在 <CARGO_HOME>\bin 里
  const fromBinary = dirname(dirname(cargo));
  return basename(dirname(cargo)).toLowerCase() === "bin" ? fromBinary : join(homedir(), ".cargo");
}

/** 钉住的工具链的 sysroot（标准库源码所在）。在 crate 目录里问 rustc，rust-toolchain.toml 才生效；问不到返回 null。 */
function toolchainSysroot(cargo) {
  const rustc = join(dirname(cargo), "rustc.exe");
  const result = spawnSync(rustc, ["--print", "sysroot"], { cwd: WINDOWS_CRATE, encoding: "utf8", windowsHide: true });
  const sysroot = result.status === 0 ? result.stdout.trim() : "";
  return sysroot || null;
}

/** 失败时用来判断原因的 stderr 末尾长度（字符）。 */
const STDERR_TAIL = 64 * 1024;

/**
 * 找 cargo：CARGO 环境变量、PATH，最后是 rustup 的默认安装位置（刚装完 rustup、终端还没重开时 PATH 里还没有它）。
 * 都找不到就抛错，说明要装什么。测试也用它跑 cargo test。
 */
export async function findCargo() {
  const candidates = [];
  if (process.env.CARGO) candidates.push(process.env.CARGO);
  for (const directory of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
    if (directory) candidates.push(join(directory.replace(/^"|"$/g, ""), "cargo.exe"));
  }
  candidates.push(join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "bin", "cargo.exe"));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "EACCES") throw error;
    }
  }
  throw new Error(`cargo was not found.\n${RUST_SETUP}`);
}

/**
 * 以 crate 目录为工作目录跑 cargo（输出给终端：stdout 直通，stderr 经这里转过去、同时留一份末尾，失败时据此给提示）；
 * target 目录显式指到 CARGO_TARGET_DIR，环境里的 RUSTFLAGS / CARGO_ENCODED_RUSTFLAGS 不传（见 cargoEnvironment）。
 * stdio 为 "ignore" 时不往终端打任何输出。
 */
export async function runCargo(args, { stdio = "inherit" } = {}) {
  const cargo = await findCargo();
  const command = args[0];
  // build / test 都加：两者共用依赖的编译结果，参数不一致会让 cargo test 把依赖全部重编一遍
  if (command === "build" || command === "test") {
    args = [...remapPathConfig({ cargoHome: cargoHome(cargo), sysroot: toolchainSysroot(cargo) }), ...args];
  }
  const forward = stdio !== "ignore";
  const { env, dropped } = cargoEnvironment(process.env, { color: forward && Boolean(process.stderr.isTTY) });
  if (dropped.length > 0) {
    console.warn(
      `[native] not passing ${dropped.join(", ")} to cargo: it would replace the helper's flags from ` +
        "native/windows/.cargo/config.toml (static C runtime)",
    );
  }
  await new Promise((accept, reject) => {
    const child = spawn(cargo, args, {
      cwd: WINDOWS_CRATE,
      stdio: [stdio, stdio, "pipe"],
      env,
      windowsHide: true,
    });
    let tail = "";
    child.stderr.on("data", (chunk) => {
      if (forward) process.stderr.write(chunk);
      tail = (tail + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    child.once("error", (error) => reject(new Error(`Could not run ${cargo} (${error.code ?? error.message}).\n${RUST_SETUP}`)));
    child.once("close", (code, signal) => {
      if (code === 0) {
        accept();
        return;
      }
      const hint = cargoFailureHint(tail);
      const where = forward ? "; see its output above." : ".";
      reject(new Error(`cargo ${command} failed (${signal ?? `exit code ${code}`})${where}${hint ? `\n${hint}` : ""}`));
    });
  });
}

/**
 * @param {{ force?: boolean; outputDir?: string }} [options]
 *   force：不管是否最新都重新放一份（打包用）。outputDir：放到哪个目录，默认 native/bin（测试放到临时目录，不碰正在用的助手）。
 */
export async function buildNative({ force = false, outputDir = join(appDir, "native", "bin") } = {}) {
  if (process.platform === "win32") return buildWindows({ force, outputDir });
  if (process.platform === "darwin") return buildMac({ force, outputDir });
  throw new Error("Native desktop builds require Windows or macOS");
}

/**
 * Windows：cargo build --release（要不要重编由 cargo 判断，没改动时只做一次新鲜度检查），
 * 产物和 native/bin 里的不同（或 force）才换上去：dev.mjs 每次启动都会调到这里，不能每次都把运行中的助手挪开。
 */
async function buildWindows({ force, outputDir }) {
  const name = "screenmemo-native.exe";
  const output = join(outputDir, name);
  const built = join(CARGO_TARGET_DIR, WINDOWS_TARGET, "release", name);

  await runCargo(["build", "--release", "--locked", "--target", WINDOWS_TARGET]);
  await mkdir(outputDir, { recursive: true });
  await removeLeftovers(outputDir);
  if (!force && (await sameContent(built, output))) {
    console.log(`[native] ${name} is up to date`);
    return;
  }
  const staged = join(outputDir, `${STAGING}-${process.pid}.exe`);
  await copyFile(built, staged);
  try {
    await replaceBinary(staged, output, ".exe");
  } finally {
    await rm(staged, { force: true });
  }
}

/** macOS：swiftc，源码和本脚本都没变就不编。 */
async function buildMac({ force, outputDir }) {
  await mkdir(outputDir, { recursive: true });

  const name = "screenmemo-native";
  const output = join(outputDir, name);
  const stagingDir = join(outputDir, STAGING);
  const staged = join(stagingDir, name);
  const source = join(appDir, "native", "macos", "ScreenMemoNative.swift");
  const inputs = [source, scriptPath];

  await removeLeftovers(outputDir);
  if (!force && (await isUpToDate(output, inputs))) {
    console.log(`[native] ${name} is up to date, skipping compilation`);
    return;
  }
  await mkdir(stagingDir, { recursive: true });

  const args = [
    "--sdk", "macosx", "swiftc", "-O", "-parse-as-library",
    "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx12.3`,
    source,
    "-o", staged,
  ];
  for (const framework of ["AppKit", "CoreGraphics", "ScreenCaptureKit", "Vision", "CoreImage", "CoreMedia", "CoreVideo"]) {
    args.push("-framework", framework);
  }

  await new Promise((accept, reject) => {
    const child = spawn("xcrun", args, { cwd: appDir, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Native compilation failed (${signal ?? code})`));
    });
  });
  await replaceBinary(staged, output, "");
  await rm(stagingDir, { recursive: true, force: true });
}

/** 两个文件内容相同（目标不存在算不同）。助手不到 1 MB，直接整个读出来比。 */
async function sameContent(source, target) {
  let existing;
  try {
    existing = await readFile(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  return existing.equals(await readFile(source));
}

async function isUpToDate(output, inputs) {
  let built;
  try {
    built = (await stat(output)).mtimeMs;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const input of inputs) {
    if ((await stat(input)).mtimeMs > built) return false;
  }
  return true;
}

/** 删掉上次挪开的旧助手和没换上去的暂存；仍在运行的删不掉，留到下次。 */
async function removeLeftovers(outputDir) {
  for (const entry of await readdir(outputDir)) {
    if (!entry.startsWith("screenmemo-native.old-") && !entry.startsWith(STAGING)) continue;
    try {
      await rm(join(outputDir, entry), { recursive: true, force: true });
    } catch (error) {
      if (!LOCKED.has(error.code)) throw error;
    }
  }
}

async function replaceBinary(staged, output, ext) {
  try {
    await rename(staged, output);
    return;
  } catch (error) {
    if (!LOCKED.has(error.code)) throw error;
  }
  // 目标正被运行中的助手占用：把它改名挪开，再把新文件放到原位
  const retired = join(dirname(output), `screenmemo-native.old-${Date.now()}${ext}`);
  try {
    await rename(output, retired);
  } catch (error) {
    throw new Error(
      `Cannot replace ${output}: the file is in use (probably by a running ScreenMemo or its background recording) ` +
        `and could not be moved aside (${error.code}). Quit ScreenMemo, stop the recording engine, and build again.`,
    );
  }
  try {
    await rename(staged, output);
  } catch (error) {
    await rename(retired, output).catch(() => {});
    throw error;
  }
  console.log(`[native] ${basename(output)} was in use (background recording); moved the old copy to ${basename(retired)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  // 直接运行（npm run build / 打包）时总是放一份新的（cargo 照样只编改动过的部分）
  await buildNative({ force: true });
}
