import { unlinkSync, watch, writeFileSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { dataDir } from "../shared/paths.js";
import { capture, disposeNative, frontmost, type FrontmostApp } from "../shared/native.js";
import { CaptureRules } from "./config.js";
import { FrameDeduper } from "./dedupe.js";
import { recognizeVision, tuneSharp } from "./ocr.js";
import type { OcrTier } from "./ocr-models.js";
import { scheduleOcrStart, wakeOcrWorker, type OcrStartSchedule, type OcrWorkerData } from "./ocr-worker.js";
import { Store } from "./store.js";
import { acquireInstance, filePid } from "./instance.js";
import { BrowserGuard, type GuardReason } from "./browser-guard.js";
import { clearHeartbeat, writeHeartbeat } from "./heartbeat.js";
import { keepCapturedFrame } from "./recheck.js";
import { startRecordingIndicator, type RecordingIndicator } from "./indicator.js";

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
  let ocrStart: OcrStartSchedule | undefined;
  let ppReady = false;
  /** 录制图标（通知区域 / 菜单栏）：后台录屏必须看得见，引擎在录就一直显示 */
  let indicator: RecordingIndicator | undefined;
  const stopPath = join(directory, "engine.stop");
  const stop = () => {
    if (stopping) return;
    stopping = true;
    indicator?.dispose();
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
    // 后台录屏不和前台应用抢 CPU：整个进程（采集、编码、OCR 工作线程）降到「低于正常」。
    // Windows 上 PRIORITY_BELOW_NORMAL 对应 BELOW_NORMAL_PRIORITY_CLASS，其他平台是 nice 10。CPU 秒数不变，只是让路。
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch (error) { console.warn("设置采集优先级失败", error); }
    // 第一次用 sharp（Store 编码、去重算 pHash）之前：不要 libvips 的操作缓存、只用一个线程
    tuneSharp();
    // 存完一帧（行已经写进库）叫醒 OCR 工作线程：它空闲时只是 30 秒兜底查一次库
    store = new Store(directory, { onFrameSaved: () => wakeOcrWorker(worker) });
    const rules = new CaptureRules(directory);
    const tier = modelTier(rules.ocrModel);
    writeOcrStatus(directory, tier, false);
    const startOcr = () => {
      if (stopping) return;
      const workerData: OcrWorkerData = { role: "ocr", dataDir: directory, tier };
      const ocrWorker = new Worker(new URL("./ocr-worker.js", import.meta.url), { workerData });
      worker = ocrWorker;
      ocrWorker.on("message", (message: {type?: string; message?: string}) => {
        if (message.type === "ready") {
          ppReady = true;
          writeOcrStatus(directory, tier, true);
        } else if (message.type === "error") {
          // 模型加载失败或识别循环出错：工作线程随后自己退出（exit 回调把状态改回未就绪）
          console.warn("PP-OCR 工作线程出错", message.message);
        }
      });
      ocrWorker.on("error", (error) => {
        ppReady = false;
        writeOcrStatus(directory, tier, false);
        console.warn("OCR 工作线程失败", error);
      });
      ocrWorker.on("exit", (code) => {
        ppReady = false;
        if (!stopping) {
          writeOcrStatus(directory, tier, false);
          console.warn("OCR 工作线程已退出", { code });
        }
      });
    };
    // 由登录拉起时 OCR（连同模型加载）推迟一会儿再起，开机最忙的那段时间只截图；推迟期间存的帧之后照样补上
    ocrStart = scheduleOcrStart(startOcr);
    // 显示失败不抛错（只记日志）；停止时先收图标再关原生助手
    if (!stopping) indicator = await startRecordingIndicator({ dataDir: directory, enginePid: process.pid });

    const fallbackInterval = envInteger("SM_CAPTURE_INTERVAL_MS", 5000);
    const fallbackThreshold = envInteger("SM_PHASH_THRESHOLD", 12);
    const deduper = new FrameDeduper(rules.phashThreshold ?? fallbackThreshold);
    const lastPerApp = new Map<string, number>();
    // 装了浏览器扩展时：排除的域名、无痕窗口在前台就不截（没装扩展时只按标题认 Edge 的 InPrivate 窗口）；
    // 刚开始 / 恢复录制、睡醒、浏览器刚启动，扩展的标签状态还没跟上时先不截浏览器（读宿主状态文件知道哪些扩展
    // 连着但在暂停、见过哪些扩展）；两次检查隔得比心跳过期阈值还久就当睡过（所以要知道采集间隔）；
    // 守卫读库失败会自己退避重试，状态写进 browser-guard.status 给设置页看
    const guard = new BrowserGuard(store.db, Date.now(), {
      statusPath: join(directory, "browser-guard.status"),
      hostStatusDir: join(directory, "browser-host"),
      policy: rules.browserPolicy,
      captureIntervalMs: Math.max(500, rules.captureIntervalMs ?? fallbackInterval),
    });
    let browserSkipping: GuardReason | null = null;
    const browserBlocked = (app: FrontmostApp) => {
      const policy = rules.browserPolicy;
      guard.poll(Date.now(), policy);
      const reason = guard.verdict(app, policy);
      if (reason !== browserSkipping) {
        browserSkipping = reason;
        if (reason) console.info("浏览器当前页面不截图，暂停截图", { reason });
        else console.info("浏览器已离开不截图的页面，恢复截图");
      }
      return reason !== null;
    };
    const allowed = (app: FrontmostApp) => !rules.isExcluded(app.appId) && !browserBlocked(app);
    // 截图期间可能切了应用、切到了排除的页面：不管截图前是什么都再读一次前台，换了应用、或者按截完时的前台不该截就丢掉这一帧
    const stillAllowed = async (app: FrontmostApp) => keepCapturedFrame(app, await frontmost(), allowed);
    let saved = 0;
    console.info("采集引擎已启动", { pid: process.pid, dataDir: directory });
    while (!stopping) {
      const started = Date.now();
      const loaded = rules.refresh();
      const interval = Math.max(500, rules.captureIntervalMs ?? fallbackInterval);
      deduper.setThreshold(rules.phashThreshold ?? fallbackThreshold);
      checkStop();
      if (stopping) break;
      writeHeartbeat(directory);
      // 每轮都读一次：前台不是浏览器、应用被排除时也让守卫跟上事件，browser-guard.status 也保持新鲜
      guard.poll(Date.now(), rules.browserPolicy, interval);
      if (loaded) {
        try {
          const app = await frontmost();
          if (!stopping && allowed(app)) {
            const capturedAt = Date.now();
            const customInterval = rules.appIntervalMs(app.appId);
            const last = app.appId === null ? undefined : lastPerApp.get(app.appId);
            if (customInterval === undefined || last === undefined || capturedAt - last >= customInterval) {
              const image = await capture();
              if (!stopping && await stillAllowed(app) && await deduper.changed(image.bytes)) {
                const id = await store.saveFrame(image.bytes, capturedAt, app.appId, app.windowTitle, rules.encodeFor(app.appId));
                if (id !== null) {
                  saved += 1;
                  if (app.appId !== null) lastPerApp.set(app.appId, capturedAt);
                  // 登录后推迟 OCR 的这段时间也不用 Vision 顶上：PP-OCR 起来后反正要重识别一遍
                  if (process.platform === "darwin" && !ppReady && !stopping && !ocrStart.deferred()) {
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
    // 先删心跳：浏览器扩展的宿主几秒内就暂停记录，不用等心跳过期（还持有实例锁，新引擎要等 release 后才会写新心跳）
    clearHeartbeat(directory);
    watcher.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    indicator?.dispose();
    disposeNative();
    ocrStart?.cancel();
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
