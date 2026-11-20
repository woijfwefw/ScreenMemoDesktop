import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// macOS 注册前会在数据目录写「正在注册」标记：缺省的 dataDir() 换成临时目录，绝不碰真实数据目录
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLoginItem, LOGIN_ITEM_NAME, LOGIN_ITEM_REASON, LOGIN_ITEM_REGISTERING_FILE, LOGIN_ITEM_REGISTERING_MS,
  loggingLoginItemPort, loginItemRegisteringRecently, MAC_LOGIN_PLIST, MAC_LOGIN_SERVICE, markLoginItemRegistering, plainArgs,
  type LoginItemPort, type LoginItemQuery, type LoginItemWrite,
} from "./login-item.js";

tmp.dir = mkdtempSync(join(tmpdir(), "sm-login-item-"));
afterAll(() => rmSync(tmp.dir, { recursive: true, force: true }));
const markerPath = () => join(tmp.dir, LOGIN_ITEM_REGISTERING_FILE);

const EXE = "C:\\Users\\u\\AppData\\Local\\Programs\\ScreenMemoDesktop\\ScreenMemoDesktop.exe";
const OLD_EXE = "D:\\Apps\\ScreenMemoDesktop\\ScreenMemoDesktop.exe";
const ARGS = ["--background"];

/** Chromium 的 base::CommandLine::GetArgs()：以 --、-、/ 开头（且不只是前缀本身）的是开关，不算参数 */
const chromiumGetArgs = (args: string[]): string[] => args.filter((arg) => !/^(--|-|\/)./.test(arg));

/**
 * 假的 Windows 登录项，语义照 Electron v44 的 browser_win.cc：
 * - Run 键按值名存「程序 + 参数」（原始命令行），StartupApproved 按值名存「是否被用户在系统里关掉」；
 * - get 只返回程序路径（不分大小写）和查询的 path 相同的条目，args 是 registry_launch_cmd.GetArgs()——不含开关，
 *   所以写进去的 --background 读回来是 []；
 * - set 开：写 Run 值，enabled=true 删掉 StartupApproved 里的值（= 允许），false 写成关掉；set 关：两个值都删。
 */
class FakeWindowsPort implements LoginItemPort {
  run = new Map<string, { path: string; args: string[] }>();
  disabled = new Set<string>();
  gets: LoginItemQuery[] = [];
  sets: LoginItemWrite[] = [];

  get(query: LoginItemQuery) {
    this.gets.push(query);
    const launchItems = [...this.run]
      .filter(([, value]) => value.path.toLowerCase() === (query.path ?? "").toLowerCase())
      .map(([name, value]) => ({ name, path: value.path, args: chromiumGetArgs(value.args), scope: "user", enabled: !this.disabled.has(name) }));
    return { openAtLogin: false, launchItems };
  }

  set(settings: LoginItemWrite) {
    this.sets.push(settings);
    const name = settings.name ?? "com.example.default";
    if (settings.openAtLogin) {
      this.run.set(name, { path: settings.path ?? "", args: settings.args ?? [] });
      if (settings.enabled === false) this.disabled.add(name);
      else this.disabled.delete(name);
    } else {
      this.run.delete(name);
      this.disabled.delete(name);
    }
  }
}

function memoryOf(initial: string | null) {
  const box = { value: initial, writes: 0 };
  return { box, memory: { read: () => box.value, write: (path: string | null) => { box.value = path; box.writes += 1; } } };
}

function windowsItem(port: LoginItemPort, previousPath: string | null = null, isPackaged = true) {
  const { box, memory } = memoryOf(previousPath);
  return { box, item: createLoginItem({ platform: "win32", isPackaged, execPath: EXE, port, memory }) };
}

type Registration = "none" | "right" | "wrong-path" | "wrong-args";

/** 按组合准备系统里的现状 */
function arrange(registration: Registration, allowed: boolean) {
  const port = new FakeWindowsPort();
  let previous: string | null = null;
  if (registration === "right") port.run.set(LOGIN_ITEM_NAME, { path: EXE, args: ARGS });
  if (registration === "wrong-path") {
    port.run.set(LOGIN_ITEM_NAME, { path: OLD_EXE, args: ARGS });
    previous = OLD_EXE;
  }
  if (registration === "wrong-args") {
    // 多了一个普通参数（读得回来）；只差开关的读不回来、区分不出，见下面「只差开关」那条
    port.run.set(LOGIN_ITEM_NAME, { path: EXE, args: ["D:\\stale\\app", "--background"] });
    previous = EXE;
  }
  if (registration !== "none" && !allowed) port.disabled.add(LOGIN_ITEM_NAME);
  return { port, previous };
}

