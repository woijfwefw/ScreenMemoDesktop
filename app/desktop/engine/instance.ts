/**
 * 采集引擎的单实例锁与 pid 文件（从 main.ts 拆出来，方便单独测试；main.ts 一导入就会开始采集）。
 */
import { mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function filePid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/** 拿到锁返回释放函数；已有引擎在跑返回 undefined。pid 参数只给测试用。 */
export function acquireInstance(directory: string, pid = process.pid): (() => void) | undefined {
  const pidPath = join(directory, "engine.pid");
  const previous = filePid(pidPath);
  if (previous !== undefined && processAlive(previous)) return undefined;
  const lockPath = join(directory, "engine.lock");
  const ownerPath = join(lockPath, "pid");
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = filePid(ownerPath);
    if (owner === undefined || processAlive(owner)) return undefined;
    try {
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
      mkdirSync(lockPath);
    } catch (cleanupError) {
      if (["EEXIST", "ENOENT", "ENOTEMPTY"].includes((cleanupError as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw cleanupError;
    }
  }
  try {
    // 写着本进程 pid 的停止请求要留着：界面在本引擎还没写 engine.pid 时就退出了，会按子进程 pid 先写下它，
    // 主循环第一次检查就会照办；其余的都是过期文件
    const stopPath = join(directory, "engine.stop");
    if (filePid(stopPath) !== pid) {
      try { unlinkSync(stopPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    writeFileSync(ownerPath, String(pid));
    writeFileSync(pidPath, String(pid));
  } catch (error) {
    if (filePid(ownerPath) === pid) unlinkSync(ownerPath);
    rmdirSync(lockPath);
    throw error;
  }
  return () => {
    if (filePid(pidPath) === pid) unlinkSync(pidPath);
    if (filePid(ownerPath) === pid) {
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
    }
  };
}
