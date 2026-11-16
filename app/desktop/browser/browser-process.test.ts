/**
 * 宿主认自己的浏览器进程（复审 host-ext#1）：沿父进程链跳过启动器，找到拉起宿主的浏览器。
 */
import { describe, expect, it } from "vitest";
import { appBundleOf, browserProcessApp, browserProcessOf, isLauncher, parseProcessTable } from "./browser-process.js";

describe("browserProcessOf", () => {
  it("Windows：浏览器 → cmd.exe → node.exe，从 cmd.exe 往上找到浏览器（表外的 Whale 也认）", () => {
    const rows = parseProcessTable([
      "4\t0\tSystem",
      "900\t4\texplorer.exe",
      "1200\t900\twhale.exe",
      "3400\t1200\tcmd.exe",
      "3500\t3400\tnode.exe",
      "garbage line",
      "",
    ].join("\r\n"));
    expect(rows).toHaveLength(5);
    expect(browserProcessOf(rows, 3400, "win32")?.name).toBe("whale.exe");
    // 从宿主自己算起也一样（node、cmd 都是启动器）
    expect(browserProcessOf(rows, 3500, "win32")?.name).toBe("whale.exe");
    expect(browserProcessOf(rows, 1200, "win32")?.name).toBe("whale.exe");
  });

  it("链断了（父进程已经没了）、成环、只有启动器：认不出", () => {
    const rows = [
      { pid: 10, ppid: 11, name: "cmd.exe" },
      { pid: 11, ppid: 10, name: "node.exe" },
      { pid: 20, ppid: 99, name: "cmd.exe" },
    ];
    expect(browserProcessOf(rows, 10, "win32")).toBeNull();
    expect(browserProcessOf(rows, 20, "win32")).toBeNull();
    expect(browserProcessOf(rows, 0, "win32")).toBeNull();
  });

  it("启动器：Windows 按 exe 名、不分大小写；macOS 按可执行文件名，登录 shell 的「-zsh」也算", () => {
    expect(isLauncher("CMD.EXE", "win32")).toBe(true);
    expect(isLauncher("chrome.exe", "win32")).toBe(false);
    expect(isLauncher("/bin/sh", "darwin")).toBe(true);
    expect(isLauncher("-zsh", "darwin")).toBe(true);
    expect(isLauncher("/usr/local/bin/node", "darwin")).toBe(true);
    expect(isLauncher("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "darwin")).toBe(false);
  });

  it("macOS：可执行文件 → 最外层的 .app（辅助进程套在 Framework 里的 .app 也取外面那个）", () => {
    expect(appBundleOf("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe("/Applications/Google Chrome.app");
    expect(appBundleOf("/Applications/Arc.app/Contents/Frameworks/Arc Framework.framework/Helpers/Arc Helper.app/Contents/MacOS/Arc Helper"))
      .toBe("/Applications/Arc.app");
    expect(appBundleOf("/usr/local/bin/chromium")).toBeNull();
  });
});

describe("browserProcessApp", () => {
  it("别的平台不查", async () => {
    expect(await browserProcessApp("linux", process.pid)).toBeNull();
  });

  it.runIf(process.platform === "win32")("Windows：真实查询本进程的父进程链（PowerShell 脚本能跑、输出读得懂）", async () => {
    const app = await browserProcessApp("win32", process.pid);
    expect(app).toMatch(/^[^\\/]+$/);
    expect(app).toBe(app?.toLowerCase());
  }, 30_000);
});
