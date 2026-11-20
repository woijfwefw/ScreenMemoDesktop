import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { constants as osConstants, getPriority, homedir, setPriority } from "node:os";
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
 * - promote：Windows 11 默认把新图标收进「^」溢出区。还没处理过就请助手把它提到可见部分。助手只在系统设置条目里还没有
 *   IsPromoted 时写 1；用户已经选过（显示或隐藏）的一律不动，同样报 promoted——所以哪怕这里记的状态丢了，也不会覆盖用户的选择。
 *   收到 promoted 就记下，之后不再请求；助手报 promote-unavailable（Windows 10、超时）不记，下次启动再试。
 *   系统的设置条目按 exe 路径区分，所以记下处理过哪些助手：换了路径（安装位置变了、开发版和安装版共用数据目录）
 *   是另一个条目，照样处理一次；几个路径交替运行也各记各的。
 * - notice：由登录拉起时弹一条系统通知说明正在后台录制。图标确认处理过（多半已经看得见）就最多弹 LOGIN_NOTICE_LIMIT 次；
 *   没确认（Windows 10、提到可见区失败）每次登录都弹，并提示到「^」里找——否则用户既看不到图标、也不知道它在录。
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
  /** 读文本文件（indicator-state.json 用）；测试里换成会出 EBUSY 之类错误的实现 */
  readTextFile(path: string): string;
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
  /** 引擎自己的优先级（os.getPriority(0)）：Windows 上「低于正常」是 10 */
  getPriority(): number;
  /** 设引擎自己的优先级（os.setPriority(0, …)） */
  setPriority(priority: number): void;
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

/** 图标还没确认处理过（可能收在「^」里）时，通知正文后面接上去哪找 */
const OVERFLOW_HINTS: Record<IndicatorLanguage, string> = {
  zh: "没看到图标的话，点任务栏上的「^」找找。",
  en: "If you don't see it, click the ^ arrow on the taskbar.",
};

function noticeFor(lang: IndicatorLanguage, iconConfirmed: boolean): IndicatorNotice {
  const notice = NOTICES[lang];
  if (iconConfirmed) return { ...notice };
  return { title: notice.title, text: `${notice.text}${lang === "zh" ? "" : " "}${OVERFLOW_HINTS[lang]}` };
}

/** config.json 写完到读它之间留一点时间，合并连续的几次变化 */
const CONFIG_DEBOUNCE_MS = 300;

/** macOS：经 LaunchServices 打开应用 */
const MAC_OPEN = "/usr/bin/open";

/** 图标确认处理过之后，由登录拉起时最多弹几次开机通知：前几次让用户知道它在后台录、图标在哪，之后就不打扰了 */
export const LOGIN_NOTICE_LIMIT = 3;

/** 最多记几个处理过的助手路径（开发版、安装版、换过的安装位置……），多了丢最早的 */
export const PROMOTED_HELPERS_LIMIT = 8;

/** 数据目录里记录图标一次性操作的文件（只有引擎写） */
export const INDICATOR_STATE_FILE = "indicator-state.json";

export interface IndicatorState {
  /** 至少有一个助手的设置条目处理过（提到了可见部分，或用户已经选过） */
  promoted: boolean;
  /** 由登录拉起时弹过几次开机通知 */
  loginNotices: number;
  /**
   * 处理过的助手 exe（系统的设置条目按 exe 路径区分），最近的在最后。promoted 却一个路径都没记（早期格式）就当任何助手都处理过。
   * 读的时候兼容早期只记一个路径的 promotedHelper。
   */
  promotedHelpers: string[];
}

function defaultIndicatorState(): IndicatorState {
  return { promoted: false, loginNotices: 0, promotedHelpers: [] };
}

function readUtf8(path: string): string {
  return readFileSync(path, "utf8");
}

/** 解析状态文件的内容；不是 JSON、字段不对都当默认值（逐个字段看）。 */
export function parseIndicatorState(text: string): IndicatorState {
  const state = defaultIndicatorState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return state;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return state;
  const record = parsed as Record<string, unknown>;
  if (record.promoted === true) state.promoted = true;
  const notices = record.loginNotices;
  if (typeof notices === "number" && Number.isFinite(notices) && notices > 0) state.loginNotices = Math.floor(notices);
  const helpers = Array.isArray(record.promotedHelpers) ? record.promotedHelpers : [];
  for (const helper of [...helpers, record.promotedHelper]) {
    if (typeof helper === "string" && helper !== "" && !state.promotedHelpers.includes(helper)) state.promotedHelpers.push(helper);
  }
  state.promotedHelpers = state.promotedHelpers.slice(-PROMOTED_HELPERS_LIMIT);
  return state;
}

