import { nativeModule } from "../shared/runtime.js";
import { frameSharp, type FrameImage } from "./frame.js";

const sharp = nativeModule<typeof import("sharp").default>("sharp");

/**
 * 一帧的 dHash（256 位）：去 alpha → 灰度 → 17×16 lanczos3 → 每行相邻像素比大小。PNG 和 raw 两种输入结果逐位相同。
 *
 * 去 alpha 用 flatten() 而不是 removeAlpha()：sharp 的 removeAlpha 排在管线末尾，图带 alpha 又要缩放时，sharp 会先在全分辨率上
 * 按 alpha 预乘、缩放后再反预乘（pipeline.cc），1080p 每帧白花约 20 ms。flatten 在灰度和缩放之前就去掉 alpha，缩放只处理单通道。
 * 两种写法只在 alpha 恒为 255 时逐位相同——截图正是这样：Windows 助手的像素 alpha 一律 255（raw 和 PNG 都是），
 * macOS 助手只交不透明的像素（noneSkip* 的填充字节不当 alpha 交出来，见 ScreenMemoNative.swift 的 layout(of:)）。
 * dHash 只在内存里比较（不落库），就算哪天 alpha 不是 255，也只影响那一帧算不算「变了」，不影响存下的文件。
 */
export async function frameHash(image: FrameImage): Promise<Uint8Array> {
  const { data: pixels } = await hashPixels(image);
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

/** dHash 的输入：17×16 的灰度像素（见 frameHash）。导出给测试：结果要和原来 removeAlpha 的写法逐位相同、且不做预乘。 */
export function hashPixels(image: FrameImage): Promise<{ data: Buffer; info: import("sharp").OutputInfo }> {
  return frameSharp(sharp, image).flatten().greyscale()
    .resize(17, 16, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer({ resolveWithObject: true });
}
