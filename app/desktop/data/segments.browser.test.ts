/**
 * day_segments({ activity: true }) 的窗口聚合：装了浏览器扩展时网页按网址聚合、带域名；
 * 对不上网址的帧（别的应用、事件之前的帧）照旧按窗口标题。临时数据目录里的新库，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { blankRow, insertRows, readPolicy, rowsFor } from "../browser/record.js";
import { segmentCommands } from "./segments.js";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 14, h, m, s).getTime();
const DAY = "2026-11-14";

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-seg-browser-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  const shot = db.prepare(
    "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES ('d1', ?, ?, ?, ?, ?)",
  );
  const frames: [number, string, string][] = [
    // 扩展连上之前：只有窗口标题
    [T(9, 0, 5), "chrome.exe", "Earlier page - Google Chrome"],
    [T(9, 0, 30), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 0, 35), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 0, 40), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 1, 30), "chrome.exe", "例子 - Google Chrome"],
    [T(9, 2, 0), "code.exe", "main.ts - app - Visual Studio Code"],
  ];
  frames.forEach(([at, app, title], i) => shot.run(at, `f/${i}.webp`, `h${i}`, app, title));
  db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'pending')").run(T(9, 0), T(9, 5));

  const ctx = { deviceId: "d1", source: "profile-a", sessionId: "s1", browser: "chrome" };
  const policy = readPolicy({});
  const write = (event: Record<string, unknown>, ts: number) => insertRows(db, ctx, rowsFor({ ...event, ts }, policy, ts), ts);
  insertRows(db, ctx, [blankRow(T(9, 0, 20), "hello")], T(9, 0, 20));
  write({ kind: "checkpoint", windows: [{ windowId: 1, focused: true, tab: { id: 3, windowId: 1, url: "https://github.com/acme/app/pulls", title: "Pull requests · acme/app" } }] }, T(9, 0, 21));
  write({ kind: "tab_activated", focused: true, tab: { id: 4, windowId: 1, url: "https://例子.测试/页面", title: "例子" } }, T(9, 1, 20));
  db.close();
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("day_segments 活动聚合 + 浏览器事件", () => {
  it("对上网址的帧按网址聚合（标签标题、Unicode 域名），其余照旧是窗口标题", () => {
    const [seg] = segmentCommands.day_segments({ day: DAY, activity: true });
    expect(seg.frameCount).toBe(6);
    expect(seg.titles).toEqual([
      { appId: "chrome.exe", title: "Pull requests · acme/app", frames: 3, url: "https://github.com/acme/app/pulls", domain: "github.com" },
      { appId: "chrome.exe", title: "Earlier page - Google Chrome", frames: 1 },
      { appId: "chrome.exe", title: "例子", frames: 1, url: "https://xn--fsqu00a.xn--0zwm56d/%E9%A1%B5%E9%9D%A2", domain: "例子.测试" },
      { appId: "code.exe", title: "main.ts - app - Visual Studio Code", frames: 1 },
    ]);
  });

  it("不带 activity 的调用方不付这次聚合", () => {
    const [seg] = segmentCommands.day_segments({ day: DAY });
    expect(seg.titles).toBeUndefined();
  });
});
