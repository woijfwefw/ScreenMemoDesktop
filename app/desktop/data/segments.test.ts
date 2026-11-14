/**
 * 助手工具与详情抽屉用到的几条只读查询（v2 结果）：search_segments 的摘要、逐图描述按关键词搜索、segment_samples。
 * 用临时数据目录里的新库（不碰真实的 %APPDATA%），不调任何模型。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { segmentCommands } from "./segments.js";

const T = (h: number, m: number) => new Date(2026, 10, 12, h, m).getTime();

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-seg-test-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
  const shot = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES (?, 'd1', ?, ?, ?, 'steam', 'ELDEN RING')",
  );
  for (let i = 0; i < 30; i++) shot.run(1000 + i, T(20, 0) + i * 20_000, `f/${1000 + i}.webp`, `h${i}`);
  db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (1, 'd1', ?, ?, 'completed')").run(T(20, 0), T(20, 10));
  const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (1, ?, ?)");
  for (let i = 0; i < 30; i++) sample.run(1000 + i, i);
  const structured = {
    v: 2,
    lang: "zh-Hans",
    title: "玩《艾尔登法环》：挑战大树守卫",
    overall_summary: "在宁姆格福反复挑战大树守卫。",
    steps: [{ start_ms: T(20, 0), end_ms: T(20, 5), label: "第一次挑战", detail: "被击败", highlight: true }],
    entities: [{ type: "game", name: "ELDEN RING" }, { type: "person", name: "阿杰" }],
    notes: ["大树守卫在桥头"],
    key_actions: [],
    categories: ["gaming"],
    frames: [{ frame: "1003" }],
    image_descriptions: [{ from_file: "1000", to_file: "1004", description: "战斗画面", keywords: ["大树守卫", "Boss"] }],
    apps: ["Steam"],
    warnings: [],
    originals: [{ id: 7, start_ms: T(20, 0), end_ms: T(20, 5), title: "第一次挑战", overall_summary: "", steps: [], entities: [], notes: [], key_actions: [], categories: [], frames: [], lang: "zh-Hans", v: 2 }],
  };
  db.prepare("INSERT INTO segment_results (segment_id, ai_provider, ai_model, output_text, structured_json, categories) VALUES (1, 'p', 'm', ?, ?, ?)").run(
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

describe("search_segments 的摘要（v2）", () => {
  it("依次是标题、正文、经过、涉及、记下的、合并自", () => {
    const r = segmentCommands.ai_search_segments({ query: "大树守卫" });
    expect(r.totalCount).toBe(1);
    const summary: string = r.items[0].summary;
    const lines = summary.split("\n");
    expect(lines[0]).toBe("玩《艾尔登法环》：挑战大树守卫");
    expect(lines[1]).toBe("在宁姆格福反复挑战大树守卫。");
    expect(summary).toContain("经过：20:00–20:05 第一次挑战（被击败）");
    expect(summary).toContain("涉及：ELDEN RING、阿杰");
    expect(summary).toContain("记下的：大树守卫在桥头");
    expect(summary).toContain("合并自：20:00–20:05 第一次挑战");
    expect(r.items[0].categories).toEqual(["gaming"]);
  });
});

describe("ai_search_image_meta：描述或关键词命中", () => {
  it("只在 keywords 里的词也能搜到，并返回 keywords", () => {
    const r = segmentCommands.ai_search_image_meta({ query: "boss" });
    expect(r.totalCount).toBe(1);
    expect(r.items[0].keywords).toEqual(["大树守卫", "Boss"]);
    expect(r.items[0].frameIds).toEqual([1000, 1001, 1002, 1003, 1004]);
  });
  it("都不命中时没有结果", () => {
    expect(segmentCommands.ai_search_image_meta({ query: "邮件" }).totalCount).toBe(0);
  });
});

describe("segment_samples", () => {
  it("按顺序返回全部样本（不像 ai_segment_samples 那样截到 60 张）", () => {
    const frames = segmentCommands.segment_samples({ segmentId: 1 });
    expect(frames).toHaveLength(30);
    expect(frames[0].id).toBe(1000);
    expect(frames[29].id).toBe(1029);
  });
});
