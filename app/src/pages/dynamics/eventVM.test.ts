/**
 * 视图模型：v2 结果原样映射（时间、节点、涉及、记下的、敏感操作、原始事件），
 * 老格式（三小节 Markdown、合并标记、手机导入的走样）经适配后也有标题 / 正文 / 经过 / 记下的 / 窗口 / 原始事件。
 */
import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { eventVMOf, flagsIn, legacySteps, stepFrames, toEventVM } from "./eventVM";

const at = (h: number, m: number, s = 0) => new Date(2026, 10, 10, h, m, s).getTime();
const appName = (id: string | null) => (id ? id.replace(/\.exe$/i, "") : "未知");

const frame = (id: number, capturedAt: number, appId: string | null = "Code.exe", windowTitle: string | null = null): FrameRow => ({
  id,
  capturedAt,
  absPath: "",
  appId,
  ocrText: null,
  deviceId: "dev",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  windowTitle,
});

function seg(over: Partial<SegmentRow> & { json?: unknown; text?: string | null } = {}): SegmentRow {
  const { json, text, ...rest } = over;
  return {
    id: 7,
    startTime: at(14, 0),
    endTime: at(14, 5),
    status: "completed",
    error: null,
    result: {
      aiProvider: "p",
      aiModel: "m",
      outputText: text ?? null,
      structuredJson: json === undefined ? null : typeof json === "string" ? json : JSON.stringify(json),
      categories: null,
    },
    samples: [],
    samplesTotal: 0,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
    ...rest,
  };
}

const V2 = {
  v: 2,
  lang: "zh-Hans",
  title: "线性代数网课：求特征值的例题",
  overall_summary: "接着上线性代数网课，边听边记笔记。\n\n中途看了第七章作业的要求。",
  steps: [
    { from_frame: "101", to_frame: "104", start_ms: at(14, 0, 0), end_ms: at(14, 1, 0), label: "听例题讲解", detail: "3×3 矩阵", highlight: false },
    { from_frame: "105", to_frame: "106", start_ms: at(14, 1, 20), end_ms: at(14, 1, 40), label: "查看作业要求", detail: "", highlight: true },
  ],
  entities: [{ type: "person", name: "王老师", note: "主讲" }, { type: "weird", name: "第七章习题" }],
  notes: ["第七章作业共 8 题"],
  key_actions: [{ type: "download", app: "Chrome", ref_image: "105", ref_ms: at(14, 1, 30), ref_time: "14:01:30", detail: "下载课件" }],
  categories: ["study", "browsing"],
  frames: [{ frame: "102", note: "课件" }],
  image_descriptions: [],
  apps: ["腾讯会议"],
  warnings: [],
};

