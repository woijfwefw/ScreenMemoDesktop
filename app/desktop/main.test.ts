import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * 薄入口 main.ts：带 --background 时只加载登录启动器。启动器这一支出任何错都不能让入口的 import reject——
 * 否则 Electron 当成主进程未捕获异常弹错误框，接着照常走到 ready，又因为没有窗口一直挂着。
 */

const electron = vi.hoisted(() => ({ app: { exit: vi.fn() } }));
const launcher = vi.hoisted(() => {
  const launchAtLogin = vi.fn(async () => {});
  return { launchAtLogin, module: () => ({ launchAtLogin }) };
});
vi.mock("electron", () => electron);
vi.mock("./login-launch.js", () => launcher.module());
// 完整应用一导入就有副作用（单实例锁、协议、引擎配置）：这里绝不该加载它
vi.mock("./app-main.js", () => {
  throw new Error("带 --background 时不该加载完整应用");
});

const argv = process.argv;

describe("main.ts：--background 分流到登录启动器", () => {
  beforeEach(() => {
    process.argv = [...argv, "--background"];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv = argv;
    vi.doMock("./login-launch.js", () => launcher.module());
    launcher.launchAtLogin.mockReset();
    launcher.launchAtLogin.mockImplementation(async () => {});
    electron.app.exit.mockClear();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("正常：调 launchAtLogin（退出由它负责），入口自己不退出", async () => {
    await import("./main.js");
    expect(launcher.launchAtLogin).toHaveBeenCalledOnce();
    expect(electron.app.exit).not.toHaveBeenCalled();
  });

  it("launchAtLogin 抛错：入口不 reject，以退出码 1 退出", async () => {
    launcher.launchAtLogin.mockImplementation(async () => { throw new Error("ENOENT: mkdir"); });
    await expect(import("./main.js")).resolves.toBeDefined();
    expect(electron.app.exit).toHaveBeenCalledOnce();
    expect(electron.app.exit).toHaveBeenCalledWith(1);
  });

  it("login-launch 模块加载失败：入口不 reject，以退出码 1 退出", async () => {
    vi.doMock("./login-launch.js", () => { throw new Error("Cannot find module"); });
    await expect(import("./main.js")).resolves.toBeDefined();
    expect(launcher.launchAtLogin).not.toHaveBeenCalled();
    expect(electron.app.exit).toHaveBeenCalledWith(1);
  });
});
