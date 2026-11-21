/**
 * 引擎的截图包装（raw-capture.ts）：临时目录的生命周期、raw 失败时回退 PNG（路径被拒永久停用，写 / 读失败只回退这一帧、
 * 连续失败才暂停一段时间）、失败时删掉残留的文件、不该回退的错误照常抛出。助手换成假的。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CaptureResult } from "../shared/native.js";
import { FrameCapturer, isRawCaptureError, isRawPathRejected, RAW_FAILURE_LIMIT, RAW_PAUSE_MS, rawCaptureDir } from "./raw-capture.js";

const PNG: CaptureResult = { bytes: Buffer.from("png"), width: 1, height: 1 };
const RAW: CaptureResult = { pixels: Buffer.alloc(4), width: 1, height: 1, channels: 4, format: "rgba" };

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "sm-raw-capture-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function capturer(handle: (options?: { rawPath: string }) => Promise<CaptureResult>) {
  const calls: Array<{ rawPath: string } | undefined> = [];
  const warnings: string[] = [];
  const clock = { now: 1_000_000 };
  const instance = new FrameCapturer(dataDir, {
    capture: (options) => { calls.push(options); return handle(options); },
    warn: (message) => warnings.push(message),
    now: () => clock.now,
  });
  return { instance, calls, warnings, clock };
}

const WRITE_FAILED = "Unable to write the raw frame: 另一个程序正在使用此文件，进程无法访问。 (os error 32)";
const PATH_REJECTED = "Invalid raw capture path (not an absolute local path).";

describe("FrameCapturer", () => {
  it("prepare 清空并建好 <数据目录>/tmp/capture，用其中固定的 frame.raw；dispose 删掉目录和空的 tmp/", async () => {
    const directory = rawCaptureDir(dataDir);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "frame.raw"), "上次异常退出留下的");
    writeFileSync(join(directory, "stale.raw"), "x");
    const { instance, calls } = capturer(async () => RAW);
    instance.prepare();
    expect(readdirSync(directory)).toEqual([]);
    expect(instance.usingRaw()).toBe(true);
    expect(await instance.capture()).toBe(RAW);
    expect(await instance.capture()).toBe(RAW);
    expect(calls).toEqual([{ rawPath: join(directory, "frame.raw") }, { rawPath: join(directory, "frame.raw") }]);
    instance.dispose();
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(join(dataDir, "tmp"))).toBe(false);
  });

  it("dispose 不删 tmp/ 里别的东西", () => {
    const { instance } = capturer(async () => RAW);
    instance.prepare();
    writeFileSync(join(dataDir, "tmp", "other"), "keep");
    instance.dispose();
    expect(existsSync(rawCaptureDir(dataDir))).toBe(false);
    expect(readdirSync(join(dataDir, "tmp"))).toEqual(["other"]);
  });

  it("没 prepare（或者目录建不了）就用 PNG 模式", async () => {
    const { instance, calls } = capturer(async () => PNG);
    expect(await instance.capture()).toBe(PNG);
    expect(calls).toEqual([undefined]);
    // 数据目录下 tmp 是个文件：建不了目录
    writeFileSync(join(dataDir, "tmp"), "not a directory");
    const blocked = capturer(async () => PNG);
    blocked.instance.prepare();
    expect(blocked.instance.usingRaw()).toBe(false);
    expect(blocked.warnings).toHaveLength(1);
    expect(await blocked.instance.capture()).toBe(PNG);
    expect(blocked.calls).toEqual([undefined]);
  });

  it("旧助手不认 raw（回 PNG）：结果原样交出，继续带 rawPath（native.ts 已经处理回退）", async () => {
    const { instance, calls } = capturer(async () => PNG);
    instance.prepare();
    expect(await instance.capture()).toBe(PNG);
    expect(await instance.capture()).toBe(PNG);
    expect(calls.every((call) => call?.rawPath !== undefined)).toBe(true);
  });

  it("助手拒绝路径：这一帧用 PNG 重截，之后本次运行都用 PNG（换个时间也一样）", async () => {
    for (const message of [PATH_REJECTED, "The raw capture target must be an object with an absolute path.",
      "Native helper wrote the raw capture to an unexpected path."]) {
      const { instance, calls, warnings, clock } = capturer(async (options) => {
        if (options) throw new Error(message);
        return PNG;
      });
      instance.prepare();
      expect(await instance.capture()).toBe(PNG);
      clock.now += RAW_PAUSE_MS * 10;
      expect(await instance.capture()).toBe(PNG);
      expect(calls.map((call) => call !== undefined), message).toEqual([true, false, false]);
      expect(warnings, message).toHaveLength(1);
      expect(instance.usingRaw(), message).toBe(false);
    }
  });

  it("写 / 读失败（文件被别的程序占着之类）：只有这一帧用 PNG，下一帧照样试 raw", async () => {
    let fail = true;
    const { instance, calls, warnings } = capturer(async (options) => {
      if (options && fail) throw new Error(WRITE_FAILED);
      return options ? RAW : PNG;
    });
    instance.prepare();
    expect(await instance.capture()).toBe(PNG);
    expect(instance.usingRaw()).toBe(true);
    fail = false;
    expect(await instance.capture()).toBe(RAW);
    expect(calls.map((call) => call !== undefined)).toEqual([true, false, true]);
    expect(warnings).toHaveLength(1);
  });

  it(`连续 ${RAW_FAILURE_LIMIT} 次写 / 读失败才暂停 raw，${RAW_PAUSE_MS / 60_000} 分钟后再试；中间成功一次就重新计数`, async () => {
    let fail = true;
    const { instance, calls, warnings, clock } = capturer(async (options) => {
      if (options && fail) throw new Error("Unable to read the raw capture: EBUSY");
      return options ? RAW : PNG;
    });
    instance.prepare();
    // 失败、失败、成功、失败、失败：没到连续 3 次，一直试 raw
    expect(await instance.capture()).toBe(PNG);
    expect(await instance.capture()).toBe(PNG);
    fail = false;
    expect(await instance.capture()).toBe(RAW);
    fail = true;
    expect(await instance.capture()).toBe(PNG);
    expect(await instance.capture()).toBe(PNG);
    expect(instance.usingRaw()).toBe(true);
    // 连续第 3 次：暂停
    expect(await instance.capture()).toBe(PNG);
    expect(instance.usingRaw()).toBe(false);
    const before = calls.length;
    expect(await instance.capture()).toBe(PNG);
    clock.now += RAW_PAUSE_MS - 1;
    expect(await instance.capture()).toBe(PNG);
    expect(calls.slice(before)).toEqual([undefined, undefined]);
    // 暂停结束：再试 raw，成功就一直用
    clock.now += 1;
    fail = false;
    expect(instance.usingRaw()).toBe(true);
    expect(await instance.capture()).toBe(RAW);
    expect(await instance.capture()).toBe(RAW);
    expect(warnings).toHaveLength(RAW_FAILURE_LIMIT + 2);
  });

  it("raw 出错时（不管哪种错）删掉助手可能写了一半的文件", async () => {
    for (const message of [WRITE_FAILED, PATH_REJECTED, "The input desktop is not accessible for screen capture."]) {
      const { instance } = capturer(async (options) => {
        if (options) {
          writeFileSync(options.rawPath, Buffer.alloc(64, 7));
          throw new Error(message);
        }
        return PNG;
      });
      instance.prepare();
      await instance.capture().catch(() => {});
      expect(readdirSync(rawCaptureDir(dataDir)), message).toEqual([]);
      instance.dispose();
    }
  });

  it("和 raw 无关的错误（锁屏截不了屏、助手崩了）照常抛出，不回退、不关 raw", async () => {
    const { instance, calls } = capturer(async () => { throw new Error("The input desktop is not accessible for screen capture."); });
    instance.prepare();
    await expect(instance.capture()).rejects.toThrow(/not accessible/);
    expect(calls).toHaveLength(1);
    expect(instance.usingRaw()).toBe(true);
  });

  it("isRawPathRejected 只认路径被拒的文案，写 / 读失败不算", () => {
    for (const message of [
      "Invalid raw capture path (not an absolute local path).",
      "Invalid raw capture path.",
      "The raw capture target must be an object with an absolute path.",
      "The raw capture path must be absolute.",
      "Native helper wrote the raw capture to an unexpected path.",
    ]) expect(isRawPathRejected(new Error(message)), message).toBe(true);
    for (const message of [
      WRITE_FAILED,
      "Unable to write the raw frame: the target is not a regular file",
      "Unable to read the raw capture: ENOENT: no such file or directory",
      "Native helper wrote a raw capture of an unexpected size.",
      "Native helper returned an invalid raw capture.",
    ]) expect(isRawPathRejected(new Error(message)), message).toBe(false);
  });

  it("isRawCaptureError 认助手（Rust / Swift）和 native.ts 的 raw 错误文案", () => {
    for (const message of [
      "Invalid raw capture path (not an absolute local path).",
      "Invalid raw capture path.",
      "The raw capture target must be an object with an absolute path.",
      "Unable to write the raw frame: Access is denied. (os error 5)",
      "Unable to read the raw capture: ENOENT: no such file or directory",
      "Native helper wrote a raw capture of an unexpected size.",
      "Native helper returned an invalid raw capture.",
    ]) expect(isRawCaptureError(new Error(message)), message).toBe(true);
    for (const message of [
      "The input desktop is not accessible for screen capture.",
      "Native helper exited (3).",
      "Screen recording permission has not been granted.",
      "Unknown native operation: capture",
    ]) expect(isRawCaptureError(new Error(message)), message).toBe(false);
  });
});
