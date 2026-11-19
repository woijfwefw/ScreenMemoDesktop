/**
 * 删帧、历史维护在数据 worker 里不占着队列跑完（dispatch.ts）：两批之间、两帧之间，已经排着的命令先跑。
 * 这期间别的命令改过的东西删除 / 压缩要认：刚收藏的帧不删、不换成压缩版；刚生成的缩略图跟着帧一起删。
 * 临时数据目录里的新库；sharp 换成假的（只走缩略图、压缩的调用链，不读图）。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => {
  const chain: Record<string, unknown> = {};
  for (const name of ["resize", "toColourspace", "removeAlpha", "raw", "jpeg"]) chain[name] = () => chain;
  chain.toBuffer = async (options?: { resolveWithObject?: boolean }) => options?.resolveWithObject
    ? { data: Buffer.alloc(12), info: { width: 2, height: 2 } }
    : Buffer.from("jpeg");
  return { nativeModule: () => () => chain };
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { createDispatcher, setTurnYielder, type DataReply } from "./dispatch.js";
import { mediaCommands, mediaJobCommands } from "./media.js";
import { getHistorySettings } from "../settings.js";

const DAY = 86_400_000;
const OLD = 450;

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};
const frameCount = () => withDb((db) => Number(db.prepare("SELECT count(*) AS n FROM screenshots").get()!.n));

function harness() {
  const replies: (DataReply & { command: string })[] = [];
  const commands: Record<string, (args: any) => unknown> = {
    ...mediaCommands,
    count_frames: () => frameCount(),
    star: ({ id }) => withDb((db) => db.prepare("UPDATE screenshots SET starred = 1 WHERE id = ?").run(id).changes),
  };
  const sent = new Map<string, string>();
  const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => replies.push({ ...reply, command: sent.get(reply.id)! }));
  setTurnYielder(dispatcher.yieldTurn);
  let n = 0;
  const send = (command: string, args: Record<string, any> = {}) => {
    const id = `m${++n}`;
    sent.set(id, command);
    dispatcher.receive({ id, command, args });
  };
  const settled = async (count: number) => {
    for (let i = 0; i < 2000 && replies.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return replies;
  };
  return { send, settled };
}

const settings = (overrides: Record<string, unknown>) => ({
  compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 0, keepStarred: true, autoMaintenance: false, lastRunAt: null, ...overrides,
});

beforeEach(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-media-jobs-"));
  writeFileSync(join(tmp.dir, "config.json"), "{}");
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, file_size)
      VALUES (?, 'd1', ?, ?, ?, 'notes.exe', 500000)`);
    db.exec("BEGIN");
    for (let id = 1; id <= OLD; id++) frame.run(id, Date.now() - 60 * DAY + id * 1000, `f/${id}.webp`, `h${id}`);
    frame.run(OLD + 1, Date.now() - 1000, `f/${OLD + 1}.webp`, `h${OLD + 1}`);
    db.exec("COMMIT");
  });
  mkdirSync(join(tmp.dir, "thumb-cache"), { recursive: true });
  writeFileSync(join(tmp.dir, "thumb-cache", "1_480.jpg"), "x");
});

afterEach(() => {
  setTurnYielder(null);
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

afterAll(() => setTurnYielder(null));

describe("删帧、历史维护不占着数据 worker 的队列", () => {
  it("历史过期：排着的查询在第一批删完就跑了；这时收藏的帧不删，这时生成的缩略图跟着帧一起删", async () => {
    const h = harness();
    h.send("run_history_maintenance", { settings: settings({ expireAfterDays: 30 }) });
    h.send("count_frames");
    h.send("star", { id: 400 });
    h.send("frame_thumbnail_path", { id: 420, maxDim: 480 });
    const replies = await h.settled(4);
    expect(replies.map((r) => r.command)).toEqual(["count_frames", "star", "frame_thumbnail_path", "run_history_maintenance"]);
    expect(replies.every((r) => r.error === undefined)).toBe(true);
    // 查询在删除中途跑的：第一批删了，还没删完
    const mid = Number(replies[0].result);
    expect(mid).toBeGreaterThan(1);
    expect(mid).toBeLessThan(OLD + 1);
    // 中途收藏的 400 留着；中途生成的 420 的缩略图跟着 420 删了；一开始就有的缩略图也删了
    expect((replies[3].result as { deletedCount: number }).deletedCount).toBe(OLD - 1);
    expect(withDb((db) => db.prepare("SELECT id, starred FROM screenshots ORDER BY id").all().map((r) => [Number(r.id), Number(r.starred)])))
      .toEqual([[400, 1], [OLD + 1, 0]]);
    expect(String(replies[2].result)).toMatch(/420_480\.jpg$/);
    expect(existsSync(join(tmp.dir, "thumb-cache", "420_480.jpg"))).toBe(false);
    expect(existsSync(join(tmp.dir, "thumb-cache", "1_480.jpg"))).toBe(false);
    // 存储页「上次维护」用的是存下来的真实结果，不是推算
    const saved = getHistorySettings() as unknown as { lastRunAt: number; lastRun: Record<string, number> };
    const run = replies[3].result as Record<string, number>;
    expect(saved.lastRun).toEqual({
      compressedCount: run.compressedCount,
      deletedCount: OLD - 1,
      bytesFreed: run.bytesFreed,
      failedCount: run.failedCount,
      finishedAt: run.finishedAt,
      browserEventsDeleted: run.browserEventsDeleted,
      compressTargetKb: 240,
    });
    expect(saved.lastRunAt).toBe(run.finishedAt);
  });

  it("删应用：排着的查询在删除中途就跑了，删完的结果照旧", async () => {
    const h = harness();
    h.send("delete_app_frames", { appId: "notes.exe" });
    h.send("count_frames");
    const replies = await h.settled(2);
    expect(replies.map((r) => r.command)).toEqual(["count_frames", "delete_app_frames"]);
    expect(Number(replies[0].result)).toBeGreaterThan(0);
    expect(Number(replies[0].result)).toBeLessThan(OLD + 1);
    expect(replies[1].result).toBe(OLD + 1);
    expect(frameCount()).toBe(0);
  });

  it("历史压缩：每压一帧之前让排着的命令先跑；这时收藏的帧不换成压缩版", async () => {
    const h = harness();
    h.send("run_history_maintenance", { settings: settings({ compressAfterDays: 30 }) });
    h.send("star", { id: 3 });
    const replies = await h.settled(2);
    expect(replies.map((r) => r.command)).toEqual(["star", "run_history_maintenance"]);
    expect((replies[1].result as { compressedCount: number }).compressedCount).toBe(OLD - 1);
    const row = (id: number) => withDb((db) => db.prepare("SELECT file_path, history_compressed, starred FROM screenshots WHERE id = ?").get(id)!);
    expect(row(3)).toEqual({ file_path: "f/3.webp", history_compressed: 0, starred: 1 });
    expect(existsSync(join(tmp.dir, "f", "3.history.jpg"))).toBe(false);
    expect(row(4)).toMatchObject({ file_path: join("f", "4.history.jpg"), history_compressed: 1 });
  });
});
