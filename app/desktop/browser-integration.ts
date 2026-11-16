/**
 * 浏览器扩展的 Native Messaging 宿主：注册、注销、状态汇总和诊断（主进程用；开发脚本 scripts/register-browser-host.mjs 复用同一份逻辑）。
 *
 * 注册做三件事，都只动当前用户、不需要管理员权限、不联网：
 *   1. 启动器：浏览器用 `cmd /d /c <path>`（Windows）或直接 exec（macOS / Linux）拉起宿主。
 *      - 发行版：stage-runtime.mjs 在 resources/engine/ 里生成 screenmemo-browser-host.cmd，只用相对路径
 *        （"%~dp0node.exe" "%~dp0desktop\browser\host.js" %*），不受安装路径里非 ASCII 字符和控制台代码页影响；
 *      - 开发版（或数据目录用 SCREENMEMO_DATA_DIR 改过）：在 <数据目录>/browser-host/ 写一个绝对路径的启动器。
 *   2. 宿主清单 com.screenmemo.browser.json：name、path（启动器）、type: stdio、allowed_origins（开发版 id + 各商店版 id）。
 *   3. 告诉浏览器清单在哪：Windows 写 HKCU\Software\<浏览器>\NativeMessagingHosts\com.screenmemo.browser 的默认值（经 reg.exe），
 *      macOS / Linux 把清单复制进各浏览器的 NativeMessagingHosts 目录。
 *
 * Windows 上 Edge 找不到自己的键时会退回 Chromium、Chrome 的键（只读第一个找到的），所以状态按每个浏览器的查找顺序判断，
 * 只删 Edge 自己的键时如果 Chrome 还注册着，Edge 照样连得上；设置页断开单个浏览器时带 fallback，把它会退回去读的键一起删
 * （会一起断开的浏览器先在确认里列出来，见 BrowserStatus.unregisterKeys）。Opera、Vivaldi 等在 Windows 上读 Chrome 的键
 * （IntegrationStatus.otherVia）。
 *
 * 断开要立刻生效：删注册拦不住已经连着的宿主，所以注销后写断开标记 browser-host/revoked.json（见 browser/revocation.ts），
 * 宿主几秒内（多半立刻）自己退出；注销会等受影响、还连着的宿主确认（最多约 6 秒），再返回状态。重新注册时去掉标记里的品牌。
 *
 * 注意：从 MSIX 打包的程序（例如某些桌面版开发工具）里启动的进程，写 HKCU 会被重定向到那个包的私有注册表，
 * 自己读得到、浏览器却看不到。发行版的 ScreenMemo 不是 MSIX 包，用户不受影响；诊断里会写明「注册表项浏览器不可见」的可能。
 *
 * 这里不 import electron，测试用假的注册表和文件系统（见 browser-integration.test.ts）。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import {
  isRevoked,
  narrowRevocation,
  parseRevocation,
  REVOCATION_FILE,
  revocationFor,
  sameRevocation,
  serializeRevocation,
  WINDOWS_BORROWED_REGISTRATION,
  type Revocation,
} from "./browser/revocation.js";
import type { CommandMap } from "./shared/commands.js";

export const HOST_NAME = "com.screenmemo.browser";
/** 开发版扩展的 id：browser-extension/manifest.json 里的 key 固定了它 */
export const DEV_EXTENSION_ID = "lpikklijgkhnmdkbjkepaochifccofef";
/**
 * 各商店版扩展的 id（三个商店给的 id 互不相同，也和开发版不同）。上架后填进来，清单的 allowed_origins 会全部列上，
 * 已注册的用户下次启动应用时清单会被静默重写。
 */
export const STORE_EXTENSION_IDS: Readonly<Record<"chromeWebStore" | "edgeAddons" | "operaAddons", string | null>> = {
  chromeWebStore: null,
  edgeAddons: null,
  operaAddons: null,
};
/**
 * 低于这个版本的扩展缺协议字段（hello 的 incognitoAllowed、state 消息等）、会漏记导航，或者会发出宿主收不了的超长批次，
 * 界面提示「扩展需要更新」。0.2.0 = 协议 v2；0.2.1 起截短超长的网址和标题、补发排队事件时按 2 MiB 拆批
 * （0.2.0 断线重连后整批补发，几 MB 的 data: 网址会让整批被宿主跳过，复审 host#2）。
 * 以后提高 manifest.json 的版本、并且新行为是必需的时，这里一起提高。
 */
export const MIN_EXTENSION_VERSION = "0.2.1";

export const BROWSER_IDS = ["chrome", "edge", "chromium", "brave"] as const;
export type BrowserId = typeof BROWSER_IDS[number];

/** 某个来源最近一行 received_at 在这个时间内、且不是 disconnect，就算在线（checkpoint 每 5 分钟一次，正好当心跳） */
export const LIVE_WINDOW_MS = 7 * 60_000;
/** 守卫状态文件多久没更新就当引擎没在跑 */
const GUARD_STALE_MS = 2 * 60_000;
/** 注册表读一次要起几个 reg.exe；设置页每 5 秒轮询一次状态，注册表结果缓存一会儿（注册 / 注销后立即作废） */
const REGISTRY_CACHE_MS = 30_000;
/** 注销后最多等多久让还连着的宿主确认断开：宿主每 5 秒检查一次断开标记（目录有变化时立刻检查） */
const REVOKE_WAIT_MS = 6_000;
const REVOKE_POLL_MS = 200;
/** 宿主跳过超长 / 坏掉的消息时回的 error code：旧版宿主把它们记成了「最近错误」，这里改按跳过的消息算 */
const SKIP_CODES: ReadonlySet<string> = new Set(["message_too_large", "message_invalid"]);

const WINDOWS_KEYS: Record<BrowserId, string> = {
  chrome: "Software\\Google\\Chrome\\NativeMessagingHosts",
  edge: "Software\\Microsoft\\Edge\\NativeMessagingHosts",
  chromium: "Software\\Chromium\\NativeMessagingHosts",
  brave: "Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
};
/** 浏览器在 HKCU 里找宿主注册的顺序 */
const WINDOWS_LOOKUP: Record<BrowserId, readonly BrowserId[]> = {
  chrome: ["chrome"],
  edge: ["edge", "chromium", "chrome"],
  chromium: ["chromium"],
  brave: ["brave"],
};
const MAC_DIRS: Record<BrowserId, string> = {
  chrome: "Library/Application Support/Google/Chrome",
  edge: "Library/Application Support/Microsoft Edge",
  chromium: "Library/Application Support/Chromium",
  brave: "Library/Application Support/BraveSoftware/Brave-Browser",
};
const LINUX_DIRS: Record<BrowserId, string> = {
  chrome: ".config/google-chrome",
  edge: ".config/microsoft-edge",
  chromium: ".config/chromium",
  brave: ".config/BraveSoftware/Brave-Browser",
};

/* ---------------- 可替换的底层：注册表、文件系统 ---------------- */

/** HKCU 下某个键的默认值。exists=false：键不存在或读不到（reg.exe 对两者返回同一个退出码）。 */
export type RegistryRead = { exists: true; value: string | null } | { exists: false; detail?: string };

export interface Registry {
  /** key 相对 HKCU，例如 Software\Google\Chrome\NativeMessagingHosts\com.screenmemo.browser */
  read(key: string): Promise<RegistryRead>;
  /** 写默认值（REG_SZ）；成功返回 null，失败返回错误文字 */
  write(key: string, value: string): Promise<string | null>;
  remove(key: string): Promise<string | null>;
}

export interface FsLayer {
  exists(path: string): boolean;
  /** 读不到返回 null */
  readText(path: string): string | null;
  /** 先写临时文件再改名（浏览器可能正在读清单） */
  writeText(path: string, text: string, executable?: boolean): void;
  remove(path: string): void;
  list(directory: string): string[];
}

