/**
 * 引擎拿到的一帧截图：PNG 字节（旧助手不认 raw 时、性能脚本）或者原始像素（raw 模式，见 shared/native.ts 的 capture）。
 * 去重（dedupe.ts）和存帧（store.ts）都从这里取 sharp 的输入，两种来源走同一条管线。
 *
 * 两条路径的结果逐位相同（frame.test.ts 用助手同样格式的 PNG 对照，真机上用助手的 alsoPng 对照过）：
 * - 像素：raw 文件就是助手编 PNG 前的那一份 RGBA（alpha 恒 255）；sharp 解 PNG 得到的也是它。
 * - 元数据：Windows 助手的 PNG 带 sRGB / gAMA / pHYs，不带 ICC。sharp 对没有 ICC 的输入不做颜色变换，sRGB / gAMA 块只是记下来，
 *   不影响像素；webp / jpeg 编码默认不写任何元数据 → 与 raw 输入逐字节相同。唯一的差别是 PNG 编码器总会写 pHYs：
 *   PNG 输入时是原图的 DPI（没有 pHYs 时 72 dpi），raw 输入时是 libvips 给内存图的 1 像素/毫米，所以存 PNG 格式时
 *   按助手报的每米像素数（没报就是 72 dpi）改回去（patchPngDensity）。
 * - macOS 助手的 PNG 可能带 ICC（iCCP，显示器的颜色空间）：sharp 解码时按它把像素转到 sRGB。raw 模式助手把同一份 iCCP 交过来，
 *   这里把像素和 ICC 包成不压缩的 TIFF 交给 sharp，走同一个颜色变换（rgbaTiff）。
 */
import type { CaptureResult, RawCapture } from "../shared/native.js";

type SharpFactory = typeof import("sharp").default;
type SharpInstance = ReturnType<SharpFactory>;

export type FrameImage = Buffer | CaptureResult;

export function isRawFrame(frame: FrameImage): frame is RawCapture {
  return !Buffer.isBuffer(frame) && "pixels" in frame;
}

/**
 * bgra 的像素原地换成 rgba（sharp 的 raw 输入按 RGB(A) 解释），换完把 format 改成 rgba：去重和存帧对同一帧各调一次，只换一遍。
 * Windows 助手直接写 rgba（它编 PNG 前本来就要原地换一遍），这里只是给可能写 bgra 的助手兜底。
 */
export function ensureRgba(frame: RawCapture): RawCapture {
  if (frame.format === "rgba") return frame;
  const pixels = frame.pixels;
  const end = pixels.length - (pixels.length % 4);
  for (let index = 0; index < end; index += 4) {
    const blue = pixels[index];
    pixels[index] = pixels[index + 2];
    pixels[index + 2] = blue;
  }
  frame.format = "rgba";
  return frame;
}

/** 这一帧作为 sharp 的输入。 */
export function frameSharp(sharp: SharpFactory, frame: FrameImage): SharpInstance {
  if (Buffer.isBuffer(frame)) return sharp(frame);
  if (!isRawFrame(frame)) return sharp(frame.bytes);
  const { pixels, width, height, icc } = ensureRgba(frame);
  // 带 ICC（macOS：PNG 模式会把 CGImage 的颜色空间嵌进 PNG，sharp 解码时按它转到 sRGB）：sharp 的 raw 输入挂不上 ICC，
  // 包成不压缩的 TIFF（ICC 放进 ICCProfile 标签）交给 sharp，走的就是和带 iCCP 的 PNG 同一个颜色变换
  if (icc) return sharp(frameTiff(frame, pixels, width, height, icc));
  return sharp(pixels, { raw: { width, height, channels: 4 } });
}

/**
 * 带 ICC 的帧包成的 TIFF：整个进程一块缓冲，大小不变就复用（和 native.ts 读 raw 文件的缓冲同理：每帧新分配一整帧，
 * 死掉的 TIFF 在 V8 堆外攒着，峰值内存高几十 MB；只缓存在帧对象上也没用，每帧还是新分配）。
 * 同一帧去重和存帧各要一次：缓冲里已经是这一帧就直接用，不再拷一遍像素。
 * 前提和 raw 的读缓冲一样：引擎的采集循环是串行的，一帧的去重、存帧都做完（sharp 不再读这块缓冲）才截下一帧。
 */
let tiffBuffer: { buffer: Buffer; frame: RawCapture | undefined } | undefined;

export function frameTiff(frame: RawCapture, pixels: Buffer, width: number, height: number, icc: Buffer): Buffer {
  if (tiffBuffer?.frame === frame) return tiffBuffer.buffer;
  const length = tiffHeaderLength(icc) + width * height * 4;
  const reuse = tiffBuffer !== undefined && tiffBuffer.buffer.length === length ? tiffBuffer.buffer : undefined;
  const buffer = rgbaTiff(pixels, width, height, icc, reuse);
  tiffBuffer = { buffer, frame };
  return buffer;
}

