import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, chmod, copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stageDir = resolve(appDir, "runtime-stage");
const cacheDir = join(appDir, "runtime-cache");
const nodeVersion = "24.14.0";
const runtimeDependencies = ["sharp", "onnxruntime-node"];

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function officialNode() {
  const platform = process.platform === "win32" ? "win" : process.platform;
  if (platform !== "win" && platform !== "darwin") {
    throw new Error("Runtime packaging requires Windows or macOS");
  }
  const base = `node-v${nodeVersion}-${platform}-${process.arch}`;
  const archiveName = `${base}.${platform === "win" ? "zip" : "tar.gz"}`;
  const releaseUrl = `https://nodejs.org/dist/v${nodeVersion}`;
  const archive = join(cacheDir, archiveName);
  const checksumFile = join(cacheDir, `v${nodeVersion}-SHASUMS256.txt`);
  await mkdir(cacheDir, { recursive: true });
  let checksums;
  try {
    checksums = await readFile(checksumFile, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const response = await fetch(`${releaseUrl}/SHASUMS256.txt`);
    if (!response.ok) throw new Error(`Node checksum download failed (${response.status})`);
    checksums = await response.text();
    await writeFile(checksumFile, checksums);
  }
  const checksum = checksums.split(/\r?\n/).map((line) => line.trim().split(/\s+/))
    .find((entry) => entry[1] === archiveName)?.[0];
  if (!checksum) throw new Error(`Official Node archive is unavailable: ${archiveName}`);
  let cached = false;
  try {
    cached = await sha256(archive) === checksum;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!cached) {
    const response = await fetch(`${releaseUrl}/${archiveName}`);
    if (!response.ok || !response.body) throw new Error(`Node runtime download failed (${response.status})`);
    const partial = `${archive}.part`;
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    if (await sha256(partial) !== checksum) {
      await rm(partial);
      throw new Error(`Node runtime checksum mismatch: ${archiveName}`);
    }
    await rename(partial, archive);
  }
  // Windows 固定用系统自带的 bsdtar（System32\tar.exe，能解 zip）：PATH 里排在前面的若是 Git 带的 GNU tar
  // （Git Bash、CI 的 bash 步骤），它把 "D:\…" 当成远程主机 "D" 去连，解压直接失败
  const tar = process.platform === "win32"
    ? join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
  await new Promise((accept, reject) => {
    const child = spawn(tar, ["-xf", archive, "-C", cacheDir], { cwd: appDir, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Node runtime extraction failed (${signal ?? code})`));
    });
  });
  const extracted = join(cacheDir, base);
  return {
    executable: join(extracted, ...(platform === "win" ? ["node.exe"] : ["bin", "node"])),
    license: join(extracted, "LICENSE"),
  };
}

async function installedPackage(name, importer) {
  let directory = importer;
  while (true) {
    const packageDir = join(directory, "node_modules", ...name.split("/"));
    try {
      const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
      return { directory: packageDir, manifest };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (directory === appDir) return undefined;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function runtimeFile(path) {
  return ![".ts", ".tsx", ".rs", ".swift", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp", ".gyp", ".map"].includes(extname(path));
}

export async function stageRuntime() {
  const desktop = join(appDir, "dist-desktop");
  await access(join(desktop, "engine", "main.js"));
  const node = await officialNode();
  if (dirname(stageDir) !== appDir || relative(appDir, stageDir) !== "runtime-stage") {
    throw new Error("Invalid runtime staging directory");
  }
  await rm(stageDir, { recursive: true, force: true });
  const engine = join(stageDir, "engine");
  await mkdir(engine, { recursive: true });
  const executable = join(engine, process.platform === "win32" ? "node.exe" : "node");
  await copyFile(node.executable, executable);
  if (process.platform !== "win32") await chmod(executable, 0o755);
  await copyFile(node.license, join(engine, "NODE-LICENSE.txt"));
  await cp(desktop, join(engine, "desktop"), { recursive: true, filter: runtimeFile });
  // 浏览器扩展的 Native Messaging 启动器：和 node、desktop/ 放在一起，只用相对路径（"%~dp0node.exe" …），
  // 不受安装路径里的非 ASCII 字符和控制台代码页影响。内容和主进程注册时检查的是同一份（desktop/browser-integration.ts）。
  await access(join(desktop, "browser", "host.js"));
  // CLI 工具桥：Claude Code / Codex 用旁边的 node 拉起 engine/desktop/cli-bridge/server.js（desktop/cli-bridge/host.ts），缺了就别打包
  await access(join(desktop, "cli-bridge", "server.js"));
  const integration = await import(pathToFileURL(join(desktop, "browser-integration.js")).href);
  const launcher = join(engine, integration.bundledLauncherName(process.platform));
  await writeFile(launcher, integration.bundledLauncherScript(process.platform));
  if (process.platform !== "win32") await chmod(launcher, 0o755);
  const appPackage = JSON.parse(await readFile(join(appDir, "package.json"), "utf8"));
  await writeFile(join(engine, "package.json"), `${JSON.stringify({
    name: "screenmemo-engine-runtime",
    private: true,
    version: appPackage.version,
    type: "module",
    main: "desktop/engine/main.js",
    engines: { node: ">=24" },
  }, null, 2)}\n`);

  const copied = new Set();
  async function copyPackage(name, importer, optional = false) {
    const pkg = await installedPackage(name, importer);
    if (!pkg) {
      if (optional) return;
      throw new Error(`Runtime dependency is not installed: ${name}`);
    }
    if (copied.has(pkg.directory)) return;
    copied.add(pkg.directory);
    const destination = join(engine, "node_modules", relative(join(appDir, "node_modules"), pkg.directory));
    await cp(pkg.directory, destination, { recursive: true, dereference: true, filter: runtimeFile });
    const optionalDependencies = pkg.manifest.optionalDependencies ?? {};
    for (const dependency of Object.keys(pkg.manifest.dependencies ?? {})) {
      await copyPackage(dependency, pkg.directory, dependency in optionalDependencies);
    }
    for (const dependency of Object.keys(optionalDependencies)) {
      await copyPackage(dependency, pkg.directory, true);
    }
    for (const dependency of Object.keys(pkg.manifest.peerDependencies ?? {})) {
      await copyPackage(dependency, pkg.directory, pkg.manifest.peerDependenciesMeta?.[dependency]?.optional === true);
    }
  }
  for (const dependency of runtimeDependencies) await copyPackage(dependency, appDir);
  console.log(`Staged Node ${nodeVersion} and ${copied.size} runtime packages for ${process.platform}/${process.arch}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageRuntime();
}
