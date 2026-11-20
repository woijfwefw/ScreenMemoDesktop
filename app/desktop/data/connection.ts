import { statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";

/**
 * 数据 worker 的常驻数据库连接。
 *
 * 原来每条命令都 openDatabase()：开库 + 在 BEGIN IMMEDIATE 里跑一遍迁移，每次约 10.8 ms，而且要拿一次写锁，
 * 和引擎写帧抢锁（只读的 home_stats / day_frames 也一样）。数据 worker 起来时调 enableSharedConnection()，
 * 之后经 withDatabase 的命令（queries / segments / aiFrames / storage 的全部，media 里同步、短小的几条）都复用这一条连接，
 * 只在第一次开库时迁移一次。会 await / yieldTurn 的长任务和分批删的命令仍各自 openDatabase()（见 data-worker.ts）。
 *
 * 没打开常驻（测试直接调命令、主进程里调）时跟原来一样：每次开库、用完就关，测试结束删临时目录不会被占着的库文件挡住。
 *
 * 换库 / 删库：
 * - 连接按库文件的完整路径记：SCREENMEMO_DATA_DIR 换了（测试里会换）就关掉旧的、开新库。
 * - 每条命令前看一眼库文件还是不是开的那个（dev + ino）：文件被删了或换成了别的文件就重开，不会对着已经删掉的旧文件读写。
 * - 连接层面的错误（磁盘 I/O、库损坏、文件被挪走）后丢掉这条连接，下一条命令重开。
 * - 存储页的清理 / 删除命令（删应用的帧、历史维护、删浏览器记录、删数据库备份、清缩略图）都只删行或别的文件，
 *   不删也不替换 screenmemo.db 本身；它们在自己的连接里改，WAL 下这条连接下一次读就能看到，不用关。
 *   以后真要加删库 / 换库 / 恢复备份的命令，执行前调 closeSharedConnection()。
 *
 * 用这条连接的命令必须是同步的（拿到连接、用完、返回之间不能 await），不能把事务留在连接上（见 withDatabase），
 * 用 .iterate() 要用 for…of 读完或 break（手动 next() 读一半不收尾，语句会一直占着读快照，之后的查询都看不到新写的帧）。
 */

type Shared = { path: string; db: DatabaseSync; identity: string | null };

let enabled = false;
let shared: Shared | null = null;
/** withDatabase 嵌套的层数：只在最外层收尾，免得里层把外层开着的事务回滚掉 */
let depth = 0;

/** 打开 / 关掉常驻连接（数据 worker 启动时打开；关掉时顺带关现有的连接） */
export function enableSharedConnection(on = true): void {
  enabled = on;
  if (!on) closeSharedConnection();
}

/** 关掉常驻连接（下一条命令会重开）。删库、换库、恢复备份之前调 */
export function closeSharedConnection(): void {
  const current = shared;
  shared = null;
  if (!current) return;
  try {
    if (current.db.isOpen && current.db.isTransaction) current.db.exec("ROLLBACK");
  } catch {
    /* 回滚失败也照样关 */
  }
  try {
    if (current.db.isOpen) current.db.close();
  } catch {
    /* 已经坏掉的连接关不掉就算了 */
  }
}

/** 库文件的身份：被删掉重建、被别的文件替换后会变（拿不到就是 null） */
function fileIdentity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

function sharedDatabase(): DatabaseSync {
  const path = join(dataDir(), "screenmemo.db");
  if (shared && shared.path === path && shared.db.isOpen) {
    const identity = fileIdentity(path);
    if (identity !== null && identity === shared.identity) return shared.db;
  }
  closeSharedConnection();
  const db = openDatabase(path);
  shared = { path, db, identity: fileIdentity(path) };
  return db;
}

/**
 * SQLite 结果码里说明连接本身不能再用的那些：I/O 错误、库损坏、打不开、不是数据库、库文件被挪走。
 * 命令把原始错误换成给用户看的说法（「时间段不存在」）时把原始错误放在 cause 里，这里顺着 cause 找（最多几层）。
 */
function connectionBroken(error: unknown): boolean {
  let current: unknown = error;
  for (let hop = 0; hop < 4 && current !== null && typeof current === "object"; hop += 1) {
    const code = (current as { errcode?: unknown }).errcode;
    if (typeof code === "number") {
      const primary = code & 0xff;
      return primary === 10 || primary === 11 || primary === 14 || primary === 26 || code === 1032;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** 拿一条连接跑 action：开了常驻就用常驻连接，否则开一个用完就关 */
export function withDatabase<T>(action: (db: DatabaseSync) => T): T {
  if (!enabled) {
    const db = openDatabase();
    try {
      return action(db);
    } finally {
      db.close();
    }
  }
  const db = depth > 0 && shared ? shared.db : sharedDatabase();
  depth += 1;
  try {
    return action(db);
  } catch (error) {
    if (connectionBroken(error)) closeSharedConnection();
    throw error;
  } finally {
    depth -= 1;
    // 命令不许把事务留在常驻连接上：留着会一直占着旧快照（看不到引擎新写的帧），BEGIN IMMEDIATE 的还占着写锁
    if (depth === 0 && shared?.db === db && db.isOpen && db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        closeSharedConnection();
      }
    }
  }
}

/** 测试用：常驻连接现在对着哪个库（没开就是 null） */
export function sharedConnectionPath(): string | null {
  return shared?.path ?? null;
}