describe("v2", () => {
  it("标题、分段的正文、经过、节点、涉及、记下的、敏感操作、类别、代表截图", () => {
    const vm = toEventVM(seg({ json: V2 }), appName)!;
    expect(vm.v).toBe(2);
    expect(vm.legacy).toBe(false);
    expect(vm.title).toBe("线性代数网课：求特征值的例题");
    expect(vm.narrative).toEqual(["接着上线性代数网课，边听边记笔记。", "中途看了第七章作业的要求。"]);
    expect(vm.steps.map((s) => [s.start, s.end, s.label, s.highlight, s.timed])).toEqual([
      [at(14, 0), at(14, 1), "听例题讲解", false, true],
      [at(14, 1, 20), at(14, 1, 40), "查看作业要求", true, true],
    ]);
    expect(vm.steps[0].frameIds).toEqual(["101", "104"]);
    expect(vm.chips).toEqual([{ at: at(14, 1, 20), label: "查看作业要求", stepIndex: 1 }]);
    // 认不出的实体类型落到 other
    expect(vm.entities).toEqual([
      { type: "person", name: "王老师", note: "主讲" },
      { type: "other", name: "第七章习题" },
    ]);
    expect(vm.windows).toEqual([]);
    // 没有浏览器扩展的网址：没有「网页」
    expect(vm.pages).toEqual([]);
    expect(vm.notes).toEqual(["第七章作业共 8 题"]);
    expect(vm.flags).toEqual([{ time: at(14, 1, 30), type: "download", detail: "下载课件", app: "Chrome", frameId: "105" }]);
    // 键 → 中文原文（界面再 t()），标记 i18n
    expect(vm.cats).toEqual([
      { label: "学习", i18n: true },
      { label: "浏览", i18n: true },
    ]);
    expect(vm.frames).toEqual([{ frameId: "102", note: "课件" }]);
    expect(vm.originals).toEqual([]);
    expect(vm.lang).toBe("zh-Hans");
  });

  it("没有 ref_ms 的敏感操作按 ref_time 换算；按时间排，没有时间的放最后", () => {
    const vm = toEventVM(
      seg({
        json: {
          ...V2,
          key_actions: [
            { type: "login", app: "A", detail: "无时间" },
            { type: "pay", app: "B", ref_time: "14:03:00", detail: "付款" },
            { type: "upload", app: "C", ref_ms: at(14, 2), detail: "上传" },
          ],
        },
      }),
      appName,
    )!;
    expect(vm.flags.map((f) => f.detail)).toEqual(["上传", "付款", "无时间"]);
    expect(vm.flags[1].time).toBe(at(14, 3));
    expect(Number.isNaN(vm.flags[2].time)).toBe(true);
  });

  it("合并事件：originals 按时间排，老格式转来的原始事件从 Markdown 补标题 / 时间", () => {
    const vm = toEventVM(
      seg({
        merged: true,
        json: {
          ...V2,
          originals: [
            { id: 2, start_ms: at(14, 5), end_ms: at(14, 10), title: "第二段", overall_summary: "后来的事。", v: 2, lang: "zh-Hans" },
            {
              start_ms: null,
              end_ms: null,
              title: "",
              overall_summary: "",
              v: 1,
              lang: "zh-Hans",
              legacy_markdown: "在 Claude 里整理说明。随后回群消息。\n\n## 关键操作\n- 14:00:10-14:02:00：整理说明\n- 14:03 回复群消息",
            },
          ],
        },
      }),
      appName,
    )!;
    expect(vm.originals.map((o) => o.title)).toEqual(["在 Claude 里整理说明", "第二段"]);
    expect(vm.originals[0].start).toBe(at(14, 0, 10));
    expect(vm.originals[0].end).toBe(at(14, 3) + 59_999);
    expect(vm.originals[0].legacyMarkdown).toContain("## 关键操作");
    expect(vm.originals[1]).toMatchObject({ id: 2, start: at(14, 5), end: at(14, 10), narrative: ["后来的事。"] });
  });

  it("网页：只取浏览器扩展对上了网址的条目（带帧 id），窗口标题仍由「涉及」代替", () => {
    const vm = toEventVM(
      seg({
        json: V2,
        titles: [
          { appId: "Code.exe", title: "App.tsx - repo", frames: 9 },
          { appId: "chrome.exe", title: "Pull requests · acme/app", frames: 5, url: "https://github.com/acme/app/pulls", domain: "github.com", frameIds: [1, 2, 3, 4, 5] },
          { appId: "chrome.exe", title: "新标签页", frames: 2, url: "https://example.org/", domain: "example.org", frameIds: [6, 7] },
          { appId: "chrome.exe", title: "Pull requests · acme/app - Google Chrome", frames: 1, frameIds: [8] },
        ],
      }),
      appName,
    )!;
    expect(vm.windows).toEqual([]);
    expect(vm.pages).toEqual([
      // 同名的窗口标题帧并进来（帧数、帧 id 一起）
      { appId: "chrome.exe", title: "Pull requests · acme/app", url: "https://github.com/acme/app/pulls", domain: "github.com", frameIds: [1, 2, 3, 4, 5, 8] },
      // 泛化标题换成域名
      { appId: "chrome.exe", title: "example.org", url: "https://example.org/", domain: "example.org", frameIds: [6, 7] },
    ]);
  });

  it("网页最多 8 条：从全部条目里挑带网址的，不被前面的窗口标题挤掉", () => {
    const titles = [
      ...Array.from({ length: 8 }, (_, i) => ({ appId: "Code.exe", title: `file${i}.ts`, frames: 20 - i })),
      ...Array.from({ length: 10 }, (_, i) => ({ appId: "chrome.exe", title: `Page ${i}`, frames: 10 - i, url: `https://p${i}.example/`, domain: `p${i}.example` })),
    ];
    const vm = toEventVM(seg({ json: V2, titles }), appName)!;
    expect(vm.pages.map((p) => p.title)).toEqual(["Page 0", "Page 1", "Page 2", "Page 3", "Page 4", "Page 5", "Page 6", "Page 7"]);
  });

  it("待归纳 / 失败 / 空摘要没有视图模型", () => {
    expect(toEventVM(seg({ status: "pending", result: null }), appName)).toBeNull();
    expect(toEventVM(seg({ status: "failed", json: V2 }), appName)).toBeNull();
    expect(toEventVM(seg({ json: { ...V2, title: "", overall_summary: "" } }), appName)).toBeNull();
  });

  it("按段对象缓存：同一个对象只解析一次，appName 变了重算", () => {
    const s = seg({ json: V2 });
    const a = eventVMOf(s, appName);
    expect(eventVMOf(s, appName)).toBe(a);
    expect(eventVMOf(s, (id) => String(id))).not.toBe(a);
  });
});

