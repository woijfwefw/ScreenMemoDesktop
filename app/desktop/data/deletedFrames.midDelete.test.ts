/**
 * 删帧（删应用、历史过期）分批让出、一跑几分钟（media.ts deleteFrames）：两批之间别的命令照常跑（dispatch.ts）。
 * 「删的时候确认干净」（deleted_clean_frames）要按每一帧真正删掉那一刻的状态判断，不能只按删除开始时算的那一份：
 *   - 中途删网页记录（delete_browser_events）给还没删到的帧留了记号：删的时候带着记号，不算干净（复审 data-refix#2）；
 *   - 中途加了排除网站：之后才删的这个网站的帧按新规则不算干净（复审 integration#2）；
 *   - 只会多扣、不会放开：中途把网站移出清单，开始时就扣下的帧照样扣下；
 *   - 规则没变就不重算（删几十万帧时每批对整个范围重算太慢），变了也只算还没删的帧。
 * 临时数据目录里的新库，不碰真实数据；不加载 sharp。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
/** framesPossiblyExcluded 每次被调用时的范围（看删除中途有没有重算、重算了哪些帧） */
const scopes = vi.hoisted(() => [] as { sql: string; params: unknown[] }[]);
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));
vi.mock("./segments.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./segments.js")>();
  return {
    ...mod,
    framesPossiblyExcluded: (...args: Parameters<typeof mod.framesPossiblyExcluded>) => {
      scopes.push({ sql: args[1].sql, params: [...args[1].params] });
      return mod.framesPossiblyExcluded(...args);
    },
  };
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { aiFrameCommands } from "./aiFrames.js";
import { createDispatcher, setTurnYielder, type DataReply } from "./dispatch.js";
import { mediaCommands, mediaJobCommands } from "./media.js";

