/**
 * OCR 子进程：引擎主进程（OcrSupervisor）有待识别的帧时才 fork 它，它加载模型、跑识别循环，连续空闲
 * idleExitMs 后关库、释放模型会话、自己退出——onnxruntime 和识别时长大的堆只有进程退出才还给系统。
 * - 主进程发 stop（引擎要停了），或者 IPC 断了（引擎被强杀 / 崩溃；Windows 上子进程是 detached 拉起的、不在引擎的
 *   作业对象里，系统不会随引擎结束它，全靠这条）：手上这帧不做完、不写结果，关库后马上退出——
 *   这帧仍是待识别，下次（或重启后的引擎拉起的子进程）再识别。一帧要 5 秒上下，做完再退的话「停止录制」、
 *   带停止的退出、安装更新都要白等这么久，还常常等满 5 秒被 kill、这帧照样作废；IPC 断了时做完再退，
 *   新引擎这段时间里拉起的子进程多半会挑中同一帧（都挑最新的），识别两次；
 * - 系统内存不足：把退避时长报给主进程，释放模型会话、关库、以 0 退出，主进程到点再拉起；
 * - 出任何错（模型下载 / 加载失败、开库失败、识别循环里读写库出错）：发一条 error、以 1 退出，主进程按退避重启。
 * 只在带着 OCR_CHILD_FLAG、有 IPC 通道时才跑；别处 import 它不做任何事。
 */
import { constants as osConstants, setPriority } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../shared/db.js';
import { PpOcr, tuneSharp } from './ocr.js';
import {
  OCR_CHILD_FLAG, OcrQueue, Waker, attachWake, runOcrLoop,
  type OcrChildConfig, type OcrChildMessage, type OcrLoopEnd, type OcrParentMessage,
} from './ocr-worker.js';

/** IPC 断了（引擎被强杀）时不在识别中（加载模型、空闲等待）：最多再等这么久收尾，过了直接退出 */
export const DISCONNECT_EXIT_MS = 10_000;

function backoffRange(value: unknown): { min: number; max: number } | undefined {
  const range = value as { min?: unknown; max?: unknown } | null | undefined;
  const min = Number(range?.min);
  const max = Number(range?.max);
  return Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min ? { min, max } : undefined;
}

/** 从命令行参数里取出主进程传来的配置；不是 OCR 子进程（没有标记或配置不对）就返回 undefined */
export function parseChildConfig(argv: readonly string[]): OcrChildConfig | undefined {
  const index = argv.indexOf(OCR_CHILD_FLAG);
  if (index < 0) return undefined;
  try {
    const value = JSON.parse(argv[index + 1] ?? '') as Partial<OcrChildConfig> | null;
    if (typeof value?.dataDir !== 'string' || typeof value.tier !== 'string') return undefined;
    const idle = Number(value.idleExitMs);
    const config: OcrChildConfig = { dataDir: value.dataDir, tier: value.tier, idleExitMs: Number.isFinite(idle) && idle > 0 ? idle : 120_000 };
    const oomBackoffMs = backoffRange(value.oomBackoffMs);
    if (oomBackoffMs) config.oomBackoffMs = oomBackoffMs;
    return config;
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
    console.info(`OCR 子进程${why}，退出`);
    halt.abort();
    waker.wake();
  };
  let database: DatabaseSync | undefined;
  /** 正在识别的帧（onFrameStart 到 onFrameEnd 之间） */
  let busyFrame: number | undefined;
  /**
   * 正在识别就放下这帧、马上退出（不写结果，仍是待识别）。这里是同步的事件回调：写库是同步的，不会正好在写库的
   * 半中间；推理是一次次的原生调用，回调只会在两次调用之间跑。不调 ocr.close()——识别还在半路（解码可能还在线程池里），
   * 这时释放会话不安全，进程退出时系统一并回收。不在识别中返回 false：识别循环会因为 stopped 自己返回、正常收尾
   */
  const abandonFrame = (): boolean => {
    if (busyFrame === undefined) return false;
    console.info(`OCR 子进程放下正在识别的帧 ${busyFrame}，直接退出`);
    try { database?.close(); } catch (error) { console.warn('关闭数据库失败', error); }
    process.exit(0);
  };
  const onMessage = (message: Partial<OcrParentMessage> | null) => {
    if (message?.type !== 'stop') return;
    stop('收到停止');
    abandonFrame();
  };
  const onDisconnect = () => {
    stop('和引擎的连接断了');
    if (abandonFrame()) return;
    // 不在识别中：识别循环马上会因为 stopped 返回，正常关会话、关库；万一卡住，过一会儿也直接退出
    setTimeout(() => process.exit(0), DISCONNECT_EXIT_MS).unref();
  };
  process.on('message', onMessage);
  process.once('disconnect', onDisconnect);
  const detachWake = attachWake(process, waker);
  try {
    database = openDatabase(join(config.dataDir, 'screenmemo.db'));
    try {
      const ocr = await PpOcr.create(config.dataDir, config.tier);
      try {
        if (halt.signal.aborted) return { reason: 'stopped' };
        const queue = new OcrQueue(database, ocr.engine);
        void send({ type: 'ready', engine: ocr.engine });
        return await runOcrLoop({
          queue,
          recognize: (path) => ocr.recognize(path),
          dataDir: config.dataDir,
          waker,
          idleExitMs: config.idleExitMs,
          outOfMemoryBackoffMs: config.oomBackoffMs,
          stopped: () => halt.signal.aborted,
          // 两帧之间、出错后的等待也要能被 stop 打断
          sleep: (ms) => delay(ms, undefined, { signal: halt.signal }).catch(() => {}),
          onFrameStart: (id) => { busyFrame = id; void send({ type: 'frame', id }); },
          onFrameEnd: () => { busyFrame = undefined; void send({ type: 'frame', id: null }); },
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
    async (end) => {
      if (end.reason === 'out-of-memory') {
        // 模型会话和库已经关了；告诉主进程多久之后再拉起，再退出把内存还给系统
        console.info(`OCR 子进程因系统内存不足退出，${Math.round(end.backoffMs / 1000)} 秒后由引擎重新拉起`);
        await send({ type: 'backoff', ms: end.backoffMs });
      } else {
        console.info(end.reason === 'idle' ? 'OCR 子进程空闲，退出' : 'OCR 子进程已停止');
      }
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