describe("老格式", () => {
  const md = [
    "14:00:05–14:04:50 期间，在 Claude 里整理时间线右栏的实现说明。随后切到 Telegram 回复群消息。",
    "",
    "## 关键操作",
    "- 14:00:05-14:01:30：在 Claude 中修改布局章节，补上对齐规则",
    "- 14:02 切到 Telegram",
    "- 14:03:10-14:04:50：回到 Claude 收尾",
    "- 没写时间的一条",
    "## 主要活动",
    "- 撰写说明（Claude）",
    "## 重点内容",
    "- 右栏与侧栏互斥",
    "- 小时标题吸顶",
  ].join("\n");
  const samples = [frame(1, at(14, 0, 10), "Claude.exe", "Claude"), frame(2, at(14, 2, 5), "Telegram.exe", "群聊 (3)"), frame(3, at(14, 4), "Claude.exe", "Claude")];

  it("标题 / 正文沿用右栏的切法，关键操作 → 经过，重点内容 → 记下的，窗口标题 → 窗口", () => {
    const vm = toEventVM(seg({ json: { overall_summary: md, categories: ["开发", "聊天"] }, samples }), appName)!;
    expect(vm.v).toBe(1);
    expect(vm.legacy).toBe(true);
    expect(vm.title).toBe("在 Claude 里整理时间线右栏的实现说明");
    expect(vm.narrative).toEqual(["随后切到 Telegram 回复群消息。"]);
    expect(vm.steps.map((s) => [s.label, s.detail, s.timed])).toEqual([
      ["在 Claude 中修改布局章节", "补上对齐规则", true],
      ["切到 Telegram", "", true],
      ["回到 Claude 收尾", "", true],
      ["没写时间的一条", "", false],
    ]);
    // 没写结束：到下一条的开始；最后一条有结束就用它
    expect(vm.steps[1].start).toBe(at(14, 2));
    expect(vm.steps[1].end).toBe(at(14, 3, 10));
    expect(vm.steps[2].end).toBe(at(14, 4, 50) + 999);
    expect(vm.notes).toEqual(["右栏与侧栏互斥", "小时标题吸顶"]);
    expect(vm.entities).toEqual([]);
    expect(vm.windows.map((w) => w.title)).toEqual(["群聊"]);
    // 后端没给聚合：数样本，帧 id 是那几张样本
    expect(vm.windows[0].frameIds).toEqual([2]);
    // 老格式的网页留在「窗口」里，不另列「网页」
    expect(vm.pages).toEqual([]);
    // 老数据的中文标签原样显示
    expect(vm.cats).toEqual([
      { label: "开发", i18n: false },
      { label: "聊天", i18n: false },
    ]);
    expect(vm.rawMarkdown).toBe(md);
    // 没有「关键」标记：首末两步加均匀挑的（只挑有时间的）
    expect(vm.chips.map((c) => c.stepIndex)).toEqual([0, 1, 2]);
    // 没有逐图描述：1/6、1/2、5/6 处的样本，封面在中间
    expect(vm.frames.map((f) => f.frameId)).toEqual(["2", "1", "3"]);
  });

  it("合并标记拆成原始事件：时间来自各自的关键操作，标题是开场白第一句", () => {
    const merged = [
      "整个下午在推进时间线重设计。",
      "",
      "<!--sm:original-->",
      "",
      "在 Claude 里写说明。",
      "",
      "## 关键操作",
      "- 14:00:05-14:02:00：写说明",
      "",
      "<!--sm:original-->",
      "",
      "## 关键操作",
      "- 14:03:00-14:04:00：看视频，顺便回消息",
    ].join("\n");
    const vm = toEventVM(seg({ merged: true, json: { overall_summary: merged } }), appName)!;
    expect(vm.title).toBe("整个下午在推进时间线重设计");
    expect(vm.originals).toHaveLength(2);
    expect(vm.originals[0]).toMatchObject({ start: at(14, 0, 5), end: at(14, 2) + 999, title: "在 Claude 里写说明", narrative: ["在 Claude 里写说明。"] });
    // 没有开场白：标题退到第一条关键操作（去掉时间）
    expect(vm.originals[1].title).toBe("看视频，顺便回消息");
    expect(vm.originals[1].narrative).toEqual([]);
    expect(vm.rawMarkdown).toBe("整个下午在推进时间线重设计。");
  });

  it("各种走样都有标题：只有一句话、没有 structured、直接从小节开始、字符串 \"null\"", () => {
    const variants: SegmentRow[] = [
      seg({ json: { overall_summary: "只有一句话。" } }),
      seg({ text: "在 VS Code 里修改 App.tsx。顺手跑了测试。" }),
      seg({ json: { overall_summary: "## 主要活动\n- 写代码\n- 跑测试", categories: ["开发"] } }),
      seg({ json: { overall_summary: "null" }, text: "从 outputText 读。" }),
      seg({ json: "not json", text: "坏掉的 JSON 也能读。" }),
    ];
    for (const s of variants) {
      const vm = toEventVM(s, appName);
      expect(vm?.title, JSON.stringify(s.result)).toBeTruthy();
      expect(vm?.legacy).toBe(true);
    }
  });

  it("开场白只有一句（就是标题）：正文不重复标题，退到主要活动；都没有就是空的", () => {
    const one = toEventVM(seg({ json: { overall_summary: "和 Claude 一起审阅卡片布局。\n\n## 主要活动\n- 审阅说明\n- 改 CSS" } }), appName)!;
    expect(one.title).toBe("和 Claude 一起审阅卡片布局");
    expect(one.narrative).toEqual(["审阅说明；改 CSS"]);
    const bare = toEventVM(seg({ json: { overall_summary: "只有一句话。" } }), appName)!;
    expect(bare.title).toBe("只有一句话");
    expect(bare.narrative).toEqual([]);
  });

  it("legacySteps：没有结束时间的最后一条到段末", () => {
    const steps = legacySteps(["14:01 打开设置", "14:03 关掉设置"], at(14, 0), at(14, 5));
    expect(steps.map((s) => [s.start, s.end])).toEqual([
      [at(14, 1), at(14, 3)],
      [at(14, 3), at(14, 5)],
    ]);
  });
});

