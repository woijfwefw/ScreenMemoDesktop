import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 记下所有子进程调用：启动器整个流程只允许拉起引擎这一次，绝不起 PowerShell
const proc = vi.hoisted(() => ({ calls: [] as { fn: string; args: unknown[] }[], child: null as any }));
vi.mock("node:child_process", () => {
  const record = (fn: string) => (...args: unknown[]) => {
    proc.calls.push({ fn, args });
    if (fn === "spawn") return proc.child;
    throw new Error(`启动器不应调用 ${fn}`);
  };
  return {
    spawn: record("spawn"), spawnSync: record("spawnSync"), exec: record("exec"), execSync: record("execSync"),
    execFile: record("execFile"), execFileSync: record("execFileSync"), fork: record("fork"),
  };
});
// 不加载真正的 Electron（测试里也没有）
vi.mock("electron", () => ({ app: {}, systemPreferences: {} }));
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnEngineDetached } from "./engine-spawn.js";
import { heartbeatStaleAfterMs } from "./shared/browser-policy.js";
import {
  createLoginItem, LOGIN_ITEM_REGISTERING_FILE, LOGIN_ITEM_REGISTERING_MS, MAC_LOGIN_PLIST, markLoginItemRegistering,
  type LoginItemPort, type LoginItemWrite,
} from "./login-item.js";
import { heartbeatAdvances, runLoginLaunch, runningEngine, type LoginLaunchDeps, type SpawnedEngine } from "./login-launch.js";

/** 缺省采集间隔（5 s）下宿主判断「是否在录」的心跳过期时间：30 s */
const STALE_MS = heartbeatStaleAfterMs(5_000);

const RUNTIME = {
  resources: "C:\\Program Files\\ScreenMemo\\resources",
  nodePath: "C:\\Program Files\\ScreenMemo\\resources\\engine\\node.exe",
  entryPath: "C:\\Program Files\\ScreenMemo\\resources\\engine\\desktop\\engine\\main.js",
  appLaunch: { exe: "C:\\Program Files\\ScreenMemo\\ScreenMemoDesktop.exe", args: [] as string[] },
};

class FakeChild extends EventEmitter implements SpawnedEngine {
  pid = 4321;
  unref() {}
}

