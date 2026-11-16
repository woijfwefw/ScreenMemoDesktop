/**
 * 动态摘要发给 AI 前按排除网站收窄（segmentExclusion.ts 的纯函数部分）和 seen_frames 的读取（segmentResult.ts）。
 * 工具接线和历史重放在 agentBrowser.flow.test.ts。
 */
import { describe, expect, it } from "vitest";
import { idsInRange, rangeTouches, redactSegmentText } from "./segmentExclusion";
import { readV2, seenFramesOf } from "./segmentResult";

const V2 = {
  v: 2,
  lang: "en",
  title: "Banking and notes",
  overall_summary: "Checked the balance (4,812.33), then wrote notes.",
  steps: [
    { from_frame: "10", to_frame: "12", start_ms: 1, end_ms: 2, label: "notes", detail: "", highlight: false },
    { from_frame: "13", to_frame: "15", start_ms: 2, end_ms: 3, label: "balance 4,812.33", detail: "", highlight: false },
    { to_frame: "16", start_ms: 3, end_ms: 4, label: "merged step without a start frame", detail: "", highlight: false },
  ],
  entities: [{ type: "org", name: "Example Bank" }],
  notes: ["balance 4,812.33"],
  key_actions: [{ type: "pay", app: "Chrome", detail: "paid 500" }],
  categories: ["finance"],
  frames: [{ frame: "14", note: "balance page" }, { frame: "11", note: "notes" }],
  image_descriptions: [
    { from_file: "10", to_file: "12", description: "notes app" },
    { from_file: "15", to_file: "13", description: "bank statement" },
    { from_file: "x", to_file: "y", description: "unreadable range" },
  ],
  apps: ["Google Chrome"],
  warnings: [],
  originals: [{ title: "Banking", overall_summary: "balance 4,812.33", steps: [], entities: [], notes: [], key_actions: [], categories: [], frames: [], lang: "en", v: 2, start_ms: 0, end_ms: 1 }],
  seen_frames: ["10", "11", "12", "13", "14", "15"],
};

describe("rangeTouches", () => {
  it("截图 id 范围（顺序不限、to 缺省 = from）覆盖到排除的帧；读不出范围算覆盖", () => {
    const ex = new Set([14]);
    expect(rangeTouches("13", "15", ex)).toBe(true);
    expect(rangeTouches("15", "13", ex)).toBe(true);
    expect(rangeTouches("10", "12", ex)).toBe(false);
    expect(rangeTouches("14", undefined, ex)).toBe(true);
    expect(rangeTouches(10, null, ex)).toBe(false);
    expect(rangeTouches("x", "12", ex)).toBe(true);
    expect(rangeTouches(undefined, undefined, ex)).toBe(true);
  });

  it("idsInRange：落在范围里的那些（规则同 rangeTouches）；读不出范围时是全部", () => {
    const ids = [10, 14, 16];
    expect(idsInRange("13", "15", ids)).toEqual([14]);
    expect(idsInRange("15", "10", ids)).toEqual([10, 14]);
    expect(idsInRange("16", undefined, ids)).toEqual([16]);
    expect(idsInRange(12, null, ids)).toEqual([]);
    expect(idsInRange("#13", "15", ids)).toEqual(ids);
    expect(idsInRange("13", "y", ids)).toEqual(ids);
    expect(idsInRange(undefined, undefined, [])).toEqual([]);
    for (const [from, to] of [["13", "15"], ["10", "12"], ["x", "1"], [17, null]] as const) {
      expect(idsInRange(from, to, ids).length > 0).toBe(rangeTouches(from, to, new Set(ids)));
    }
  });
});

describe("redactSegmentText", () => {
  const json = JSON.stringify(V2);

  it("没有排除的帧：照发，只去掉 seen_frames", () => {
    const r = redactSegmentText({ outputText: "Banking and notes", structuredJson: json }, new Set());
    expect(r.withheld).toBe(false);
    expect(r.outputText).toBe("Banking and notes");
    const s = JSON.parse(r.structuredJson);
    expect(s.seen_frames).toBeUndefined();
    expect(s.overall_summary).toBe(V2.overall_summary);
  });

  it("有：标题、正文、涉及、记下的、敏感操作、类别、合并前原文、output_text 不发；经过、描述、代表截图只留不涉及那些帧的", () => {
    const r = redactSegmentText({ outputText: "Banking and notes\nChecked the balance", structuredJson: json }, new Set([14]));
    expect(r.withheld).toBe(true);
    expect(r.outputText).toBe("");
    expect(r.descriptions).toBe(2);
    const s = JSON.parse(r.structuredJson);
    expect(Object.keys(s).sort()).toEqual(["apps", "frames", "image_descriptions", "lang", "steps", "v"]);
    expect(s.steps.map((x: any) => x.label)).toEqual(["notes"]);
    expect(s.image_descriptions.map((d: any) => d.description)).toEqual(["notes app"]);
    expect(s.frames).toEqual([{ frame: "11", note: "notes" }]);
    for (const secret of ["4,812.33", "Example Bank", "paid 500", "finance", "Banking", "bank statement"]) {
      expect(r.structuredJson).not.toContain(secret);
    }
  });

  it("老格式、读不出来（被截断的历史结果）：没法拆，整条不发", () => {
    const legacy = redactSegmentText(
      { outputText: "## 概要\n网银", structuredJson: JSON.stringify({ overall_summary: "网银", image_descriptions: [{ from_file: "1", description: "x" }] }) },
      new Set([1]),
    );
    expect(legacy).toEqual({ outputText: "", structuredJson: "", withheld: true, descriptions: 1 });
    const cut = redactSegmentText({ outputText: "t", structuredJson: json.slice(0, 200) }, new Set([14]));
    expect(cut).toEqual({ outputText: "", structuredJson: "", withheld: true, descriptions: 0 });
  });
});

describe("seen_frames", () => {
  it("读出写文字时看过的截图 id；老数据、不是 v2、有坏项时为 null（按全部样本算）", () => {
    expect(seenFramesOf(JSON.stringify(V2))).toEqual([10, 11, 12, 13, 14, 15]);
    expect(seenFramesOf(JSON.stringify({ ...V2, seen_frames: undefined }))).toBeNull();
    expect(seenFramesOf(JSON.stringify({ ...V2, v: 1 }))).toBeNull();
    expect(seenFramesOf(JSON.stringify({ ...V2, seen_frames: ["1", "#2"] }))).toBeNull();
    expect(seenFramesOf(JSON.stringify({ ...V2, seen_frames: "1,2" }))).toBeNull();
    expect(seenFramesOf(JSON.stringify({ ...V2, seen_frames: [] }))).toEqual([]);
    expect(seenFramesOf(null)).toBeNull();
    expect(readV2(JSON.stringify(V2))?.seen_frames).toEqual(V2.seen_frames);
  });
});
