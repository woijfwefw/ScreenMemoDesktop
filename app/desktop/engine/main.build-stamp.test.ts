/**
 * 引擎主循环（main.ts）写 / 删 engine.build：采集、编码、原生助手、OCR 都换成假的，数据目录用临时目录，
 * 不截图、不起子进程、不碰真实数据。只看构建标识：拿到实例锁后写下（带自己的 pid），退出时删掉自己那份、
 * 已经被别的引擎改写的不动；构建标识也记进日志。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  dir: "",
  events: [] as string[],
  /** 第一帧编码时看到的 engine.build 原文 */
  stampDuringRun: null as string | null,
  /** 第一帧编码时把 engine.build 改写成别的引擎的（模拟极端情况：别人已经写了新的） */
  overwriteWith: null as string | null,
}));

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), setPriority: () => {} }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => h.dir }));
vi.mock("../shared/native.js", () => ({
  frontmost: async () => ({ appId: "notepad.exe", windowTitle: "notes" }),
  capture: async () => ({ bytes: Buffer.from("frame"), width: 1, height: 1 }),
  releaseRawBuffer: () => {},
  removeRawFile: () => {},
  disposeNative: () => {},
}));
vi.mock("./config.js", () => ({
  CaptureRules: class {
    ocrModel = undefined;
    phashThreshold = undefined;
    captureIntervalMs = 50;
    browserPolicy = {};
    refresh() { return true; }
    isExcluded() { return false; }
    appIntervalMs() { return undefined; }
    encodeFor() { return {}; }
  },
}));
vi.mock("./dedupe.js", () => ({ FrameDeduper: class { setThreshold() {} async changed() { return true; } } }));
vi.mock("./ocr.js", () => ({ tuneSharp: () => {}, recognizeVision: async () => ({ text: "" }) }));
vi.mock("./browser-guard.js", () => ({ BrowserGuard: class { poll() {} verdict() { return null; } } }));
vi.mock("./heartbeat.js", () => ({ writeHeartbeat: () => {}, clearHeartbeat: () => {} }));
vi.mock("./recheck.js", () => ({ keepCapturedFrame: () => true }));
vi.mock("./indicator.js", () => ({ startRecordingIndicator: async () => ({ dispose: () => {} }) }));
// 构建标识固定成一个已知值（源码树里没有 build-info.json，真读的话是 "unknown"）
vi.mock("./build-stamp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./build-stamp.js")>()),
  readBuildInfo: () => "build-under-test",
}));
vi.mock("./instance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./instance.js")>()),
  acquireInstance: () => {
    h.events.push("acquire");
    return () => {
      // 放锁那一刻 engine.build 还在不在
      h.events.push(existsSync(join(h.dir, "engine.build")) ? "release（engine.build 还在）" : "release");
    };
  },
}));
vi.mock("./ocr-worker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ocr-worker.js")>();
  class Supervisor { start() {} frameSaved() {} halt() {} async stop() {} }
  class FakeQueue { constructor(_db: unknown, readonly engine: string) {} next() { return undefined; } fail() { return {}; } }
  return { ...actual, OcrSupervisor: Supervisor, OcrQueue: FakeQueue };
});
vi.mock("./store.js", () => ({
  Store: class {
    db = {};
    async saveFrame() {
      try { h.stampDuringRun = readFileSync(join(h.dir, "engine.build"), "utf8"); } catch { h.stampDuringRun = null; }
      if (h.overwriteWith !== null) writeFileSync(join(h.dir, "engine.build"), h.overwriteWith);
      // 存完这一帧就停下
      writeFileSync(join(h.dir, "engine.stop"), String(process.pid));
      return 1;
    }
    filePathOf() { return undefined; }
    absPath(relative: string) { return relative; }
    setOcrText() {}
    frameCount() { return 1; }
    close() {}
  },
}));

describe("引擎写 / 删 engine.build", () => {
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.resetModules();
    h.dir = mkdtempSync(join(tmpdir(), "sm-engine-build-"));
    h.events.length = 0;
    h.stampDuringRun = null;
    h.overwriteWith = null;
    info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("拿到实例锁后写下构建标识和自己的 pid，记一行日志；退出时放锁之前删掉", async () => {
    await import("./main.js");
    expect(await until(() => h.events.some((event) => event.startsWith("release")), 15_000)).toBe(true);
    expect(h.stampDuringRun).not.toBeNull();
    expect(JSON.parse(h.stampDuringRun!)).toEqual({ build: "build-under-test", pid: process.pid });
    expect(h.events).toEqual(["acquire", "release"]);
    expect(existsSync(join(h.dir, "engine.build"))).toBe(false);
    expect(info).toHaveBeenCalledWith("引擎构建标识", { build: "build-under-test" });
  }, 30_000);

  it("engine.build 已经被别的引擎改写：退出时不动它", async () => {
    const other = JSON.stringify({ build: "someone-else", pid: process.pid + 1 });
    h.overwriteWith = other;
    await import("./main.js");
    expect(await until(() => h.events.some((event) => event.startsWith("release")), 15_000)).toBe(true);
    expect(readFileSync(join(h.dir, "engine.build"), "utf8")).toBe(other);
  }, 30_000);
});
