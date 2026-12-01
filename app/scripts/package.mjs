import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { build } from "electron-builder";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

if (process.platform === "win32") {
  const { NpmNodeModulesCollector } = require("app-builder-lib/out/node-module-collector/npmNodeModulesCollector.js");
  const { LogMessageByKey } = require("app-builder-lib/out/node-module-collector/moduleManager.js");
  const { log, stripSensitiveEnvVars } = require("builder-util");
  const npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

  // Read npm's JSON directly through Node without invoking the command shell.
  NpmNodeModulesCollector.prototype.getDependenciesTree = async function () {
    const args = this.getArgs();
    const outputFile = await this.tempDirManager.getTempFile({ prefix: "npm", suffix: "output.json" });
    const child = spawn(process.execPath, [npmCli, ...args], {
      cwd: this.rootDir,
      env: { COREPACK_ENABLE_STRICT: "0", ...stripSensitiveEnvVars(process.env) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const output = createWriteStream(outputFile);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    const closed = new Promise((accept, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => accept({ code, signal }));
    });
    let result;
    try {
      [result] = await Promise.all([closed, pipeline(child.stdout, output)]);
    } catch (error) {
      try { child.kill(); } catch {}
      output.destroy();
      throw error;
    }

    const expectedFailure = result.code === 1 && args.includes("list");
    if (expectedFailure) {
      log.debug(null, "`npm list` returned exit code 1; reading its dependency tree");
    }
    if (stderr) {
      log.debug({ stderr }, "node module collector output on stderr");
      if (!expectedFailure) this.cache.logSummary[LogMessageByKey.PKG_COLLECTOR_OUTPUT].push(stderr);
    }
    if (result.code !== 0 && !expectedFailure) {
      throw new Error(`Node module collector process exited with ${result.signal ?? result.code}:\n${stderr}`);
    }
    return JSON.parse(await readFile(outputFile, "utf8"));
  };
}

const configFile = join(appDir, "electron-builder.json");
const electronDist = join(appDir, "node_modules", "electron", "dist");
const overrides = {};
if (existsSync(join(electronDist, "version"))) overrides.electronDist = electronDist;
// 没有 Apple 开发者证书时（CI 发版），SCREENMEMO_MAC_SIGN=adhoc 让 macOS 包做 ad-hoc 签名：
// Apple 芯片上完全不签名的应用根本打不开，ad-hoc 签名后用户可在「隐私与安全性」里点「仍要打开」。
// ad-hoc 签名配 hardenedRuntime 会因库校验启动失败，所以一并关掉（见 electron-builder 的 mac.identity 说明）。
if (process.platform === "darwin" && process.env.SCREENMEMO_MAC_SIGN === "adhoc") {
  overrides.mac = { identity: "-", hardenedRuntime: false };
}
const config = Object.keys(overrides).length > 0 ? { extends: configFile, ...overrides } : configFile;

await build({ projectDir: appDir, config, publish: "never", dir: process.argv.includes("--dir") });
