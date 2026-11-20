import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_ENV } from "../engine-spawn.js";
import {
  hideIndicator,
  onNativeEvent,
  showIndicator,
  type IndicatorArgs,
  type NativeEvent,
  type NativeEventListener,
} from "../shared/native.js";

/**
 * 录制图标（Windows 通知区域 / macOS 菜单栏），由录制引擎在录制期间显示：后台录屏必须看得见。
 * 菜单「停止录制」写 engine.stop（内容是引擎自己的 pid），引擎照常走停止流程，停下时图标随助手一起消失；
 * 「打开 ScreenMemo」拉起 SCREENMEMO_APP_EXE（应用已开着时由 second-instance 把窗口叫到前面）。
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
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
  env: NodeJS.ProcessEnv;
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

/** config.json 写完到读它之间留一点时间，合并连续的几次变化 */
const CONFIG_DEBOUNCE_MS = 300;

const defaultDeps: RecordingIndicatorDeps = {
  showIndicator,
  hideIndicator,
  onNativeEvent,
  spawn: (command, args, options) => spawn(command, args, options),
  env: process.env,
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

function openApp(deps: RecordingIndicatorDeps): void {
  const exe = deps.env[ENGINE_ENV.appExe];
  if (!exe) return;
  // 引擎专用的变量不带给应用：应用不是由登录启动器拉起的，也不该当成 node 跑
  const env: NodeJS.ProcessEnv = { ...deps.env };
  delete env[ENGINE_ENV.launch];
  delete env[ENGINE_ENV.appExe];
  delete env[ENGINE_ENV.appArgs];
  delete env.ELECTRON_RUN_AS_NODE;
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
  let current = indicatorArgsFor(resolveIndicatorLanguage(options.dataDir, deps.systemLocale()), deps.env);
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

  try {
    await deps.showIndicator(current);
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
