/**
 * Native Messaging 的分帧：每条消息是 4 字节长度（本机字节序）+ UTF-8 JSON。
 * 浏览器 → 宿主：Chrome 单条最大 64 MiB。我们的消息都很小（扩展把批次拆到 2 MiB 以下）：超过 MAX_INCOMING 的那条
 * 整条跳过（字节读过去就扔、不攒在内存里），JSON 坏了的那条也跳过，都报给调用方，后面的消息照常解析，宿主不因此退出。
 * 长度头比 MAX_FRAME 还大说明字节流已经错位，接不上了，这时才抛错（调用方应当断开）。
 * 宿主 → 浏览器单条最大 1 MB。
 */
import { endianness } from "node:os";

export const MAX_INCOMING = 4 * 1024 * 1024;
/** Chrome 发给宿主的单条消息上限；长度头超过它只能是字节流错位 */
export const MAX_FRAME = 64 * 1024 * 1024;
export const MAX_OUTGOING = 1024 * 1024;
const LITTLE = endianness() === "LE";

export function encodeMessage(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_OUTGOING) throw new Error(`消息超过 ${MAX_OUTGOING} 字节`);
  const head = Buffer.alloc(4);
  if (LITTLE) head.writeUInt32LE(body.length, 0);
  else head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** 跳过的一条消息：too_large = 超过 MAX_INCOMING；bad_json = 不是合法 JSON。size 是正文字节数 */
export type SkippedFrame = { reason: "too_large" | "bad_json"; size: number };

/** 跳过一条消息后回给扩展的 error（非致命：宿主接着收后面的消息）。message 只放技术细节，扩展弹窗原样显示 */
export function skippedFrameError(frame: SkippedFrame): { type: "error"; code: string; message: string; fatal: false } {
  return frame.reason === "too_large"
    ? { type: "error", code: "message_too_large", message: `skipped a ${frame.size}-byte message from the extension (limit ${MAX_INCOMING} bytes)`, fatal: false }
    : { type: "error", code: "message_invalid", message: `skipped a ${frame.size}-byte message that is not valid JSON`, fatal: false };
}

/** 喂进任意切分的字节流，吐出完整的消息。超限、坏 JSON 的消息跳过并交给 onSkip；只有字节流错位时抛错。 */
export class MessageReader {
  private buffer = Buffer.alloc(0);
  /** 正在跳过的超长消息还有多少字节没收到 */
  private skipping = 0;

  constructor(private readonly onSkip: (frame: SkippedFrame) => void = () => {}) {}

  push(chunk: Buffer): unknown[] {
    const out: unknown[] = [];
    if (this.skipping > 0) {
      const dropped = Math.min(this.skipping, chunk.length);
      this.skipping -= dropped;
      chunk = chunk.subarray(dropped);
      if (chunk.length === 0) return out;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = LITTLE ? this.buffer.readUInt32LE(0) : this.buffer.readUInt32BE(0);
      if (size > MAX_FRAME) throw new Error(`消息长度 ${size} 超过浏览器的上限，字节流已错位`);
      if (size > MAX_INCOMING) {
        this.onSkip({ reason: "too_large", size });
        const available = this.buffer.length - 4;
        if (available >= size) {
          this.buffer = this.buffer.subarray(4 + size);
          continue;
        }
        this.skipping = size - available;
        this.buffer = Buffer.alloc(0);
        break;
      }
      if (this.buffer.length < 4 + size) break;
      const body = this.buffer.subarray(4, 4 + size).toString("utf8");
      this.buffer = this.buffer.subarray(4 + size);
      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch {
        this.onSkip({ reason: "bad_json", size });
        continue;
      }
      out.push(message);
    }
    return out;
  }

  /** 流结束时还有半条消息（包括还没跳完的超长消息） */
  get pending(): number {
    return this.buffer.length + this.skipping;
  }
}
