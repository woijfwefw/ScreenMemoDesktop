/**
 * 录制图标（引擎侧）：原生助手、spawn、文件监听都用假实现注入，数据目录用临时目录，不碰真实数据、不起真实应用。
 */
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, getPriority, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndicatorArgs, IndicatorNotice, NativeEventListener } from "../shared/native.js";
import {
  appEnvironment,
  indicatorArgsFor,
  LOGIN_NOTICE_MARKER,
  macAppBundle,
  platformDefaultDataDir,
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
const HOME = "C:\\Users\\someone";
const APPDATA = "C:\\Users\\someone\\AppData\\Roaming";

function fakes(env: NodeJS.ProcessEnv = {}, locale = "en-US") {
  const shown: IndicatorArgs[] = [];
  let hidden = 0;
  const listeners = new Set<NativeEventListener>();
  const spawned: Array<{ command: string; args: string[]; options: SpawnOptions; child: EventEmitter & { unref: () => void; unrefed: boolean } }> = [];
  let watchListener: ((filename: string | null) => void) | undefined;
  let watchClosed = false;
  const warnings: string[] = [];
  const notices: IndicatorNotice[] = [];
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
    notifyIndicator: async (notice) => {
      notices.push(notice);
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
    notices,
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

describe("Windows：第一次在登录时开始后台录制，弹一条系统通知（通知区域的新图标默认收在「^」里）", () => {
  const marker = () => join(dir, LOGIN_NOTICE_MARKER);

  it("登录拉起、第一次：按界面语言弹通知、记下；之后再登录不再弹", async () => {
    const f = fakes({ SCREENMEMO_LAUNCH: "login", SCREENMEMO_APP_EXE: APP_EXE }, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(await until(() => existsSync(marker()), 2_000)).toBe(true);
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0].title).toBe("ScreenMemo 正在后台录制");
    expect(f.notices[0].text).toContain("^");
    expect(f.notices[0].text).toContain("停止录制");

    const again = fakes({ SCREENMEMO_LAUNCH: "login", SCREENMEMO_APP_EXE: APP_EXE }, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 2 }, again.deps);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(again.notices).toEqual([]);
  });

  it("英文界面：英文文案；标题、正文都在系统通知的长度上限之内（标题 63、正文 255 个字符）", async () => {
    const f = fakes({ SCREENMEMO_LAUNCH: "login" }, "en-US");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, f.deps);
    expect(await until(() => f.notices.length === 1, 2_000)).toBe(true);
    expect(f.notices[0].title).toBe("ScreenMemo is recording in the background");
    expect(f.notices[0].text).toContain("^");
    rmSync(marker(), { force: true });
    const zh = fakes({ SCREENMEMO_LAUNCH: "login" }, "zh-CN");
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, zh.deps);
    expect(await until(() => zh.notices.length === 1, 2_000)).toBe(true);
    for (const notice of [f.notices[0], zh.notices[0]]) {
      expect(notice.title.length).toBeLessThanOrEqual(63);
      expect(notice.text.length).toBeLessThanOrEqual(255);
    }
  });

  it("从应用里开始录制、macOS、图标没显示出来：不弹；通知没弹成：不记，下次登录再试", async () => {
    const fromApp = fakes({ SCREENMEMO_LAUNCH: "app" });
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, fromApp.deps);
    const onMac = fakes({ SCREENMEMO_LAUNCH: "login" });
    onMac.deps.platform = "darwin";
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, onMac.deps);
    const hidden = fakes({ SCREENMEMO_LAUNCH: "login" });
    hidden.deps.showIndicator = async () => { throw new Error("helper missing"); };
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, hidden.deps);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([...fromApp.notices, ...onMac.notices, ...hidden.notices]).toEqual([]);

    const refused = fakes({ SCREENMEMO_LAUNCH: "login" });
    refused.deps.notifyIndicator = async () => false;
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, refused.deps);
    const failing = fakes({ SCREENMEMO_LAUNCH: "login" });
    failing.deps.notifyIndicator = async () => { throw new Error("Unknown native operation: indicatorNotice"); };
    await startRecordingIndicator({ dataDir: dir, enginePid: 1 }, failing.deps);
    expect(await until(() => failing.warnings.includes("录制图标：弹出后台录制的通知失败"), 2_000)).toBe(true);
    expect(existsSync(marker())).toBe(false);
  });
});
