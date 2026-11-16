/**
 * AI 对话筛「排除的网站」用的轻量读取（aiFrames.ts）：只给帧 id 和拍摄时间，不读 OCR 全文和区域坐标；
 * 一段动态的 seen_frames（原样）、现在的样本、结果里引用到的帧；删掉的帧从 frames 里消失，记下的 / 引用到的 id 还在，
 * AI 一侧据此知道「这段看过的截图有删掉的」。临时数据目录里的新库，不碰真实数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));
vi.mock("../shared/runtime.js", () => ({ nativeModule: () => ({}) }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../shared/db.js";
import { aiFrameCommands } from "./aiFrames.js";
import { mediaCommands } from "./media.js";
import { segmentCommands } from "./segments.js";

const T0 = new Date(2026, 10, 12, 14, 0).getTime();
const at = (id: number) => T0 + id * 60_000;

/** 加了排除规则之前归纳的一段：1–3 是网银（Chrome），4–6 是 VS Code；seen_frames 记着全部 6 张 */
const SEEN = {
  v: 2,
  title: "网银和写代码",
  overall_summary: "查看余额 4,812.33，然后在 VS Code 改代码。",
  steps: [{ from_frame: "1", to_frame: "3", label: "查看余额" }, { from_frame: "4", to_frame: "6", label: "改代码" }],
  seen_frames: ["1", "2", "3", "4", "5", "6"],
};
/** 老数据（没有 seen_frames）：引用写在经过、敏感操作、代表截图、逐图描述和合并前原文里；"#9" 这种不是帧 id 的不算 */
const OLD = {
  v: 2,
  title: "老数据",
  steps: [{ from_frame: "11", to_frame: "12", label: "a" }],
  key_actions: [{ type: "pay", ref_image: "13", detail: "x" }],
  frames: [{ frame: "14" }, { frame: "#9" }],
  image_descriptions: [{ from_file: "15", to_file: "16", description: "d" }],
  originals: [{ title: "o", steps: [{ from_frame: "17", to_frame: "17", label: "b" }], frames: [{ frame: 18 }] }],
};

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-ai-frames-"));
  const db = openDatabase();
  try {
    db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows')");
    const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text, ocr_regions)
      VALUES (?, 'd1', ?, ?, ?, ?, ?, ?, ?)`);
    for (const id of [1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 16, 17, 18, 21]) {
      const app = id <= 3 ? "chrome.exe" : "code.exe";
      frame.run(id, at(id), `f/${id}.webp`, `h${id}`, app, `w${id}`, `ocr text of ${id} balance 4,812.33`, JSON.stringify([{ text: "x", box: [0, 0, 1, 1] }]));
    }
    const segment = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, 'completed')");
    const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
    const result = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, ?)");
    segment.run(1, at(1), at(6));
    [1, 2, 3, 4, 5, 6].forEach((id, i) => sample.run(1, id, i));
    result.run(1, "网银和写代码", JSON.stringify(SEEN));
    segment.run(2, at(11), at(18));
    [11, 12, 16].forEach((id, i) => sample.run(2, id, i));
    result.run(2, "老数据", JSON.stringify(OLD));
    // 三小节 Markdown 的老格式：读不出引用
    segment.run(3, at(21), at(21));
    sample.run(3, 21, 0);
    result.run(3, "## 总结\n…", "not json");
  } finally {
    db.close();
  }
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

describe("ai_frame_times", () => {
  it("只给还在的帧的 id 和拍摄时间（不带 OCR 全文、区域坐标、窗口标题），按拍摄时间排；坏的 id、重复的不算", () => {
    expect(aiFrameCommands.ai_frame_times({ ids: [5, 1, 99, 1, "x", -3] })).toEqual([
      { id: 1, capturedAt: at(1) },
      { id: 5, capturedAt: at(5) },
    ]);
    expect(aiFrameCommands.ai_frame_times({ ids: [] })).toEqual([]);
    expect(aiFrameCommands.ai_frame_times({})).toEqual([]);
  });
});

describe("ai_segment_frame_refs", () => {
  it("每段给 seen_frames（原样）、现在的样本、v2 结果里引用到的帧；不在的段不列；frames 是这些帧里还在的（只有 id 和时间）", () => {
    const out = aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1, 2, 3, 404] });
    expect(out.segments).toEqual([
      { segmentId: 1, seenFrames: ["1", "2", "3", "4", "5", "6"], sampleIds: [1, 2, 3, 4, 5, 6], refIds: [1, 3, 4, 6] },
      { segmentId: 2, seenFrames: null, sampleIds: [11, 12, 16], refIds: [11, 12, 13, 14, 15, 16, 17, 18] },
      { segmentId: 3, seenFrames: null, sampleIds: [21], refIds: [] },
    ]);
    expect(out.frames.map((f: { id: number }) => f.id)).toEqual([1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 16, 17, 18, 21]);
    expect(Object.keys(out.frames[0]).sort()).toEqual(["capturedAt", "id"]);
    expect(JSON.stringify(out)).not.toContain("4,812.33");
    expect(out.deletedNonBrowser).toEqual([]);
    expect(aiFrameCommands.ai_segment_frame_refs({ segmentIds: [] })).toEqual({ segments: [], frames: [], deletedNonBrowser: [] });
  });

  it("删掉 Chrome 的截图以后：这段还在（VS Code 的样本还在），seen_frames 照旧记着 1–3，但 frames 里已经没有它们；浏览器的帧不记成非浏览器", () => {
    expect(mediaCommands.delete_app_frames({ appId: "chrome.exe" })).toBe(3);
    const out = aiFrameCommands.ai_segment_frame_refs({ segmentIds: [1] });
    expect(out.segments).toEqual([
      { segmentId: 1, seenFrames: ["1", "2", "3", "4", "5", "6"], sampleIds: [4, 5, 6], refIds: [1, 3, 4, 6] },
    ]);
    expect(out.frames.map((f: { id: number }) => f.id)).toEqual([4, 5, 6]);
    expect(out.deletedNonBrowser).toEqual([]);
    expect(aiFrameCommands.ai_frame_times({ ids: [1, 2, 4] }).map((f: { id: number }) => f.id)).toEqual([4]);
    expect(aiFrameCommands.ai_deleted_frames({ ids: [1, 2, 3] })).toEqual({ nonBrowser: [] });
  });
});

/*
 * 历史过期（保留收藏）、按应用删截图以后：删掉的非浏览器截图记一行（deleted_nonbrowser_frames），AI 一侧据此把它们当干净的，
 * 不因此扣下留下来的那段摘要；浏览器的帧不记（删了就看不出是不是排除的网站）。
 */
describe("删掉的非浏览器截图（deletedNonBrowser / ai_deleted_frames）", () => {
  const OLD = Date.now() - 40 * 86_400_000;
  const old = (id: number) => OLD + id * 60_000;
  const marks = (segmentId: number) => {
    const db = openDatabase();
    try {
      return db.prepare("SELECT screenshot_id FROM deleted_nonbrowser_frames WHERE segment_id = ? ORDER BY screenshot_id").all(segmentId)
        .map((r) => Number(r.screenshot_id));
    } finally {
      db.close();
    }
  };

  beforeAll(() => {
    const db = openDatabase();
    try {
      const frame = db.prepare(`INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, starred)
        VALUES (?, 'd1', ?, ?, ?, ?, ?)`);
      // 段 4：40 天前在编辑器里写了 16 张（31–46，收藏了 46），中间切去 Chrome 看了一眼（47）；seen_frames 记着全部
      for (let id = 31; id <= 46; id++) frame.run(id, old(id), `f/${id}.webp`, `h${id}`, "notes.exe", id === 46 ? 1 : 0);
      frame.run(47, old(47), "f/47.webp", "h47", "chrome.exe", 0);
      // 段 5、6：之后要合并的两段（51 是邮件客户端，单独删掉；52、61、62 是表格）
      frame.run(51, T0 + 51 * 60_000, "f/51.webp", "h51", "mail.exe", 0);
      for (const id of [52, 61, 62]) frame.run(id, T0 + id * 60_000, `f/${id}.webp`, `h${id}`, "sheet.exe", 0);
      const segment = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, 'completed')");
      const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (?, ?, ?)");
      const result = db.prepare("INSERT INTO segment_results (segment_id, output_text, structured_json) VALUES (?, ?, ?)");
      const seen = (ids: number[]) => JSON.stringify({ v: 2, title: "t", seen_frames: ids.map(String) });
      const ids4 = Array.from({ length: 17 }, (_, k) => 31 + k);
      segment.run(4, old(31), old(47));
      ids4.forEach((id, i) => sample.run(4, id, i));
      result.run(4, "写笔记", seen(ids4));
      segment.run(5, T0 + 51 * 60_000, T0 + 52 * 60_000);
      [51, 52].forEach((id, i) => sample.run(5, id, i));
      result.run(5, "回邮件", seen([51, 52]));
      segment.run(6, T0 + 61 * 60_000, T0 + 62 * 60_000);
      [61, 62].forEach((id, i) => sample.run(6, id, i));
      result.run(6, "填表", seen([61, 62]));
    } finally {
      db.close();
    }
  });

  it("历史过期（保留收藏）：段 4 还在；删掉的编辑器截图记成非浏览器，删掉的 Chrome 截图没有记录（看不出是不是排除的网站）", async () => {
    const settings = { compressAfterDays: 0, compressTargetKb: 240, expireAfterDays: 30, keepStarred: true, autoMaintenance: false, lastRunAt: null };
    const result = await mediaCommands.run_history_maintenance({ settings });
    expect(result.deletedCount).toBe(16);
    const out = aiFrameCommands.ai_segment_frame_refs({ segmentIds: [4] });
    expect(out.segments[0].sampleIds).toEqual([46]);
    expect(out.frames.map((f: { id: number }) => f.id)).toEqual([46]);
    expect(out.deletedNonBrowser).toEqual(Array.from({ length: 15 }, (_, k) => 31 + k));
    expect(aiFrameCommands.ai_deleted_frames({ ids: [31, 46, 47, 999] })).toEqual({ nonBrowser: [31] });
    expect(aiFrameCommands.ai_deleted_frames({ ids: [] })).toEqual({ nonBrowser: [] });
  });

  it("合并：上一段的记录并进留下的那段（合并后的文字看过两边的截图）", () => {
    expect(mediaCommands.delete_app_frames({ appId: "mail.exe" })).toBe(1);
    expect(marks(5)).toEqual([51]);
    segmentCommands.apply_merge({
      segmentId: 6, prevSegmentId: 5, forced: false, aiProvider: "p", aiModel: "m", outputText: "回邮件、填表",
      structuredJson: JSON.stringify({ v: 2, title: "回邮件、填表", seen_frames: ["51", "52", "61", "62"] }), categories: null,
    });
    expect(marks(5)).toEqual([]);
    expect(marks(6)).toEqual([51]);
    expect(aiFrameCommands.ai_segment_frame_refs({ segmentIds: [6] }).deletedNonBrowser).toEqual([51]);
  });

  it("段整个删掉以后，它的记录跟着清掉", () => {
    expect(marks(4)).toHaveLength(15);
    expect(mediaCommands.delete_app_frames({ appId: "notes.exe" })).toBe(1);
    expect(aiFrameCommands.ai_segment_frame_refs({ segmentIds: [4] }).segments).toEqual([]);
    expect(marks(4)).toEqual([]);
  });
});
