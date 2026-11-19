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
 */
import { readdir, stat } from "node:fs/promises";
import { statfs } from "node:fs/promises";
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
const SKIP_DIRS = new Set(["screenshots"]);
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

/** 缓存 + 同一时刻只扫一遍。now 只给测试用 */
export function createFootprintService(getRoot: () => string, now: () => number = Date.now) {
  let cache: { root: string; result: Omit<StorageFootprintResult, "disk"> } | null = null;
  let inflight: { root: string; promise: Promise<Omit<StorageFootprintResult, "disk">> } | null = null;

  async function footprint(args: { refresh?: boolean } = {}): Promise<StorageFootprintResult> {
    const root = getRoot();
    const disk = diskOf(root); // 磁盘剩余每次都现量（很便宜，变化也快）
    let scanned: Omit<StorageFootprintResult, "disk">;
    if (!args.refresh && cache && cache.root === root && now() - cache.result.scannedAt < TTL_MS) {
      scanned = cache.result;
    } else if (!args.refresh && inflight && inflight.root === root) {
      scanned = await inflight.promise;
    } else {
      const promise = scanFootprint(root).then((fp) => ({ dataDir: root, footprint: fp, scannedAt: now() }));
      inflight = { root, promise };
      try {
        scanned = await promise;
        cache = { root, result: scanned };
      } finally {
        if (inflight?.promise === promise) inflight = null;
      }
    }
    return { ...scanned, disk: await disk };
  }

  return { footprint };
}
