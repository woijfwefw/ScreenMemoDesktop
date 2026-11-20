import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { dataDir as defaultDataDir } from "./shared/paths.js";

/*
 * 登录项（登录系统时以 `ScreenMemoDesktop --background` 拉起一次性启动器，见 login-launch.ts）。
 *
 * config.json 的 open_at_login 是「用户想要的状态」，操作系统里的注册是「真实状态」；sync() 把后者对齐到前者：
 * - 想要开、没注册：注册。
 * - 想要开、注册着但路径或参数不对（换了安装位置）：改写，enabled 沿用系统里现有的值。
 * - 用户在 Windows「启动应用」/ 任务管理器里关掉了（StartupApproved），或 macOS 要求批准：尊重，绝不重新打开。
 *   Electron 的 enabled 缺省是 true，会改写 StartupApproved，所以每次写都显式带上 enabled。
 * - 想要关、还注册着：注销（按值名删，旧路径的也一起删掉）。
 * dev 版（!app.isPackaged）从不调用 setLoginItemSettings，否则会把 node_modules 里的 electron.exe 写进 Run 键。
 *
 * 不 import electron：Electron 的 app.getLoginItemSettings / setLoginItemSettings 通过 LoginItemPort 注入，测试用假实现。
 */

/* ---------------- macOS 注册时的「正在注册」标记 ----------------
   SMAppService register() 之后，launchd 会按 plist 的 RunAtLoad 立刻拉起一次 `ScreenMemoDesktop --background`。
   那不是「登录」，不该开始录制（用户可能正停着录制）。注册前在数据目录写下标记（内容是毫秒时间戳），
   启动器（login-launch.ts）看到 15 秒内的标记就直接退出，看到过期的就删掉。
   剩下的差异：用户之后在「系统设置 › 通用 › 登录项」里批准时，launchd 也会立刻拉起一次，那时离注册早已超过 15 秒——
   - 完整应用开着、引擎在跑：启动器发现引擎已在运行（engine.pid 活着 + 心跳新鲜且还在往前走，通常要等一个采集间隔），
     直接退出；
   - 完整应用开着、但用户停了录制：启动器会拉起引擎、开始录制。启动器不拿单实例锁，认不出完整应用开着
     （拿锁会让完整应用收到 second-instance、弹出窗口）。录制图标会出现在菜单栏，用户可以从那里停止；
   - 完整应用没开：和登录时一样，按设置在后台开始录制。 */

/** <数据目录>/login-item.registering */
export const LOGIN_ITEM_REGISTERING_FILE = "login-item.registering";
/** 标记的有效期：register() 之后 launchd 立刻拉起的那一次落在这段时间里 */
export const LOGIN_ITEM_REGISTERING_MS = 15_000;

/** 注册前调用：写下当前时间。写不了不影响注册（最坏是这一次被立刻拉起时开始录制） */
export function markLoginItemRegistering(directory: string, now = Date.now()): void {
  try { writeFileSync(join(directory, LOGIN_ITEM_REGISTERING_FILE), String(now)); } catch { /* 见上 */ }
}

/**
 * 启动器调用：标记写下不到 15 秒返回 true（留着它，15 秒内再被拉起也一样跳过）；过期的删掉，返回 false。
 * 内容读不出数字（正好在写）就用文件修改时间；墙钟被往回拨、标记显得来自「未来」也按同一个 15 秒窗口算。
 */
export function loginItemRegisteringRecently(directory: string, now = Date.now()): boolean {
  const path = join(directory, LOGIN_ITEM_REGISTERING_FILE);
  let at: number;
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    at = Number.isSafeInteger(value) && value > 0 ? value : statSync(path).mtimeMs;
  } catch {
    return false;
  }
  if (Math.abs(now - at) <= LOGIN_ITEM_REGISTERING_MS) return true;
  try { rmSync(path, { force: true }); } catch { /* 删不掉下次再删 */ }
  return false;
}

/** Windows Run 键的值名。固定写死（不用 AppUserModelId），卸载宏（build/installer.nsh）按这个名字删 */
export const LOGIN_ITEM_NAME = "ScreenMemoDesktop";
export const LOGIN_ITEM_ARGS: readonly string[] = ["--background"];
/** macOS SMAppService 的 agent 的 launchd Label（plist 里的 Label 键） */
export const MAC_LOGIN_SERVICE = "com.fqyw.screenmemo.desktop.login";
/**
 * 传给 Electron 的 serviceName：.app/Contents/Library/LaunchAgents/ 下 plist 的文件名，要带 .plist。
 * Electron 原样交给 [SMAppService agentServiceWithPlistName:]，不会自己补扩展名；不带的话找不到 plist，
 * register 失败、status 一直是 not-found。打包时放进去的文件名必须和这个一致。
 */