export function nodeFs(): FsLayer {
  return {
    exists: (path) => existsSync(path),
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    writeText: (path, text, executable = false) => {
      const directory = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
      if (directory) mkdirSync(directory, { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, text, "utf8");
      try {
        renameSync(temp, path);
      } catch {
        // Windows：目标正被别的进程短暂打开时改名会失败，退回直接覆盖
        writeFileSync(path, text, "utf8");
        rmSync(temp, { force: true });
      }
      if (executable && process.platform !== "win32") chmodSync(path, 0o755);
    },
    remove: (path) => rmSync(path, { force: true }),
    list: (directory) => {
      try {
        return readdirSync(directory);
      } catch {
        return [];
      }
    },
  };
}

/** reg export 写出的 .reg 文件：UTF-16LE（带 BOM）。取第一个键的默认值 @="…" */
export function parseRegExport(buffer: Buffer): string | null {
  const text = buffer[0] === 0xff && buffer[1] === 0xfe ? buffer.subarray(2).toString("utf16le") : buffer.toString("utf8");
  let inFirstKey = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("[")) {
      if (inFirstKey) break;
      inFirstKey = true;
      continue;
    }
    if (!inFirstKey) continue;
    const match = /^@="((?:[^"\\]|\\.)*)"\s*$/.exec(line);
    if (match) return match[1].replace(/\\(.)/g, "$1");
    if (line.startsWith("@=")) return null; // 不是 REG_SZ（hex(2): 之类），浏览器也读不了
  }
  return null;
}

/**
 * 经 reg.exe 读写 HKCU。读用 `reg export` 而不是 `reg query`：query 的输出走控制台代码页，
 * 用户名里有中文、日文等字符时路径会乱码；export 写的是 UTF-16 文件。
 */
export function regExeRegistry(options: { systemRoot?: string; tempDir?: string } = {}): Registry {
  const exe = win32.join(options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const run = (args: string[]) => new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile(exe, args, { windowsHide: true, encoding: "buffer", timeout: 15_000 }, (error, stdout, stderr) => {
      const out = Buffer.concat([stdout ?? Buffer.alloc(0), stderr ?? Buffer.alloc(0)]).toString("utf8").trim();
      resolve({ ok: !error, out: out || (error ? error.message : "") });
    });
  });
  return {
    async read(key) {
      const file = win32.join(options.tempDir ?? tmpdir(), `screenmemo-reg-${randomUUID()}.reg`);
      try {
        const result = await run(["export", `HKCU\\${key}`, file, "/y"]);
        if (!result.ok) return { exists: false, detail: result.out };
        return { exists: true, value: parseRegExport(readFileSync(file)) };
      } catch (error) {
        return { exists: false, detail: error instanceof Error ? error.message : String(error) };
      } finally {
        rmSync(file, { force: true });
      }
    },
    async write(key, value) {
      const result = await run(["add", `HKCU\\${key}`, "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
      return result.ok ? null : result.out || "reg add failed";
    },
    async remove(key) {
      const result = await run(["delete", `HKCU\\${key}`, "/f"]);
      return result.ok ? null : result.out || "reg delete failed";
    },
  };
}

/* ---------------- 启动器与清单 ---------------- */

/**
 * 宿主怎么启动：
 *   packaged：发行版，bundledLauncher 是 stage-runtime.mjs 生成的相对路径启动器；
 *   dev：开发版，用绝对路径的 node（Node 24+，宿主要 node:sqlite）和 dist-desktop/browser/host.js。
 * nodePath / hostScript 两种都要给：数据目录被 SCREENMEMO_DATA_DIR 改过、或随包的启动器缺失时，要写绝对路径的启动器。
 */
export interface HostRuntime {
  kind: "packaged" | "dev";
  bundledLauncher: string | null;
  nodePath: string | null;
  hostScript: string;
}

export const BUNDLED_LAUNCHER_NAME = { win32: "screenmemo-browser-host.cmd", posix: "screenmemo-browser-host.sh" } as const;

export function bundledLauncherName(platform: NodeJS.Platform): string {
  return platform === "win32" ? BUNDLED_LAUNCHER_NAME.win32 : BUNDLED_LAUNCHER_NAME.posix;
}

/** 随包的启动器（放在 resources/engine/，和 node.exe、desktop/ 同级）：只用相对路径 */
export function bundledLauncherScript(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    // @echo off 不能省：回显会写进 stdout，弄坏 Native Messaging 的分帧
    return ["@echo off", "\"%~dp0node.exe\" \"%~dp0desktop\\browser\\host.js\" %*", ""].join("\r\n");
  }
  return [
    "#!/bin/sh",
    "dir=$(CDPATH= cd -- \"$(dirname -- \"$0\")\" && pwd) || exit 1",
    "exec \"$dir/node\" \"$dir/desktop/browser/host.js\" \"$@\"",
    "",
  ].join("\n");
}

/** 绝对路径的启动器（开发版、自定义数据目录） */
export function launcherScript(platform: NodeJS.Platform, target: { node: string; host: string; dataDir?: string | null }): string {
  if (platform === "win32") {
    const batch = (value: string) => value.replaceAll("%", "%%");
    const lines = ["@echo off", "setlocal"];
    // cmd 按控制台代码页读批处理：路径里有非 ASCII 字符时先切到 UTF-8
    if (/[^\x20-\x7e]/.test(`${target.node}${target.host}${target.dataDir ?? ""}`)) lines.push("chcp 65001 >nul");
    if (target.dataDir) lines.push(`set "SCREENMEMO_DATA_DIR=${batch(target.dataDir)}"`);
    lines.push(`"${batch(target.node)}" "${batch(target.host)}" %*`);
    return `${lines.join("\r\n")}\r\n`;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const lines = ["#!/bin/sh"];
  if (target.dataDir) lines.push(`export SCREENMEMO_DATA_DIR=${quote(target.dataDir)}`);
  lines.push(`exec ${quote(target.node)} ${quote(target.host)} "$@"`);
  return `${lines.join("\n")}\n`;
}

/** 从启动器里认出它要运行的 node 和 host.js（认不出返回 null） */
export function launcherTargets(platform: NodeJS.Platform, text: string, launcherPath: string): { node: string; host: string } | null {
  const path = platform === "win32" ? win32 : posix;
  if (platform === "win32") {
    if (text.includes("%~dp0")) {
      const directory = path.dirname(launcherPath);
      return { node: path.join(directory, "node.exe"), host: path.join(directory, "desktop", "browser", "host.js") };
    }
    const match = /^"([^"]+)" "([^"]+)" %\*\s*$/m.exec(text);
    return match ? { node: match[1].replaceAll("%%", "%"), host: match[2].replaceAll("%%", "%") } : null;
  }
  if (text.includes("$dir/node")) {
    const directory = path.dirname(launcherPath);
    return { node: path.join(directory, "node"), host: path.join(directory, "desktop", "browser", "host.js") };
  }
  const unquote = (value: string) => value.slice(1, -1).replaceAll("'\\''", "'");
  const match = /^exec ('(?:[^']|'\\'')*') ('(?:[^']|'\\'')*') "\$@"\s*$/m.exec(text);
  return match ? { node: unquote(match[1]), host: unquote(match[2]) } : null;
}

export type ManifestProblem =
  | "manifest_missing"
  | "manifest_invalid"
  | "name_mismatch"
  | "type_mismatch"
  | "launcher_missing"
  | "launcher_broken"
  | "origins_missing"
  | "launcher_outdated";

/** 这些问题会让浏览器拒绝启动宿主（launcher_outdated 只是不是现在会写的那个路径，仍能用） */
const HARD_PROBLEMS: ReadonlySet<ManifestProblem> = new Set([
  "manifest_missing", "manifest_invalid", "name_mismatch", "type_mismatch", "launcher_missing", "launcher_broken", "origins_missing",
]);

/* ---------------- 状态 ---------------- */

/**
 * guard_only：连着、在录制，但宿主说不准这个浏览器在不在「记录范围」排除的应用里，只写截图保护要用的行
 * （状态文件 guardOnly，见 browser/session.ts）——网页不记，所以不算「已连接」。
 */
