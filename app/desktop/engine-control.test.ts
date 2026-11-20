import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 临时数据目录（不碰真实的 %APPDATA%，也就碰不到用户正在跑的引擎）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

// 模拟没开「UTF-8 全球语言支持」的系统：codePage 不为 0 时，engine-control 起的 PowerShell 一上来输出编码就是那个
// OEM 代码页（中文系统 936、西欧 850），和那种系统上 PowerShell 5.1 的缺省一样；查询自己设的编码要能盖过它。
// 其余调用原样转给真的 child_process
const oem = vi.hoisted(() => ({ codePage: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const withOem = (file: string, args: readonly string[] = []) => {
    if (!oem.codePage || !/powershell/i.test(file) || args.length === 0) return [...args];
    const copy = [...args];
    copy[copy.length - 1] = `[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(${oem.codePage}); ${copy.at(-1)}`;
    return copy;
  };
  type Loose = (...values: unknown[]) => unknown;
  const execFile = ((file: string, args: readonly string[], ...rest: unknown[]) =>
    (actual.execFile as unknown as Loose)(file, withOem(file, args), ...rest)) as unknown as typeof actual.execFile;
  const execFileAsync = promisify(actual.execFile) as unknown as Loose;
  Object.assign(execFile, { [promisify.custom]: (file: string, args: readonly string[], options?: unknown) => execFileAsync(file, withOem(file, args), options) });
  return { ...actual, execFile };
});

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// 假引擎：（可选地先等一会儿再）写 engine.pid；honor 时像真引擎一样，看到 engine.stop 里是自己的 pid 就退出。
// 数据目录和模式优先取 start_engine 传下来的环境变量，直接 spawn 时取命令行参数。
// crash：一起来就以非 0 退出；yield：像真引擎拿不到实例锁时那样，看到别人的锁目录就退出（先留个记号）。
// graceful：像真引擎的收尾那样，看到停止请求先删心跳，过一会儿（FAKE_ENGINE_EXIT_MS）才删 engine.pid 退出。
// 环境里的 SCREENMEMO_LAUNCH / SCREENMEMO_APP_EXE / SCREENMEMO_APP_ARGS 和 node 参数原样记进 launch.json，好核对拉起参数。
// 构建标识（engine.build）：命令行第 4 个参数给了就写它（"-" 是不写，像更早的引擎）；没给而 FAKE_ENGINE_STAMP=1 时
// 像真引擎一样读入口上一层的 build-info.json。写在 engine.pid 之后 FAKE_ENGINE_STAMP_DELAY_MS。
const FAKE_ENGINE = `
const fs = require("fs"), path = require("path");
const dir = process.argv[2] || process.env.SCREENMEMO_DATA_DIR;
const mode = process.argv[3] || process.env.FAKE_ENGINE_MODE || "honor";
const bootMs = Number(process.env.FAKE_ENGINE_BOOT_MS || 0);
const stampArg = process.argv[4];
const stamp = stampArg !== undefined ? (stampArg === "-" ? null : stampArg)
  : process.env.FAKE_ENGINE_STAMP === "1" ? (() => {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "build-info.json"), "utf8")).engineBuild; }
    catch { return "unknown"; }
  })() : null;
if (!process.argv[2]) fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({
  launch: process.env.SCREENMEMO_LAUNCH ?? null,
  appExe: process.env.SCREENMEMO_APP_EXE ?? null,
  appArgs: process.env.SCREENMEMO_APP_ARGS ?? null,
  execArgv: process.execArgv,
}));
if (mode === "crash") process.exit(3);
if (mode === "yield" && fs.existsSync(path.join(dir, "engine.lock"))) {
  fs.writeFileSync(path.join(dir, "yielded"), String(process.pid));
  process.exit(0);
}
// 和真引擎一样：先拿锁写 pid，进了主循环才检查停止请求
setTimeout(() => {
  fs.writeFileSync(path.join(dir, "engine.pid"), String(process.pid));
  if (stamp) setTimeout(() => fs.writeFileSync(path.join(dir, "engine.build"), JSON.stringify({ build: stamp, pid: process.pid })),
    Number(process.env.FAKE_ENGINE_STAMP_DELAY_MS || 0));
  let exiting = false;
  setInterval(() => {
    if ((mode !== "honor" && mode !== "graceful") || exiting) return;
    try { if (Number(fs.readFileSync(path.join(dir, "engine.stop"), "utf8")) !== process.pid) return; } catch { return; }
    if (mode === "honor") process.exit(0);
    exiting = true;
    try { fs.unlinkSync(path.join(dir, "engine.heartbeat")); } catch {}
    setTimeout(() => {
      try { fs.unlinkSync(path.join(dir, "engine.stop")); } catch {}
      try { fs.unlinkSync(path.join(dir, "engine.pid")); } catch {}
      process.exit(0);
    }, Number(process.env.FAKE_ENGINE_EXIT_MS || 1500));
  }, 100);
}, bootMs);
`;

let engine: ChildProcess | undefined;
let entry = "";
const extraPids: number[] = [];

async function loadControl(configure = true, appLaunch?: { exe: string; args: string[] }) {
  vi.resetModules();
  const mod = await import("./engine-control.js");
  if (configure) mod.configureEngine({ nodePath: process.execPath, entryPath: entry, ...(appLaunch ? { appLaunch } : {}) });
  return mod;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidFile = () => join(tmp.dir, "engine.pid");
const stopFile = () => join(tmp.dir, "engine.stop");
const readPid = (path: string) => { try { const n = Number(readFileSync(path, "utf8").trim()); return n > 0 ? n : null; } catch { return null; } };

async function waitFor<T>(probe: () => T | null | undefined | false, ms: number): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await delay(50);
  }
  return null;
}