describe("Windows：对齐登录项（想要 × 是否已注册 × 路径对不对 × 系统里是否允许）", () => {
  const registered: Registration[] = ["right", "wrong-path", "wrong-args"];

  it("想要开、没注册：注册到当前程序、带 --background、固定值名，允许运行", () => {
    const { port } = arrange("none", true);
    const { item, box } = windowsItem(port);
    const state = item.sync(true);
    expect(port.sets).toEqual([{ openAtLogin: true, path: EXE, args: ARGS, name: LOGIN_ITEM_NAME, enabled: true }]);
    expect(state).toEqual({ supported: true, registered: true, approvedBySystem: true, status: "ok" });
    expect(box.value).toBe(EXE);
    expect(box.writes).toBe(1);
  });

  it("注册之后再对齐（每次启动的 sync_login_item）：Electron 读回的 args 不含 --background，照样认成已注册，不再写", () => {
    const { port } = arrange("none", true);
    const { item, box } = windowsItem(port);
    item.sync(true);
    // 真实 API 读回来的是 GetArgs()：开关被去掉了
    expect(port.get({ path: EXE }).launchItems?.[0].args).toEqual([]);
    const sets = port.sets.length;
    for (let launch = 0; launch < 3; launch += 1) {
      expect(item.sync(true)).toEqual({ supported: true, registered: true, approvedBySystem: true, status: "ok" });
      expect(item.state().status).toBe("ok");
    }
    expect(port.sets).toHaveLength(sets);
    // config.json 里记的路径没变，不重写
    expect(box.writes).toBe(1);
  });

  it("只差开关的条目（被人手改掉了 --background）：Electron 读不出开关，认成已注册，不写", () => {
    const port = new FakeWindowsPort();
    port.run.set(LOGIN_ITEM_NAME, { path: EXE, args: [] });
    const { item } = windowsItem(port, EXE);
    expect(item.sync(true).status).toBe("ok");
    expect(port.sets).toEqual([]);
  });

  it("端口给的是原始参数（带 --background）也能对上", () => {
    const port = new FakeWindowsPort();
    port.run.set(LOGIN_ITEM_NAME, { path: EXE, args: ARGS });
    port.get = (query) => ({ openAtLogin: false, launchItems: query.path === EXE ? [{ name: LOGIN_ITEM_NAME, path: EXE, args: ARGS, scope: "user", enabled: true }] : [] });
    const { item } = windowsItem(port, EXE);
    expect(item.sync(true).status).toBe("ok");
    expect(port.sets).toEqual([]);
  });

  it("plainArgs 照 Chromium 去掉开关：--x、-x、/x；单独的 -- 之后都算普通参数", () => {
    expect(plainArgs(["--background"])).toEqual([]);
    expect(plainArgs(["-x", "/y", "file", "--", "--kept", "/kept"])).toEqual(["file", "--kept", "/kept"]);
    expect(plainArgs(["-", "C:\\a"])).toEqual(["-", "C:\\a"]);
  });

  for (const registration of registered) {
    for (const allowed of [true, false]) {
      const label = `${registration}、系统里${allowed ? "允许" : "已关掉"}`;

      it(`想要开、已注册（${label}）：${registration === "right" ? "不写" : "改写路径 / 参数"}，enabled 沿用系统里的值`, () => {
        const { port, previous } = arrange(registration, allowed);
        const { item, box } = windowsItem(port, previous);
        const state = item.sync(true);
        if (registration === "right") {
          expect(port.sets).toEqual([]);
        } else {
          expect(port.sets).toEqual([{ openAtLogin: true, path: EXE, args: ARGS, name: LOGIN_ITEM_NAME, enabled: allowed }]);
          expect(port.run.get(LOGIN_ITEM_NAME)).toEqual({ path: EXE, args: ARGS });
        }
        // 用户在系统里关掉的，绝不被重新打开
        expect(port.sets.some((write) => write.enabled === true)).toBe(registration !== "right" && allowed);
        expect(port.disabled.has(LOGIN_ITEM_NAME)).toBe(!allowed);
        expect(state).toEqual({
          supported: true, registered: true, approvedBySystem: allowed,
          status: allowed ? "ok" : "disabled-by-system",
        });
        expect(box.value).toBe(EXE);
      });

      it(`想要关、已注册（${label}）：按值名注销，Run 和 StartupApproved 都清掉`, () => {
        const { port, previous } = arrange(registration, allowed);
        const { item, box } = windowsItem(port, previous);
        const state = item.sync(false);
        expect(port.sets).toEqual([{ openAtLogin: false, path: EXE, args: ARGS, name: LOGIN_ITEM_NAME }]);
        expect(port.run.size).toBe(0);
        expect(port.disabled.size).toBe(0);
        expect(state).toEqual({ supported: true, registered: false, approvedBySystem: null, status: "off" });
        expect(box.value).toBeNull();
      });

      it(`只读状态（${label}）：不写系统`, () => {
        const { port, previous } = arrange(registration, allowed);
        const { item } = windowsItem(port, previous);
        expect(item.state()).toEqual({
          supported: true, registered: true, approvedBySystem: allowed,
          status: allowed ? "ok" : "disabled-by-system",
        });
        expect(port.sets).toEqual([]);
      });
    }
  }

  it("想要关、没注册：什么都不写", () => {
    const { port } = arrange("none", true);
    const { item } = windowsItem(port);
    expect(item.sync(false)).toEqual({ supported: true, registered: false, approvedBySystem: null, status: "off" });
    expect(port.sets).toEqual([]);
  });

  it("路径只是大小写不同：当成同一个程序，不改写", () => {
    const port = new FakeWindowsPort();
    port.run.set(LOGIN_ITEM_NAME, { path: EXE.toUpperCase(), args: ARGS });
    const { item } = windowsItem(port, EXE.toUpperCase());
    expect(item.sync(true).status).toBe("ok");
    expect(port.sets).toEqual([]);
  });

  it("别的值名（不是我们注册的）不当成自己的条目", () => {
    const port = new FakeWindowsPort();
    port.run.set("SomethingElse", { path: EXE, args: ARGS });
    const { item } = windowsItem(port);
    expect(item.state().status).toBe("off");
    item.sync(false);
    expect(port.sets).toEqual([]);
    expect(port.run.has("SomethingElse")).toBe(true);
  });

  it("写入失败：status 为 error，带上原因", () => {
    const port = new FakeWindowsPort();
    port.set = () => { throw new Error("拒绝访问"); };
    const { item } = windowsItem(port);
    expect(item.sync(true)).toEqual({ supported: true, registered: false, approvedBySystem: null, status: "error", reason: "拒绝访问" });
  });

  it("写了但系统里读不到（被策略拦掉）：报 error，不假装成功", () => {
    const port = new FakeWindowsPort();
    port.set = (settings) => { port.sets.push(settings); };
    const { item } = windowsItem(port);
    const state = item.sync(true);
    expect(state.status).toBe("error");
    // 自己生成的原因用稳定代码，界面按语言翻译
    expect(state.reason).toBe(LOGIN_ITEM_REASON.notVisibleAfterRegister);
  });

  it("没有可打开的设置页：抛出稳定代码", async () => {
    const item = createLoginItem({ platform: "win32", isPackaged: true, execPath: EXE, port: new FakeWindowsPort() });
    await expect(item.openSystemSettings()).rejects.toThrow(LOGIN_ITEM_REASON.noSystemSettings);
  });

  it("打开系统设置：Windows 启动应用", async () => {
    const opened: string[] = [];
    const item = createLoginItem({ platform: "win32", isPackaged: true, execPath: EXE, port: new FakeWindowsPort(), openExternal: (url) => { opened.push(url); } });
    await item.openSystemSettings();
    expect(opened).toEqual(["ms-settings:startupapps"]);
  });
});

