import * as fs from "node:fs";
import * as path from "node:path";
import { openDatabase } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";
import { nativeModule } from "../shared/runtime.js";
import { getHistorySettings, persistHistorySettings } from "../settings.js";

const sharp = nativeModule<typeof import("sharp").default>("sharp");

type Database = ReturnType<typeof openDatabase>;
type HistorySettings = ReturnType<typeof getHistorySettings>;
type FrameFile = { id: number; file_path: string; file_size: number };
type HistoryResult = {
  compressedCount: number;
  deletedCount: number;
  bytesFreed: number;
  failedCount: number;
  finishedAt: number;
};

let fileSequence = 0;
let maintenanceQueue: Promise<void> = Promise.resolve();

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function removeQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

function removeFile(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function fileSize(filePath: string, fallback: number): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return Math.max(0, fallback);
  }
}

function writeAtomic(filePath: string, bytes: Buffer): void {
  const temporary = `${filePath}.${process.pid}.${fileSequence++}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } catch (error) {
    removeQuietly(temporary);
    throw error;
  }
}

function purgeFrameThumbnails(id: number): void {
  const directory = path.join(dataDir(), "thumb-cache");
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(`${id}_`)) removeQuietly(path.join(directory, name));
  }
}

async function ensureFrameThumbnail(id: number, requestedMaxDim?: number): Promise<string> {
  const maxDim = Math.min(2048, Math.max(256, Math.trunc(requestedMaxDim ?? 1024)));
  const directory = path.join(dataDir(), "thumb-cache");
  fs.mkdirSync(directory, { recursive: true });
  const cached = path.join(directory, `${id}_${maxDim}.jpg`);
  if (isFile(cached)) return cached;

  let source = [320, 480, 1024]
    .filter((size) => size >= maxDim)
    .map((size) => path.join(directory, `${id}_${size}.jpg`))
    .find(isFile);
  if (!source) {
    const database = openDatabase();
    try {
      const row = database.prepare("SELECT file_path FROM screenshots WHERE id = ?").get(id) as
        | { file_path: string }
        | undefined;
      if (!row) throw new Error("截图不存在");
      source = path.join(dataDir(), row.file_path);
    } finally {
      database.close();
    }
  }

  const bytes = await sharp(source)
    .resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .jpeg({ quality: 72 })
    .toBuffer();
  writeAtomic(cached, bytes);
  return cached;
}

function generatedImagesDir(): string {
  const directory = path.join(dataDir(), "generated-images");
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function isGeneratedImage(filePath: string): boolean {
  return [".png", ".jpg", ".jpeg", ".webp"].includes(path.extname(filePath).toLowerCase());
}

function saveGeneratedImage(base64Data: string, mediaType: string): string {
  const comma = base64Data.indexOf(",");
  const raw = comma < 0 ? base64Data : base64Data.slice(comma + 1);
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) throw new Error("生成图片数据无效：Base64 格式无效");
  if (!bytes.length) throw new Error("生成图片为空");
  const type = mediaType.toLowerCase();
  const extension = type === "image/jpeg" || type === "image/jpg" ? "jpg" : type === "image/webp" ? "webp" : "png";
  const target = path.join(
    generatedImagesDir(),
    `generated_${Date.now() * 1000}_${process.pid}_${fileSequence++}.${extension}`,
  );
  writeAtomic(target, bytes);
  return target;
}

function listGeneratedImages(offset = 0, limit = 60) {
  const directory = generatedImagesDir();
  const items = fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filePath = path.join(directory, entry.name);
    if (!entry.isFile() || !isGeneratedImage(filePath)) return [];
    try {
      const metadata = fs.statSync(filePath);
      return [{ path: filePath, fileName: entry.name, createdAt: Math.max(0, Math.trunc(metadata.mtimeMs)), sizeBytes: metadata.size }];
    } catch {
      return [];
    }
  });
  items.sort((left, right) => right.createdAt - left.createdAt || (right.fileName > left.fileName ? 1 : right.fileName < left.fileName ? -1 : 0));
  const start = Math.max(0, Math.trunc(offset));
  const pageSize = Math.min(200, Math.max(1, Math.trunc(limit)));
  return {
    items: items.slice(start, start + pageSize),
    totalCount: items.length,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
  };
}

function deleteGeneratedImage(filePath: string): void {
  const root = fs.realpathSync(generatedImagesDir());
  let target: string;
  try {
    target = fs.realpathSync(filePath);
  } catch {
    throw new Error("生成图片不存在");
  }
  if (path.dirname(target) !== root || !isGeneratedImage(target)) throw new Error("生成图片路径越界");
  fs.unlinkSync(target);
}

function historyCutoff(days: number, now: number): number {
  return now - days * 86_400_000;
}

function historyStarFilter(keepStarred: boolean): string {
  return keepStarred ? " AND starred = 0" : "";
}

function historyMaintenancePreview(settings: HistorySettings) {
  const database = openDatabase();
  try {
    const now = Date.now();
    const starFilter = historyStarFilter(settings.keepStarred);
    let compress = { count: 0, bytes: 0 };
    let expire = { count: 0, bytes: 0 };
    if (settings.compressAfterDays > 0) {
      const expirationFilter = settings.expireAfterDays > 0 ? " AND captured_at >= ?" : "";
      const parameters = [historyCutoff(settings.compressAfterDays, now)];
      if (settings.expireAfterDays > 0) parameters.push(historyCutoff(settings.expireAfterDays, now));
      compress = database.prepare(
        `SELECT count(*) AS count, coalesce(sum(file_size), 0) AS bytes FROM screenshots
         WHERE captured_at < ?${expirationFilter} AND history_compressed = 0${starFilter}`,
      ).get(...parameters) as typeof compress;
    }
    if (settings.expireAfterDays > 0) {
      expire = database.prepare(
        `SELECT count(*) AS count, coalesce(sum(file_size), 0) AS bytes FROM screenshots
         WHERE captured_at < ?${starFilter}`,
      ).get(historyCutoff(settings.expireAfterDays, now)) as typeof expire;
    }
    return { compressCount: compress.count, compressBytes: compress.bytes, expireCount: expire.count, expireBytes: expire.bytes };
  } finally {
    database.close();
  }
}

async function encodeHistoryJpeg(source: string, requestedTargetBytes: number): Promise<Buffer> {
  let { data, info } = await sharp(source)
    .resize(1920, 1920, { fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let width = info.width;
  let height = info.height;
  const targetBytes = Math.max(80 * 1024, requestedTargetBytes);
  let fallback: Buffer = Buffer.alloc(0);

  for (let round = 0; round < 4; round++) {
    let low = 34;
    let high = 84;
    let best: Buffer | undefined;
    while (low <= high) {
      const quality = low + Math.floor((high - low) / 2);
      const bytes = await sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
      if (bytes.length <= targetBytes) {
        best = bytes;
        low = quality + 1;
      } else {
        fallback = bytes;
        high = quality - 1;
      }
    }
    if (best) return best;
    if (Math.max(width, height) <= 800 || !fallback.length) return fallback;
    const ratio = Math.min(0.88, Math.max(0.55, Math.sqrt(targetBytes / fallback.length) * 0.92));
    const nextWidth = Math.min(Math.max(1, width - 1), Math.max(1, Math.round(width * ratio)));
    const nextHeight = Math.min(Math.max(1, height - 1), Math.max(1, Math.round(height * ratio)));
    const resized = await sharp(data, { raw: { width, height, channels: 3 } })
      .resize(nextWidth, nextHeight, { fit: "inside", kernel: "lanczos3" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    data = resized.data;
    width = resized.info.width;
    height = resized.info.height;
  }
  return fallback;
}

function cleanupEmptySegments(database: Database): void {
  database.exec(`DELETE FROM segment_results WHERE segment_id IN
    (SELECT id FROM segments s WHERE NOT EXISTS
      (SELECT 1 FROM segment_samples m WHERE m.segment_id = s.id))`);
  database.exec(`DELETE FROM segments WHERE NOT EXISTS
    (SELECT 1 FROM segment_samples m WHERE m.segment_id = segments.id)`);
}

function deleteFrameRecord(database: Database, id: number): number {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM segment_samples WHERE screenshot_id = ?").run(id);
    const deleted = database.prepare("DELETE FROM screenshots WHERE id = ?").run(id);
    cleanupEmptySegments(database);
    database.exec("COMMIT");
    return Number(deleted.changes);
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

async function runHistoryMaintenance(settings: HistorySettings): Promise<HistoryResult> {
  const directory = dataDir();
  const database = openDatabase();
  const now = Date.now();
  const result: HistoryResult = { compressedCount: 0, deletedCount: 0, bytesFreed: 0, failedCount: 0, finishedAt: now };
  const starFilter = historyStarFilter(settings.keepStarred);
  try {
    if (settings.expireAfterDays > 0) {
      const expired = database.prepare(
        `SELECT id, file_path, file_size FROM screenshots WHERE captured_at < ?${starFilter}`,
      ).all(historyCutoff(settings.expireAfterDays, now)) as unknown as FrameFile[];
      for (const frame of expired) {
        const source = path.join(directory, frame.file_path);
        const actualSize = fileSize(source, frame.file_size);
        let removed: boolean;
        try {
          removed = removeFile(source);
        } catch {
          result.failedCount++;
          continue;
        }
        result.deletedCount += deleteFrameRecord(database, frame.id);
        if (removed) result.bytesFreed += actualSize;
        purgeFrameThumbnails(frame.id);
      }
    }

    if (settings.compressAfterDays > 0) {
      const expirationFilter = settings.expireAfterDays > 0 ? " AND captured_at >= ?" : "";
      const parameters = [historyCutoff(settings.compressAfterDays, now)];
      if (settings.expireAfterDays > 0) parameters.push(historyCutoff(settings.expireAfterDays, now));
      const candidates = database.prepare(
        `SELECT id, file_path, file_size FROM screenshots
         WHERE captured_at < ?${expirationFilter} AND history_compressed = 0${starFilter} ORDER BY captured_at`,
      ).all(...parameters) as unknown as FrameFile[];
      for (const frame of candidates) {
        const source = path.join(directory, frame.file_path);
        const oldSize = fileSize(source, frame.file_size);
        let encoded: Buffer;
        try {
          encoded = await encodeHistoryJpeg(source, Math.min(1000, Math.max(80, settings.compressTargetKb)) * 1024);
        } catch {
          result.failedCount++;
          continue;
        }
        if (encoded.length + 4096 >= oldSize) {
          database.prepare("UPDATE screenshots SET history_compressed = 1 WHERE id = ?").run(frame.id);
          continue;
        }

        const relative = path.parse(frame.file_path);
        const targetRelative = path.join(relative.dir, `${relative.name || "frame"}.history.jpg`);
        const target = path.join(directory, targetRelative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
          writeAtomic(target, encoded);
        } catch (error) {
          result.failedCount++;
          console.error(`history compression write failed for ${frame.id}:`, error);
          continue;
        }
        try {
          database.prepare(
            "UPDATE screenshots SET file_path = ?, file_size = ?, history_compressed = 1 WHERE id = ?",
          ).run(targetRelative, encoded.length, frame.id);
        } catch (error) {
          result.failedCount++;
          removeQuietly(target);
          console.error(`history compression db update failed for ${frame.id}:`, error);
          continue;
        }
        if (source !== target) removeQuietly(source);
        purgeFrameThumbnails(frame.id);
        result.compressedCount++;
        result.bytesFreed += oldSize - encoded.length;
      }
    }

    result.finishedAt = Date.now();
    persistHistorySettings({ ...settings, lastRunAt: result.finishedAt });
    return result;
  } finally {
    database.close();
  }
}

function queueHistoryMaintenance(settings: HistorySettings): Promise<HistoryResult> {
  const task = maintenanceQueue.then(() => runHistoryMaintenance({ ...settings }));
  maintenanceQueue = task.then(() => undefined, () => undefined);
  return task;
}

function deleteAppFrames(appId: string): number {
  const directory = dataDir();
  const database = openDatabase();
  try {
    const files = database.prepare(
      "SELECT id, file_path, file_size FROM screenshots WHERE app_id = ?",
    ).all(appId) as unknown as FrameFile[];
    let deleted = 0;
    for (const frame of files) {
      removeFile(path.join(directory, frame.file_path));
      deleted += deleteFrameRecord(database, frame.id);
      purgeFrameThumbnails(frame.id);
    }
    return deleted;
  } finally {
    database.close();
  }
}

export const mediaCommands: Record<string, (args: any) => any> = {
  frame_image_base64: async ({ id, maxDim }) => fs.readFileSync(await ensureFrameThumbnail(id, maxDim)).toString("base64"),
  frame_thumbnail_path: ({ id, maxDim }) => ensureFrameThumbnail(id, maxDim),
  save_generated_image: ({ base64Data, mediaType }) => saveGeneratedImage(base64Data, mediaType),
  list_generated_images: ({ offset, limit } = {}) => listGeneratedImages(offset ?? 0, limit ?? 60),
  delete_generated_image: ({ path: filePath }) => deleteGeneratedImage(filePath),
  history_maintenance_preview: ({ settings }) => historyMaintenancePreview(settings),
  run_history_maintenance: ({ settings }) => queueHistoryMaintenance(settings),
  run_history_maintenance_if_due: () => {
    const settings = getHistorySettings();
    const due = settings.autoMaintenance
      && (settings.compressAfterDays > 0 || settings.expireAfterDays > 0)
      && (settings.lastRunAt == null || Date.now() - settings.lastRunAt >= 86_400_000);
    return due ? queueHistoryMaintenance(settings) : null;
  },
  delete_app_frames: ({ appId }) => deleteAppFrames(appId),
};
