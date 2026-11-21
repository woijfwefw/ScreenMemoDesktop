/**
 * 引擎主循环（main.ts）的接线：采集、编码、原生助手、OCR 子进程的管理者都换成假的，数据目录用临时目录，
 * 不截图、不起子进程、不碰真实数据。只看 main.ts 自己的时序：停止请求正赶上一帧在编码时，这帧存完后不再去拉起 OCR。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ dir: "", events: [] as string[], captures: [] as Array<{ rawPath: string } | undefined> }));

async function until(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

// 引擎一起来就把自己降到「低于正常」：别把跑测试的进程也降了
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), setPriority: () => {} }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => h.dir }));
vi.mock("../shared/native.js", () => ({
  frontmost: async () => ({ appId: "notepad.exe", windowTitle: "notes" }),
  // 引擎截图走 raw 模式（带 rawPath）；这里回旧格式（PNG），也就是混版的旧助手的样子，引擎照样能用
  capture: async (options?: { rawPath: string }) => {
    h.captures.push(options);
    return { bytes: Buffer.from("frame"), width: 1, height: 1 };
  },
  releaseRawBuffer: () => {},
  removeRawFile: () => {},
  disposeNative: () => { h.events.push("disposeNative"); },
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
vi.mock("./indicator.js", () => ({
  startRecordingIndicator: async () => ({ dispose: () => { h.events.push("indicator.dispose"); } }),
}));
vi.mock("./instance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./instance.js")>()),
  acquireInstance: () => () => { h.events.push("release"); },
}));
vi.mock("./ocr-worker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ocr-worker.js")>();
  /** 只记下引擎对它做了什么：frameSaved 在没有子进程时会去查积压、有就拉起一个子进程 */
  class RecordingSupervisor {
    private halted = false;
    start() { h.events.push("ocr.start"); }
    frameSaved() { h.events.push(this.halted ? "ocr.frameSaved（已 halt，不会拉起）" : "ocr.frameSaved"); }
    halt() { this.halted = true; h.events.push("ocr.halt"); }
    async stop() { this.halted = true; h.events.push("ocr.stop"); }
  }
  class FakeQueue {
    constructor(_db: unknown, readonly engine: string) {}
    next() { return undefined; }
    fail() { return { transient: false, failures: 1, gaveUp: false }; }
  }
  return { ...actual, OcrSupervisor: RecordingSupervisor, OcrQueue: FakeQueue };
});
vi.mock("./store.js", () => ({
  Store: class {
    db = {};
    constructor(_directory: string, private readonly options: { onFrameSaved?: (id: number) => void }) {}
    async saveFrame() {
      // 这一帧正在编码（无损 WebP 约 1 秒）时，用户点了录制图标的「停止录制」：引擎的文件监听收到停止请求、调了 stop()
      writeFileSync(join(h.dir, "engine.stop"), String(process.pid));
      if (!(await until(() => h.events.includes("indicator.dispose"), 10_000))) throw new Error("引擎没有收到停止请求");
      h.events.push("store.saved");
      this.options.onFrameSaved?.(1);
      return 1;
    }
    filePathOf() { return undefined; }
    absPath(relative: string) { return relative; }
    setOcrText() {}
    frameCount() { return 1; }
    close() { h.events.push("store.close"); }
  },
}));

describe("引擎主循环", () => {
  beforeEach(() => {
    h.dir = mkdtempSync(join(tmpdir(), "sm-engine-main-"));
    h.events.length = 0;
    h.captures.length = 0;
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("停止请求正赶上一帧在编码：停止的那一刻就让 OCR 不再拉起子进程，这帧存完也不去拉起；随后照常收尾", async () => {
    await import("./main.js");
    expect(await until(() => h.events.includes("release"), 15_000)).toBe(true);
    const stoppedAt = h.events.indexOf("indicator.dispose");
    // stop() 里先 halt，再收图标
    expect(h.events.indexOf("ocr.halt")).toBeGreaterThanOrEqual(0);
    expect(h.events.indexOf("ocr.halt")).toBeLessThan(stoppedAt);
    // 停止之后存完的那帧：不再交给 OCR（以前会 fork 一个子进程，它要先加载模型才理睬停止）
    expect(h.events.slice(stoppedAt)).not.toContain("ocr.frameSaved");
    expect(h.events.indexOf("store.saved")).toBeGreaterThan(stoppedAt);
    // 收尾顺序：先等 OCR 停下，再关库、放锁
    const tail = h.events.filter((event) => ["ocr.stop", "store.close", "release"].includes(event));
    expect(tail).toEqual(["ocr.stop", "store.close", "release"]);
    // 截图带着数据目录下 tmp/capture 里的 raw 文件路径；退出后临时目录（连同空的 tmp/）删掉了
    expect(h.captures).toEqual([{ rawPath: join(h.dir, "tmp", "capture", "frame.raw") }]);
    expect(existsSync(join(h.dir, "tmp"))).toBe(false);
  }, 30_000);
});