export const MAC_LOGIN_PLIST = `${MAC_LOGIN_SERVICE}.plist`;

/**
 * 我们自己生成的失败原因（LoginItemState.reason / openSystemSettings 抛出的错误）用稳定的代码，
 * 由渲染进程按界面语言翻译；系统抛出的原始错误信息照旧透传（不在这张表里的 reason 原样显示）。
 */
export const LOGIN_ITEM_REASON = {
  /** Windows：写了 Run 键，再读却找不到我们的条目（多半被组策略 / 安全软件拦掉） */
  notVisibleAfterRegister: "not-visible-after-register",
  /** macOS：注册之后 SMAppService 仍报 notFound（包里没有对应的 LaunchAgents plist，或签名不对） */
  notFoundAfterRegister: "not-found-after-register",
  /** 这个系统没有可打开的登录项设置页 */
  noSystemSettings: "no-system-settings",
} as const;

export type LoginItemStatus =
  | "ok"
  | "off"
  | "disabled-by-system"
  | "requires-approval"
  | "not-found"
  | "dev"
  | "unsupported"
  | "error";

/** engine_settings.loginItem：系统里的真实状态（界面结合 openAtLogin 决定怎么显示） */
export interface LoginItemState {
  /** 这个平台有登录项（Windows / macOS） */
  supported: boolean;
  /** 系统里有我们的登录项（不论是否被用户在系统里关掉） */
  registered: boolean;
  /** 系统是否允许它在登录时运行：Windows 的启动应用开关、macOS 的登录项批准；没注册或不知道时为 null */
  approvedBySystem: boolean | null;
  status: LoginItemStatus;
  /** 失败原因：LOGIN_ITEM_REASON 里的代码（界面翻译），或系统抛出的原始错误信息（原样显示） */
  reason?: string;
}

export interface LoginItemQuery {
  path?: string;
  args?: string[];
  type?: "agentService";
  serviceName?: string;
}

export interface LoginItemLaunchEntry {
  name: string;
  path: string;
  /** 真实 Electron 只给非开关参数（见 plainArgs） */
  args: string[];
  scope?: string;
  enabled: boolean;
}

export interface LoginItemSnapshot {
  openAtLogin: boolean;
  /** macOS：not-registered / enabled / requires-approval / not-found */
  status?: string;
  /** Windows：Run 键里程序路径和查询的 path 相同的条目 */
  launchItems?: LoginItemLaunchEntry[];
}

export interface LoginItemWrite {
  openAtLogin: boolean;
  path?: string;
  args?: string[];
  name?: string;
  enabled?: boolean;
  type?: "agentService";
  serviceName?: string;
}

/** app.getLoginItemSettings / app.setLoginItemSettings 的形状 */
export interface LoginItemPort {
  get(query: LoginItemQuery): LoginItemSnapshot;
  set(settings: LoginItemWrite): void;
}

export interface LoginItemOptions {
  platform: NodeJS.Platform;
  /** app.isPackaged；dev 版从不注册（除非 fake） */
  isPackaged: boolean;
  /** 登录项要拉起的程序：process.execPath */
  execPath: string;
  port: LoginItemPort;
  /** port 是只记日志的假实现（SCREENMEMO_LOGIN_ITEM_DEV=1）：dev 版也走完整流程 */
  fake?: boolean;
  /**
   * 上一次注册写进系统的程序路径（Windows）。Electron 只按程序路径查 Run 键，
   * 换了安装位置后用当前路径查不到旧条目；记下旧路径才能读到它的 enabled、沿用下去。
   */
  memory?: { read(): string | null; write(path: string | null): void };
  /** 打开系统的登录项设置（shell.openExternal） */
  openExternal?: (url: string) => Promise<void> | void;
  /** macOS 注册前写「正在注册」标记的数据目录；缺省 shared/paths 的 dataDir()（启动器读的也是它） */
  dataDir?: () => string;
}

export interface LoginItemController {
  /** 只读系统里的状态，不改任何东西 */
  state(): LoginItemState;
  /** 把系统里的注册对齐到 desired，返回对齐后的状态；失败时 status 为 error、reason 是原因 */
  sync(desired: boolean): LoginItemState;
  /** Windows「设置 › 应用 › 启动」；macOS「系统设置 › 通用 › 登录项」 */
  openSystemSettings(): Promise<void>;
}

