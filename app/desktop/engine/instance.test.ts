import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstance, engineProcess, LOCK_FRESH_MS } from "./instance.js";

// 不会是活进程的 pid（Windows / Linux 的 pid 都远小于它）
const DEAD = 2 ** 30 + 7;

describe("acquireInstance：引擎启动时对停止请求的处理", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("写着本进程 pid 的停止请求留着（界面在引擎写 pid 之前就退出了）", () => {
    writeFileSync(join(dir, "engine.stop"), String(process.pid));
    const release = acquireInstance(dir);
    expect(release).toBeTypeOf("function");
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe(String(process.pid));
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(process.pid));
    release!();
    expect(existsSync(join(dir, "engine.pid"))).toBe(false);
  });

  it("写着别的 pid 的停止请求是过期文件，删掉", () => {
    writeFileSync(join(dir, "engine.stop"), String(DEAD));
    const release = acquireInstance(dir);
    expect(release).toBeTypeOf("function");
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
    release!();
  });

  it("空的或乱写的停止文件也删掉", () => {
    writeFileSync(join(dir, "engine.stop"), "");
    acquireInstance(dir)!();
    expect(existsSync(join(dir, "engine.stop"))).toBe(false);
  });

  it("已有活着的引擎：不拿锁，也不动它的停止请求", () => {
    writeFileSync(join(dir, "engine.pid"), String(process.pid));
    writeFileSync(join(dir, "engine.stop"), String(process.pid));
    expect(acquireInstance(dir, DEAD, { isEngine: () => true })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe(String(process.pid));
  });
});

describe("acquireInstance：引擎被强制结束后留下的锁", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sm-instance-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** 上一个引擎被强制结束（关终端、断电），engine.pid 和锁目录都留着 */
  const leftover = (owner: number) => {
    writeFileSync(join(dir, "engine.pid"), String(owner));
    mkdirSync(join(dir, "engine.lock"));
    writeFileSync(join(dir, "engine.lock", "pid"), String(owner));
  };
  const age = (path: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    utimesSync(path, at, at);
  };
  const ME = DEAD - 1;

  it("pid 已被别的进程复用（比如浏览器）：照样拿到锁，写上自己的 pid", () => {
    leftover(process.pid);
    const release = acquireInstance(dir, ME, { isEngine: () => false });
    expect(release).toBeTypeOf("function");
    expect(readFileSync(join(dir, "engine.pid"), "utf8")).toBe(String(ME));
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(ME));
    release!();
    expect(existsSync(join(dir, "engine.lock"))).toBe(false);
    expect(existsSync(join(dir, "engine.pid"))).toBe(false);
  });

  it("进程身份查不出来：心跳和 pid 文件都很旧就当锁过期，有新心跳就当引擎还在", () => {
    leftover(process.pid);
    writeFileSync(join(dir, "engine.heartbeat"), String(Date.now()));
    expect(acquireInstance(dir, ME, { isEngine: () => null })).toBeUndefined();
    age(join(dir, "engine.heartbeat"), LOCK_FRESH_MS + 60_000);
    age(join(dir, "engine.pid"), LOCK_FRESH_MS + 60_000);
    const release = acquireInstance(dir, ME, { isEngine: () => null });
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("确实是在跑的引擎：不抢锁", () => {
    leftover(process.pid);
    expect(acquireInstance(dir, ME, { isEngine: () => true })).toBeUndefined();
    expect(readFileSync(join(dir, "engine.lock", "pid"), "utf8")).toBe(String(process.pid));
  });

  it("锁目录里没有 pid 文件：刚建的先让着，放了很久的当作崩溃留下的", () => {
    mkdirSync(join(dir, "engine.lock"));
    expect(acquireInstance(dir, ME, { isEngine: () => false })).toBeUndefined();
    age(join(dir, "engine.lock"), LOCK_FRESH_MS + 60_000);
    const release = acquireInstance(dir, ME, { isEngine: () => false });
    expect(release).toBeTypeOf("function");
    release!();
  });
});

describe("engineProcess：按命令行认引擎", () => {
  it("不认识的入口不算引擎；按入口脚本认得出（真实查询本进程）", () => {
    expect(engineProcess(process.pid, "Z:/no/such/entry-7f3a.js")).toBe(false);
    if (process.argv[1]) expect(engineProcess(process.pid, process.argv[1])).toBe(true);
  }, 30_000);
});
