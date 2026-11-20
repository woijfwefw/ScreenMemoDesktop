import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { ENGINE_ENV } from '../engine-spawn.js';
import { openDatabase } from '../shared/db.js';
import { PpOcr, tuneSharp, type OcrResult } from './ocr.js';

/** 识别失败、不再重试的帧在 ocr_engine 里的标记（数据层也按它认「识别失败」） */
export const OCR_FAILED = 'failed';
/** 非内存类的错误，同一帧累计失败几次才标 OCR_FAILED（文件刚被占用之类的偶发错误再试就好） */
export const MAX_OCR_FAILURES = 3;
/** 没有待识别的帧时的兜底轮询间隔：平时靠主线程存完一帧发来的 wake 消息叫醒 */
export const IDLE_POLL_MS = 30_000;
/** 识别完一帧后歇一下再取下一帧 */
export const BETWEEN_FRAMES_MS = 300;
/** 非内存类错误后隔一会儿再试同一帧 */
export const ERROR_RETRY_MS = 5_000;
/** 系统内存吃紧（bad_alloc）后的退避：1–2 分钟之间随机，等系统缓过来 */
export const OUT_OF_MEMORY_BACKOFF_MS = { min: 60_000, max: 120_000 } as const;
/** 由登录拉起时推迟多久再加载 OCR 模型、开始识别（开机最忙的那段时间只截图） */
export const LOGIN_OCR_DELAY_MS = 90_000;

/** 主线程发给 OCR 工作线程的消息：刚存了一帧，空闲等待中就马上去取 */
export interface OcrWakeMessage { type: 'wake' }
/** 主线程创建 OCR 工作线程时带的 workerData */
export interface OcrWorkerData { role: 'ocr'; dataDir: string; tier: string }

export interface PendingFrame { id: number; file_path: string; captured_at: number }
const PICK_COLUMNS = 'id, file_path, captured_at';
/** schema 19 建的索引（shared/db.ts migrateOcrQueue），开库时一定已经在 */
const PICK_INDEX = 'idx_screenshots_ocr_pick';

export interface OcrFailure {
  /**
   * 系统内存吃紧（onnxruntime 的 std::bad_alloc）：不是这帧的问题，过一会儿再试，这次失败本身不会让帧被标失败
   * （次数照记，之后再遇到别的错误时一起算进 MAX_OCR_FAILURES）
   */
  transient: boolean;
  /** 这帧累计失败了几次（含这次） */
  failures: number;
  /** 这次之后是否已标成 OCR_FAILED（不再重试） */
  gaveUp: boolean;
}

/**
 * onnxruntime 在系统提交内存耗尽时抛 std::bad_alloc（消息是 "bad allocation" 或 "std::bad_alloc"）。
 * 原因是整机内存吃紧（同一秒系统记了「虚拟内存不足」），换个时间同一帧能正常识别，所以当成暂时性错误。
 */
export function isOutOfMemory(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /bad[_ ]alloc/i.test(message);
}

/**
 * 待识别的帧：ocr_engine 是 NULL（还没识别、或上次因内存吃紧没识别成）的，加上用别的模型识别过的（换了模型档位、
 * macOS 上 PP-OCR 就绪前用 Vision 顶上的），不含标了失败的。按截图时间取最新的一帧。
 *
 * 原来一条 `ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed')`，OR 让索引用不上，每次取帧都扫整表
 * 再排序（2 万帧 144 ms，每帧还要取好几次）。拆成两条，都只在 idx_screenshots_ocr_pick(ocr_engine, captured_at) 上查：
 * - 没识别过的：ocr_engine IS NULL 是索引前缀上的等值，直接按 captured_at 倒序取第一条，不排序；
 * - 别的模型识别过的：把「不等于当前模型、不等于 failed」拆成三段范围（在两者之外、两者之间），各走一次索引范围；
 *   平时这三段都是空的，只有换了模型档位后才有一批帧要重识别。
 * 两条都取到时取更新的那帧，和原来那一条的结果一样。
 */
