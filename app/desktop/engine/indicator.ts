import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { ENGINE_ENV } from "../engine-spawn.js";
import {
  hideIndicator,
  nativeHelperPath,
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
 *
 * Windows 上开机自启动只有这个图标告诉用户「已经在录」，所以第一次显示时还附带两件一次性的事（macOS 的菜单栏图标本来就看得见，不做）：
 * - promote：Windows 11 默认把新图标收进「^」溢出区。还没成功提过就请助手把它提到可见部分；成功一次就记下，
 *   之后用户在系统设置里改回隐藏，我们绝不再改。助手报 promote-unavailable（Windows 10、超时）不记，下次启动再试。
 *   系统的设置条目按 exe 路径区分，所以同时记下提的是哪个助手：换了路径（安装位置变了、开发版和安装版共用数据目录）
 *   是另一个条目，照样提一次。
 * - notice：由登录拉起时弹一条系统通知说明正在后台录制，最多弹 LOGIN_NOTICE_LIMIT 次。
 * 这两件事的状态记在数据目录的 indicator-state.json（不写 config.json，免得和界面并发写）。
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
  onNativeEvent(listener: NativeEventListener): () => void;
  /** 原生助手 exe 的路径（找不到为 null）：通知区域的设置条目按它区分 */
  helperPath(): string | null;
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
  env: NodeJS.ProcessEnv;
  /** 判断数据目录是不是平台默认值用（见 appEnvironment）；也决定要不要附带 promote / notice（只有 Windows） */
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

const NOTICES: Record<IndicatorLanguage, IndicatorNotice> = {
  zh: {
    title: "ScreenMemo 正在后台录制",
    text: "登录后已自动开始录制。点击通知区域的 ScreenMemo 图标可以打开或停止。",
  },
  en: {
    title: "ScreenMemo is recording in the background",
    text: "Recording started when you signed in. Click the ScreenMemo icon in the notification area to open or stop it.",
  },
};

/** config.json 写完到读它之间留一点时间，合并连续的几次变化 */
const CONFIG_DEBOUNCE_MS = 300;

/** 由登录拉起时最多弹几次开机通知：前几次让用户知道它在后台录、图标在哪，之后就不打扰了 */
export const LOGIN_NOTICE_LIMIT = 3;

/** 数据目录里记录图标一次性操作的文件（只有引擎写） */
export const INDICATOR_STATE_FILE = "indicator-state.json";

export interface IndicatorState {
  /** 已经成功把图标提到过通知区域的可见部分 */
  promoted: boolean;
  /** 由登录拉起时弹过几次开机通知 */
  loginNotices: number;
  /** 提到可见区的是哪个助手 exe（系统的设置条目按 exe 路径区分）；没记就当任何助手都提过 */
  promotedHelper?: string;
}

/** 读状态；文件没有、坏了或字段不对都当默认值（逐个字段看）。 */
export function readIndicatorState(dataDir: string): IndicatorState {
  const state: IndicatorState = { promoted: false, loginNotices: 0 };
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dataDir, INDICATOR_STATE_FILE), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record.promoted === true) state.promoted = true;
      const notices = record.loginNotices;
      if (typeof notices === "number" && Number.isFinite(notices) && notices > 0) state.loginNotices = Math.floor(notices);
      const helper = record.promotedHelper;
      if (typeof helper === "string" && helper !== "") state.promotedHelper = helper;
    }
  } catch {
    // 没有或读不了：当默认值
  }
  return state;
}

/** 原子写状态（临时文件 + rename），读的一方不会看到写了一半的文件。 */
export function writeIndicatorState(dataDir: string, state: IndicatorState): void {
  const path = join(dataDir, INDICATOR_STATE_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  const content: IndicatorState = { promoted: state.promoted, loginNotices: state.loginNotices };
  if (state.promotedHelper !== undefined) content.promotedHelper = state.promotedHelper;
  try {
    writeFileSync(temporary, JSON.stringify(content));
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // 临时文件删不掉也无害，下次写会覆盖
    }
    throw error;
  }
}

/** 这个助手的图标已经提到过可见区：记过 promoted，且记的就是这个助手（没记路径、或者不知道当前助手在哪，都当作提过）。 */
export function alreadyPromoted(state: IndicatorState, helper: string | null, platform: NodeJS.Platform): boolean {
  if (!state.promoted) return false;
  if (state.promotedHelper === undefined || helper === null) return true;
  return samePath(state.promotedHelper, helper, platform);
}