describe("经过里的截图 / 敏感操作", () => {
  it("stepFrames：老格式（写着的时刻）含两端；没有时间的步骤没有截图", () => {
    const ordered = [frame(1, at(14, 0)), frame(2, at(14, 1)), frame(3, at(14, 2)), frame(4, at(14, 3))];
    expect(stepFrames({ start: at(14, 1), end: at(14, 2), timed: true, frameIds: [] }, ordered).map((f) => f.id)).toEqual([2, 3]);
    expect(stepFrames({ start: NaN, end: NaN, timed: false, frameIds: [] }, ordered)).toEqual([]);
  });
  it("stepFrames：v2 的 end 是下一步的第一张，不算进这一步", () => {
    const ordered = [frame(1, at(14, 0)), frame(2, at(14, 1)), frame(3, at(14, 2)), frame(4, at(14, 3))];
    expect(stepFrames({ start: at(14, 0), end: at(14, 2), timed: true, frameIds: ["1", "2"] }, ordered).map((f) => f.id)).toEqual([1, 2]);
    expect(stepFrames({ start: at(14, 2), end: at(14, 2), timed: true, frameIds: ["3"] }, ordered).map((f) => f.id)).toEqual([3]);
  });
  it("flagsIn：落在这一步时间里的敏感操作", () => {
    const flags = [
      { time: at(14, 1, 30), type: "download", detail: "a", app: "" },
      { time: NaN, type: "login", detail: "b", app: "" },
      { time: at(14, 4), type: "pay", detail: "c", app: "" },
    ];
    expect(flagsIn(flags, at(14, 1), at(14, 2)).map((f) => f.detail)).toEqual(["a"]);
    expect(flagsIn(flags, NaN, NaN)).toEqual([]);
  });
});

describe("老格式：正文不重复标题（升级后每个老用户最先看到的就是这些卡片）", () => {
  it("开场白只有一句（就是标题）：正文退到主要活动", () => {
    const md = "和 Claude 一起审阅卡片布局的实现说明。\n\n## 关键操作\n- 14:00:00-14:04:00：审阅说明\n\n## 主要活动\n- 审阅卡片布局\n\n## 重点内容\n- 改成两列";
    const vm = toEventVM(seg({ text: md, json: { overall_summary: md, categories: ["开发"] } }), appName)!;
    expect(vm.title).toBe("和 Claude 一起审阅卡片布局的实现说明");
    expect(vm.narrative).toEqual(["审阅卡片布局"]);
  });
  it("摘要以标题开头：只留标题后面的部分", () => {
    const md = "在 Excel 核对报销表，然后回复了财务的邮件。随后整理了附件。\n\n## 关键操作\n- 14:00:00-14:04:00：核对";
    const vm = toEventVM(seg({ text: md, json: { overall_summary: md } }), appName)!;
    expect(vm.narrative.join("")).not.toMatch(new RegExp(`^${vm.title}`));
    expect(vm.narrative.join("")).toContain("整理了附件");
  });
});

describe("离开电脑", () => {
  it("类别只有 idle（或 idle + system）时 idle = true，卡片默认收成一行", () => {
    const vm = toEventVM(seg({ json: { ...V2, title: "离开电脑", overall_summary: "屏幕一直停在锁屏界面。", steps: [], categories: ["idle"] } }), appName)!;
    expect(vm.idle).toBe(true);
    expect(toEventVM(seg({ json: { ...V2, categories: ["idle", "video"] } }), appName)!.idle).toBe(false);
  });
});
