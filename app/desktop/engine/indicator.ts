import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { constants as osConstants, getPriority, homedir, setPriority } from "node:os";
import { join, posix, win32 } from "node:path";
import { ENGINE_ENV } from "../engine-spawn.js";
import {
  hideIndicator,
  notifyIndicator,
  onNativeEvent,
  showIndicator,
  type IndicatorArgs,
  type IndicatorNotice,
  type NativeEvent,
  type NativeEventListener,
} from "../shared/native.js";

/**
 * 录制图标（Windows 通知区域 / macOS 菜单栏），由录制引擎在录制期间显示：后台录屏必须看得见。
 * 菜单「停止录制」写 engine.stop（内容是引擎自己的 pid），引擎照常走停止流程，停下时图标随助手一起消失；
 * 「打开 ScreenMemo」拉起 SCREENMEMO_APP_EXE（应用已开着时由 second-instance 把窗口叫到前面）。
 * Windows 上通知区域的新图标默认收在「^」隐藏的图标里，任务栏上看不到：第一次在登录时开始后台录制，弹一条系统通知。
 */

export type IndicatorLanguage = "zh" | "en";

export interface RecordingIndicatorOptions {
  dataDir: string;
  /** 引擎自己的 pid：停止请求里写它，引擎只认写着自己 pid 的 engine.stop */
  enginePid: number;
}

export interface RecordingIndicator {
  dispose(): void;
}

export interface RecordingIndicatorDeps {
  showIndicator(args: IndicatorArgs): Promise<boolean>;
  hideIndicator(): Promise<boolean>;
  /** 在录制图标上弹一条系统通知（只有 Windows 的助手支持） */
  notifyIndicator(notice: IndicatorNotice): Promise<boolean>;
  onNativeEvent(listener: NativeEventListener): () => void;
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
  /** 引擎自己的优先级（os.getPriority(0)）：Windows 上「低于正常」是 10 */
  getPriority(): number;
  /** 设引擎自己的优先级（os.setPriority(0, …)） */
  setPriority(priority: number): void;
  env: NodeJS.ProcessEnv;
  /** 判断数据目录是不是平台默认值用（见 appEnvironment） */
  platform: NodeJS.Platform;
  homedir(): string;
  /** 系统界面语言（BCP 47），config 里没有 ui_lang 时用 */
  systemLocale(): string;
  /** 监听数据目录里的文件变化（只关心 config.json，用来跟着界面切换语言）；监听不了返回 null */
  watchDir(directory: string, listener: (filename: string | null) => void): { close(): void } | null;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  warn(message: string, error?: unknown): void;
}

const LABELS: Record<IndicatorLanguage, { tooltip: string; open: string; stop: string }> = {
  zh: { tooltip: "ScreenMemo 正在录制", open: "打开 ScreenMemo", stop: "停止录制" },
  en: { tooltip: "ScreenMemo is recording", open: "Open ScreenMemo", stop: "Stop recording" },
};

/** 第一次在登录时开始后台录制时弹的通知（Windows）：告诉用户在录，以及图标多半收在「^」里 */
const LOGIN_NOTICE: Record<IndicatorLanguage, IndicatorNotice> = {
  zh: {
    title: "ScreenMemo 正在后台录制",
    text: "登录后已开始录制。录制图标在任务栏的通知区域，可能收在「^」隐藏的图标里；从它的菜单可以停止录制或打开 ScreenMemo。",
  },
  en: {
    title: "ScreenMemo is recording in the background",
    text: "Recording started when you signed in. The recording icon is in the taskbar's notification area, possibly hidden under the ^ arrow. Use its menu to stop recording or open ScreenMemo.",
  },
};

/** 数据目录里记「登录时的通知已经弹过」的文件：只弹一次，之后每天登录不再打扰 */
export const LOGIN_NOTICE_MARKER = "indicator-notice-shown";

/** config.json 写完到读它之间留一点时间，合并连续的几次变化 */
const CONFIG_DEBOUNCE_MS = 300;

/** macOS：经 LaunchServices 打开应用 */
const MAC_OPEN = "/usr/bin/open";

