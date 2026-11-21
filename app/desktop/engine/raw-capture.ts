/**
 * 引擎的截图：raw 模式（助手把原始像素写进 <数据目录>/tmp/capture/frame.raw，见 shared/native.ts 的 capture），
 * 省掉助手的 PNG 编码、base64、几 MB 的 JSON 行和引擎这边的 PNG 解码。
 *
 * - 目录：启动时清空重建（上次异常退出可能留下一帧），退出时删掉（连同空的 tmp/）。目录里只有这一个文件。
 * - 一个文件反复覆盖，不两个交替：采集循环是串行的，助手回了响应、引擎同步读完文件，下一次 capture 才会发出去，
 *   助手写下一帧时不可能有人在读；一个文件也只占一份 8 MB 的系统缓存。
 * - 回退：助手是不认 raw 的旧版本（打包混版）时它照样回 PNG，native.ts 原样交回来，这里不用管。
 *   raw 自己出的错（路径被助手拒绝、写不了文件、读不到 / 大小不对）：这一帧改用 PNG 模式重截，本次引擎不再用 raw。
 *   其他错误（锁屏时截不了屏等）照常抛给调用方，和以前一样。
 */
import { mkdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { capture as nativeCapture, releaseRawBuffer, type CaptureResult } from "../shared/native.js";

export interface FrameCapturerDeps {
  capture(options?: { rawPath: string }): Promise<CaptureResult>;
  warn(message: string, error?: unknown): void;
}

const defaultDeps: FrameCapturerDeps = {
  capture: (options) => (options ? nativeCapture(options) : nativeCapture()),
  warn: (message, error) => console.warn(message, error),
};

/**
 * raw 模式特有的错误：助手的路径校验 / 写文件（Rust、Swift 的文案都含 raw capture / raw frame）、native.ts 读文件和校验响应
 * （也都含 raw capture）。助手拉不起来、截不了屏这类错误不算：换 PNG 模式也一样失败，不该因此关掉 raw。
 */
export function isRawCaptureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /raw (capture|frame)/i.test(message);
}

export function rawCaptureDir(dataDir: string): string {
  return join(dataDir, "tmp", "capture");
}

export class FrameCapturer {
  readonly directory: string;
  private rawPath: string | undefined;
  private readonly deps: FrameCapturerDeps;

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
    } catch (error) {
      this.rawPath = undefined;
      this.deps.warn("截图临时目录建不了，改用 PNG 传输", error);
    }
  }

  /** 当前是否用 raw 模式（测试和诊断用）。 */
  usingRaw(): boolean {
    return this.rawPath !== undefined;
  }

  async capture(): Promise<CaptureResult> {
    const rawPath = this.rawPath;
    if (rawPath !== undefined) {
      try {
        return await this.deps.capture({ rawPath });
      } catch (error) {
        if (!isRawCaptureError(error)) throw error;
        this.rawPath = undefined;
        releaseRawBuffer();
        this.deps.warn("raw 截图失败，本次运行改用 PNG 传输", error);
      }
    }
    return this.deps.capture();
  }

  /** 删掉临时目录（连同空的 tmp/）。退出时调；失败只记日志（下次启动 prepare 会清）。 */
  dispose(): void {
    this.rawPath = undefined;
    releaseRawBuffer();
    try {
      rmSync(this.directory, { recursive: true, force: true });
      try { rmdirSync(dirname(this.directory)); } catch { /* tmp/ 里还有别的东西，或者已经没了 */ }
    } catch (error) {
      this.deps.warn("删除截图临时目录失败", error);
    }
  }
}
