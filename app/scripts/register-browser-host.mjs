#!/usr/bin/env node
/**
 * 注册 / 注销 ScreenMemo 浏览器扩展的 Native Messaging 宿主（开发用；发行版由设置页调用同样的步骤）。
 *
 *   node scripts/register-browser-host.mjs                 注册（默认数据目录，Chrome / Edge / Chromium / Brave）
 *   node scripts/register-browser-host.mjs --data-dir D:\sm-test   宿主写到这个数据目录（和 SCREENMEMO_DATA_DIR 一致）
 *   node scripts/register-browser-host.mjs --extension-id <id>     额外允许的扩展 id（商店版的 id 和开发版不同），可重复
 *   node scripts/register-browser-host.mjs --browsers chrome,edge  只注册这几个浏览器
 *   node scripts/register-browser-host.mjs --status                看注册情况
 *   node scripts/register-browser-host.mjs --unregister            删除注册表项和生成的文件
 *
 * Windows：清单和启动脚本放在 <数据目录>/browser-host/，注册表写 HKCU（不需要管理员权限）。
 * Edge 找不到自己的键时会退回 Chromium、Chrome 的键；但只读第一个找到的清单，所以所有键都指向同一份清单，
 * 清单里列全所有扩展 id。
 * macOS / Linux：把清单写进各浏览器的 NativeMessagingHosts 目录（未在这两个平台实测）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktop } from "./build-desktop.mjs";

const HOST_NAME = "com.screenmemo.browser";
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = join(appDir, "browser-extension");
const hostScript = join(appDir, "dist-desktop", "browser", "host.js");

const WINDOWS_KEYS = {
  chrome: "Software\\Google\\Chrome\\NativeMessagingHosts",
  edge: "Software\\Microsoft\\Edge\\NativeMessagingHosts",
  chromium: "Software\\Chromium\\NativeMessagingHosts",
  brave: "Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
};
const POSIX_DIRS = process.platform === "darwin"
  ? {
      chrome: "Library/Application Support/Google/Chrome/NativeMessagingHosts",
      edge: "Library/Application Support/Microsoft Edge/NativeMessagingHosts",
      chromium: "Library/Application Support/Chromium/NativeMessagingHosts",
      brave: "Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts",
    }
  : {
      chrome: ".config/google-chrome/NativeMessagingHosts",
      edge: ".config/microsoft-edge/NativeMessagingHosts",
      chromium: ".config/chromium/NativeMessagingHosts",
      brave: ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
    };

function parseArgs(argv) {
  const options = { mode: "register", dataDir: process.env.SCREENMEMO_DATA_DIR ?? null, ids: [], browsers: Object.keys(WINDOWS_KEYS), node: process.execPath, build: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} 缺少参数`);
      return next;
    };
    if (arg === "--unregister") options.mode = "unregister";
    else if (arg === "--status") options.mode = "status";
    else if (arg === "--build") options.build = true;
    else if (arg === "--data-dir") options.dataDir = resolve(value());
    else if (arg === "--extension-id") options.ids.push(value());
    else if (arg === "--node") options.node = resolve(value());
    else if (arg === "--browsers") options.browsers = value().split(",").map((b) => b.trim()).filter(Boolean);
    else throw new Error(`不认识的参数：${arg}`);
  }
  for (const browser of options.browsers) {
    if (!(browser in WINDOWS_KEYS)) throw new Error(`不支持的浏览器：${browser}（可选 ${Object.keys(WINDOWS_KEYS).join(", ")}）`);
  }
  for (const id of options.ids) if (!/^[a-p]{32}$/.test(id)) throw new Error(`扩展 id 格式不对：${id}`);
  return options;
}

function defaultDataDir() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "ScreenMemoDesktop");
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ScreenMemoDesktop");
  return join(homedir(), ".local", "share", "ScreenMemoDesktop");
}

/** 清单里的 key（公钥 DER 的 base64）→ 扩展 id：sha256 的前 16 字节，每个十六进制位 0-f 映射成 a-p */
function extensionIdFromManifest() {
  const manifest = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
  if (typeof manifest.key !== "string") throw new Error("browser-extension/manifest.json 缺少 key，开发版扩展 id 不固定");
  const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

function reg(args) {
  const result = spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
  return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

function hostFiles(dataDir) {
  const directory = join(dataDir, "browser-host");
  return {
    directory,
    manifest: join(directory, `${HOST_NAME}.json`),
    launcher: join(directory, process.platform === "win32" ? "screenmemo-browser-host.cmd" : "screenmemo-browser-host.sh"),
  };
}

function writeLauncher(path, node, dataDir, customDataDir) {
  if (process.platform === "win32") {
    const lines = ["@echo off", "setlocal"];
    const paths = [node, hostScript, customDataDir ? dataDir : ""].join("");
    // cmd 按控制台代码页读批处理：路径里有非 ASCII 字符时先切到 UTF-8
    if (/[^\x20-\x7e]/.test(paths)) lines.push("chcp 65001 >nul");
    if (customDataDir) lines.push(`set "SCREENMEMO_DATA_DIR=${dataDir}"`);
    lines.push(`"${node}" "${hostScript}" %*`);
    writeFileSync(path, `${lines.join("\r\n")}\r\n`, "utf8");
  } else {
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const lines = ["#!/bin/sh"];
    if (customDataDir) lines.push(`export SCREENMEMO_DATA_DIR=${quote(dataDir)}`);
    lines.push(`exec ${quote(node)} ${quote(hostScript)} "$@"`);
    writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
    chmodSync(path, 0o755);
  }
}

async function register(options) {
  const major = Number(process.versions.node.split(".")[0]);
  if (options.node === process.execPath && major < 24) throw new Error(`需要 Node.js 24+（node:sqlite），当前 ${process.version}`);
  if (options.build || !existsSync(hostScript)) await buildDesktop();
  if (!existsSync(hostScript)) throw new Error(`没有找到 ${hostScript}`);
  const dataDir = options.dataDir ?? defaultDataDir();
  const files = hostFiles(dataDir);
  mkdirSync(files.directory, { recursive: true });
  writeLauncher(files.launcher, options.node, dataDir, options.dataDir !== null);
  const ids = [...new Set([extensionIdFromManifest(), ...options.ids])];
  const manifest = {
    name: HOST_NAME,
    description: "ScreenMemo browser companion host",
    path: files.launcher,
    type: "stdio",
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  writeFileSync(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  if (process.platform === "win32") {
    for (const browser of options.browsers) {
      const key = `HKCU\\${WINDOWS_KEYS[browser]}\\${HOST_NAME}`;
      const result = reg(["add", key, "/ve", "/t", "REG_SZ", "/d", files.manifest, "/f"]);
      console.log(`${result.ok ? "✓" : "✗"} ${browser}: ${key}${result.ok ? "" : `\n  ${result.out}`}`);
    }
  } else {
    for (const browser of options.browsers) {
      const directory = join(homedir(), POSIX_DIRS[browser]);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${HOST_NAME}.json`), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      console.log(`✓ ${browser}: ${join(directory, `${HOST_NAME}.json`)}`);
    }
  }
  console.log(`\n宿主清单：${files.manifest}\n启动脚本：${files.launcher}\n数据目录：${dataDir}`);
  console.log(`允许的扩展：${ids.join(", ")}`);
  console.log(`\n在 chrome://extensions 或 edge://extensions 打开「开发者模式」→「加载已解压的扩展程序」→ 选 ${extensionDir}`);
}

function unregister(options) {
  const dataDir = options.dataDir ?? defaultDataDir();
  if (process.platform === "win32") {
    for (const browser of Object.keys(WINDOWS_KEYS)) {
      const key = `HKCU\\${WINDOWS_KEYS[browser]}\\${HOST_NAME}`;
      const result = reg(["delete", key, "/f"]);
      console.log(`${result.ok ? "✓ 已删除" : "· 没有"} ${key}`);
    }
  } else {
    for (const browser of Object.keys(POSIX_DIRS)) rmSync(join(homedir(), POSIX_DIRS[browser], `${HOST_NAME}.json`), { force: true });
  }
  rmSync(hostFiles(dataDir).directory, { recursive: true, force: true });
  console.log(`已删除 ${hostFiles(dataDir).directory}`);
}

function status(options) {
  const dataDir = options.dataDir ?? defaultDataDir();
  if (process.platform === "win32") {
    for (const browser of Object.keys(WINDOWS_KEYS)) {
      const key = `HKCU\\${WINDOWS_KEYS[browser]}\\${HOST_NAME}`;
      const result = reg(["query", key, "/ve"]);
      const value = result.ok ? /REG_SZ\s+(.+)$/m.exec(result.out)?.[1]?.trim() : null;
      console.log(`${browser.padEnd(9)} ${value ? `${value}${existsSync(value) ? "" : "（文件不存在）"}` : "未注册"}`);
    }
  } else {
    for (const browser of Object.keys(POSIX_DIRS)) {
      const path = join(homedir(), POSIX_DIRS[browser], `${HOST_NAME}.json`);
      console.log(`${browser.padEnd(9)} ${existsSync(path) ? path : "未注册"}`);
    }
  }
  const statusFile = join(dataDir, "browser-host.status");
  if (existsSync(statusFile)) console.log(`\n最近一次连接：${readFileSync(statusFile, "utf8")}`);
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "unregister") unregister(options);
  else if (options.mode === "status") status(options);
  else await register(options);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