async function startFakeEngine(mode: "honor" | "ignore") {
  engine = spawn(process.execPath, [entry, tmp.dir, mode], { stdio: "ignore", windowsHide: true });
  // 等 pid 文件写完整（存在但还是空的时候不算）
  expect(await waitFor(() => readPid(pidFile()), 5000)).toBe(engine.pid);
  return engine.pid!;
}

describe("stopEngineForQuit", () => {
  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-quit-"));
    entry = join(tmp.dir, "fake-engine.cjs");
    writeFileSync(entry, FAKE_ENGINE);
  });
  afterEach(async () => {
    for (const pid of [engine?.pid, ...extraPids.splice(0)]) if (pid && alive(pid)) process.kill(pid);
    engine = undefined;
    delete process.env.FAKE_ENGINE_MODE;
    delete process.env.FAKE_ENGINE_BOOT_MS;
    await delay(100);
    rmSync(tmp.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("运行时还没配置：直接放行", async () => {
    const { stopEngineForQuit } = await loadControl(false);
    await expect(stopEngineForQuit(1000)).resolves.toBe("not-running");
  });

  it("没有在跑的引擎：直接放行，不写控制文件", async () => {
    const { stopEngineForQuit } = await loadControl();
    await expect(stopEngineForQuit(5000)).resolves.toBe("not-running");
    expect(existsSync(stopFile())).toBe(false);
  });

  it("引擎响应停止文件：等它退出后返回 stopped", async () => {
    const { stopEngineForQuit } = await loadControl();
    const pid = await startFakeEngine("honor");
    await expect(stopEngineForQuit(20_000)).resolves.toBe("stopped");
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("引擎迟迟不退：按时返回 timeout、不抛错；停止文件一进来就写好了，里面是引擎的 pid", async () => {
    const { stopEngineForQuit } = await loadControl();
    const pid = await startFakeEngine("ignore");
    const started = Date.now();
    await expect(stopEngineForQuit(1500)).resolves.toBe("timeout");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(6000);
    expect(alive(pid)).toBe(true);
    expect(readPid(stopFile())).toBe(pid);
  }, 30_000);

  it("超时很短也不抛错，停止文件照样写下", async () => {
    const { stopEngineForQuit } = await loadControl();
    const pid = await startFakeEngine("ignore");
    await expect(stopEngineForQuit(1)).resolves.toBe("timeout");
    expect(readPid(stopFile())).toBe(pid);
  }, 30_000);

  it("退出时引擎正在启动（还没写 engine.pid）：按子进程 pid 写下停止请求，引擎起来后自己退出", async () => {
    const { engineCommands, stopEngineForQuit } = await loadControl();
    process.env.FAKE_ENGINE_BOOT_MS = "1500";
    // 拉起前留下的过期停止文件会被清掉，不会误伤新引擎
    writeFileSync(stopFile(), "999999");
    const starting = Promise.resolve(engineCommands.start_engine({})).then(() => "resolved", () => "rejected");
    // engine.log 在 spawn 前一刻创建；再给 spawn 一点时间
    expect(await waitFor(() => existsSync(join(tmp.dir, "engine.log")), 15_000)).toBe(true);
    await delay(200);
    expect(readPid(pidFile())).toBeNull();
    const outcome = await stopEngineForQuit(800);
    expect(["timeout", "stopped"]).toContain(outcome);
    const written = readPid(stopFile());
    expect(written).not.toBeNull();
    expect(written).not.toBe(999999);
    extraPids.push(written!);
    // 引擎写下 engine.pid（就是停止文件里的那个 pid），随后按停止请求退出
    expect(await waitFor(() => readPid(pidFile()), 5000)).toBe(written);
    expect(await waitFor(() => !alive(written!), 5000)).toBe(true);
    // 启动流程也会结束（不论成功还是失败），不会悬着
    expect(await Promise.race([starting, delay(10_000).then(() => "pending")])).not.toBe("pending");
  }, 40_000);

  it("开始退出后不再拉起新引擎", async () => {
    const { engineCommands, stopEngineForQuit } = await loadControl();
    await stopEngineForQuit(2000);
    await expect(Promise.resolve(engineCommands.start_engine({}))).rejects.toThrow(/正在退出/);
    expect(existsSync(join(tmp.dir, "engine.log"))).toBe(false);
  }, 30_000);
});

describe("进程身份缓存（A1）与 start() 竞态", () => {
  type Control = Awaited<ReturnType<typeof loadControl>>;
  /** 假的进程身份查询：把每个 pid 都认成本应用的引擎（命令行带着 node 和入口脚本），记下查了几次 */
  const engineQuery = () => vi.fn(async (_pid: number) => ({ executable: process.execPath, command: `"${process.execPath}" "${entry}"` }));
  const statusOf = async (control: Control) => control.engineCommands.engine_status({}) as Promise<{ running: boolean; pid: number | null }>;
  const spawned: ChildProcess[] = [];

  /** 直接拉起一个写 engine.pid 的假引擎（不经过 start_engine） */
  async function spawnEngine(mode: "honor" | "ignore" | "graceful") {
    const process_ = spawn(process.execPath, [entry, tmp.dir, mode], { stdio: "ignore", windowsHide: true });
    spawned.push(process_);
    expect(await waitFor(() => readPid(pidFile()) === process_.pid, 5000)).toBe(true);
    return process_.pid!;
  }

  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-identity-"));
    entry = join(tmp.dir, "fake-engine.cjs");
    writeFileSync(entry, FAKE_ENGINE);
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const pid of [...spawned.splice(0).map((p) => p.pid), ...extraPids.splice(0)]) if (pid && alive(pid)) process.kill(pid);
    delete process.env.FAKE_ENGINE_MODE;
    delete process.env.FAKE_ENGINE_BOOT_MS;
    await delay(100);
    rmSync(tmp.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("同一个 pid 连调 10 次 engine_status 只核对 1 次身份；pid 变了才重新核对", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const first = await spawnEngine("ignore");
    for (let i = 0; i < 10; i += 1) expect(await statusOf(control)).toMatchObject({ running: true, pid: first });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenLastCalledWith(first);
    // 换了一个引擎（engine.pid 写的是新 pid）：重新核对一次，之后又只走缓存
    const second = await spawnEngine("ignore");
    for (let i = 0; i < 10; i += 1) expect(await statusOf(control)).toMatchObject({ running: true, pid: second });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith(second);
  }, 30_000);

  it("核对过的进程没了：不再查身份就报没在跑；同一个 pid 文件被重写（pid 复用后新引擎写的）要重新核对", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const pid = await spawnEngine("ignore");
    await statusOf(control);
    expect(query).toHaveBeenCalledTimes(1);
    // 同一个 pid 被重新写进 engine.pid（修改时间变了）：缓存作废
    await delay(50);
    writeFileSync(pidFile(), String(pid));
    await statusOf(control);
    expect(query).toHaveBeenCalledTimes(2);
    process.kill(pid);
    expect(await waitFor(() => !alive(pid), 5000)).toBe(true);
    expect(await statusOf(control)).toMatchObject({ running: false, pid: null });
    expect(query).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("不是引擎（pid 被别的进程复用）也只查一次；查询本身出错不缓存，下次再查", async () => {
    const control = await loadControl();
    const query = vi.fn(async (_pid: number) => ({ executable: "C:/chrome.exe", command: "\"C:/chrome.exe\" --type=renderer" }));
    control.setProcessQuery(query);
    await spawnEngine("ignore");
    for (let i = 0; i < 5; i += 1) expect(await statusOf(control)).toMatchObject({ running: false });
    expect(query).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async (_pid: number): Promise<null> => { throw new Error("PowerShell 超时"); });
    control.setProcessQuery(failing);
    for (let i = 0; i < 3; i += 1) expect(await statusOf(control)).toMatchObject({ running: false });
    expect(failing).toHaveBeenCalledTimes(3);
  }, 30_000);

  it("核对过两分钟以上、心跳也停了才重新核对；心跳新鲜就一直信任", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const pid = await spawnEngine("ignore");
    const heartbeat = join(tmp.dir, "engine.heartbeat");
    writeFileSync(heartbeat, String(Date.now()));
    await statusOf(control);
    expect(query).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    // 三分钟后、心跳还是三分钟前的：重新核对一次（之后又信任两分钟）
    vi.setSystemTime(Date.now() + 3 * 60_000);
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(2);
    await statusOf(control);
    expect(query).toHaveBeenCalledTimes(2);
    // 再过三分钟，但引擎一直在写心跳：不用再核对
    vi.setSystemTime(Date.now() + 3 * 60_000);
    writeFileSync(heartbeat, String(Date.now() - 5_000));
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("停止录制的等待循环走缓存：从发出停止到引擎退出不再查身份", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const pid = await spawnEngine("honor");
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    const started = Date.now();
    await expect(Promise.resolve(control.engineCommands.stop_engine({}))).resolves.toMatchObject({ running: false });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(alive(pid)).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  }, 30_000);

  /** 假时钟冻结时 waitFor 的期限不会到：改按次数等 */
  const settle = async (probe: () => boolean, tries = 200) => {
    for (let i = 0; i < tries && !probe(); i += 1) await delay(50);
    return probe();
  };

  it("核对过两分钟以上再停止：引擎收尾时先删心跳、过一会儿才删 engine.pid，这段时间的等待也不查身份", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const pid = await spawnEngine("graceful");
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3 * 60_000);
    // 引擎一直在按时写心跳
    const heartbeat = join(tmp.dir, "engine.heartbeat");
    writeFileSync(heartbeat, String(Date.now()));
    let settled = false;
    const stopping = Promise.resolve(control.engineCommands.stop_engine({})).finally(() => { settled = true; });
    // 引擎看到停止请求，删了心跳，还没删 engine.pid：停止还在等
    expect(await settle(() => !existsSync(heartbeat))).toBe(true);
    expect(readPid(pidFile())).toBe(pid);
    await delay(300);
    expect(settled).toBe(false);
    await expect(stopping).resolves.toMatchObject({ running: false });
    expect(await settle(() => !alive(pid))).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("退出途中（心跳删了、停止请求是刚写给它的）engine_status 也不查身份；停止请求放久了、或写给别人的才重新核对", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    const pid = await spawnEngine("ignore");
    await statusOf(control);
    expect(query).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3 * 60_000);
    const stampStop = (target: number, ageMs: number) => {
      writeFileSync(stopFile(), String(target));
      const at = new Date(Date.now() - ageMs);
      utimesSync(stopFile(), at, at);
    };
    // 没有心跳文件；停止请求按（假）时钟是刚写的
    stampStop(pid, 1_000);
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(1);
    // 停止请求写给的是别的 pid：不算在退出途中
    stampStop(pid + 1, 1_000);
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(2);
    // 再过三分钟，写给它的停止请求也是三分钟前的了：重新核对
    vi.setSystemTime(Date.now() + 3 * 60_000);
    stampStop(pid, 3 * 60_000);
    expect(await statusOf(control)).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(3);
  }, 30_000);

  it("同一个 pid 同时进来 10 个 engine_status：只起一次身份查询；查询出错时也只起一次、下一轮再查", async () => {
    const control = await loadControl();
    const query = vi.fn(async (_pid: number) => {
      await delay(200);
      return { executable: process.execPath, command: `"${process.execPath}" "${entry}"` };
    });
    control.setProcessQuery(query);
    const pid = await spawnEngine("ignore");
    const results = await Promise.all(Array.from({ length: 10 }, () => statusOf(control)));
    for (const result of results) expect(result).toMatchObject({ running: true, pid });
    expect(query).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async (_pid: number): Promise<null> => {
      await delay(200);
      throw new Error("PowerShell 超时");
    });
    control.setProcessQuery(failing);
    const failed = await Promise.all(Array.from({ length: 5 }, () => statusOf(control)));
    for (const result of failed) expect(result).toMatchObject({ running: false });
    expect(failing).toHaveBeenCalledTimes(1);
    await statusOf(control);
    expect(failing).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("start_engine 经 spawnEngineDetached 拉起：launch=app，appLaunch 原样转给引擎", async () => {
    const control = await loadControl(true, { exe: "C:/Apps/ScreenMemoDesktop.exe", args: ["--from-indicator"] });
    control.setProcessQuery(engineQuery());
    process.env.FAKE_ENGINE_MODE = "ignore";
    const status = await control.engineCommands.start_engine({}) as { running: boolean; pid: number };
    extraPids.push(status.pid);
    expect(status.running).toBe(true);
    expect(readPid(pidFile())).toBe(status.pid);
    const launch = JSON.parse(readFileSync(join(tmp.dir, "launch.json"), "utf8")) as Record<string, string | null>;
    expect(launch).toEqual({
      launch: "app", appExe: "C:/Apps/ScreenMemoDesktop.exe", appArgs: JSON.stringify(["--from-indicator"]),
      execArgv: ["--disable-warning=ExperimentalWarning"],
    });
  }, 30_000);

  it("自己拉起的引擎因为另一个引擎先拿到实例锁而退出：start_engine 返回那个引擎、不报错", async () => {
    const control = await loadControl();
    const query = engineQuery();
    control.setProcessQuery(query);
    // 另一个引擎（登录启动器拉起的）已经拿到实例锁，还在启动，过一会儿才写 engine.pid
    process.env.FAKE_ENGINE_BOOT_MS = "3000";
    const other = spawn(process.execPath, [entry, tmp.dir, "ignore"], { stdio: "ignore", windowsHide: true });
    spawned.push(other);
    delete process.env.FAKE_ENGINE_BOOT_MS;
    mkdirSync(join(tmp.dir, "engine.lock"));
    writeFileSync(join(tmp.dir, "engine.lock", "pid"), String(other.pid));
    process.env.FAKE_ENGINE_MODE = "yield";
    const starting = Promise.resolve(control.engineCommands.start_engine({})) as Promise<{ running: boolean; pid: number }>;
    let settled = false;
    void starting.then(() => { settled = true; }, () => { settled = true; });
    // 自己拉起的那个看到别人的锁，退出了；那时另一个引擎还没写 engine.pid，start_engine 也没有报错
    const yielded = await waitFor(() => readPid(join(tmp.dir, "yielded")), 10_000);
    expect(yielded).not.toBeNull();
    expect(yielded).not.toBe(other.pid);
    expect(await waitFor(() => !alive(yielded!), 5000)).toBe(true);
    await delay(200);
    if (readPid(pidFile()) === null) expect(settled).toBe(false);
    // 另一个引擎随后写下自己的 pid：start_engine 认它、返回在跑
    await expect(starting).resolves.toMatchObject({ running: true, pid: other.pid });
    expect(query).toHaveBeenCalledWith(other.pid);
  }, 30_000);

  it("引擎起来就退出、也没有别的引擎：照常报错，不白等", async () => {
    const control = await loadControl();
    control.setProcessQuery(engineQuery());
    process.env.FAKE_ENGINE_MODE = "crash";
    const started = Date.now();
    await expect(Promise.resolve(control.engineCommands.start_engine({}))).rejects.toThrow(/未能启动/);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 30_000);
});

describe("ensureCurrentEngine：应用更新后换上新引擎", () => {
  type Control = Awaited<ReturnType<typeof loadControl>>;
  const engineQuery = () => vi.fn(async (_pid: number) => ({ executable: process.execPath, command: `"${process.execPath}" "${entry}"` }));
  const spawned: ChildProcess[] = [];
  const buildInfo = () => join(tmp.dir, "desktop", "build-info.json");
  const buildFile = () => join(tmp.dir, "engine.build");
  const readStamp = () => { try { return JSON.parse(readFileSync(buildFile(), "utf8")) as { build: string; pid: number }; } catch { return null; } };
  const engineLog = () => { try { return readFileSync(join(tmp.dir, "engine.log"), "utf8"); } catch { return ""; } };

  /** 直接拉起一个假引擎（像登录启动器或旧版应用拉起的），stamp 是它记下的构建标识，"-" 是不记（更早的引擎） */
  async function spawnEngine(mode: "honor" | "ignore" | "graceful", stamp: string) {
    const process_ = spawn(process.execPath, [entry, tmp.dir, mode, stamp], { stdio: "ignore", windowsHide: true });
    spawned.push(process_);
    expect(await waitFor(() => readPid(pidFile()) === process_.pid, 5000)).toBe(true);
    if (stamp !== "-") expect(await waitFor(() => readStamp()?.pid === process_.pid, 5000)).toBe(true);
    return process_.pid!;
  }

  /** engine.pid 写于一分钟前：不是刚起来的引擎，不等它补写 engine.build */
  function agePidFile() {
    const at = new Date(Date.now() - 60_000);
    utimesSync(pidFile(), at, at);
  }

  async function control(): Promise<Control> {
    const loaded = await loadControl();
    loaded.setProcessQuery(engineQuery());
    return loaded;
  }

  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-upgrade-"));
    // 和打包版、开发版一样：入口在 <desktop>/engine/ 下，build-info.json 在 <desktop>/ 下
    mkdirSync(join(tmp.dir, "desktop", "engine"), { recursive: true });
    entry = join(tmp.dir, "desktop", "engine", "fake-engine.cjs");
    writeFileSync(entry, FAKE_ENGINE);
    writeFileSync(buildInfo(), JSON.stringify({ engineBuild: "v2" }));
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const pid of [...spawned.splice(0).map((p) => p.pid), ...extraPids.splice(0), readPid(pidFile())]) {
      if (pid && pid !== process.pid && alive(pid)) process.kill(pid);
    }
    delete process.env.FAKE_ENGINE_MODE;
    delete process.env.FAKE_ENGINE_STAMP;
    delete process.env.FAKE_ENGINE_STAMP_DELAY_MS;
    delete process.env.FAKE_ENGINE_EXIT_MS;
    delete process.env.FAKE_ENGINE_BOOT_MS;
    await delay(100);
    rmSync(tmp.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("在跑的就是本版：不动它", async () => {
    const { ensureCurrentEngine } = await control();
    const pid = await spawnEngine("honor", "v2");
    await expect(ensureCurrentEngine()).resolves.toBe("current");
    expect(alive(pid)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
    expect(readPid(pidFile())).toBe(pid);
  }, 30_000);

  it("在跑的是旧版：按停止协议停掉，以 launch=app 拉起新的；新的记下本版的构建标识，日志里有一行", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    const old = await spawnEngine("honor", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    await expect(ensureCurrentEngine()).resolves.toBe("restarted");
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    const next = readPid(pidFile());
    expect(next).not.toBeNull();
    expect(next).not.toBe(old);
    expect(alive(next!)).toBe(true);
    expect(await waitFor(() => readStamp(), 5000)).toEqual({ build: "v2", pid: next });
    const launch = JSON.parse(readFileSync(join(tmp.dir, "launch.json"), "utf8")) as { launch: string };
    expect(launch.launch).toBe("app");
    expect(engineLog()).toMatch(new RegExp(`pid ${old}.*旧版.*v1.*v2`));
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: true, pid: next });
  }, 30_000);

  it("没有 engine.build（更早的引擎不写它）、或者 engine.build 是别的 pid 留下的：都当旧版换掉", async () => {
    const { ensureCurrentEngine } = await control();
    const old = await spawnEngine("honor", "-");
    agePidFile();
    // 崩溃的新引擎留下的、构建标识对得上，但 pid 不是在跑的这个
    writeFileSync(buildFile(), JSON.stringify({ build: "v2", pid: 999_999 }));
    process.env.FAKE_ENGINE_STAMP = "1";
    await expect(ensureCurrentEngine()).resolves.toBe("restarted");
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    const next = readPid(pidFile());
    expect(next).not.toBe(old);
    expect(engineLog()).toMatch(new RegExp(`pid ${old}.*没有记下构建标识`));
  }, 30_000);

  it("刚起来的引擎还没写 engine.build：等它写下再比对，不会把新引擎当成旧版", async () => {
    const { ensureCurrentEngine } = await control();
    // 本版的引擎（读 build-info.json），写下 engine.pid 之后 0.8 秒才写 engine.build
    process.env.FAKE_ENGINE_STAMP = "1";
    process.env.FAKE_ENGINE_STAMP_DELAY_MS = "800";
    const late = spawn(process.execPath, [entry, tmp.dir, "honor"], { stdio: "ignore", windowsHide: true });
    spawned.push(late);
    expect(await waitFor(() => readPid(pidFile()) === late.pid, 5000)).toBe(true);
    expect(readStamp()?.pid).not.toBe(late.pid);
    await expect(ensureCurrentEngine()).resolves.toBe("current");
    expect(alive(late.pid!)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
  }, 30_000);

  it("原来没有引擎在跑：什么都不做，不会因此开始录制", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    await expect(ensureCurrentEngine()).resolves.toBe("not-running");
    expect(existsSync(pidFile())).toBe(false);
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
    expect(existsSync(join(tmp.dir, "engine.log"))).toBe(false);
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: false });
  }, 30_000);

  it("旧版的 memo-engine 不在这里处理：不停它、不拉起", async () => {
    const control = await loadControl();
    control.setProcessQuery(vi.fn(async () => ({ executable: "C:/Program Files/ScreenMemo/memo-engine.exe", command: "memo-engine.exe" })));
    const pid = await spawnEngine("honor", "-");
    agePidFile();
    await expect(control.ensureCurrentEngine()).resolves.toBe("legacy");
    expect(alive(pid)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
    expect(readPid(pidFile())).toBe(pid);
  }, 30_000);

  it("读不到本应用的 build-info.json：不动在跑的引擎", async () => {
    const { ensureCurrentEngine } = await control();
    const pid = await spawnEngine("honor", "v1");
    rmSync(buildInfo());
    await expect(ensureCurrentEngine()).resolves.toBe("unknown");
    expect(alive(pid)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
  }, 30_000);

  it("换的途中用户点了「停止录制」：旧的停掉，不再拉起新的", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    process.env.FAKE_ENGINE_EXIT_MS = "1500";
    const old = await spawnEngine("graceful", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    const upgrading = ensureCurrentEngine();
    expect(await waitFor(() => readPid(stopFile()) === old, 5000)).toBe(true);
    const stopped = await engineCommands.stop_engine({});
    expect(stopped).toMatchObject({ running: false });
    await expect(upgrading).resolves.toBe("skipped");
    expect(alive(old)).toBe(false);
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: false });
  }, 30_000);

  it("换引擎期间界面照常轮询 engine_status：不报错，换完报新引擎在跑", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    // 旧的收尾要 0.6 秒，新的起来（写 engine.pid）也要 0.6 秒
    process.env.FAKE_ENGINE_EXIT_MS = "600";
    const old = await spawnEngine("graceful", "v1");
    process.env.FAKE_ENGINE_BOOT_MS = "600";
    process.env.FAKE_ENGINE_STAMP = "1";
    let done = false;
    const upgrading = ensureCurrentEngine().finally(() => { done = true; });
    const polls: Promise<unknown>[] = [];
    while (!done) {
      polls.push(Promise.resolve(engineCommands.engine_status({})));
      await delay(50);
    }
    await expect(upgrading).resolves.toBe("restarted");
    const results = await Promise.allSettled(polls);
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(polls.length).toBeGreaterThan(5);
    const next = readPid(pidFile());
    expect(next).not.toBe(old);
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: true, pid: next });
  }, 30_000);

  it("同时调两次只换一次；换完再调是 current", async () => {
    const { ensureCurrentEngine } = await control();
    const old = await spawnEngine("honor", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    const [first, second] = await Promise.all([ensureCurrentEngine(), ensureCurrentEngine()]);
    expect(first).toBe("restarted");
    expect(second).toBe("restarted");
    expect(alive(old)).toBe(false);
    const next = readPid(pidFile());
    expect(await waitFor(() => readStamp()?.pid === next, 5000)).toBe(true);
    await expect(ensureCurrentEngine()).resolves.toBe("current");
    expect(readPid(pidFile())).toBe(next);
  }, 30_000);

  it("等 engine.build 的那几秒里用户点了「停止录制」：引擎停好、连停止请求都删了，也不再拉起新的", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    // 更早的引擎（不写 engine.build），engine.pid 是刚写的：判定前要等最多 3 秒看它补不补写
    process.env.FAKE_ENGINE_EXIT_MS = "200";
    const old = await spawnEngine("graceful", "-");
    process.env.FAKE_ENGINE_STAMP = "1";
    const upgrading = ensureCurrentEngine();
    await delay(300);
    // 还在等 engine.build，没动旧引擎
    expect(existsSync(stopFile())).toBe(false);
    await expect(Promise.resolve(engineCommands.stop_engine({}))).resolves.toMatchObject({ running: false });
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    // 真引擎退出时删掉写着自己 pid 的停止请求，假引擎也一样
    expect(existsSync(stopFile())).toBe(false);
    await expect(upgrading).resolves.toBe("skipped");
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
    expect(readPid(pidFile())).toBeNull();
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: false });
  }, 30_000);

  it("等 engine.build 的那几秒里引擎被录制图标菜单停掉（不经过 stop_engine）：不再拉起新的", async () => {
    const { ensureCurrentEngine, engineCommands } = await control();
    process.env.FAKE_ENGINE_EXIT_MS = "200";
    const old = await spawnEngine("graceful", "-");
    process.env.FAKE_ENGINE_STAMP = "1";
    const upgrading = ensureCurrentEngine();
    await delay(300);
    // 录制图标菜单的「停止录制」：引擎自己的助手直接写下停止请求（engine/indicator.ts 的 writeStopRequest）
    writeFileSync(stopFile(), String(old));
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    await expect(upgrading).resolves.toBe("not-running");
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
    await expect(Promise.resolve(engineCommands.engine_status({}))).resolves.toMatchObject({ running: false });
  }, 30_000);

  it("录制图标菜单的停止请求已经写下、引擎还在收尾：不插手，也不拉起", async () => {
    const { ensureCurrentEngine } = await control();
    process.env.FAKE_ENGINE_EXIT_MS = "1500";
    const old = await spawnEngine("graceful", "v1");
    writeFileSync(stopFile(), String(old));
    await expect(ensureCurrentEngine()).resolves.toBe("skipped");
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
  }, 30_000);

  it("退出时（不停引擎）调过 settleEngineUpgrade：之后到点的 ensureCurrentEngine 什么都不做，旧的接着录", async () => {
    const { ensureCurrentEngine, settleEngineUpgrade } = await control();
    const old = await spawnEngine("honor", "v1");
    const started = Date.now();
    await settleEngineUpgrade(5_000);
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(ensureCurrentEngine()).resolves.toBe("not-running");
    expect(alive(old)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
  }, 30_000);

  it("等 engine.build 的时候开始不停引擎的退出：不动旧的，settleEngineUpgrade 不用等满那几秒", async () => {
    const { ensureCurrentEngine, settleEngineUpgrade } = await control();
    // 更早的引擎、engine.pid 刚写：本来要等 3 秒看它补不补写 engine.build
    const old = await spawnEngine("honor", "-");
    const upgrading = ensureCurrentEngine();
    await delay(300);
    const started = Date.now();
    await settleEngineUpgrade(10_000);
    expect(Date.now() - started).toBeLessThan(1_500);
    await expect(upgrading).resolves.toBe("skipped");
    expect(alive(old)).toBe(true);
    expect(existsSync(stopFile())).toBe(false);
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
  }, 30_000);

  it("退出时（不停引擎）旧的已经在收尾：settleEngineUpgrade 等到新的换上才返回", async () => {
    const { ensureCurrentEngine, settleEngineUpgrade } = await control();
    process.env.FAKE_ENGINE_EXIT_MS = "600";
    const old = await spawnEngine("graceful", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    let outcome: string | undefined;
    const upgrading = ensureCurrentEngine().then((value) => { outcome = value; return value; });
    expect(await waitFor(() => readPid(stopFile()) === old, 5000)).toBe(true);
    await settleEngineUpgrade(20_000);
    expect(outcome).toBe("restarted");
    await upgrading;
    expect(alive(old)).toBe(false);
    const next = readPid(pidFile());
    expect(next).not.toBeNull();
    expect(next).not.toBe(old);
    expect(alive(next!)).toBe(true);
  }, 30_000);

  it("退出时（不停引擎）旧的不理停止请求：settleEngineUpgrade 最多等 timeoutMs 就返回", async () => {
    const { ensureCurrentEngine, settleEngineUpgrade, stopEngineForQuit } = await control();
    const old = await spawnEngine("ignore", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    let settled = false;
    const upgrading = ensureCurrentEngine().finally(() => { settled = true; });
    expect(await waitFor(() => readPid(stopFile()) === old, 5000)).toBe(true);
    const started = Date.now();
    await settleEngineUpgrade(800);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(5_000);
    expect(settled).toBe(false);
    // 真应用这时已经退出了；测试里按「关闭时停止录制」收个尾，再结束掉旧引擎，换引擎就此结束、不再拉起
    await expect(stopEngineForQuit(300)).resolves.toBe("timeout");
    process.kill(old);
    await expect(upgrading).resolves.toBe("skipped");
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
  }, 30_000);

  it("换的途中按「关闭时停止录制」退出（旧的正在收尾）：不再拉起新的，最后没有引擎在跑", async () => {
    const { ensureCurrentEngine, stopEngineForQuit } = await control();
    process.env.FAKE_ENGINE_EXIT_MS = "800";
    const old = await spawnEngine("graceful", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    const upgrading = ensureCurrentEngine();
    expect(await waitFor(() => readPid(stopFile()) === old, 5000)).toBe(true);
    await expect(stopEngineForQuit(10_000)).resolves.toBe("stopped");
    await expect(upgrading).resolves.toBe("skipped");
    expect(existsSync(join(tmp.dir, "launch.json"))).toBe(false);
    expect(await waitFor(() => !alive(old), 5000)).toBe(true);
    expect(readPid(pidFile())).toBeNull();
  }, 30_000);

  it("换的途中按「关闭时停止录制」退出（新的已经拉起、还没写 engine.pid）：新的也收到停止请求，最后没有引擎在跑", async () => {
    const { ensureCurrentEngine, stopEngineForQuit } = await control();
    const old = await spawnEngine("honor", "v1");
    process.env.FAKE_ENGINE_STAMP = "1";
    process.env.FAKE_ENGINE_BOOT_MS = "1500";
    const upgrading = ensureCurrentEngine();
    // 新引擎一起来就写 launch.json，1.5 秒后才写 engine.pid
    expect(await waitFor(() => existsSync(join(tmp.dir, "launch.json")), 10_000)).toBe(true);
    expect(alive(old)).toBe(false);
    await expect(stopEngineForQuit(10_000)).resolves.toBe("stopped");
    const next = readPid(stopFile());
    expect(next).not.toBeNull();
    expect(next).not.toBe(old);
    extraPids.push(next!);
    expect(await waitFor(() => !alive(next!), 5000)).toBe(true);
    expect(["restarted", "failed"]).toContain(await upgrading);
    // 之后也不会再拉起
    await delay(300);
    const left = readPid(pidFile());
    if (left !== null) expect(alive(left)).toBe(false);
  }, 30_000);
});

describe("拉起参数带 --disable-warning：真实的身份查询照样认得出引擎", () => {
  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-flags-"));
    entry = join(tmp.dir, "fake-engine.cjs");
    writeFileSync(entry, FAKE_ENGINE);
  });
  afterEach(async () => {
    for (const pid of [...extraPids.splice(0), readPid(pidFile())]) if (pid && alive(pid)) process.kill(pid);
    delete process.env.FAKE_ENGINE_MODE;
    await delay(100);
    rmSync(tmp.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("engineArgs：node 参数在入口脚本之前", async () => {
    const { engineArgs, ENGINE_NODE_FLAGS } = await import("./engine-spawn.js");
    expect(ENGINE_NODE_FLAGS).toContain("--disable-warning=ExperimentalWarning");
    expect(engineArgs("/x/engine/main.js")).toEqual(["--disable-warning=ExperimentalWarning", "/x/engine/main.js"]);
  });

  it("start_engine 拉起的引擎：node 收到了这个参数，engine_status 按命令行认出它、停得掉", async () => {
    const control = await loadControl();
    process.env.FAKE_ENGINE_MODE = "honor";
    const started = await control.engineCommands.start_engine({}) as { running: boolean; pid: number };
    extraPids.push(started.pid);
    expect(started.running).toBe(true);
    const launch = JSON.parse(readFileSync(join(tmp.dir, "launch.json"), "utf8")) as { execArgv: string[] };
    expect(launch.execArgv).toEqual(["--disable-warning=ExperimentalWarning"]);
    // 换个模块实例（没有缓存），从头核对一次身份
    const fresh = await loadControl();
    await expect(Promise.resolve(fresh.engineCommands.engine_status({}))).resolves.toMatchObject({ running: true, pid: started.pid });
    await expect(Promise.resolve(fresh.engineCommands.stop_engine({}))).resolves.toMatchObject({ running: false });
    expect(await waitFor(() => !alive(started.pid), 5000)).toBe(true);
  }, 60_000);
});

describe.runIf(process.platform === "win32")("真实的身份查询：PowerShell 按 OEM 代码页输出的系统", () => {
  beforeEach(() => {
    tmp.dir = mkdtempSync(join(tmpdir(), "sm-oem-"));
    // 打包版装在用户目录下（%LOCALAPPDATA%\Programs）：中文本地账户、José 这样的用户名原样出现在入口脚本的路径里
    const folder = join(tmp.dir, "用户 张三 José", "resources");
    mkdirSync(folder, { recursive: true });
    entry = join(folder, "fake-engine.cjs");
    writeFileSync(entry, FAKE_ENGINE);
  });
  afterEach(async () => {
    oem.codePage = 0;
    if (engine?.pid && alive(engine.pid)) process.kill(engine.pid);
    engine = undefined;
    await delay(100);
    rmSync(tmp.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  for (const codePage of [936, 850]) {
    it(`代码页 ${codePage}：入口路径带中文和 é 时照样认出在录的引擎（不会显示没在录、停不掉）`, async () => {
      oem.codePage = codePage;
      const control = await loadControl();
      const pid = await startFakeEngine("honor");
      await expect(Promise.resolve(control.engineCommands.engine_status({}))).resolves.toMatchObject({ running: true, pid });
      // 认出来了才停得掉：「停止录制」写下停止请求、等它退出
      await expect(Promise.resolve(control.engineCommands.stop_engine({}))).resolves.toMatchObject({ running: false });
      expect(await waitFor(() => !alive(pid), 5000)).toBe(true);
    }, 60_000);
  }
});
