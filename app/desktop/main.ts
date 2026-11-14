import { app, BrowserWindow, ipcMain, net, protocol, shell, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { arch, homedir, release } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineStopsOnQuit, getBrowserSettings, settingsCommands } from "./settings.js";
import { bundledLauncherName, createBrowserIntegration, findOnPath, nodeFs, regExeRegistry } from "./browser-integration.js";
import { engineCommands, configureEngine, stopEngineForQuit } from "./engine-control.js";
import { cliCommands, disposeCli } from "./cli.js";
import { mcpCommands } from "./mcp.js";
import { skillCommands, skillsDir } from "./skills.js";
import { invokeData, stopDataWorker } from "./data-client.js";
import { dataDir } from "./shared/paths.js";
import { appIcon, disposeNative, listInstalledApps, requestScreenPermission, screenPermissionGranted } from "./shared/native.js";
import type { CommandMap } from "./shared/commands.js";
import { migrateLegacyPreferences } from "./legacy-preferences.js";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const applicationDir = resolve(desktopDir, "..");
app.setName("ScreenMemoDesktop");
app.setPath("userData", join(dataDir(), "desktop-profile"));
// 同一个数据目录只开一个 ScreenMemo（锁按 userData 区分）：再次打开时把已有窗口叫到前面。
// 否则关掉其中一个，就会按「关闭 ScreenMemo 时停止录制」停掉两边共用的采集引擎。
// 用 exit 而不是 quit：quit 会走 before-quit，去停那个共用的引擎。
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.exit(0);
process.env.SCREENMEMO_RESOURCES ??= app.isPackaged ? process.resourcesPath : applicationDir;
const resources = process.env.SCREENMEMO_RESOURCES;
configureEngine({
  nodePath: app.isPackaged
    ? join(resources, "engine", process.platform === "win32" ? "node.exe" : "node")
    : process.env.SCREENMEMO_NODE ?? "node",
  entryPath: app.isPackaged
    ? join(resources, "engine", "desktop", "engine", "main.js")
    : join(desktopDir, "engine", "main.js"),
});

// 浏览器扩展的 Native Messaging 宿主：发行版用 resources/engine/ 里随包、只用相对路径的启动器（stage-runtime.mjs 生成）；
// 开发版用绝对路径的 node（Node 24+）+ dist-desktop/browser/host.js，启动器写在数据目录里。
const integrationFs = nodeFs();
function devNodePath(): string | null {
  const configured = process.env.SCREENMEMO_NODE;
  if (configured && (isAbsolute(configured) || /[\\/]/.test(configured))) return resolve(configured);
  return findOnPath(configured || "node", process.platform, process.env, integrationFs);
}
const browserIntegration = createBrowserIntegration({
  platform: process.platform,
  dataDir,
  homeDir: homedir(),
  env: process.env,
  customDataDir: () => !!process.env.SCREENMEMO_DATA_DIR,
  runtime: app.isPackaged
    ? {
        kind: "packaged",
        bundledLauncher: join(resources, "engine", bundledLauncherName(process.platform)),
        nodePath: join(resources, "engine", process.platform === "win32" ? "node.exe" : "node"),
        hostScript: join(resources, "engine", "desktop", "browser", "host.js"),
      }
    : { kind: "dev", bundledLauncher: null, nodePath: devNodePath(), hostScript: join(desktopDir, "browser", "host.js") },
  devMode: !app.isPackaged,
  // 开发版「加载已解压的扩展程序」要选的文件夹（设置页第 2 步显示、可复制）；发行版的扩展从商店装，不给
  extensionDir: app.isPackaged ? null : join(applicationDir, "browser-extension"),
  registry: regExeRegistry(),
  fs: integrationFs,
  dataQuery: invokeData,
  readSettings: () => ({ ...getBrowserSettings() }),
  appInfo: {
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    os: release(),
    arch: arch(),
  },
});