describe("dev 版", () => {
  it("从不调用 setLoginItemSettings（也不读），状态恒为 dev", () => {
    for (const platform of ["win32", "darwin"] as const) {
      const port = new FakeWindowsPort();
      const item = createLoginItem({ platform, isPackaged: false, execPath: EXE, port });
      expect(item.state()).toEqual({ supported: true, registered: false, approvedBySystem: null, status: "dev" });
      expect(item.sync(true).status).toBe("dev");
      expect(item.sync(false).status).toBe("dev");
      expect(port.sets).toEqual([]);
      expect(port.gets).toEqual([]);
    }
  });

  it("SCREENMEMO_LOGIN_ITEM_DEV=1：换成只记日志的假实现，整条路径照样能跑", () => {
    const lines: string[] = [];
    const port = loggingLoginItemPort("win32", (line) => lines.push(line));
    const item = createLoginItem({ platform: "win32", isPackaged: false, execPath: EXE, port, fake: true });
    expect(item.state().status).toBe("off");
    expect(item.sync(true)).toEqual({ supported: true, registered: true, approvedBySystem: true, status: "ok" });
    expect(item.sync(true).status).toBe("ok");
    expect(item.sync(false).status).toBe("off");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("--background");
  });

  it("假实现在 macOS 上：从没注册过报 not-found（和真实系统一样），想要开会注册", () => {
    const lines: string[] = [];
    const port = loggingLoginItemPort("darwin", (line) => lines.push(line));
    const item = createLoginItem({ platform: "darwin", isPackaged: false, execPath: "/x", port, fake: true });
    expect(item.state().status).toBe("off");
    expect(item.sync(true).status).toBe("ok");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(MAC_LOGIN_PLIST);
  });
});

