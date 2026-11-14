/**
 * Native Messaging 的分帧：每条消息是 4 字节长度（本机字节序）+ UTF-8 JSON。
 * 浏览器 → 宿主单条最大 64 MiB（我们的消息都很小，超过 MAX_INCOMING 就当协议错误）；
 * 宿主 → 浏览器单条最大 1 MB。
 */
import { endianness } from "node:os";

export const MAX_INCOMING = 4 * 1024 * 1024;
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

/** 喂进任意切分的字节流，吐出完整的消息；长度超限或 JSON 坏了抛错（调用方应当断开）。 */
export class MessageReader {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const out: unknown[] = [];
    while (this.buffer.length >= 4) {
      const size = LITTLE ? this.buffer.readUInt32LE(0) : this.buffer.readUInt32BE(0);
      if (size > MAX_INCOMING) throw new Error(`消息长度 ${size} 超过上限`);
      if (this.buffer.length < 4 + size) break;
      const body = this.buffer.subarray(4, 4 + size).toString("utf8");
      this.buffer = this.buffer.subarray(4 + size);
      out.push(JSON.parse(body));
    }
    return out;
  }

  /** 流结束时还有半条消息 */
  get pending(): number {
    return this.buffer.length;
  }
}