protocol.registerSchemesAsPrivileged([{
  scheme: "screenmemo-media",
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

const windows = new Set<number>();
const commands: CommandMap = {
  ...settingsCommands,
  ...engineCommands,
  ...cliCommands,
  ...mcpCommands,
  ...skillCommands,
  ...browserIntegration.commands,
  screen_permission_granted: () => screenPermissionGranted(),
  open_screen_permission: async () => {
    if (process.platform === "darwin") {
      await requestScreenPermission();
      await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
    }
  },
  list_installed_apps: () => listInstalledApps(),
  app_icon: (args) => appIcon(String(args.id ?? ""), String(args.path ?? "")),
  data_dir_path: () => dataDir(),
  open_data_dir: () => openDirectory(dataDir()),
  reveal_frame: (args) => revealInDataDir(String(args.path ?? "")),
  open_generated_images_dir: () => openDirectory(join(dataDir(), "generated-images")),
  open_ai_skills_dir: () => openDirectory(skillsDir()),
};

async function openDirectory(path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  const error = await shell.openPath(path);
  if (error) throw new Error(error);
}

/** path 是否落在 root 之内（两者都应是 realpath，避免符号链接 / 大小写绕过）。 */
function isInsideDir(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel);
}

/** 在系统文件管理器里定位一张截图（查看层的「打开所在文件夹」）。
 *  只放行数据目录里的文件，渲染进程不能借它去探测或打开任意路径。 */
function revealInDataDir(raw: string): void {
  if (!raw || !isAbsolute(raw)) throw new Error("无效的文件路径");
  let path: string;
  try {
    path = realpathSync(raw);
  } catch {
    throw new Error("文件不存在");
  }
  if (!isInsideDir(realpathSync(dataDir()), path)) throw new Error("只能打开数据目录里的文件");
  shell.showItemInFolder(path);
}

// 窗口底色与标题栏原生按钮颜色，跟 theme.css 的 --bg-window / --ink 保持一致（奶油 / 墨色）
const WINDOW_BG = { light: "#FAF9F5", dark: "#141413" } as const;
const CAPTION_SYMBOL = { light: "#141413", dark: "#FAF9F5" } as const;
const TITLEBAR_HEIGHT = 48;   // = theme.css --titlebar-h

function assertSender(sender: WebContents): void {
  if (!windows.has(sender.id)) throw new Error("无法识别的桌面窗口");
}

function registerCommands(): void {
  ipcMain.on("screenmemo:theme", (event, theme: unknown) => {
    assertSender(event.sender);
    if (event.senderFrame !== event.sender.mainFrame || (theme !== "light" && theme !== "dark")) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    window?.setBackgroundColor(WINDOW_BG[theme]);
    if (process.platform !== "darwin") {
      window?.setTitleBarOverlay({ color: "#00000000", symbolColor: CAPTION_SYMBOL[theme], height: TITLEBAR_HEIGHT });
    }
  });
  ipcMain.handle("screenmemo:invoke", async (event, command: string, args: Record<string, any> = {}) => {
    assertSender(event.sender);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("命令必须由应用窗口发起");
    if (Object.hasOwn(commands, command)) {
      const requestId = args.args?.requestId ?? args.requestId;
      return commands[command](args, {
        emit: (value) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("screenmemo:cli-event", { requestId, event: value });
          }
        },
      });
    }
    return invokeData(command, args);
  });
}

type HttpInput = {
  id?: string;
  url: string;
  method: string;
  headers: [string, string][];
  body?: Uint8Array;
  redirect?: RequestRedirect;
};
type HttpSession = {
  owner: WebContents;
  controller: AbortController;
  response?: Response;
  started: boolean;
};
const httpSessions = new Map<string, HttpSession>();

function sendHttp(id: string, session: HttpSession, event: unknown): void {
  if (!session.owner.isDestroyed()) session.owner.send("screenmemo:http-event", { id, event });
}

function registerHttp(): void {
  ipcMain.handle("screenmemo:http", async (event, input: HttpInput) => {
    assertSender(event.sender);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("请求必须由应用窗口发起");
    const url = new URL(input.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("模型请求需要 HTTP 或 HTTPS 地址");
    const id = input.id ?? randomUUID();
    if (httpSessions.has(id)) throw new Error("请求标识重复");
    const session: HttpSession = { owner: event.sender, controller: new AbortController(), started: false };
    httpSessions.set(id, session);
    try {
      session.response = await net.fetch(url.href, {
        method: input.method,
        headers: input.headers,
        body: input.body as BodyInit | undefined,
        redirect: input.redirect,
        signal: session.controller.signal,
      });
      return {
        id,
        status: session.response.status,
        statusText: session.response.statusText,
        headers: [...session.response.headers.entries()],
      };
    } catch (error) {
      httpSessions.delete(id);
      throw error;
    }
  });
  ipcMain.on("screenmemo:http-start", (event, id: string) => {
    const session = httpSessions.get(id);
    if (!session || session.owner !== event.sender || session.started || !session.response) return;
    session.started = true;
    void (async () => {
      const reader = session.response!.body?.getReader();
      try {
        if (reader) {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            sendHttp(id, session, { type: "chunk", data: part.value });
          }
        }
        sendHttp(id, session, { type: "end" });
      } catch (error) {
        sendHttp(id, session, { type: "error", message: error instanceof Error ? error.message : String(error) });
      } finally {
        reader?.releaseLock();
        httpSessions.delete(id);
      }
    })();
  });
  ipcMain.on("screenmemo:http-cancel", (event, id: string) => {
    const session = httpSessions.get(id);
    if (session?.owner !== event.sender) return;
    session.controller.abort();
    httpSessions.delete(id);
  });
}

