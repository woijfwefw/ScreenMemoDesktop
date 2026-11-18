/**
 * ai_segment_rows（D03 · AI 页的动态行）：被合并的老 id 照样回来并指向根段、真 app id 按帧数降序且去掉排除的应用、
 * 帧数是全部设备全部应用（和动态页抽屉同口径）、代表帧跳过排除的应用、full 的完整行和 day_segments({activity:true}) 同形状、
 * id 的清洗（去重、坏 id、最多 50 个）。用临时数据目录里的新库和 config.json（不碰真实数据），不调任何模型。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { segmentCommands } from "./segments.js";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 12, h, m, s).getTime();
const DAY = "2026-11-12";

type Row = { id: number; rootId: number; startTime: number; endTime: number; apps: string[]; frameCount: number; thumbId: number | null; row?: any };
const rowsOf = (args: any): Row[] => segmentCommands.ai_segment_rows(args).rows;

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-segrows-test-"));
  writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_apps: ["KeePass.exe"] }));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'laptop', 'windows')");
  const shot = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  let n = 0;
  const add = (id: number, device: string, at: number, app: string | null, title = "") => shot.run(id, device, at, `f/${id}.webp`, `h${n++}`, app, title);
  // 段 1：10:00–10:10。d1：KeePass 2 帧（排在样本最前面）、Code 5 帧、空 app 1 帧、null 1 帧；d2：Chrome 3 帧
  add(100, "d1", T(10, 0, 5), "KeePass.exe", "vault");
  add(101, "d1", T(10, 0, 30), "KeePass.exe", "vault");
  for (let i = 0; i < 5; i++) add(110 + i, "d1", T(10, 1 + i), "Code.exe", "main.ts");
  add(120, "d1", T(10, 7), "", "");
  add(121, "d1", T(10, 8), null, "");
  for (let i = 0; i < 3; i++) add(130 + i, "d2", T(10, 2 + i, 15), "chrome.exe", "Docs");
  // 段 1 之外的帧（不能算进去）：10:10 整（开区间）和 9:59
  add(140, "d1", T(10, 10), "Code.exe", "after");
  add(141, "d1", T(9, 59), "Code.exe", "before");
  // 段 2（根段）11:00–11:20、段 3（被合并进段 2 的老 id）11:00–11:05、段 4（指向已经不在的段 99）12:00–12:05
  for (let i = 0; i < 4; i++) add(200 + i, "d1", T(11, 1 + i), "Figma.exe", "Design");
  for (let i = 0; i < 2; i++) add(210 + i, "d1", T(11, 10 + i), "Slack.exe", "general");
  add(300, "d1", T(12, 1), "WeChat.exe", "chat");
  const seg = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status, merged_into_id) VALUES (?, 'd1', ?, ?, 'completed', ?)");
  seg.run(1, T(10, 0), T(10, 10), null);
  seg.run(2, T(11, 0), T(11, 20), null);
  seg.run(3, T(11, 0, 1), T(11, 5), 2);
  seg.run(4, T(12, 0), T(12, 5), 99);
  // 段 5：合并链 5 → 6 → 2（找到真正还在的根段）；段 7 ↔ 8 成环（走几步就停）
  seg.run(5, T(13, 0), T(13, 5), 6);
  seg.run(6, T(13, 5), T(13, 10), 2);
  seg.run(7, T(14, 0), T(14, 5), 8);
  seg.run(8, T(14, 5), T(14, 10), 7);
  const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
  // 段 1 的样本：KeePass 两张在最前面，代表帧应跳到 110
  [100, 101, 110, 111, 130].forEach((id, i) => sample.run(1, id, i));
  [200, 201, 210].forEach((id, i) => sample.run(2, id, i));
  // 段 3 没有样本（合并时搬走了）：代表帧用根段的
  const structured = { v: 2, lang: "zh-Hans", title: "设计评审", overall_summary: "看设计稿。", steps: [], entities: [], notes: [], key_actions: [], categories: ["work"], frames: [], apps: ["Figma"], warnings: [] };
  db.prepare("INSERT INTO segment_results (segment_id, ai_provider, ai_model, output_text, structured_json, categories) VALUES (2, 'p', 'm', ?, ?, ?)").run(
    `${structured.title}\n${structured.overall_summary}`,
    JSON.stringify(structured),
    JSON.stringify(structured.categories),
  );
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着：临时目录系统会清 */
  }
});