export class OcrQueue {
  /** 没识别过的帧里最新的一帧 */
  static readonly PICK_NEW_SQL = `SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX}
    WHERE ocr_engine IS NULL ORDER BY captured_at DESC LIMIT 1`;
  /**
   * 别的模型识别过的帧里最新的一帧；参数是 bounds（当前模型和 failed 排好序）：low, low, high, high。
   * 必须写 INDEXED BY：不写时 SQLite 把外层的 ORDER BY captured_at 推进每一段，改用 idx_screenshots_captured
   * 按时间倒序整表扫描、逐行过滤——平时这三段都是空的，等于每次取帧都扫一遍全部帧。
   */
  static readonly PICK_OTHER_SQL = `SELECT ${PICK_COLUMNS} FROM (
      SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX} WHERE ocr_engine < ?
      UNION ALL SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX} WHERE ocr_engine > ? AND ocr_engine < ?
      UNION ALL SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX} WHERE ocr_engine > ?
    ) ORDER BY captured_at DESC LIMIT 1`;

  private readonly pickNew: StatementSync;
  private readonly pickOther: StatementSync;
  /** 当前模型和 OCR_FAILED 按字符串排好序：PICK_OTHER_SQL 取这两个值之外和之间的三段 */
  readonly bounds: readonly [string, string];
  private readonly save: StatementSync;
  private readonly markEmpty: StatementSync;
  private readonly failure: StatementSync;

  constructor(db: DatabaseSync, readonly engine: string) {
    this.pickNew = db.prepare(OcrQueue.PICK_NEW_SQL);
    this.pickOther = db.prepare(OcrQueue.PICK_OTHER_SQL);
    this.bounds = engine < OCR_FAILED ? [engine, OCR_FAILED] : [OCR_FAILED, engine];
    this.save = db.prepare('UPDATE screenshots SET ocr_text = ?, ocr_engine = ?, ocr_regions = ? WHERE id = ?');
    this.markEmpty = db.prepare('UPDATE screenshots SET ocr_engine = ? WHERE id = ?');
    this.failure = db.prepare(`UPDATE screenshots SET ocr_failures = ocr_failures + 1,
        ocr_engine = CASE WHEN ? AND ocr_failures + 1 >= ? THEN '${OCR_FAILED}' ELSE ocr_engine END
      WHERE id = ? RETURNING ocr_failures, ocr_engine`);
  }

  /** 下一帧要识别的（最新的），没有就 undefined */
  next(): PendingFrame | undefined {
    const fresh = this.pickNew.get() as PendingFrame | undefined;
    const [low, high] = this.bounds;
    const other = this.pickOther.get(low, low, high, high) as PendingFrame | undefined;
    if (!fresh) return other;
    if (!other) return fresh;
    return Number(other.captured_at) > Number(fresh.captured_at) ? other : fresh;
  }

  /** 识别完成：有文字就存文字和区域，没文字只记引擎（不再取到它） */
  complete(id: number, result: OcrResult): void {
    if (result.text.length > 0) this.save.run(result.text, this.engine, result.regions || null, id);
    else this.markEmpty.run(this.engine, id);
  }

  /**
   * 记一次识别失败。内存吃紧时 ocr_engine 不动（NULL 的还是 NULL，过一会儿再取到它）；
   * 别的错误累计 MAX_OCR_FAILURES 次才标 OCR_FAILED。帧已经被删了时返回 failures 0。
   */
  fail(id: number, error: unknown): OcrFailure {
    const transient = isOutOfMemory(error);
    const row = this.failure.get(transient ? 0 : 1, MAX_OCR_FAILURES, id) as { ocr_failures: number; ocr_engine: string | null } | undefined;
    return { transient, failures: Number(row?.ocr_failures ?? 0), gaveUp: row?.ocr_engine === OCR_FAILED };
  }
}

/**
 * 空闲等待，可以被提前叫醒。主线程每存一帧就叫醒一次（wake），工作线程不用再每 2 秒查一次库。
 * 取帧前先 arm：清掉之前的叫醒；取帧之后、开始等待之前到的叫醒不会丢，wait 会立刻返回。
 */
export class Waker {
  private pending = false;
  private resolve: (() => void) | undefined;

  wake(): void {
    this.pending = true;
    this.resolve?.();
  }

  arm(): void {
    this.pending = false;
  }

  wait(ms: number): Promise<void> {
    if (this.pending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.resolve = undefined; resolve(); }, ms);
      this.resolve = () => { clearTimeout(timer); this.resolve = undefined; resolve(); };
    });
  }
}

export interface OcrLoopOptions {
  queue: OcrQueue;
  recognize(path: string): Promise<OcrResult>;
  dataDir: string;
  waker: Waker;
  /** 不可被叫醒的等待（两帧之间、出错后的退避）；测试里换成假的 */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** 返回 true 就退出循环（测试用；真实的工作线程由主线程 terminate） */
  stopped?: () => boolean;
}

