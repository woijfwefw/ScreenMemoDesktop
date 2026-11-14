/**
 * 模型输出 → 落库结构（B1 / B2，prompt.md §6 的修复表）。只有标题和正文都为空才失败；其余问题都修好并记进 warnings。
 */
import { describe, expect, it } from "vitest";
import { EMPTY_SUMMARY_ERROR, cleanNarrative, cleanTitleText, finalizeSegmentV2 } from "./segmentFinalize";

const T = (h: number, m: number, s = 0) => new Date(2026, 11, 1, h, m, s).getTime();
const samples = [0, 1, 2, 3].map((i) => ({ id: 500 + i, capturedAt: T(14, 20, i * 20), appId: i < 2 ? "excel" : "outlook" }));
const appName = (id: string | null) => (id === "excel" ? "Excel" : id === "outlook" ? "Outlook" : "?");
const opts = (lang = "zh-Hans") => ({ lang, appName, segEnd: T(14, 25) });
const fin = (raw: Record<string, unknown>, lang = "zh-Hans") => finalizeSegmentV2(raw, samples, opts(lang));
const base = {
  title: "核对报销表并回复财务",
  overall_summary: "在 Excel 里补录了两张票，然后回复了财务的邮件。",
  steps: [
    { from_image: "#1", to_image: "#2", label: "补录出租车票", detail: "合计改成 12,480 元", highlight: false },
    { from_image: "#3", to_image: "#4", label: "回复财务邮件", detail: "", highlight: true },
  ],
  entities: [{ type: "person", name: "李娜", note: "财务" }],
  notes: [],
  key_actions: [{ type: "upload", app: "Outlook", ref_image: "#4", detail: "附上报销表" }],
  categories: ["office", "email"],
  frames: [{ image: "#1" }],
  image_descriptions: [{ from_file: "#1", to_file: "#4", description: "表格和邮件", keywords: ["报销"] }],
};

describe("落库结构（B2）", () => {
  it("v / lang / 帧 id / 每一步的起止时间 / 敏感操作的时间 / output_text", () => {
    const r = fin(base);
    const s = r.structured;
    expect(s.v).toBe(2);
    expect(s.lang).toBe("zh-Hans");
    expect(s.steps[0]).toMatchObject({ from_frame: "500", to_frame: "501", start_ms: T(14, 20), end_ms: T(14, 20, 40) });
    expect(s.steps[1]).toMatchObject({ start_ms: T(14, 20, 40), end_ms: T(14, 25), highlight: true });
    expect(s.key_actions[0]).toMatchObject({ ref_image: "503", ref_ms: T(14, 21), ref_time: "14:21:00" });
    expect(s.apps).toEqual(["Excel", "Outlook"]);
    expect(s.warnings).toEqual([]);
    expect(r.outputText).toBe(`${s.title}\n${s.overall_summary}`);
    expect(JSON.parse(r.categoriesJson)).toEqual(["office", "email"]);
  });
});