function setup(overrides: Partial<LoginLaunchDeps> = {}) {
  const child = new FakeChild();
  const exits: number[] = [];
  const logs: string[] = [];
  const spawnEngine = vi.fn((_options: Parameters<LoginLaunchDeps["spawnEngine"]>[0]) => child as SpawnedEngine);
  const screenAccess = vi.fn(() => "granted");
  // 确认心跳在走时的等待：缺省立刻返回、心跳不动（真等会让测试慢上几十秒）
  const sleep = vi.fn(async (_ms: number) => {});
  const deps: LoginLaunchDeps = {
    platform: "win32",
    readConfig: () => ({ open_at_login: true, open_at_login_ack: true }),
    screenAccess,
    dataDir: () => tmp.dir,
    runtime: () => RUNTIME,
    spawnEngine,
    exit: (code) => { exits.push(code); },
    log: (line) => { logs.push(line); },
    sleep,
    ...overrides,
  };
  return { deps, child, exits, logs, spawnEngine, screenAccess, sleep };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("登录启动器", () => {
  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-login-"));
    proc.calls = [];
    proc.child = null;
  });
  afterEach(() => {
    rmSync(tmp.dir, { recursive: true, force: true });
    expect(proc.calls.filter((call) => call.fn !== "spawn")).toEqual([]);
    expect(proc.calls.some((call) => /powershell|pwsh/i.test(String(call.args[0])))).toBe(false);
  });

  it.each([
    ["设置关了", { open_at_login: false, open_at_login_ack: true }],
    ["用户还没看到过这个选择（未 ack）", { open_at_login: true }],
    ["什么都没写过（缺省开，但未 ack）", {}],
    ["ack 不是 true", { open_at_login: true, open_at_login_ack: "yes" }],
  ])("%s：不拉起引擎，退出码 0", async (_label, config) => {
    const { deps, exits, spawnEngine } = setup({ readConfig: () => config });
    await expect(runLoginLaunch(deps)).resolves.toBe(0);
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(exits).toEqual([0]);
  });

  it("open_at_login 没写过但已 ack：按缺省开处理，拉起引擎", async () => {
    const { deps, child, spawnEngine } = setup({ readConfig: () => ({ open_at_login_ack: true }) });
    const run = runLoginLaunch(deps);
    child.emit("spawn");
    await expect(run).resolves.toBe(0);
    expect(spawnEngine).toHaveBeenCalledOnce();
  });

  it("读配置出错：当成没开，不拉起", async () => {
    const { deps, spawnEngine, exits } = setup({ readConfig: () => { throw new Error("坏了"); } });
    await runLoginLaunch(deps);
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(exits).toEqual([0]);
  });

  it.each(["denied", "not-determined", "restricted", "unknown"])("macOS 屏幕录制授权是 %s：不拉起、不弹授权，只记日志", async (access) => {
    const { deps, exits, spawnEngine, logs } = setup({ platform: "darwin", screenAccess: vi.fn(() => access) });
    await expect(runLoginLaunch(deps)).resolves.toBe(0);
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(exits).toEqual([0]);
    expect(logs.join("\n")).toContain(access);
  });

  it("macOS 已授权：拉起", async () => {
    const { deps, child, spawnEngine, screenAccess } = setup({ platform: "darwin" });
    const run = runLoginLaunch(deps);
    child.emit("spawn");
    await expect(run).resolves.toBe(0);
    expect(screenAccess).toHaveBeenCalledOnce();
    expect(spawnEngine).toHaveBeenCalledOnce();
  });

  it("Windows 不查屏幕录制授权", async () => {
    const { deps, child, screenAccess } = setup();
    const run = runLoginLaunch(deps);
    child.emit("spawn");
    await run;
    expect(screenAccess).not.toHaveBeenCalled();
  });

  it("等到子进程的 spawn 事件才退出，退出码 0；参数按约定传给 spawnEngineDetached", async () => {
    const { deps, child, exits, spawnEngine, logs } = setup();
    const run = runLoginLaunch(deps);
    await flush();
    await flush();
    expect(exits).toEqual([]);
    expect(spawnEngine).toHaveBeenCalledWith({
      nodePath: RUNTIME.nodePath,
      entryPath: RUNTIME.entryPath,
      dataDir: tmp.dir,
      launch: "login",
      appLaunch: RUNTIME.appLaunch,
      env: { SCREENMEMO_RESOURCES: RUNTIME.resources },
    });
    child.emit("spawn");
    await expect(run).resolves.toBe(0);
    expect(exits).toEqual([0]);
    expect(logs.join("\n")).toContain("由登录启动");
  });

  it("子进程 error 事件：记日志，退出码 1", async () => {
    const { deps, child, exits, logs } = setup();
    const run = runLoginLaunch(deps);
    child.emit("error", new Error("ENOENT node.exe"));
    await expect(run).resolves.toBe(1);
    expect(exits).toEqual([1]);
    expect(logs.join("\n")).toContain("ENOENT node.exe");
  });

  it("拉起时同步抛错：退出码 1", async () => {
    const { deps, exits } = setup({ spawnEngine: () => { throw new Error("EACCES"); } });
    await expect(runLoginLaunch(deps)).resolves.toBe(1);
    expect(exits).toEqual([1]);
  });

  it("spawn / error 都等不到：超时后退出码 1，只退出一次", async () => {
    const { deps, child, exits } = setup({ timeoutMs: 5 });
    await expect(runLoginLaunch(deps)).resolves.toBe(1);
    child.emit("spawn");
    expect(exits).toEqual([1]);
  });

  it("日志写不了也照常退出", async () => {
    const { deps, exits } = setup({ readConfig: () => ({}), log: () => { throw new Error("磁盘满"); } });
    await expect(runLoginLaunch(deps)).resolves.toBe(0);
    expect(exits).toEqual([0]);
  });

  it("接真实的 spawnEngineDetached：detached、隐藏窗口、环境变量齐全、先删 engine.stop；只起这一个子进程", async () => {
    const child = new FakeChild();
    proc.child = child;
    writeFileSync(join(tmp.dir, "engine.stop"), "123");
    const { deps, exits } = setup({ spawnEngine: spawnEngineDetached });
    const run = runLoginLaunch(deps);
    expect(existsSync(join(tmp.dir, "engine.stop"))).toBe(false);
    expect(proc.calls).toHaveLength(1);
    const [command, args, options] = proc.calls[0].args as [string, string[], any];
    expect(command).toBe(RUNTIME.nodePath);
    expect(args).toEqual([RUNTIME.entryPath]);
    expect(options).toMatchObject({ cwd: tmp.dir, detached: true, windowsHide: true });
    expect(options.env).toMatchObject({
      SCREENMEMO_DATA_DIR: tmp.dir,
      SCREENMEMO_RESOURCES: RUNTIME.resources,
      SCREENMEMO_LAUNCH: "login",
      SCREENMEMO_APP_EXE: RUNTIME.appLaunch.exe,
      SCREENMEMO_APP_ARGS: "[]",
    });
    expect(exits).toEqual([]);
    child.emit("spawn");
    await expect(run).resolves.toBe(0);
    expect(exits).toEqual([0]);
  });

  describe("同一数据目录已有引擎在跑", () => {
    const NOW = 1_800_000_000_000;
    /** 这次开机在一小时前 */
    const BOOT = NOW - 3_600_000;
    const heartbeatFile = () => join(tmp.dir, "engine.heartbeat");
    const writeEngine = (pid: number, heartbeat: string | null) => {
      writeFileSync(join(tmp.dir, "engine.pid"), String(pid));
      if (heartbeat !== null) writeFileSync(heartbeatFile(), heartbeat);
    };
    const timing = { now: () => NOW, bootTime: () => BOOT };
    /** 真在跑的引擎：每次等待之后心跳都往前走一步 */
    const ticking = (start: number) => {
      let beat = start;
      return vi.fn(async (_ms: number) => { beat += 5_000; writeFileSync(heartbeatFile(), String(beat)); });
    };

    it("engine.pid 的进程活着（就是本进程，真的 process.kill(pid, 0)）+ 心跳新鲜且还在走：不拉起，记一行，退出码 0；不起 PowerShell", async () => {
      writeEngine(process.pid, String(Date.now() - 2_000));
      const sleep = vi.fn(async () => { writeFileSync(heartbeatFile(), String(Date.now())); });
      const { deps, exits, spawnEngine, logs } = setup({ sleep });
      await expect(runLoginLaunch(deps)).resolves.toBe(0);
      expect(spawnEngine).not.toHaveBeenCalled();
      expect(exits).toEqual([0]);
      expect(sleep).toHaveBeenCalledOnce();
      expect(logs.join("\n")).toContain(`录制引擎已在运行（pid ${process.pid}）`);
      expect(proc.calls).toEqual([]);
    });

    it("注销后马上重新登录：旧心跳还新鲜、旧 pid 被新进程复用，但心跳不再走——等到心跳过期后照常拉起", async () => {
      writeEngine(777, String(NOW - 4_000));
      const { deps, child, spawnEngine, sleep, logs } = setup({ ...timing, processState: () => "alive" });
      const run = runLoginLaunch(deps);
      await vi.waitFor(() => expect(spawnEngine).toHaveBeenCalledOnce());
      child.emit("spawn");
      await expect(run).resolves.toBe(0);
      // 只等到这次看到的心跳过期为止：(30 s − 4 s) / 0.5 s
      const waited = sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
      expect(waited).toBe(STALE_MS - 4_000);
      expect(logs.join("\n")).toContain("心跳没再更新");
    });

    it("等的时候心跳被删了（引擎正在停）：照常拉起", async () => {
      writeEngine(777, String(NOW - 1_000));
      const sleep = vi.fn(async () => { rmSync(heartbeatFile(), { force: true }); });
      const { deps, child, spawnEngine } = setup({ ...timing, processState: () => "alive", sleep });
      const run = runLoginLaunch(deps);
      await vi.waitFor(() => expect(spawnEngine).toHaveBeenCalledOnce());
      child.emit("spawn");
      await expect(run).resolves.toBe(0);
      expect(sleep).toHaveBeenCalledOnce();
    });

    it("采集间隔按配置算：间隔 20 s 时 40 s 前的心跳还算新鲜，心跳在走就不拉起", async () => {
      writeEngine(777, String(NOW - 40_000));
      const { deps, spawnEngine } = setup({
        ...timing, processState: () => "alive", sleep: ticking(NOW - 40_000),
        readConfig: () => ({ open_at_login: true, open_at_login_ack: true, capture_interval_ms: 20_000 }),
      });
      await expect(runLoginLaunch(deps)).resolves.toBe(0);
      expect(spawnEngine).not.toHaveBeenCalled();
    });

    it.each([
      ["进程已经没了", "gone", String(NOW - 5_000)],
      ["没有权限碰它（EPERM）：登录时不会已有提升权限的引擎，多半是 pid 被系统进程复用", "denied", String(NOW - 5_000)],
      ["缺省采集间隔下心跳 40 秒前（超过 max(30 s, 3 × 间隔)）", "alive", String(NOW - 40_000)],
      ["心跳比现在还晚 10 分钟（墙钟被往回拨）", "alive", String(NOW + 10 * 60_000)],
      ["心跳是上一次开机写的（pid 被别的进程复用）", "alive", String(BOOT - 60_000)],
      ["心跳写着 0（引擎退出时没删掉）", "alive", "0"],
      ["没有心跳文件（引擎刚起来、或已经停下）", "alive", null],
    ] as const)("%s：不等，照常拉起", async (_label, state, heartbeat) => {
      writeEngine(777, heartbeat);
      // 就算之后心跳会走，看第一眼就不像在跑的也不去等
      const sleep = ticking(NOW);
      const { deps, child, spawnEngine } = setup({ ...timing, processState: () => state, sleep });
      const run = runLoginLaunch(deps);
      child.emit("spawn");
      await expect(run).resolves.toBe(0);
      expect(spawnEngine).toHaveBeenCalledOnce();
      expect(sleep).not.toHaveBeenCalled();
    });

    it("没有 engine.pid：照常拉起，不查进程", async () => {
      const processState = vi.fn(() => "alive" as const);
      const { deps, child, spawnEngine } = setup({ ...timing, processState });
      const run = runLoginLaunch(deps);
      child.emit("spawn");
      await run;
      expect(spawnEngine).toHaveBeenCalledOnce();
      expect(processState).not.toHaveBeenCalled();
    });

    it("心跳内容读不出数字（正好在写）：按文件修改时间算", () => {
      writeEngine(process.pid, "");
      expect(runningEngine(tmp.dir)?.pid).toBe(process.pid);
      expect(runningEngine(tmp.dir, { now: Date.now() + STALE_MS + 60_000 })).toBeNull();
    });

    it("heartbeatAdvances 不看墙钟、只按次数等：最多等到看到的心跳过期", async () => {
      writeEngine(777, String(NOW - 10_000));
      const sleep = vi.fn(async (_ms: number) => {});
      await expect(heartbeatAdvances(tmp.dir, { pid: 777, beat: NOW - 10_000 }, { now: NOW, staleAfterMs: 30_000, sleep, pollMs: 1_000 }))
        .resolves.toBe(false);
      expect(sleep).toHaveBeenCalledTimes(20);
      // 心跳稍晚于现在（时钟误差之内）：最多等 staleAfterMs
      sleep.mockClear();
      await expect(heartbeatAdvances(tmp.dir, { pid: 777, beat: NOW + 3_000 }, { now: NOW, staleAfterMs: 30_000, sleep, pollMs: 1_000 }))
        .resolves.toBe(false);
      expect(sleep).toHaveBeenCalledTimes(30);
    });
  });

  describe("macOS 刚注册登录项（login-item.registering）", () => {
    const marker = () => join(tmp.dir, LOGIN_ITEM_REGISTERING_FILE);

    it("15 秒内的标记：不拉起、不查授权，退出码 0，标记留着", async () => {
      const now = Date.now();
      markLoginItemRegistering(tmp.dir, now - 3_000);
      const { deps, exits, spawnEngine, screenAccess, logs } = setup({ platform: "darwin", now: () => now });
      await expect(runLoginLaunch(deps)).resolves.toBe(0);
      expect(spawnEngine).not.toHaveBeenCalled();
      expect(screenAccess).not.toHaveBeenCalled();
      expect(exits).toEqual([0]);
      expect(logs.join("\n")).toContain("刚注册登录项");
      expect(existsSync(marker())).toBe(true);
    });

    it("过期的标记：删掉，照常拉起", async () => {
      const now = Date.now();
      markLoginItemRegistering(tmp.dir, now - LOGIN_ITEM_REGISTERING_MS - 1_000);
      const { deps, child, spawnEngine } = setup({ platform: "darwin", now: () => now });
      const run = runLoginLaunch(deps);
      child.emit("spawn");
      await expect(run).resolves.toBe(0);
      expect(spawnEngine).toHaveBeenCalledOnce();
      expect(existsSync(marker())).toBe(false);
    });

    it("设置关着时也会清掉过期标记", async () => {
      markLoginItemRegistering(tmp.dir, Date.now() - 10 * 60_000);
      const { deps, spawnEngine } = setup({ platform: "darwin", readConfig: () => ({ open_at_login: false, open_at_login_ack: true }) });
      await runLoginLaunch(deps);
      expect(spawnEngine).not.toHaveBeenCalled();
      expect(existsSync(marker())).toBe(false);
    });

    it("注册时被 launchd 按 RunAtLoad 立即拉起：不会开始录制", async () => {
      // 假的 SMAppService：register() 时 launchd 立刻拉起 `ScreenMemoDesktop --background`（即启动器）
      const launches: Promise<number>[] = [];
      const { deps, spawnEngine, exits } = setup({ platform: "darwin" });
      let status = "not-registered";
      const port: LoginItemPort = {
        get: () => ({ openAtLogin: status === "enabled", status }),
        set: (settings: LoginItemWrite) => {
          expect(settings).toEqual({ openAtLogin: true, type: "agentService", serviceName: MAC_LOGIN_PLIST });
          status = "enabled";
          launches.push(runLoginLaunch(deps));
        },
      };
      const item = createLoginItem({
        platform: "darwin", isPackaged: true, execPath: "/Applications/ScreenMemoDesktop.app/Contents/MacOS/ScreenMemoDesktop",
        port, dataDir: () => tmp.dir,
      });
      expect(item.sync(true).status).toBe("ok");
      expect(launches).toHaveLength(1);
      await expect(launches[0]).resolves.toBe(0);
      expect(spawnEngine).not.toHaveBeenCalled();
      expect(exits).toEqual([0]);
      expect(Number(readFileSync(marker(), "utf8"))).toBeGreaterThan(0);
    });
  });
});
