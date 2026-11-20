/**
 * 录制图标（引擎侧）：原生助手、spawn、文件监听都用假实现注入，数据目录用临时目录，不碰真实数据、不起真实应用。
 */
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, getPriority, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndicatorArgs, NativeEventListener } from "../shared/native.js";
import {
  appEnvironment,
  firstShowExtras,
  INDICATOR_STATE_FILE,
  indicatorArgsFor,
  loadIndicatorState,
  LOGIN_NOTICE_LIMIT,
  macAppBundle,
  parseIndicatorState,
  platformDefaultDataDir,
  PROMOTED_HELPERS_LIMIT,
  readIndicatorState,
  resolveIndicatorLanguage,
  startRecordingIndicator,
  withPromotedHelper,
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
  /** 引擎自己的优先级：缺省和真引擎一样是「低于正常」 */
  const priority = { value: osConstants.priority.PRIORITY_BELOW_NORMAL };
  /** 优先级的变化和拉起子进程按发生顺序记下来 */
  const timeline: string[] = [];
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
      timeline.push(`spawn ${command} @${priority.value}`);
      return child as unknown as ChildProcess;
    },
    getPriority: () => priority.value,
    setPriority: (value) => {
      priority.value = value;
      timeline.push(`priority ${value}`);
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
    priority,
    timeline,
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

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

describe("「打开 ScreenMemo」拉起的应用是正常优先级（引擎自己是「低于正常」）", () => {
  const NORMAL = osConstants.priority.PRIORITY_NORMAL;
  const BELOW_NORMAL = osConstants.priority.PRIORITY_BELOW_NORMAL;

  it("Windows：拉起的那一刻把引擎调回正常，拉起后马上恢复——应用出生时就是正常优先级，不继承「低于正常」", async () => {
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    f.emit("open");
    expect(f.timeline).toEqual([`priority ${NORMAL}`, `spawn ${APP_EXE} @${NORMAL}`, `priority ${BELOW_NORMAL}`]);
    expect(f.priority.value).toBe(BELOW_NORMAL);

    // 引擎本来就不低于正常（降优先级失败过）：不动它
    const normal = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    normal.priority.value = NORMAL;
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, normal.deps);
    normal.emit("open");
    expect(normal.timeline).toEqual([`spawn ${APP_EXE} @${NORMAL}`]);

    // 调不回去（极少见）：照样拉起，只记日志
    const stuck = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    stuck.deps.setPriority = () => { throw new Error("EACCES"); };
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, stuck.deps);
    stuck.emit("open");
    expect(stuck.spawned).toHaveLength(1);
    expect(stuck.warnings).toContain("打开 ScreenMemo 前调回正常优先级失败");
  });

  it.runIf(process.platform === "win32")("真实进程：引擎是「低于正常」时，从图标打开的程序照样是正常优先级，引擎随后恢复「低于正常」", async () => {
    const original = getPriority(0);
    const script = join(dir, "report-priority.cjs");
    const out = join(dir, "priority.txt");
    writeFileSync(script, "require(\"fs\").writeFileSync(process.argv[2], String(require(\"os\").getPriority()));");
    setPriority(0, BELOW_NORMAL);
    try {
      expect(getPriority(0)).toBe(BELOW_NORMAL);
      const f = fakes({ ...process.env, SCREENMEMO_APP_EXE: process.execPath, SCREENMEMO_APP_ARGS: JSON.stringify([script, out]) });
      // 用真的 getPriority / setPriority；真的 spawn，只是不弹控制台窗口
      delete f.deps.getPriority;
      delete f.deps.setPriority;
      f.deps.spawn = (command, args, options) => realSpawn(command, args, { ...options, windowsHide: true });
      await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      f.emit("open");
      expect(await until(() => existsSync(out) && readFileSync(out, "utf8") !== "", 15_000)).toBe(true);
      expect(Number(readFileSync(out, "utf8"))).toBe(NORMAL);
      expect(getPriority(0)).toBe(BELOW_NORMAL);
    } finally {
      setPriority(0, original);
    }
  }, 30_000);
});

