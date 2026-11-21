/**
 * storage_footprint：数据目录里截图以外的东西各占多少 + 磁盘容量（主进程）。临时目录，不碰真实数据目录。
 * 核对：分类规则（数据库 / WAL / 备份 / 缩略图 / 模型 / 应用缓存 / 其他，screenshots/ 和 tmp/ 不扫）、深层子目录、
 * 并发 stat 合计不丢（以前写成 total += await … 会互相覆盖）、缓存 10 分钟 / refresh 重扫 / 同时只扫一遍、目录不存在。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearDirectory, createFootprintService, deleteBackups, directoryBytes, listBackups, scanFootprint } from "./storage-footprint.js";

let root = "";
const put = (rel: string, bytes: number) => {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes));
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sm-footprint-test-"));
  put("screenmemo.db", 4096);
  put("screenmemo.db-wal", 300);
  put("screenmemo.db-shm", 32);
  put("screenmemo.db.before-schema17.bak", 2000);
  put("screenmemo.db.before-schema18.bak", 3000);
  put("screenshots/2026/11/19/a.webp", 99_999); // 不扫：截图以库为准
  for (let i = 0; i < 200; i++) put(`thumb-cache/${i}_480.jpg`, 10); // 并发 stat：200 个文件合计不能丢
  put("models/ocr/det.onnx", 500);
  put("desktop-profile/Cache/Cache_Data/data_0", 800);
  put("desktop-profile/Code Cache/js/index", 70);
  put("GPUPersistentCache/data", 5);
  put("engine.log", 30);
  put("skills/x/SKILL.md", 9);
  put("tmp/capture/frame.raw", 3840 * 2160 * 4); // 不扫：录制引擎截图的临时文件，读完即删，只在截图的一瞬间存在
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("storage_footprint", () => {
  it("按数据目录顶层的名字分类；screenshots/、tmp/（引擎截图的临时文件）不扫", async () => {
    expect(await scanFootprint(root)).toEqual({
      database: 4096,
      databaseWal: 332,
      thumbnails: 2000,
      backups: 5000,
      models: 500,
      appCache: 875,
      other: 39,
    });
  });

  it("directoryBytes 递归；目录不存在是 0", async () => {
    expect(await directoryBytes(join(root, "desktop-profile"))).toBe(870);
    expect(await directoryBytes(join(root, "nope"))).toBe(0);
    expect(await scanFootprint(join(root, "nope"))).toEqual({
      database: 0, databaseWal: 0, thumbnails: 0, backups: 0, models: 0, appCache: 0, other: 0,
    });
  });

  it("带磁盘容量；缓存 10 分钟，refresh 重扫，同一时刻只扫一遍", async () => {
    let clock = 1_000;
    const service = createFootprintService(() => root, () => clock);
    const [a, b] = await Promise.all([service.footprint(), service.footprint()]);
    expect(a.dataDir).toBe(root);
    expect(a.scannedAt).toBe(1_000);
    expect(b.scannedAt).toBe(1_000);
    expect(a.disk).not.toBeNull();
    expect(a.disk!.total).toBeGreaterThan(0);
    expect(a.disk!.free).toBeLessThanOrEqual(a.disk!.total);

    put("thumb-cache/new.jpg", 1000);
    clock = 1_000 + 5 * 60_000;
    expect((await service.footprint()).footprint.thumbnails).toBe(2000); // 缓存里的
    expect((await service.footprint({ refresh: true })).footprint.thumbnails).toBe(3000);
    rmSync(join(root, "thumb-cache/new.jpg"));
    clock += 11 * 60_000;
    const expired = await service.footprint();
    expect(expired.footprint.thumbnails).toBe(2000);
    expect(expired.scannedAt).toBe(clock);
    // 删了东西：invalidate 之后不等过期就重扫
    clock += 1_000;
    service.invalidate();
    expect((await service.footprint()).scannedAt).toBe(clock);
  });

  it("invalidate 时正在扫的那一遍结果不进缓存", async () => {
    let clock = 0;
    const service = createFootprintService(() => root, () => clock);
    const pending = service.footprint();
    service.invalidate();
    await pending;
    clock = 5;
    expect((await service.footprint()).scannedAt).toBe(5);
  });
});

describe("数据库备份", () => {
  it("列出旧 → 新；带在 footprint 结果里", async () => {
    const names = (await listBackups(root)).map((b) => b.name);
    expect(names.sort()).toEqual(["screenmemo.db.before-schema17.bak", "screenmemo.db.before-schema18.bak"]);
    const service = createFootprintService(() => root);
    expect((await service.footprint()).backupFiles.map((b) => b.bytes).sort()).toEqual([2000, 3000]);
  });

  it("只删列出来的备份：传进来的名字只当筛选，删不到库本身、也拼不出别的路径", async () => {
    const one = await deleteBackups(root, ["screenmemo.db.before-schema17.bak", "screenmemo.db", "../engine.log", "engine.log"]);
    expect(one).toEqual({ deleted: 1, bytesFreed: 2000, failed: [] });
    expect((await listBackups(root)).map((b) => b.name)).toEqual(["screenmemo.db.before-schema18.bak"]);
    const rest = await deleteBackups(root);
    expect(rest).toEqual({ deleted: 1, bytesFreed: 3000, failed: [] });
    expect(await listBackups(root)).toEqual([]);
    const fp = await scanFootprint(root);
    expect(fp.database).toBe(4096);
    expect(fp.other).toBe(39);
    expect(await deleteBackups(join(root, "nope"))).toEqual({ deleted: 0, bytesFreed: 0, failed: [] });
  });
});

describe("清空缓存目录", () => {
  it("删掉目录里的文件和子目录，目录本身留着；返回腾出的字节", async () => {
    put("cache-x/a.jpg", 100);
    put("cache-x/sub/b.jpg", 50);
    const r = await clearDirectory(join(root, "cache-x"));
    expect(r).toEqual({ deleted: 2, bytesFreed: 150, failed: 0 });
    expect(await directoryBytes(join(root, "cache-x"))).toBe(0);
    expect(await clearDirectory(join(root, "nope"))).toEqual({ deleted: 0, bytesFreed: 0, failed: 0 });
  });
});
