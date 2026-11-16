/**
 * segment_browser_context 的 missingFrameIds：请求了、问的时候已经不在 screenshots 里、删的时候又没确认干净
 * （不在 deleted_clean_frames 里）的帧。
 * 删应用、历史过期在两批之间让排着的命令先跑（dispatch.ts yieldTurn），AI 一侧「先读帧、再问排除」是两条命令，
 * 中间必然隔着一批删除；夹在中间删掉的排除网站帧既不在 excludedFrameIds 里，以前回复里也看不出它不在了。
 * 用和数据 worker 一样的 createDispatcher + 真实命令跑；临时数据目录里的新库，sharp 换成假的。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => {
  const chain: Record<string, unknown> = {};
  for (const name of ["resize", "toColourspace", "removeAlpha", "raw", "jpeg"]) chain[name] = () => chain;
  chain.toBuffer = async () => Buffer.from("jpeg");
  return { nativeModule: () => () => chain };
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { aiFrameCommands } from "./aiFrames.js";
import { createDispatcher, setTurnYielder } from "./dispatch.js";
import { mediaCommands, mediaJobCommands } from "./media.js";
import { queryCommands } from "./queries.js";
import { segmentCommands } from "./segments.js";

const DAY = 86_400_000;
const BASE = (() => {
  const d = new Date(Date.now() - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() + 3600_000;
})();
const at = (id: number) => BASE + id * 1000;
/** 每个应用 600 帧：删的第一批固定 200 帧（DELETE_BATCH_FIRST），201 号一定在第二批 */
const N = 600;
const TARGET = 201;

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};

function addEvent(db: DatabaseSync, ts: number, kind: string, page: { url?: string; domain?: string; title?: string } = {}) {
  db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, incognito)
    VALUES (?, ?, 'd1', 'src-s1', 's1', 'chrome', ?, 1, ?, 1, ?, ?, ?, 0)`).run(
    ts, ts, kind, page.domain === "bank.example" ? 2 : 1, page.url ?? null, page.domain ?? null, page.title ?? null,
  );
}

const news = { url: "https://news.example/a", domain: "news.example", title: "News" };
const bank = { url: "https://bank.example/account", domain: "bank.example", title: "Bank" };

/** app 的帧 1..N 都在看新闻，只有 201 号切到了网银（bank.example 已排除） */
function seed(app: string) {
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    db.exec("BEGIN");
    addEvent(db, BASE - 60_000, "hello");
    addEvent(db, BASE - 50_000, "checkpoint", news);
    addEvent(db, at(TARGET) - 500, "tab_activated", bank);
    addEvent(db, at(TARGET) + 500, "tab_activated", news);
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
      VALUES (?, 'd1', ?, ?, ?, ?, ?, ?)`);
    for (let id = 1; id <= N; id++) {
      const isBank = id === TARGET;
      frame.run(id, at(id), `f/${id}.webp`, `h${id}`, app, isBank ? "Bank - Google Chrome" : "News - Google Chrome",
        isBank ? "Account 6222 balance 98,765.43" : `news article ${id}`);
    }
    db.exec("COMMIT");
  });
}

function harness() {
  const commands: Record<string, (args: any) => unknown> = { ...queryCommands, ...segmentCommands, ...mediaCommands, ...aiFrameCommands };
  const waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const dispatcher = createDispatcher(commands, mediaJobCommands, (reply) => {
    const w = waiting.get(reply.id)!;
    waiting.delete(reply.id);
    if (reply.error !== undefined) w.reject(new Error(reply.error));
    else w.resolve(reply.result);
  });
  setTurnYielder(dispatcher.yieldTurn);
  let n = 0;
  return <T>(command: string, args: Record<string, unknown> = {}) => new Promise<T>((resolve, reject) => {
    const id = `m${++n}`;
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    dispatcher.receive({ id, command, args });
  });
}

type Context = { excludedFrameIds: number[]; missingFrameIds?: number[] };

/** 删 app 的截图跑着时：先 frames_by_ids 读 201 号，回复到了再问 segment_browser_context（渲染端的两条命令） */
async function readThenAsk(app: string) {
  const send = harness();
  const del = send<number>("delete_app_frames", { appId: app });
  const rows = await send<{ id: number; ocrText: string | null }[]>("frames_by_ids", { ids: [TARGET] });
  const ctx = await send<Context>("segment_browser_context", { frameIds: rows.map((r) => r.id), includeSearches: false, includeDownloads: false });
  expect(await del).toBe(N);
  return { rows, ctx };
}

beforeEach(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-missing-"));
  writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_domains: ["bank.example"] }));
  mkdirSync(join(tmp.dir, "thumb-cache"), { recursive: true });
});

afterEach(() => {
  setTurnYielder(null);
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("segment_browser_context 的 missingFrameIds", () => {
  it("没有删除在跑：网银帧在 excludedFrameIds 里，missingFrameIds 是空的", () => {
    seed("chrome.exe");
    const ctx = segmentCommands.segment_browser_context({ frameIds: [TARGET, TARGET + 1] }) as Context;
    expect(ctx.excludedFrameIds).toEqual([TARGET]);
    expect(ctx.missingFrameIds).toEqual([]);
  });

  it("读帧和问排除之间删掉了网银帧（删的时候没确认干净）：列进 missingFrameIds", async () => {
    seed("chrome.exe");
    const { rows, ctx } = await readThenAsk("chrome.exe");
    // 读帧时它还在（OCR 已经到了渲染端）
    expect(rows.map((r) => r.ocrText)).toEqual(["Account 6222 balance 98,765.43"]);
    expect(ctx.excludedFrameIds).toEqual([]);
    expect(ctx.missingFrameIds).toEqual([TARGET]);
    // 数据层删它时就没记成干净的
    expect(aiFrameCommands.ai_deleted_frames({ ids: [TARGET] })).toEqual({ nonBrowser: [] });
  });

  it("删掉的是不是浏览器的帧（删的时候确认干净）：不列，照旧算干净", async () => {
    seed("notes.exe");
    const { ctx } = await readThenAsk("notes.exe");
    expect(aiFrameCommands.ai_deleted_frames({ ids: [TARGET] })).toEqual({ nonBrowser: [TARGET] });
    expect(ctx.excludedFrameIds).toEqual([]);
    expect(ctx.missingFrameIds).toEqual([]);
  });

  it("关了接收、也没有任何可能排除的东西时照样给（和历史重放「删了、无法确认」同一条规则）", () => {
    seed("chrome.exe");
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ browser_extension_enabled: false, browser_skip_incognito: false }));
    // 刚截的浏览器帧删的时候确认不了（扩展断开时排队的事件可能晚到），删前把它挪到现在
    withDb((db) => db.prepare("UPDATE screenshots SET captured_at = ? WHERE id = ?").run(Date.now() - 1000, TARGET));
    return mediaCommands.delete_app_frames({ appId: "chrome.exe" }).then(() => {
      expect(aiFrameCommands.ai_deleted_frames({ ids: [TARGET, TARGET + 1] })).toEqual({ nonBrowser: [TARGET + 1] });
      const ctx = segmentCommands.segment_browser_context({ frameIds: [TARGET, TARGET + 1] }) as Context;
      expect(ctx.excludedFrameIds).toEqual([]);
      expect(ctx.missingFrameIds).toEqual([TARGET]);
    });
  });
});
