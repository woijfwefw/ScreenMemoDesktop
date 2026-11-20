import * as fs from "node:fs";
import * as path from "node:path";
import { browserFamilyOf, LOOKBACK_MS } from "../shared/browser-align.js";
import { addCleanFrameRanges, idRuns, openDatabase } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";
import { nativeModule } from "../shared/runtime.js";
import { getHistorySettings, persistHistoryLastRun, persistHistorySettings } from "../settings.js";
import { browserEventScope } from "./queries.js";
import { withDatabase } from "./connection.js";
import {
  browserFrameExclusionCount, clearBrowserFrameExclusions, deleteBrowserEventsKeepingExclusions, deleteInBatchesAsync,
  framesPossiblyExcluded, possiblyExcludedRulesKey, type FrameScope,
} from "./segments.js";
import { yieldTurn } from "./dispatch.js";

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
  /** 一起过期删掉的浏览器记录（browser_events）条数 */
  browserEventsDeleted: number;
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

/** 正在用的 ThumbIndex：删除、压缩在两批之间让排着的命令先跑（dispatch.ts），这期间新写的缩略图要记进去 */
const openThumbIndexes = new Set<ThumbIndex>();

/**
 * thumb-cache 里的缩略图（`<帧 id>_<边长>.jpg`）按帧 id 分组：一次删 / 压缩很多帧时目录只读一遍，第一次用到时读
 * （以前每帧 readdir 一遍整个目录，目录从不清理，几千个文件时每帧要好几毫秒）。
 * 删除、压缩会在两批之间让别的命令先跑，这期间新生成的缩略图由 ensureFrameThumbnail 调 note() 记进来，
 * 不然删掉的帧会留下读目录之后才生成的缩略图。用完 close()。
 */
class ThumbIndex {
  private readonly directory = path.join(dataDir(), "thumb-cache");
  private byId: Map<number, string[]> | null = null;

  constructor() {
    openThumbIndexes.add(this);
  }

  purge(id: number): void {
    if (!this.byId) this.byId = this.read();
    const names = this.byId.get(id);
    if (!names) return;
    this.byId.delete(id);
    for (const name of names) removeQuietly(path.join(this.directory, name));
  }

  /** 读过目录之后新写的缩略图；还没读过的话读的时候自然在里面 */
  note(id: number, name: string): void {
    if (!this.byId) return;
    const list = this.byId.get(id);
    if (!list) this.byId.set(id, [name]);
    else if (!list.includes(name)) list.push(name);
  }

  close(): void {
    openThumbIndexes.delete(this);
  }

  private read(): Map<number, string[]> {
    const out = new Map<number, string[]>();
    let names: string[];
    try {
      names = fs.readdirSync(this.directory);
    } catch {
      return out;
    }
    for (const name of names) {
      const match = /^(\d+)_/.exec(name);
      if (!match) continue;
      const id = Number(match[1]);
      const list = out.get(id);
      if (list) list.push(name);
      else out.set(id, [name]);
    }
    return out;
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
    // 只有查路径这一小段碰库（同步，查完才 await 编码）：数据 worker 里走常驻连接，查看器 / 时间线拉缩略图不再每张开一次库
    source = withDatabase((database) => {
      const row = database.prepare("SELECT file_path FROM screenshots WHERE id = ?").get(id) as
        | { file_path: string }
        | undefined;
      if (!row) throw new Error("截图不存在");
      return path.join(dataDir(), row.file_path);
    });
  }

  const bytes = await sharp(source)
    .resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .jpeg({ quality: 72 })
    .toBuffer();
  writeAtomic(cached, bytes);
  for (const index of openThumbIndexes) index.note(id, path.basename(cached));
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
  return withDatabase((database) => {
    const now = Date.now();
    const starFilter = historyStarFilter(settings.keepStarred);
    let compress = { count: 0, bytes: 0 };
    let expire = { count: 0, bytes: 0 };
    let expireBrowserCount = 0;
    /** 过期线以外、因为「始终保留收藏」留下来的帧（和执行时同一条毫秒级的截止线） */
    let expireStarredKept = 0;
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
      expireBrowserCount = Number(database.prepare("SELECT count(*) AS count FROM browser_events WHERE ts < ?")
        .get(historyCutoff(settings.expireAfterDays, now))!.count);
      if (settings.keepStarred) {
        expireStarredKept = Number(database.prepare("SELECT count(*) AS count FROM screenshots WHERE captured_at < ? AND starred = 1")
          .get(historyCutoff(settings.expireAfterDays, now))!.count);
      }
    }
    return {
      compressCount: compress.count,
      compressBytes: compress.bytes,
      expireCount: expire.count,
      expireBytes: expire.bytes,
      expireBrowserCount,
      expireStarredKept,
    };
  });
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