describe("只有标题和正文都空才失败（B1）", () => {
  it("都空 / 都是 null：抛空摘要", () => {
    expect(() => fin({ ...base, title: "", overall_summary: "null" })).toThrow(EMPTY_SUMMARY_ERROR);
  });
  it("没有标题：取正文第一句", () => {
    const s = fin({ ...base, title: "" }).structured;
    expect(s.title).toBe("在 Excel 里补录了两张票，然后回复了财务的邮件");
    expect(s.warnings).toContain("title_from_summary");
  });
  it("没有正文：正文空着（不把标题再抄一遍），output_text 仍是标题", () => {
    const r = fin({ ...base, overall_summary: "" });
    expect(r.structured.overall_summary).toBe("");
    expect(r.outputText).toBe("核对报销表并回复财务");
    expect(r.structured.warnings).toContain("summary_empty");
  });
  it("逐图描述漏图：记 desc_coverage，不失败", () => {
    const s = fin({ ...base, image_descriptions: [{ from_file: "#1", to_file: "#2", description: "表格", keywords: [] }] }).structured;
    expect(s.warnings).toContain("desc_coverage:#3,#4");
    expect(s.image_descriptions).toHaveLength(1);
  });
  it("越界的步骤夹回最近的一张（标签留着），序号写坏的才丢", () => {
    const s = fin({ ...base, steps: [{ from_image: "#9", to_image: "#12", label: "越界", detail: "", highlight: false }, { from_image: "abc", label: "坏的" }] }).structured;
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0]).toMatchObject({ label: "越界", from_frame: "503", to_frame: "503" });
    expect(s.warnings).toContain("bad_ref");
  });
  it("实体类型 / 类别不在词表里：修成 other / 同义词的键", () => {
    const s = fin({ ...base, entities: [{ type: "website", name: "MDN" }, { type: "spaceship", name: "Serenity" }], categories: ["办公", "邮件", "weird"] }).structured;
    expect(s.entities.map((e) => e.type)).toEqual(["page", "other"]);
    expect(s.categories).toEqual(["office", "email"]);
    expect(s.warnings).toEqual(expect.arrayContaining(["entity_type", "category"]));
  });
  it("没选代表截图：按逐图描述推一张", () => {
    const s = fin({ ...base, frames: [] }).structured;
    expect(s.frames.length).toBeGreaterThan(0);
    expect(s.warnings).toContain("frames_derived");
  });
  it("和应用同名的实体不算（应用本身不是「涉及」）", () => {
    expect(fin({ ...base, entities: [{ type: "other", name: "Excel" }] }).structured.entities).toEqual([]);
  });
});

describe("文本清理", () => {
  it("标题去掉时间区间、主语、句末标点", () => {
    expect(cleanTitleText("14:20–14:25 用户在 B 站看视频。")).toBe("在 B 站看视频");
    expect(cleanTitleText("The user reviewed the Q4 roadmap.")).toBe("Reviewed the Q4 roadmap");
    expect(cleanTitleText("User opened the settings page")).toBe("Opened the settings page");
  });
  it("「User …」开头的正常标题不动（设计 / 研究用户常见）", () => {
    expect(cleanTitleText("User interviews with 3 participants")).toBe("User interviews with 3 participants");
    expect(cleanTitleText("User settings page redesign")).toBe("User settings page redesign");
    expect(cleanTitleText("User onboarding flow")).toBe("User onboarding flow");
  });
  it("代码里的泛型、JSX 组件名、__init__.py 不被当成 Markdown / HTML 删掉", () => {
    expect(cleanNarrative("Changed `Vec<String>` to `&[str]` in `parser.rs` and renamed the `<Button>` component.", "en")).toBe(
      "Changed Vec<String> to &[str] in parser.rs and renamed the <Button> component.",
    );
    expect(cleanTitleText("Fix Vec<String> parsing in `parser.rs`")).toBe("Fix Vec<String> parsing in parser.rs");
    expect(cleanNarrative("修复 __init__.py 里 List<int> 的导入，**顺便**改了 2*3 的注释。", "zh-Hans")).toBe("修复 __init__.py 里 List<int> 的导入，顺便改了 2*3 的注释。");
  });
  it("正文里的列表合成一段，空行分段保留", () => {
    expect(cleanNarrative("第一段。\n\n- 甲\n- 乙", "zh-Hans")).toBe("第一段。\n\n甲；乙");
  });
  it("秘密信息兜底遮蔽", () => {
    const s = fin({ ...base, overall_summary: "输入验证码 482913 登录了邮箱。" }).structured;
    expect(s.overall_summary).toBe("输入验证码 •••••• 登录了邮箱。");
  });
  it("明显不是输出语言：只记 lang_mismatch，不改内容", () => {
    const s = fin({ ...base, title: "Reconcile expenses", overall_summary: "Added two receipts and replied to Finance." }).structured;
    expect(s.warnings).toContain("lang_mismatch");
    expect(s.title).toBe("Reconcile expenses");
  });
});
