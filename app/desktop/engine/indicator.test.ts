/**
 * 录制图标（引擎侧）：原生助手、spawn、文件监听都用假实现注入，数据目录用临时目录，不碰真实数据、不起真实应用。
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndicatorArgs, NativeEventListener } from "../shared/native.js";
import {
  indicatorArgsFor,
  resolveIndicatorLanguage,
  startRecordingIndicator,
  type RecordingIndicatorDeps,
} from "./indicator.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-indicator-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const APP_EXE = "C:\\Program Files\\ScreenMemoDesktop\\ScreenMemoDesktop.exe";

function fakes(env: NodeJS.ProcessEnv = {}, locale = "en-US") {
  const shown: IndicatorArgs[] = [];
  let hidden = 0;
  const listeners = new Set<NativeEventListener>();
  const spawned: Array<{ command: string; args: string[]; options: SpawnOptions; child: EventEmitter & { unref: () => void; unrefed: boolean } }> = [];
  let watchListener: ((filename: string | null) => void) | undefined;
  let watchClosed = false;
  const warnings: string[] = [];
  const deps: Partial<RecordingIndicatorDeps> = {
    showIndicator: async (args) => {
      shown.push(args);
      return true;
    },
    hideIndicator: async () => {
      hidden += 1;
      return true;
    },
    onNativeEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    spawn: (command, args, options) => {
      const child = Object.assign(new EventEmitter(), {
        unrefed: false,
        unref() {
          child.unrefed = true;
        },
      });
      spawned.push({ command, args, options, child });
      return child as unknown as ChildProcess;
    },
    env,
    systemLocale: () => locale,
    watchDir: (_directory, listener) => {
      watchListener = listener;
      return {
        close() {
          watchClosed = true;
        },
      };
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    warn: (message) => warnings.push(message),
  };
  const emit = (action: string) => {
    for (const listener of [...listeners]) listener({ event: "indicator", action });
  };
  return {
    deps,
    shown,
    spawned,
    warnings,
    emit,
    hiddenCount: () => hidden,
    listenerCount: () => listeners.size,
    configChanged: (filename: string | null = "config.json") => watchListener?.(filename),
    watchClosed: () => watchClosed,
  };
}

describe("录制图标的文案和语言", () => {
  it("config.ui_lang 优先；没有就看系统语言是否中文", () => {
    expect(resolveIndicatorLanguage(dir, "zh-CN")).toBe("zh");
    expect(resolveIndicatorLanguage(dir, "zh-Hant-TW")).toBe("zh");
    expect(resolveIndicatorLanguage(dir, "en-US")).toBe("en");
    expect(resolveIndicatorLanguage(dir, "ja-JP")).toBe("en");

    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "en" }));
    expect(resolveIndicatorLanguage(dir, "zh-CN")).toBe("en");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    expect(resolveIndicatorLanguage(dir, "en-US")).toBe("zh");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "fr" }));
    expect(resolveIndicatorLanguage(dir, "zh-CN")).toBe("zh");
    writeFileSync(join(dir, "config.json"), "{ broken");
    expect(resolveIndicatorLanguage(dir, "en-GB")).toBe("en");
  });

  it("有 SCREENMEMO_APP_EXE 才给「打开」；没有时 openLabel 为 null", () => {
    expect(indicatorArgsFor("zh", { SCREENMEMO_APP_EXE: APP_EXE })).toEqual({
      tooltip: "ScreenMemo 正在录制",
      openLabel: "打开 ScreenMemo",
      stopLabel: "停止录制",
    });
    expect(indicatorArgsFor("en", { SCREENMEMO_APP_EXE: APP_EXE })).toEqual({
      tooltip: "ScreenMemo is recording",
      openLabel: "Open ScreenMemo",
      stopLabel: "Stop recording",
    });
    expect(indicatorArgsFor("en", {}).openLabel).toBeNull();
    expect(indicatorArgsFor("zh", { SCREENMEMO_APP_EXE: "" }).openLabel).toBeNull();
  });
});

describe("startRecordingIndicator", () => {
  it("启动即显示图标，按 config.ui_lang 选文案", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE }, "en-US");
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    expect(f.shown).toEqual([{ tooltip: "ScreenMemo 正在录制", openLabel: "打开 ScreenMemo", stopLabel: "停止录制" }]);
  });

  it("没有 SCREENMEMO_APP_EXE：菜单里没有「打开」，收到 open 也不拉起任何东西", async () => {
    const f = fakes({}, "en-US");
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    expect(f.shown[0].openLabel).toBeNull();
    f.emit("open");
    expect(f.spawned).toHaveLength(0);
  });

  it("「停止录制」原子地写 engine.stop，内容是引擎的 pid（不是当前进程的）", async () => {
    const f = fakes();
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
    f.emit("stop");
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe("4242");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    // 不自己隐藏图标：引擎真正停下时随助手一起消失
    expect(f.hiddenCount()).toBe(0);
  });

  it("「打开 ScreenMemo」用环境变量里的 exe 和参数脱离拉起，不带引擎专用的变量", async () => {
    const env = {
      SCREENMEMO_APP_EXE: APP_EXE,
      SCREENMEMO_APP_ARGS: JSON.stringify(["D:\\app", "--flag"]),
      SCREENMEMO_LAUNCH: "login",
      SCREENMEMO_DATA_DIR: dir,
      ELECTRON_RUN_AS_NODE: "1",
      PATH: "C:\\Windows",
    };
    const f = fakes(env);
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    f.emit("open");
    expect(f.spawned).toHaveLength(1);
    const [{ command, args, options, child }] = f.spawned;
    expect(command).toBe(APP_EXE);
    expect(args).toEqual(["D:\\app", "--flag"]);
    expect(options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: false });
    expect(options.env).toEqual({ SCREENMEMO_DATA_DIR: dir, PATH: "C:\\Windows" });
    expect(child.unrefed).toBe(true);
    // 拉起失败只记日志，不让引擎崩
    child.emit("error", new Error("ENOENT"));
    expect(f.warnings).toContain("从录制图标打开 ScreenMemo 失败");
    // 原环境没被改
    expect(env.SCREENMEMO_LAUNCH).toBe("login");
  });

  it("SCREENMEMO_APP_ARGS 缺省或坏掉时不带参数", async () => {
    for (const appArgs of [undefined, "not json", JSON.stringify([1, 2]), JSON.stringify({ a: 1 })]) {
      const env: NodeJS.ProcessEnv = { SCREENMEMO_APP_EXE: APP_EXE };
      if (appArgs !== undefined) env.SCREENMEMO_APP_ARGS = appArgs;
      const f = fakes(env);
      await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      f.emit("open");
      expect(f.spawned[0].args).toEqual([]);
    }
  });

  it("显示失败不抛错（录制照常），仍返回可 dispose 的句柄", async () => {
    const f = fakes();
    f.deps.showIndicator = async () => {
      throw new Error("helper missing");
    };
    const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.warnings.some((message) => message.startsWith("显示录制图标失败"))).toBe(true);
    indicator.dispose();
    expect(f.hiddenCount()).toBe(1);
  });

  it("dispose：隐藏图标、退订事件、关掉监听；之后的事件不再处理；重复 dispose 无害", async () => {
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    expect(f.listenerCount()).toBe(1);
    indicator.dispose();
    indicator.dispose();
    expect(f.hiddenCount()).toBe(1);
    expect(f.listenerCount()).toBe(0);
    expect(f.watchClosed()).toBe(true);
    f.emit("stop");
    f.emit("open");
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
    expect(f.spawned).toHaveLength(0);
  });

  it("界面切换语言（config.json 变了）后更新图标文案；无关文件和没变的语言不重发", async () => {
    vi.useFakeTimers();
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE }, "en-US");
    const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown.map((args) => args.stopLabel)).toEqual(["Stop recording"]);

    f.configChanged("engine.heartbeat");
    f.configChanged("config.json");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.shown).toHaveLength(1);

    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    f.configChanged("config.json");
    f.configChanged("config.json");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.shown.map((args) => args.stopLabel)).toEqual(["Stop recording", "停止录制"]);

    indicator.dispose();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "en" }));
    f.configChanged("config.json");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.shown).toHaveLength(2);
  });
});
