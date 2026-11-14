#!/usr/bin/env node
/**
 * 注册 / 注销 ScreenMemo 浏览器扩展的 Native Messaging 宿主（开发用）。
 * 逻辑都在 desktop/browser-integration.ts：应用设置页的 browser_register / browser_unregister / browser_diagnostics
 * 用的是同一份，这里直接复用编译后的 dist-desktop/browser-integration.js。
 *
 *   node scripts/register-browser-host.mjs                 注册（默认数据目录；Windows 注册 Chrome / Edge / Chromium / Brave，macOS / Linux 只注册装了的）
 *   node scripts/register-browser-host.mjs --data-dir D:\sm-test   宿主写到这个数据目录（和 SCREENMEMO_DATA_DIR 一致）
 *   node scripts/register-browser-host.mjs --extension-id <id>     额外允许的扩展 id（商店版的 id 和开发版不同），可重复
 *   node scripts/register-browser-host.mjs --browsers chrome,edge  只注册 / 注销这几个浏览器
 *   node scripts/register-browser-host.mjs --node <node.exe>       宿主用这个 Node（需要 24+，宿主用 node:sqlite）
 *   node scripts/register-browser-host.mjs --status                看注册和连接情况（同设置页的「复制诊断信息」，不读数据库）
 *   node scripts/register-browser-host.mjs --unregister            删除指向这个数据目录的注册和生成的清单 / 启动器
 *   node scripts/register-browser-host.mjs --build                 先重新编译 dist-desktop
 *
 * Windows：清单和启动器放在 <数据目录>/browser-host/，注册表写 HKCU（不需要管理员权限）。
 * 从 MSIX 打包的程序（例如某些桌面版开发工具）里运行这个脚本时，HKCU 的写入会被虚拟化，浏览器看不到；要在普通终端里运行。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildDesktop } from "./build-desktop.mjs";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = join(appDir, "browser-extension");
const distDesktop = join(appDir, "dist-desktop");
const hostScript = join(distDesktop, "browser", "host.js");
const moduleFile = join(distDesktop, "browser-integration.js");
const BROWSERS = ["chrome", "edge", "chromium", "brave"];

function parseArgs(argv) {
  const options = { mode: "register", dataDir: process.env.SCREENMEMO_DATA_DIR ?? null, ids: [], browsers: undefined, node: process.execPath, build: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} 缺少参数`);
      return next;
    };
    if (arg === "--unregister") options.mode = "unregister";
    else if (arg === "--status" || arg === "--diagnostics") options.mode = "status";
    else if (arg === "--build") options.build = true;
    else if (arg === "--data-dir") options.dataDir = resolve(value());
    else if (arg === "--extension-id") options.ids.push(value());
    else if (arg === "--node") options.node = resolve(value());
    else if (arg === "--browsers") options.browsers = value().split(",").map((b) => b.trim()).filter(Boolean);
    else throw new Error(`不认识的参数：${arg}`);
  }
  for (const browser of options.browsers ?? []) {
    if (!BROWSERS.includes(browser)) throw new Error(`不支持的浏览器：${browser}（可选 ${BROWSERS.join(", ")}）`);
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
  if (typeof manifest.key !== "string") return null;
  const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.build || !existsSync(hostScript) || !existsSync(moduleFile)) await buildDesktop();
  if (!existsSync(moduleFile)) throw new Error(`没有找到 ${moduleFile}`);
  const integration = await import(pathToFileURL(moduleFile).href);

  const ids = [...options.ids];
  const fromManifest = extensionIdFromManifest();
  if (fromManifest && fromManifest !== integration.DEV_EXTENSION_ID) {
    console.warn(`browser-extension/manifest.json 的 key 对应的 id 是 ${fromManifest}，和 DEV_EXTENSION_ID 不一致；这次额外允许它`);
    ids.push(fromManifest);
  }
  const dataDir = options.dataDir ?? defaultDataDir();
  const api = integration.createBrowserIntegration({
    platform: process.platform,
    dataDir: () => dataDir,
    homeDir: homedir(),
    env: process.env,
    customDataDir: () => options.dataDir !== null,
    runtime: { kind: "dev", bundledLauncher: null, nodePath: options.node, hostScript },
    devMode: true,
    registry: integration.regExeRegistry(),
    fs: integration.nodeFs(),
    extraExtensionIds: ids,
  });

  if (options.mode === "status") {
    console.log(await api.diagnostics());
    return;
  }
  if (options.mode === "unregister") {
    const result = await api.unregister(options.browsers);
    for (const browser of result.browsers) {
      console.log(`${browser.registered ? "· 仍然注册" : "✓ 未注册"} ${browser.id}${browser.registered && browser.registration.via !== browser.id ? `（经 ${browser.registration.via} 的键）` : ""}`);
    }
    for (const { browser, error } of result.errors ?? []) console.log(`✗ ${browser}: ${error}`);
    return;
  }

  const major = Number(process.versions.node.split(".")[0]);
  if (options.node === process.execPath && major < 24) throw new Error(`需要 Node.js 24+（node:sqlite），当前 ${process.version}`);
  const result = await api.register(options.browsers);
  const failed = new Map((result.errors ?? []).map(({ browser, error }) => [browser, error]));
  for (const browser of result.browsers) {
    if (options.browsers && !options.browsers.includes(browser.id)) continue;
    const error = failed.get(browser.id);
    console.log(`${browser.ownRegistration ? "✓" : "✗"} ${browser.id}: ${browser.registration.location}${error ? `\n  ${error}` : ""}`);
  }
  const plan = api.plan();
  console.log(`\n宿主清单：${plan.manifestPath}\n启动脚本：${plan.launcherPath}\n数据目录：${dataDir}`);
  console.log(`允许的扩展：${plan.allowedOrigins.join(", ")}`);
  console.log(`\n在 chrome://extensions 或 edge://extensions 打开「开发者模式」→「加载已解压的扩展程序」→ 选 ${extensionDir}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
