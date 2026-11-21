/**
 * raw 与 PNG 两条路径的结果相同（用真的 sharp）：同一份像素，一边编成和 Windows 助手一样的 PNG（IHDR sRGB gAMA pHYs IDAT IEND，
 * RGBA 8 位、alpha 255），一边当 raw 像素（rgba / bgra / 行尾带填充），分别走去重的 dHash 和存帧的各种编码设置：
 * dHash 逐位相同，存下的文件逐字节相同（content_hash 也就相同）。
 * 另测 macOS 的情形：PNG 带 ICC（iCCP）时，raw 带同一份 ICC 走 TIFF 包装，结果也相同。
 */
import { readFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { nativeModule } from "../shared/runtime.js";
import { readRawCapture, type RawCapture } from "../shared/native.js";
import { frameHash, hashPixels } from "./dedupe.js";
import { ensureRgba, frameSharp, frameTiff, patchPngDensity, releaseFrameBuffers, rgbaTiff } from "./frame.js";
import { encodeFrame } from "./store.js";

const sharp = nativeModule<typeof import("sharp").default>("sharp");

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** 和 Windows 助手（capture.rs 的 encode_png）同样的块和顺序；iccp 给了就换成 iCCP（macOS 的 NSBitmapImageRep 会嵌 ICC）。 */
function helperPng(rgba: Buffer, width: number, height: number, ppm: { x: number; y: number } | null, iccp?: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  const gama = Buffer.alloc(4);
  gama.writeUInt32BE(45455);
  const colour = iccp
    ? [chunk("iCCP", Buffer.concat([Buffer.from("icc\0\0", "latin1"), deflateSync(iccp)]))]
    : [chunk("sRGB", Buffer.from([0])), chunk("gAMA", gama)];
  const phys: Buffer[] = [];
  if (ppm) {
    const data = Buffer.alloc(9);
    data.writeUInt32BE(ppm.x, 0);
    data.writeUInt32BE(ppm.y, 4);
    data[8] = 1;
    phys.push(chunk("pHYs", data));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...colour, ...phys,
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 像截图一样的像素：大块纯色 + 文字似的高频细节 + 渐变，alpha 恒 255。 */
function screenLike(width: number, height: number, seed: number): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) >>> 0; return state >>> 24; };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      if (y < height / 4) {
        rgba[index] = 32; rgba[index + 1] = 34; rgba[index + 2] = 40;
      } else if (x % 9 < 6 && y % 13 < 9 && random() < 90) {
        rgba[index] = random(); rgba[index + 1] = random(); rgba[index + 2] = random();
      } else {
        rgba[index] = (x * 255 / width) | 0; rgba[index + 1] = (y * 255 / height) | 0; rgba[index + 2] = 200;
      }
      rgba[index + 3] = 255;
    }
  }
  return rgba;
}

function rawFrame(rgba: Buffer, width: number, height: number, extra: Partial<RawCapture> = {}): RawCapture {
  return { pixels: Buffer.from(rgba), width, height, channels: 4, format: "rgba", ...extra };
}

function toBgra(rgba: Buffer): Buffer {
  const bgra = Buffer.from(rgba);
  for (let index = 0; index < bgra.length; index += 4) {
    bgra[index] = rgba[index + 2];
    bgra[index + 2] = rgba[index];
  }
  return bgra;
}

const SETTINGS = [
  { format: "webp", quality: 82, useTargetSize: false, targetSizeKb: 200 },
  { format: "png", quality: 82, useTargetSize: false, targetSizeKb: 200 },
  { format: "jpeg", quality: 82, useTargetSize: false, targetSizeKb: 200 },
  { format: "jpeg", quality: 35, useTargetSize: false, targetSizeKb: 200 },
  { format: "webp", quality: 82, useTargetSize: true, targetSizeKb: 50 },
] as const;

