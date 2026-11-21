import { readFileSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "../shared/paths.js";
import { disposeNative, frontmost, type FrontmostApp } from "../shared/native.js";
import { CaptureRules } from "./config.js";
import { FrameDeduper } from "./dedupe.js";
import { FrameCapturer } from "./raw-capture.js";
import { recognizeVision, tuneSharp } from "./ocr.js";
import type { OcrTier } from "./ocr-models.js";
import { OCR_IDLE_EXIT_MS, OcrQueue, OcrSupervisor, scheduleOcrStart, type OcrStartSchedule } from "./ocr-worker.js";
import { Store } from "./store.js";
import { acquireInstance, filePid } from "./instance.js";
import { BrowserGuard, type GuardReason } from "./browser-guard.js";
import { clearHeartbeat, writeHeartbeat } from "./heartbeat.js";
import { keepCapturedFrame } from "./recheck.js";
import { startRecordingIndicator, type RecordingIndicator } from "./indicator.js";
import { buildInfoPath, clearEngineBuild, readBuildInfo, UNKNOWN_BUILD, writeEngineBuild } from "./build-stamp.js";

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

/**
 * 上次记下的 OCR 状态是不是同一个模型、已就绪。ready 的意思是「最近一次加载模型成功，之后没有加载失败或崩溃」：
 * OCR 子进程空闲退出、引擎重启后还没拉起子进程时，都沿用上次的结果，设置页不会因为子进程不在就显示「未就绪」。
 */
function previousOcrReady(directory: string, tier: OcrTier): boolean {
  try {
    const status = JSON.parse(readFileSync(join(directory, "ocr.status"), "utf8")) as { ready?: unknown; target?: unknown };
    return status.ready === true && status.target === engineName(tier);
  } catch { return false; }
}

/**
 * 本引擎的构建标识：入口 engine/main.js 上一层的 build-info.json（scripts/build-desktop.mjs 写）。模块一加载就读：
 * 越早读，越不会撞上「代码已经加载了，build-info.json 又被重新编译改写」。读不到用 "unknown"（应用会当成旧版换掉）
 */
const engineBuild = readBuildInfo(buildInfoPath(fileURLToPath(new URL("..", import.meta.url)))) ?? UNKNOWN_BUILD;

async function main(): Promise<void> {
  const directory = dataDir();
  const release = acquireInstance(directory);
  if (!release) {
    console.info("已有引擎实例在运行，本进程退出");
    return;
  }
  // 拿到实例锁就写 engine.build：应用据此认出在跑的引擎是不是这一版的代码，不是就换掉（见 engine-control.ts）
  let stamped = false;
  try {
    writeEngineBuild(directory, engineBuild);
    stamped = true;
  } catch (error) { console.warn("写入 engine.build 失败", error); }
  console.info("引擎构建标识", { build: engineBuild });
  let stopping = false;
  let wake: (() => void) | undefined;
  let store: Store | undefined;
  /** OCR 子进程的管理者：有待识别的帧才拉起子进程，空闲 2 分钟子进程自己退出 */
  let ocr: OcrSupervisor | undefined;
  let ocrStart: OcrStartSchedule | undefined;
  /** PP-OCR 可用（最近一次加载模型成功、之后没出错）；macOS 上不可用时用 Vision 顶上 */
  let ppReady = false;
  /** 录制图标（通知区域 / 菜单栏）：后台录屏必须看得见，引擎在录就一直显示 */
  let indicator: RecordingIndicator | undefined;
  /** 截图：raw 模式（像素走 <数据目录>/tmp/capture 下的临时文件），助手不认时回退 PNG */
  const capturer = new FrameCapturer(directory);
  const stopPath = join(directory, "engine.stop");
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // 马上（同步）不再拉起 OCR 子进程：这一刻可能正有一帧在编码、写库，存完回调 frameSaved、或者兜底轮询到点，
    // 都不能再拉起一个要先加载模型才会理睬停止的子进程
    ocr?.halt();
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
    // 存完一帧（行已经写进库）：OCR 子进程活着就叫醒它，不在就查一次有没有待识别的帧、有就拉起。
    // 已经决定停止时不理（这帧是停止前截的、编码时停止请求才到）：仍是待识别，下次再识别
    const savedStore = new Store(directory, { onFrameSaved: () => { if (!stopping) ocr?.frameSaved(); } });
    store = savedStore;
    const rules = new CaptureRules(directory);
    const tier = modelTier(rules.ocrModel);
    ppReady = previousOcrReady(directory, tier);
    writeOcrStatus(directory, tier, ppReady);
    // 主进程这边只用它查「有没有待识别的帧」（走 idx_screenshots_ocr_pick，亚毫秒级）和给崩溃时正在识别的帧记失败；
    // 引擎名以子进程加载模型后报的为准
    let queue = new OcrQueue(savedStore.db, engineName(tier));
    ocr = new OcrSupervisor({
      childPath: fileURLToPath(new URL("./ocr-child.js", import.meta.url)),
      config: { dataDir: directory, tier, idleExitMs: envInteger("SM_OCR_IDLE_EXIT_MS", OCR_IDLE_EXIT_MS) },
      hasPending: () => queue.next() !== undefined,
      // 像是内存不足的崩溃给的 error 会被认成暂时性的：不计次数、不标失败
      frameCrashed: (id, error) => { queue.fail(id, error); },
      onReady: (ready, engine) => {
        if (ready && engine && engine !== queue.engine) queue = new OcrQueue(savedStore.db, engine);
        if (ready === ppReady) return;
        ppReady = ready;
        if (!stopping) writeOcrStatus(directory, tier, ready);
      },
    });
    const supervisor = ocr;
    // 由登录拉起时 OCR（连同模型加载）推迟一会儿再起，开机最忙的那段时间只截图；推迟期间存的帧之后照样补上
    ocrStart = scheduleOcrStart(() => { if (!stopping) supervisor.start(); });
    // 显示失败不抛错（只记日志）；停止时先收图标再关原生助手
    if (!stopping) indicator = await startRecordingIndicator({ dataDir: directory, enginePid: process.pid });

    capturer.prepare();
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
              const image = await capturer.capture();
              if (!stopping && await stillAllowed(app) && await deduper.changed(image)) {
                const id = await store.saveFrame(image, capturedAt, app.appId, app.windowTitle, rules.encodeFor(app.appId));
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
    capturer.dispose();
    ocrStart?.cancel();
    // 通知 OCR 子进程马上退出（正在识别的帧放下，仍是待识别），等它退出（超时就结束它），不留孤儿进程；之后才关库
    try { await ocr?.stop(); }
    finally {
      try { store?.close(); }
      finally {
        try { if (filePid(stopPath) === process.pid) unlinkSync(stopPath); }
        finally {
          // 放锁之前删：放锁之后新引擎才可能写它自己的那份；只删写着自己 pid 的
          if (stamped) clearEngineBuild(directory);
          release();
        }
      }
    }
  }
}

main().catch((error) => {
  console.error("采集引擎退出", error);
  process.exitCode = 1;
});
