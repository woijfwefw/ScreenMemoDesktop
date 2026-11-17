/**
 * 删应用、历史过期跑着时（dispatch.ts：两批之间先跑排着的命令），AI 一侧「先读帧 / 段 / 样本，再问 segment_browser_context」
 * 两条命令之间必然隔着一批删除。夹在中间删掉、删的时候又没确认干净的排除网站帧，按「删了、无法确认」处理：
 * 文字、图片都不发，相关摘要扣下，也不记成「不是排除网站」。删的时候确认干净的（不是浏览器的帧）照旧算干净。
 * 真实的工具 execute / toModelOutput、本地 CLI 经工具桥拿到的结果（cliTools.ts executeTool）、segmentTextBlocks、runSegment，
 * 加上真实的 createDispatcher + setTurnYielder 和真实的数据层命令（临时库）；渲染端的 invoke 直接接到调度器，不调任何模型。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../desktop/shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../../desktop/shared/runtime.js", () => {
  const chain: Record<string, unknown> = {};
  for (const name of ["resize", "toColourspace", "removeAlpha", "raw", "jpeg"]) chain[name] = () => chain;
  chain.toBuffer = async () => Buffer.from("jpeg");
  return { nativeModule: () => () => chain };
});

const bridge = vi.hoisted(() => ({
  send: null as null | ((cmd: string, args: any) => Promise<unknown>),
  /** 发给数据 worker 的命令（按顺序） */
  sent: [] as string[],
  /** runSegment 走本地 CLI */
  cli: false,
  /** 交给本地 CLI 的提示词和图 */
  cliCalls: [] as { head: string; ids: number[] }[],
}));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    if (cmd === "browser_settings") return { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };
    return bridge.send!(cmd, args);
  }),
  Channel: class {},
}));
vi.mock("../i18n", () => ({ currentLang: () => "zh" }));
vi.mock("./provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("./provider")>();
  return {
    ...real,
    resolveContext: () => ({
      entry: { id: "fake", name: "fake", provider: bridge.cli ? "claude-cli" : "fake-provider", baseUrl: "", models: undefined },
      model: "fake-model",
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
    }),
    isCliProviderType: (provider: string) => provider === "claude-cli",
    isContextConfigured: () => true,
    buildModel: () => ({}),
  };
});
vi.mock("./cliSegments", async (importOriginal) => {
  const real = await importOriginal<typeof import("./cliSegments")>();
  return {
    ...real,
    runSegmentViaCli: vi.fn(async (_entry: unknown, _model: unknown, head: string, samples: { id: number }[]) => {
      bridge.cliCalls.push({ head, ids: samples.map((f) => f.id) });
      return {
        value: {
          title: "写代码",
          overall_summary: "在编辑器里改代码。",
          steps: [],
          entities: [],
          notes: [],
          key_actions: [],
          categories: ["coding"],
          frames: [{ image: "#1" }],
          image_descriptions: [],
        },
        usage: {},
      };
    }),
  };
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../../desktop/shared/db.js";
import { createDispatcher, setTurnYielder } from "../../desktop/data/dispatch.js";
import { mediaCommands, mediaJobCommands } from "../../desktop/data/media.js";
import { segmentCommands } from "../../desktop/data/segments.js";
import { queryCommands } from "../../desktop/data/queries.js";
import { aiFrameCommands } from "../../desktop/data/aiFrames.js";
import { buildChatAgent } from "./agent";
import { clearScreeningCache } from "./browserExclusion";
import { cliToolNames, executeTool, toBridgeResult } from "./cliTools";
import { clearSegmentSampleCache, segmentTextBlocks } from "./segmentExclusion";
import { runSegment, type SegmentRow } from "./segments";
import type { AiSettings } from "./provider";

const DAY = 86_400_000;
const BASE = (() => {
  const d = new Date(Date.now() - 3 * DAY);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() + 3600_000;
})();
const DAY_KEY = (() => {
  const d = new Date(BASE);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
})();
const at = (id: number) => BASE + id * 1000;
const N = 1000;
const BANK_OCR = "Account 6222 0201 1234 5678 balance 98,765.43";
const BANK_SUMMARY = "给张三转了 5,000 元，余额 98,765.43";
/** 不删的编辑器帧（runSegment 那一段的另一张样本） */
const CODE = 2001;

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

/**
 * app 的帧 1..N 都在看新闻，只有 bankId 那一帧切到了网银（OCR 是卡号余额）。
 * 动态 1 归纳时看过网银帧，摘要写了转账；动态 2（待归纳）的样本是网银帧和一张不删的编辑器帧。
 */
function seed(bankId: number, app = "chrome.exe") {
  withDb((db) => {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    db.exec("BEGIN");
    addEvent(db, BASE - 60_000, "hello");
    addEvent(db, BASE - 50_000, "checkpoint", news);
    addEvent(db, at(bankId) - 500, "tab_activated", bank);
    addEvent(db, at(bankId) + 500, "tab_activated", news);
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
      VALUES (?, 'd1', ?, ?, ?, ?, ?, ?)`);
    for (let id = 1; id <= N; id++) {
      const isBank = id === bankId;
      frame.run(id, at(id), `f/${id}.webp`, `h${id}`, app, isBank ? "Bank - Google Chrome" : "News - Google Chrome",
        isBank ? BANK_OCR : `news article ${id}`);
    }
    frame.run(CODE, at(bankId) + 300, `f/${CODE}.webp`, `h${CODE}`, "code.exe", "main.ts - Visual Studio Code", "const x = 1");
    db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'completed')")
      .run(at(bankId) - 2000, at(bankId) + 2000);
    db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (1, ?, 0)").run(bankId);
    db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (1, ?, ?)").run(
      `网银转账\n${BANK_SUMMARY}`,
      JSON.stringify({ v: 2, lang: "zh", title: "网银转账", overall_summary: BANK_SUMMARY, steps: [], frames: [], image_descriptions: [], apps: [], seen_frames: [String(bankId)] }),
    );
    db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (2, 'd1', ?, ?, 'pending')")
      .run(at(bankId) - 1000, at(bankId) + 1000);
    db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (2, ?, 0), (2, ?, 1)").run(bankId, CODE);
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
  bridge.send = (cmd, args) => new Promise((resolve, reject) => {
    const id = `m${++n}`;
    waiting.set(id, { resolve, reject });
    bridge.sent.push(cmd);
    dispatcher.receive({ id, command: cmd, args });
  });
}

const tools = () => buildChatAgent({ providers: [], contexts: {} } as unknown as AiSettings, { appName: (id) => id ?? "?", onFrames: () => {} }).tools as Record<string, any>;
const run = (name: string, input: unknown) => tools()[name].execute(input, { toolCallId: "t", messages: [] });
const toModel = (name: string, output: unknown) => tools()[name].toModelOutput({ toolCallId: "t", input: {}, output });
const deleteApp = (app = "chrome.exe") => bridge.send!("delete_app_frames", { appId: app });
const deletedClean = (id: number) => (aiFrameCommands.ai_deleted_frames({ ids: [id] }) as { nonBrowser: number[] }).nonBrowser;

let clock = 0;
beforeEach(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-delete-race-"));
  writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_domains: ["bank.example"] }));
  mkdirSync(join(tmp.dir, "thumb-cache"), { recursive: true });
  clearScreeningCache();
  clearSegmentSampleCache();
  bridge.sent = [];
  bridge.cli = false;
  bridge.cliCalls = [];
  // 每批正好「耗时」100 ms（DELETE_BATCH_TARGET_MS）：批大小稳定在 200，第 k 批删 200(k-1)+1..200k
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 100));
  harness();
});

afterEach(() => {
  vi.restoreAllMocks();
  setTurnYielder(null);
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("对照：没有删除在跑", () => {
  it("get_frame_text 不发网银帧的文字；get_segment_result 扣下看过它的摘要", async () => {
    seed(201);
    const out = await run("get_frame_text", { ids: [201] });
    expect(out.error).toBeUndefined();
    expect(out.count).toBe(0);
    expect(out.skipped_excluded).toBe(1);
    expect(out.skipped_deleted).toBeUndefined();
    const seg = await run("get_segment_result", { segment_id: 1 });
    expect(seg.summary_withheld).toBe(true);
    expect(seg.output_text).toBe("");
  });
});

describe("删 Chrome 的截图跑着时，读帧和问排除之间删掉了网银帧", () => {
  // 读帧在第一批（1..200）删完后跑，问排除要等第二批（201..400）删完：网银帧 201 正好夹在中间
  it.each([
    ["get_frame_text", { ids: [201] }, "frames_by_ids"],
    ["search_screenshots_ocr", { query: "6222" }, "ai_search_frames"],
    ["get_segment_samples", { segment_id: 1 }, "ai_segment_samples"],
  ])("%s：OCR、窗口标题不发，写明截图已删除；数据层也没把它记成干净", async (name, input, read) => {
    seed(201);
    const del = deleteApp();
    const out = await run(name, input);
    const model = await toModel(name, out);
    expect(await del).toBe(N + 0);
    // 先读帧（这时网银帧还在），再问排除：两条命令中间隔着删掉 201 的那一批
    expect(bridge.sent.indexOf(read)).toBeLessThan(bridge.sent.indexOf("segment_browser_context"));
    expect(deletedClean(201)).toEqual([]);
    expect(out.error).toBeUndefined();
    expect(out.count).toBe(0);
    expect(out.skipped_deleted).toBe(1);
    expect(typeof out.deleted_note).toBe("string");
    // search_screenshots_ocr 的结果里有用户自己的检索词（6222），只看 OCR 里别的部分
    expect(JSON.stringify(out)).not.toContain("98,765.43");
    expect(JSON.stringify(model)).not.toContain("98,765.43");
    expect(JSON.stringify(model)).not.toContain("Bank");
  });

  it("get_segment_result：读看过哪些截图时网银帧还在、问排除时已删，摘要扣下（和看过的截图删了同一条规则）", async () => {
    // ai_segment_result 在第一批后、ai_segment_frame_refs 在第二批后、segment_browser_context 在第三批（401..600）后
    seed(401);
    const del = deleteApp();
    const seg = await run("get_segment_result", { segment_id: 1 });
    const model = await toModel("get_segment_result", seg);
    expect(await del).toBe(N);
    expect(bridge.sent.filter((c) => c !== "delete_app_frames")).toEqual(["ai_segment_result", "ai_segment_frame_refs", "segment_browser_context"]);
    expect(deletedClean(401)).toEqual([]);
    expect(seg.summary_withheld).toBe(true);
    expect(seg.skipped_deleted).toBe(1);
    expect(seg.output_text).toBe("");
    expect(JSON.stringify(model)).not.toContain("98,765.43");
  });

  it("search_segments：同上，这段摘要不发", async () => {
    seed(401);
    const del = deleteApp();
    const out = await run("search_segments", { query: "转账" });
    const model = await toModel("search_segments", out);
    expect(await del).toBe(N);
    expect(bridge.sent.filter((c) => c !== "delete_app_frames")).toEqual(["ai_search_segments", "ai_segment_frame_refs", "segment_browser_context"]);
    expect(out.segments).toHaveLength(1);
    expect(out.segments[0].summary_withheld).toBe(true);
    expect(out.unverified_segments).toBe(1);
    expect(JSON.stringify(model)).not.toContain("98,765.43");
  });

  it("动态页自己发已有的摘要（segmentTextBlocks）：这段算不能原样发", async () => {
    seed(201);
    const del = deleteApp();
    const blocks = await segmentTextBlocks([1]);
    expect(await del).toBe(N);
    expect(bridge.sent.filter((c) => c !== "delete_app_frames")).toEqual(["ai_segment_frame_refs", "segment_browser_context"]);
    expect(blocks.get(1)).toEqual(new Set([201]));
  });

  it("本地 CLI 对话经工具桥拿到的结果：网银帧的 OCR、窗口标题不发给 CLI，写明截图已删除", async () => {
    seed(201);
    const del = deleteApp();
    const all = tools();
    const allowed = new Set(cliToolNames(all, { canSee: undefined, actionTools: true }));
    const r = await executeTool(all, "search_screenshots_ocr", { query: "6222" }, { toolCallId: "t", allowed });
    expect(await del).toBe(N);
    expect(bridge.sent.filter((c) => c !== "delete_app_frames")).toEqual(["ai_search_frames", "segment_browser_context"]);
    expect(deletedClean(201)).toEqual([]);
    expect(r.ok && (r.output as any).skipped_deleted).toBe(1);
    // 结果里有用户自己的检索词（6222），只看 OCR 里别的部分和窗口标题
    const sent = JSON.stringify(toBridgeResult(r));
    expect(sent).not.toContain("98,765.43");
    expect(sent).not.toContain("Bank");
    expect(sent).not.toContain("exclusion_key");
  });

  it("历史重放（指纹变了）：中途问的那一次不发；删完以后再重放，记下的结论也不是「干净」", async () => {
    seed(201);
    const old = {
      tool: "get_frame_text", count: 1, exclusion_key: "v2:on:1:0:old",
      frames: [{ id: 201, time: "x", app: "chrome.exe", window_title: "Bank - Google Chrome", ocr_text: BANK_OCR }],
    };
    const del = deleteApp();
    const first = await toModel("get_frame_text", old);
    expect(await del).toBe(N);
    expect(bridge.sent.filter((c) => c !== "delete_app_frames")).toEqual(["ai_frame_times", "segment_browser_context"]);
    expect(JSON.stringify(first)).not.toContain("6222");
    expect(first.value.skipped_deleted).toBe(1);
    // 删完以后再重放：同一指纹下直接用记下的结论（无法确认），一条数据命令都不发
    bridge.sent = [];
    const second = await toModel("get_frame_text", old);
    expect(bridge.sent).toEqual([]);
    expect(JSON.stringify(second)).not.toContain("6222");
    expect(second.value.skipped_deleted).toBe(1);
  });
});

describe("删掉的是删的时候确认干净的帧（不是浏览器的帧）", () => {
  it("get_frame_text 照常发它的文字，不写截图已删除", async () => {
    seed(201, "notes.exe");
    const del = deleteApp("notes.exe");
    const out = await run("get_frame_text", { ids: [201] });
    expect(await del).toBe(N);
    expect(bridge.sent.indexOf("frames_by_ids")).toBeLessThan(bridge.sent.indexOf("segment_browser_context"));
    expect(deletedClean(201)).toEqual([201]);
    expect(out.count).toBe(1);
    expect(out.skipped_deleted).toBeUndefined();
    expect(JSON.stringify(out)).toContain("6222");
  });
});

describe("批量归纳：读到这一段的样本以后，网银帧被删了", () => {
  it("本地 CLI 归纳不把它的窗口标题、图片交给 CLI", async () => {
    seed(201);
    bridge.cli = true;
    const rows = (await bridge.send!("day_segments", { day: DAY_KEY })) as SegmentRow[];
    const stale = rows.find((s) => s.id === 2)!;
    expect(stale.samples.map((f) => f.id)).toEqual([201, CODE]);
    expect(await deleteApp()).toBe(N);
    expect(deletedClean(201)).toEqual([]);
    await runSegment({ providers: [], contexts: {} } as unknown as AiSettings, stale, (id) => id ?? "?", undefined, undefined, { merge: false });
    expect(bridge.cliCalls).toHaveLength(1);
    expect(bridge.cliCalls[0].ids).toEqual([CODE]);
    expect(bridge.cliCalls[0].head).not.toContain("Bank");
  });
});
