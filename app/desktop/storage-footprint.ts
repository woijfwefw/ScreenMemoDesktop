/**
 * 存储页：数据目录里除截图以外的东西各占多少 + 数据目录所在磁盘的容量（storage_footprint，主进程）。
 *
 * 截图的字节数以库为准（data/storage.ts 的 storage_overview 一起给，和按应用 / 按天的数字对得上），这里不扫 screenshots/。
 * 剩下的要扫目录：真实数据目录里 desktop-profile（Electron 的 HTTP / 代码缓存）一个就有近两万个小文件，同步扫要 4–6 秒。
 * 所以异步、限并发地扫，按数据目录缓存 10 分钟；同一时刻只扫一遍（并发的请求等同一个 Promise）。{ refresh: true } 强制重扫
 * （维护完、删完应用后界面会带上）。
 *
 * 分类（数据目录顶层的名字 → 类别）：
 *   screenmemo.db → database（含 OCR 全文和全文索引）；screenmemo.db-wal / -shm → databaseWal；
 *   screenmemo.db.*.bak → backups（升级前的数据库备份）；thumb-cache/ → thumbnails；models/ → models；
 *   desktop-profile/ 和老版本留在顶层的 GPU / 着色器缓存 → appCache；其他文件和目录（日志、状态文件、配置、技能……）→ other。
 *   tmp/ 不算：录制引擎截图的临时文件（tmp/capture/frame.raw，一帧原始像素，引擎读完即删、退出时整个目录删掉，见
 *   engine/raw-capture.ts），只在截图的一瞬间存在，算进 other 会让数字随录制开停、扫的时机来回跳。
 */
import { readdir, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Dirent } from "node:fs";

export type StorageFootprint = {
  database: number;
  databaseWal: number;
  thumbnails: number;
  backups: number;
  models: number;
  appCache: number;
  other: number;
};

export type StorageFootprintResult = {
  dataDir: string;
  /** 拿不到时 null：界面写「—」，不写 0（0 读起来像磁盘满了） */
  disk: { total: number; free: number } | null;
  footprint: StorageFootprint;
  scannedAt: number;
};

const DB_FILE = "screenmemo.db";
/** screenshots/ 以库为准（见上）；tmp/ 是录制引擎截图的临时文件 */
const SKIP_DIRS = new Set(["screenshots", "tmp"]);
const APP_CACHE_DIRS = new Set(["desktop-profile", "GPUPersistentCache", "GrShaderCache", "ShaderCache", "Code Cache", "Cache", "DawnCache"]);
const DIR_KIND: Record<string, keyof StorageFootprint> = { "thumb-cache": "thumbnails", models: "models" };
const isBackup = (name: string) => name.startsWith(`${DB_FILE}.`) && /\.(bak|backup)$/i.test(name);
const TTL_MS = 10 * 60_000;
const CONCURRENCY = 48;

/** 一批路径限并发地 stat，返回字节合计（文件扫的时候被删了就不算） */
async function sizeOfFiles(paths: string[]): Promise<number> {
  let total = 0;
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const path = paths[next++];
      try {
        // 先 await 再加：写成 total += await … 会在 await 之前就读出 total，并发的几路互相覆盖
        const size = (await stat(path)).size;
        total += size;
      } catch {
        // 缓存轮换、缩略图清理：扫的时候没了
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker));
  return total;
}

/** 目录（含子目录）里所有文件的字节数；目录不存在 / 读不了是 0；符号链接不跟 */
export async function directoryBytes(path: string): Promise<number> {
  const files: string[] = [];
  const stack = [path];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return sizeOfFiles(files);
}

export async function scanFootprint(root: string): Promise<StorageFootprint> {
  const footprint: StorageFootprint = { database: 0, databaseWal: 0, thumbnails: 0, backups: 0, models: 0, appCache: 0, other: 0 };
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return footprint;
  }
  await Promise.all(entries.map(async (entry) => {
    const name = entry.name;
    const full = join(root, name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(name)) return;
      const kind = DIR_KIND[name] ?? (APP_CACHE_DIRS.has(name) ? "appCache" : "other");
      const size = await directoryBytes(full);
      footprint[kind] += size;
      return;
    }
    if (!entry.isFile()) return;
    const size = await sizeOfFiles([full]);
    if (name === DB_FILE) footprint.database += size;
    else if (name === `${DB_FILE}-wal` || name === `${DB_FILE}-shm`) footprint.databaseWal += size;
    else if (isBackup(name)) footprint.backups += size;
    else footprint.other += size;
  }));
  return footprint;
}