const defaultDeps: RecordingIndicatorDeps = {
  showIndicator,
  hideIndicator,
  notifyIndicator,
  onNativeEvent,
  spawn: (command, args, options) => spawn(command, args, options),
  getPriority: () => getPriority(0),
  setPriority: (priority) => setPriority(0, priority),
  env: process.env,
  platform: process.platform,
  homedir,
  systemLocale: () => Intl.DateTimeFormat().resolvedOptions().locale,
  watchDir(directory, listener) {
    try {
      const watcher = watch(directory, (_event, filename) => listener(filename ? String(filename) : null));
      watcher.on("error", (error) => console.warn("录制图标的语言监听失败", error));
      return watcher;
    } catch (error) {
      console.warn("录制图标的语言监听失败", error);
      return null;
    }
  },
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  warn: (message, error) => console.warn(message, error),
};

/** 界面语言：config.json 的 ui_lang（界面写入），没有就看系统语言是不是中文。 */
export function resolveIndicatorLanguage(dataDir: string, systemLocale: string): IndicatorLanguage {
  try {
    const config: unknown = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    if (config !== null && typeof config === "object" && !Array.isArray(config)) {
      const lang = (config as Record<string, unknown>).ui_lang;
      if (lang === "zh" || lang === "en") return lang;
    }
  } catch {
    // 没有或读不了 config：跟系统语言
  }
  return systemLocale.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 图标文案；没有 SCREENMEMO_APP_EXE 时不知道怎么打开应用，菜单里就不放「打开」。 */
export function indicatorArgsFor(lang: IndicatorLanguage, env: NodeJS.ProcessEnv): IndicatorArgs {
  const labels = LABELS[lang];
  return {
    tooltip: labels.tooltip,
    openLabel: env[ENGINE_ENV.appExe] ? labels.open : null,
    stopLabel: labels.stop,
  };
}

/** 原子写停止请求（临时文件 + rename），和 engine-control.ts 的 writeStopFile 一致。 */
export function writeStopRequest(dataDir: string, enginePid: number): void {
  const path = join(dataDir, "engine.stop");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, String(enginePid));
  renameSync(temporary, path);
}

function appArguments(env: NodeJS.ProcessEnv): string[] {
  try {
    const parsed: unknown = JSON.parse(env[ENGINE_ENV.appArgs] ?? "[]");
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
  } catch {
    // 参数坏了就不带参数打开
  }
  return [];
}

/** 平台默认的数据目录：和 shared/paths.ts 的 dataDir() 同一套算法，只是不看 SCREENMEMO_DATA_DIR。 */
export function platformDefaultDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const path = platform === "win32" ? win32 : posix;
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "ScreenMemoDesktop");
  if (platform === "win32") return path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "ScreenMemoDesktop");
  return path.join(home, ".local", "share", "ScreenMemoDesktop");
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const path = platform === "win32" ? win32 : posix;
  const a = path.resolve(left);
  const b = path.resolve(right);
  // Windows 和 macOS（默认的 APFS）文件名不分大小写
  return platform === "win32" || platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 「打开 ScreenMemo」时给应用的环境变量：引擎的环境去掉引擎专用的变量。
 * - LAUNCH / APP_EXE / APP_ARGS / ELECTRON_RUN_AS_NODE：应用不是登录启动器拉起的，也不该当成 node 跑。
 * - SCREENMEMO_DATA_DIR：spawnEngineDetached 总会给引擎设它，数据目录是默认值时也设。原样带给应用的话，
 *   应用会以为数据目录被自定义过（浏览器宿主改写成绝对路径启动器、诊断里标「(SCREENMEMO_DATA_DIR)」），
 *   所以等于平台默认目录时去掉，只有用户真的自定义过才保留。
 * - SCREENMEMO_RESOURCES：应用自己会算（main.ts 的 ??=），不带。
 */
export function appEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  delete result[ENGINE_ENV.launch];
  delete result[ENGINE_ENV.appExe];
  delete result[ENGINE_ENV.appArgs];
  delete result[ENGINE_ENV.resources];
  delete result.ELECTRON_RUN_AS_NODE;
  const dataDir = result[ENGINE_ENV.dataDir];
  if (dataDir !== undefined && (dataDir === "" || samePath(dataDir, platformDefaultDataDir(platform, env, home), platform))) {
    delete result[ENGINE_ENV.dataDir];
  }
  return result;
}

