/**
 * 应用详情页的查询：app_detail（使用时长估算、逐日 / 按小时、常用窗口、相关动态）与按窗口筛选（app_days / frames_in_range 的 titleKey）。
 * 用临时数据目录里的新库（不碰真实的 %APPDATA%）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { USAGE_GAP_CAP_MS, queryCommands } from "./queries.js";

const T = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s).getTime();
const NOW = T(14, 18, 0);
const S = 1000;

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-q-test-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'phone', 'android')");
  const shot = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let id = 1;
  const add = (device: string, at: number, app: string, title: string | null, size = 1000) => {
    shot.run(id, device, at, `f/${id}.webp`, `h${id}`, app, title, size);
    id += 1;
  };
  // 今天 14:00：chrome 三帧（间隔 10 秒）→ 切到 code（20 秒）→ 回 chrome 一帧，之后离开 1 小时（封顶 2 分钟）
  add("d1", T(14, 14, 0, 0), "chrome.exe", "(2) GitHub - Google Chrome");
  add("d1", T(14, 14, 0, 10), "chrome.exe", "(3) GitHub - Google Chrome");
  add("d1", T(14, 14, 0, 20), "chrome.exe", "‎Docs - Google Chrome");
  add("d1", T(14, 14, 0, 30), "code.exe", "main.ts");
  add("d1", T(14, 14, 0, 50), "chrome.exe", "GitHub - Google Chrome");
  add("d1", T(14, 15, 0, 50), "code.exe", "main.ts");
  // 另一台设备同一时刻的帧不影响本机的「下一帧」
  add("d2", T(14, 14, 0, 5), "chrome.exe", "Mobile");
  // 10 天前、40 天前
  add("d1", T(4, 9, 0), "chrome.exe", "Old - Google Chrome");
  add("d1", T(4, 9, 1), "code.exe", "x");
  add("d1", T(5, 9, 0) - 40 * 86_400_000 + 86_400_000 * 10, "chrome.exe", "Older");
  db.prepare("INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, file_size) VALUES (99, 'd1', ?, 'f/99.webp', 'h99', 'chrome.exe', 'Ancient', 500)")
    .run(T(14, 9, 0) - 40 * 86_400_000);

  // 动态：一段 chrome 占大头、一段 chrome 只有零头、一段还没归纳
  const seg = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, ?)");
  const res = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, ?)");
  seg.run(1, T(14, 14, 0), T(14, 14, 5), "completed");
  res.run(1, "看 GitHub\n正文", JSON.stringify({ v: 2, title: "看 GitHub", overall_summary: "正文" }));
  seg.run(2, T(14, 15, 0), T(14, 15, 5), "completed");
  res.run(2, "写代码", null);
  seg.run(3, T(4, 9, 0), T(4, 9, 5), "pending");
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着：临时目录系统会清 */
  }
});

describe("app_detail", () => {
  const d = () => queryCommands.app_detail({ appId: "chrome.exe", now: NOW });

  it("全部历史的统计", () => {
    const r = d();
    expect(r.total.frames).toBe(8);
    expect(r.total.activeDays).toBe(4);
    expect(r.total.firstAt).toBe(T(14, 9, 0) - 40 * 86_400_000);
  });

  it("时长 = 到同一设备下一帧的间隔，单次封顶", () => {
    const r = d();
    // d1：10 + 10 + 10 + 封顶 120（下一帧在 1 小时后）；d2：最后一帧，到 now 的间隔封顶 120
    expect(r.today).toEqual({ frames: 5, ms: (30 * S) + USAGE_GAP_CAP_MS + USAGE_GAP_CAP_MS });
    expect(r.month.frames).toBe(6);
    expect(r.month.frames).toBeLessThan(r.total.frames);
    expect(r.hours[14].frames).toBe(5);
    expect(r.daily.map((x) => x.day)).toEqual(["2026-11-04", "2026-11-14"]);
  });

  it("窗口按 titleKey 聚合（未读计数、不可见字符不拆组），按时长降序", () => {
    const r = d();
    const keys = r.windows.map((w) => w.key);
    expect(keys[0]).toBe("GitHub - Google Chrome");
    expect(r.windows[0].frames).toBe(3);
    expect(keys).toContain("Docs - Google Chrome");
    expect(r.windowCount).toBe(4);
  });

  it("相关动态：只要已归纳、这个应用占一成以上的段", () => {
    const r = d();
    expect(r.related.map((x) => x.id)).toEqual([1]);
    expect(r.related[0]).toMatchObject({ appFrames: 5, allFrames: 6 });
  });

  it("没有记录的应用", () => {
    const r = queryCommands.app_detail({ appId: "nothing.exe", now: NOW });
    expect(r.total.frames).toBe(0);
    expect(r.related).toEqual([]);
    expect(r.windows).toEqual([]);
  });
});

describe("按窗口筛选", () => {
  it("app_days 与 frames_in_range 认 titleKey", () => {
    const days = queryCommands.app_days({ appId: "chrome.exe", titleKey: "GitHub - Google Chrome" });
    expect(days).toEqual([{ day: "2026-11-14", count: 3 }]);
    const frames = queryCommands.frames_in_range({
      appId: "chrome.exe",
      startMs: T(14, 0, 0),
      endMs: T(15, 0, 0),
      titleKey: "GitHub - Google Chrome",
    });
    expect(frames.map((f: { id: number }) => f.id)).toEqual([1, 2, 5]);
    expect(queryCommands.app_days({ appId: "chrome.exe" }).length).toBe(4);
  });
});