describe("raw 与 PNG 两条路径", () => {
  const width = 320;
  const height = 200;
  const rgba = screenLike(width, height, 7);

  it("dHash 逐位相同（rgba、bgra 两种 raw 格式）", async () => {
    const png = helperPng(rgba, width, height, { x: 4724, y: 4724 });
    const expected = await frameHash(png);
    expect(await frameHash(rawFrame(rgba, width, height))).toEqual(expected);
    expect(await frameHash(rawFrame(toBgra(rgba), width, height, { format: "bgra" }))).toEqual(expected);
    // 旧助手的回包（PngCapture）也照样能用
    expect(await frameHash({ bytes: png, width, height })).toEqual(expected);
  });

  it("各编码设置下存下的文件逐字节相同（PNG 格式靠补 pHYs）", async () => {
    for (const ppm of [{ x: 3779, y: 3779 }, { x: 4724, y: 4724 }, { x: 5669, y: 7559 }]) {
      const png = helperPng(rgba, width, height, ppm);
      for (const settings of SETTINGS) {
        const expected = await encodeFrame(png, settings);
        const actual = await encodeFrame(rawFrame(rgba, width, height, { ppm }), settings);
        expect(actual.extension).toBe(expected.extension);
        expect(actual.bytes.equals(expected.bytes), `${JSON.stringify(settings)} ppm ${ppm.x}`).toBe(true);
      }
    }
  });

  it("bgra 换成 rgba 后结果相同，同一帧去重和存帧各用一次只换一遍", async () => {
    const png = helperPng(rgba, width, height, { x: 3779, y: 3779 });
    const frame = rawFrame(toBgra(rgba), width, height, { format: "bgra", ppm: { x: 3779, y: 3779 } });
    expect(await frameHash(frame)).toEqual(await frameHash(png));
    expect(frame.format).toBe("rgba");
    expect(frame.pixels.equals(rgba)).toBe(true);
    for (const settings of SETTINGS) {
      expect((await encodeFrame(frame, settings)).bytes.equals((await encodeFrame(png, settings)).bytes)).toBe(true);
    }
  });

  it("行尾带填充的 raw（stride > width × 4）由 readRawCapture 挤掉后结果相同", async () => {
    const stride = width * 4 + 64;
    const padded = Buffer.alloc(stride * height, 0xcd);
    for (let y = 0; y < height; y += 1) rgba.copy(padded, y * stride, y * width * 4, (y + 1) * width * 4);
    const frame = readRawCapture({ format: "rgba", path: "C:\\t\\frame.raw", width, height, stride, ppmX: 3779, ppmY: 3779 },
      "C:\\t\\frame.raw", () => padded, () => {})!;
    expect(frame.pixels.equals(rgba)).toBe(true);
    const png = helperPng(rgba, width, height, { x: 3779, y: 3779 });
    expect(await frameHash(frame)).toEqual(await frameHash(png));
    expect((await encodeFrame(frame, SETTINGS[1])).bytes.equals((await encodeFrame(png, SETTINGS[1])).bytes)).toBe(true);
  });

  it("PNG 没有 pHYs、raw 也没报 ppm：PNG 格式同样一致（raw 补成 libvips 读无 pHYs 的 PNG 时的 72 dpi）", async () => {
    const png = helperPng(rgba, width, height, null);
    for (const settings of SETTINGS) {
      expect((await encodeFrame(rawFrame(rgba, width, height), settings)).bytes.equals((await encodeFrame(png, settings)).bytes)).toBe(true);
    }
  });

  it("带 ICC（macOS）：raw 带同一份 ICC 走 TIFF 包装，dHash 和各编码结果都与带 iCCP 的 PNG 相同", async () => {
    // 一份真的、和 sRGB 不同的 RGB 配置文件：让 sharp 把 sRGB 像素转成 P3 后带着 P3 的 ICC 输出
    const p3 = await sharp(rgba, { raw: { width, height, channels: 4 } }).withIccProfile("p3").png().toBuffer({ resolveWithObject: true });
    const icc = (await sharp(p3.data).metadata()).icc!;
    expect(icc.length).toBeGreaterThan(0);
    const p3Pixels = await sharp(p3.data, { ignoreIcc: true }).ensureAlpha().raw().toBuffer();
    const png = helperPng(p3Pixels, width, height, { x: 5669, y: 5669 }, icc);
    const frame = rawFrame(p3Pixels, width, height, { icc, ppm: { x: 5669, y: 5669 } });
    expect(await frameHash(frame)).toEqual(await frameHash(png));
    for (const settings of SETTINGS) {
      const expected = await encodeFrame(png, settings);
      expect((await encodeFrame(frame, settings)).bytes.equals(expected.bytes), JSON.stringify(settings)).toBe(true);
    }
    // 确实做了颜色变换（不是原样透传）
    const converted = await sharp(rgbaTiff(p3Pixels, width, height, icc)).removeAlpha().toColourspace("srgb").raw().toBuffer();
    expect(converted.equals(await sharp(p3Pixels, { raw: { width, height, channels: 4 } }).removeAlpha().raw().toBuffer())).toBe(false);
  });
});