function registerMedia(): void {
  protocol.handle("screenmemo-media", async (request) => {
    try {
      const raw = new URL(request.url).searchParams.get("path");
      if (!raw || !isAbsolute(raw)) return new Response("Invalid media path", { status: 400 });
      const root = realpathSync(dataDir());
      const path = realpathSync(raw);
      if (!isInsideDir(root, path)) {
        return new Response("Media is outside the data directory", { status: 403 });
      }
      return net.fetch(pathToFileURL(path).href);
    } catch {
      return new Response("Media not found", { status: 404 });
    }
  });
}

function createWindow(): void {
  const icon = join(applicationDir, "build", "icon.ico");
  const window = new BrowserWindow({
    title: "ScreenMemo",
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: WINDOW_BG.light,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    // macOS：红绿灯（12px）在 48px 顶栏里竖直居中，左内缩 20 与 theme.css 的 --traffic-inset 推算一致
    ...(process.platform === "darwin" ? {
      trafficLightPosition: { x: 20, y: (TITLEBAR_HEIGHT - 12) / 2 },
    } : {
      titleBarOverlay: { color: "#00000000", symbolColor: CAPTION_SYMBOL.light, height: TITLEBAR_HEIGHT },
    }),
    ...(existsSync(icon) ? { icon } : {}),
    webPreferences: {
      preload: join(desktopDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform !== "darwin") window.removeMenu();
  const id = window.webContents.id;
  windows.add(id);
  window.on("closed", () => {
    windows.delete(id);
    for (const [requestId, session] of httpSessions) {
      if (session.owner.id === id) {
        session.controller.abort();
        httpSessions.delete(requestId);
      }
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });
  if (process.env.SCREENMEMO_DEV_URL) void window.loadURL(process.env.SCREENMEMO_DEV_URL);
  else void window.loadFile(join(applicationDir, "dist", "index.html"));
}

void app.whenReady().then(async () => {
  if (!primaryInstance) return;
  const preferenceMarker = join(app.getPath("userData"), "preferences-imported");
  const legacyPreferences = existsSync(preferenceMarker) ? {} : await migrateLegacyPreferences();
  ipcMain.on("screenmemo:preferences", (event) => {
    assertSender(event.sender);
    event.returnValue = legacyPreferences;
  });
  ipcMain.on("screenmemo:preferences-imported", (event) => {
    assertSender(event.sender);
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(preferenceMarker, "1", { mode: 0o600 });
  });
  registerCommands();
  registerHttp();
  registerMedia();
  createWindow();
  // 已经注册过浏览器扩展、但应用换了位置或更新后路径变了：静默重写清单和启动器（不新增注册）。
  // 等窗口出来再做，读注册表要起几个 reg.exe
  setTimeout(() => {
    void browserIntegration.repair().then(({ repaired }) => {
      if (repaired.length > 0) console.info(`浏览器助手的注册已更新：${repaired.join(", ")}`);
    }).catch((error) => console.error("检查浏览器助手的注册失败", error));
  }, 5_000);
}).catch((error) => {
  console.error("桌面应用启动失败", error);
  app.exit(1);
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on("second-instance", () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});
app.on("window-all-closed", () => app.quit());

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting || !primaryInstance) return;
  event.preventDefault();
  quitting = true;
  for (const session of httpSessions.values()) session.controller.abort();
  httpSessions.clear();
  disposeNative();
  // 「关闭 ScreenMemo 时停止录制」（缺省开启）：引擎是独立进程，不停它就会在后台继续录
  const stopEngine = engineStopsOnQuit();
  void Promise.allSettled([
    disposeCli(),
    stopDataWorker(),
    ...(stopEngine ? [stopEngineForQuit()] : []),
  ]).then(() => app.quit());
});
