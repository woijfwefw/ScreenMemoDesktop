import { nativeModule } from "../shared/runtime.js";
import { frameSharp, type FrameImage } from "./frame.js";

const sharp = nativeModule<typeof import("sharp").default>("sharp");

/** 一帧的 dHash（256 位）：去 alpha → 灰度 → 17×16 lanczos3 → 每行相邻像素比大小。PNG 和 raw 两种输入结果逐位相同。 */
export async function frameHash(image: FrameImage): Promise<Uint8Array> {
  const pixels = await frameSharp(sharp, image).removeAlpha().greyscale()
    .resize(17, 16, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
  const hash = new Uint8Array(32);
  for (let row = 0; row < 16; row += 1) {
    for (let column = 0; column < 16; column += 1) {
      const bit = row * 16 + column;
      if (pixels[row * 17 + column] < pixels[row * 17 + column + 1]) {
        hash[bit >> 3] |= 1 << (bit & 7);
      }
    }
  }
  return hash;
}

export class FrameDeduper {
  private previous: Uint8Array | undefined;

  constructor(private threshold: number) {}

  setThreshold(threshold: number): void {
    this.threshold = threshold;
  }

  async changed(image: FrameImage): Promise<boolean> {
    const hash = await frameHash(image);
    let distance = 0;
    if (this.previous) {
      for (let index = 0; index < hash.length; index += 1) {
        let bits = hash[index] ^ this.previous[index];
        while (bits !== 0) {
          distance += 1;
          bits &= bits - 1;
        }
      }
    }
    const changed = this.previous === undefined || distance > this.threshold;
    if (changed) this.previous = hash;
    return changed;
  }
}
