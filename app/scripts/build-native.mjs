import { spawn } from "node:child_process";
import { access, mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const appDir = resolve(dirname(scriptPath), "..");

// 原生助手由后台录制进程常驻使用（关窗后录制照常继续），Windows 不允许覆盖正在运行的 exe。
// 所以：源码没变就不编译；要编译时先编到临时文件，再换上去——目标被占用就把旧文件改名挪开
// （运行中的 exe 可以改名，进程不受影响），挪开的旧文件等下次编译时再删。
const LOCKED = new Set(["EPERM", "EACCES", "EBUSY"]);

/** @param {{ force?: boolean }} [options] force：不管是否最新都重新编译（打包用）。 */
export async function buildNative({ force = false } = {}) {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") {
    throw new Error("Native desktop builds require Windows or macOS");
  }
  const outputDir = join(appDir, "native", "bin");
  await mkdir(outputDir, { recursive: true });

  const name = windows ? "screenmemo-native.exe" : "screenmemo-native";
  const ext = windows ? ".exe" : "";
  const output = join(outputDir, name);
  const staged = join(outputDir, `screenmemo-native.new${ext}`);
  const source = windows
    ? join(appDir, "native", "windows", "ScreenMemoNative.cs")
    : join(appDir, "native", "macos", "ScreenMemoNative.swift");
  // Windows：应用图标既作 exe 图标，也作内嵌资源，录制图标运行时在它上面叠红点
  const icon = join(appDir, "build", "icon.ico");
  const inputs = windows ? [source, scriptPath, icon] : [source, scriptPath];

  await removeLeftovers(outputDir, staged);
  if (!force && (await isUpToDate(output, inputs))) {
    console.log(`[native] ${name} is up to date, skipping compilation`);
    return;
  }

  let command;
  let args;
  if (windows) {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    const candidates = ["Framework64", "Framework"].map((framework) =>
      join(systemRoot, "Microsoft.NET", framework, "v4.0.30319", "csc.exe"),
    );
    for (const candidate of candidates) {
      try {
        await access(candidate);
        command = candidate;
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (!command) throw new Error("The .NET Framework C# compiler was not found");
    args = [
      "/nologo",
      "/target:exe",
      "/optimize+",
      `/out:${staged}`,
      "/r:System.Drawing.dll",
      "/r:System.Windows.Forms.dll",
      "/r:System.Web.Extensions.dll",
      `/win32icon:${icon}`,
      `/resource:${icon},ScreenMemo.AppIcon.ico`,
      source,
    ];
  } else {
    command = "xcrun";
    args = [
      "--sdk", "macosx", "swiftc", "-O", "-parse-as-library",
      "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx12.3`,
      source,
      "-o", staged,
    ];
    for (const framework of ["AppKit", "CoreGraphics", "ScreenCaptureKit", "Vision", "CoreImage", "CoreMedia", "CoreVideo"]) {
      args.push("-framework", framework);
    }
  }

  await new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd: appDir, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Native compilation failed (${signal ?? code})`));
    });
  });
  await replaceBinary(staged, output, ext);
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

/** 删掉上次挪开的旧助手和没换上去的临时文件；仍在运行的删不掉，留到下次。 */
async function removeLeftovers(outputDir, staged) {
  for (const entry of await readdir(outputDir)) {
    const path = join(outputDir, entry);
    if (!entry.startsWith("screenmemo-native.old-") && path !== staged) continue;
    try {
      await unlink(path);
    } catch (error) {
      if (error.code !== "ENOENT" && !LOCKED.has(error.code)) throw error;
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
    throw new Error(`Cannot replace ${output}: it is in use and could not be moved aside (${error.code})`);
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
  // 直接运行（npm run build / 打包）时总是重新编译
  await buildNative({ force: true });
}