export type BrowserState = "connected" | "guard_only" | "paused" | "disconnected" | "not_set_up";
/**
 * 按浏览器查找宿主的顺序，没连上的原因：
 *   not_registered 没注册；foreign_registration 注册指向别的数据目录或别的程序；broken 清单 / 启动器损坏；
 *   forbidden 清单的 allowed_origins 不含这个扩展；never_connected 注册好了但从没连上（多半是扩展没装）；
 *   went_quiet 以前连过，最近没动静；host_error 宿主报了错（例如打不开数据库、Node 太旧）。
 */
export type Diagnosis = "not_registered" | "foreign_registration" | "broken" | "forbidden" | "never_connected" | "went_quiet" | "host_error";

/** 数据进程 browser_sources 的一行 */
export interface BrowserSourceRow {
  source: string;
  browser: string | null;
  browserVersion: string | null;
  extensionVersion: string | null;
  incognitoAllowed: boolean | null;
  lastReceivedAt: number | null;
  lastKind: string | null;
  rows: number;
}

/** 宿主写的 <数据目录>/browser-host/<source>.status */
export interface HostStatusFile {
  pid: number | null;
  connected: boolean | null;
  browser: string | null;
  browserVersion: string | null;
  extensionVersion: string | null;
  incognitoAllowed: boolean | null;
  updatedAt: number | null;
  lastEventAt: number | null;
  written: number | null;
  paused: boolean | null;
  reason: string | null;
  /**
   * 在录制，但只写截图保护要用的行（不存网址、标题、搜索词、下载）：宿主说不准这个浏览器在不在 excluded_apps 里。
   * 宿主每次开关都立刻重写状态文件，所以不像 paused 那样要看状态文件是不是比最近一行新；旧版宿主没有这个字段 → false
   */
  guardOnly: boolean;
  error: string | null;
  errorCode: string | null;
  errorAt: number | null;
  /** 跳过的超长 / 坏掉的消息条数和最近一次的时间（不算错误；旧版宿主记成 error 的也换算到这里） */
  skippedMessages: number;
  skippedAt: number | null;
  /** 宿主会检查断开标记（本版起）；旧版宿主为 false，注销时不等它 */
  revocable: boolean;
  /** 宿主因为在设置里断开而退出 */
  revoked: boolean;
}

export interface SourceStatus extends BrowserSourceRow, Omit<HostStatusFile, "browser" | "browserVersion" | "extensionVersion" | "incognitoAllowed"> {
  /** 由 received_at / 状态文件推出来的在线状态 */
  live: boolean;
  /** 扩展版本低于 MIN_EXTENSION_VERSION */
  outdated: boolean;
  /** anon- 来源、没有浏览器品牌的来源：不在界面显示，只写进诊断 */
  hidden: boolean;
  /** 有没有这个来源的状态文件 */
  hasStatusFile: boolean;
}

export interface BrowserRegistration {
  /** Windows：HKCU\… 完整键名；macOS / Linux：这个浏览器的清单文件路径 */
  location: string;
  /** Windows：键的默认值（清单路径）；macOS / Linux：清单文件存在时同 location */
  value: string | null;
  /** 浏览器实际读到的是哪个浏览器的键（Edge 可能退回 chromium / chrome） */
  via: BrowserId | null;
  /** 实际生效的注册指向本应用（这个数据目录）的清单 */
  ours: boolean;
  /** 读注册表失败时 reg.exe 的输出 */
  detail: string | null;
}

export interface BrowserStatus {
  id: BrowserId;
  installed: boolean;
  /** 浏览器按自己的查找顺序能找到指向本应用清单的注册 */
  registered: boolean;
  /** 自己的键 / 目录里有本应用的注册 */
  ownRegistration: boolean;
  /**
   * 要真的断开这个浏览器得删哪些浏览器的注册：按它的查找顺序，删到第一个不是本应用的注册为止。
   * Windows 上 Edge 自己的键删了还会退回读 Chromium、Chrome 的键，所以可能是 ["edge", "chromium", "chrome"]；没注册时为 []。
   * 设置页据此在确认里列出会一起断开的浏览器（#7 #10）。
   */
  unregisterKeys: BrowserId[];
  /**
   * 只写回这个浏览器自己的注册（设置页这一行、或借用它的 Opera 等那一行的「立即连接」）时，会跟着重新找到本应用注册的其他浏览器。
   * Windows 上 Edge 自己的键和 Chromium 的键都没了就读 Chrome 的：断开 Edge（带 fallback）后写回 Chrome 的键，Edge 也连回来，
   * 断开标记里的 Edge 随之去掉。设置页在按钮旁列出它们，免得用户刚断开的浏览器不声不响地连回来。macOS / Linux 各读各的，为 []。
   */
  registerAlso: BrowserId[];
  manifestOk: boolean;
  manifestProblems: ManifestProblem[];
  registration: BrowserRegistration;
  sources: SourceStatus[];
  state: BrowserState;
  diagnosis: Diagnosis | null;
}

export interface GuardStatus {
  present: boolean;
  failed: boolean;
  error: string | null;
  lastEventAt: number | null;
  live: boolean;
  updatedAt: number | null;
  /** 状态文件太久没更新：引擎多半没在运行 */
  stale: boolean;
}

export interface IntegrationStatus {
  browsers: BrowserStatus[];
  /** Opera、Vivaldi 等不在上面四个里的浏览器的来源（不含隐藏来源） */
  otherSources: SourceStatus[];
  /**
   * Opera、Vivaldi 等借用哪个浏览器的注册：Windows 上它们读 Google Chrome 的注册表键（"chrome"），
   * 断开 Chrome（或带 fallback 断开 Edge）会一起断开它们；别的平台不确定，为 null。
   */
  otherVia: BrowserId | null;
  guard: GuardStatus;
  extensionId: string;
  storeExtensionIds: typeof STORE_EXTENSION_IDS;
  devMode: boolean;
  platform: NodeJS.Platform;
  manifestPath: string;
  launcherPath: string;
  /** 读数据进程 browser_sources 失败（还没这条命令、数据库打不开）时的错误 */
  sourcesError: string | null;
  checkedAt: number;
  /** 开发版「加载已解压的扩展程序」要选的文件夹（app/browser-extension）；发行版、或文件夹不在时为 null */
  extensionDir: string | null;
  /** browser_register / browser_unregister 写注册表失败的浏览器 */
  errors?: { browser: BrowserId; error: string }[];
}

export interface BrowserIntegrationOptions {
  platform: NodeJS.Platform;
  dataDir: () => string;
  homeDir: string;
  /** 环境变量（LOCALAPPDATA、ProgramFiles、PATH…） */
  env: Record<string, string | undefined>;
  /** 数据目录是不是用 SCREENMEMO_DATA_DIR 改过：是的话启动器要把它传给宿主 */
  customDataDir: () => boolean;
  runtime: HostRuntime;
  devMode: boolean;
  registry: Registry;
  fs: FsLayer;
  /** 额外允许的扩展 id（开发脚本的 --extension-id） */
  extraExtensionIds?: readonly string[];
  /** 扩展源码文件夹：只在开发版传（设置页第 2 步显示它、可复制）；发行版不传 */
  extensionDir?: string | null;
  now?: () => number;
  /** 注销后等宿主确认断开时用（测试换成推进假时钟） */
  sleep?: (ms: number) => Promise<void>;
  pidAlive?: (pid: number) => boolean;
  /** 调数据进程（browser_sources、browser_events_stats） */
  dataQuery?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  /** 诊断里写的浏览器设置摘要 */
  readSettings?: () => Record<string, unknown>;
  appInfo?: { version?: string; electron?: string; node?: string; os?: string; arch?: string };
}