describe("ai_segment_rows", () => {
  it("帧数 = 全部设备、全部应用（含排除的和没有 app 的），apps 按帧数降序、去掉排除的应用和 null / 空串", () => {
    const [row] = rowsOf({ ids: [1] });
    expect(row).toMatchObject({ id: 1, rootId: 1, startTime: T(10, 0), endTime: T(10, 10) });
    expect(row.frameCount).toBe(2 + 5 + 1 + 1 + 3);
    expect(row.apps).toEqual(["Code.exe", "chrome.exe"]);
    expect(row.apps.some((a) => a.toLowerCase() === "keepass.exe")).toBe(false);
  });

  it("帧数和 day_segments({ activity: true }) 里同一段的 frameCount 相等", () => {
    const day = segmentCommands.day_segments({ day: DAY, activity: true }) as any[];
    for (const id of [1, 2]) {
      const fromDay = day.find((s) => s.id === id);
      expect(fromDay, `day_segments 有段 ${id}`).toBeTruthy();
      expect(rowsOf({ ids: [id] })[0].frameCount).toBe(fromDay.frameCount);
    }
  });

  it("代表帧：样本里第一张不是排除应用的帧；自己没有样本时用根段的", () => {
    expect(rowsOf({ ids: [1] })[0].thumbId).toBe(110);
    expect(rowsOf({ ids: [2] })[0].thumbId).toBe(200);
    const [old] = rowsOf({ ids: [3] });
    expect(old.thumbId).toBe(200);
    expect(rowsOf({ ids: [4] })[0].thumbId).toBeNull();
  });

  it("被合并的老 id 照样回来（不按根段过滤），rootId 指向还在的根段；根段不在了 → 自己；合并链走到底；成环停得下来", () => {
    const rows = rowsOf({ ids: [3, 4, 5, 7] });
    expect(rows.map((r) => [r.id, r.rootId])).toEqual([
      [3, 2],
      [4, 4],
      [5, 2],
      [7, 8],
    ]);
    // 老 id 的起止是它自己的（不是根段的）
    expect(rows[0]).toMatchObject({ startTime: T(11, 0, 1), endTime: T(11, 5) });
    expect(rows[0].apps).toEqual(["Figma.exe"]);
    // day_segments 只给根段：老 id 3 不在里面
    const day = segmentCommands.day_segments({ day: DAY, activity: true }) as any[];
    expect(day.some((s) => s.id === 3)).toBe(false);
  });

  it("full：带上根段的完整行，和 day_segments({ activity: true }) 里同一段一模一样（样本、标题、各应用帧数）", () => {
    const [old] = rowsOf({ ids: [3], full: true });
    expect(old.rootId).toBe(2);
    const day = segmentCommands.day_segments({ day: DAY, activity: true }) as any[];
    const root = day.find((s) => s.id === 2);
    expect(old.row).toEqual(root);
    expect(old.row.samples.length).toBe(3);
    expect(old.row.titles.length).toBeGreaterThan(0);
    expect(old.row.apps).toEqual([
      { appId: "Figma.exe", frames: 4 },
      { appId: "Slack.exe", frames: 2 },
    ]);
    expect(old.row.frameCount).toBe(6);
    // 不带 full 时没有 row
    expect(rowsOf({ ids: [3] })[0].row).toBeUndefined();
  });

  it("ids：去重、只留正整数（坏 id 丢掉），按请求的顺序；库里没有的不返回；最多 50 个", () => {
    expect(rowsOf({ ids: [2, "1", 2, -1, 0, 1.5, "x", null, {}, 1e30, 404] }).map((r) => r.id)).toEqual([2, 1]);
    expect(rowsOf({ ids: [] })).toEqual([]);
    expect(rowsOf({})).toEqual([]);
    expect(rowsOf({ ids: "1" })).toEqual([]);
    const many = Array.from({ length: 80 }, (_, i) => 80 - i);
    const got = rowsOf({ ids: many }).map((r) => r.id);
    // 前 50 个请求的 id 是 80..31：库里一个都没有 → 空；1..8 排在第 51 个之后，被截掉
    expect(got).toEqual([]);
    const head = [1, ...Array.from({ length: 60 }, (_, i) => 1000 + i), 2];
    expect(rowsOf({ ids: head }).map((r) => r.id)).toEqual([1]);
  });

  it("titles：来源短标题用的轻量行——自己的状态和归纳结果（没有样本 / 窗口标题 / 应用帧数 / 代表帧）；被合并进别的段的不给 row", () => {
    const rows = rowsOf({ ids: [2, 3, 1], titles: true });
    expect(rows.map((r) => [r.id, r.rootId])).toEqual([
      [2, 2],
      [3, 2],
      [1, 1],
    ]);
    const [root, merged, plain] = rows;
    expect(root).toMatchObject({ startTime: T(11, 0), endTime: T(11, 20) });
    expect(root.row).toMatchObject({ id: 2, status: "completed" });
    expect(root.row.result?.structuredJson).toContain("设计评审");
    // 轻：没有样本、窗口 / 网页标题、各应用帧数
    expect(root.row.samples).toEqual([]);
    expect(root.row.titles).toBeUndefined();
    expect(root.row.apps).toBeUndefined();
    expect(JSON.stringify(root.row)).not.toContain("main.ts");
    // 不数应用帧数、不找代表帧
    expect(root).not.toHaveProperty("apps");
    expect(root).not.toHaveProperty("thumbId");
    // 合并进根段的老 id：根段的标题概括的是合并后的整段，不给
    expect(merged.row).toBeUndefined();
    expect(plain.row).toMatchObject({ id: 1, result: null });
    // full 优先（抽屉）
    expect(rowsOf({ ids: [3], full: true, titles: true })[0].row.samples.length).toBe(3);
  });

  it("用完关掉连接（不等 GC：Windows 上开着的句柄会挡住改名 / 删库）：每次调用正好关一次", () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      for (const args of [{ ids: [1] }, { ids: [3], full: true }, { ids: [2], titles: true }]) {
        const before = close.mock.calls.length;
        rowsOf(args);
        expect(close.mock.calls.length, JSON.stringify(args)).toBe(before + 1);
      }
    } finally {
      close.mockRestore();
    }
  });
});
