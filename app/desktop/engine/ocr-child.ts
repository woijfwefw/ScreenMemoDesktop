/**
 * OCR 子进程：引擎主进程（OcrSupervisor）有待识别的帧时才 fork 它，它加载模型、跑识别循环，连续空闲
 * idleExitMs 后关库、释放模型会话、自己退出——onnxruntime 和识别时长大的堆只有进程退出才还给系统。
 * - 主进程发 stop、或者 IPC 断了（引擎被强杀）：做完手上这帧就退出，不留孤儿进程；
 * - 出任何错（模型下载 / 加载失败、开库失败、识别循环里读写库出错）：发一条 error、以 1 退出，主进程按退避重启。
 * 只在带着 OCR_CHILD_FLAG、有 IPC 通道时才跑；别处 import 它不做任何事。
 */
import { constants as osConstants, setPriority } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../shared/db.js';
import { PpOcr, tuneSharp } from './ocr.js';
import {
  OCR_CHILD_FLAG, OcrQueue, Waker, attachWake, runOcrLoop,
  type OcrChildConfig, type OcrChildMessage, type OcrLoopEnd, type OcrParentMessage,
} from './ocr-worker.js';

/** IPC 断了（引擎被强杀）之后最多再等这么久：手上这帧还没做完也直接退出 */
export const DISCONNECT_EXIT_MS = 10_000;

/** 从命令行参数里取出主进程传来的配置；不是 OCR 子进程（没有标记或配置不对）就返回 undefined */
export function parseChildConfig(argv: readonly string[]): OcrChildConfig | undefined {
  const index = argv.indexOf(OCR_CHILD_FLAG);
  if (index < 0) return undefined;
  try {
    const value = JSON.parse(argv[index + 1] ?? '') as Partial<OcrChildConfig> | null;
    if (typeof value?.dataDir !== 'string' || typeof value.tier !== 'string') return undefined;
    const idle = Number(value.idleExitMs);
    return { dataDir: value.dataDir, tier: value.tier, idleExitMs: Number.isFinite(idle) && idle > 0 ? idle : 120_000 };
  } catch {
    return undefined;
  }
}

/** 发给主进程；等消息真的写进 IPC 再返回（马上就要退出时不能丢了那条 error） */
function send(message: OcrChildMessage): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) { resolve(); return; }
    try { process.send(message, undefined, undefined, () => resolve()); } catch { resolve(); }
  });
}

async function work(config: OcrChildConfig): Promise<OcrLoopEnd> {
  // 后台识别不和前台应用抢 CPU（Windows 上本来就继承引擎的「低于正常」，这里再明确设一次）
  try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch (error) { console.warn('设置 OCR 子进程优先级失败', error); }
  // 不要 libvips 的操作缓存、只用一个线程
  tuneSharp();
  const halt = new AbortController();
  const waker = new Waker();
  const stop = (why: string) => {
    if (halt.signal.aborted) return;
    console.info(`OCR 子进程${why}，做完手上这帧就退出`);
    halt.abort();
    waker.wake();
  };
  const onMessage = (message: Partial<OcrParentMessage> | null) => { if (message?.type === 'stop') stop('收到停止'); };
  const onDisconnect = () => {
    stop('和引擎的连接断了');
    setTimeout(() => process.exit(0), DISCONNECT_EXIT_MS).unref();
  };
  process.on('message', onMessage);
  process.once('disconnect', onDisconnect);
  const detachWake = attachWake(process, waker);
  try {
    const database = openDatabase(join(config.dataDir, 'screenmemo.db'));
    try {
      const ocr = await PpOcr.create(config.dataDir, config.tier);
      try {
        if (halt.signal.aborted) return 'stopped';
        const queue = new OcrQueue(database, ocr.engine);
        void send({ type: 'ready', engine: ocr.engine });
        return await runOcrLoop({
          queue,
          recognize: (path) => ocr.recognize(path),
          dataDir: config.dataDir,
          waker,
          idleExitMs: config.idleExitMs,
          stopped: () => halt.signal.aborted,
          // 两帧之间、出错后的退避（内存不足时 1–2 分钟）也要能被 stop 打断
          sleep: (ms) => delay(ms, undefined, { signal: halt.signal }).catch(() => {}),
          onFrameStart: (id) => { void send({ type: 'frame', id }); },
          onFrameEnd: () => { void send({ type: 'frame', id: null }); },
        });
      } finally {
        await ocr.close();
      }
    } finally {
      database.close();
    }
  } finally {
    detachWake();
    process.off('message', onMessage);
    process.off('disconnect', onDisconnect);
  }
}

/** 退出：断开 IPC 让主进程收到 close；万一还有句柄拖着，1 秒后强制退出 */
function finish(code: number): void {
  process.exitCode = code;
  if (process.connected) process.disconnect();
  setTimeout(() => process.exit(code), 1_000).unref();
}

const config = typeof process.send === 'function' ? parseChildConfig(process.argv) : undefined;
if (config) {
  work(config).then(
    (end) => {
      console.info(end === 'idle' ? 'OCR 子进程空闲，退出' : 'OCR 子进程已停止');
      finish(0);
    },
    async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('OCR 子进程出错，退出', error);
      await send({ type: 'error', message });
      finish(1);
    },
  );
}
