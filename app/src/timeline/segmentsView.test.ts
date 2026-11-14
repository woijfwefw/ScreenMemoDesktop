/**
 * 动态 → 右栏「标题 + 摘要」。样本照着归纳提示词的真实产出写：
 * 一段无标题的开场白 + 「## 关键操作 / ## 主要活动 / ## 重点内容」三小节，
 * 以及模型常见的走样（加粗标签、开场白套话、直接从小节开始、合并标记、"null" 字符串）。
 */
import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../ai/segments";
import type { FrameRow } from "../types";
import { dayStartMs } from "./bins";
import {
  liveSegmentId,
  segmentForHour,
  splitHeadline,
  stripInlineMarkdown,
  toDaySegment,
  type DaySegment,
} from "./segmentsView";

const DAY = "2026-11-10";
const at = (h: number, m: number) => new Date(2026, 10, 10, h, m).getTime();
const MERGE_MARK = "\n\n<!--sm:original-->\n\n";

const sample = (id: number, appId: string | null): FrameRow => ({
  id,
  capturedAt: at(14, 5) + id * 1000,
  absPath: "",
  appId,
  ocrText: null,
  deviceId: "dev",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
});

function seg(over: {
  id?: number;
  status?: string;
  overall?: string | null;
  outputText?: string | null;
  categories?: string[] | null;
  rawCategories?: string | null;
  structured?: boolean;
  samples?: FrameRow[];
  start?: number;
  end?: number;
}): SegmentRow {
  const overall = over.overall ?? null;
  const structured =
    over.structured === false
      ? null
      : JSON.stringify({
          overall_summary: overall,
          apps: [],
          categories: over.categories ?? [],
          timeline: [],
          key_actions: [],
          image_descriptions: [],
        });
  return {
    id: over.id ?? 1,
    startTime: over.start ?? at(14, 5),
    endTime: over.end ?? at(14, 32),
    status: over.status ?? "completed",
    error: null,
    result: {
      aiProvider: "openai",
      aiModel: "gpt",
      outputText: over.outputText !== undefined ? over.outputText : overall,
      structuredJson: structured,
      categories: over.rawCategories ?? (over.categories ? JSON.stringify(over.categories) : null),
    },
    samples: over.samples ?? [],
    samplesTotal: over.samples?.length ?? 0,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
  };
}

/** 归纳提示词的标准产出：开场白 + 三小节 */
const STANDARD = `在 VS Code 中修改 ScreenMemo 的 App.tsx 与 theme.css，调整时间线页面的布局。同时向 Claude 询问 shadcn 风格的配色方案，并在 Chrome 中查阅 Electron 的 titleBarOverlay 文档。

## 关键操作
- 14:05:12-14:18:40：在 VS Code 中编辑 App.tsx 与 theme.css
- 14:19:02-14:26:33：向 Claude 询问 shadcn 风格的布局方案
- 14:27:10-14:32:06：查阅 Electron BrowserWindow 文档

## 主要活动
- **编码**：重构时间线页面结构
- 与 AI 讨论设计方案
- 查阅 Electron 文档

## 重点内容
- \`titleBarOverlay\` 高度改为 48px
- 采用 zinc 色板
- 活动条交互细节`;

describe("toDaySegment · 标准三小节", () => {
  it("标题 = 开场白第一句，摘要 = 余下部分", () => {
    const d = toDaySegment(seg({ overall: STANDARD, categories: ["编程", "浏览"] }))!;
    expect(d.title).toBe("在 VS Code 中修改 ScreenMemo 的 App.tsx 与 theme.css，调整时间线页面的布局");
    expect(d.summary).toBe("同时向 Claude 询问 shadcn 风格的配色方案，并在 Chrome 中查阅 Electron 的 titleBarOverlay 文档。");
    expect(d.id).toBe(1);
    expect(d.startTime).toBe(at(14, 5));
    expect(d.endTime).toBe(at(14, 32));
  });

  it("只有一句话：摘要为空", () => {
    const d = toDaySegment(
      seg({ overall: "午休时间在哔哩哔哩观看 shadcn/ui 教学视频。\n\n## 关键操作\n- 无明显关键操作\n\n## 主要活动\n- 看视频\n\n## 重点内容\n- shadcn/ui" }),
    )!;
    expect(d.title).toBe("午休时间在哔哩哔哩观看 shadcn/ui 教学视频");
    expect(d.summary).toBe("");
  });

  it("没有 structured 时用 outputText", () => {
    const d = toDaySegment(seg({ overall: null, outputText: STANDARD, structured: false }))!;
    expect(d.title).toBe("在 VS Code 中修改 ScreenMemo 的 App.tsx 与 theme.css，调整时间线页面的布局");
  });

  it("appIds 按采样帧出现次数降序去重", () => {
    const d = toDaySegment(
      seg({
        overall: STANDARD,
        samples: [sample(1, "code"), sample(2, "claude"), sample(3, "code"), sample(4, null), sample(5, "chrome"), sample(6, "code"), sample(7, "claude")],
      }),
    )!;
    expect(d.appIds).toEqual(["code", "claude", "chrome"]);
  });
});