/** 没有样本的动态事件连同结果一起删（一次删除收尾时扫一遍；别的路径留下的空段也在这里清掉） */
function cleanupEmptySegments(database: Database): void {
  database.exec(`DELETE FROM segment_results WHERE segment_id IN
    (SELECT id FROM segments s WHERE NOT EXISTS
      (SELECT 1 FROM segment_samples m WHERE m.segment_id = s.id))`);
  database.exec(`DELETE FROM segments WHERE NOT EXISTS
    (SELECT 1 FROM segment_samples m WHERE m.segment_id = segments.id)`);
}

function rollbackQuietly(database: Database): void {
  try {
    database.exec("ROLLBACK");
  } catch {
    // 保留原始错误
  }
}

/**
 * 删一批帧：文件（removeFileOf，返回 false 的帧这次不删记录：历史过期时文件删不掉就跳过）、缩略图、记录
 * （样本、删记录前留下的记号、截图行），删空了的动态事件连同结果一起删。
 * 删的那一刻能确认不是排除网站的帧记进 deleted_clean_frames（按 id 区间）：不是浏览器的帧，以及 framesPossiblyExcluded 之外的
 * 浏览器帧（对不上任何网页、对上的网页按当时的规则不算排除、没有记号、不是刚截的）。AI 对话筛动态摘要、历史重放时据此把这些帧
 * 当干净的，不因为删了截图就扣下留下来的摘要（desktop/data/aiFrames.ts）。和段无关：不是样本的帧也记。
 * scope 是这批帧的范围（只引用 screenshots 的列），删之前按它判断；每一批删之前也按它再筛一遍：两批之间别的命令跑过
 * （dispatch.ts），比如用户刚收藏了一张要过期的帧，就不删它。
 * 两批之间改过的东西，「确认干净」也要认，按每帧真正删掉那一刻算，不按删除开始那一刻（复审 data-refix#2、integration#2）：
 *   - 排除规则（possiblyExcludedRulesKey）：每批删之前比一次，变了就按新规则对还没删的帧重算 framesPossiblyExcluded，
 *     并进 unsure。只会多、不会少：中途把网站移出清单，开始时扣下的帧照样扣下。规则没变不重算（删几十万帧时每批重算太慢）；
 *   - 记号：中途删网页记录会给还没删到的帧留下记号（deleteBrowserEventsKeepingExclusions）。每批在事务里、删记号之前查这一批
 *     带记号的浏览器帧，并进 unsure，不然记号连帧一起删掉，这帧还被记成干净。
 * 每批只碰这批帧自己的行（segment_samples 按 screenshot_id 有索引，删截图行的外键检查也走它）和它们所在的段，
 * 一批一个短事务；批大小按耗时调、隔一会儿让出写锁和数据 worker（deleteInBatchesAsync），引擎、宿主照常写库，
 * 时间线、动态页的命令不用等整个删除跑完。带 OCR 全文的帧主要花在 FTS5 trigram 索引上（screenshots_ad 触发器
 * 逐个三字组删，每帧 1 ms 多），几十万帧要好几分钟。返回删掉的帧数。
 */
