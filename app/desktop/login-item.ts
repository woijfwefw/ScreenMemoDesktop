import { posix, win32 } from "node:path";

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

/** Windows Run 键的值名。固定写死（不用 AppUserModelId），卸载宏（build/installer.nsh）按这个名字删 */
export const LOGIN_ITEM_NAME = "ScreenMemoDesktop";
export const LOGIN_ITEM_ARGS: readonly string[] = ["--background"];
/** macOS SMAppService 的 agent：plist 是 .app/Contents/Library/LaunchAgents/<serviceName>.plist */
export const MAC_LOGIN_SERVICE = "com.fqyw.screenmemo.desktop.login";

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

export function createLoginItem(options: LoginItemOptions): LoginItemController {
  const { platform, port } = options;
  const supported = platform === "win32" || platform === "darwin";
  const dev = !options.isPackaged && !options.fake;

  const fixed = (status: LoginItemStatus, reason?: string): LoginItemState => ({
    supported, registered: false, approvedBySystem: null, status, ...(reason ? { reason } : {}),
  });

  async function openSystemSettings(): Promise<void> {
    const url = loginItemSettingsUrl(platform);
    if (!url || !options.openExternal) throw new Error("这个系统没有登录项设置");
    await options.openExternal(url);
  }

  if (!supported) return { state: () => fixed("unsupported"), sync: () => fixed("unsupported"), openSystemSettings };
  // dev 版：只报告，绝不读写系统的登录项
  if (dev) return { state: () => fixed("dev"), sync: () => fixed("dev"), openSystemSettings };

  /* ---------------- Windows：HKCU\…\Run\ScreenMemoDesktop ---------------- */

  const ours = (entry: LoginItemLaunchEntry): boolean =>
    entry.name.toLowerCase() === LOGIN_ITEM_NAME.toLowerCase() && entry.scope !== "machine";

  /** exact：程序路径和参数都对；stale：值名是我们的，但路径或参数是旧的 */
  function inspectWindows(): { exact: LoginItemLaunchEntry | null; stale: LoginItemLaunchEntry | null } {
    const current = (port.get({ path: options.execPath, args: [...LOGIN_ITEM_ARGS] }).launchItems ?? []).filter(ours);
    const exact = current.find((entry) => sameArgs(entry.args, LOGIN_ITEM_ARGS)) ?? null;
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

  function syncWindows(desired: boolean): LoginItemState {
    const found = inspectWindows();
    if (desired) {
      if (found.exact) {
        if (options.memory && options.memory.read() !== options.execPath) options.memory.write(options.execPath);
        return windowsState(found.exact);
      }
      // 新注册时允许；改写旧条目时沿用它在系统里的开关（用户在任务管理器里关掉的保持关掉）
      writeWindows(true, found.stale ? found.stale.enabled : true);
      options.memory?.write(options.execPath);
      const after = inspectWindows();
      if (!after.exact) return { ...fixed("error"), reason: "注册后在系统里找不到登录项" };
      return windowsState(after.exact);
    }
    if (found.exact || found.stale) {
      writeWindows(false);
      options.memory?.write(null);
    }
    const after = inspectWindows();
    return windowsState(after.exact ?? after.stale);
  }

  /* ---------------- macOS：SMAppService agent ---------------- */

  const macQuery = (): LoginItemQuery => ({ type: "agentService", serviceName: MAC_LOGIN_SERVICE });

  function macState(status: string | undefined): LoginItemState {
    switch (status) {
      case "enabled": return { supported, registered: true, approvedBySystem: true, status: "ok" };
      case "requires-approval": return { supported, registered: true, approvedBySystem: false, status: "requires-approval" };
      case "not-found": return fixed("not-found");
      default: return fixed("off");
    }
  }

  function syncMac(desired: boolean): LoginItemState {
    const status = port.get(macQuery()).status;
    if (desired) {
      // requires-approval：用户在「登录项」里关掉了，或还没批准——不再重复注册（会反复弹「已添加后台项目」）
      // not-found：包里没有 plist，注册也会失败，如实报告
      if (status === "enabled" || status === "requires-approval" || status === "not-found") return macState(status);
      port.set({ openAtLogin: true, ...macQuery() });
    } else if (status === "enabled" || status === "requires-approval") {
      port.set({ openAtLogin: false, ...macQuery() });
    }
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
      if (platform === "darwin") return { openAtLogin: !!entry, status: entry ? "enabled" : "not-registered", launchItems: [] };
      const matches = entry && query.path && samePath(platform, entry.path, query.path);
      const launchItems = matches && entry
        ? [{ name: LOGIN_ITEM_NAME, path: entry.path, args: [...entry.args], scope: "user", enabled: entry.enabled }]
        : [];
      return { openAtLogin: launchItems.some((item) => sameArgs(item.args, query.args ?? [])), launchItems };
    },
    set(settings) {
      log(`[login-item 假实现] setLoginItemSettings ${JSON.stringify(settings)}`);
      entry = settings.openAtLogin
        ? { path: settings.path ?? "", args: settings.args ?? [], enabled: settings.enabled !== false }
        : null;
    },
  };
}