export async function diskOf(root: string): Promise<{ total: number; free: number } | null> {
  try {
    const s = await statfs(root);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return total > 0 ? { total, free: Math.min(free, total) } : null;
  } catch {
    return null;
  }
}

export type BackupFile = { name: string; bytes: number; modifiedAt: number };

/** 数据目录顶层的数据库备份（升级前留的 screenmemo.db.*.bak），旧 → 新 */
export async function listBackups(root: string): Promise<BackupFile[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: BackupFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isBackup(entry.name)) continue;
    try {
      const s = await stat(join(root, entry.name));
      out.push({ name: entry.name, bytes: s.size, modifiedAt: Math.round(s.mtimeMs) });
    } catch {
      // 刚被删掉
    }
  }
  return out.sort((a, b) => a.modifiedAt - b.modifiedAt || (a.name < b.name ? -1 : 1));
}

/**
 * 删数据库备份。names 给了只删这几个（必须是 listBackups 列出来的名字：渲染进程传来的名字只当筛选条件，
 * 真正删的路径都来自目录列表，拼不出数据目录以外的路径，也删不到正在用的 screenmemo.db）。
 */
export async function deleteBackups(root: string, names?: readonly string[]): Promise<{ deleted: number; bytesFreed: number; failed: string[] }> {
  const wanted = names ? new Set(names) : null;
  let deleted = 0;
  let bytesFreed = 0;
  const failed: string[] = [];
  for (const backup of await listBackups(root)) {
    if (wanted && !wanted.has(backup.name)) continue;
    try {
      await rm(join(root, backup.name));
      deleted += 1;
      bytesFreed += backup.bytes;
    } catch {
      failed.push(backup.name);
    }
  }
  return { deleted, bytesFreed, failed };
}

/**
 * 清空一个缓存目录里的文件（缩略图缓存：按需重新生成，删了不影响任何记录）。目录本身留着。
 * 删不掉的（正被读着）跳过，算进 failed。返回实际腾出的字节。
 */
export async function clearDirectory(path: string): Promise<{ deleted: number; bytesFreed: number; failed: number }> {
  let deleted = 0;
  let bytesFreed = 0;
  let failed = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return { deleted, bytesFreed, failed };
  }
  for (const entry of entries) {
    const full = join(path, entry.name);
    try {
      const size = entry.isDirectory() ? await directoryBytes(full) : (await stat(full)).size;
      await rm(full, { recursive: true, force: false });
      deleted += 1;
      bytesFreed += size;
    } catch {
      failed += 1;
    }
  }
  return { deleted, bytesFreed, failed };
}

/** 缓存 + 同一时刻只扫一遍。now 只给测试用 */
export function createFootprintService(getRoot: () => string, now: () => number = Date.now) {
  let cache: { root: string; result: Omit<StorageFootprintResult, "disk"> } | null = null;
  let inflight: { root: string; promise: Promise<Omit<StorageFootprintResult, "disk">> } | null = null;
  /** invalidate() 之后，之前开始的扫描结果不再写进缓存（扫的时候东西刚被删，结果是旧的） */
  let generation = 0;

  async function footprint(args: { refresh?: boolean } = {}): Promise<StorageFootprintResult & { backupFiles: BackupFile[] }> {
    const root = getRoot();
    const disk = diskOf(root); // 磁盘剩余每次都现量（很便宜，变化也快）
    const backupFiles = listBackups(root); // 几个文件，现列
    let scanned: Omit<StorageFootprintResult, "disk">;
    if (!args.refresh && cache && cache.root === root && now() - cache.result.scannedAt < TTL_MS) {
      scanned = cache.result;
    } else if (!args.refresh && inflight && inflight.root === root) {
      scanned = await inflight.promise;
    } else {
      const promise = scanFootprint(root).then((fp) => ({ dataDir: root, footprint: fp, scannedAt: now() }));
      const started = generation;
      inflight = { root, promise };
      try {
        scanned = await promise;
        if (started === generation) cache = { root, result: scanned };
      } finally {
        if (inflight?.promise === promise) inflight = null;
      }
    }
    return { ...scanned, disk: await disk, backupFiles: await backupFiles };
  }

  /** 删了东西之后：下一次 footprint 重扫 */
  function invalidate(): void {
    generation += 1;
    cache = null;
    inflight = null;
  }

  return { footprint, invalidate };
}
