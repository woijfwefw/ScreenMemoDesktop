/**
 * 引擎的截图：raw 模式（助手把原始像素写进 <数据目录>/tmp/capture/frame.raw，见 shared/native.ts 的 capture），
 * 省掉助手的 PNG 编码、base64、几 MB 的 JSON 行和引擎这边的 PNG 解码。
 *
 * - 目录：启动时清空重建（上次异常退出可能留下一帧），退出时删掉（连同空的 tmp/）。
 * - 文件：固定一个 frame.raw。助手每帧新建（或覆盖）写好再回响应，引擎读进内存后立即删掉（native.ts 的 readRawCapture），
 *   所以两帧之间目录是空的：
 *   - 不落盘：文件一直留着、每帧原地覆盖时，缓存管理器的延迟写回会把几乎每一帧写回物理盘（FILE_ATTRIBUTE_TEMPORARY 挡不住，
 *     实测 1080p 每帧 7–8 MB）；写回之前删掉，脏页随文件丢弃。
 *   - 不留像素：截完才发现前台换成了被排除的应用 / 网站（recheck.ts，丢帧）时，这一帧也不会以明文像素留在数据目录里。
 *   - 采集循环是串行的：引擎读完、删完，下一次 capture 才会发出去，不会有两帧抢同一个文件。
 * - 回退：助手是不认 raw 的旧版本（打包混版）时它照样回 PNG，native.ts 原样交回来，这里不用管。
 *   raw 自己出的错，这一帧都改用 PNG 模式重截，并删掉可能写了一半的文件；之后：
 *   - 路径被拒（助手的路径校验、路径不是绝对路径、助手写到了别的路径）：换个时间也一样，本次引擎不再用 raw；
 *   - 写 / 读失败、响应不对（别的程序以只读共享占着文件、磁盘一时满了……）：多半是暂时的，下一帧照样试 raw；
 *     连续 RAW_FAILURE_LIMIT 次失败才暂停 RAW_PAUSE_MS，之后再试。
 *   其他错误（锁屏时截不了屏等）照常抛给调用方，和以前一样。
 */
import { mkdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { capture as nativeCapture, releaseRawBuffer, removeRawFile, type CaptureResult } from "../shared/native.js";
import { releaseFrameBuffers } from "./frame.js";

export interface FrameCapturerDeps {
  capture(options?: { rawPath: string }): Promise<CaptureResult>;
  warn(message: string, error?: unknown): void;
  now(): number;
}

const defaultDeps: FrameCapturerDeps = {
  capture: (options) => (options ? nativeCapture(options) : nativeCapture()),
  warn: (message, error) => console.warn(message, error),
  now: () => Date.now(),
};

/** 连续这么多次 raw 写 / 读失败才暂停 raw。 */
export const RAW_FAILURE_LIMIT = 3;
/** 暂停多久再试 raw。 */
export const RAW_PAUSE_MS = 10 * 60_000;

/**
 * raw 模式特有的错误：助手的路径校验 / 写文件（Rust、Swift 的文案都含 raw capture / raw frame）、native.ts 读文件和校验响应
 * （也都含 raw capture）。助手拉不起来、截不了屏这类错误不算：换 PNG 模式也一样失败，不该因此关掉 raw。
 */
export function isRawCaptureError(error: unknown): boolean {
  return /raw (capture|frame)/i.test(errorMessage(error));
}

/**
 * raw 错误里「换个时间也一样」的那种：助手不接受这个路径（Rust / Swift 的路径校验）、native.ts 认为路径不是绝对路径、
 * 助手写到了别的路径。其他 raw 错误（写 / 读失败、大小不对）按暂时性处理。
 */
export function isRawPathRejected(error: unknown): boolean {
  return /invalid raw capture path|raw capture target must be|raw capture path must be absolute|raw capture to an unexpected path/i
    .test(errorMessage(error));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rawCaptureDir(dataDir: string): string {
  return join(dataDir, "tmp", "capture");
}

export class FrameCapturer {
  readonly directory: string;
  private rawPath: string | undefined;
  private readonly deps: FrameCapturerDeps;
  /** 连续几次 raw 写 / 读失败（成功一次就清零） */
  private failures = 0;
  /** 暂停 raw 到这个时刻（deps.now 的时间） */
  private pausedUntil = 0;

  constructor(dataDir: string, overrides: Partial<FrameCapturerDeps> = {}) {
    this.deps = { ...defaultDeps, ...overrides };
    this.directory = rawCaptureDir(dataDir);
  }

  /** 清空并建好临时目录；建不了就一直用 PNG 模式。 */
  prepare(): void {
    try {
      rmSync(this.directory, { recursive: true, force: true });
      mkdirSync(this.directory, { recursive: true });
      this.rawPath = join(this.directory, "frame.raw");
      this.failures = 0;
      this.pausedUntil = 0;
    } catch (error) {
      this.rawPath = undefined;
      this.deps.warn("截图临时目录建不了，改用 PNG 传输", error);
    }
  }

  /** 下一帧是否用 raw 模式（测试和诊断用）。 */
  usingRaw(): boolean {
    return this.rawPath !== undefined && this.deps.now() >= this.pausedUntil;
  }

  async capture(): Promise<CaptureResult> {
    const rawPath = this.rawPath;
    if (rawPath !== undefined && this.deps.now() >= this.pausedUntil) {
      try {
        const result = await this.deps.capture({ rawPath });
        this.failures = 0;
        return result;
      } catch (error) {
        // 不管什么错都删掉文件：助手可能写了一半（或写完了才出错），不让像素留在数据目录里。成功时 native.ts 读完已经删了
        removeRawFile(rawPath);
        if (!isRawCaptureError(error)) throw error;
        this.rawFailed(error);
      }
    }
    return this.deps.capture();
  }

  private rawFailed(error: unknown): void {
    if (isRawPathRejected(error)) {
      this.rawPath = undefined;
      this.releaseBuffers();
      this.deps.warn("raw 截图的路径被拒绝，本次运行改用 PNG 传输", error);
      return;
    }
    this.failures += 1;
    if (this.failures < RAW_FAILURE_LIMIT) {
      this.deps.warn(`raw 截图失败（连续第 ${this.failures} 次），这一帧改用 PNG 传输`, error);
      return;
    }
    this.failures = 0;
    this.pausedUntil = this.deps.now() + RAW_PAUSE_MS;
    this.releaseBuffers();
    this.deps.warn(`raw 截图连续 ${RAW_FAILURE_LIMIT} 次失败，${RAW_PAUSE_MS / 60_000} 分钟内改用 PNG 传输，之后再试`, error);
  }

  private releaseBuffers(): void {
    releaseRawBuffer();
    releaseFrameBuffers();
  }

  /** 删掉临时目录（连同空的 tmp/）。退出时调；失败只记日志（下次启动 prepare 会清）。 */
  dispose(): void {
    this.rawPath = undefined;
    this.releaseBuffers();
    try {
      rmSync(this.directory, { recursive: true, force: true });
      try { rmdirSync(dirname(this.directory)); } catch { /* tmp/ 里还有别的东西，或者已经没了 */ }
    } catch (error) {
      this.deps.warn("删除截图临时目录失败", error);
    }
  }
}