/** 放掉复用的 TIFF 缓冲（引擎停用 raw、退出时）。 */
export function releaseFrameBuffers(): void {
  tiffBuffer = undefined;
}

function tiffHeaderLength(icc: Buffer): number {
  const iccOffset = 8 + 2 + 12 * 12 + 4 + 8;
  return iccOffset + icc.length + (icc.length % 2);
}

/**
 * 不压缩的小端 TIFF：8 位 RGBA（不预乘的 alpha）、单条带、带 ICCProfile 标签。libvips 读它几乎就是一次拷贝。
 * 布局：头 8 字节 → IFD（12 个条目）→ BitsPerSample 的 4 个值 → ICC → 像素。
 * into：长度正好的缓冲就写进它（复用），否则新分配。
 */
export function rgbaTiff(pixels: Buffer, width: number, height: number, icc: Buffer, into?: Buffer): Buffer {
  const entries: Array<[tag: number, type: number, count: number, value: number]> = [];
  const SHORT = 3;
  const LONG = 4;
  const UNDEFINED = 7;
  const ENTRY_COUNT = 12;
  const ifdOffset = 8;
  const bitsOffset = ifdOffset + 2 + ENTRY_COUNT * 12 + 4;
  const iccOffset = bitsOffset + 8;
  const pixelOffset = iccOffset + icc.length + (icc.length % 2); // TIFF 的值偏移要求字对齐（= tiffHeaderLength）
  const pixelBytes = width * height * 4;
  entries.push(
    [256, LONG, 1, width], // ImageWidth
    [257, LONG, 1, height], // ImageLength
    [258, SHORT, 4, bitsOffset], // BitsPerSample 8,8,8,8
    [259, SHORT, 1, 1], // Compression：不压缩
    [262, SHORT, 1, 2], // PhotometricInterpretation：RGB
    [273, LONG, 1, pixelOffset], // StripOffsets
    [277, SHORT, 1, 4], // SamplesPerPixel
    [278, LONG, 1, height], // RowsPerStrip
    [279, LONG, 1, pixelBytes], // StripByteCounts
    [284, SHORT, 1, 1], // PlanarConfiguration：交错
    [338, SHORT, 1, 2], // ExtraSamples：不预乘的 alpha
    [34675, UNDEFINED, icc.length, iccOffset], // ICCProfile
  );
  const header = into !== undefined && into.length === pixelOffset + pixelBytes ? into : Buffer.allocUnsafe(pixelOffset + pixelBytes);
  header.fill(0, 0, pixelOffset);
  header.write("II", 0, "latin1");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(ifdOffset, 4);
  header.writeUInt16LE(ENTRY_COUNT, ifdOffset);
  entries.forEach(([tag, type, count, value], index) => {
    const at = ifdOffset + 2 + index * 12;
    header.writeUInt16LE(tag, at);
    header.writeUInt16LE(type, at + 2);
    header.writeUInt32LE(count, at + 4);
    // 放得下 4 字节的 SHORT 值左对齐写在值字段里；其他（LONG、偏移）写满 4 字节
    if (type === SHORT && count === 1) header.writeUInt16LE(value, at + 8);
    else header.writeUInt32LE(value, at + 8);
  });
  for (let index = 0; index < 4; index += 1) header.writeUInt16LE(8, bitsOffset + index * 2);
  icc.copy(header, iccOffset);
  pixels.copy(header, pixelOffset, 0, pixelBytes);
  return header;
}

/** libvips 读一张没有 pHYs 的 PNG 时给的分辨率（72 dpi）再存成 PNG 写出的每米像素数。 */
export const PNG_DEFAULT_PPM = { x: 2834, y: 2834 } as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 把 sharp 编出来的 PNG 的 pHYs 改成给定的每米像素数（原地改，CRC 一起重算）。找不到 pHYs（在 IDAT 之前）就原样不动。
 * raw 输入没有 DPI，libvips 写的是默认值；PNG 输入时写的是原图 pHYs 的值。改完与 PNG 输入编出来的文件逐字节相同。
 */
export function patchPngDensity(png: Buffer, ppm: { x: number; y: number }, crc32: (data: Buffer) => number): boolean {
  if (png.length < PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    if (type === "pHYs" && length === 9 && offset + 12 + length <= png.length) {
      png.writeUInt32BE(ppm.x >>> 0, offset + 8);
      png.writeUInt32BE(ppm.y >>> 0, offset + 12);
      png[offset + 16] = 1; // 单位：米
      png.writeUInt32BE(crc32(png.subarray(offset + 4, offset + 8 + length)) >>> 0, offset + 8 + length);
      return true;
    }
    if (type === "IDAT" || type === "IEND") return false;
    offset += 12 + length;
  }
  return false;
}
