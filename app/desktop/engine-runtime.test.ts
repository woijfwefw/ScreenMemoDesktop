import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { engineRuntimePaths, openAtLoginAcknowledged, openAtLoginWanted } from "./engine-runtime.js";

const desktopDir = join("D:", "repo", "app", "dist-desktop");

describe("引擎运行时路径（完整应用和登录启动器共用）", () => {
  it("打包版：随包的 node 和引擎入口在 resources/engine 下；「打开 ScreenMemo」直接执行应用程序", () => {
    const resources = join("C:", "Apps", "ScreenMemo", "resources");
    const paths = engineRuntimePaths({
      isPackaged: true, resourcesPath: resources, execPath: "C:\\Apps\\ScreenMemo\\ScreenMemoDesktop.exe",
      appPath: join(resources, "app.asar"), platform: "win32", env: {},
    }, desktopDir);
    expect(paths).toEqual({
      resources,
      nodePath: join(resources, "engine", "node.exe"),
      entryPath: join(resources, "engine", "desktop", "engine", "main.js"),
      appLaunch: { exe: "C:\\Apps\\ScreenMemo\\ScreenMemoDesktop.exe", args: [] },
    });
  });

  it("打包版 macOS：node 没有 .exe；SCREENMEMO_RESOURCES 优先", () => {
    const paths = engineRuntimePaths({
      isPackaged: true, resourcesPath: "/Applications/S.app/Contents/Resources", execPath: "/Applications/S.app/Contents/MacOS/S",
      appPath: "/x", platform: "darwin", env: { SCREENMEMO_RESOURCES: "/custom" },
    }, desktopDir);
    expect(paths.resources).toBe("/custom");
    expect(paths.nodePath).toBe(join("/custom", "engine", "node"));
  });

  it("dev 版：系统 node（可用 SCREENMEMO_NODE 换）、dist-desktop 里的引擎；重新打开是 electron <app 目录>", () => {
    const appPath = join("D:", "repo", "app");
    const paths = engineRuntimePaths({
      isPackaged: false, resourcesPath: "ignored", execPath: "D:\\repo\\app\\node_modules\\electron\\dist\\electron.exe",
      appPath, platform: "win32", env: {},
    }, desktopDir);
    expect(paths).toEqual({
      resources: resolve(desktopDir, ".."),
      nodePath: "node",
      entryPath: join(desktopDir, "engine", "main.js"),
      appLaunch: { exe: "D:\\repo\\app\\node_modules\\electron\\dist\\electron.exe", args: [appPath] },
    });
    expect(engineRuntimePaths({
      isPackaged: false, resourcesPath: "", execPath: "e", appPath, platform: "win32", env: { SCREENMEMO_NODE: "C:\\node\\node.exe" },
    }, desktopDir).nodePath).toBe("C:\\node\\node.exe");
  });
});

describe("open_at_login 的缺省值", () => {
  it("没写过视为开；只有明确的 false 才关", () => {
    expect(openAtLoginWanted({})).toBe(true);
    expect(openAtLoginWanted({ open_at_login: "false" })).toBe(true);
    expect(openAtLoginWanted({ open_at_login: false })).toBe(false);
  });

  it("ack 只认 true", () => {
    expect(openAtLoginAcknowledged({})).toBe(false);
    expect(openAtLoginAcknowledged({ open_at_login_ack: 1 })).toBe(false);
    expect(openAtLoginAcknowledged({ open_at_login_ack: true })).toBe(true);
  });
});
