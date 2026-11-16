/**
 * 宿主认自己的浏览器进程（复审 host-ext#1）：沿父进程链跳过启动器，找到拉起宿主的浏览器。
 */
import { describe, expect, it } from "vitest";
import { appBundleOf, BrowserAppLookup, browserProcessApp, browserProcessOf, isLauncher, parseProcessTable } from "./browser-process.js";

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

describe("BrowserAppLookup（复审 host-ext#1 跟进：查到 null 不当最终结果）", () => {
  /** 手动推进的定时器：记下排了哪些延迟，fire() 跑最早排的那个 */
  function manualTimers() {
    const queue: { callback: () => void; ms: number; id: number }[] = [];
    let next = 0;
    return {
      queue,
      timers: {
        set: (callback: () => void, ms: number) => {
          const id = next++;
          queue.push({ callback, ms, id });
          return id;
        },
        clear: (timer: unknown) => {
          const index = queue.findIndex((entry) => entry.id === timer);
          if (index >= 0) queue.splice(index, 1);
        },
      },
      async fire() {
        const entry = queue.shift();
        entry?.callback();
        // 让重查的 Promise 跑完
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      },
    };
  }

  it("第一次查不到（PowerShell 超时）：按 30 秒、2 分钟、10 分钟重查，查到了交给 onFound，之后不再查", async () => {
    const answers: (string | null | Error)[] = [null, null, "firefox.exe"];
    let calls = 0;
    const clock = manualTimers();
    const lookup = new BrowserAppLookup(async () => {
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      return answer ?? null;
    }, [30_000, 120_000, 600_000], clock.timers);
    const found: string[] = [];
    lookup.onFound((app) => found.push(app));
    expect(await lookup.first()).toBeNull();
    // 第一次的结果只查一次
    expect(await lookup.first()).toBeNull();
    expect(calls).toBe(1);
    expect(clock.queue.map((entry) => entry.ms)).toEqual([30_000]);
    await clock.fire();
    expect(calls).toBe(2);
    expect(found).toEqual([]);
    expect(clock.queue.map((entry) => entry.ms)).toEqual([120_000]);
    await clock.fire();
    expect(calls).toBe(3);
    expect(found).toEqual(["firefox.exe"]);
    expect(clock.queue).toEqual([]);
  });

  it("查询抛错也当查不到；重查次数有上限；宿主退出后不再查；第一次就查到了不重查", async () => {
    let calls = 0;
    const clock = manualTimers();
    const failing = new BrowserAppLookup(async () => {
      calls += 1;
      throw new Error("powershell.exe blocked");
    }, [10, 20], clock.timers);
    expect(await failing.first()).toBeNull();
    await clock.fire();
    await clock.fire();
    expect(calls).toBe(3);
    expect(clock.queue).toEqual([]);

    const stopped = new BrowserAppLookup(async () => null, [10], clock.timers);
    await stopped.first();
    expect(clock.queue).toHaveLength(1);
    stopped.stop();
    expect(clock.queue).toEqual([]);

    let ok = 0;
    const direct = new BrowserAppLookup(async () => {
      ok += 1;
      return "chrome.exe";
    }, [10], clock.timers);
    expect(await direct.first()).toBe("chrome.exe");
    expect(ok).toBe(1);
    expect(clock.queue).toEqual([]);
  });

  it("重查先查到、onFound 后来才设：设的时候立刻回调", async () => {
    const clock = manualTimers();
    let calls = 0;
    const lookup = new BrowserAppLookup(async () => (calls++ === 0 ? null : "thorium.exe"), [10], clock.timers);
    await lookup.first();
    await clock.fire();
    const found: string[] = [];
    lookup.onFound((app) => found.push(app));
    expect(found).toEqual(["thorium.exe"]);
  });
});