describe("toDaySegment · 模型的常见走样", () => {
  it("加粗标签 + 开场白套话 + 主语「用户」都去掉", () => {
    const d = toDaySegment(
      seg({
        overall:
          "**总结**：该时间段内，用户主要在微信「设计评审小组」群里讨论时间线改版。随后查看了同事发来的 3 张截图。\n\n## 关键操作\n- 14:10:00-14:12:30：发送消息\n\n## 主要活动\n- 聊天\n\n## 重点内容\n- 时间线改版",
      }),
    )!;
    expect(d.title).toBe("在微信「设计评审小组」群里讨论时间线改版");
    expect(d.summary).toBe("随后查看了同事发来的 3 张截图。");
  });

  it("「用户界面」里的「用户」不是主语，不能省", () => {
    expect(splitHeadline("用户界面出现报错弹窗。")[0]).toBe("用户界面出现报错弹窗");
  });

  it("「本时段内容」里的「内」不当成「时段内」吃掉", () => {
    expect(splitHeadline("本时段内容以阅读文档为主。")[0]).toBe("本时段内容以阅读文档为主");
  });

  it("通用标题（## 概述）跳过，取下面那段话", () => {
    const d = toDaySegment(seg({ overall: "## 概述\n\n评审 PR #128 并在群里同步结论。逐条查看 GitHub 上的改动。\n\n## 关键操作\n- 浏览" }))!;
    expect(d.title).toBe("评审 PR #128 并在群里同步结论");
    expect(d.summary).toBe("逐条查看 GitHub 上的改动。");
  });

  it("具体的大标题直接当标题，开场白整段当摘要", () => {
    const d = toDaySegment(
      seg({ overall: "# 重构时间线界面\n\n用户在 VS Code 中修改 App.tsx。期间多次运行 npm run typecheck。\n\n## 关键操作\n- 编辑" }),
    )!;
    expect(d.title).toBe("重构时间线界面");
    expect(d.summary).toBe("在 VS Code 中修改 App.tsx。期间多次运行 npm run typecheck。");
  });

  it("开场白跨多行、夹着行内代码与链接", () => {
    const d = toDaySegment(
      seg({
        overall:
          "在 `capture.rs` 中加入感知哈希比较，\n终端里多次运行 [cargo build](https://doc.rust-lang.org)！\n结果全部通过。\n\n## 关键操作\n- 编辑",
      }),
    )!;
    expect(d.title).toBe("在 capture.rs 中加入感知哈希比较，终端里多次运行 cargo build");
    expect(d.summary).toBe("结果全部通过。");
  });

  it("文件名、版本号里的点不断句", () => {
    expect(splitHeadline("升级 node.js 到 v24.14.0 并修复 __init__.py 的导入问题。然后提交。")).toEqual([
      "升级 node.js 到 v24.14.0 并修复 __init__.py 的导入问题",
      "然后提交。",
    ]);
  });

  it("英文句号后接空格才断句", () => {
    expect(splitHeadline("Reviewed the PR. Then replied on Slack.")).toEqual(["Reviewed the PR", "Then replied on Slack."]);
  });

  it("第一句超过 40 字：在 40 字以内最后一个逗号处断开，摘要接着读", () => {
    const [title, summary] = splitHeadline(
      "在飞书文档里整理了周会纪要并逐条核对上周遗留的待办事项，确认手机导入功能为下一优先级，同时把评审意见同步到了项目群里。",
    );
    expect(title).toBe("在飞书文档里整理了周会纪要并逐条核对上周遗留的待办事项");
    expect(summary).toBe("确认手机导入功能为下一优先级，同时把评审意见同步到了项目群里。");
  });

  it("40 字按中文字宽算：夹着英文的长句不会被半路截断", () => {
    // 码点数 50+，但英文半宽，显示宽度 < 40
    const [title] = splitHeadline("在 VS Code 中修改 ScreenMemo 的 App.tsx 与 theme.css 并提交 PR。之后休息。");
    expect(title).toBe("在 VS Code 中修改 ScreenMemo 的 App.tsx 与 theme.css 并提交 PR");
  });

  it("时间里的冒号不是断句点", () => {
    const [title] = splitHeadline(
      "一直到 10:45 才定位到根因并在终端里反复验证修复是否生效而后又花了很长时间整理复盘文档与后续改进计划。",
    );
    expect(title).not.toBe("一直到 10");
    expect(title).toContain("10:45");
    expect(title.endsWith("…")).toBe(true);
  });

  it("没有任何断句点又太长：硬截断加省略号", () => {
    const long = "持续浏览各类技术博客与开源项目仓库并阅读大量与前端性能优化相关的长篇文章和评论区讨论内容以及示例代码片段";
    const [title, summary] = splitHeadline(long);
    expect(title.endsWith("…")).toBe(true);
    expect(Array.from(title)).toHaveLength(40);
    expect(title.slice(0, -1) + summary).toBe(long);
  });

  it("直接从三小节开始：标题退到类别标签，摘要取主要活动的前两条", () => {
    const d = toDaySegment(
      seg({
        overall:
          "## 关键操作\n- 10:02:00-10:20:15：编辑周会纪要\n- 10:21:00-10:48:00：在微信回复同事\n\n## 主要活动\n- 在飞书文档里整理周会纪要。\n- 确认手机导入为下一优先级\n- 回复微信消息\n\n## 重点内容\n- Q4 路线图",
        categories: ["办公", "聊天"],
      }),
    )!;
    expect(d.title).toBe("办公 · 聊天");
    expect(d.summary).toBe("在飞书文档里整理周会纪要；确认手机导入为下一优先级");
  });

  it("类别只存在 result.categories 里（structured 缺失）", () => {
    const d = toDaySegment(
      seg({ overall: null, structured: false, outputText: "## 主要活动\n- 看视频\n- 刷动态", rawCategories: '["视频","娱乐"]' }),
    )!;
    expect(d.title).toBe("视频 · 娱乐");
    expect(d.summary).toBe("看视频；刷动态");
  });

  it("既没有开场白也没有类别：第一条要点当标题，后面的当摘要", () => {
    const d = toDaySegment(
      seg({ overall: "## 关键操作\n- 09:14:00-09:20:00：回复微信消息\n- 09:21:00-09:40:00：整理下载目录\n\n## 主要活动\n## 重点内容\n" }),
    )!;
    expect(d.title).toBe("回复微信消息");
    expect(d.summary).toBe("整理下载目录");
  });

  it("「一、关键操作」这类带编号的小节也认得", () => {
    const d = toDaySegment(seg({ overall: "### 一、关键操作\n- 打开设置\n\n### 二、主要活动\n- 调整录制间隔", categories: ["设置"] }))!;
    expect(d.title).toBe("设置");
    expect(d.summary).toBe("调整录制间隔");
  });

  it("合并过的动态只取合并后的总结，不读原始事件", () => {
    const merged = `处理消息与邮件。回复了微信与 QQ 上的消息，整理下载目录。\n\n## 关键操作\n- 回复消息${MERGE_MARK}原始事件 A：回复微信。${MERGE_MARK}原始事件 B：整理目录。`;
    const d = toDaySegment(seg({ overall: merged }))!;
    expect(d.title).toBe("处理消息与邮件");
    expect(d.summary).toBe("回复了微信与 QQ 上的消息，整理下载目录。");
  });

  it("structured 里的 overall_summary 是字符串 \"null\" 时退到 outputText", () => {
    const d = toDaySegment(seg({ overall: "null", outputText: "看视频。看了半小时。" }))!;
    expect(d.title).toBe("看视频");
    expect(d.summary).toBe("看了半小时。");
  });

  it("引用块与列表形式的开场白", () => {
    const d = toDaySegment(seg({ overall: "> 在 Figma 中绘制时间线线框图。\n\n## 关键操作\n- 绘制" }))!;
    expect(d.title).toBe("在 Figma 中绘制时间线线框图");
    const l = toDaySegment(seg({ overall: "- 浏览 GitHub 通知\n- 合并两个 PR\n\n## 关键操作\n- 合并" }))!;
    expect(l.title).toBe("浏览 GitHub 通知；合并两个 PR");
  });
});

