import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell, type SaveDialogOptions, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { arch, homedir, release } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configureLoginItem, engineStopsOnQuit, getBrowserSettings, settingsCommands } from "./settings.js";
import { bundledLauncherName, createBrowserIntegration, findOnPath, nodeFs, regExeRegistry } from "./browser-integration.js";
import { engineCommands, configureEngine, ensureCurrentEngine, settleEngineUpgrade, stopEngineForQuit } from "./engine-control.js";
import { cliCommands, disposeCli } from "./cli.js";
import { configureCliBridge } from "./cli-bridge/host.js";
import { mcpCommands } from "./mcp.js";
import { skillCommands, skillsDir } from "./skills.js";
import { invokeData, stopDataWorker } from "./data-client.js";
import { dataDir } from "./shared/paths.js";
import { appIcon, disposeNative, listInstalledApps, requestScreenPermission, screenPermissionGranted } from "./shared/native.js";
import type { CommandMap } from "./shared/commands.js";
import { migrateLegacyPreferences } from "./legacy-preferences.js";
import { clearDirectory, createFootprintService, deleteBackups, directoryBytes } from "./storage-footprint.js";
import { bundledNodePath, engineRuntimePaths } from "./engine-runtime.js";
import { clearAppRunning, createLoginItem, electronLoginItemPort, loggingLoginItemPort, markAppRunning } from "./login-item.js";
import { readConfig, updateConfig } from "./shared/config.js";

/*
 * 完整应用（带窗口）的主进程。登录时的一次性启动器在 login-launch.ts，由 main.ts 按 --background 分流。
 */

const desktopDir = dirname(fileURLToPath(import.meta.url));
const applicationDir = resolve(desktopDir, "..");
/** 这次启动的时刻：启动后清理上次软删除、没来得及真正删掉的对话时，不碰这次启动后才删、还在撤销期里的 */
const launchedAt = Date.now();
app.setName("ScreenMemoDesktop");
app.setPath("userData", join(dataDir(), "desktop-profile"));
// 同一个数据目录只开一个 ScreenMemo（锁按 userData 区分）：再次打开时把已有窗口叫到前面。
// 否则关掉其中一个，就会按「关闭 ScreenMemo 时停止录制」停掉两边共用的采集引擎。
// 用 exit 而不是 quit：quit 会走 before-quit，去停那个共用的引擎。
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) {
  app.exit(0);
} else {
  // 完整应用开着：写 <数据目录>/app.pid，正常退出（app.quit）时删掉。macOS 上用户在系统设置里批准登录项时
  // launchd 会立刻拉起一次启动器，启动器靠它认出完整应用开着、不替用户开始录制（见 login-item.ts 开头）。
  // app.exit 不触发 process 的 exit 事件，崩溃更不会：留下的旧文件由启动器核对进程身份后忽略
  const appDataDir = dataDir();
  markAppRunning(appDataDir);
  process.on("exit", () => clearAppRunning(appDataDir));
}
// 引擎的 node / 入口 / resources 和登录启动器用同一份算法（engine-runtime.ts）：两边拉起的引擎命令行一致，
// 完整应用才认得出启动器拉起的那个引擎，不会再起第二个
const engineRuntime = engineRuntimePaths({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  execPath: process.execPath,
  appPath: app.getAppPath(),
  platform: process.platform,
  env: process.env,
});
process.env.SCREENMEMO_RESOURCES ??= engineRuntime.resources;
const resources = process.env.SCREENMEMO_RESOURCES;
// appLaunch 是录制图标「打开 ScreenMemo」要执行的程序（engine-control 转给 spawnEngineDetached）
configureEngine({
  nodePath: engineRuntime.nodePath,
  entryPath: engineRuntime.entryPath,
  appLaunch: engineRuntime.appLaunch,
});