describe("frame 工具", () => {
  it("ensureRgba 原地交换 B/R 并改 format，rgba 不动", () => {
    const frame = rawFrame(Buffer.from([1, 2, 3, 255, 4, 5, 6, 255]), 2, 1, { format: "bgra" });
    const pixels = frame.pixels;
    expect(ensureRgba(frame).pixels).toBe(pixels);
    expect([...frame.pixels]).toEqual([3, 2, 1, 255, 6, 5, 4, 255]);
    expect(frame.format).toBe("rgba");
    expect([...ensureRgba(frame).pixels]).toEqual([3, 2, 1, 255, 6, 5, 4, 255]);
  });

  it("patchPngDensity 改 pHYs 并重算 CRC；不是 PNG、没有 pHYs 时不动", async () => {
    const png = await sharp(Buffer.alloc(16, 255), { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
    expect(patchPngDensity(png, { x: 4724, y: 5669 }, crc32)).toBe(true);
    const metadata = await sharp(png).metadata();
    expect(metadata.density).toBe(120);
    expect(patchPngDensity(Buffer.from("not a png at all"), { x: 1, y: 1 }, crc32)).toBe(false);
    const noPhys = helperPng(Buffer.alloc(16, 255), 2, 2, null);
    const before = Buffer.from(noPhys);
    expect(patchPngDensity(noPhys, { x: 1, y: 1 }, crc32)).toBe(false);
    expect(noPhys.equals(before)).toBe(true);
  });
});

/** 改成 flatten 之前的 dHash 输入写法（removeAlpha 排在管线末尾，缩放前会在全分辨率上按 alpha 预乘）。 */
function oldHashPixels(input: Parameters<typeof frameSharp>[1]): Promise<Buffer> {
  return frameSharp(sharp, input).removeAlpha().greyscale().resize(17, 16, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
}

/** 几种图案（alpha 恒 255）：噪声、渐变、文字状、0/255 棋盘、全白、细线。 */
function pattern(kind: number, width: number, height: number): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  let state = kind * 7919 + width;
  const random = () => { state = (state * 1103515245 + 12345) >>> 0; return state >>> 24; };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      let r = 0; let g = 0; let b = 0;
      if (kind === 0) { r = random(); g = random(); b = random(); }
      else if (kind === 1) { r = (x * 255 / width) | 0; g = (y * 255 / height) | 0; b = 128; }
      else if (kind === 2) { const ink = x % 7 < 4 && y % 11 < 7 && random() < 120; r = g = b = ink ? 20 : 245; }
      else if (kind === 3) { r = g = b = (x + y) % 2 === 0 ? 0 : 255; }
      else if (kind === 4) { r = g = b = 255; }
      else { r = y % 5 === 0 ? 255 : 0; g = x % 3 === 0 ? 200 : 10; b = 60; }
      rgba[index] = r; rgba[index + 1] = g; rgba[index + 2] = b; rgba[index + 3] = 255;
    }
  }
  return rgba;
}

describe("dHash 的去 alpha（flatten）", () => {
  it("与原来 removeAlpha 的写法逐位相同（raw、PNG、带 ICC 的 TIFF / PNG；放大、等大、缩小各种尺寸）", async () => {
    let cases = 0;
    for (const [width, height] of [[1, 1], [3, 2], [17, 16], [18, 17], [33, 31], [320, 200], [1921, 1081]]) {
      for (let kind = 0; kind < 6; kind += 1) {
        const rgba = pattern(kind, width, height);
        const inputs: Array<Parameters<typeof frameSharp>[1]> = [
          rawFrame(rgba, width, height),
          helperPng(rgba, width, height, { x: 3779, y: 3779 }),
        ];
        for (const input of inputs) {
          const expected = await oldHashPixels(input);
          const { data } = await hashPixels(input);
          expect(data.equals(expected), `${width}×${height} 图案 ${kind}`).toBe(true);
          cases += 1;
        }
      }
    }
    // 带 ICC：macOS 的 raw 走 TIFF 包装，PNG 带 iCCP
    const width = 320;
    const height = 200;
    const p3 = await sharp(screenLike(width, height, 3), { raw: { width, height, channels: 4 } }).withIccProfile("p3").png()
      .toBuffer();
    const icc = (await sharp(p3).metadata()).icc!;
    const p3Pixels = await sharp(p3, { ignoreIcc: true }).ensureAlpha().raw().toBuffer();
    for (const input of [rawFrame(p3Pixels, width, height, { icc }), helperPng(p3Pixels, width, height, null, icc)]) {
      expect((await hashPixels(input)).data.equals(await oldHashPixels(input))).toBe(true);
      cases += 1;
    }
    releaseFrameBuffers();
    expect(cases).toBe(86);
  }, 60_000);

  it("不再在全分辨率上按 alpha 预乘（这一步是 dHash 里最大的开销）", async () => {
    const width = 320;
    const height = 200;
    const rgba = screenLike(width, height, 11);
    for (const input of [rawFrame(rgba, width, height), helperPng(rgba, width, height, { x: 3779, y: 3779 })]) {
      const { info } = await hashPixels(input);
      expect(info.channels).toBe(1);
      expect(info.premultiplied).toBe(false);
      const old = await frameSharp(sharp, input).removeAlpha().greyscale().resize(17, 16, { fit: "fill", kernel: "lanczos3" }).raw()
        .toBuffer({ resolveWithObject: true });
      expect(old.info.premultiplied).toBe(true);
    }
  });
});