async function deleteFrames(
  database: Database,
  frames: readonly FrameFile[],
  scope: FrameScope,
  removeFileOf: (frame: FrameFile) => boolean,
  thumbs: ThumbIndex,
): Promise<number> {
  if (frames.length === 0) return 0;
  // 先读规则再算：读完到算完之间规则又变了，下一批会再算一次（多算一次没关系；反过来会漏掉新规则）
  let rules = possiblyExcludedRulesKey();
  const unsure = framesPossiblyExcluded(database, scope);
  const sorted = [...frames].sort((a, b) => a.id - b.id);
  const stillInScope = database.prepare(
    `SELECT id FROM screenshots WHERE id IN (SELECT value FROM json_each(?)) AND (${scope.sql})`,
  );
  const markedFrames = database.prepare(`SELECT s.id, s.app_id FROM browser_frame_exclusions e
    JOIN screenshots s ON s.id = e.screenshot_id WHERE e.screenshot_id IN (SELECT value FROM json_each(?))`);
  const removeSamples = database.prepare(
    "DELETE FROM segment_samples WHERE screenshot_id IN (SELECT value FROM json_each(?)) RETURNING segment_id",
  );
  const removeMarks = database.prepare("DELETE FROM browser_frame_exclusions WHERE screenshot_id IN (SELECT value FROM json_each(?))");
  const removeFrames = database.prepare("DELETE FROM screenshots WHERE id IN (SELECT value FROM json_each(?)) RETURNING id");
  const removeResults = database.prepare(`DELETE FROM segment_results WHERE segment_id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM segment_samples m WHERE m.segment_id = segment_results.segment_id)`);
  const removeSegments = database.prepare(`DELETE FROM segments WHERE id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM segment_samples m WHERE m.segment_id = segments.id)`);
  const deleted = await deleteInBatchesAsync(sorted.length, (start, end) => {
    const batch = sorted.slice(start, end);
    const current = new Set(stillInScope.all(JSON.stringify(batch.map((frame) => frame.id)), ...scope.params)
      .map((row) => Number(row.id)));
    const ids: number[] = [];
    for (const frame of batch) if (current.has(frame.id) && removeFileOf(frame)) ids.push(frame.id);
    if (ids.length === 0) return 0;
    const latest = possiblyExcludedRulesKey();
    if (latest !== rules) {
      // 两批之间改了排除规则：还没删的帧（id 升序删，就是这一批起往后的）按新规则再算
      rules = latest;
      for (const id of framesPossiblyExcluded(database, { sql: `(${scope.sql}) AND id >= ?`, params: [...scope.params, ids[0]] })) {
        unsure.add(id);
      }
    }
    const list = JSON.stringify(ids);
    let gone: number[];
    database.exec("BEGIN IMMEDIATE");
    try {
      // 删的那一刻带着记号的（两批之间删网页记录时留下的）不算干净：记号马上就跟着帧删了
      for (const row of markedFrames.all(list)) if (browserFamilyOf(row.app_id as string | null)) unsure.add(Number(row.id));
      const segments = [...new Set(removeSamples.all(list).map((row) => Number(row.segment_id)))];
      removeMarks.run(list);
      gone = removeFrames.all(list).map((row) => Number(row.id));
      addCleanFrameRanges(database, idRuns(gone.filter((id) => !unsure.has(id))));
      if (segments.length > 0) {
        const touched = JSON.stringify(segments);
        removeResults.run(touched);
        removeSegments.run(touched);
      }
      database.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(database);
      throw error;
    }
    for (const id of gone) thumbs.purge(id);
    return gone.length;
  });
  cleanupEmptySegments(database);
  return deleted;
}

/**
 * 删掉 [from, to) 这段时间的帧时一起删的浏览器记录：ts ∈ [from − LOOKBACK_MS, to)。
 * 往前多删 LOOKBACK_MS，是因为这段帧的网页状态是从这么早的事件重放出来的（见 browser-align.ts）。
 * from 为 null = 从最早开始（历史过期）。先删帧再调它：留下来的帧（收藏的、范围外的）里对上排除网站的会先记下
 * （deleteBrowserEventsKeepingExclusions）；删掉的时间段记下来，动态抽屉不把留下的帧说成「扩展未连接」。返回删掉的条数。
 */
export function deleteBrowserEventsForFrames(database: Database, from: number | null, to: number): number {
  return deleteBrowserEventsKeepingExclusions(database, from === null
    ? { sql: "ts < ?", params: [to] }
    : { sql: "ts >= ? AND ts < ?", params: [from - LOOKBACK_MS, to] }, { recordCleared: true });
}