// 登录项（登录时后台录制）：dev 版从不注册；SCREENMEMO_LOGIN_ITEM_DEV=1 时换成只记日志的假实现，整条路径照样能跑
const fakeLoginItem = process.env.SCREENMEMO_LOGIN_ITEM_DEV === "1";
configureLoginItem(createLoginItem({
  platform: process.platform,
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  port: fakeLoginItem
    ? loggingLoginItemPort(process.platform, (line) => console.info(line))
    : electronLoginItemPort(app),
  fake: fakeLoginItem,
  // 上次注册写进系统的程序路径：换了安装位置后据此找到旧条目，沿用它在系统里的开关
  memory: {
    read: () => {
      const path = readConfig().login_item_path;
      return typeof path === "string" && path ? path : null;
    },
    write: (path) => updateConfig({ login_item_path: path ?? undefined }),
  },
  openExternal: (url) => shell.openExternal(url),
}));

// 浏览器扩展的 Native Messaging 宿主：发行版用 resources/engine/ 里随包、只用相对路径的启动器（stage-runtime.mjs 生成）；
// 开发版用绝对路径的 node（Node 24+）+ dist-desktop/browser/host.js，启动器写在数据目录里。
const integrationFs = nodeFs();
function devNodePath(): string | null {
  const configured = process.env.SCREENMEMO_NODE;
  if (configured && (isAbsolute(configured) || /[\\/]/.test(configured))) return resolve(configured);
  return findOnPath(configured || "node", process.platform, process.env, integrationFs);
}
// CLI 工具桥（Claude Code / Codex 经 MCP 调用 ScreenMemo 的工具）：CLI 用随包的 node 拉起 server.js。
// 紧跟在 configureEngine 之后要用到 devNodePath，而它读的 integrationFs 在上面才定义，所以放在这里
configureCliBridge({
  nodePath: app.isPackaged ? bundledNodePath(resources, process.platform) : devNodePath(),
  scriptPath: app.isPackaged
    ? join(resources, "engine", "desktop", "cli-bridge", "server.js")
    : join(desktopDir, "cli-bridge", "server.js"),
});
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
        nodePath: bundledNodePath(resources, process.platform),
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
// 存储页：数据目录里截图以外的东西各占多少 + 磁盘容量（扫几万个小文件，放主进程异步扫，不占数据 worker 的队列）
const storageFootprint = createFootprintService(dataDir);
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
  storage_footprint: (args) => storageFootprint.footprint({ refresh: args.refresh === true }),
  // 删升级前留下的数据库备份（screenmemo.db.*.bak）；names 可选，只删这几个
  storage_delete_backups: async (args) => {
    const names = Array.isArray(args.names) ? args.names.map(String) : undefined;
    const result = await deleteBackups(dataDir(), names);
    storageFootprint.invalidate();
    return result;
  },
  // 清缩略图缓存（时间线 / 应用页的小图，按需重新生成）；界面随后发 sm-storage-updated，FrameThumbnail 清掉内存里的地址
  storage_clear_thumbnails: async () => {
    const result = await clearDirectory(join(dataDir(), "thumb-cache"));
    storageFootprint.invalidate();
    return result;
  },
  // 清应用自身的缓存（Chromium 的 HTTP 缓存 + V8 代码缓存）：会自己慢慢长回来，不影响任何记录
  storage_clear_app_cache: async () => {
    const profile = app.getPath("userData");
    const before = await directoryBytes(profile);
    await session.defaultSession.clearCache();
    await session.defaultSession.clearCodeCaches({});
    storageFootprint.invalidate();
    return { bytesFreed: Math.max(0, before - (await directoryBytes(profile))) };
  },
  reveal_frame: (args) => revealInDataDir(String(args.path ?? "")),
  open_generated_images_dir: () => openDirectory(join(dataDir(), "generated-images")),
  open_ai_skills_dir: () => openDirectory(skillsDir()),
  export_conversation: (args) => exportConversation(args),
};

/**
 * AI 助手页「导出整段对话…」：数据层拼好 Markdown（conversation_export），这里弹系统的保存对话框、写文件。
 * 返回 { path }；用户取消返回 null。labels 是渲染进程按界面语言翻好的「你 / AI / 新对话」。
 * 只写用户在对话框里选的位置；选了已有的文件时，覆盖前由系统对话框确认。
 */