/* ---------------- 小工具 ---------------- */

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown, max = 400): string | null => (typeof value === "string" && value ? value.slice(0, max) : null);
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 版本号逐段按数字比较（0.10.0 > 0.9.9） */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseSourceRow(value: unknown): BrowserSourceRow | null {
  if (value === null || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const source = str(row.source, 80);
  if (!source) return null;
  return {
    source,
    browser: str(row.browser, 20),
    browserVersion: str(row.browserVersion, 40),
    extensionVersion: str(row.extensionVersion, 40),
    incognitoAllowed: flag(row.incognitoAllowed),
    lastReceivedAt: num(row.lastReceivedAt),
    lastKind: str(row.lastKind, 40),
    rows: num(row.rows) ?? 0,
  };
}

export function parseHostStatus(value: Record<string, unknown> | null): HostStatusFile | null {
  if (!value) return null;
  const errorCode = str(value.errorCode, 40);
  const errorAt = num(value.errorAt);
  // 旧版宿主把跳过的超长 / 坏消息记成了一直挂着的错误（英文技术文本）：换算成跳过的消息，不当错误显示（复审 host#2）
  const legacySkip = errorCode !== null && SKIP_CODES.has(errorCode);
  const skippedMessages = Math.max(0, Math.round(num(value.skippedMessages) ?? 0));
  return {
    pid: num(value.pid),
    connected: flag(value.connected),
    browser: str(value.browser, 20),
    browserVersion: str(value.browserVersion, 40),
    extensionVersion: str(value.extensionVersion, 40),
    incognitoAllowed: flag(value.incognitoAllowed),
    updatedAt: num(value.updatedAt),
    lastEventAt: num(value.lastEventAt),
    written: num(value.written),
    paused: flag(value.paused),
    reason: str(value.reason, 40),
    guardOnly: value.guardOnly === true,
    error: legacySkip ? null : str(value.error, 1000),
    errorCode: legacySkip ? null : errorCode,
    errorAt: legacySkip ? null : errorAt,
    skippedMessages: legacySkip ? Math.max(1, skippedMessages) : skippedMessages,
    skippedAt: num(value.skippedAt) ?? (legacySkip ? errorAt : null),
    revocable: value.revocable === true,
    revoked: value.revoked === true,
  };
}

/**
 * 在 PATH 里找可执行文件（开发版找 node）。Windows 只认 .exe：.cmd 形式的垫片（版本管理器）
 * 在浏览器的 cmd /c 里再套一层容易出问题。
 */
export function findOnPath(name: string, platform: NodeJS.Platform, env: Record<string, string | undefined>, fs: Pick<FsLayer, "exists">): string | null {
  const path = platform === "win32" ? win32 : posix;
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const directory of pathValue.split(platform === "win32" ? ";" : ":")) {
    const clean = directory.trim().replace(/^"(.*)"$/, "$1");
    if (!clean || !path.isAbsolute(clean)) continue;
    const candidate = path.join(clean, platform === "win32" ? `${name}.exe` : name);
    if (fs.exists(candidate)) return candidate;
  }
  return null;
}

/* ---------------- 主体 ---------------- */

export interface BrowserIntegration {
  status(): Promise<IntegrationStatus>;
  register(browsers?: readonly BrowserId[]): Promise<IntegrationStatus>;
  /** fallback：连同这些浏览器会退回去读的注册一起删（见 BrowserStatus.unregisterKeys），删完它们才真的断开 */
  unregister(browsers?: readonly BrowserId[], options?: { fallback?: boolean }): Promise<IntegrationStatus>;
  /** 应用启动时调用：已经注册、但清单 / 启动器的路径过期了（应用换了位置、更新后路径变了），静默重写。不新增注册。 */
  repair(): Promise<{ repaired: BrowserId[] }>;
  diagnostics(): Promise<string>;
  commands: CommandMap;
  /** 现在注册的话会写的清单和启动器 */
  plan(): { manifestPath: string; launcherPath: string; launcherText: string | null; manifestText: string; allowedOrigins: string[] };
}

export function parseBrowserList(value: unknown): BrowserId[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("browsers 需要是数组");
  const out: BrowserId[] = [];
  for (const entry of value) {
    if (!BROWSER_IDS.includes(entry as BrowserId)) throw new Error(`不支持的浏览器：${String(entry)}`);
    if (!out.includes(entry as BrowserId)) out.push(entry as BrowserId);
  }
  return out;
}