describe("toDaySegment · 不显示的段", () => {
  it("失败 / 待归纳返回 null", () => {
    expect(toDaySegment(seg({ status: "failed", overall: STANDARD }))).toBeNull();
    expect(toDaySegment(seg({ status: "pending", overall: STANDARD }))).toBeNull();
  });
  it("已完成但没有正文返回 null", () => {
    expect(toDaySegment(seg({ overall: "", outputText: "", categories: ["办公"] }))).toBeNull();
    expect(toDaySegment(seg({ overall: null, outputText: "null", structured: false }))).toBeNull();
    expect(toDaySegment({ ...seg({ overall: STANDARD }), result: null })).toBeNull();
  });
});

describe("stripInlineMarkdown", () => {
  it("链接留文字、代码留内容、强调去符号、HTML 注释去掉", () => {
    expect(stripInlineMarkdown("看 [文档](https://x.y) 里的 `foo()` **重点** *斜体* ~~删除~~ <!--c--> <b>粗</b>")).toBe(
      "看 文档 里的 foo() 重点 斜体 删除 粗",
    );
  });
  it("不吃掉标识符里的下划线和星号", () => {
    expect(stripInlineMarkdown("修复 __init__.py 与 snake_case_name，计算 2*3*4")).toBe(
      "修复 __init__.py 与 snake_case_name，计算 2*3*4",
    );
  });
});

