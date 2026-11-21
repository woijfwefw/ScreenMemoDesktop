import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { openDatabase } from "../shared/db.js";
import { nativeModule } from "../shared/runtime.js";
import type { EffectiveEncode } from "./config.js";
import { frameSharp, isRawFrame, patchPngDensity, PNG_DEFAULT_PPM, type FrameImage } from "./frame.js";

const sharp = nativeModule<typeof import("sharp").default>("sharp");

export interface StoreOptions {
  /**
   * 一帧的行写进库之后调（重复帧没写库就不调）。引擎主线程用它叫醒 OCR 工作线程：必须在行写进库之后，
   * 不然工作线程醒来取不到这帧，又要等 30 秒兜底轮询。
   */
  onFrameSaved?: (id: number) => void;
}

export class Store {
  readonly db: ReturnType<typeof openDatabase>;
  readonly deviceId: string;

  constructor(readonly directory: string, private readonly options: StoreOptions = {}) {
    mkdirSync(join(directory, "screenshots"), { recursive: true });
    this.db = openDatabase(join(directory, "screenmemo.db"));
    const idFile = join(directory, "device_id");
    try {
      this.deviceId = readFileSync(idFile, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.deviceId = randomUUID();
      writeFileSync(idFile, this.deviceId);
    }
    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    this.db.prepare(`INSERT INTO devices (id, name, platform) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name`).run(this.deviceId, hostname(), platform);
  }

  /** image：PNG 字节或 raw 像素（shared/native.ts 的 capture 两种结果都行）；同一帧两种输入存下的文件逐字节相同。 */
  async saveFrame(image: FrameImage, capturedAt: number, appId: string | null,
    windowTitle: string | null, settings: EffectiveEncode): Promise<number | null> {
    const { bytes, extension } = await encodeFrame(image, settings);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    if (this.db.prepare("SELECT 1 FROM screenshots WHERE content_hash = ?").get(contentHash)) return null;

    const date = new Date(capturedAt);
    const pad = (value: number, width = 2) => String(value).padStart(width, "0");
    const day = `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
    const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}_${pad(date.getMilliseconds(), 3)}`;
    const relative = `screenshots/${day}/${time}_${contentHash.slice(0, 8)}.${extension}`;
    const absolute = this.absPath(relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, bytes);
    const result = this.db.prepare(`INSERT INTO screenshots
      (device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text, file_size)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`)
      .run(this.deviceId, capturedAt, relative, contentHash, appId, windowTitle, bytes.length);
    const id = Number(result.lastInsertRowid);
    this.options.onFrameSaved?.(id);
    return id;
  }

  filePathOf(id: number): string | undefined {
    const row = this.db.prepare("SELECT file_path FROM screenshots WHERE id = ?").get(id);
    return typeof row?.file_path === "string" ? row.file_path : undefined;
  }

  absPath(relative: string): string { return join(this.directory, relative); }

  setOcrText(id: number, text: string, engine: string, regions?: string): void {
    this.db.prepare("UPDATE screenshots SET ocr_text = ?, ocr_engine = ?, ocr_regions = ? WHERE id = ?")
      .run(text, engine, regions || null, id);
  }

  frameCount(): number {
    return Number(this.db.prepare("SELECT count(*) AS count FROM screenshots").get()?.count ?? 0);
  }

  close(): void { this.db.close(); }
}

/** 按编码设置把一帧编成要存的文件。导出给测试：PNG 和 raw 两种输入编出来的字节必须相同。 */
export async function encodeFrame(image: FrameImage, settings: EffectiveEncode): Promise<{bytes: Buffer; extension: string}> {
  const source = frameSharp(sharp, image).removeAlpha().toColourspace("srgb");
  if (settings.useTargetSize) {
    const rgb = await source.raw().toBuffer({ resolveWithObject: true });
    const encode = (quality: number) => sharp(rgb.data, { raw: rgb.info }).webp({ quality }).toBuffer();
    let low = 1;
    let high = 100;
    let under: Buffer | undefined;
    let over: Buffer | undefined;
    for (let attempt = 0; attempt < 12 && low <= high; attempt += 1) {
      const quality = low + Math.floor((high - low) / 2);
      const bytes = await encode(quality);
      if (bytes.length <= settings.targetSizeKb * 1024) {
        under = bytes;
        low = quality + 1;
      } else {
        over = bytes;
        high = quality - 1;
      }
    }
    const bytes = under ?? over;
    if (!bytes) throw new Error("目标大小压缩未产出图片");
    return { bytes, extension: "webp" };
  }
  if (settings.format === "png") {
    const bytes = await source.png().toBuffer();
    // PNG 编码器总会写 pHYs：PNG 输入时是助手 PNG 里的 DPI（PNG 里没有 pHYs 时 libvips 按 72 dpi），raw 输入时是 libvips 给
    // 内存图的 1 像素/毫米。按助手报的每米像素数改回去（没报 = PNG 模式里也不会有 pHYs，改成 72 dpi）
    if (isRawFrame(image)) patchPngDensity(bytes, image.ppm ?? PNG_DEFAULT_PPM, (data) => crc32(data));
    return { bytes, extension: "png" };
  }
  // webp / jpeg 不写 DPI、ICC 等元数据：两种输入编出来本来就逐字节相同
  if (settings.format === "jpeg") return { bytes: await source.jpeg({ quality: settings.quality }).toBuffer(), extension: "jpg" };
  return { bytes: await source.webp({ lossless: true }).toBuffer(), extension: "webp" };
}
