import { fork as forkProcess, type ChildProcess, type ForkOptions, type StdioOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { ENGINE_ENV, ENGINE_NODE_FLAGS } from '../engine-spawn.js';
import type { OcrResult } from './ocr.js';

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
/**
 * 系统内存吃紧（isOutOfMemory）后的退避：1–2 分钟之间随机，等系统缓过来。OCR 子进程不原地等：报给主进程后
 * 释放模型会话、关库退出（最需要还内存的时候不占着 200–550 MB），主进程到点再拉起。
 */
export const OUT_OF_MEMORY_BACKOFF_MS = { min: 60_000, max: 120_000 } as const;
/** 由登录拉起时推迟多久再加载 OCR 模型、开始识别（开机最忙的那段时间只截图） */
export const LOGIN_OCR_DELAY_MS = 90_000;
/**
 * OCR 子进程连续这么久没有待识别的帧就自己退出。onnxruntime 的会话和识别时长大的堆在进程里释放了也不还给系统，
 * 只有进程退出才能把 200–550 MB 还回去；再有新帧时重新拉起，重新加载模型约 0.25 s、0.7 CPU-s。
 */
export const OCR_IDLE_EXIT_MS = 120_000;
/** 主进程兜底查一次积压的间隔：换了模型要重识别全库、内存不足退避到点之类不是由新帧带来的待办 */
export const OCR_BACKLOG_POLL_MS = 60_000;
/** OCR 子进程异常退出（模型加载失败、崩溃）后的重启退避：从 min 起每次翻倍，最多 max */
export const OCR_RESTART_BACKOFF_MS = { min: 5_000, max: 300_000 } as const;
/** 子进程活过这么久再异常退出，退避从头算（不是连续失败） */
export const OCR_STABLE_MS = 600_000;
/**
 * 引擎停止时等 OCR 子进程自己退出的上限，超时就 kill。正在识别的子进程收到 stop 会放下这帧马上退出（不等它做完，
 * 一帧要 5 秒上下），平常零点几秒就退了；这个上限只兜加载模型、卡住之类的情况
 */
export const OCR_STOP_TIMEOUT_MS = 5_000;
/**
 * 同一帧连着这么多次「像是内存不足」的崩溃（crashLooksLikeOutOfMemory）都按内存不足处理、不算这帧的失败；
 * 再崩就照常算：真正每次都让进程 abort 的坏帧不会被无限重试。系统内存吃紧时 Fatal OOM 远少于能接住的 bad_alloc
 * （11 月那段日志里是 1 比 68），同一帧连崩几次的几乎只有坏帧
 */
export const OOM_CRASH_GRACE = 3;
/** 子进程 exit 之后最多等这么久的 close（IPC 里剩下的消息），过了就当它已经收完 */
const EXIT_WITHOUT_CLOSE_MS = 1_000;
/** 拉起 OCR 子进程时带的参数：子进程入口据此认出自己（再跟一个 JSON 的 OcrChildConfig） */
export const OCR_CHILD_FLAG = '--screenmemo-ocr-child';

/**
 * 主进程发给 OCR 子进程的消息：wake = 刚存了一帧，空闲等待中就马上去取；stop = 引擎要停了，马上退出
 * （正在识别的帧放下、不写结果，仍是待识别，下次再识别）
 */
export type OcrParentMessage = { type: 'wake' } | { type: 'stop' };
/** 兼容旧名：刚存了一帧 */
export type OcrWakeMessage = Extract<OcrParentMessage, { type: 'wake' }>;
/**
 * OCR 子进程发给主进程的消息：
 * - ready：模型加载成功（engine 是识别结果里记的引擎名）；
 * - error：模型加载失败或识别循环出错（子进程随后以非 0 退出）；
 * - frame：开始识别 id 这帧 / id 为 null 表示这帧的结果（或失败次数）已经写进库。子进程在识别中途崩溃时，
 *   主进程据此给这帧记一次失败，同一帧把 OCR 进程弄崩 MAX_OCR_FAILURES 次就标失败，不会无限重启
 *   （像是内存不足的崩溃按内存不足处理、不计次数，见 crashLooksLikeOutOfMemory、OOM_CRASH_GRACE）；
 * - backoff：系统内存不足，ms 毫秒内别再拉起（子进程随后释放模型、关库、以 0 退出；不算崩溃，不改就绪状态）。
 */
export type OcrChildMessage =
  | { type: 'ready'; engine: string }
  | { type: 'error'; message: string }
  | { type: 'frame'; id: number | null }
  | { type: 'backoff'; ms: number };
/** 主进程拉起 OCR 子进程时传的配置；oomBackoffMs 只给测试用（默认 OUT_OF_MEMORY_BACKOFF_MS） */
export interface OcrChildConfig { dataDir: string; tier: string; idleExitMs: number; oomBackoffMs?: { min: number; max: number } }

export interface PendingFrame { id: number; file_path: string; captured_at: number }
const PICK_COLUMNS = 'id, file_path, captured_at';
/** schema 19 建的索引（shared/db.ts migrateOcrQueue），开库时一定已经在 */
const PICK_INDEX = 'idx_screenshots_ocr_pick';

export interface OcrFailure {
  /**
   * 系统内存吃紧（isOutOfMemory）：不是这帧的问题，过一会儿再试。不计次数，不会让帧被标失败——内存压力能持续
   * 一两个小时，每次退避重试都记一次的话，之后随便一次别的错误（或一次 Fatal OOM 崩溃）就会把它标成失败
   */
  transient: boolean;
  /** 这帧累计的非暂时性失败次数（含这次；暂时性的不计） */
  failures: number;
  /** 这次之后是否已标成 OCR_FAILED（不再重试） */
  gaveUp: boolean;
}

/**
 * 系统提交内存耗尽时，同一帧可能在好几个地方先分配失败，消息各不一样：
 * - onnxruntime 的 std::bad_alloc："bad allocation" / "std::bad_alloc"，或 "Failed to allocate memory ..."；
 * - V8 给检测输入分配 Float32Array（约 25 MB）："Array buffer allocation failed"；
 * - sharp / libvips 解码："out of memory"；Windows 的系统错误 "Not enough memory resources ..."、ENOMEM。
 * 原因是整机内存吃紧（同一秒系统记了「虚拟内存不足」），换个时间同一帧能正常识别，所以都当成暂时性错误。
 */
export function isOutOfMemory(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${(error as NodeJS.ErrnoException).code ?? ''}` : String(error);
  return /bad[_ ]alloc|bad allocation|out of memory|allocation failed|failed to allocate|not enough memory|\bENOMEM\b/i.test(message);
}

/** Windows 的 STATUS_NO_MEMORY */
const STATUS_NO_MEMORY = 0xC0000017;

/**
 * OCR 子进程在识别中途这样退出（没来得及发 error），多半是系统内存不足、不是这帧的问题。系统提交内存耗尽时，
 * 分配失败不一定是接得住的 bad_alloc：V8 扩堆、onnxruntime 给输出张量建 ArrayBuffer（napi_create_arraybuffer）失败时
 * V8 直接 Fatal OOM，进程当场退出（11/11 的 engine.log 里就有一次）。
 * - Windows：134 是 node 遇到 V8 致命错误时的退出码；3 是 C 运行库的 abort()（原生代码里没接住的 std::bad_alloc
 *   走 std::terminate）；0xC0000017 是 STATUS_NO_MEMORY。
 * - macOS / Linux：同样的情况是 SIGABRT；macOS 内存吃紧时还会被系统直接 SIGKILL（jetsam）。
 * 引擎自己结束子进程只在停止时（那时不记失败），所以 SIGKILL 不会是自己杀的。
 */
export function crashLooksLikeOutOfMemory(code: number | null, signal: NodeJS.Signals | null): boolean {
  if (signal === 'SIGABRT' || signal === 'SIGKILL') return true;
  if (code === null) return false;
  return code === 134 || code === 3 || code >>> 0 === STATUS_NO_MEMORY;
}

/**
 * 待识别的帧：ocr_engine 是 NULL（还没识别、或上次因内存吃紧没识别成）的，加上用别的模型识别过的（换了模型档位、
 * macOS 上 PP-OCR 就绪前用 Vision 顶上的），不含标了失败的。按截图时间取最新的一帧。
 *
 * 原来一条 `ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed')`，OR 让索引用不上，每次取帧都扫整表
 * 再排序（2 万帧 144 ms，每帧还要取好几次）。现在只在 idx_screenshots_ocr_pick(ocr_engine, captured_at) 上按引擎名
 * 逐个探：
 * - 没识别过的：ocr_engine IS NULL 是索引前缀上的等值，直接按 captured_at 倒序取第一条，不排序；
 * - 别的模型识别过的：先在索引上从小到大跳着列出出现过的引擎名（每跳一次 O(log N)，只读索引），跳过当前模型和
 *   failed；每个其余的引擎名再按等值取它最新的一帧。引擎名通常不超过 5 个，总代价 O(k log N)，
 *   换了模型档位、全部历史帧都要重识别时也不随帧数变慢（不能写成三段范围 UNION 再排序：那样每次取帧都要把这些帧
 *   全部回表取 file_path、再整体排序）。
 * 几处取到的帧里取最新的那帧，和原来那一条的结果一样。
 */
export class OcrQueue {
  /** 没识别过的帧里最新的一帧 */
  static readonly PICK_NEW_SQL = `SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX}
    WHERE ocr_engine IS NULL ORDER BY captured_at DESC LIMIT 1`;
  /** 出现过的最小的引擎名（不含 NULL）：只读索引 */
  static readonly FIRST_ENGINE_SQL = `SELECT ocr_engine FROM screenshots INDEXED BY ${PICK_INDEX}
    WHERE ocr_engine IS NOT NULL ORDER BY ocr_engine LIMIT 1`;
  /** 比参数大的下一个引擎名：只读索引，跳过这个引擎名的所有帧 */
  static readonly NEXT_ENGINE_SQL = `SELECT ocr_engine FROM screenshots INDEXED BY ${PICK_INDEX}
    WHERE ocr_engine > ? ORDER BY ocr_engine LIMIT 1`;
  /** 某个引擎名识别过的帧里最新的一帧 */
  static readonly PICK_ENGINE_SQL = `SELECT ${PICK_COLUMNS} FROM screenshots INDEXED BY ${PICK_INDEX}
    WHERE ocr_engine = ? ORDER BY captured_at DESC LIMIT 1`;

  private readonly pickNew: StatementSync;
  private readonly firstEngine: StatementSync;
  private readonly nextEngine: StatementSync;
  private readonly pickEngine: StatementSync;
  private readonly save: StatementSync;
  private readonly markEmpty: StatementSync;
  private readonly failure: StatementSync;

  constructor(db: DatabaseSync, readonly engine: string) {
    this.pickNew = db.prepare(OcrQueue.PICK_NEW_SQL);
    this.firstEngine = db.prepare(OcrQueue.FIRST_ENGINE_SQL);
    this.nextEngine = db.prepare(OcrQueue.NEXT_ENGINE_SQL);
    this.pickEngine = db.prepare(OcrQueue.PICK_ENGINE_SQL);
    this.save = db.prepare('UPDATE screenshots SET ocr_text = ?, ocr_engine = ?, ocr_regions = ? WHERE id = ?');
    this.markEmpty = db.prepare('UPDATE screenshots SET ocr_engine = ? WHERE id = ?');
    // 右边的 ocr_failures 都是改之前的值；暂时性失败两个参数都是 0：不计次数、不标失败（只为拿回这一行，看帧还在不在）
    this.failure = db.prepare(`UPDATE screenshots SET ocr_failures = ocr_failures + ?,
        ocr_engine = CASE WHEN ? AND ocr_failures + 1 >= ? THEN '${OCR_FAILED}' ELSE ocr_engine END
      WHERE id = ? RETURNING ocr_failures, ocr_engine`);
  }

  /** 库里出现过、要重识别的引擎名（不含当前模型和 OCR_FAILED），按字符串从小到大 */
  otherEngines(): string[] {
    const engines: string[] = [];
    let row = this.firstEngine.get() as { ocr_engine: string } | undefined;
    while (row) {
      const name = row.ocr_engine;
      if (name !== this.engine && name !== OCR_FAILED) engines.push(name);
      row = this.nextEngine.get(name) as { ocr_engine: string } | undefined;
    }
    return engines;
  }

  /** 下一帧要识别的（最新的），没有就 undefined */
  next(): PendingFrame | undefined {
    let newest = this.pickNew.get() as PendingFrame | undefined;
    for (const name of this.otherEngines()) {
      const candidate = this.pickEngine.get(name) as PendingFrame | undefined;
      if (candidate && (!newest || Number(candidate.captured_at) > Number(newest.captured_at))) newest = candidate;
    }
    return newest;
  }

  /** 识别完成：有文字就存文字和区域，没文字只记引擎（不再取到它） */
  complete(id: number, result: OcrResult): void {
    if (result.text.length > 0) this.save.run(result.text, this.engine, result.regions || null, id);
    else this.markEmpty.run(this.engine, id);
  }

  /**
   * 记一次识别失败。内存吃紧时什么都不改（ocr_engine NULL 的还是 NULL，过一会儿再取到它；也不计次数）；
   * 别的错误累计 MAX_OCR_FAILURES 次才标 OCR_FAILED。帧已经被删了时返回 failures 0。
   */
  fail(id: number, error: unknown): OcrFailure {
    const transient = isOutOfMemory(error);
    const counted = transient ? 0 : 1;
    const row = this.failure.get(counted, counted, MAX_OCR_FAILURES, id) as { ocr_failures: number; ocr_engine: string | null } | undefined;
    return { transient, failures: Number(row?.ocr_failures ?? 0), gaveUp: row?.ocr_engine === OCR_FAILED };
  }
}

/**
 * 空闲等待，可以被提前叫醒。主进程每存一帧就叫醒一次（wake），OCR 子进程不用再每 2 秒查一次库。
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

/**
 * OCR 子进程这边：主进程发来 wake 就叫醒 waker（emitter 就是子进程里的 process）。返回解除监听的函数，
 * 识别循环结束时解除，不留监听。
 */
export function attachWake(emitter: Pick<EventEmitter, 'on' | 'off'> | null | undefined, waker: Waker): () => void {
  if (!emitter) return () => {};
  const onMessage = (message: Partial<OcrParentMessage> | null) => {
    if (message?.type === 'wake') waker.wake();
  };
  emitter.on('message', onMessage);
  return () => { emitter.off('message', onMessage); };
}

export interface OcrLoopOptions {
  queue: OcrQueue;
  recognize(path: string): Promise<OcrResult>;
  dataDir: string;
  waker: Waker;
  /** 不可被叫醒的等待（两帧之间、出错后的退避）；测试里换成假的 */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** 内存不足时的退避区间，默认 OUT_OF_MEMORY_BACKOFF_MS */
  outOfMemoryBackoffMs?: { min: number; max: number };
  /** 返回 true 就退出循环（引擎停止、和主进程的 IPC 断了） */
  stopped?: () => boolean;
  /** 连续这么久取不到待识别的帧就返回 'idle'（OCR 子进程据此退出、把内存还给系统）；不给就一直等 */
  idleExitMs?: number;
  /** 量空闲时长用的时钟；测试里换成假的 */
  now?: () => number;
  /** 开始识别某帧之前调 */
  onFrameStart?: (id: number) => void;
  /** 这帧的结果（或失败次数）写进库之后调 */
  onFrameEnd?: (id: number) => void;
}

/**
 * 识别循环怎么结束的：idle = 空闲到 idleExitMs；stopped = stopped() 返回了 true；
 * out-of-memory = 系统内存不足，backoffMs 之后再试（这帧仍是待识别，不计失败次数）。
 */
export type OcrLoopEnd =
  | { reason: 'idle' }
  | { reason: 'stopped' }
  | { reason: 'out-of-memory'; backoffMs: number };

/**
 * 识别循环：取最新的待识别帧、识别、存结果；没有待识别的帧就等主进程叫醒（最多 IDLE_POLL_MS），
 * 给了 idleExitMs 时连续空闲这么久就返回。系统内存不足时不原地等，直接返回退避时长：调用方（OCR 子进程）
 * 据此释放模型会话、退出，把内存还给系统。
 */
export async function runOcrLoop(options: OcrLoopOptions): Promise<OcrLoopEnd> {
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const oom = options.outOfMemoryBackoffMs ?? OUT_OF_MEMORY_BACKOFF_MS;
  const { queue, waker } = options;
  /** 从什么时候起一直取不到帧（取到一帧就清掉） */
  let idleSince: number | undefined;
  while (!options.stopped?.()) {
    waker.arm();
    const frame = queue.next();
    if (!frame) {
      const at = now();
      idleSince ??= at;
      let wait = IDLE_POLL_MS;
      if (options.idleExitMs !== undefined) {
        const left = idleSince + options.idleExitMs - at;
        if (left <= 0) return { reason: 'idle' };
        wait = Math.min(wait, left);
      }
      await waker.wait(wait);
      continue;
    }
    idleSince = undefined;
    options.onFrameStart?.(frame.id);
    let result: OcrResult;
    try {
      result = await options.recognize(join(options.dataDir, frame.file_path));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const outcome = queue.fail(frame.id, error);
      options.onFrameEnd?.(frame.id);
      if (outcome.transient) {
        // 内存吃紧时新帧也一样会失败：整段退避都不识别。不在这里干等——那样一直占着模型会话和识别时长大的堆
        const backoff = oom.min + Math.floor(random() * (oom.max - oom.min));
        console.warn(`OCR 识别失败 (${frame.id})：系统内存不足，${Math.round(backoff / 1000)} 秒后重试（不算这帧的失败）: ${message}`);
        return { reason: 'out-of-memory', backoffMs: backoff };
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
    options.onFrameEnd?.(frame.id);
    await sleep(BETWEEN_FRAMES_MS);
  }
  return { reason: 'stopped' };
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

/**
 * fork OCR 子进程的选项（不含 env）。子进程用引擎同一个 node（打包后是 resources/engine/node.exe），不带调试参数；
 * node 参数和引擎一样（ENGINE_NODE_FLAGS：不打印 node:sqlite 的 ExperimentalWarning）。
 *
 * Windows 上 detached（libuv 用 DETACHED_PROCESS 拉起）：引擎自己是以 DETACHED_PROCESS 拉起的、没有控制台，
 * node.exe 又是控制台程序，不 detached 的话 Windows 给每个 OCR 子进程新建一个隐藏的控制台和 conhost.exe（约 11 MB 工作集；
 * 只要 stdio 里有 inherit，libuv 连 CREATE_NO_WINDOW 都不加，就算加了也照样有 conhost）。DETACHED_PROCESS 下没有控制台，
 * stdout / stderr 照样继承引擎的（engine.log 的句柄是显式传过去的），IPC 照常。
 * 代价：libuv 只把不 detached 的子进程放进引擎「随父进程关闭」的作业对象，detached 的不放，引擎被强杀时系统不会顺手结束它。
 * 这由 ocr-child 自己兜住：IPC 一断（引擎没了）就放下手上的帧退出，不在识别中最多再等 DISCONNECT_EXIT_MS。
 * 引擎自己要是在别的作业里（被别的程序拉起），子进程照样在里面：libuv 不加 CREATE_BREAKAWAY_FROM_JOB。
 * macOS / Linux 上 detached 是 setsid，没有控制台的问题，不用。
 */
export function ocrForkOptions(platform: NodeJS.Platform, stdio?: StdioOptions): ForkOptions {
  const options: ForkOptions = {
    execArgv: [...ENGINE_NODE_FLAGS],
    stdio: stdio ?? ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  };
  if (platform === 'win32') options.detached = true;
  return options;
}

/** OcrSupervisor 用到的那部分 ChildProcess（测试里换成假的） */
export type OcrChildHandle = Pick<ChildProcess, 'pid' | 'connected' | 'send' | 'kill' | 'once' | 'on'>;

export interface OcrSupervisorOptions {
  /** OCR 子进程入口（编译后的 ocr-child.js） */
  childPath: string;
  config: OcrChildConfig;
  /** 主进程这边查有没有待识别的帧（Store 的库连接上走 OcrQueue.next，亚毫秒级） */
  hasPending(): boolean;
  /**
   * 子进程在识别某帧的中途崩溃了（没来得及写结果、也没报错）：按 error 给这帧记一次失败（OcrQueue.fail）。
   * 像是内存不足的崩溃给的 error 会被 isOutOfMemory 认出（不计次数、不标失败）
   */
  frameCrashed?(id: number, error: Error): void;
  /** 子进程加载模型成功（true，带引擎名）/ 加载失败、出错、崩溃（false；像是内存不足的崩溃不改） */
  onReady?(ready: boolean, engine?: string): void;
  backlogPollMs?: number;
  backoffMs?: { min: number; max: number };
  stableMs?: number;
  stopTimeoutMs?: number;
  /** 内存不足退避取区间里哪个点；测试里换成固定的 */
  random?: () => number;
  /** 默认继承引擎的 stdout / stderr（打包后就是 engine.log），再加一条 IPC */
  stdio?: StdioOptions;
  env?: NodeJS.ProcessEnv;
  /** 决定 fork 的选项（见 ocrForkOptions），默认 process.platform；测试里换 */
  platform?: NodeJS.Platform;
  fork?: (modulePath: string, args: string[], options: ForkOptions) => OcrChildHandle;
  log?: Pick<Console, 'info' | 'warn'>;
}

/**
 * 主进程这边管 OCR 子进程：有待识别的帧才拉起，空闲 idleExitMs 后子进程自己退出，内存随进程一起还给系统。
 * - 任何时刻最多一个子进程：只有上一个的 close 事件（进程已经没了、IPC 里的消息也都收完了）之后才会拉起下一个，
 *   所以不会有两个进程同时挑同一帧；子进程决定空闲退出的同时又存了新帧，那条 wake 没人理，close 之后马上再查一次
 *   积压、有就重新拉起，帧不会丢。
 * - 存完一帧（frameSaved）：子进程活着就发 wake，不在就查一次有没有待识别的帧。另外每 backlogPollMs 兜底查一次。
 * - 子进程以非 0 退出（模型加载失败、崩溃、被杀）：从 backoffMs.min 起翻倍退避，最多 backoffMs.max，不会每秒狂拉。
 * - 子进程报了内存不足（backoff）后干净退出：按它给的时长推迟下次拉起，不算崩溃、不改就绪状态。
 * - 识别中途像是被内存不足带走（crashLooksLikeOutOfMemory）：和报了内存不足一样，按 1–2 分钟退避、不算崩溃、
 *   不改就绪状态，这帧不计失败；同一帧连着这样崩超过 OOM_CRASH_GRACE 次才照常算。
 * - halt：引擎决定停止的那一刻（同步）就不再拉起；stop：再通知子进程马上退出（正在识别的帧放下，仍是待识别），
 *   等它退出（最多 stopTimeoutMs，超时 kill）。
 */
export class OcrSupervisor {
  private child: OcrChildHandle | undefined;
  private gone: Promise<void> | undefined;
  private enabled = false;
  private stopping = false;
  /** 连续异常退出的次数（干净退出清零） */
  private failures = 0;
  /** 退避中：这个时间之前不拉起 */
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  /** 子进程正在识别的帧（开始时收到 frame id，写完库收到 frame null） */
  private busyFrame: number | null = null;
  /** 子进程自己报过错（不是崩溃，不算到正在识别的那帧头上） */
  private reportedError = false;
  /** 子进程报了内存不足：这个时间之前别再拉起（不算崩溃退避） */
  private requestedRetryAt: number | undefined;
  /** 连着几次「像是内存不足」的崩溃都落在同一帧上（别的退出方式清零） */
  private oomCrashes: { frame: number; count: number } | undefined;
  private spawnedAt = 0;
  /** 拉起过几次（日志和测试用） */
  spawnCount = 0;

  constructor(private readonly options: OcrSupervisorOptions) {}

  private get log(): Pick<Console, 'info' | 'warn'> { return this.options.log ?? console; }

  /** 子进程还在（含正在加载模型、正在退出） */
  running(): boolean { return this.child !== undefined; }

  /** 开始工作（登录拉起时由 scheduleOcrStart 推迟到点再调）：查一次积压，之后定时兜底 */
  start(): void {
    if (this.stopping || this.enabled) return;
    this.enabled = true;
    const every = this.options.backlogPollMs ?? OCR_BACKLOG_POLL_MS;
    this.pollTimer = setInterval(() => { if (!this.child) this.check(); }, every);
    this.pollTimer.unref?.();
    this.check();
  }

  /** 主进程存完一帧（行已经写进库）后调 */
  frameSaved(): void {
    if (!this.enabled || this.stopping) return;
    const child = this.child;
    if (child) this.send(child, { type: 'wake' });
    else this.check();
  }

  /** 没有子进程、不在退避中、有待识别的帧，就拉起一个 */
  private check(): void {
    if (!this.enabled || this.stopping || this.child) return;
    const wait = this.retryAt - Date.now();
    if (wait > 0) {
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.check(); }, wait);
        this.retryTimer.unref?.();
      }
      return;
    }
    let pending: boolean;
    try { pending = this.options.hasPending(); } catch (error) {
      this.log.warn('查询待识别的帧失败', error);
      return;
    }
    if (pending) this.spawn();
  }

  private spawn(): void {
    const { childPath, config } = this.options;
    const fork = this.options.fork ?? forkProcess;
    this.busyFrame = null;
    this.reportedError = false;
    this.requestedRetryAt = undefined;
    this.spawnedAt = Date.now();
    this.spawnCount += 1;
    let child: OcrChildHandle;
    try {
      child = fork(childPath, [OCR_CHILD_FLAG, JSON.stringify(config)], {
        ...ocrForkOptions(this.options.platform ?? process.platform, this.options.stdio),
        env: this.options.env ?? process.env,
      });
    } catch (error) {
      this.log.warn('拉起 OCR 子进程失败', error);
      this.exited(null, null, false);
      return;
    }
    this.child = child;
    let resolveGone!: () => void;
    this.gone = new Promise<void>((resolve) => { resolveGone = resolve; });
    let finished = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      finished = true;
      this.child = undefined;
      this.gone = undefined;
      resolveGone();
      this.exited(code, signal, true);
    };
    child.on('message', (message: Partial<OcrChildMessage> | null) => {
      if (this.child !== child || !message) return;
      if (message.type === 'ready') {
        this.options.onReady?.(true, typeof message.engine === 'string' ? message.engine : undefined);
      } else if (message.type === 'error') {
        this.reportedError = true;
        this.log.warn('OCR 子进程出错', message.message);
        this.options.onReady?.(false);
      } else if (message.type === 'frame') {
        this.busyFrame = typeof message.id === 'number' ? message.id : null;
      } else if (message.type === 'backoff') {
        const ms = Number(message.ms);
        if (Number.isFinite(ms) && ms > 0) this.requestedRetryAt = Date.now() + Math.min(ms, OUT_OF_MEMORY_BACKOFF_MS.max);
      }
    });
    // close 在进程退出、而且 IPC 通道读完之后才来：之前发来的 frame / error 消息都已经处理过了。
    // 万一只有 exit 没有 close（IPC 通道已经从这边断开时就是这样），等一会儿也照样收尾
    child.once('close', finish);
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      setTimeout(() => finish(code, signal), EXIT_WITHOUT_CLOSE_MS).unref?.();
    });
    child.on('error', (error) => {
      this.log.warn('OCR 子进程错误', error);
      // 根本没起来（找不到可执行文件之类）：不会有 close
      if (child.pid === undefined) finish(null, null);
    });
    this.log.info('已拉起 OCR 子进程', { pid: child.pid, spawns: this.spawnCount });
  }

  private exited(code: number | null, signal: NodeJS.Signals | null, started: boolean): void {
    const crashedFrame = this.busyFrame;
    this.busyFrame = null;
    const requestedRetryAt = this.requestedRetryAt;
    this.requestedRetryAt = undefined;
    if (this.stopping) return;
    const oomCrashes = this.oomCrashes;
    this.oomCrashes = undefined;
    if (code === 0) {
      this.failures = 0;
      if (requestedRetryAt !== undefined) {
        // 内存不足：子进程已经把模型和堆还给系统了，到点再拉起（retryTimer / 兜底轮询）；不算崩溃，不改就绪状态
        this.retryAt = requestedRetryAt;
        this.log.info(`OCR 子进程因系统内存不足退出，${Math.max(0, Math.round((requestedRetryAt - Date.now()) / 1000))} 秒后再试`);
      } else {
        this.log.info('OCR 子进程空闲退出');
      }
      // 子进程决定退出的同时可能又存了帧（那条 wake 没人理）：马上再查一次
      this.check();
      return;
    }
    const now = Date.now();
    const how = signal ?? code ?? 'unknown';
    if (!this.reportedError && crashedFrame !== null && crashLooksLikeOutOfMemory(code, signal)) {
      const count = oomCrashes?.frame === crashedFrame ? oomCrashes.count + 1 : 1;
      this.oomCrashes = { frame: crashedFrame, count };
      if (count <= OOM_CRASH_GRACE) {
        // 和子进程报了内存不足一样：退避 1–2 分钟等系统缓过来，不算崩溃（不翻倍崩溃退避、不改就绪状态），这帧不计失败
        const range = this.options.config.oomBackoffMs ?? OUT_OF_MEMORY_BACKOFF_MS;
        const wait = range.min + Math.floor((this.options.random ?? Math.random)() * (range.max - range.min));
        this.retryAt = Math.max(now + wait, requestedRetryAt ?? 0);
        this.recordCrash(crashedFrame, new Error(`OCR 子进程识别这帧时退出（${how}），多半是系统内存不足（out of memory）`));
        this.log.warn(`OCR 子进程识别中途退出，像是系统内存不足，${Math.round(wait / 1000)} 秒后再试`, { code, signal, frame: crashedFrame, times: count });
        this.check();
        return;
      }
    }
    if (started && now - this.spawnedAt >= (this.options.stableMs ?? OCR_STABLE_MS)) this.failures = 0;
    this.failures += 1;
    const backoff = this.options.backoffMs ?? OCR_RESTART_BACKOFF_MS;
    const wait = Math.min(backoff.max, backoff.min * 2 ** (this.failures - 1));
    this.retryAt = Math.max(now + wait, requestedRetryAt ?? 0);
    if (!this.reportedError) {
      this.options.onReady?.(false);
      if (crashedFrame !== null) this.recordCrash(crashedFrame, new Error(`OCR 子进程识别这帧时崩溃（${how}）`));
    }
    this.log.warn(`OCR 子进程异常退出，${Math.round(wait / 1000)} 秒后再试`, { code, signal, failures: this.failures, frame: crashedFrame });
    this.check();
  }

  private recordCrash(frame: number, error: Error): void {
    try { this.options.frameCrashed?.(frame, error); } catch (failure) { this.log.warn('记录崩溃帧失败', failure); }
  }

  private send(child: OcrChildHandle, message: OcrParentMessage): void {
    if (!child.connected) return;
    try {
      child.send(message, (error: Error | null) => { if (error) this.log.warn('通知 OCR 子进程失败', error); });
    } catch (error) { this.log.warn('通知 OCR 子进程失败', error); }
  }

  /**
   * 引擎决定停止的那一刻（同步，引擎的 stop() 里马上调）：从此不再拉起子进程，清掉定时器。
   * 从决定停止到引擎收尾时调 stop() 之间，最后一次采集可能还在编码、写库（无损 WebP 约 1 秒）：那时存下的帧、
   * 到点的兜底轮询都不能再拉起一个子进程——它要先加载模型（每次都校验 30–140 MB 的模型文件）才会理睬 stop，
   * 停止白白多花零点几到一两秒，还多一次几百 MB 的内存峰值。正在跑的子进程由随后的 stop() 通知退出。
   */
  halt(): void {
    this.stopping = true;
    this.enabled = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.retryTimer = undefined;
    this.pollTimer = undefined;
  }

  /** 引擎停止：不再拉起（halt）；通知子进程马上退出（正在识别的帧放下，仍是待识别），等它退出，超时就 kill */
  async stop(): Promise<void> {
    this.halt();
    const child = this.child;
    const gone = this.gone;
    if (!child || !gone) return;
    this.send(child, { type: 'stop' });
    const within = (ms: number) => Promise.race([
      gone.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), ms).unref?.(); }),
    ]);
    if (await within(this.options.stopTimeoutMs ?? OCR_STOP_TIMEOUT_MS)) return;
    this.log.warn('OCR 子进程没有按时退出，结束它', { pid: child.pid });
    try { child.kill(); } catch (error) { this.log.warn('结束 OCR 子进程失败', error); }
    await within(2_000);
  }
}
