import { spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildNative() {
  const outputDir = join(appDir, "native", "bin");
  await mkdir(outputDir, { recursive: true });
  let command;
  let args;

  if (process.platform === "win32") {
    const windows = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    const candidates = ["Framework64", "Framework"].map((framework) =>
      join(windows, "Microsoft.NET", framework, "v4.0.30319", "csc.exe"),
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
      `/out:${join(outputDir, "screenmemo-native.exe")}`,
      "/r:System.Drawing.dll",
      "/r:System.Windows.Forms.dll",
      "/r:System.Web.Extensions.dll",
      join(appDir, "native", "windows", "ScreenMemoNative.cs"),
    ];
  } else if (process.platform === "darwin") {
    command = "xcrun";
    args = [
      "--sdk", "macosx", "swiftc", "-O", "-parse-as-library",
      "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx12.3`,
      join(appDir, "native", "macos", "ScreenMemoNative.swift"),
      "-o", join(outputDir, "screenmemo-native"),
    ];
    for (const framework of ["AppKit", "CoreGraphics", "ScreenCaptureKit", "Vision", "CoreImage", "CoreMedia", "CoreVideo"]) {
      args.push("-framework", framework);
    }
  } else {
    throw new Error("Native desktop builds require Windows or macOS");
  }

  await new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd: appDir, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Native compilation failed (${signal ?? code})`));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildNative();
}