describe("segmentForHour / liveSegmentId", () => {
  const start = dayStartMs(DAY);
  const mk = (id: number, h0: number, m0: number, h1: number, m1: number): DaySegment => ({
    id,
    startTime: at(h0, m0),
    endTime: at(h1, m1),
    title: String(id),
    summary: "",
    appIds: [],
  });
  // 最新在前（useDaySegments 的顺序）
  const segs = [mk(6, 14, 5, 14, 32), mk(5, 13, 12, 13, 58), mk(4, 12, 20, 12, 41), mk(3, 11, 3, 11, 57), mk(2, 10, 50, 11, 10)];

  it("取和这一小时重叠最多的", () => {
    expect(segmentForHour(segs, 14, start)?.id).toBe(6);
    expect(segmentForHour(segs, 11, start)?.id).toBe(3); // 3 占 54 分钟，2 只占 10 分钟
    expect(segmentForHour(segs, 10, start)?.id).toBe(2);
    expect(segmentForHour(segs, 9, start)).toBeNull();
  });

  it("跨小时的段两边都能命中", () => {
    const cross = [mk(9, 15, 40, 16, 30)];
    expect(segmentForHour(cross, 15, start)?.id).toBe(9);
    expect(segmentForHour(cross, 16, start)?.id).toBe(9);
    expect(segmentForHour(cross, 17, start)).toBeNull();
  });

  it("「进行中」只给今天最新那条，且 15 分钟内结束过", () => {
    expect(liveSegmentId(segs, true, at(14, 40))).toBe(6);
    expect(liveSegmentId(segs, true, at(14, 50))).toBeNull();
    expect(liveSegmentId(segs, false, at(14, 40))).toBeNull();
    expect(liveSegmentId([], true, at(14, 40))).toBeNull();
  });
});

describe("toDaySegment：v2 结果（时间线右栏 / 小时标题 / 分布条提示 / 侧栏计数）", () => {
  const v2 = (structured: Record<string, unknown>): SegmentRow => ({
    ...seg({ overall: "x" }),
    result: {
      aiProvider: "fake",
      aiModel: "fake",
      outputText: `${structured.title}\n${structured.overall_summary}`,
      structuredJson: JSON.stringify({ v: 2, lang: "zh-Hans", ...structured }),
      categories: "[]",
    },
  });

  it("标题就是模型写的标题，摘要是正文第一段", () => {
    const d = toDaySegment(v2({ title: "线性代数网课：求特征值", overall_summary: "接着上网课。\n\n第二段不进右栏。" }))!;
    expect(d.title).toBe("线性代数网课：求特征值");
    expect(d.summary).toBe("接着上网课。");
  });

  it("没有正文的 v2 仍然算已归纳（标题非空）", () => {
    expect(toDaySegment(v2({ title: "离开电脑", overall_summary: "" }))?.title).toBe("离开电脑");
  });

  it("老格式照旧按开场白取标题", () => {
    expect(toDaySegment(seg({ overall: "在 Excel 里核对报销表。随后回复邮件。\n\n## 关键操作\n- 14:05：打开表格" }))?.title).toBe("在 Excel 里核对报销表");
  });
});