const DAY = 86_400_000;
const MIN = 60_000;
const BASE = (() => {
  const d = new Date(Date.now() - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
})();
const T = (h: number, m: number, s = 0) => BASE + h * 3600_000 + m * MIN + s * 1000;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const withDb = <T>(action: (db: DatabaseSync) => T): T => {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
};

function addEvent(db: DatabaseSync, e: Record<string, any>) {
  db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, incognito)
    VALUES (?, ?, 'd1', 'src-s1', 's1', 'chrome', ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    e.ts, e.ts, e.kind, e.windowId ?? null, e.tabId ?? null, e.focused === undefined ? null : e.focused ? 1 : 0,
    e.url ?? null, e.domain ?? null, e.title ?? null,
  );
}
function addFrame(db: DatabaseSync, id: number, at: number, title: string, app = "chrome.exe") {
  db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title)
    VALUES (?, 'd1', ?, ?, ?, ?, ?)`).run(id, at, `f/${id}.webp`, `h${id}`, app, title);
}
const config = (value: Record<string, unknown>) => writeFileSync(join(tmp.dir, "config.json"), JSON.stringify(value));
const clean = (ids: number[]) => aiFrameCommands.ai_deleted_frames({ ids }).nonBrowser as number[];

const news = { url: "https://news.example/a", domain: "news.example", title: "News" };
const bank = { url: "https://bank.example/account", domain: "bank.example", title: "Bank" };

/**
 * Chrome 的 450 帧，删的时候第一批（DELETE_BATCH_FIRST = 200）是 1..200，第一次让出之后第二批删 201..450：
 *   1..150 新闻、151..200 网银（00:00）；201..400 新闻（01:00）；401..450 网银（02:00）。
 *   500 是 VS Code（不删），和 401 同一段：段 1 的摘要看过 401 和 500，删完 Chrome 段还在。
 */
beforeEach(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-mid-delete-"));
  scopes.length = 0;
  config({});
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    db.exec("BEGIN");
    addEvent(db, { ts: T(0, 0), kind: "hello" });
    addEvent(db, { ts: T(0, 0, 5), kind: "checkpoint", windowId: 1, tabId: 1, focused: true, ...news });
    for (const id of range(1, 150)) addFrame(db, id, T(0, 0, 10) + id * 1000, "News - Google Chrome");
    addEvent(db, { ts: T(0, 3), kind: "tab_activated", windowId: 1, tabId: 2, focused: true, ...bank });
    for (const id of range(151, 200)) addFrame(db, id, T(0, 3, 10) + (id - 150) * 1000, "Bank - Google Chrome");
    addEvent(db, { ts: T(1, 0), kind: "checkpoint", windowId: 1, tabId: 1, focused: true, ...news });
    for (const id of range(201, 400)) addFrame(db, id, T(1, 0, 10) + (id - 200) * 1000, "News - Google Chrome");
    addEvent(db, { ts: T(2, 0), kind: "tab_activated", windowId: 1, tabId: 2, focused: true, ...bank });
    for (const id of range(401, 450)) addFrame(db, id, T(2, 0, 10) + (id - 400) * 1000, "Bank - Google Chrome");
    addFrame(db, 500, T(2, 2), "main.ts - Visual Studio Code", "code.exe");
    db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'completed')").run(T(2, 0), T(2, 5));
    db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (1, 401, 0), (1, 500, 1)").run();
    db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (1, 'x', ?)")
      .run(JSON.stringify({ v: 2, title: "网银余额", seen_frames: ["401", "500"] }));
    db.exec("COMMIT");
  });
});

afterEach(() => {
  setTurnYielder(null);
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

/** 真实的调度器：delete_app_frames 是长任务，后面排着的命令在它第一批删完让出时跑 */
function harness() {
  const replies: (DataReply & { command: string })[] = [];
  const commands: Record<string, (args: any) => unknown> = {
    ...mediaCommands,
    // 主进程保存设置：直接写 config.json，数据 worker 每次现读
    set_config: (value) => {
      config(value);
      return true;
    },
    // 只模拟「中途有帧被记下」，不改规则
    mark: ({ id }) => withDb((db) => db.prepare("INSERT INTO browser_frame_exclusions (screenshot_id, created_at) VALUES (?, ?)").run(id, Date.now()).changes),
    marks: () => withDb((db) => db.prepare("SELECT screenshot_id FROM browser_frame_exclusions ORDER BY 1").all().map((r) => Number(r.screenshot_id))),
    remaining: () => withDb((db) => db.prepare("SELECT id FROM screenshots ORDER BY id").all().map((r) => Number(r.id))),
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
    for (let i = 0; i < 4000 && replies.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(replies.every((r) => r.error === undefined)).toBe(true);
    return replies;
  };
  return { send, settled };
}

/** 删 Chrome，第一次让出时依次跑 midway 里的命令；返回这些命令的回复（删除的回复另外检查过：删了 450 帧） */
async function deleteChromeWith(midway: [string, Record<string, any>?][]) {
  const h = harness();
  h.send("delete_app_frames", { appId: "chrome.exe" });
  for (const [command, args] of midway) h.send(command, args);
  h.send("remaining");
  const replies = await h.settled(midway.length + 2);
  expect(replies.map((r) => r.command)).toEqual([...midway.map(([command]) => command), "remaining", "delete_app_frames"]);
  // 中途：第一批 1..200 删了，201 以后还在
  expect(replies.at(-2)!.result).toEqual([...range(201, 450), 500]);
  expect(replies.at(-1)!.result).toBe(450);
  return replies;
}

describe("删帧中途改了状态：按每帧真正删掉那一刻判断干不干净", () => {
  it("对照：不改什么，新闻和网银（没排除）都确认干净，开始时算一次就够", async () => {
    await deleteChromeWith([]);
    expect(clean(range(1, 450))).toEqual(range(1, 450));
    expect(scopes).toHaveLength(1);
  });

  it("中途排除网银并删它的网页记录（data-refix#2）：记号落在还没删的 401..450 上，删的时候带着记号，不算干净", async () => {
    const replies = await deleteChromeWith([
      ["set_config", { excluded_domains: ["bank.example"] }],
      ["delete_browser_events", { domain: "bank.example" }],
      ["marks"],
    ]);
    expect(replies[2].result).toEqual(range(401, 450));
    // 记号跟着帧一起删了
    expect(withDb((db) => db.prepare("SELECT count(*) AS n FROM browser_frame_exclusions").get()!.n)).toBe(0);
    expect(clean(range(401, 450))).toEqual([]);
    // 段 1 还在（有 VS Code 的样本），它看过的 401 无法确认，摘要不发
    expect(aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1] }).deletedNonBrowser).toEqual([]);
    // 加规则之前就删掉的网银帧照旧算干净（设计如此：之后再改规则不影响已经删掉的帧）；新闻不受影响
    expect(clean(range(1, 400))).toEqual(range(1, 400));
  });

  it("中途留了记号、规则没变：带着记号删掉的那一帧不算干净，别的照旧", async () => {
    const replies = await deleteChromeWith([["mark", { id: 300 }]]);
    expect(replies[0].result).toBe(1);
    expect(clean([299, 300, 301])).toEqual([299, 301]);
    expect(withDb((db) => db.prepare("SELECT count(*) AS n FROM browser_frame_exclusions").get()!.n)).toBe(0);
    // 规则没变：不重算
    expect(scopes).toHaveLength(1);
  });

  it("中途排除网银、改完又撤回（规则和开始时一样），中间删记录留下的记号照样算", async () => {
    await deleteChromeWith([
      ["set_config", { excluded_domains: ["bank.example"] }],
      ["delete_browser_events", { domain: "bank.example" }],
      ["set_config", {}],
    ]);
    expect(clean(range(401, 450))).toEqual([]);
    expect(clean(range(201, 400))).toEqual(range(201, 400));
  });

  it("中途加了排除网站（integration#2）：之后才删的网银帧按新规则不算干净；之前删的照旧", async () => {
    await deleteChromeWith([["set_config", { excluded_domains: ["bank.example"] }]]);
    expect(clean(range(401, 450))).toEqual([]);
    expect(aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1] }).deletedNonBrowser).toEqual([]);
    expect(clean(range(1, 400))).toEqual(range(1, 400));
    // 只重算还没删的帧（id 不小于第二批的第一帧）
    expect(scopes).toHaveLength(2);
    expect(scopes[1].params.at(-1)).toBe(201);
    expect(scopes[1].sql).toContain(scopes[0].sql);
  });

  it("只会多扣、不会放开：中途把网银移出清单，开始时就扣下的网银帧照样不算干净", async () => {
    config({ excluded_domains: ["bank.example"] });
    await deleteChromeWith([["set_config", {}]]);
    expect(clean(range(1, 450))).toEqual([...range(1, 150), ...range(201, 400)]);
  });

  it("和排除无关的设置变了、清单只是换了写法：不重算", async () => {
    config({ excluded_domains: ["bank.example", "mail.example"] });
    await deleteChromeWith([["set_config", {
      excluded_domains: ["MAIL.example", "www.bank.example"],
      browser_skip_incognito: false,
      browser_extension_enabled: false,
      browser_record_search: false,
      browser_url_detail: "domain",
    }]]);
    expect(scopes).toHaveLength(1);
    expect(clean(range(1, 450))).toEqual([...range(1, 150), ...range(201, 400)]);
  });
});
