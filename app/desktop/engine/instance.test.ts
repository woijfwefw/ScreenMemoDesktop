import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstance } from "./instance.js";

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
    expect(acquireInstance(dir, DEAD)).toBeUndefined();
    expect(readFileSync(join(dir, "engine.stop"), "utf8")).toBe(String(process.pid));
  });
});