/** 系统里登录项设置页的地址；没有的平台返回 null */
export function loginItemSettingsUrl(platform: NodeJS.Platform): string | null {
  if (platform === "win32") return "ms-settings:startupapps";
  if (platform === "darwin") return "x-apple.systempreferences:com.apple.LoginItems-Settings.extension";
  return null;
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

function samePath(platform: NodeJS.Platform, a: string, b: string): boolean {
  if (platform === "win32") return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  return posix.resolve(a) === posix.resolve(b);
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

const SWITCH_PREFIXES = ["--", "-", "/"];

/**
 * Windows 上 Electron 读回的 launchItems[].args 是 base::CommandLine::GetArgs()：只有「不是开关」的参数。
 * Chromium 把 --x、-x、/x 都当开关（单独一个 "--" 之后的才全算普通参数），所以写进去的
 * `"…\ScreenMemoDesktop.exe" --background` 读回来 args 是 []。比对前两边都按这个规则过滤，
 * 不管端口给的是原始参数还是 GetArgs() 的结果都能对上。
 * 代价：只差开关的两个条目（比如被人手改掉了 --background）区分不出来；我们总是按固定值名、带 --background 写，
 * 为这种手改每次启动都起 reg.exe 读原始值不划算。
 */
export function plainArgs(args: readonly string[]): string[] {
  const plain: string[] = [];
  let parseSwitches = true;
  for (const arg of args) {
    if (parseSwitches && arg === "--") { parseSwitches = false; continue; }
    if (parseSwitches && SWITCH_PREFIXES.some((prefix) => arg.startsWith(prefix) && arg.length > prefix.length)) continue;
    plain.push(arg);
  }
  return plain;
}

const EXPECTED_PLAIN_ARGS = plainArgs(LOGIN_ITEM_ARGS);

export function createLoginItem(options: LoginItemOptions): LoginItemController {
  const { platform, port } = options;
  const supported = platform === "win32" || platform === "darwin";
  const dev = !options.isPackaged && !options.fake;

  const fixed = (status: LoginItemStatus, reason?: string): LoginItemState => ({
    supported, registered: false, approvedBySystem: null, status, ...(reason ? { reason } : {}),
  });

  async function openSystemSettings(): Promise<void> {
    const url = loginItemSettingsUrl(platform);
    if (!url || !options.openExternal) throw new Error(LOGIN_ITEM_REASON.noSystemSettings);
    await options.openExternal(url);
  }

  if (!supported) return { state: () => fixed("unsupported"), sync: () => fixed("unsupported"), openSystemSettings };
  // dev 版：只报告，绝不读写系统的登录项
  if (dev) return { state: () => fixed("dev"), sync: () => fixed("dev"), openSystemSettings };

  /* ---------------- Windows：HKCU\…\Run\ScreenMemoDesktop ---------------- */

  const ours = (entry: LoginItemLaunchEntry): boolean =>
    entry.name.toLowerCase() === LOGIN_ITEM_NAME.toLowerCase() && entry.scope !== "machine";

  /**
   * exact：程序路径和（非开关的）参数都对；stale：值名是我们的，但路径或参数是旧的。
   * 参数只能比非开关部分，见 plainArgs：Electron 读回来的 args 不含 --background。
   */
  function inspectWindows(): { exact: LoginItemLaunchEntry | null; stale: LoginItemLaunchEntry | null } {
    const current = (port.get({ path: options.execPath, args: [...LOGIN_ITEM_ARGS] }).launchItems ?? []).filter(ours);
    const exact = current.find((entry) => sameArgs(plainArgs(entry.args), EXPECTED_PLAIN_ARGS)) ?? null;
    if (exact) return { exact, stale: null };
    if (current.length) return { exact: null, stale: current[0] };
    const previous = options.memory?.read() ?? null;
    if (previous && !samePath(platform, previous, options.execPath)) {
      const old = (port.get({ path: previous, args: [...LOGIN_ITEM_ARGS] }).launchItems ?? []).find(ours) ?? null;
      return { exact: null, stale: old };
    }
    return { exact: null, stale: null };
  }

  function windowsState(entry: LoginItemLaunchEntry | null): LoginItemState {
    if (!entry) return fixed("off");
    return {
      supported, registered: true, approvedBySystem: entry.enabled,
      status: entry.enabled ? "ok" : "disabled-by-system",
    };
  }

  function writeWindows(openAtLogin: boolean, enabled?: boolean): void {
    port.set({
      openAtLogin,
      path: options.execPath,
      args: [...LOGIN_ITEM_ARGS],
      name: LOGIN_ITEM_NAME,
      ...(openAtLogin ? { enabled } : {}),
    });
  }

  /** 记下的「上次注册的程序路径」只在变了时才写（写的是 config.json，每次启动都对齐一次，不能每次都重写） */
  function remember(path: string | null): void {
    if (options.memory && options.memory.read() !== path) options.memory.write(path);
  }

  function syncWindows(desired: boolean): LoginItemState {
    const found = inspectWindows();
    if (desired) {
      if (found.exact) {
        remember(options.execPath);
        return windowsState(found.exact);
      }
      // 新注册时允许；改写旧条目时沿用它在系统里的开关（用户在任务管理器里关掉的保持关掉）
      writeWindows(true, found.stale ? found.stale.enabled : true);
      remember(options.execPath);
      const after = inspectWindows();
      if (!after.exact) return { ...fixed("error"), reason: LOGIN_ITEM_REASON.notVisibleAfterRegister };
      return windowsState(after.exact);
    }
    if (found.exact || found.stale) {
      writeWindows(false);
      remember(null);
    }
    const after = inspectWindows();
    return windowsState(after.exact ?? after.stale);
  }

  /* ---------------- macOS：SMAppService agent ---------------- */

  const macQuery = (): LoginItemQuery => ({ type: "agentService", serviceName: MAC_LOGIN_PLIST });

  /**
   * 这个进程里注册过、注册之后 SMAppService 仍报 notFound。
   * 从没注册过的 agent 的 status 本来就是 notFound（系统还不知道它，不是出错），只有注册之后还是 notFound 才算失败。
   */
  let macRegisterFailed = false;

  function macState(status: string | undefined): LoginItemState {
    switch (status) {
      case "enabled": return { supported, registered: true, approvedBySystem: true, status: "ok" };
      case "requires-approval": return { supported, registered: true, approvedBySystem: false, status: "requires-approval" };
      case "not-found":
        return macRegisterFailed ? fixed("not-found", LOGIN_ITEM_REASON.notFoundAfterRegister) : fixed("off");
      default: return fixed("off");
    }
  }

  function syncMac(desired: boolean): LoginItemState {
    const status = port.get(macQuery()).status;
    if (desired) {
      // requires-approval：用户在「登录项」里关掉了，或还没批准——不再重复注册（会反复弹「已添加后台项目」）
      if (status === "enabled" || status === "requires-approval") {
        macRegisterFailed = false;
        return macState(status);
      }
      // not-registered / not-found（从没注册过）：注册，再按注册之后的状态报告。
      // register() 会让 launchd 立刻拉起一次启动器：先写标记，那一次不开始录制（见文件开头）
      markLoginItemRegistering((options.dataDir ?? defaultDataDir)());
      port.set({ openAtLogin: true, ...macQuery() });
      const after = port.get(macQuery()).status;
      macRegisterFailed = after === "not-found";
      return macState(after);
    }
    macRegisterFailed = false;
    if (status === "enabled" || status === "requires-approval") port.set({ openAtLogin: false, ...macQuery() });
    return macState(port.get(macQuery()).status);
  }

  const guard = (run: () => LoginItemState): LoginItemState => {
    try {
      return run();
    } catch (error) {
      return { ...fixed("error"), reason: describe(error) };
    }
  };

  return {
    state: () => guard(() => platform === "darwin"
      ? macState(port.get(macQuery()).status)
      : (() => { const found = inspectWindows(); return windowsState(found.exact ?? found.stale); })()),
    sync: (desired) => guard(() => platform === "darwin" ? syncMac(desired) : syncWindows(desired)),
    openSystemSettings,
  };
}

/** 真实的 Electron app 上的那两个方法 */
export function electronLoginItemPort(app: {
  getLoginItemSettings(options?: LoginItemQuery): LoginItemSnapshot;
  setLoginItemSettings(settings: LoginItemWrite): void;
}): LoginItemPort {
  return {
    get: (query) => app.getLoginItemSettings(query),
    set: (settings) => app.setLoginItemSettings(settings),
  };
}

/**
 * SCREENMEMO_LOGIN_ITEM_DEV=1 时用的假实现：只记日志，在内存里模拟系统的登录项（不碰注册表 / launchd）。
 * 让 dev 版也能把「注册 → 读状态 → 改写 → 注销」整条路径跑一遍。
 */
export function loggingLoginItemPort(platform: NodeJS.Platform, log: (line: string) => void): LoginItemPort {
  let entry: { path: string; args: string[]; enabled: boolean } | null = null;
  return {
    get(query) {
      // 从没注册过的 SMAppService agent 报 not-found，和真实系统一样
      if (platform === "darwin") return { openAtLogin: !!entry, status: entry ? "enabled" : "not-found", launchItems: [] };
      const matches = entry && query.path && samePath(platform, entry.path, query.path);
      // 和 Electron 一样只读回非开关参数（GetArgs()），--background 读不回来
      const launchItems = matches && entry
        ? [{ name: LOGIN_ITEM_NAME, path: entry.path, args: plainArgs(entry.args), scope: "user", enabled: entry.enabled }]
        : [];
      return { openAtLogin: launchItems.length > 0, launchItems };
    },
    set(settings) {
      log(`[login-item 假实现] setLoginItemSettings ${JSON.stringify(settings)}`);
      entry = settings.openAtLogin
        ? { path: settings.path ?? "", args: settings.args ?? [], enabled: settings.enabled !== false }
        : null;
    },
  };
}
