import { mkdirSync, readFileSync, rmdirSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { dataDir } from "../shared/paths.js";
import { capture, disposeNative, frontmost } from "../shared/native.js";
import { CaptureRules } from "./config.js";
import { FrameDeduper } from "./dedupe.js";
import { recognizeVision } from "./ocr.js";
import type { OcrTier } from "./ocr-models.js";
import { Store } from "./store.js";

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function filePid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

function acquireInstance(directory: string): (() => void) | undefined {
  const pidPath = join(directory, "engine.pid");
  const previous = filePid(pidPath);
  if (previous !== undefined && processAlive(previous)) return undefined;
  const lockPath = join(directory, "engine.lock");
  const ownerPath = join(lockPath, "pid");
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = filePid(ownerPath);
    if (owner === undefined || processAlive(owner)) return undefined;
    try {
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
      mkdirSync(lockPath);
    } catch (cleanupError) {
      if (["EEXIST", "ENOENT", "ENOTEMPTY"].includes((cleanupError as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw cleanupError;
    }
  }
  try {
    try { unlinkSync(join(directory, "engine.stop")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    writeFileSync(ownerPath, String(process.pid));
    writeFileSync(pidPath, String(process.pid));
  } catch (error) {
    if (filePid(ownerPath) === process.pid) unlinkSync(ownerPath);
    rmdirSync(lockPath);
    throw error;
  }
  return () => {
    if (filePid(pidPath) === process.pid) unlinkSync(pidPath);
    if (filePid(ownerPath) === process.pid) {
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
    }
  };
}

function envInteger(key: string, fallback: number): number {
  const value = process.env[key];
  if (value === undefined || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function modelTier(value: string | undefined): OcrTier {
  return value === "medium" || value === "mobile" ? value : "best";
}

function engineName(tier: OcrTier): string {
  return tier === "medium" ? "ppocr-v6-medium" : tier === "mobile" ? "ppocr-v6-tiny" : "ppocr-v6-small";
}

function writeOcrStatus(directory: string, tier: OcrTier, ready: boolean): void {
  try {
    writeFileSync(join(directory, "ocr.status"), JSON.stringify({
      backend: ready ? engineName(tier) : process.platform === "darwin" ? "vision" : "initializing",
      ready,
      target: engineName(tier),
    }));
  } catch (error) { console.warn("写入 OCR 状态失败", error); }
}

async function main(): Promise<void> {
  const directory = dataDir();
  const release = acquireInstance(directory);
  if (!release) {
    console.info("已有引擎实例在运行，本进程退出");
    return;
  }
  let stopping = false;
  let wake: (() => void) | undefined;
  let store: Store | undefined;
  let worker: Worker | undefined;
  let ppReady = false;
  const stopPath = join(directory, "engine.stop");
  const stop = () => {
    if (stopping) return;
    stopping = true;
    disposeNative();
    wake?.();
  };
  const checkStop = () => { if (filePid(stopPath) === process.pid) stop(); };
  const watcher = watch(directory, (_event, filename) => {
    if (filename === "engine.stop") checkStop();
  });
  watcher.on("error", (error) => console.warn("引擎控制文件监听失败", error));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (process.platform !== "win32") {
      try { setPriority(0, 10); } catch (error) { console.warn("设置采集优先级失败", error); }
    }
    store = new Store(directory);
    const rules = new CaptureRules(directory);
    const tier = modelTier(rules.ocrModel);
    writeOcrStatus(directory, tier, false);
    worker = new Worker(new URL("./ocr-worker.js", import.meta.url), { workerData: { dataDir: directory, tier } });
    worker.on("message", (message: {type?: string; message?: string}) => {
      if (message.type === "ready") {
        ppReady = true;
        writeOcrStatus(directory, tier, true);
      } else if (message.type === "error") {
        console.warn("PP-OCR 初始化失败", message.message);
      }
    });
    worker.on("error", (error) => {
      ppReady = false;
      writeOcrStatus(directory, tier, false);
      console.warn("OCR 工作线程失败", error);
    });
    worker.on("exit", (code) => {
      ppReady = false;
      if (!stopping) {
        writeOcrStatus(directory, tier, false);
        console.warn("OCR 工作线程已退出", { code });
      }
    });

    const fallbackInterval = envInteger("SM_CAPTURE_INTERVAL_MS", 5000);
    const fallbackThreshold = envInteger("SM_PHASH_THRESHOLD", 12);
    const deduper = new FrameDeduper(rules.phashThreshold ?? fallbackThreshold);
    const lastPerApp = new Map<string, number>();
    let saved = 0;
    console.info("采集引擎已启动", { pid: process.pid, dataDir: directory });
    while (!stopping) {
      const started = Date.now();
      const loaded = rules.refresh();
      const interval = Math.max(500, rules.captureIntervalMs ?? fallbackInterval);
      deduper.setThreshold(rules.phashThreshold ?? fallbackThreshold);
      checkStop();
      if (stopping) break;
      writeFileSync(join(directory, "engine.heartbeat"), String(Date.now()));
      if (loaded) {
        try {
          const app = await frontmost();
          if (!stopping && !rules.isExcluded(app.appId)) {
            const capturedAt = Date.now();
            const customInterval = rules.appIntervalMs(app.appId);
            const last = app.appId === null ? undefined : lastPerApp.get(app.appId);
            if (customInterval === undefined || last === undefined || capturedAt - last >= customInterval) {
              const image = await capture();
              if (!stopping && await deduper.changed(image.bytes)) {
                const id = await store.saveFrame(image.bytes, capturedAt, app.appId, app.windowTitle, rules.encodeFor(app.appId));
                if (id !== null) {
                  saved += 1;
                  if (app.appId !== null) lastPerApp.set(app.appId, capturedAt);
                  if (process.platform === "darwin" && !ppReady && !stopping) {
                    const relative = store.filePathOf(id);
                    if (relative) {
                      try {
                        const result = await recognizeVision(store.absPath(relative), directory);
                        if (result.text && !ppReady) store.setOcrText(id, result.text, "vision", result.regions);
                      } catch (error) { console.warn("Vision OCR 失败", error); }
                    }
                  }
                  console.info("已记录一帧", { id, saved });
                }
              }
            }
          }
        } catch (error) { if (!stopping) console.warn("采集失败", error); }
      }
      if (!stopping) {
        const remaining = Math.max(0, interval - (Date.now() - started));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { wake = undefined; resolve(); }, remaining);
          wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
      }
    }
    console.info("采集引擎已停止", { saved, total: store.frameCount() });
  } finally {
    stopping = true;
    watcher.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    disposeNative();
    try { if (worker) await worker.terminate(); }
    finally {
      try { store?.close(); }
      finally {
        if (filePid(stopPath) === process.pid) unlinkSync(stopPath);
        release();
      }
    }
  }
}

main().catch((error) => {
  console.error("采集引擎退出", error);
  process.exitCode = 1;
});