describe("带 ICC 的帧包 TIFF 的缓冲", () => {
  const width = 64;
  const height = 40;
  const icc = Buffer.from("not really an icc profile, only the bytes matter here");

  it("同一帧（去重和存帧各一次）只包一次；下一帧同尺寸复用同一块缓冲；内容与 rgbaTiff 新分配的逐字节相同", () => {
    releaseFrameBuffers();
    const first = rawFrame(screenLike(width, height, 1), width, height, { icc });
    const a = frameTiff(first, first.pixels, width, height, icc);
    expect(a.equals(rgbaTiff(first.pixels, width, height, icc))).toBe(true);
    expect(frameTiff(first, first.pixels, width, height, icc)).toBe(a);
    const second = rawFrame(screenLike(width, height, 2), width, height, { icc });
    const b = frameTiff(second, second.pixels, width, height, icc);
    expect(b).toBe(a);
    expect(b.equals(rgbaTiff(second.pixels, width, height, icc))).toBe(true);
    // 尺寸变了换一块；释放后重新分配
    const bigger = rawFrame(screenLike(width * 2, height, 3), width * 2, height, { icc });
    const c = frameTiff(bigger, bigger.pixels, width * 2, height, icc);
    expect(c).not.toBe(a);
    expect(c.equals(rgbaTiff(bigger.pixels, width * 2, height, icc))).toBe(true);
    releaseFrameBuffers();
    expect(frameTiff(bigger, bigger.pixels, width * 2, height, icc)).not.toBe(c);
    releaseFrameBuffers();
  });

  it("rgbaTiff 写进给定的缓冲（长度不对就新分配）；ICC 长度为奇数时补齐的那个字节是 0", () => {
    const pixels = screenLike(width, height, 4);
    const odd = Buffer.from("odd");
    const fresh = rgbaTiff(pixels, width, height, odd);
    const reuse = Buffer.alloc(fresh.length, 0xab);
    expect(rgbaTiff(pixels, width, height, odd, reuse)).toBe(reuse);
    expect(reuse.equals(fresh)).toBe(true);
    const wrong = Buffer.alloc(fresh.length - 1);
    expect(rgbaTiff(pixels, width, height, odd, wrong)).not.toBe(wrong);
  });
});

describe("macOS 助手只把带 alpha 的布局原样交出（ScreenMemoNative.swift；本机编不了 Swift，只查源码）", () => {
  it("layout(of:) 不认 noneSkipFirst / noneSkipLast：填充字节当 alpha 会让 dHash 失真，这两种走重画", async () => {
    const source = readFileSync(new URL("../../native/macos/ScreenMemoNative.swift", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.indexOf("private static func layout(of image: CGImage)");
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start, source.indexOf("\n    }\n", start));
    expect(body).toContain("alphaFirst");
    expect(body).not.toMatch(/noneSkip/);
    // 为什么：填充字节为 0 时 sharp 缩放前按 alpha 预乘，像素全成 0，dHash 恒为 0（之后每一帧都被当成「没变」）
    const width = 64;
    const height = 40;
    const padded = screenLike(width, height, 5);
    for (let index = 3; index < padded.length; index += 4) padded[index] = 0;
    const zeroAlpha = await sharp(padded, { raw: { width, height, channels: 4 } }).removeAlpha().greyscale()
      .resize(17, 16, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();
    expect(zeroAlpha.every((value) => value === 0)).toBe(true);
  });
});