/**
 * 读状态（改完要写回时用）：文件没有当默认值、内容坏了当默认值；别的读错误（EBUSY、EPERM、EMFILE……多半是杀毒或索引临时占着）抛出——
 * 这时当默认值再写回，会把记下的 promoted、处理过的助手和通知次数都清掉。
 */
export function loadIndicatorState(dataDir: string, readText: (path: string) => string = readUtf8): IndicatorState {
  let text: string;
  try {
    text = readText(join(dataDir, INDICATOR_STATE_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return defaultIndicatorState();
    throw error;
  }
  return parseIndicatorState(text);
}

/** 宽松地读状态（只用来决定第一次显示带什么）：任何错误都当默认值。 */
export function readIndicatorState(dataDir: string, readText: (path: string) => string = readUtf8): IndicatorState {
  try {
    return loadIndicatorState(dataDir, readText);
  } catch {
    return defaultIndicatorState();
  }
}

/** 原子写状态（临时文件 + rename），读的一方不会看到写了一半的文件。 */
export function writeIndicatorState(dataDir: string, state: IndicatorState): void {
  const path = join(dataDir, INDICATOR_STATE_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  const content: IndicatorState = {
    promoted: state.promoted,
    loginNotices: state.loginNotices,
    promotedHelpers: state.promotedHelpers.slice(-PROMOTED_HELPERS_LIMIT),
  };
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

/**
 * 这个助手的设置条目已经处理过：记过 promoted，且处理过的助手里有它（一个路径都没记、或者不知道当前助手在哪，都当作处理过）。
 */
export function alreadyPromoted(state: IndicatorState, helper: string | null, platform: NodeJS.Platform): boolean {
  if (!state.promoted) return false;
  if (state.promotedHelpers.length === 0 || helper === null) return true;
  return state.promotedHelpers.some((recorded) => samePath(recorded, helper, platform));
}

/** 收到 promoted 后的状态：把当前助手加进处理过的列表（同一路径不分大小写只留一条、挪到最后），最多留 PROMOTED_HELPERS_LIMIT 条。 */
export function withPromotedHelper(state: IndicatorState, helper: string | null, platform: NodeJS.Platform): IndicatorState {
  if (helper === null) return { ...state, promoted: true };
  const others = state.promotedHelpers.filter((recorded) => !samePath(recorded, helper, platform));
  return { ...state, promoted: true, promotedHelpers: [...others, helper].slice(-PROMOTED_HELPERS_LIMIT) };
}

/**
 * 第一次显示时附带的一次性要求：只有 Windows；这个助手的设置条目还没处理过就 promote。
 * 由登录拉起（SCREENMEMO_LAUNCH=login）时带 notice：图标确认处理过就只在前 LOGIN_NOTICE_LIMIT 次带；
 * 没确认（Windows 10 没有这个设置、提到可见区失败或还没试过）每次都带，并提示到「^」里找。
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
  const confirmed = alreadyPromoted(state, helper, platform);
  if (!confirmed) extras.promote = true;
  if (env[ENGINE_ENV.launch] === "login" && (!confirmed || state.loginNotices < LOGIN_NOTICE_LIMIT)) {
    extras.notice = noticeFor(lang, confirmed);
  }
  return extras;
}

const defaultDeps: RecordingIndicatorDeps = {
  showIndicator,
  hideIndicator,
  onNativeEvent,
  helperPath: nativeHelperPath,
  readTextFile: readUtf8,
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

  /** 读出现有状态、改一处、原子写回。读不了（不是文件不存在）就这次不写：当默认值写回会把记下的东西清掉 */
  const saveState = (change: (state: IndicatorState) => IndicatorState, what: string) => {
    let state: IndicatorState;
    try {
      state = loadIndicatorState(options.dataDir, deps.readTextFile);
    } catch (error) {
      deps.warn(`录制图标：记录${what}失败（读不了现有状态，这次不写）`, error);
      return;
    }
    try {
      writeIndicatorState(options.dataDir, change(state));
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
      // 这个助手的条目处理过了，之后不再请求（就算再请求，助手也不会覆盖用户已有的选择）
      saveState((state) => withPromotedHelper(state, helper, deps.platform), "图标已提到可见区");
      console.info("录制图标：通知区域设置里的条目已处理（提到了可见部分，或保留用户已有的选择）");
    } else if (event.action === "promote-unavailable") {
      // 不记：下次启动再试（Windows 10 没有这个设置，每次只是多等 15 s 的后台线程）
      console.info("录制图标：没能提到通知区域的可见部分（系统不支持或超时），下次启动再试");
    } else if (event.action === "notice-shown") {
      console.info("录制图标：开机通知已交给系统");
    } else if (event.action === "notice-unavailable") {
      deps.warn("录制图标：等不到图标进入通知区域，开机通知没有弹出");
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

  const extras = firstShowExtras(deps.platform, deps.env, readIndicatorState(options.dataDir, deps.readTextFile), lang, helper);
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