/** 识别循环：取最新的待识别帧、识别、存结果；没有待识别的帧就等主线程叫醒（最多 IDLE_POLL_MS） */
export async function runOcrLoop(options: OcrLoopOptions): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const random = options.random ?? Math.random;
  const { queue, waker } = options;
  while (!options.stopped?.()) {
    waker.arm();
    const frame = queue.next();
    if (!frame) {
      await waker.wait(IDLE_POLL_MS);
      continue;
    }
    let result: OcrResult;
    try {
      result = await options.recognize(join(options.dataDir, frame.file_path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const outcome = queue.fail(frame.id, error);
      if (outcome.transient) {
        // 退避期间不理会叫醒：内存吃紧时新帧也一样会失败
        const backoff = OUT_OF_MEMORY_BACKOFF_MS.min + Math.floor(random() * (OUT_OF_MEMORY_BACKOFF_MS.max - OUT_OF_MEMORY_BACKOFF_MS.min));
        console.warn(`OCR 识别失败 (${frame.id})：系统内存不足，${Math.round(backoff / 1000)} 秒后重试（第 ${outcome.failures} 次）: ${message}`);
        await sleep(backoff);
      } else if (outcome.gaveUp) {
        console.warn(`OCR 识别失败 (${frame.id})，已失败 ${outcome.failures} 次，不再重试: ${message}`);
        await sleep(BETWEEN_FRAMES_MS);
      } else {
        console.warn(`OCR 识别失败 (${frame.id})，稍后重试（第 ${outcome.failures} 次）: ${message}`);
        await sleep(ERROR_RETRY_MS);
      }
      continue;
    }
    queue.complete(frame.id, result);
    await sleep(BETWEEN_FRAMES_MS);
  }
}

/** 引擎启动后多久再起 OCR：由登录拉起（SCREENMEMO_LAUNCH=login）时推迟 LOGIN_OCR_DELAY_MS，别的情况马上起 */
export function ocrStartDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  return env[ENGINE_ENV.launch] === 'login' ? LOGIN_OCR_DELAY_MS : 0;
}

export interface OcrStartSchedule {
  /** 还在推迟中（还没调 start） */
  deferred(): boolean;
  /** 引擎停了：没起的就不起了 */
  cancel(): void;
}

/**
 * 按 ocrStartDelayMs 安排 OCR 的启动：不推迟就同步调 start；推迟时记一行日志，到点再调。截图不受影响。
 */
export function scheduleOcrStart(start: () => void, options: { env?: NodeJS.ProcessEnv; log?: (message: string) => void } = {}): OcrStartSchedule {
  const wait = ocrStartDelayMs(options.env);
  if (wait <= 0) {
    start();
    return { deferred: () => false, cancel: () => {} };
  }
  (options.log ?? console.info)(`由登录启动，OCR 推迟 ${Math.round(wait / 1000)} 秒`);
  let pending = true;
  const timer = setTimeout(() => { pending = false; start(); }, wait);
  return {
    deferred: () => pending,
    cancel: () => { if (pending) clearTimeout(timer); pending = false; },
  };
}

function isOcrWorkerData(value: unknown): value is OcrWorkerData {
  const data = value as Partial<OcrWorkerData> | null;
  return typeof data === 'object' && data !== null && data.role === 'ocr' && typeof data.dataDir === 'string' && typeof data.tier === 'string';
}

async function work({ dataDir, tier }: OcrWorkerData): Promise<void> {
  tuneSharp();
  const waker = new Waker();
  parentPort?.on('message', (message: Partial<OcrWakeMessage> | null) => {
    if (message?.type === 'wake') waker.wake();
  });
  const ocr = await PpOcr.create(dataDir, tier);
  const database = openDatabase(join(dataDir, 'screenmemo.db'));
  try {
    const queue = new OcrQueue(database, ocr.engine);
    parentPort?.postMessage({ type: 'ready', engine: ocr.engine });
    await runOcrLoop({ queue, recognize: (path) => ocr.recognize(path), dataDir, waker });
  } finally {
    database.close();
    await ocr.close();
  }
}

// 只在引擎主线程拉起的 OCR 工作线程里跑（workerData.role === 'ocr'）；主线程、测试 import 时只用上面导出的东西
if (!isMainThread && isOcrWorkerData(workerData)) {
  work(workerData).catch(error => {
    parentPort?.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  });
}