/** macOS 应用包里的可执行文件（…/X.app/Contents/MacOS/X）所在的应用包（…/X.app）；不在应用包里返回 null */
export function macAppBundle(exe: string): string | null {
  const parts = exe.split("/");
  const count = parts.length;
  if (count < 4 || parts[count - 2] !== "MacOS" || parts[count - 3] !== "Contents" || !parts[count - 4].endsWith(".app")) return null;
  const bundle = parts.slice(0, count - 3).join("/");
  return bundle || null;
}

/**
 * 直接拉起应用。引擎跑在「低于正常」优先级（engine/main.ts），Windows 上不指定优先级的子进程会照抄
 * BELOW_NORMAL：整个应用（主进程、网络服务、数据 worker、它再起的 CLI 子进程）都会跟着降级，机器忙时 AI 流式输出、
 * 数据查询明显卡，和从开始菜单打开的不一样。所以拉起的那一刻先把引擎自己调回正常（从低调回正常不需要权限），
 * 拉起后马上恢复：子进程出生时就是正常优先级，不用事后再改（那样应用起子进程之前有一段竞态）。
 * 别的平台调不回去（nice 只能往上加），macOS 走 LaunchServices（见 openWithLaunchServices）。
 */
function spawnApp(deps: RecordingIndicatorDeps, exe: string, args: string[], env: NodeJS.ProcessEnv): void {
  const restore = deps.platform === "win32" ? normalPriorityForSpawn(deps) : () => {};
  try {
    const child = deps.spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false, env });
    child.on("error", (error) => deps.warn("从录制图标打开 ScreenMemo 失败", error));
    child.unref();
  } catch (error) {
    deps.warn("从录制图标打开 ScreenMemo 失败", error);
  } finally {
    restore();
  }
}

/** 引擎比正常优先级低时暂时调回正常，返回恢复原值的函数；调不了就照原样（只记日志） */
function normalPriorityForSpawn(deps: RecordingIndicatorDeps): () => void {
  const normal = osConstants.priority.PRIORITY_NORMAL;
  let previous: number;
  try {
    previous = deps.getPriority();
  } catch (error) {
    deps.warn("读取引擎优先级失败", error);
    return () => {};
  }
  if (previous <= normal) return () => {};
  try {
    deps.setPriority(normal);
  } catch (error) {
    deps.warn("打开 ScreenMemo 前调回正常优先级失败", error);
    return () => {};
  }
  return () => {
    try { deps.setPriority(previous); } catch (error) { deps.warn("恢复引擎优先级失败", error); }
  };
}

/**
 * macOS：经 LaunchServices（/usr/bin/open）打开应用包，应用由 launchd 拉起，是正常优先级（nice 0）；从引擎直接 exec
 * 会继承引擎的 nice 10，普通进程又调不回去。
 * - -n：总是起一个新实例，和直接拉起一样（应用已经开着时由 second-instance 把窗口叫到前面，退出途中按原样重开）；
 * - --env：LaunchServices 只给 launchd 的环境，自定义的数据目录、dev 版的变量都会丢，所以把给应用的环境逐个带上；
 * - open 失败（拉不起来、系统太老不认某个参数）就退回直接拉起：优先级低一点，总比打不开好。
 */
function openWithLaunchServices(
  deps: RecordingIndicatorDeps, bundle: string, args: string[], env: NodeJS.ProcessEnv, fallback: () => void,
): void {
  const openArgs = ["-n", "-a", bundle];
  for (const [key, value] of Object.entries(env)) if (value !== undefined) openArgs.push("--env", `${key}=${value}`);
  if (args.length > 0) openArgs.push("--args", ...args);
  let settled = false;
  const failed = (reason: unknown) => {
    if (settled) return;
    settled = true;
    deps.warn("经 LaunchServices 打开 ScreenMemo 失败，改为直接拉起", reason);
    fallback();
  };
  try {
    const child = deps.spawn(MAC_OPEN, openArgs, { stdio: "ignore" });
    child.on("error", failed);
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) settled = true;
      else failed(new Error(`open 退出（${signal ?? code}）`));
    });
  } catch (error) {
    failed(error);
  }
}

