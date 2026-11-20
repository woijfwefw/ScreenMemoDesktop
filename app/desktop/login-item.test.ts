import { describe, expect, it } from "vitest";
import {
  createLoginItem, LOGIN_ITEM_NAME, loggingLoginItemPort, MAC_LOGIN_SERVICE,
  type LoginItemPort, type LoginItemQuery, type LoginItemWrite,
} from "./login-item.js";

const EXE = "C:\\Users\\u\\AppData\\Local\\Programs\\ScreenMemoDesktop\\ScreenMemoDesktop.exe";
const OLD_EXE = "D:\\Apps\\ScreenMemoDesktop\\ScreenMemoDesktop.exe";
const ARGS = ["--background"];

/**
 * 假的 Windows 登录项，语义照 Electron 的 browser_win.cc：
 * - Run 键按值名存「程序 + 参数」，StartupApproved 按值名存「是否被用户在系统里关掉」；
 * - get 只返回程序路径（不分大小写）和查询的 path 相同的条目；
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
      .map(([name, value]) => ({ name, path: value.path, args: [...value.args], scope: "user", enabled: !this.disabled.has(name) }));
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
  const box = { value: initial };
  return { box, memory: { read: () => box.value, write: (path: string | null) => { box.value = path; } } };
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
    port.run.set(LOGIN_ITEM_NAME, { path: EXE, args: [] });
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
    expect(state.reason).toBeTruthy();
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
});

describe("macOS：SMAppService agent", () => {
  class FakeMacPort implements LoginItemPort {
    sets: LoginItemWrite[] = [];
    constructor(public status: string) {}
    get(query: LoginItemQuery) {
      expect(query).toEqual({ type: "agentService", serviceName: MAC_LOGIN_SERVICE });
      return { openAtLogin: this.status === "enabled", status: this.status };
    }
    set(settings: LoginItemWrite) {
      this.sets.push(settings);
      this.status = settings.openAtLogin ? "enabled" : "not-registered";
    }
  }
  const macItem = (port: LoginItemPort) => createLoginItem({ platform: "darwin", isPackaged: true, execPath: "/Applications/ScreenMemoDesktop.app/Contents/MacOS/ScreenMemoDesktop", port });

  it.each([
    ["enabled", { registered: true, approvedBySystem: true, status: "ok" }],
    ["requires-approval", { registered: true, approvedBySystem: false, status: "requires-approval" }],
    ["not-found", { registered: false, approvedBySystem: null, status: "not-found" }],
    ["not-registered", { registered: false, approvedBySystem: null, status: "off" }],
  ])("状态 %s 映射到界面状态", (status, expected) => {
    expect(macItem(new FakeMacPort(status)).state()).toEqual({ supported: true, ...expected });
  });

  it("想要开、没注册：用 agentService 注册", () => {
    const port = new FakeMacPort("not-registered");
    expect(macItem(port).sync(true).status).toBe("ok");
    expect(port.sets).toEqual([{ openAtLogin: true, type: "agentService", serviceName: MAC_LOGIN_SERVICE }]);
  });

  it.each(["enabled", "requires-approval", "not-found"])("想要开、状态 %s：不重复注册（要求批准的尊重用户）", (status) => {
    const port = new FakeMacPort(status);
    macItem(port).sync(true);
    expect(port.sets).toEqual([]);
  });

  it.each(["enabled", "requires-approval"])("想要关、状态 %s：注销", (status) => {
    const port = new FakeMacPort(status);
    expect(macItem(port).sync(false).status).toBe("off");
    expect(port.sets).toEqual([{ openAtLogin: false, type: "agentService", serviceName: MAC_LOGIN_SERVICE }]);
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
