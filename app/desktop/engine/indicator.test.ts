/**
 * 录制图标（引擎侧）：原生助手、spawn、文件监听都用假实现注入，数据目录用临时目录，不碰真实数据、不起真实应用。
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndicatorArgs, NativeEventListener } from "../shared/native.js";
import {
  appEnvironment,
  firstShowExtras,
  INDICATOR_STATE_FILE,
  indicatorArgsFor,
  LOGIN_NOTICE_LIMIT,
  platformDefaultDataDir,
  readIndicatorState,
  resolveIndicatorLanguage,
  startRecordingIndicator,
  writeIndicatorState,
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
const HOME = "C:\\Users\\someone";
const APPDATA = "C:\\Users\\someone\\AppData\\Roaming";
const HELPER = "C:\\Users\\someone\\AppData\\Local\\Programs\\ScreenMemoDesktop\\resources\\native\\screenmemo-native.exe";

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
    helperPath: () => HELPER,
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
    platform: "win32",
    homedir: () => HOME,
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

describe("「打开 ScreenMemo」给应用的环境变量", () => {
  it("平台默认数据目录和 paths.ts 同一套算法（不看 SCREENMEMO_DATA_DIR）", () => {
    expect(platformDefaultDataDir("win32", { APPDATA }, HOME)).toBe(APPDATA + "\\ScreenMemoDesktop");
    expect(platformDefaultDataDir("win32", {}, HOME)).toBe(HOME + "\\AppData\\Roaming\\ScreenMemoDesktop");
    expect(platformDefaultDataDir("darwin", {}, "/Users/someone")).toBe("/Users/someone/Library/Application Support/ScreenMemoDesktop");
    expect(platformDefaultDataDir("linux", {}, "/home/someone")).toBe("/home/someone/.local/share/ScreenMemoDesktop");
    expect(platformDefaultDataDir("win32", { APPDATA, SCREENMEMO_DATA_DIR: "D:\\x" }, HOME)).toBe(APPDATA + "\\ScreenMemoDesktop");
  });

  it("等于默认目录（大小写、末尾分隔符、/ 和 \\ 不同也算）就去掉；自定义的保留；RESOURCES 总是去掉", () => {
    const base = { APPDATA, PATH: "C:\\Windows", SCREENMEMO_RESOURCES: "C:\\r" };
    for (const same of [
      APPDATA + "\\ScreenMemoDesktop",
      APPDATA.toLowerCase() + "\\screenmemodesktop\\",
      "C:/Users/someone/AppData/Roaming/ScreenMemoDesktop",
    ]) {
      expect(appEnvironment({ ...base, SCREENMEMO_DATA_DIR: same }, "win32", HOME)).toEqual({ APPDATA, PATH: "C:\\Windows" });
    }
    expect(appEnvironment({ ...base, SCREENMEMO_DATA_DIR: "D:\\ScreenMemoData" }, "win32", HOME)).toEqual({
      APPDATA,
      PATH: "C:\\Windows",
      SCREENMEMO_DATA_DIR: "D:\\ScreenMemoData",
    });

    const mac = "/Users/someone/Library/Application Support/ScreenMemoDesktop";
    expect(appEnvironment({ SCREENMEMO_DATA_DIR: mac }, "darwin", "/Users/someone")).toEqual({});
    expect(appEnvironment({ SCREENMEMO_DATA_DIR: "/Volumes/Data/sm" }, "darwin", "/Users/someone")).toEqual({
      SCREENMEMO_DATA_DIR: "/Volumes/Data/sm",
    });
  });
});

describe("startRecordingIndicator", () => {
  it("启动即显示图标，按 config.ui_lang 选文案", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE }, "en-US");
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    // 不是登录拉起：没有开机通知；还没提到过可见区：带 promote
    expect(f.shown).toEqual([{ tooltip: "ScreenMemo 正在录制", openLabel: "打开 ScreenMemo", stopLabel: "停止录制", promote: true }]);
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
      SCREENMEMO_DATA_DIR: APPDATA + "\\ScreenMemoDesktop",
      SCREENMEMO_RESOURCES: "C:\\Program Files\\ScreenMemoDesktop\\resources",
      ELECTRON_RUN_AS_NODE: "1",
      APPDATA,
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
    // 数据目录是默认值：不带给应用，否则应用会当成自定义数据目录（浏览器宿主改写、诊断标注都会错）
    expect(options.env).toEqual({ APPDATA, PATH: "C:\\Windows" });
    expect(child.unrefed).toBe(true);
    // 拉起失败只记日志，不让引擎崩
    child.emit("error", new Error("ENOENT"));
    expect(f.warnings).toContain("从录制图标打开 ScreenMemo 失败");
    // 原环境没被改
    expect(env.SCREENMEMO_LAUNCH).toBe("login");
  });

  it("用户真的自定义过数据目录：拉起应用时保留 SCREENMEMO_DATA_DIR", async () => {
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE, SCREENMEMO_DATA_DIR: dir, APPDATA });
    await startRecordingIndicator({ dataDir: dir, enginePid: 4242 }, f.deps);
    f.emit("open");
    expect(f.spawned[0].options.env).toEqual({ SCREENMEMO_DATA_DIR: dir, APPDATA });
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

describe("开机自启动：提到通知区域可见部分、开机通知（Windows）", () => {
  const LOGIN = { SCREENMEMO_APP_EXE: APP_EXE, SCREENMEMO_LAUNCH: "login" };
  const ZH_NOTICE = {
    title: "ScreenMemo 正在后台录制",
    text: "登录后已自动开始录制。点击通知区域的 ScreenMemo 图标可以打开或停止。",
  };
  const EN_NOTICE = {
    title: "ScreenMemo is recording in the background",
    text: "Recording started when you signed in. Click the ScreenMemo icon in the notification area to open or stop it.",
  };
  const statePath = () => join(dir, INDICATOR_STATE_FILE);
  const stateFile = () => JSON.parse(readFileSync(statePath(), "utf8")) as unknown;
  const tmpLeft = () => readdirSync(dir).filter((name) => name.endsWith(".tmp"));

  it("登录拉起：前 3 次带开机通知并把次数记进 indicator-state.json，第 4 次起不带", async () => {
    for (let launch = 1; launch <= LOGIN_NOTICE_LIMIT + 1; launch += 1) {
      const f = fakes(LOGIN, "en-US");
      const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      if (launch <= LOGIN_NOTICE_LIMIT) expect(f.shown[0].notice).toEqual(EN_NOTICE);
      else expect(f.shown[0]).not.toHaveProperty("notice");
      expect(stateFile()).toEqual({ promoted: false, loginNotices: Math.min(launch, LOGIN_NOTICE_LIMIT) });
      indicator.dispose();
    }
    expect(LOGIN_NOTICE_LIMIT).toBe(3);
    expect(tmpLeft()).toEqual([]);
    // 不写 config.json（避免和界面并发写）
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it("开机通知的文案跟随界面语言（config.ui_lang，否则系统语言）", async () => {
    const zh = fakes(LOGIN, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, zh.deps);
    expect(zh.shown[0].notice).toEqual(ZH_NOTICE);

    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "en" }));
    const en = fakes(LOGIN, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, en.deps);
    expect(en.shown[0].notice).toEqual(EN_NOTICE);
  });

  it("不是登录拉起（用户打开应用、没有 SCREENMEMO_LAUNCH）：不带开机通知，也不记次数", async () => {
    for (const env of [{ SCREENMEMO_APP_EXE: APP_EXE, SCREENMEMO_LAUNCH: "app" }, { SCREENMEMO_APP_EXE: APP_EXE }]) {
      const f = fakes(env);
      await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      expect(f.shown[0]).not.toHaveProperty("notice");
      expect(f.shown[0].promote).toBe(true);
    }
    expect(existsSync(statePath())).toBe(false);
  });

  it("收到 promoted 就记下（连同助手路径，保留通知次数），之后启动不再请求 promote", async () => {
    const first = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, first.deps);
    expect(first.shown[0].promote).toBe(true);
    first.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 1, promotedHelper: HELPER });
    expect(tmpLeft()).toEqual([]);

    const second = fakes(LOGIN);
    // 同一个 exe，大小写不同也算（Windows 路径不分大小写）
    second.deps.helperPath = () => HELPER.toUpperCase();
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, second.deps);
    expect(second.shown[0]).not.toHaveProperty("promote");
    // 开机通知照常按次数算
    expect(second.shown[0].notice).toEqual(EN_NOTICE);
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelper: HELPER });
  });

  it("提过的是别的助手（安装位置变了、开发版和安装版共用数据目录）：系统里是另一个条目，照样提一次", async () => {
    const DEV = "D:\\dev\\ScreenMemoDesktop\\app\\native\\bin\\screenmemo-native.exe";
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0, promotedHelper: DEV }));
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown[0].promote).toBe(true);
    f.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 0, promotedHelper: HELPER });

    // 没记路径的 promoted（或者不知道当前助手在哪）：当作提过
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0 }));
    const g = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, g.deps);
    expect(g.shown[0]).not.toHaveProperty("promote");
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0, promotedHelper: DEV }));
    const h = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    h.deps.helperPath = () => null;
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, h.deps);
    expect(h.shown[0]).not.toHaveProperty("promote");
  });

  it("收到 promote-unavailable（Windows 10、超时）不写状态，下次启动再试", async () => {
    const first = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, first.deps);
    first.emit("promote-unavailable");
    expect(existsSync(statePath())).toBe(false);

    const second = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, second.deps);
    expect(second.shown[0].promote).toBe(true);
  });

  it("界面切换语言后重新显示只换文案，不再带开机通知和 promote", async () => {
    vi.useFakeTimers();
    const f = fakes(LOGIN, "en-US");
    const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE });

    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    f.configChanged("config.json");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.shown).toHaveLength(2);
    expect(f.shown[1]).toEqual({ tooltip: "ScreenMemo 正在录制", openLabel: "打开 ScreenMemo", stopLabel: "停止录制" });
    // 换语言不算又弹了一次
    expect(stateFile()).toEqual({ promoted: false, loginNotices: 1 });
    indicator.dispose();
  });

  it("状态文件损坏或字段不对时当默认值（逐个字段），并被正常写回", async () => {
    for (const broken of ["{ broken", "[]", "null", JSON.stringify({ promoted: "yes", loginNotices: -2 }), JSON.stringify({ loginNotices: "2" })]) {
      writeFileSync(statePath(), broken);
      expect(readIndicatorState(dir)).toEqual({ promoted: false, loginNotices: 0 });
    }
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: "x", promotedHelper: "" }));
    expect(readIndicatorState(dir)).toEqual({ promoted: true, loginNotices: 0 });
    writeFileSync(statePath(), JSON.stringify({ promoted: 1, loginNotices: 2.7, extra: true, promotedHelper: 3 }));
    expect(readIndicatorState(dir)).toEqual({ promoted: false, loginNotices: 2 });
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 1, promotedHelper: HELPER }));
    expect(readIndicatorState(dir)).toEqual({ promoted: true, loginNotices: 1, promotedHelper: HELPER });

    writeFileSync(statePath(), "{ broken");
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE });
    expect(stateFile()).toEqual({ promoted: false, loginNotices: 1 });
  });

  it("状态原子写：只写认识的字段，不留临时文件", () => {
    const state = Object.assign({ promoted: true, loginNotices: 2 }, { stray: 1 });
    writeIndicatorState(dir, state);
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2 });
    writeIndicatorState(dir, { promoted: true, loginNotices: 2, promotedHelper: HELPER });
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelper: HELPER });
    expect(tmpLeft()).toEqual([]);
  });

  it("写状态失败只记日志：图标照常显示", async () => {
    // 数据目录里同名的是个目录：rename 会失败
    mkdirSync(statePath());
    writeFileSync(join(statePath(), "keep"), "");
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown).toHaveLength(1);
    expect(f.warnings.some((message) => message.startsWith("录制图标：记录开机通知次数失败"))).toBe(true);
    expect(tmpLeft()).toEqual([]);
  });

  it("macOS（菜单栏图标本来就看得见）：不带 promote、不带开机通知，也不写状态", async () => {
    const f = fakes(LOGIN);
    f.deps.platform = "darwin";
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown).toEqual([{ tooltip: "ScreenMemo is recording", openLabel: "Open ScreenMemo", stopLabel: "Stop recording" }]);
    expect(existsSync(statePath())).toBe(false);
    expect(firstShowExtras("darwin", LOGIN, { promoted: false, loginNotices: 0 }, "zh", HELPER)).toEqual({});
    expect(firstShowExtras("linux", LOGIN, { promoted: false, loginNotices: 0 }, "zh", HELPER)).toEqual({});
  });

  it("firstShowExtras：只看平台、SCREENMEMO_LAUNCH、状态和当前助手路径", () => {
    const fresh = { promoted: false, loginNotices: 0 };
    expect(firstShowExtras("win32", LOGIN, fresh, "zh", HELPER)).toEqual({ promote: true, notice: ZH_NOTICE });
    expect(firstShowExtras("win32", LOGIN, { promoted: true, loginNotices: 2 }, "en", HELPER)).toEqual({ notice: EN_NOTICE });
    expect(firstShowExtras("win32", LOGIN, { promoted: true, loginNotices: 3 }, "en", HELPER)).toEqual({});
    expect(firstShowExtras("win32", {}, fresh, "en", HELPER)).toEqual({ promote: true });
    const elsewhere = { promoted: true, loginNotices: 3, promotedHelper: "D:\\other\\screenmemo-native.exe" };
    expect(firstShowExtras("win32", {}, elsewhere, "en", HELPER)).toEqual({ promote: true });
    expect(firstShowExtras("win32", {}, { ...elsewhere, promotedHelper: HELPER.toLowerCase() }, "en", HELPER)).toEqual({});
  });
});