function openApp(deps: RecordingIndicatorDeps): void {
  const exe = deps.env[ENGINE_ENV.appExe];
  if (!exe) return;
  const args = appArguments(deps.env);
  const env = appEnvironment(deps.env, deps.platform, deps.homedir());
  const direct = () => spawnApp(deps, exe, args, env);
  const bundle = deps.platform === "darwin" ? macAppBundle(exe) : null;
  if (bundle) openWithLaunchServices(deps, bundle, args, env, direct);
  else direct();
}

/**
 * 第一次在登录时开始后台录制（SCREENMEMO_LAUNCH=login）：弹一条系统通知，然后在数据目录里记下，之后不再弹。
 * 只在 Windows 上：通知区域的新图标默认收在「^」隐藏的图标里，任务栏上什么都看不到，用户既不知道在录、也找不到
 * 从哪儿停（程序没法把图标钉到任务栏上，只能告诉他）。从应用里开始录制时窗口就在眼前，不用弹。
 * 没弹成（助手不支持、图标没显示出来）就不记，下次登录再试。
 */
async function noticeLoginRecording(options: RecordingIndicatorOptions, deps: RecordingIndicatorDeps, lang: IndicatorLanguage): Promise<void> {
  if (deps.platform !== "win32" || deps.env[ENGINE_ENV.launch] !== "login") return;
  const marker = join(options.dataDir, LOGIN_NOTICE_MARKER);
  if (existsSync(marker)) return;
  try {
    if (!(await deps.notifyIndicator(LOGIN_NOTICE[lang]))) return;
    writeFileSync(marker, new Date().toISOString());
  } catch (error) {
    deps.warn("录制图标：弹出后台录制的通知失败", error);
  }
}

function sameArgs(left: IndicatorArgs, right: IndicatorArgs): boolean {
  return left.tooltip === right.tooltip && left.openLabel === right.openLabel && left.stopLabel === right.stopLabel;
}

/**
 * 显示录制图标并处理它的菜单。引擎拿到实例锁、开始录制后调用；停止时 dispose。
 * 显示失败不抛错（录制照常进行）：原生助手会退避重试，崩了也会自动重新显示。
 */
export async function startRecordingIndicator(
  options: RecordingIndicatorOptions,
  overrides: Partial<RecordingIndicatorDeps> = {},
): Promise<RecordingIndicator> {
  const deps: RecordingIndicatorDeps = { ...defaultDeps, ...overrides };
  let disposed = false;
  const lang = resolveIndicatorLanguage(options.dataDir, deps.systemLocale());
  let current = indicatorArgsFor(lang, deps.env);
  let configTimer: ReturnType<typeof setTimeout> | undefined;

  const unsubscribe = deps.onNativeEvent((event: NativeEvent) => {
    if (disposed || event.event !== "indicator") return;
    if (event.action === "stop") {
      try {
        writeStopRequest(options.dataDir, options.enginePid);
        console.info("录制图标：用户选择停止录制");
      } catch (error) {
        deps.warn("录制图标：写停止请求失败", error);
      }
    } else if (event.action === "open") {
      openApp(deps);
    }
  });

  // 界面切换语言会写 config.ui_lang：跟着换图标文案
  const watcher = deps.watchDir(options.dataDir, (filename) => {
    if (disposed || (filename !== null && filename !== "config.json")) return;
    if (configTimer !== undefined) deps.clearTimeout(configTimer);
    configTimer = deps.setTimeout(() => {
      configTimer = undefined;
      if (disposed) return;
      const next = indicatorArgsFor(resolveIndicatorLanguage(options.dataDir, deps.systemLocale()), deps.env);
      if (sameArgs(next, current)) return;
      current = next;
      deps.showIndicator(next).catch((error) => deps.warn("更新录制图标文案失败", error));
    }, CONFIG_DEBOUNCE_MS);
  });

  let shown = false;
  try {
    shown = await deps.showIndicator(current);
  } catch (error) {
    deps.warn("显示录制图标失败（稍后自动重试）", error);
  }
  // 不等它：通知弹不弹得出来都不耽误开始录制
  if (shown && !disposed) void noticeLoginRecording(options, deps, lang);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      watcher?.close();
      if (configTimer !== undefined) deps.clearTimeout(configTimer);
      deps.hideIndicator().catch(() => undefined);
    },
  };
}