/**
 * 第一次显示时附带的一次性要求：只有 Windows；这个助手还没成功提到过可见区就 promote；
 * 由登录拉起（SCREENMEMO_LAUNCH=login）且开机通知还没弹满 LOGIN_NOTICE_LIMIT 次就带 notice。
 */
export function firstShowExtras(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  state: IndicatorState,
  lang: IndicatorLanguage,
  helper: string | null,
): Pick<IndicatorArgs, "promote" | "notice"> {
  if (platform !== "win32") return {};
  const extras: Pick<IndicatorArgs, "promote" | "notice"> = {};
  if (!alreadyPromoted(state, helper, platform)) extras.promote = true;
  if (env[ENGINE_ENV.launch] === "login" && state.loginNotices < LOGIN_NOTICE_LIMIT) extras.notice = NOTICES[lang];
  return extras;
}

const defaultDeps: RecordingIndicatorDeps = {
  showIndicator,
  hideIndicator,
  onNativeEvent,
  helperPath: nativeHelperPath,
  spawn: (command, args, options) => spawn(command, args, options),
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

function openApp(deps: RecordingIndicatorDeps): void {
  const exe = deps.env[ENGINE_ENV.appExe];
  if (!exe) return;
  const env = appEnvironment(deps.env, deps.platform, deps.homedir());
  try {
    const child = deps.spawn(exe, appArguments(deps.env), { detached: true, stdio: "ignore", windowsHide: false, env });
    child.on("error", (error) => deps.warn("从录制图标打开 ScreenMemo 失败", error));
    child.unref();
  } catch (error) {
    deps.warn("从录制图标打开 ScreenMemo 失败", error);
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
  const helper = deps.platform === "win32" ? deps.helperPath() : null;

  const saveState = (change: (state: IndicatorState) => IndicatorState, what: string) => {
    try {
      writeIndicatorState(options.dataDir, change(readIndicatorState(options.dataDir)));
    } catch (error) {
      deps.warn(`录制图标：记录${what}失败`, error);
    }
  };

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
    } else if (event.action === "promoted") {
      // 这个助手只提这一次：之后用户在系统设置里改回隐藏，就照用户的来
      saveState((state) => {
        const next: IndicatorState = { ...state, promoted: true };
        if (helper !== null) next.promotedHelper = helper;
        else delete next.promotedHelper;
        return next;
      }, "图标已提到可见区");
      console.info("录制图标：已提到通知区域的可见部分");
    } else if (event.action === "promote-unavailable") {
      // 不记：下次启动再试（Windows 10 没有这个设置，每次只是多等 15 s 的后台线程）
      console.info("录制图标：没能提到通知区域的可见部分（系统不支持或超时），下次启动再试");
    }
  });

  // 界面切换语言会写 config.ui_lang：跟着换图标文案
  const watcher = deps.watchDir(options.dataDir, (filename) => {
    if (disposed || (filename !== null && filename !== "config.json")) return;
    if (configTimer !== undefined) deps.clearTimeout(configTimer);
    configTimer = deps.setTimeout(() => {
      configTimer = undefined;
      if (disposed) return;
      // 只换文案：开机通知、提到可见区都是第一次显示时的一次性要求，这里不再带
      const next = indicatorArgsFor(resolveIndicatorLanguage(options.dataDir, deps.systemLocale()), deps.env);
      if (sameArgs(next, current)) return;
      current = next;
      deps.showIndicator(next).catch((error) => deps.warn("更新录制图标文案失败", error));
    }, CONFIG_DEBOUNCE_MS);
  });

  const extras = firstShowExtras(deps.platform, deps.env, readIndicatorState(options.dataDir), lang, helper);
  // 带上开机通知就先记一次（在显示之前记：哪怕这次显示出了问题，也不会因此每次开机都弹）
  if (extras.notice) saveState((latest) => ({ ...latest, loginNotices: latest.loginNotices + 1 }), "开机通知次数");
  try {
    await deps.showIndicator({ ...current, ...extras });
  } catch (error) {
    deps.warn("显示录制图标失败（稍后自动重试）", error);
  }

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