/**
 * 清除浏览器记录：{from, to}（按 ts，含两端）| {domain}（含子域名）| {all: true}。截图不受影响；
 * 截图里对上排除网站的，删了记录也照样不发给 AI（deleteBrowserEventsKeepingExclusions）。
 * 按时间 / 全部清除时记下清除的时间段（动态抽屉对这段时间的段不说「扩展未连接」）；按网站删不记，那段时间别的网页记录还在。
 */
function deleteBrowserEvents(args: any): { deleted: number } {
  const scope = browserEventScope(args);
  if (!scope) throw new Error("没有指定要删除的浏览器记录范围");
  const byDomain = args?.all !== true && args?.domain !== undefined && args?.domain !== null;
  // 不走常驻连接：分批删、批与批之间停下来让锁，中间自己开 BEGIN IMMEDIATE 的短事务，一跑可能好几秒；低频（用户确认后才调），
  // 省一次开库没意义。只删行、不动库文件，删完常驻连接下一次读就看得到（WAL），不用关
  const database = openDatabase();
  try {
    return { deleted: deleteBrowserEventsKeepingExclusions(database, scope, { recordCleared: !byDomain }) };
  } finally {
    database.close();
  }
}

/**
 * 删网页记录时记下的「对上排除网站的截图」（browser_frame_exclusions）：
 *   browser_frame_exclusions_stats → { count }   设置页显示有多少张
 *   browser_frame_exclusions_clear → { cleared }  全部清掉：这些截图之后只按剩下的记录和现在的规则判断，
 *                                                 对应的记录已经删了，多半认不出原来是哪个网站，会照常发给 AI。
 *                                                 只在用户明确确认后调；记号只能全清，不能按网站清（记号不带网站）。
 */
function browserFrameExclusionsStats(): { count: number } {
  return withDatabase((database) => ({ count: browserFrameExclusionCount(database) }));
}

function browserFrameExclusionsClear(): { cleared: number } {
  // 不走常驻连接：分批删（deleteInBatches，批间停顿让锁），用户确认后才调，同 deleteBrowserEvents
  const database = openDatabase();
  try {
    return { cleared: clearBrowserFrameExclusions(database) };
  } finally {
    database.close();
  }
}

async function runHistoryMaintenance(settings: HistorySettings): Promise<HistoryResult> {
  const directory = dataDir();
  // 自己的独立连接，不走常驻连接：一跑几分钟、中间 await（压缩）/ yieldTurn（让排着的命令先跑，它们用常驻连接），
  // 常驻连接要求命令同步（见 connection.ts）。只删行、改行、删截图文件，不动库文件本身，不用关常驻连接
  const database = openDatabase();
  const now = Date.now();
  const result: HistoryResult = {
    compressedCount: 0, deletedCount: 0, bytesFreed: 0, failedCount: 0, finishedAt: now, browserEventsDeleted: 0,
  };
  const starFilter = historyStarFilter(settings.keepStarred);
  const thumbs = new ThumbIndex();
  try {
    if (settings.expireAfterDays > 0) {
      const cutoff = historyCutoff(settings.expireAfterDays, now);
      const expired = database.prepare(
        `SELECT id, file_path, file_size FROM screenshots WHERE captured_at < ?${starFilter}`,
      ).all(cutoff) as unknown as FrameFile[];
      result.deletedCount += await deleteFrames(database, expired, { sql: `captured_at < ?${starFilter}`, params: [cutoff] }, (frame) => {
        const source = path.join(directory, frame.file_path);
        const actualSize = fileSize(source, frame.file_size);
        let removed: boolean;
        try {
          removed = removeFile(source);
        } catch {
          result.failedCount++;
          return false;
        }
        if (removed) result.bytesFreed += actualSize;
        return true;
      }, thumbs);
      // 浏览器记录的保留期限跟随历史过期：早于截止时间的一律删（收藏的帧不影响它）。
      // 放在删帧之后：只需要替留下来的帧（收藏的）记下排除网站
      result.browserEventsDeleted = deleteBrowserEventsForFrames(database, null, cutoff);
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
        // 压缩一帧要几十毫秒，几千帧就是几分钟：每压一帧之前让数据 worker 里排着的命令先跑（dispatch.ts）
        await yieldTurn();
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
        let updated: boolean;
        try {
          // 带上收藏条件：两帧之间别的命令跑过，用户可能刚收藏了这一帧（或者帧已经不在了），这时不换成压缩版
          updated = Number(database.prepare(
            `UPDATE screenshots SET file_path = ?, file_size = ?, history_compressed = 1 WHERE id = ?${starFilter}`,
          ).run(targetRelative, encoded.length, frame.id).changes) > 0;
        } catch (error) {
          result.failedCount++;
          if (source !== target) removeQuietly(target);
          console.error(`history compression db update failed for ${frame.id}:`, error);
          continue;
        }
        if (!updated) {
          if (source !== target) removeQuietly(target);
          continue;
        }
        if (source !== target) removeQuietly(source);
        thumbs.purge(frame.id);
        result.compressedCount++;
        result.bytesFreed += oldSize - encoded.length;
      }
    }

    result.finishedAt = Date.now();
    persistHistorySettings({ ...settings, lastRunAt: result.finishedAt });
    persistHistoryLastRun({ ...result, compressTargetKb: settings.compressTargetKb });
    return result;
  } finally {
    thumbs.close();
    database.close();
  }
}

