import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 临时数据目录（不碰真实的 %APPDATA%，也就碰不到用户正在跑的引擎）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// 假引擎：（可选地先等一会儿再）写 engine.pid；honor 时像真引擎一样，看到 engine.stop 里是自己的 pid 就退出。
// 数据目录和模式优先取 start_engine 传下来的环境变量，直接 spawn 时取命令行参数。
const FAKE_ENGINE = `
const fs = require("fs"), path = require("path");
const dir = process.argv[2] || process.env.SCREENMEMO_DATA_DIR;
const mode = process.argv[3] || process.env.FAKE_ENGINE_MODE || "honor";
const bootMs = Number(process.env.FAKE_ENGINE_BOOT_MS || 0);
// 和真引擎一样：先拿锁写 pid，进了主循环才检查停止请求
setTimeout(() => {
  fs.writeFileSync(path.join(dir, "engine.pid"), String(process.pid));
  setInterval(() => {
    if (mode !== "honor") return;
    try { if (Number(fs.readFileSync(path.join(dir, "engine.stop"), "utf8")) === process.pid) process.exit(0); } catch {}
  }, 100);
}, bootMs);
`;

let engine: ChildProcess | undefined;
let entry = "";
const extraPids: number[] = [];

async function loadControl(configure = true) {
  vi.resetModules();
  const mod = await import("./engine-control.js");
  if (configure) mod.configureEngine({ nodePath: process.execPath, entryPath: entry });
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