async function exportConversation(args: Record<string, any>): Promise<{ path: string } | null> {
  const conversationId = Number(args.conversationId);
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) throw new Error("会话不存在");
  const doc = await invokeData("conversation_export", { conversationId, labels: args.labels }) as { fileName: string; markdown: string };
  let defaultPath = doc.fileName;
  try {
    defaultPath = join(app.getPath("documents"), doc.fileName);
  } catch {
    // 系统没有「文档」文件夹：对话框从默认位置开始
  }
  const options: SaveDialogOptions = {
    defaultPath,
    filters: [{ name: "Markdown", extensions: ["md"] }],
    properties: ["createDirectory", "showOverwriteConfirmation"],
  };
  const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return null;
  await writeFile(result.filePath, doc.markdown, "utf8");
  return { path: result.filePath };
}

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
      const sender = event.sender;
      return commands[command](args, {
        emit: (value) => {
          if (!sender.isDestroyed()) {
            sender.send("screenmemo:cli-event", { requestId, event: value });
          }
        },
        senderId: sender.id,
        // 窗口关了、渲染进程崩了、重新加载（含 Vite 整页刷新）：这个渲染进程发起的 CLI 轮次没人收结果了，cli.ts 据此取消
        onSenderGone: (cb) => {
          let fired = false;
          const off = () => {
            sender.off("destroyed", fire);
            sender.off("render-process-gone", fire);
            sender.off("did-start-navigation", navigated);
          };
          function fire(): void {
            if (fired) return;
            fired = true;
            off();
            cb();
          }
          function navigated(details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void {
            if (details.isMainFrame && !details.isSameDocument) fire();
          }
          if (sender.isDestroyed()) {
            queueMicrotask(fire);
            return off;
          }
          sender.on("destroyed", fire);
          sender.on("render-process-gone", fire);
          sender.on("did-start-navigation", navigated);
          return off;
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

/** whenReady 里的第一个窗口建好了（之前收到 second-instance 不用管，马上就会有窗口） */
let initialWindowCreated = false;
/** 退出途中又有人要打开窗口：已安排退出后重新打开 */
let relaunchRequested = false;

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
  initialWindowCreated = true;
  // AI 助手页删对话是软删除，10 秒后才真正删掉；那之前关了应用（或崩了）的，这次启动后清掉。只清这次启动之前删的
  setTimeout(() => {
    void invokeData("purge_deleted_conversations", { deletedBefore: launchedAt })
      .catch((error) => console.error("清理已删除的对话失败", error));
  }, 3_000);
  // 应用更新后（macOS 拖进「应用程序」覆盖没有停引擎的钩子，开发版每次都重新编译），在跑的可能还是旧代码的引擎：
  // 比对构建标识，旧的就停掉、换成这一版的。原来没在录就什么都不做。等窗口出来、界面的第一轮状态查询认过引擎之后再做
  // 已经在退出就不做了：停了旧的、还没拉起新的时应用就退出，用户选了「关闭时不停止录制」，录制却会停下
  // （engine-control 那边 settleEngineUpgrade 之后也不会再开始换，这里是双保险）
  setTimeout(() => {
    if (quitting) return;
    void ensureCurrentEngine().then((outcome) => {
      if (outcome !== "not-running" && outcome !== "current") console.info(`录制引擎版本检查：${outcome}`);
    });
  }, 4_000);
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
// 再次打开 ScreenMemo（含录制图标菜单里的「打开 ScreenMemo」，它会再执行一次应用程序）：把已有窗口叫到前面，没有窗口就新建一个
app.on("second-instance", () => {
  // 正在退出（等引擎 / 数据进程停下）：窗口建不了了，退出后按原样重新打开
  if (quitting) {
    if (!relaunchRequested) {
      relaunchRequested = true;
      app.relaunch();
    }
    return;
  }
  // 还在启动：whenReady 里马上会建第一个窗口
  if (!initialWindowCreated) return;
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) {
    createWindow();
    return;
  }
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
    // 不停引擎时，正在换新版引擎的话等它换完（最多 10 秒）：旧的已经收到停止请求，不等就没人拉起新的了
    stopEngine ? stopEngineForQuit() : settleEngineUpgrade(),
  ]).then(() => app.quit());
});