describe("macOS：SMAppService agent", () => {
  /** 语义照 SMAppService：从没注册过的 agent 报 not-found；包里没有 plist 时注册了也还是 not-found */
  class FakeMacPort implements LoginItemPort {
    sets: LoginItemWrite[] = [];
    constructor(public status: string, private plistInBundle = true) {}
    get(query: LoginItemQuery) {
      expect(query).toEqual({ type: "agentService", serviceName: MAC_LOGIN_PLIST });
      return { openAtLogin: this.status === "enabled", status: this.status };
    }
    set(settings: LoginItemWrite) {
      this.sets.push(settings);
      if (!this.plistInBundle) return;
      this.status = settings.openAtLogin ? "enabled" : "not-registered";
    }
  }
  const macItem = (port: LoginItemPort) => createLoginItem({ platform: "darwin", isPackaged: true, execPath: "/Applications/ScreenMemoDesktop.app/Contents/MacOS/ScreenMemoDesktop", port });

  it("serviceName 是 LaunchAgents 下 plist 的文件名（带 .plist），Label 不带", () => {
    expect(MAC_LOGIN_PLIST).toBe("com.fqyw.screenmemo.desktop.login.plist");
    expect(MAC_LOGIN_SERVICE).toBe("com.fqyw.screenmemo.desktop.login");
  });

  it.each([
    ["enabled", { registered: true, approvedBySystem: true, status: "ok" }],
    ["requires-approval", { registered: true, approvedBySystem: false, status: "requires-approval" }],
    // 从没注册过：系统还不知道这个 agent，不是出错
    ["not-found", { registered: false, approvedBySystem: null, status: "off" }],
    ["not-registered", { registered: false, approvedBySystem: null, status: "off" }],
  ])("状态 %s 映射到界面状态", (status, expected) => {
    expect(macItem(new FakeMacPort(status)).state()).toEqual({ supported: true, ...expected });
  });

  it.each(["not-registered", "not-found"])("想要开、状态 %s（没注册 / 全新安装）：用 agentService 注册", (status) => {
    const port = new FakeMacPort(status);
    expect(macItem(port).sync(true)).toEqual({ supported: true, registered: true, approvedBySystem: true, status: "ok" });
    expect(port.sets).toEqual([{ openAtLogin: true, type: "agentService", serviceName: MAC_LOGIN_PLIST }]);
  });

  it("注册之后还是 not-found（包里没有 plist）：报 not-found 带原因代码，之后读状态也一样；想要关后恢复成 off", () => {
    const port = new FakeMacPort("not-found", false);
    const item = macItem(port);
    const expected = { supported: true, registered: false, approvedBySystem: null, status: "not-found", reason: LOGIN_ITEM_REASON.notFoundAfterRegister };
    expect(item.sync(true)).toEqual(expected);
    expect(port.sets).toHaveLength(1);
    expect(item.state()).toEqual(expected);
    expect(item.sync(false)).toEqual({ supported: true, registered: false, approvedBySystem: null, status: "off" });
    expect(port.sets).toHaveLength(1);
  });

  it.each(["enabled", "requires-approval"])("想要开、状态 %s：不重复注册（要求批准的尊重用户）", (status) => {
    const port = new FakeMacPort(status);
    macItem(port).sync(true);
    expect(port.sets).toEqual([]);
  });

  it.each(["enabled", "requires-approval"])("想要关、状态 %s：注销", (status) => {
    const port = new FakeMacPort(status);
    expect(macItem(port).sync(false).status).toBe("off");
    expect(port.sets).toEqual([{ openAtLogin: false, type: "agentService", serviceName: MAC_LOGIN_PLIST }]);
  });

  it.each(["not-registered", "not-found"])("想要关、状态 %s：什么都不写", (status) => {
    const port = new FakeMacPort(status);
    macItem(port).sync(false);
    expect(port.sets).toEqual([]);
  });

  it("打开系统设置：通用 › 登录项", async () => {
    const opened: string[] = [];
    const item = createLoginItem({ platform: "darwin", isPackaged: true, execPath: "/x", port: new FakeMacPort("enabled"), openExternal: (url) => { opened.push(url); } });
    await item.openSystemSettings();
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.LoginItems-Settings.extension"]);
  });

  describe("注册前写「正在注册」标记（launchd 按 RunAtLoad 立刻拉起的那一次不录制）", () => {
    beforeEach(() => rmSync(markerPath(), { force: true }));

    it("register() 之前标记已经写好，内容是当前时间", () => {
      const seen: boolean[] = [];
      const port = new FakeMacPort("not-registered");
      const set = port.set.bind(port);
      port.set = (settings) => { seen.push(existsSync(markerPath())); set(settings); };
      const before = Date.now();
      macItem(port).sync(true);
      expect(seen).toEqual([true]);
      const at = Number(readFileSync(markerPath(), "utf8"));
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    });

    it("dataDir 选项指定写到哪里", () => {
      const other = mkdtempSync(join(tmpdir(), "sm-login-item-dir-"));
      try {
        createLoginItem({ platform: "darwin", isPackaged: true, execPath: "/x", port: new FakeMacPort("not-found"), dataDir: () => other }).sync(true);
        expect(existsSync(join(other, LOGIN_ITEM_REGISTERING_FILE))).toBe(true);
        expect(existsSync(markerPath())).toBe(false);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it.each([
      ["已注册（enabled）想要开", "enabled", true],
      ["要求批准想要开", "requires-approval", true],
      ["想要关", "enabled", false],
    ] as const)("%s：不注册，也不写标记", (_label, status, desired) => {
      macItem(new FakeMacPort(status)).sync(desired);
      expect(existsSync(markerPath())).toBe(false);
    });

    it("Windows 注册不写标记（Run 键不会立刻拉起）", () => {
      windowsItem(new FakeWindowsPort()).item.sync(true);
      expect(existsSync(markerPath())).toBe(false);
    });

    it("写不了标记也照常注册", () => {
      const port = new FakeMacPort("not-registered");
      const item = createLoginItem({ platform: "darwin", isPackaged: true, execPath: "/x", port, dataDir: () => join(tmp.dir, "不存在", "更深") });
      expect(item.sync(true).status).toBe("ok");
    });
  });
});

describe("「正在注册」标记的读取（启动器用）", () => {
  beforeEach(() => rmSync(markerPath(), { force: true }));

  it("没有标记：false", () => {
    expect(loginItemRegisteringRecently(tmp.dir)).toBe(false);
  });

  it("15 秒内：true，标记留着", () => {
    const now = 1_800_000_000_000;
    markLoginItemRegistering(tmp.dir, now - 3_000);
    expect(loginItemRegisteringRecently(tmp.dir, now)).toBe(true);
    expect(loginItemRegisteringRecently(tmp.dir, now + LOGIN_ITEM_REGISTERING_MS - 3_000)).toBe(true);
    expect(existsSync(markerPath())).toBe(true);
  });

  it("过期：false，标记删掉", () => {
    const now = 1_800_000_000_000;
    markLoginItemRegistering(tmp.dir, now - LOGIN_ITEM_REGISTERING_MS - 1);
    expect(loginItemRegisteringRecently(tmp.dir, now)).toBe(false);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("墙钟往回拨很多（标记来自很远的「未来」）：当作过期删掉", () => {
    const now = 1_800_000_000_000;
    markLoginItemRegistering(tmp.dir, now + 10 * 60_000);
    expect(loginItemRegisteringRecently(tmp.dir, now)).toBe(false);
    expect(existsSync(markerPath())).toBe(false);
  });

  it("内容读不出数字：按文件修改时间算", () => {
    writeFileSync(markerPath(), "");
    expect(loginItemRegisteringRecently(tmp.dir)).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(markerPath(), old, old);
    expect(loginItemRegisteringRecently(tmp.dir)).toBe(false);
    expect(existsSync(markerPath())).toBe(false);
  });
});

describe("不支持的平台", () => {
  it("Linux：unsupported，不读也不写", async () => {
    const port = new FakeWindowsPort();
    const item = createLoginItem({ platform: "linux", isPackaged: true, execPath: "/usr/bin/x", port, openExternal: () => {} });
    expect(item.state()).toEqual({ supported: false, registered: false, approvedBySystem: null, status: "unsupported" });
    expect(item.sync(true).status).toBe("unsupported");
    expect(port.sets).toEqual([]);
    expect(port.gets).toEqual([]);
    await expect(item.openSystemSettings()).rejects.toThrow();
  });
});