export function createBrowserIntegration(options: BrowserIntegrationOptions): BrowserIntegration {
  const { platform, fs, registry } = options;
  const path = platform === "win32" ? win32 : posix;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pidAlive = options.pidAlive ?? defaultPidAlive;
  /** Opera、Vivaldi 等借用的注册（见 IntegrationStatus.otherVia） */
  const otherVia: BrowserId | null = platform === "win32" ? WINDOWS_BORROWED_REGISTRATION : null;
  const same = (a: string, b: string) => platform === "win32" || platform === "darwin"
    ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase()
    : path.normalize(a) === path.normalize(b);

  const hostDir = () => path.join(options.dataDir(), "browser-host");
  const manifestPath = () => path.join(hostDir(), `${HOST_NAME}.json`);
  const dataDirLauncher = () => path.join(hostDir(), bundledLauncherName(platform));
  const revocationPath = () => path.join(hostDir(), REVOCATION_FILE);

  function allowedOrigins(): string[] {
    const ids = [DEV_EXTENSION_ID, ...Object.values(STORE_EXTENSION_IDS), ...(options.extraExtensionIds ?? [])]
      .filter((id): id is string => typeof id === "string" && /^[a-p]{32}$/.test(id));
    return [...new Set(ids)].map((id) => `chrome-extension://${id}/`);
  }

  function plan() {
    const runtime = options.runtime;
    const custom = options.customDataDir();
    const bundled = runtime.kind === "packaged" && !custom && runtime.bundledLauncher && fs.exists(runtime.bundledLauncher)
      ? runtime.bundledLauncher
      : null;
    const launcherPath = bundled ?? dataDirLauncher();
    let launcherText: string | null = null;
    if (!bundled) {
      launcherText = runtime.nodePath
        ? launcherScript(platform, { node: runtime.nodePath, host: runtime.hostScript, dataDir: custom ? options.dataDir() : null })
        : null;
    }
    const manifest = {
      name: HOST_NAME,
      description: "ScreenMemo browser companion host",
      path: launcherPath,
      type: "stdio",
      allowed_origins: allowedOrigins(),
    };
    return { manifestPath: manifestPath(), launcherPath, launcherText, manifestText: `${JSON.stringify(manifest, null, 2)}\n`, allowedOrigins: manifest.allowed_origins };
  }

  /* ----- 清单检查 ----- */

  function checkManifest(file: string): { problems: ManifestProblem[]; launcher: string | null } {
    const text = fs.readText(file);
    if (text === null) return { problems: ["manifest_missing"], launcher: null };
    const manifest = parseJsonObject(text);
    if (!manifest) return { problems: ["manifest_invalid"], launcher: null };
    const problems: ManifestProblem[] = [];
    if (manifest.name !== HOST_NAME) problems.push("name_mismatch");
    if (manifest.type !== "stdio") problems.push("type_mismatch");
    const origins = Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];
    if (allowedOrigins().some((origin) => !origins.includes(origin))) problems.push("origins_missing");
    const launcher = typeof manifest.path === "string" && manifest.path ? manifest.path : null;
    if (!launcher || !path.isAbsolute(launcher) || !fs.exists(launcher)) {
      problems.push("launcher_missing");
    } else {
      const launcherText = fs.readText(launcher);
      const targets = launcherText === null ? null : launcherTargets(platform, launcherText, launcher);
      if (targets && (!fs.exists(targets.node) || !fs.exists(targets.host))) problems.push("launcher_broken");
      if (!same(launcher, plan().launcherPath)) problems.push("launcher_outdated");
    }
    return { problems, launcher };
  }

  /* ----- 注册表 / 清单目录 ----- */

  type OwnRegistration = { location: string; value: string | null; detail: string | null };
  /**
   * 读一次注册表 / 清单目录的结果。markerBefore：开始读之前断开标记文件的原文（没有标记为 null），
   * 收窄标记时拿它确认这份结果不比现在的标记旧（见 narrowRevocationTo）。
   */
  type RegistrySnapshot = { own: Record<BrowserId, OwnRegistration>; markerBefore: string | null };
  let registryCache: { at: number; snapshot: RegistrySnapshot } | null = null;

  function posixManifestFor(browser: BrowserId): string {
    const base = platform === "darwin" ? MAC_DIRS[browser] : LINUX_DIRS[browser];
    return path.join(options.homeDir, base, "NativeMessagingHosts", `${HOST_NAME}.json`);
  }

  async function readOwnRegistrations(force = false): Promise<RegistrySnapshot> {
    if (!force && registryCache && now() - registryCache.at < REGISTRY_CACHE_MS) return registryCache.snapshot;
    const markerBefore = fs.readText(revocationPath());
    const own = {} as Record<BrowserId, OwnRegistration>;
    if (platform === "win32") {
      await Promise.all(BROWSER_IDS.map(async (browser) => {
        const key = `${WINDOWS_KEYS[browser]}\\${HOST_NAME}`;
        const result = await registry.read(key);
        own[browser] = {
          location: `HKCU\\${key}`,
          value: result.exists ? result.value : null,
          detail: result.exists ? (result.value === null ? "default value missing or not REG_SZ" : null) : result.detail ?? null,
        };
      }));
    } else {
      for (const browser of BROWSER_IDS) {
        const file = posixManifestFor(browser);
        own[browser] = { location: file, value: fs.exists(file) ? file : null, detail: null };
      }
    }
    const snapshot: RegistrySnapshot = { own, markerBefore };
    registryCache = { at: now(), snapshot };
    return snapshot;
  }

  /** 这条注册是不是指向本应用的清单 */
  function isOurs(value: string | null): boolean {
    if (!value) return false;
    if (platform === "win32") return same(value, manifestPath());
    // macOS / Linux：清单直接放在浏览器目录里，看它的 path 是不是本应用的启动器
    const manifest = parseJsonObject(fs.readText(value));
    const launcher = typeof manifest?.path === "string" ? manifest.path : "";
    if (manifest?.name !== HOST_NAME || !launcher) return false;
    const bundled = options.runtime.bundledLauncher;
    return same(path.dirname(launcher), hostDir()) || (!!bundled && same(launcher, bundled));
  }

  function resolveRegistration(browser: BrowserId, own: Record<BrowserId, OwnRegistration>): BrowserRegistration {
    const order = platform === "win32" ? WINDOWS_LOOKUP[browser] : [browser];
    for (const candidate of order) {
      const entry = own[candidate];
      if (entry.value) return { location: entry.location, value: entry.value, via: candidate, ours: isOurs(entry.value), detail: entry.detail };
    }
    return { location: own[browser].location, value: null, via: null, ours: false, detail: own[browser].detail };
  }

  /**
   * 断开这个浏览器要删哪些键：按 resolveRegistration 的查找顺序，跳过没值的键，本应用的都要删，
   * 遇到第一个别人的注册就停（浏览器只读第一个有值的键，读到别人的就连不上本应用了）。
   */
  function unregisterKeysFor(browser: BrowserId, own: Record<BrowserId, OwnRegistration>): BrowserId[] {
    const order = platform === "win32" ? WINDOWS_LOOKUP[browser] : [browser];
    const keys: BrowserId[] = [];
    for (const candidate of order) {
      const value = own[candidate].value;
      if (!value) continue;
      if (!isOurs(value)) break;
      keys.push(candidate);
    }
    return keys;
  }

  /** 只写回 browser 自己的键之后，会跟着找到本应用注册的其他浏览器（现在找不到的）；见 BrowserStatus.registerAlso */
  function registerAlsoFor(browser: BrowserId, own: Record<BrowserId, OwnRegistration>): BrowserId[] {
    if (platform !== "win32") return [];
    const after: Record<BrowserId, OwnRegistration> = { ...own, [browser]: { ...own[browser], value: manifestPath(), detail: null } };
    return BROWSER_IDS.filter((other) => other !== browser
      && !resolveRegistration(other, own).ours && resolveRegistration(other, after).ours);
  }

  /* ----- 断开标记（browser-host/revoked.json，见 browser/revocation.ts）----- */

  const registeredNow = (own: Record<BrowserId, OwnRegistration>) => (brand: BrowserId) => resolveRegistration(brand, own).ours;

  function readRevocation(): Revocation | null {
    return parseRevocation(fs.readText(revocationPath()));
  }

  /** 写不进去不让注销失败：宿主就要等浏览器重启才停（设置页那一行会说明还在记录） */
  function writeRevocation(next: Revocation | null): void {
    try {
      if (next) fs.writeText(revocationPath(), serializeRevocation(next));
      else if (fs.exists(revocationPath())) fs.remove(revocationPath());
    } catch {
      // 数据目录写不进去：下次注册 / 注销再试
    }
  }

  /**
   * 重新注册之后（以及每次读状态时自愈）：标记里重新找得到本应用注册的品牌去掉，只减不加。
   * 只用开始读注册表时标记就已经是现在这样的那份结果（比较标记原文，相当于 compare-and-set）：设置页在操作期间照样每 5 秒
   * 读一次状态，断开时正好进来的那次轮询拿的是断开前的注册表（缓存的，或者删键途中读的），它读来源要经过串行的数据进程，
   * 可能等断开写完标记才回来；按它收窄会以为每个品牌都还注册着，把刚写的标记删掉，还连着的宿主就不退出（复审 verify:X）。
   * 标记变过就不动，等下一次读到新注册表的轮询；注册 / 注销自己收窄时用的是写完之后新读的，不受影响。
   */
  function narrowRevocationTo(snapshot: RegistrySnapshot): void {
    const text = fs.readText(revocationPath());
    if (text !== snapshot.markerBefore) return;
    const current = parseRevocation(text);
    if (!current) return;
    const next = narrowRevocation(current, registeredNow(snapshot.own), otherVia);
    if (!sameRevocation(current, next)) writeRevocation(next);
  }

  /**
   * 等受影响、还连着的宿主确认断开（它们写 connected: false / revoked: true 的状态文件）。
   * 只等会检查标记的宿主（revocable）：更新 ScreenMemo 前就在运行的旧宿主要等浏览器重启才停，不白等。
   */
  async function awaitRevokedHosts(revocation: Revocation): Promise<void> {
    for (let waited = 0; ; waited += REVOKE_POLL_MS) {
      const pending = [...readStatusFiles().values()].some((file) => file.revocable && file.connected === true
        && file.pid !== null && pidAlive(file.pid)
        && file.updatedAt !== null && now() - file.updatedAt < LIVE_WINDOW_MS
        && isRevoked(revocation, file.browser));
      if (!pending || waited >= REVOKE_WAIT_MS) return;
      await sleep(REVOKE_POLL_MS);
    }
  }

  /* ----- 安装检测（只看文件，不碰注册表）----- */

  function installed(browser: BrowserId): boolean {
    const candidates: string[] = [];
    if (platform === "win32") {
      const local = options.env.LOCALAPPDATA ?? path.join(options.homeDir, "AppData", "Local");
      const programs = [options.env.ProgramFiles, options.env["ProgramFiles(x86)"], options.env.ProgramW6432].filter((v): v is string => !!v);
      const rel: Record<BrowserId, { data: string; exe: string[] }> = {
        chrome: { data: "Google\\Chrome\\User Data", exe: ["Google\\Chrome\\Application\\chrome.exe"] },
        edge: { data: "Microsoft\\Edge\\User Data", exe: ["Microsoft\\Edge\\Application\\msedge.exe"] },
        chromium: { data: "Chromium\\User Data", exe: ["Chromium\\Application\\chrome.exe"] },
        brave: { data: "BraveSoftware\\Brave-Browser\\User Data", exe: ["BraveSoftware\\Brave-Browser\\Application\\brave.exe"] },
      };
      candidates.push(path.join(local, rel[browser].data));
      for (const root of [local, ...programs]) for (const exe of rel[browser].exe) candidates.push(path.join(root, exe));
    } else if (platform === "darwin") {
      const apps: Record<BrowserId, string> = { chrome: "Google Chrome.app", edge: "Microsoft Edge.app", chromium: "Chromium.app", brave: "Brave Browser.app" };
      candidates.push(path.join("/Applications", apps[browser]), path.join(options.homeDir, "Applications", apps[browser]));
      candidates.push(path.join(options.homeDir, MAC_DIRS[browser], "Local State"));
    } else {
      const bins: Record<BrowserId, string[]> = {
        chrome: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"],
        edge: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/opt/microsoft/msedge/msedge"],
        chromium: ["/usr/bin/chromium", "/usr/bin/chromium-browser"],
        brave: ["/usr/bin/brave-browser", "/usr/bin/brave", "/opt/brave.com/brave/brave"],
      };
      candidates.push(...bins[browser], path.join(options.homeDir, LINUX_DIRS[browser], "Local State"));
    }
    return candidates.some((candidate) => fs.exists(candidate));
  }

  /* ----- 来源：数据库 + 状态文件 ----- */

  function readStatusFiles(): Map<string, HostStatusFile> {
    const out = new Map<string, HostStatusFile>();
    for (const name of fs.list(hostDir())) {
      if (!name.endsWith(".status")) continue;
      const source = name.slice(0, -".status".length);
      if (!/^[A-Za-z0-9-]{1,80}$/.test(source)) continue;
      const status = parseHostStatus(parseJsonObject(fs.readText(path.join(hostDir(), name))));
      if (status) out.set(source, status);
    }
    return out;
  }

  /** 旧版宿主只写一个 <数据目录>/browser-host.status（所有浏览器互相覆盖），过渡期按里面的 source 认领 */
  function readLegacyStatus(): { source: string; status: HostStatusFile } | null {
    const raw = parseJsonObject(fs.readText(path.join(options.dataDir(), "browser-host.status")));
    const source = str(raw?.source, 80);
    const status = parseHostStatus(raw);
    return source && status ? { source, status } : null;
  }

  async function readSources(): Promise<{ rows: BrowserSourceRow[]; error: string | null }> {
    if (!options.dataQuery) return { rows: [], error: null };
    try {
      const value = await options.dataQuery("browser_sources", {});
      const rows = Array.isArray(value) ? value.map(parseSourceRow).filter((row): row is BrowserSourceRow => row !== null) : [];
      return { rows, error: null };
    } catch (error) {
      return { rows: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  function mergeSources(rows: BrowserSourceRow[], files: Map<string, HostStatusFile>): SourceStatus[] {
    const legacy = readLegacyStatus();
    if (legacy && !files.has(legacy.source)) files.set(legacy.source, legacy.status);
    const ids = new Set([...rows.map((row) => row.source), ...files.keys()]);
    const at = now();
    const out: SourceStatus[] = [];
    for (const source of ids) {
      const row = rows.find((candidate) => candidate.source === source) ?? null;
      const file = files.get(source) ?? null;
      // 两路信号取较新的那个：数据库（最近一行的 received_at、是不是 disconnect）和宿主状态文件（connected、更新时间）。
      // 暂停或关闭接收时宿主不写行，只更新状态文件；宿主被强行结束时状态文件停在 connected=true，看进程还在不在。
      const dbAt = row?.lastReceivedAt ?? null;
      const fileAt = file?.updatedAt ?? null;
      const fileNewer = fileAt !== null && (dbAt === null || fileAt >= dbAt);
      const hostGone = file !== null && file.connected === true && file.pid !== null && !pidAlive(file.pid);
      const live = hostGone ? false
        : fileNewer ? file!.connected === true && at - fileAt! < LIVE_WINDOW_MS
          : dbAt !== null && row?.lastKind !== "disconnect" && at - dbAt < LIVE_WINDOW_MS;
      const pick = <T>(fromFile: T | null | undefined, fromRow: T | null | undefined): T | null =>
        (fileNewer ? fromFile ?? fromRow : fromRow ?? fromFile) ?? null;
      const browser = pick(file?.browser, row?.browser);
      const extensionVersion = pick(file?.extensionVersion, row?.extensionVersion);
      out.push({
        source,
        browser,
        browserVersion: pick(file?.browserVersion, row?.browserVersion),
        extensionVersion,
        incognitoAllowed: pick(file?.incognitoAllowed, row?.incognitoAllowed),
        lastReceivedAt: dbAt,
        lastKind: row?.lastKind ?? null,
        rows: row?.rows ?? 0,
        pid: file?.pid ?? null,
        connected: file?.connected ?? null,
        updatedAt: fileAt,
        lastEventAt: file?.lastEventAt ?? null,
        written: file?.written ?? null,
        // 状态文件比最近一行旧时，它说的「已暂停」可能已经过时（恢复后宿主每 10 秒才重写一次状态）
        paused: file?.paused === true ? fileNewer : file?.paused ?? null,
        reason: file?.reason ?? null,
        guardOnly: file?.guardOnly ?? false,
        error: file?.error ?? null,
        errorCode: file?.errorCode ?? null,
        errorAt: file?.errorAt ?? null,
        skippedMessages: file?.skippedMessages ?? 0,
        skippedAt: file?.skippedAt ?? null,
        revocable: file?.revocable ?? false,
        revoked: file?.revoked ?? false,
        live,
        outdated: extensionVersion !== null && compareVersions(extensionVersion, MIN_EXTENSION_VERSION) < 0,
        hidden: source.startsWith("anon-") || browser === null,
        hasStatusFile: file !== null,
      });
    }
    return out.sort((a, b) => Math.max(b.lastReceivedAt ?? 0, b.updatedAt ?? 0) - Math.max(a.lastReceivedAt ?? 0, a.updatedAt ?? 0));
  }

  function readGuard(): GuardStatus {
    const raw = parseJsonObject(fs.readText(path.join(options.dataDir(), "browser-guard.status")));
    const updatedAt = num(raw?.updatedAt);
    return {
      present: raw !== null,
      failed: raw?.failed === true,
      error: str(raw?.error, 1000),
      lastEventAt: num(raw?.lastEventAt),
      live: raw?.live === true,
      updatedAt,
      stale: updatedAt === null || now() - updatedAt > GUARD_STALE_MS,
    };
  }

  /* ----- 汇总 ----- */

  /** 有在记网页的来源 → 已连接；在录制的来源都只写截图保护要用的行 → guard_only；在线的都暂停了 → 已暂停 */
  function browserState(registered: boolean, sources: SourceStatus[]): BrowserState {
    const visible = sources.filter((source) => !source.hidden);
    const recording = visible.filter((source) => source.live && source.paused !== true);
    if (recording.some((source) => !source.guardOnly)) return "connected";
    if (recording.length > 0) return "guard_only";
    if (visible.some((source) => source.live)) return "paused";
    if (registered && visible.length > 0) return "disconnected";
    return "not_set_up";
  }

  function diagnose(status: Omit<BrowserStatus, "diagnosis">): Diagnosis | null {
    const visible = status.sources.filter((source) => !source.hidden);
    const hostError = visible.some((source) => source.error);
    if (status.state === "connected" || status.state === "guard_only" || status.state === "paused") return hostError ? "host_error" : null;
    if (!status.registration.value) return "not_registered";
    if (!status.registration.ours) return "foreign_registration";
    const hard = status.manifestProblems.filter((problem) => HARD_PROBLEMS.has(problem) && problem !== "origins_missing");
    if (hard.length > 0) return "broken";
    if (status.manifestProblems.includes("origins_missing")) return "forbidden";
    if (hostError) return "host_error";
    return visible.length === 0 ? "never_connected" : "went_quiet";
  }

  async function status(forceRegistry = false): Promise<IntegrationStatus> {
    return (await collect(forceRegistry)).result;
  }

  async function collect(forceRegistry: boolean): Promise<{ result: IntegrationStatus; merged: SourceStatus[] }> {
    const [snapshot, sources] = await Promise.all([readOwnRegistrations(forceRegistry), readSources()]);
    const own = snapshot.own;
    // 别的途径（开发脚本、旧版本）重新注册过的品牌不该再被断开标记拦着
    narrowRevocationTo(snapshot);
    const merged = mergeSources(sources.rows, readStatusFiles());
    const browsers: BrowserStatus[] = BROWSER_IDS.map((id) => {
      const registration = resolveRegistration(id, own);
      const registered = registration.ours;
      const manifest = registered ? checkManifest(platform === "win32" ? manifestPath() : registration.value!) : null;
      const manifestProblems = manifest?.problems ?? [];
      const browserSources = merged.filter((source) => source.browser === id && !source.hidden);
      const base = {
        id,
        installed: installed(id),
        registered,
        ownRegistration: isOurs(own[id].value),
        unregisterKeys: unregisterKeysFor(id, own),
        registerAlso: registerAlsoFor(id, own),
        manifestOk: registered && !manifestProblems.some((problem) => HARD_PROBLEMS.has(problem)),
        manifestProblems,
        registration,
        sources: browserSources,
        state: browserState(registered, browserSources),
      };
      return { ...base, diagnosis: diagnose(base) };
    });
    const known = new Set<string>(BROWSER_IDS);
    const current = plan();
    const result: IntegrationStatus = {
      browsers,
      otherSources: merged.filter((source) => !source.hidden && !known.has(source.browser ?? "")),
      otherVia,
      guard: readGuard(),
      extensionId: DEV_EXTENSION_ID,
      storeExtensionIds: STORE_EXTENSION_IDS,
      devMode: options.devMode,
      platform,
      manifestPath: current.manifestPath,
      launcherPath: current.launcherPath,
      sourcesError: sources.error,
      checkedAt: now(),
      // 只在开发版、而且文件夹真的在（有 manifest.json）时给：发行版的扩展从商店装，不让用户去选随包的文件
      extensionDir: options.devMode && options.extensionDir && fs.exists(path.join(options.extensionDir, "manifest.json"))
        ? options.extensionDir
        : null,
    };
    return { result, merged };
  }

  /* ----- 写入 ----- */

  function writeHostFiles(): ReturnType<typeof plan> {
    const current = plan();
    if (!current.launcherText && !same(current.launcherPath, options.runtime.bundledLauncher ?? "")) {
      throw new Error(options.runtime.kind === "dev" ? "找不到 Node.js 24+，无法生成浏览器助手的启动器" : "安装包里缺少浏览器助手的启动器");
    }
    if (!fs.exists(options.runtime.hostScript)) throw new Error("没有找到浏览器助手（browser/host.js）");
    if (current.launcherText) fs.writeText(current.launcherPath, current.launcherText, true);
    fs.writeText(current.manifestPath, current.manifestText);
    return current;
  }

  async function register(browsers?: readonly BrowserId[]): Promise<IntegrationStatus> {
    // macOS / Linux 默认只注册装了的浏览器：注册会建 ~/.config/<浏览器>/ 目录，不能凭空造出没装的浏览器的配置目录
    const targets = browsers ?? (platform === "win32" ? BROWSER_IDS : BROWSER_IDS.filter(installed));
    const current = writeHostFiles();
    const errors: { browser: BrowserId; error: string }[] = [];
    for (const browser of targets) {
      if (platform === "win32") {
        const error = await registry.write(`${WINDOWS_KEYS[browser]}\\${HOST_NAME}`, current.manifestPath);
        if (error) errors.push({ browser, error });
      } else {
        try {
          fs.writeText(posixManifestFor(browser), current.manifestText);
        } catch (error) {
          errors.push({ browser, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    registryCache = null;
    // 重新注册上的品牌从断开标记里去掉（「立即连接」之后宿主不再一启动就退出）
    narrowRevocationTo(await readOwnRegistrations(true));
    const result = await status();
    if (errors.length > 0) result.errors = errors;
    return result;
  }

  async function unregister(browsers?: readonly BrowserId[], unregisterOptions: { fallback?: boolean } = {}): Promise<IntegrationStatus> {
    const { own } = await readOwnRegistrations(true);
    // 断开前的注册表不留在缓存里：断开期间进来的轮询自己重读（它能不能收窄标记另有 markerBefore 把关）
    registryCache = null;
    const requested = browsers ?? BROWSER_IDS;
    // 设置页断开单个浏览器时带 fallback：按刚读的注册表把它会退回去读的键一起删（确认里已经列出会一起断开的浏览器），
    // 不然断开 Edge 后它照样读 Chromium / Chrome 的键连上，按钮等于没按（#7 #10）
    const targets = unregisterOptions.fallback
      ? [...new Set(requested.flatMap((browser) => [browser, ...unregisterKeysFor(browser, own)]))]
      : requested;
    const errors: { browser: BrowserId; error: string }[] = [];
    for (const browser of targets) {
      // 只删指向本应用的注册：别的数据目录（开发测试）或别的程序的同名注册不动
      if (!isOurs(own[browser].value)) continue;
      if (platform === "win32") {
        const error = await registry.remove(`${WINDOWS_KEYS[browser]}\\${HOST_NAME}`);
        if (error) errors.push({ browser, error });
      } else {
        fs.remove(posixManifestFor(browser));
      }
    }
    registryCache = null;
    const { own: after } = await readOwnRegistrations(true);
    if (!BROWSER_IDS.some((browser) => isOurs(after[browser].value))) {
      // 一个都不剩了：删掉生成的清单和启动器。状态文件（<source>.status）留着，宿主进程可能还在写
      fs.remove(manifestPath());
      fs.remove(dataDirLauncher());
    }
    // 删注册拦不住已经连着的宿主：写断开标记让它们自己停下，并等它们确认，返回的状态里就不再是「已连接」；
    // 「全部断开」勾了清除记录时，界面在这之后才删，宿主收尾写的行不会留下（复审 settings#1）
    const revocation = revocationFor(registeredNow(after), otherVia, now());
    writeRevocation(revocation);
    if (revocation) await awaitRevokedHosts(revocation);
    const result = await status(true);
    if (errors.length > 0) result.errors = errors;
    return result;
  }

  async function repair(): Promise<{ repaired: BrowserId[] }> {
    const { own } = await readOwnRegistrations(true);
    const mine = BROWSER_IDS.filter((browser) => isOurs(own[browser].value));
    if (mine.length === 0) return { repaired: [] };
    const current = plan();
    const files = platform === "win32" ? [manifestPath()] : mine.map(posixManifestFor);
    const needs = files.some((file) => {
      const { problems } = checkManifest(file);
      if (problems.some((problem) => HARD_PROBLEMS.has(problem))) return true;
      if (options.runtime.kind !== "packaged") return false;
      // 发行版：清单或启动器和现在会写的不一样（换了安装位置、更新改了路径、商店 id 变了）就重写；
      // 开发版只修真正坏掉的，不覆盖开发者用 --node 等参数手动注册的启动器
      if (fs.readText(file) !== current.manifestText) return true;
      return current.launcherText !== null && fs.readText(current.launcherPath) !== current.launcherText;
    });
    if (!needs) return { repaired: [] };
    if (!current.launcherText && !same(current.launcherPath, options.runtime.bundledLauncher ?? "")) return { repaired: [] };
    if (!fs.exists(options.runtime.hostScript)) return { repaired: [] };
    writeHostFiles();
    if (platform !== "win32") for (const browser of mine) fs.writeText(posixManifestFor(browser), current.manifestText);
    registryCache = null;
    return { repaired: mine };
  }

  /* ----- 诊断：可以直接复制给支持人员，不含网址、标题、来源 uuid 全文 ----- */

  async function diagnostics(): Promise<string> {
    const { result, merged } = await collect(true);
    const lines: string[] = [];
    const home = options.homeDir;
    const tidy = (value: string | null | undefined): string => {
      if (!value) return "-";
      return home && value.toLowerCase().startsWith(home.toLowerCase()) ? `~${value.slice(home.length)}` : value;
    };
    const when = (value: number | null) => {
      if (value === null) return "-";
      const ago = Math.round((now() - value) / 1000);
      return `${new Date(value).toISOString()} (${ago < 120 ? `${ago}s` : ago < 7200 ? `${Math.round(ago / 60)}m` : `${Math.round(ago / 3600)}h`} ago)`;
    };
    const info = options.appInfo ?? {};
    lines.push("ScreenMemo browser integration diagnostics");
    lines.push(`generated: ${new Date(now()).toISOString()}`);
    lines.push(`app: ${info.version ?? "?"} (${options.devMode ? "dev" : "packaged"}), electron ${info.electron ?? "-"}, node ${info.node ?? "-"}`);
    lines.push(`os: ${platform} ${info.os ?? ""} ${info.arch ?? ""}`.trimEnd());
    lines.push(`data dir: ${tidy(options.dataDir())}${options.customDataDir() ? " (SCREENMEMO_DATA_DIR)" : ""}`);
    lines.push(`host name: ${HOST_NAME}`);
    lines.push(`allowed origins: ${plan().allowedOrigins.join(" ")}`);
    lines.push(`manifest: ${tidy(result.manifestPath)} ${fs.exists(result.manifestPath) ? "[present]" : "[missing]"}`);
    const runtime = options.runtime;
    lines.push(`launcher: ${tidy(result.launcherPath)} ${fs.exists(result.launcherPath) ? "[present]" : "[missing]"}`);
    lines.push(`host script: ${tidy(runtime.hostScript)} ${fs.exists(runtime.hostScript) ? "[present]" : "[missing]"}`);
    lines.push(`node: ${tidy(runtime.nodePath)}${runtime.nodePath ? (fs.exists(runtime.nodePath) ? " [present]" : " [missing]") : " [not found]"}`);
    if (options.readSettings) {
      try {
        const settings = options.readSettings();
        const shown = Object.entries(settings).map(([key, value]) => `${key}=${Array.isArray(value) ? `${value.length} rule(s)` : String(value)}`);
        lines.push(`settings: ${shown.join(" ")}`);
      } catch (error) {
        lines.push(`settings: unreadable (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const guard = result.guard;
    lines.push(guard.present
      ? `engine guard: failed=${guard.failed} live=${guard.live} lastEventAt=${when(guard.lastEventAt)} updatedAt=${when(guard.updatedAt)}${guard.stale ? " [stale: engine not running?]" : ""}${guard.error ? ` error=${guard.error}` : ""}`
      : "engine guard: no browser-guard.status");
    if (result.sourcesError) lines.push(`browser_sources: unavailable (${result.sourcesError})`);
    const revocation = readRevocation();
    lines.push(revocation
      ? `disconnected in settings: ${revocation.all ? "all browsers" : [...revocation.brands, ...(revocation.others ? ["other brands"] : [])].join(", ")} (${when(revocation.at)})`
      : "disconnected in settings: none");
    lines.push("");

    let index = 0;
    const describeSource = (source: SourceStatus) => {
      index += 1;
      const parts = [
        `  source #${index} (${source.source.slice(0, 8)}…)`,
        `browser=${source.browser ?? "-"} ${source.browserVersion ?? ""}`.trimEnd(),
        `extension=${source.extensionVersion ?? "-"}${source.outdated ? " [outdated]" : ""}`,
        `incognitoAllowed=${source.incognitoAllowed ?? "-"}`,
        `live=${source.live}`,
        `lastReceived=${when(source.lastReceivedAt)} kind=${source.lastKind ?? "-"} rows=${source.rows}`,
      ];
      if (source.hasStatusFile) {
        parts.push(`host: pid=${source.pid ?? "-"}${source.pid !== null ? (pidAlive(source.pid) ? " (running)" : " (exited)") : ""} connected=${source.connected ?? "-"} paused=${source.paused ?? "-"} reason=${source.reason ?? "-"}${source.guardOnly ? " guardOnly=true (no URLs / titles / searches stored)" : ""} written=${source.written ?? "-"} updated=${when(source.updatedAt)}${source.revoked ? " [disconnected in settings]" : ""}${source.revocable ? "" : " [host predates revocation]"}`);
        if (source.error) parts.push(`host error: ${source.errorCode ? `[${source.errorCode}] ` : ""}${source.error}`);
        if (source.skippedMessages > 0) parts.push(`skipped messages: ${source.skippedMessages} (last ${when(source.skippedAt)})`);
      }
      lines.push(parts.join("\n    "));
    };
    for (const browser of result.browsers) {
      const reg = browser.registration;
      lines.push(`[${browser.id}] installed=${browser.installed ? "yes" : "no"} state=${browser.state} diagnosis=${browser.diagnosis ?? "ok"}`);
      if (platform === "win32") {
        lines.push(reg.value
          ? `  registry: ${reg.location} = ${tidy(reg.value)}${reg.via && reg.via !== browser.id ? ` (fallback via ${reg.via} key)` : ""}${reg.ours ? "" : " [not this app's manifest]"}`
          : `  registry: ${reg.location}: registry entry not visible${reg.detail ? ` (${reg.detail.replace(/\s+/g, " ").slice(0, 200)})` : ""}`);
      } else {
        lines.push(`  manifest: ${tidy(reg.location)} ${reg.value ? (reg.ours ? "[ours]" : "[foreign]") : "[missing]"}`);
      }
      if (browser.manifestProblems.length > 0) lines.push(`  manifest problems: ${browser.manifestProblems.join(", ")}`);
      if (browser.sources.length === 0) lines.push("  sources: none");
      for (const source of browser.sources) describeSource(source);
    }
    if (result.otherSources.length > 0) {
      lines.push("[other browsers]");
      for (const source of result.otherSources) describeSource(source);
    }
    // 隐藏来源（anon- / 没有品牌）只出现在诊断里
    const hidden = merged.filter((source) => source.hidden);
    if (hidden.length > 0) {
      lines.push("[hidden sources: anon- or unknown browser]");
      for (const source of hidden) describeSource(source);
    }

    if (options.dataQuery) {
      try {
        const stats = await options.dataQuery("browser_events_stats", {}) as Record<string, unknown> | null;
        if (stats && typeof stats === "object") {
          lines.push("");
          lines.push(`events: count=${num(stats.count) ?? "-"} earliest=${when(num(stats.earliest))} latest=${when(num(stats.latest))}`);
          const byKind = stats.byKind;
          if (byKind && typeof byKind === "object" && !Array.isArray(byKind)) {
            const kinds = Object.entries(byKind as Record<string, unknown>).filter(([, value]) => typeof value === "number") as [string, number][];
            lines.push(`events by kind: ${kinds.map(([kind, count]) => `${kind}=${count}`).join(" ") || "-"}`);
            const counts = Object.fromEntries(kinds);
            if ((counts.checkpoint ?? 0) >= 12 && !counts.navigation && !counts.tab_updated) {
              lines.push("  note: navigation events missing (only checkpoints / focus changes recorded)");
            }
          }
        }
      } catch (error) {
        lines.push(`events: unavailable (${error instanceof Error ? error.message : String(error)})`);
      }
    }

    lines.push("");
    lines.push("notes:");
    if (platform === "win32") {
      lines.push("- Edge falls back to the Chromium and Chrome registry keys when its own key is missing.");
      lines.push("- If a key is registered but the browser never connects: processes started from an MSIX-packaged app have their HKCU writes virtualized, so the browser cannot see the entry. The installed ScreenMemo app is not MSIX-packaged.");
    }
    lines.push("- 'forbidden' in the extension popup means the manifest's allowed_origins does not list that extension id.");
    return lines.join("\n");
  }

  const commands: CommandMap = {
    browser_integration_status: () => status(),
    browser_register: (args) => register(parseBrowserList(args?.browsers)),
    browser_unregister: (args) => unregister(parseBrowserList(args?.browsers), { fallback: args?.fallback === true }),
    browser_diagnostics: () => diagnostics(),
  };

  return { status: () => status(), register, unregister, repair, diagnostics, commands, plan };
}