function queueHistoryMaintenance(settings: HistorySettings): Promise<HistoryResult> {
  const task = maintenanceQueue.then(() => runHistoryMaintenance({ ...settings }));
  maintenanceQueue = task.then(() => undefined, () => undefined);
  return task;
}

/** 扩展认得出品牌的浏览器（browser-extension/background.js 的 detectBrowser）；别的 Chromium 系浏览器记成 'chromium' */
const BRANDED_BROWSERS = new Set(["chrome", "edge", "brave", "opera", "firefox"]);

/** 删某个浏览器应用的帧时要一起删的 browser_events.browser 取值 */
function browserNamesFor(appId: string): string[] {
  const family = browserFamilyOf(appId);
  if (!family) return [];
  return BRANDED_BROWSERS.has(family) ? [family] : [family, "chromium"];
}

/**
 * 删掉一个应用的全部帧，返回删掉的帧数。这个应用是浏览器时，同一种浏览器的浏览器记录随后一起删
 * （扩展认不出品牌、记成 chromium 的浏览器连 chromium 的记录一起删；Chrome / Edge 这类认得出的不动别人的记录）。
 * 先删帧再删记录：删帧时要按这些记录判断删掉的帧是不是排除的网站（deleteFrames）；别的应用的帧（同样记成 chromium 的
 * 其他浏览器）里对上排除网站的，删记录前先记下。
 */
async function deleteAppFrames(appId: string): Promise<number> {
  const directory = dataDir();
  // 自己的独立连接（同 runHistoryMaintenance）：分批删、批间 yieldTurn，不能占着常驻连接
  const database = openDatabase();
  const thumbs = new ThumbIndex();
  try {
    const files = database.prepare(
      "SELECT id, file_path, file_size FROM screenshots WHERE app_id = ?",
    ).all(appId) as unknown as FrameFile[];
    const deleted = await deleteFrames(database, files, { sql: "app_id = ?", params: [appId] }, (frame) => {
      removeFile(path.join(directory, frame.file_path));
      return true;
    }, thumbs);
    const names = browserNamesFor(appId);
    if (names.length > 0) {
      deleteBrowserEventsKeepingExclusions(database, { sql: `browser IN (${names.map(() => "?").join(",")})`, params: names });
    }
    return deleted;
  } finally {
    thumbs.close();
    database.close();
  }
}

/**
 * 一跑可能好几分钟的命令：数据 worker 里它们在两批之间让排着的普通命令先跑，别的长命令仍排在它们后面（dispatch.ts）
 */
export const mediaJobCommands: ReadonlySet<string> = new Set(["delete_app_frames", "run_history_maintenance", "run_history_maintenance_if_due"]);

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
  delete_browser_events: (args = {}) => deleteBrowserEvents(args),
  browser_frame_exclusions_stats: () => browserFrameExclusionsStats(),
  browser_frame_exclusions_clear: () => browserFrameExclusionsClear(),
};
