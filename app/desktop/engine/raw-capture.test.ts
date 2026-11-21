/**
 * 引擎的截图包装（raw-capture.ts）：临时目录的生命周期、raw 失败时回退 PNG、不该回退的错误照常抛出。助手换成假的。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CaptureResult } from "../shared/native.js";
import { FrameCapturer, isRawCaptureError, rawCaptureDir } from "./raw-capture.js";

const PNG: CaptureResult = { bytes: Buffer.from("png"), width: 1, height: 1 };
const RAW: CaptureResult = { pixels: Buffer.alloc(4), width: 1, height: 1, channels: 4, format: "rgba" };

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "sm-raw-capture-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function capturer(handle: (options?: { rawPath: string }) => Promise<CaptureResult>) {
  const calls: Array<{ rawPath: string } | undefined> = [];
  const warnings: string[] = [];
  const instance = new FrameCapturer(dataDir, {
    capture: (options) => { calls.push(options); return handle(options); },
    warn: (message) => warnings.push(message),
  });
  return { instance, calls, warnings };
}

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

  it("raw 自己出错（助手拒绝路径、写不了、读不到）：这一帧用 PNG 重截，之后本次运行都用 PNG", async () => {
    const { instance, calls, warnings } = capturer(async (options) => {
      if (options) throw new Error("Unable to write the raw frame: Access is denied. (os error 5)");
      return PNG;
    });
    instance.prepare();
    expect(await instance.capture()).toBe(PNG);
    expect(await instance.capture()).toBe(PNG);
    expect(calls.map((call) => call !== undefined)).toEqual([true, false, false]);
    expect(warnings).toHaveLength(1);
    expect(instance.usingRaw()).toBe(false);
  });

  it("和 raw 无关的错误（锁屏截不了屏、助手崩了）照常抛出，不回退、不关 raw", async () => {
    const { instance, calls } = capturer(async () => { throw new Error("The input desktop is not accessible for screen capture."); });
    instance.prepare();
    await expect(instance.capture()).rejects.toThrow(/not accessible/);
    expect(calls).toHaveLength(1);
    expect(instance.usingRaw()).toBe(true);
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