describe("macOS：经 LaunchServices 打开应用（launchd 拉起的是 nice 0，引擎直接 exec 会继承 nice 10）", () => {
  const MAC_EXE = "/Applications/ScreenMemoDesktop.app/Contents/MacOS/ScreenMemoDesktop";
  const mac = (env: NodeJS.ProcessEnv) => {
    const f = fakes(env);
    f.deps.platform = "darwin";
    f.deps.homedir = () => "/Users/someone";
    return f;
  };

  it("可执行文件所在的应用包：…/X.app/Contents/MacOS/X → …/X.app；不在应用包里返回 null", () => {
    expect(macAppBundle(MAC_EXE)).toBe("/Applications/ScreenMemoDesktop.app");
    expect(macAppBundle("/Users/someone/dev/app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"))
      .toBe("/Users/someone/dev/app/node_modules/electron/dist/Electron.app");
    expect(macAppBundle("/usr/local/bin/screenmemo")).toBeNull();
    expect(macAppBundle("/Contents/MacOS/X")).toBeNull();
    expect(macAppBundle(APP_EXE)).toBeNull();
  });

  it("用 open -n -a 打开应用包：参数跟在 --args 后，给应用的环境逐个用 --env 带上；不碰引擎的优先级", async () => {
    const f = mac({
      SCREENMEMO_APP_EXE: MAC_EXE,
      SCREENMEMO_APP_ARGS: JSON.stringify(["/Users/someone/dev/app"]),
      SCREENMEMO_LAUNCH: "login",
      HOME: "/Users/someone",
      PATH: "/usr/bin:/bin",
      SCREENMEMO_DATA_DIR: "/Volumes/Data/ScreenMemo",
    });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    f.emit("open");
    expect(f.spawned).toHaveLength(1);
    const [{ command, args, child }] = f.spawned;
    expect(command).toBe("/usr/bin/open");
    expect(args).toEqual([
      "-n", "-a", "/Applications/ScreenMemoDesktop.app",
      "--env", "HOME=/Users/someone", "--env", "PATH=/usr/bin:/bin", "--env", "SCREENMEMO_DATA_DIR=/Volumes/Data/ScreenMemo",
      "--args", "/Users/someone/dev/app",
    ]);
    child.emit("exit", 0, null);
    expect(f.spawned).toHaveLength(1);
    expect(f.timeline.filter((entry) => entry.startsWith("priority"))).toEqual([]);
    expect(f.warnings).toEqual([]);
  });

  it("open 失败（退出码非 0、或者拉不起来）：退回直接拉起可执行文件，只退一次", async () => {
    const failures = [
      (child: EventEmitter) => child.emit("exit", 1, null),
      (child: EventEmitter) => { child.emit("error", new Error("ENOENT")); child.emit("exit", null, null); },
    ];
    for (const fail of failures) {
      const f = mac({ SCREENMEMO_APP_EXE: MAC_EXE, HOME: "/Users/someone" });
      await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      f.emit("open");
      fail(f.spawned[0].child);
      expect(f.spawned.map((entry) => entry.command)).toEqual(["/usr/bin/open", MAC_EXE]);
      expect(f.spawned[1].options).toMatchObject({ detached: true, stdio: "ignore", env: { HOME: "/Users/someone" } });
      expect(f.warnings).toContain("经 LaunchServices 打开 ScreenMemo 失败，改为直接拉起");
    }
  });

  it("可执行文件不在应用包里（自己编的、放在别处的）：直接拉起", async () => {
    const f = mac({ SCREENMEMO_APP_EXE: "/opt/screenmemo/screenmemo" });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    f.emit("open");
    expect(f.spawned.map((entry) => entry.command)).toEqual(["/opt/screenmemo/screenmemo"]);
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
  // 图标还没确认处理过（可能收在「^」里）：正文后面接上去哪找
  const ZH_NOTICE_HINT = { title: ZH_NOTICE.title, text: `${ZH_NOTICE.text}没看到图标的话，点任务栏上的「^」找找。` };
  const EN_NOTICE_HINT = { title: EN_NOTICE.title, text: `${EN_NOTICE.text} If you don't see it, click the ^ arrow on the taskbar.` };
  const statePath = () => join(dir, INDICATOR_STATE_FILE);
  const stateFile = () => JSON.parse(readFileSync(statePath(), "utf8")) as unknown;
  const tmpLeft = () => readdirSync(dir).filter((name) => name.endsWith(".tmp"));

  it("登录拉起、图标确认处理过：前 3 次带开机通知并把次数记进 indicator-state.json，第 4 次起不带", async () => {
    for (let launch = 1; launch <= LOGIN_NOTICE_LIMIT + 1; launch += 1) {
      const f = fakes(LOGIN, "en-US");
      const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      if (launch === 1) {
        // 第一次还没处理过：带 promote，通知里提示到「^」里找；助手报 promoted 后记下
        expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE_HINT });
        f.emit("promoted");
      } else {
        expect(f.shown[0]).not.toHaveProperty("promote");
        if (launch <= LOGIN_NOTICE_LIMIT) expect(f.shown[0].notice).toEqual(EN_NOTICE);
        else expect(f.shown[0]).not.toHaveProperty("notice");
      }
      expect(stateFile()).toEqual({ promoted: true, loginNotices: Math.min(launch, LOGIN_NOTICE_LIMIT), promotedHelpers: [HELPER] });
      indicator.dispose();
    }
    expect(LOGIN_NOTICE_LIMIT).toBe(3);
    expect(tmpLeft()).toEqual([]);
    // 不写 config.json（避免和界面并发写）
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it("登录拉起、图标一直没确认（Windows 10、提到可见区失败）：每次都带开机通知并提示到「^」里找，不受 3 次上限", async () => {
    for (let launch = 1; launch <= LOGIN_NOTICE_LIMIT + 2; launch += 1) {
      const f = fakes(LOGIN, "en-US");
      const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      expect(f.shown[0]).toEqual({ ...indicatorArgsFor("en", LOGIN), promote: true, notice: EN_NOTICE_HINT });
      f.emit("promote-unavailable");
      expect(stateFile()).toEqual({ promoted: false, loginNotices: launch, promotedHelpers: [] });
      indicator.dispose();
    }
  });

  it("开机通知的文案跟随界面语言（config.ui_lang，否则系统语言）", async () => {
    const zh = fakes(LOGIN, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, zh.deps);
    expect(zh.shown[0].notice).toEqual(ZH_NOTICE_HINT);
    zh.emit("promoted");

    const zhConfirmed = fakes(LOGIN, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, zhConfirmed.deps);
    expect(zhConfirmed.shown[0].notice).toEqual(ZH_NOTICE);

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
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 1, promotedHelpers: [HELPER] });
    expect(tmpLeft()).toEqual([]);

    const second = fakes(LOGIN);
    // 同一个 exe，大小写不同也算（Windows 路径不分大小写）
    second.deps.helperPath = () => HELPER.toUpperCase();
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, second.deps);
    expect(second.shown[0]).not.toHaveProperty("promote");
    // 开机通知照常按次数算
    expect(second.shown[0].notice).toEqual(EN_NOTICE);
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelpers: [HELPER] });
    // 又报一次 promoted（例如上次的事件没收到）：同一路径不分大小写只留一条
    second.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelpers: [HELPER.toUpperCase()] });
  });

  it("提过的是别的助手（安装位置变了、开发版和安装版共用数据目录）：系统里是另一个条目，照样提一次", async () => {
    const DEV = "D:\\dev\\ScreenMemoDesktop\\app\\native\\bin\\screenmemo-native.exe";
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0, promotedHelpers: [DEV] }));
    const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown[0].promote).toBe(true);
    f.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: [DEV, HELPER] });

    // 早期只记一个路径的格式（promotedHelper）照样认
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0, promotedHelper: DEV }));
    const legacy = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, legacy.deps);
    expect(legacy.shown[0].promote).toBe(true);
    legacy.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: [DEV, HELPER] });

    // 没记路径的 promoted（或者不知道当前助手在哪）：当作提过
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0 }));
    const g = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, g.deps);
    expect(g.shown[0]).not.toHaveProperty("promote");
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 0, promotedHelpers: [DEV] }));
    const h = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
    h.deps.helperPath = () => null;
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, h.deps);
    expect(h.shown[0]).not.toHaveProperty("promote");
    // 不知道当前助手在哪时收到 promoted：只记 promoted，不往列表里加东西
    h.emit("promoted");
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: [DEV] });
  });

  it("两个助手路径共用一个数据目录、交替运行：各自只请求一次，不会来回覆盖", async () => {
    const DEV = "D:\\dev\\ScreenMemoDesktop\\app\\native\\bin\\screenmemo-native.exe";
    const requested: Array<[string, boolean]> = [];
    for (const helper of [HELPER, DEV, HELPER, DEV, HELPER]) {
      const f = fakes({ SCREENMEMO_APP_EXE: APP_EXE });
      f.deps.helperPath = () => helper;
      const indicator = await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
      requested.push([helper, f.shown[0].promote === true]);
      if (f.shown[0].promote) f.emit("promoted");
      indicator.dispose();
    }
    expect(requested).toEqual([
      [HELPER, true],
      [DEV, true],
      [HELPER, false],
      [DEV, false],
      [HELPER, false],
    ]);
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: [HELPER, DEV] });
  });

  it("处理过的助手最多记 8 条（丢最早的），同一路径不分大小写只留一条、挪到最后", () => {
    expect(PROMOTED_HELPERS_LIMIT).toBe(8);
    let state = readIndicatorState(dir);
    for (let index = 0; index < 10; index += 1) state = withPromotedHelper(state, `C:\\h${index}\\screenmemo-native.exe`, "win32");
    expect(state.promotedHelpers).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((index) => `C:\\h${index}\\screenmemo-native.exe`));
    state = withPromotedHelper(state, "c:\\H5\\SCREENMEMO-NATIVE.EXE", "win32");
    expect(state.promotedHelpers).toEqual([
      ...[2, 3, 4, 6, 7, 8, 9].map((index) => `C:\\h${index}\\screenmemo-native.exe`),
      "c:\\H5\\SCREENMEMO-NATIVE.EXE",
    ]);
    expect(state.promoted).toBe(true);
    // 写回也只写最后 8 条
    writeIndicatorState(dir, { ...state, promotedHelpers: ["a", ...state.promotedHelpers] });
    expect((stateFile() as { promotedHelpers: string[] }).promotedHelpers).toEqual(state.promotedHelpers);
  });

  it("开机通知的结果（notice-shown / notice-unavailable）只记日志，不改状态", async () => {
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    const before = stateFile();
    f.emit("notice-shown");
    f.emit("notice-unavailable");
    expect(stateFile()).toEqual(before);
    expect(f.warnings).toContain("录制图标：等不到图标进入通知区域，开机通知没有弹出");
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
    expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE_HINT });

    writeFileSync(join(dir, "config.json"), JSON.stringify({ ui_lang: "zh" }));
    f.configChanged("config.json");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.shown).toHaveLength(2);
    expect(f.shown[1]).toEqual({ tooltip: "ScreenMemo 正在录制", openLabel: "打开 ScreenMemo", stopLabel: "停止录制" });
    // 换语言不算又弹了一次
    expect(stateFile()).toEqual({ promoted: false, loginNotices: 1, promotedHelpers: [] });
    indicator.dispose();
  });

  it("状态文件损坏或字段不对时当默认值（逐个字段），并被正常写回", async () => {
    const empty = { promoted: false, loginNotices: 0, promotedHelpers: [] };
    for (const broken of ["{ broken", "[]", "null", JSON.stringify({ promoted: "yes", loginNotices: -2 }), JSON.stringify({ loginNotices: "2" })]) {
      writeFileSync(statePath(), broken);
      expect(readIndicatorState(dir)).toEqual(empty);
      // 内容坏了不算读失败：改完要写回时也当默认值
      expect(loadIndicatorState(dir)).toEqual(empty);
    }
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: "x", promotedHelper: "" }));
    expect(readIndicatorState(dir)).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: [] });
    writeFileSync(statePath(), JSON.stringify({ promoted: 1, loginNotices: 2.7, extra: true, promotedHelper: 3, promotedHelpers: "x" }));
    expect(readIndicatorState(dir)).toEqual({ promoted: false, loginNotices: 2, promotedHelpers: [] });
    // 早期只记一个路径的格式
    writeFileSync(statePath(), JSON.stringify({ promoted: true, loginNotices: 1, promotedHelper: HELPER }));
    expect(readIndicatorState(dir)).toEqual({ promoted: true, loginNotices: 1, promotedHelpers: [HELPER] });
    // 列表里不是字符串的、空的、重复的都去掉；两种格式都有就合起来；多于 8 条只留最后 8 条
    expect(
      parseIndicatorState(JSON.stringify({ promoted: true, promotedHelpers: ["a", 1, "", null, "a", "b"], promotedHelper: "c" })),
    ).toEqual({ promoted: true, loginNotices: 0, promotedHelpers: ["a", "b", "c"] });
    const many = Array.from({ length: 10 }, (_, index) => `h${index}`);
    expect(parseIndicatorState(JSON.stringify({ promotedHelpers: many })).promotedHelpers).toEqual(many.slice(-8));

    writeFileSync(statePath(), "{ broken");
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE_HINT });
    expect(stateFile()).toEqual({ promoted: false, loginNotices: 1, promotedHelpers: [] });
  });

  it("状态原子写：只写认识的字段，不留临时文件", () => {
    const state = Object.assign({ promoted: true, loginNotices: 2, promotedHelpers: [] }, { stray: 1 });
    writeIndicatorState(dir, state);
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelpers: [] });
    writeIndicatorState(dir, { promoted: true, loginNotices: 2, promotedHelpers: [HELPER] });
    expect(stateFile()).toEqual({ promoted: true, loginNotices: 2, promotedHelpers: [HELPER] });
    expect(tmpLeft()).toEqual([]);
  });

  it("读状态遇到临时的 I/O 错误（EBUSY 等，不是文件不存在）：这次不写，记下的 promoted、助手和次数都不丢", async () => {
    const recorded = { promoted: true, loginNotices: 2, promotedHelpers: [HELPER] };
    writeFileSync(statePath(), JSON.stringify(recorded));
    const busy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    const f = fakes(LOGIN);
    f.deps.readTextFile = (path) => {
      if (path === statePath()) throw busy;
      return readFileSync(path, "utf8");
    };
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    // 决定第一次显示带什么时宽松地当默认值：图标照常显示，带上 promote 和通知（宁可多做一次，不会少）
    expect(f.shown).toHaveLength(1);
    expect(f.shown[0]).toMatchObject({ promote: true, notice: EN_NOTICE_HINT });
    f.emit("promoted");
    expect(stateFile()).toEqual(recorded);
    expect(f.warnings.filter((message) => message.includes("读不了现有状态，这次不写"))).toHaveLength(2);
    expect(f.warnings.some((message) => message.startsWith("录制图标：记录开机通知次数失败"))).toBe(true);
    expect(tmpLeft()).toEqual([]);
    expect(() => loadIndicatorState(dir, () => {
      throw busy;
    })).toThrow(busy);
    expect(readIndicatorState(dir, () => {
      throw busy;
    })).toEqual({ promoted: false, loginNotices: 0, promotedHelpers: [] });
    // 文件不存在不算错误
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    expect(loadIndicatorState(dir, () => {
      throw missing;
    })).toEqual({ promoted: false, loginNotices: 0, promotedHelpers: [] });
  });

  it("状态文件读不了（同名的是个目录）：这次不写，图标照常显示", async () => {
    mkdirSync(statePath());
    writeFileSync(join(statePath(), "keep"), "");
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown).toHaveLength(1);
    expect(f.warnings.some((message) => message.startsWith("录制图标：记录开机通知次数失败"))).toBe(true);
    expect(readdirSync(statePath())).toEqual(["keep"]);
    expect(tmpLeft()).toEqual([]);
  });

  it("写状态失败只记日志：图标照常显示", async () => {
    // 临时文件的路径被一个目录占着：写临时文件会失败
    const temporary = `${statePath()}.${process.pid}.tmp`;
    mkdirSync(temporary);
    const f = fakes(LOGIN);
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown).toHaveLength(1);
    expect(f.warnings).toContain("录制图标：记录开机通知次数失败");
    expect(existsSync(statePath())).toBe(false);
  });

  it("macOS（菜单栏图标本来就看得见）：不带 promote、不带开机通知，也不写状态", async () => {
    const f = fakes(LOGIN);
    f.deps.platform = "darwin";
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(f.shown).toEqual([{ tooltip: "ScreenMemo is recording", openLabel: "Open ScreenMemo", stopLabel: "Stop recording" }]);
    expect(existsSync(statePath())).toBe(false);
    const fresh = { promoted: false, loginNotices: 0, promotedHelpers: [] };
    expect(firstShowExtras("darwin", LOGIN, fresh, "zh", HELPER)).toEqual({});
    expect(firstShowExtras("linux", LOGIN, fresh, "zh", HELPER)).toEqual({});
  });

  it("firstShowExtras：只看平台、SCREENMEMO_LAUNCH、状态和当前助手路径", () => {
    const fresh = { promoted: false, loginNotices: 0, promotedHelpers: [] };
    expect(firstShowExtras("win32", LOGIN, fresh, "zh", HELPER)).toEqual({ promote: true, notice: ZH_NOTICE_HINT });
    expect(firstShowExtras("win32", LOGIN, { promoted: true, loginNotices: 2, promotedHelpers: [HELPER] }, "en", HELPER)).toEqual({
      notice: EN_NOTICE,
    });
    expect(firstShowExtras("win32", LOGIN, { promoted: true, loginNotices: 3, promotedHelpers: [HELPER] }, "en", HELPER)).toEqual({});
    // 早期格式：promoted 却没记路径，当作处理过
    expect(firstShowExtras("win32", LOGIN, { promoted: true, loginNotices: 3, promotedHelpers: [] }, "en", HELPER)).toEqual({});
    expect(firstShowExtras("win32", {}, fresh, "en", HELPER)).toEqual({ promote: true });
    // 没确认过（Windows 10 每次都是 promote-unavailable）：通知不受次数上限
    expect(firstShowExtras("win32", LOGIN, { ...fresh, loginNotices: 40 }, "zh", HELPER)).toEqual({ promote: true, notice: ZH_NOTICE_HINT });
    const elsewhere = { promoted: true, loginNotices: 3, promotedHelpers: ["D:\\other\\screenmemo-native.exe"] };
    expect(firstShowExtras("win32", {}, elsewhere, "en", HELPER)).toEqual({ promote: true });
    expect(firstShowExtras("win32", LOGIN, elsewhere, "en", HELPER)).toEqual({ promote: true, notice: EN_NOTICE_HINT });
    const both = { ...elsewhere, promotedHelpers: [...elsewhere.promotedHelpers, HELPER.toLowerCase()] };
    expect(firstShowExtras("win32", LOGIN, both, "en", HELPER)).toEqual({});
  });
});
