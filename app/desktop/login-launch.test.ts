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

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnEngineDetached } from "./engine-spawn.js";
import { runLoginLaunch, type LoginLaunchDeps, type SpawnedEngine } from "./login-launch.js";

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
  const deps: LoginLaunchDeps = {
    platform: "win32",
    readConfig: () => ({ open_at_login: true, open_at_login_ack: true }),
    screenAccess,
    dataDir: () => tmp.dir,
    runtime: () => RUNTIME,
    spawnEngine,
    exit: (code) => { exits.push(code); },
    log: (line) => { logs.push(line); },
    ...overrides,
  };
  return { deps, child, exits, logs, spawnEngine, screenAccess };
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
});
