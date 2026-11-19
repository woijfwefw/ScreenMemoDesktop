/**
 * 过程区的纯逻辑（toolPresenter.ts、TurnProcess.tsx 的 lineText 等）：D03 的分组规则（§3.3）、行文案（rangeName 整句）、
 * 自动展开、第一层的一句话、计时、正文 / 卡片的 part 布局、压缩分隔线、本机 CLI 轮次的兜底说明、英文词条。
 * 周起始按系统区域：测试里把区域钉住（withLocale），和机器无关。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const i18n = await import("../../i18n");
const { turnTiming, turnTimingOf } = await import("./context");
const { canRetryCliTurn, cliFallbackOf, cliReasonText, lineText, stoppedOf } = await import("./TurnProcess");
const { bridgeFailureCopy } = await import("../../ai/cliTools");
const { default: PROCESS_EN } = await import("./strings/process");
const {
  ANSWER_START_CHARS,
  autoExpanded,
  buildTurnModel,
  compactionBoundary,
  formatDuration,
  formatTook,
  layoutMessageParts,
  partSignature,
  presentTool,
  rowHasContext,
  summarizeTurn,
  toolSummaryText,
  turnElapsed,
} = await import("./toolPresenter");

type ProcessRow = import("./toolPresenter").ProcessRow;
type TurnModel = import("./toolPresenter").TurnModel;

/* ---------------- 造 AI SDK 的 UIMessage part ---------------- */
let seq = 0;
const tool = (name: string, input: any = {}, output?: any, state?: string) => ({
  type: `tool-${name}`,
  toolCallId: `call_${++seq}`,
  state: state ?? (output === undefined ? "input-available" : "output-available"),
  input,
  ...(output === undefined ? {} : { output }),
});
const text = (value: string) => ({ type: "text", text: value });
const reasoning = (value: string, state: "streaming" | "done" = "done") => ({ type: "reasoning", text: value, state });
const invalid = (name: string, rawInput: any, detail = "limit: Too big: expected number to be <=50") => ({
  type: `tool-${name}`,
  toolCallId: `call_${++seq}`,
  state: "output-error",
  rawInput,
  errorText: `Invalid input for ${name}: ${detail}`,
  providerExecuted: true,
});

const rowsOf = (model: Pick<TurnModel, "items">) => model.items.filter((item): item is ProcessRow => item.type === "row");
const kinds = (model: Pick<TurnModel, "items">) => model.items.map((item) => (item.type === "row" ? item.kind : item.type));

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
/** 这一轮开始于 2026-11-17（周二）16:24:53 */
const STARTED = at(2026, 11, 17, 16, 24, 53);
const THIS_WEEK = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };
const LAST_WEEK = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };

const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
/** 把「系统区域」钉成 locale（weekStartDay() 读 Intl.DateTimeFormat().resolvedOptions().locale） */
function withLocale<T>(locale: string, fn: () => T): T {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale };
  });
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}
/** 周一起（zh-CN）建模型 */
const monday = (parts: any[], opts: { running?: boolean; startedAt?: number | null } = {}) =>
  withLocale("zh-CN", () => buildTurnModel(parts, { running: opts.running ?? false, startedAt: opts.startedAt === undefined ? STARTED : opts.startedAt }));
const en = <T,>(fn: () => T): T => {
  i18n.setLangPref("en");
  try {
    return fn();
  } finally {
    i18n.setLangPref("zh");
  }
};
/** Intl 的区间写法用细空格（U+2009）：比较时统一成普通空格 */
const plain = (value: string | undefined) => (value ?? "").replace(/[   ]/g, " ");

describe("buildTurnModel：一条消息只有一个过程", () => {
  it("工具和推理都进列表，最后一个步骤之后的文字是正文", () => {
    const model = buildTurnModel(
      [
        { type: "step-start" },
        reasoning("先看看动态"),
        tool("search_segments", { query: "线性代数" }, { count: 6, duration_ms: 1200 }),
        { type: "step-start" },
        text("昨天下午主要在学线性代数。"),
      ],
      { running: false },
    );
    expect(kinds(model)).toEqual(["reasoning", "segSearch"]);
    expect(model.answerText).toBe("昨天下午主要在学线性代数。");
    expect(model.hasProcess).toBe(true);
    const row = rowsOf(model)[0];
    expect([row.label, row.detail, row.durationMs]).toEqual(["搜索动态「线性代数」", "6 段", 1200]);
  });

  it("模型在工具之间插的文字是步骤之间的说明，不进正文", () => {
    const model = buildTurnModel(
      [text("我先看看使用时长"), tool("search_segments", {}, { count: 2 }), text("再看看截图"), tool("get_images", { ids: [1, 2] }, { count: 2, frame_ids: [1, 2] }), text("结论：……")],
      { running: false },
    );
    expect(kinds(model)).toEqual(["note", "segSearch", "note", "images"]);
    expect(model.items[0].type === "note" && model.items[0].text).toBe("我先看看使用时长");
    expect(model.answerText).toBe("结论：……");
    // 查看截图的缩略图
    expect(rowsOf(model)[1].frameIds).toEqual([1, 2]);
  });

  it("同一个 toolCallId 出现两次（concat 合并的几条消息）：保留第一次的位置、最后一次的状态（和 assistant-ui 的去重一致）", () => {
    const first = tool("configure_mcp_server", { action: "disable", name: "Notion" }, undefined, "approval-requested");
    const later = { ...first, state: "output-available", output: { ok: true, tools_changed: true } };
    const model = buildTurnModel([first, text("好的，"), later, text("已经停用了。")], { running: false });
    expect(model.tools).toHaveLength(1);
    expect(model.tools[0].status).toBe("done");
    expect(kinds(model)).toEqual(["mcpConfig"]);
    expect(model.answerText).toBe("好的，已经停用了。");
  });

  it("update_todos 是一行「定了 N 步计划」：条目用最新一次的、编号列出（不标完成），位置在第一次调用处；current_time 不成步", () => {
    const model = buildTurnModel(
      [
        tool("current_time", {}, { now_local: "2026-11-16 15:41" }),
        tool("update_todos", { items: [{ text: "搜索动态", status: "pending" }, { text: "写周报", status: "pending" }] }, { count: 2 }),
        tool("search_segments", { query: "course" }, { count: 23 }),
        tool(
          "update_todos",
          { items: [{ text: "搜索动态", status: "completed" }, { text: "按课程汇总，写周报", status: "in_progress" }, { text: "导出文件", status: "pending" }] },
          {
            count: 3,
            items: [
              { text: "搜索动态", status: "completed" },
              { text: "按课程汇总，写周报", status: "in_progress" },
              { text: "导出文件", status: "pending" },
            ],
          },
        ),
      ],
      { running: true },
    );
    expect(kinds(model)).toEqual(["plan", "segSearch"]);
    const plan = rowsOf(model)[0];
    expect(plan.label).toBe("定了 3 步计划");
    expect(plan.planItems).toEqual(["搜索动态", "按课程汇总，写周报", "导出文件"]);
    expect(plan.members).toHaveLength(2);
    // 计划不算工具调用（摘要、计数不数它）
    expect(model.tools.map((step) => step.name)).toEqual(["search_segments"]);
    expect("plan" in model).toBe(false);
    expect(en(() => buildTurnModel([tool("update_todos", { items: [{ text: "a" }] }, { count: 1, items: [{ text: "a" }] })], { running: false }).items[0])).toMatchObject({
      label: "Made a 1-step plan",
    });
  });

  it("只看了下时间就回答：没有步骤可列（过程行是静态的「用时 …」），正文照常", () => {
    const model = buildTurnModel([tool("current_time", {}, { now_local: "2026-11-16 15:41", duration_ms: 3 }), text("现在是下午三点四十一。")], {
      running: false,
    });
    expect(model.items).toEqual([]);
    expect(model.tools).toEqual([]);
    expect(model.answerText).toBe("现在是下午三点四十一。");
  });

  it("空的推理（加密推理）不成步，正在想的除外", () => {
    expect(buildTurnModel([reasoning(""), text("答案")], { running: false }).items).toEqual([]);
    const live = buildTurnModel([reasoning("", "streaming")], { running: true });
    expect(live.items).toHaveLength(1);
    expect(live.current?.type).toBe("reasoning");
  });
});

describe("分组：按桶合成一行（§3.3）", () => {
  it("截图文字（有搜索词）整轮一行，推理和说明不打断，位置在第一次成功的地方；关键词表按命中数、同一串翻页只算一次 total_count", () => {
    const model = buildTurnModel(
      [
        tool("search_screenshots_ocr", { query: "本周", limit: 20, offset: 0 }, { count: 20, total_count: 62, has_more: true, next_offset: 20 }),
        reasoning("还不够"),
        tool("search_screenshots_ocr", { query: "上周" }, { count: 3, total_count: 3 }),
        text("再找找"),
        tool("search_screenshots_ocr", { query: "本周", limit: 20, offset: 20 }, { count: 20, total_count: 62 }),
        tool("search_screenshots_ocr", { query: "时长", app: "Figma" }, { count: 0, total_count: 0 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(kinds(model)).toEqual(["ocr", "reasoning", "note"]);
    const ocr = rowsOf(model)[0];
    expect([ocr.label, ocr.detail]).toEqual(["在截图文字里搜了 4 次", "找到 65 处"]);
    expect(ocr.queries).toEqual([
      { q: "本周", calls: 2, hits: 62, given: 40 },
      { q: "上周", calls: 1, hits: 3, given: 3 },
      { q: "时长", calls: 1, hits: 0, given: 0 },
    ]);
    // 合并不影响计数：摘要按每次调用算
    expect(model.tools).toHaveLength(4);
  });

  it("截图文字只有一次：退回单次说法，不画关键词表", () => {
    const row = rowsOf(buildTurnModel([tool("search_screenshots_ocr", { query: "预算" }, { count: 3, total_count: 9 })], { running: false }))[0];
    expect([row.label, row.detail, row.queries]).toEqual(["在截图文字里找「预算」", "3 处", undefined]);
  });

  it("细读整轮一行（推理不打断）：张数 = 各次结果之和，缩略图 = 帧 id 并集（按出现先后）", () => {
    const model = buildTurnModel(
      [
        tool("get_frame_text", { ids: [1, 2] }, { count: 2, frames: [{ id: 1 }, { id: 2 }], duration_ms: 300 }),
        reasoning("还不够"),
        tool("get_frame_text", { ids: [3] }, { count: 1, frames: [{ id: 3 }], duration_ms: 200 }),
        tool("get_frame_text", { ids: [2, 4] }, { count: 2, frames: [{ id: 2 }, { id: 4 }], duration_ms: 500 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(kinds(model)).toEqual(["frameText", "reasoning"]);
    const row = rowsOf(model)[0];
    expect([row.label, row.durationMs, row.status]).toEqual(["细读了 5 张截图里的文字", 1000, "done"]);
    expect(row.frameIds).toEqual([1, 2, 3, 4]);
    expect(model.tools).toHaveLength(3);
  });

  it("搜索动态 / 画面内容 / 应用用时按参数签名：不同时间段各一行，完全重复的合并", () => {
    const model = buildTurnModel(
      [
        tool("search_segments", { query: "a" }, { count: 2 }),
        tool("search_segments", { query: "b" }, { count: 3 }),
        tool("search_segments", { query: "a" }, { count: 2 }),
        tool("search_ai_image_meta", { query: "海报" }, { count: 2 }),
      ],
      { running: false },
    );
    expect(rowsOf(model).map((row) => [row.label, row.members.length])).toEqual([
      ["搜索动态「a」", 2],
      ["搜索动态「b」", 1],
      ["按画面内容找「海报」", 1],
    ]);
  });

  it("动态样本只合相邻的几次（推理不算隔断，别的工具调用算）；动态总结按段", () => {
    const model = buildTurnModel(
      [
        tool("get_segment_samples", { segment_id: 1 }, { segment_id: 1, count: 3 }),
        reasoning("再看一段"),
        tool("get_segment_samples", { segment_id: 2 }, { segment_id: 2, count: 2 }),
        tool("search_segments", { query: "x" }, { count: 1 }),
        tool("get_segment_samples", { segment_id: 3 }, { segment_id: 3, count: 4 }),
        tool("get_segment_result", { segment_id: 3 }, { segment_id: 3 }),
        tool("get_segment_result", { segment_id: 3, max_chars: 9000 }, { segment_id: 3 }),
      ],
      { running: false },
    );
    expect(rowsOf(model).map((row) => [row.label, row.detail ?? null, row.members.length])).toEqual([
      ["看了 2 段动态的截图", "5 张", 2],
      ["搜索动态「x」", "1 段", 1],
      ["看了一段动态的 4 张截图", null, 1],
      ["读了一段动态的完整总结", null, 2],
    ]);
  });

  it("动态样本借同一轮动态总结的标题（守卫拦下的不借）", () => {
    const result = (withheld: boolean) =>
      tool("get_segment_result", { segment_id: 7 }, { segment_id: 7, summary_withheld: withheld, structured_json: '{"v":2,"title":"Linear Algebra · Week 3"}' });
    const titled = rowsOf(buildTurnModel([tool("get_segment_samples", { segment_id: 7 }, { segment_id: 7, count: 3 }), result(false)], { running: false }));
    expect(titled.map((row) => row.label)).toEqual(["看了动态「Linear Algebra · Week 3」的 3 张截图", "读了动态「Linear Algebra · Week 3」的完整总结"]);
    const withheld = rowsOf(buildTurnModel([tool("get_segment_samples", { segment_id: 7 }, { segment_id: 7, count: 1 }), result(true)], { running: false }));
    expect(withheld.map((row) => row.label)).toEqual(["看了一段动态的 1 张截图", "读了一段动态的完整总结"]);
  });

  it("外部 MCP 同名连续 ≥3 次才合；子代理、改 MCP 配置、生成图片每次一行", () => {
    const mcp = buildTurnModel([1, 2, 3].map(() => tool("mcp__notion__search", {}, { ok: true })), { running: false });
    expect(rowsOf(mcp).map((row) => [row.label, row.detail])).toEqual([["用了「notion」的 search", "3 次"]]);
    const two = buildTurnModel([1, 2].map(() => tool("mcp__notion__search", {}, { ok: true })), { running: false });
    expect(rowsOf(two)).toHaveLength(2);
    const images = buildTurnModel(
      [tool("generate_image", { prompt: "a" }, { count: 1, images: [] }), tool("generate_image", { prompt: "b" }, { count: 1, images: [] }), tool("generate_image", { prompt: "c" }, { count: 1, images: [] })],
      { running: false },
    );
    expect(kinds(images)).toEqual(["generate", "generate", "generate"]);
    expect(images.generated).toHaveLength(3);
  });

  it("行里有一次还在跑：这一行在跑，活标题说正在跑的那一次", () => {
    const model = buildTurnModel(
      [tool("search_screenshots_ocr", { query: "a" }, { count: 1 }), tool("search_screenshots_ocr", { query: "b" }, { count: 0 }), tool("search_screenshots_ocr", { query: "c" })],
      { running: true },
    );
    const row = rowsOf(model)[0];
    expect(row.status).toBe("running");
    expect(model.current).toBe(row);
    expect(model.current?.type === "row" && model.current.running).toBe("正在截图文字里找「c」");
  });
});

describe("失败：并进之后第一个同名成功的那一行（不要求相邻、按工具名认）", () => {
  const range = LAST_WEEK;

  it("错 + 对 → 一行，retry 1 次（参数没通过校验），状态完成；行上不出现校验器原句", () => {
    const model = buildTurnModel([invalid("search_segments", { ...range, limit: 100 }), tool("search_segments", { ...range, limit: 50 }, { count: 30 }), text("答案")], {
      running: false,
    });
    expect(model.items).toHaveLength(1);
    const row = rowsOf(model)[0];
    expect(row.status).toBe("done");
    expect(row.retry).toEqual({ count: 1, invalid: true });
    expect(row.members.map((step) => step.status)).toEqual(["error", "done"]);
    expect(row.members[0].rawError).toBe("Invalid input for search_segments: limit: Too big: expected number to be <=50");
    expect(row.error).toBeUndefined();
    // 合并前的全部工具调用还在（摘要、计数用）
    expect(model.tools).toHaveLength(2);
  });

  it("失败并进的是后面任意一次同名成功：中间隔着推理、别的工具都算；签名不同也算（按工具名认）", () => {
    const model = buildTurnModel(
      [
        invalid("search_screenshots_ocr", { query: "", ...THIS_WEEK }, "query: Too small"),
        tool("search_ai_image_meta", {}, { count: 3 }),
        reasoning("换个说法"),
        invalid("search_screenshots_ocr", { query: "" }, "query: Too small"),
        tool("search_screenshots_ocr", { query: "本周" }, { count: 2, total_count: 2 }),
        tool("search_screenshots_ocr", { query: "上周" }, { count: 1, total_count: 1 }),
      ],
      { running: false },
    );
    // 截图文字那一行放在第一次成功的位置（推理之后）
    expect(kinds(model)).toEqual(["meta", "reasoning", "ocr"]);
    const ocr = rowsOf(model)[1];
    expect(ocr.members).toHaveLength(4);
    expect(ocr.label).toBe("在截图文字里搜了 4 次");
    expect(ocr.retry).toEqual({ count: 2, invalid: true });
  });

  it("有别的错：「出错 N 次，已重试」；全是参数不对：「N 次参数不对，已重试」", async () => {
    const { retryText } = await import("./toolPresenter");
    const other = rowsOf(
      buildTurnModel([tool("get_segment_result", { segment_id: 1 }, { error: "动态事件 #1 不存在" }), tool("get_segment_result", { segment_id: 2 }, { segment_id: 2 })], { running: false }),
    )[0];
    expect(other.retry).toEqual({ count: 1, invalid: false });
    expect(retryText(other.retry!)).toBe("出错 1 次，已重试");
    expect(retryText({ count: 2, invalid: false })).toBe("出错 2 次，已重试");
    expect(retryText({ count: 1, invalid: true })).toBe("参数不对，已重试");
    expect(retryText({ count: 2, invalid: true })).toBe("2 次参数不对，已重试");
    expect(en(() => [retryText({ count: 1, invalid: true }), retryText({ count: 2, invalid: true }), retryText({ count: 1, invalid: false }), retryText({ count: 3, invalid: false })])).toEqual([
      "Invalid parameters — retried",
      "Invalid parameters 2 times — retried",
      "Failed once — retried",
      "Failed 3 times — retried",
    ]);
  });

  it("后面再没有同名成功的：自成一行没恢复的失败（说法按 rawInput 写，报错是人话）", () => {
    const model = monday([
      invalid("search_screenshots_ocr", { query: "", start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" }, "query: Too small: expected string to have >=1 characters"),
      tool("search_ai_image_meta", {}, { count: 3 }),
    ]);
    const row = rowsOf(model)[0];
    expect(row.status).toBe("error");
    expect(row.label).toBe("列出本周的截图");
    expect(row.error).toBe("参数不对，没有执行");
    expect(row.members[0].rawError).toContain("Too small");
    // 失败的那一次在「看交给 AI 的内容」里列 AI 收到的报错原句
    expect(row.members[0].hasContext).toBe(true);
    // 失败的参数不可信：不画范围条
    expect(row.ranges).toEqual([]);
  });

  it("子代理、生成图片、改 MCP 设置失败后不并进后面", () => {
    const model = buildTurnModel([tool("generate_image", { prompt: "a" }, { error: "额度不够" }), tool("generate_image", { prompt: "a" }, { count: 1, images: [] })], {
      running: false,
    });
    expect(rowsOf(model).map((row) => row.status)).toEqual(["error", "done"]);
  });
});

describe("翻页：同一个签名的几页合成一行", () => {
  const page = (offset: number, count: number, next: number | null, extra: any = {}) =>
    tool("search_segments", { ...LAST_WEEK, limit: 50, offset }, { count, next_offset: next, has_more: next != null, total_count: 379, duration_ms: 10, ...extra });

  it("offset 0/50/…/350，中间隔着别的工具、推理 →「翻上周的动态 · 8 页，共 379 段」", () => {
    const model = monday([
      page(0, 50, 50),
      tool("search_ai_image_meta", {}, { count: 3 }),
      reasoning("接着翻"),
      ...[50, 100, 150, 200, 250, 300].map((offset) => page(offset, 50, offset + 50)),
      page(350, 29, null),
      text("答案"),
    ]);
    const segs = rowsOf(model).filter((row) => row.kind === "segSearch");
    expect(segs).toHaveLength(1);
    const row = segs[0];
    expect([row.label, row.detail, row.durationMs]).toEqual(["翻上周的动态", "8 页，共 379 段", 80]);
    expect(row.paging).toEqual({ pages: 8, read: 379, total: 379, done: true });
    // 位置和 key 用第一页的
    expect(model.items[0]).toBe(row);
    expect(row.key).toBe(model.tools[0].key);
    expect(en(() => rowsOf(monday([page(0, 50, 50), ...[50, 100, 150, 200, 250, 300].map((o) => page(o, 50, o + 50)), page(350, 29, null)]))[0])).toMatchObject({
      label: "Went through last week's Moments",
      detail: "8 pages, 379 in all",
    });
  });

  it("还没翻完：「4 页，200 / 379 段」；只有一页：「50 段」", () => {
    const partial = rowsOf(monday([0, 50, 100, 150].map((offset) => page(offset, 50, offset + 50))))[0];
    expect(partial.detail).toBe("4 页，200 / 379 段");
    expect(partial.paging).toEqual({ pages: 4, read: 200, total: 379, done: false });
    expect(rowsOf(monday([page(0, 50, 50)]))[0].detail).toBe("50 段");
  });

  it("参数不同（换了时间段）的是另一行；翻页那一行带上前面的重试", () => {
    const model = monday([
      invalid("search_segments", { ...LAST_WEEK, limit: 100 }),
      page(0, 50, 50),
      tool("search_segments", { start_local: "2026-11-16 00:00", limit: 50, offset: 50 }, { count: 3 }),
      page(50, 50, 100),
    ]);
    const [paged, other] = rowsOf(model);
    expect([paged.paging?.pages, paged.retry?.count, paged.detail]).toEqual([2, 1, "2 页，100 / 379 段"]);
    expect(other.members).toHaveLength(1);
  });

  it("最后一页还在跑：这一行在跑，已完成的页照算", () => {
    const model = monday([page(0, 50, 50), tool("search_segments", { ...LAST_WEEK, limit: 50, offset: 50 })], { running: true });
    const row = rowsOf(model)[0];
    expect(row.status).toBe("running");
    expect(row.members).toHaveLength(2);
    expect(row.paging).toEqual({ pages: 1, read: 50, total: 379, done: false });
    expect(row.running).toBe("正在翻上周的动态");
    expect(model.current).toBe(row);
  });
});

describe("时间段的叫法（rangeName：和这一轮开始的时刻比，认得出本周 / 上周 / 今天 / 昨天就用整句）", () => {
  const seg = (range: Record<string, string>) => tool("search_segments", range, { count: 1 });
  const labelOf = (parts: any[], locale = "zh-CN", startedAt: number | null = STARTED) =>
    withLocale(locale, () => rowsOf(buildTurnModel(parts, { running: false, startedAt }))[0].label);

  it("本周（结束写成纯日期 = 次日零点也认）/ 上周 / 今天 / 昨天 / 区间 / 没写起点", () => {
    expect(labelOf([seg(THIS_WEEK)])).toBe("翻本周的动态");
    expect(labelOf([seg({ start_local: "2026-11-16", end_local: "2026-11-17" })])).toBe("翻本周的动态");
    expect(labelOf([seg(LAST_WEEK)])).toBe("翻上周的动态");
    expect(labelOf([seg({ start_local: "2026-11-17 00:00" })])).toBe("翻今天的动态");
    expect(labelOf([seg({ start_local: "2026-11-16", end_local: "2026-11-16" })])).toBe("翻昨天的动态");
    expect(labelOf([seg({ start_local: "2026-11-01", end_local: "2026-11-09" })])).toBe("翻 11/1–11/9 的动态");
    // 没写起点（不限）：不带范围的整句
    expect(labelOf([seg({ end_local: "2026-11-15" })])).toBe("翻动态");
    expect(labelOf([tool("search_screenshots_ocr", { query: "" }, { count: 2 })])).toBe("列出截图");
    expect(labelOf([tool("search_ai_image_meta", {}, { count: 2 })])).toBe("按画面内容找截图");
    expect(labelOf([tool("get_app_usage", {}, undefined, "input-available")])).toBe("统计了应用用时");
  });

  it("周日起的区域：同一个区间不再是「本周」，写日期区间", () => {
    // 11/16 是周一：周日起时本周从 11/15 开始
    expect(labelOf([seg(THIS_WEEK)], "en-US")).toBe("翻 11/16–11/17 的动态");
    expect(labelOf([seg({ start_local: "2026-11-15 00:00", end_local: "2026-11-17 16:24" })], "en-US")).toBe("翻本周的动态");
    expect(labelOf([seg({ start_local: "2026-11-08", end_local: "2026-11-14" })], "en-US")).toBe("翻上周的动态");
  });

  it("用这一轮开始的时刻，不用现在：下周再打开，「本周」还是「本周」；没给开始时刻只写日期区间", () => {
    const later = vi.spyOn(Date, "now").mockReturnValue(at(2026, 11, 25, 9));
    try {
      expect(labelOf([seg(THIS_WEEK)])).toBe("翻本周的动态");
    } finally {
      later.mockRestore();
    }
    expect(labelOf([seg(THIS_WEEK)], "zh-CN", null)).toBe("翻 11/16–11/17 的动态");
  });

  it("各种工具的整句（预设 / 区间）", () => {
    const shots = (range: Record<string, string>) => tool("search_screenshots_ocr", { query: "", ...range }, { count: 12 });
    expect(labelOf([shots(THIS_WEEK)])).toBe("列出本周的截图");
    expect(labelOf([shots({ start_local: "2026-11-01", end_local: "2026-11-09" })])).toBe("列出 11/1–11/9 的截图");
    expect(labelOf([tool("search_ai_image_meta", LAST_WEEK, { count: 3 })])).toBe("按画面内容找上周的截图");
    expect(labelOf([tool("get_app_usage", {}, { start_local: "2026-11-17 00:00", end_local: "2026-11-17 16:24" })])).toBe("统计了今天的应用用时");
    expect(labelOf([tool("get_app_usage", { start_local: "2026-11-16", end_local: "2026-11-16" }, {})])).toBe("统计了昨天的应用用时");
  });

  it("英文按整句写（不把 This week 拼进句子），区间按 Intl 写", () => {
    const enLabel = (parts: any[]) => en(() => plain(labelOf(parts)));
    expect(enLabel([seg(THIS_WEEK)])).toBe("Went through this week's Moments");
    expect(enLabel([seg(LAST_WEEK)])).toBe("Went through last week's Moments");
    expect(enLabel([seg({ start_local: "2026-11-17 00:00" })])).toBe("Went through today's Moments");
    expect(enLabel([seg({ start_local: "2026-11-16", end_local: "2026-11-16" })])).toBe("Went through yesterday's Moments");
    expect(enLabel([seg({ start_local: "2026-11-01", end_local: "2026-11-09" })])).toBe("Went through Moments from Nov 1 – 9");
    expect(enLabel([tool("search_ai_image_meta", THIS_WEEK, { count: 3 })])).toBe("Searched this week's screenshots by what's on screen");
    expect(enLabel([tool("search_screenshots_ocr", { query: "", ...LAST_WEEK }, { count: 3 })])).toBe("Listed last week's screenshots");
    expect(enLabel([tool("get_app_usage", THIS_WEEK, {})])).toBe("Added up this week's app usage");
    expect(enLabel([seg({ end_local: "2026-11-15" })])).toBe("Went through Moments");
  });

  it("范围条：没写起点的画成开放起点（-Infinity），结束没写的到这一轮开始", () => {
    const open = withLocale("zh-CN", () => rowsOf(buildTurnModel([seg({ end_local: "2026-11-15" })], { running: false, startedAt: STARTED }))[0]);
    expect(open.ranges).toEqual([{ start: -Infinity, end: at(2026, 11, 16) }]);
    const noEnd = withLocale("zh-CN", () => rowsOf(buildTurnModel([seg({ start_local: "2026-11-17 00:00" })], { running: false, startedAt: STARTED }))[0]);
    expect(noEnd.ranges).toEqual([{ start: at(2026, 11, 17), end: STARTED }]);
  });
});

describe("被切开的推理（Codex 的 X、X#2）接成一段", () => {
  it("放在第一段的位置，文字直接拼接；没有 id 的不合并", () => {
    const model = buildTurnModel(
      [
        { type: "reasoning", id: "r:x", text: "上周同期的记录", state: "done" },
        tool("get_frame_text", { ids: [1] }, { count: 1 }),
        { type: "reasoning", id: "r:x#2", text: "不完整。", state: "done" },
        tool("get_images", { ids: [1] }, { count: 1 }),
        reasoning("没有 id"),
        tool("get_images", { ids: [2] }, { count: 1 }),
        reasoning("也没有 id"),
        text("答案"),
      ],
      { running: false },
    );
    expect(kinds(model)).toEqual(["reasoning", "frameText", "images", "reasoning", "reasoning"]);
    const first = model.items[0];
    expect(first.type === "reasoning" && first.text).toBe("上周同期的记录不完整。");
  });

  it("后一段还在流式输出：合并后是运行中", () => {
    const model = buildTurnModel(
      [{ type: "reasoning", id: "r:y", text: "先", state: "done" }, tool("get_images", { ids: [1] }, { count: 1 }), { type: "reasoning", id: "r:y#2", text: "再", state: "streaming" }],
      { running: true },
    );
    const first = model.items[0];
    expect(first.type === "reasoning" && first.status).toBe("running");
    expect(model.current).toBe(first);
  });
});

describe("状态", () => {
  it("报错的调用是 error（工具返回 { error } 也算），说明按界面语言重说", () => {
    const model = buildTurnModel(
      [tool("search_segments", {}, { error: "动态事件 #7 不存在" }), { type: "tool-get_images", toolCallId: "x", state: "output-error", input: { ids: [1] }, errorText: "执行失败" }],
      { running: false },
    );
    expect(model.tools.map((step) => step.status)).toEqual(["error", "error"]);
    expect(model.tools[0].error).toBe("动态事件 #7 不存在");
    expect(rowsOf(model).map((row) => [row.status, row.error])).toEqual([
      ["error", "动态事件 #7 不存在"],
      ["error", "执行失败"],
    ]);
  });

  it("等你确认 / 已拒绝的 MCP 配置调用", () => {
    const waiting = buildTurnModel([tool("configure_mcp_server", { action: "remove", name: "x" }, undefined, "approval-requested")], { running: false });
    expect(waiting.tools[0].status).toBe("waiting");
    const row = rowsOf(waiting)[0];
    expect([row.status, row.detail]).toEqual(["waiting", "需要你确认"]);
    expect(waiting.current).toBe(row);
    expect(waiting.approvals).toHaveLength(1);
    const denied = buildTurnModel([{ ...tool("configure_mcp_server", { action: "remove" }), state: "output-denied", approval: { id: "a", approved: false } }], { running: false });
    expect(denied.tools[0].status).toBe("denied");
    expect(rowsOf(denied)[0].status).toBe("denied");
  });

  it("没有结果、消息也不在跑了：停住了（不是转圈）", () => {
    const model = buildTurnModel([tool("get_images", { ids: [1, 2, 3] })], { running: false });
    expect(model.tools[0].status).toBe("stopped");
    expect(rowsOf(model)[0].status).toBe("stopped");
    const live = buildTurnModel([tool("get_images", { ids: [1, 2, 3] })], { running: true });
    expect(live.tools[0].status).toBe("running");
    expect(rowsOf(live)[0].running).toBe("正在看 3 张截图");
  });

  it("子代理：运行中按任务列出，完成后按结果列出（失败的写原因）", () => {
    const running = buildTurnModel([tool("delegate_subagents", { tasks: [{ name: "查网页", task: "a" }, { task: "b" }] })], { running: true });
    expect(running.tools[0].subagents?.map((row) => [row.name, row.status])).toEqual([
      ["查网页", "running"],
      ["助手 2", "running"],
    ]);
    expect(running.tools[0].label).toBe("2 个助手分头查找");
    const done = buildTurnModel(
      [
        tool(
          "delegate_subagents",
          { tasks: [{ task: "a" }, { task: "b" }] },
          { count: 2, ok: false, results: [{ id: "s1", name: "A", ok: true, duration_ms: 3000 }, { id: "s2", name: "B", ok: false, error: "超时" }] },
        ),
      ],
      { running: false },
    );
    expect(done.tools[0].subagents?.map((row) => [row.name, row.status, row.durationMs ?? null, row.error ?? null])).toEqual([
      ["A", "done", 3000, null],
      ["B", "error", null, "超时"],
    ]);
  });
});

describe("自动展开（fix2 §4 / R21）：默认收起、用户点开才开；只有等你确认自动展开", () => {
  it("运行中出现工具行也不替用户展开；完成后、历史消息默认收起", () => {
    expect(autoExpanded({ waiting: false })).toBe(false);
  });

  it("等你确认（要用户动作）照旧展开", () => {
    expect(autoExpanded({ waiting: true })).toBe(true);
  });
});

describe("rowHasContext（fix2 §8.1）：哪些行能点开看「这一步交给 AI 的内容」", () => {
  const rowOf = (parts: any[], running = false) => rowsOf(buildTurnModel(parts, { running }))[0];

  it("计划、改 MCP 设置、整行都还在跑 / 等确认的调用：不是开关", () => {
    expect(rowHasContext(rowOf([tool("update_todos", { items: [{ text: "a" }] }, { count: 1, items: [{ text: "a" }] })]))).toBe(false);
    expect(rowHasContext(rowOf([tool("search_segments", { query: "耳机" })], true))).toBe(false);
    expect(rowHasContext(rowOf([tool("search_segments", undefined, undefined, "input-streaming")], true))).toBe(false);
    expect(rowHasContext(rowOf([tool("configure_mcp_server", { name: "x" }, { ok: true })]))).toBe(false);
    expect(rowHasContext(rowOf([tool("configure_mcp_server", { name: "x" }, undefined, "approval-requested")], true))).toBe(false);
  });

  it("完成的、失败的（列 AI 收到的报错）、翻页中已有完成页的：是开关", () => {
    expect(rowHasContext(rowOf([tool("search_segments", { query: "耳机" }, { count: 2, segments: [] })]))).toBe(true);
    expect(rowHasContext(rowOf([tool("get_frame_text", { ids: [1] }, { count: 0, frames: [] })]))).toBe(true);
    expect(rowHasContext(rowOf([invalid("search_segments", { limit: 100 })]))).toBe(true);
    // 同一次查询翻页：第一页完成、第二页还在跑
    const paged = rowOf(
      [
        tool("search_segments", { ...THIS_WEEK, limit: 50, offset: 0 }, { count: 50, total_count: 79, has_more: true, segments: [] }),
        tool("search_segments", { ...THIS_WEEK, limit: 50, offset: 50 }),
      ],
      true,
    );
    expect(paged.members).toHaveLength(2);
    expect(paged.status).toBe("running");
    expect(rowHasContext(paged)).toBe(true);
  });
});

describe("正文开始", () => {

  it("工具之后只有一句短说明：还不算开始写回答；正文够长或换行了才算", () => {
    const short = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("我再看看截图")], { running: true });
    expect(short.answerStarted).toBe(false);
    const long = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("昨".repeat(ANSWER_START_CHARS))], { running: true });
    expect(long.answerStarted).toBe(true);
    const newline = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("结论\n- 13:05")], { running: true });
    expect(newline.answerStarted).toBe(true);
  });

  it("运行中第一层说的是最后一个在跑的行；正文开始后不再说「正在想」", () => {
    const model = buildTurnModel([tool("search_segments", { query: "耳机" })], { running: true });
    expect(model.current?.type === "row" && model.current.running).toBe("正在搜索动态「耳机」");
    const writing = buildTurnModel([reasoning("想好了"), text("结论")], { running: true });
    expect(writing.current).toBeNull();
    expect(writing.answerText).toBe("结论");
  });
});

describe("第一层的一句话：完成后只写用时", () => {
  const idle = { running: false, waiting: false, errored: false, stopped: false, hasParts: true, cliFallback: null, elapsedMs: null };
  const model = buildTurnModel([tool("search_segments", {}, { count: 4 }), text("答案")], { running: false });

  it("完成：「用时 3 分 11 秒」；不到 1 秒按 1 秒写；没有计时（老消息）写「已完成」", () => {
    expect(lineText(model, { ...idle, elapsedMs: 191_605 })).toEqual({ kind: "done", text: "用时 3 分 11 秒", timed: true });
    expect(lineText(model, { ...idle, elapsedMs: 900 })).toEqual({ kind: "done", text: "用时 1 秒", timed: true });
    expect(lineText(model, { ...idle, elapsedMs: 0 }).text).toBe("用时 1 秒");
    expect(lineText(model, idle)).toEqual({ kind: "done", text: "已完成", timed: false });
    // 只有正文、没有工具的回答也一样
    expect(lineText(buildTurnModel([text("答")], { running: false }), { ...idle, elapsedMs: 5_200 }).text).toBe("用时 5 秒");
  });

  it("停止：「已停止 · 12 秒」（不带「用时」）；没有计时只写「已停止」", () => {
    expect(lineText(model, { ...idle, stopped: true, elapsedMs: 12_400 })).toEqual({ kind: "stopped", text: "已停止 · 12 秒", timed: true });
    expect(lineText(model, { ...idle, stopped: true })).toEqual({ kind: "stopped", text: "已停止", timed: false });
  });

  it("出错：「未完成」；运行中是活标题那一句；等确认「等你确认 · 标签」", () => {
    const live = buildTurnModel([tool("search_segments", { query: "耳机" })], { running: true });
    expect(lineText(live, { ...idle, running: true, elapsedMs: 12_000 })).toEqual({ kind: "running", text: "正在搜索动态「耳机」", timed: false });
    expect(lineText(live, { ...idle, running: true, hasParts: false, elapsedMs: 1000 }).text).toBe("正在连接…");
    expect(lineText(model, { ...idle, waiting: true, elapsedMs: 5000 })).toEqual({ kind: "waiting", text: "等你确认", timed: false });
    const approval = buildTurnModel([tool("configure_mcp_server", { action: "remove", name: "x" }, undefined, "approval-requested")], { running: false });
    expect(lineText(approval, { ...idle, waiting: true }).text).toBe("等你确认 · 修改外部 MCP 设置");
    expect(lineText(model, { ...idle, errored: true, elapsedMs: 5000 })).toEqual({ kind: "error", text: "未完成", timed: false });
  });

  it("英文：Took 3m 11s、Stopped · 12s、Didn't finish、Done", () => {
    en(() => {
      expect(lineText(model, { ...idle, elapsedMs: 191_605 }).text).toBe("Took 3m 11s");
      expect(lineText(model, { ...idle, stopped: true, elapsedMs: 12_000 }).text).toBe("Stopped · 12s");
      expect(lineText(model, { ...idle, errored: true }).text).toBe("Didn't finish");
      expect(lineText(model, idle).text).toBe("Done");
      expect(lineText(model, { ...idle, running: true, hasParts: false }).text).toBe("Connecting…");
      expect(PROCESS_EN["参数不对，没有执行"]).toBe("Invalid parameters, so it didn't run");
    });
  });

  it("完成后的同类计数摘要（悬停提示里用）按工具类别汇总", () => {
    const counted = buildTurnModel(
      [tool("search_segments", {}, { count: 4 }), tool("search_segments", {}, { count: 2 }), tool("get_frame_text", { ids: [1, 2] }, { count: 2 }), text("答案")],
      { running: false },
    );
    expect(summarizeTurn(counted)).toBe("查了 6 段动态，细读 2 张截图");
  });

  it("只有推理：「想了想」；什么都没有：「写回答」", () => {
    expect(summarizeTurn(buildTurnModel([reasoning("嗯"), text("答")], { running: false }))).toBe("想了想");
    expect(summarizeTurn(buildTurnModel([text("答")], { running: false }))).toBe("写回答");
  });
});

describe("英文：命中数、进行中的说法、细读那一行、一次调用的一句摘要（数到 1 用单数）", () => {
  it("presentTool / 行 / toolSummaryText", () => {
    en(() => {
      expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 1 }).label).toBe("Looked at 1 screenshot from a Moment");
      expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 3 }).label).toBe("Looked at 3 screenshots from a Moment");
      expect(presentTool("get_images", { ids: [9] }, undefined).running).toBe("Looking at 1 screenshot");
      expect(presentTool("get_frame_text", { ids: [9, 10] }, undefined).running).toBe("Reading the text in 2 screenshots closely");
      const frames = rowsOf(
        buildTurnModel(
          [tool("get_frame_text", { ids: [1] }, { count: 1 }), tool("get_frame_text", { ids: [2] }, { count: 0 }), tool("get_frame_text", { ids: [3] }, { count: 0 })],
          { running: false },
        ),
      )[0];
      expect(frames.label).toBe("Read the text in 1 screenshot closely");
      expect(rowsOf(buildTurnModel([tool("search_screenshots_ocr", { query: "a" }, { count: 1, total_count: 1 }), tool("search_screenshots_ocr", { query: "b" }, { count: 0, total_count: 0 })], { running: false }))[0].detail).toBe("1 match");
      expect(toolSummaryText(tool("get_frame_text", { ids: [5] }, { count: 1 }))).toBe("#5 · 1 frame");
      expect(toolSummaryText(tool("update_todos", { items: [{}] }, { count: 1 }))).toBe("1 item");
    });
  });
});

describe("英文词条：过程区用到的每一句都有英文（扫源码里的中文 key）", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const CJK = /[一-鿿]/;
  const unquote = (raw: string) => JSON.parse(`"${raw}"`) as string;
  const keysIn = (source: string, all: boolean): string[] => {
    const code = stripComments(source);
    const keys = new Set<string>();
    const add = (raw: string) => {
      const key = unquote(raw);
      if (CJK.test(key)) keys.add(key);
    };
    if (all) {
      for (const m of code.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) add(m[1]);
    } else {
      for (const m of code.matchAll(/\b(?:t|tf)\(\s*"((?:[^"\\]|\\.)*)"/g)) add(m[1]);
      for (const m of code.matchAll(/\b(?:plural|counted)\(\s*[^,]+,\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"/g)) {
        add(m[1]);
        add(m[2]);
      }
      for (const m of code.matchAll(/\b(?:done|running):\s*"((?:[^"\\]|\\.)*)"/g)) add(m[1]);
      for (const m of code.matchAll(/\?\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
        add(m[1]);
        add(m[2]);
      }
    }
    return [...keys];
  };

  it("TurnProcess / LiveTitle / liveText / StepContext 里的每句中文、toolPresenter 里 t / tf / 整句表的每个 key", () => {
    const keys = [
      ...["./TurnProcess.tsx", "./LiveTitle.tsx", "./liveText.ts", "./StepContext.tsx"].flatMap((path) => keysIn(read(path), true)),
      ...keysIn(read("./toolPresenter.ts"), false),
    ];
    expect(keys.length).toBeGreaterThan(120);
    en(() => {
      for (const key of keys) {
        const english = i18n.t(key);
        expect(english, key).not.toBe(key);
        expect(english, key).not.toMatch(CJK);
      }
    });
  });

  // S05：每一行点开后的表（引擎 + 每个工具的列 / 展开内容）。引号里的每句中文都是界面文案（注释除外）。
  // 引擎的纯逻辑在 stepTableLogic.ts（不叫 stepTable.ts：不分大小写的文件系统上 "./StepTable" 会先解析到它）
  const S05_FILES = ["./StepTable.tsx", "./stepTableLogic.ts", "./RowTable.tsx", "./stepColumns.tsx", "./stepCells.tsx", "./stepDetails.tsx", "./stepModel.ts"];

  it("S05 表格：StepTable / stepTableLogic / RowTable / stepColumns / stepCells / stepDetails / stepModel 里引号中的每句中文都有英文", () => {
    const keys = S05_FILES.flatMap((path) => keysIn(read(path), true));
    expect(keys.length).toBeGreaterThan(60);
    en(() => {
      for (const key of keys) {
        const english = i18n.t(key);
        expect(english, key).not.toBe(key);
        expect(english, key).not.toMatch(CJK);
      }
    });
  });

  it("S05 表格的新词条在这个模块的词典里；表头不借核心词典里意思不同的「截图 / 重点 / 范围 / 查看截图」", () => {
    const keys = [
      "复制表格",
      "按{col}降序",
      "时长",
      "标题",
      "截图数",
      "命中处",
      "交给 AI",
      "范围 / 应用",
      "按词",
      "按截图",
      "重点步骤",
      "有摘要",
      "按开始时间倒序",
      "按命中数降序",
      "没有摘要",
      "0 · 没找到",
      "交给 AI {count} 段",
      "1 条现在不再显示",
      "{count} 条现在不再显示",
      "1 次，没有恢复",
      "{count} 次，没有恢复",
      "AI 收到的原话就是这一句",
      "都来自动态",
      "AI 想看",
      "AI 标了 {k} 步 / 共 {n} 步",
      "摘录里没有「{q}」：命中处在截图的后半部分",
    ];
    for (const key of keys) expect(PROCESS_EN[key], key).toBeTruthy();
    expect(PROCESS_EN["截图数"]).toBe("Shots");
    expect(PROCESS_EN["标题"]).toBe("Moment");
    expect(PROCESS_EN["重点步骤"]).toBe("Key steps");
    en(() => {
      // 核心 / 别的模块里已有、表里直接用的（同一句中文全应用一种英文）
      expect(i18n.t("时间范围")).toBe("Time range");
      expect(i18n.t("查看这张截图")).not.toBe("Looked at screenshots");
      expect(i18n.t("显示全部 {n} 行")).toBe("Show all {n} rows");
    });
    // 这几个中文在核心词典里是别的意思，S05 的源码不拿它们当 t() 的 key
    for (const path of S05_FILES) {
      const code = read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const bad of ["截图", "重点", "范围", "查看截图"]) expect(code.includes(`t("${bad}")`), `${path} t("${bad}")`).toBe(false);
    }
  });

  it("附录 C 的新词条在这个模块的词典里（核心词典已有的「停止」「、」「用时 {d}」不重写）", () => {
    const keys = [
      "翻本周的动态",
      "翻上周的动态",
      "翻今天的动态",
      "翻昨天的动态",
      "翻 {range} 的动态",
      "正在翻本周的动态",
      "正在翻 {range} 的动态",
      "{n} 页，共 {total} 段",
      "{n} 页，{read} / {total} 段",
      "{done} / {total} 段",
      "在截图文字里搜了 {times} 次",
      "找到 {count} 处",
      "找到 1 处",
      "参数不对，已重试",
      "{count} 次参数不对，已重试",
      "出错 {count} 次，已重试",
      "定了 {count} 步计划",
      "定了 1 步计划",
      "看了动态「{title}」的 {count} 张截图",
      "看了 {k} 段动态的截图",
      "读了动态「{title}」的完整总结",
      "细读了 {count} 张截图里的文字",
      "正在细读 {count} 张截图里的文字",
      "看了 {count} 张截图",
      "按画面内容找本周的截图",
      "列出本周的截图",
      "统计了本周的应用用时",
      "翻动态",
      "正在翻动态",
      "按画面内容找截图",
      "列出截图",
      "统计了应用用时",
      "查看这次交给 AI 的内容",
      "交给 AI 的内容",
      "已停止 · {d}",
      "未完成",
    ];
    for (const key of keys) expect(PROCESS_EN[key], key).toBeTruthy();
    expect(PROCESS_EN["翻 {range} 的动态"]).toBe("Went through Moments from {range}");
    expect(PROCESS_EN["查看这次交给 AI 的内容"]).toBe("See what this step gave the AI");
    // 列表末尾聚合的「看交给 AI 的内容」入口和它的计数摘要删掉了（fix2 §8：每一行自己点开）
    for (const gone of ["看交给 AI 的内容", "动态 {n} 段", "截图文字 {n} 处", "{n} 张截图全文", "{n} 段动态总结", "{n} 张样本截图", "{n} 条画面描述"]) {
      expect(gone in PROCESS_EN, gone).toBe(false);
    }
    en(() => {
      expect(i18n.t("停止")).toBe("Stop");
      expect(i18n.t("、")).not.toBe("、");
    });
    expect("停止" in PROCESS_EN || "、" in PROCESS_EN).toBe(false);
  });
});

describe("计时：只读 startedAt / finishedAt", () => {
  it("turnTiming：计时读 metadata.startedAt；还没有时退回发送时刻", () => {
    expect(turnTiming({ metadata: { startedAt: 100 } }, { running: true, pendingSince: 50 }).startedAt).toBe(100);
    expect(turnTiming(undefined, { running: true, pendingSince: 50 }).startedAt).toBe(50);
    expect(turnTiming({ metadata: { startedAt: 100, finishedAt: 200 } }, { running: false, pendingSince: null })).toEqual({
      startedAt: 100,
      finishedAt: 200,
      running: false,
    });
  });

  it("turnTimingOf（过程行和来源说明行同一个口径）：第一条的 startedAt 和最后一条的计时取早的；formatTook 至少 1 秒", () => {
    const first = { metadata: { startedAt: 100 } };
    const last = { metadata: { startedAt: 150, finishedAt: 900 } };
    expect(turnTimingOf([first, last], { running: false, pendingSince: null })).toEqual({ startedAt: 100, finishedAt: 900, running: false });
    expect(turnTimingOf([last], { running: false, pendingSince: null })).toEqual({ startedAt: 150, finishedAt: 900, running: false });
    expect(turnTimingOf([], { running: true, pendingSince: 42 }).startedAt).toBe(42);
    expect(formatTook(0)).toBe("1 秒");
    expect(formatTook(600)).toBe("1 秒");
    expect(formatTook(14_000)).toBe("14 秒");
  });

  it("turnElapsed：运行中按现在算，完成按 finishedAt 算，切会话 / 重挂载不归零（只依赖 startedAt）", () => {
    const startedAt = 1_000_000;
    expect(turnElapsed({ startedAt, finishedAt: null, running: true }, startedAt + 12_400)).toBe(12_400);
    // 「重挂载」：同一条消息、晚些时候再算，仍从 startedAt 起
    expect(turnElapsed({ startedAt, finishedAt: null, running: true }, startedAt + 30_000)).toBe(30_000);
    expect(turnElapsed({ startedAt, finishedAt: startedAt + 14_000, running: false }, startedAt + 99_000)).toBe(14_000);
    expect(turnElapsed({ startedAt: null, finishedAt: null, running: true }, startedAt)).toBeNull();
    expect(turnElapsed({ startedAt, finishedAt: null, running: false }, startedAt + 5)).toBeNull();
  });

  it("formatDuration", () => {
    expect(formatDuration(14_000)).toBe("14 秒");
    expect(formatDuration(65_000)).toBe("1 分 5 秒");
    expect(formatDuration(120_000)).toBe("2 分");
    expect(formatDuration(3_720_000)).toBe("1 小时 2 分");
    expect(formatDuration(300, { sub: true })).toBe("<1 秒");
    expect(formatDuration(300)).toBe("0 秒");
  });
});

describe("正文 / 卡片的 part 布局（AiAssistantMessage）", () => {
  it("最后一个步骤之后的文字进正文，之前的不进；configure_mcp_server 是卡片", () => {
    const parts = [
      { type: "text", text: "我先看看" },
      { type: "tool-call", toolName: "search_segments" },
      { type: "reasoning", text: "" },
      { type: "tool-call", toolName: "configure_mcp_server" },
      { type: "text", text: "好了" },
      { type: "image", image: "x" },
    ];
    const signature = partSignature(parts);
    expect(signature).toBe("text|c:search_segments|reasoning|c:configure_mcp_server|text|image");
    expect(layoutMessageParts(signature)).toEqual({ body: [4, 5], cards: [3] });
    expect(layoutMessageParts("text|text")).toEqual({ body: [0, 1], cards: [] });
    expect(layoutMessageParts("")).toEqual({ body: [], cards: [] });
  });
});

describe("压缩分隔线放哪", () => {
  const summary = { id: "sum_abc", role: "assistant", parts: [{ type: "text", text: "【此前对话摘要】\n用户在比较耳机 [frame: 12]" }] };

  it("最后一条被压缩的是回答：画在它末尾（一串 assistant 取第一条的 id）", () => {
    const visible = [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "a1b", role: "assistant" },
      { id: "u2", role: "user" },
      { id: "a2", role: "assistant" },
    ];
    expect(compactionBoundary([summary, visible[3], visible[4]], visible)).toEqual({
      messageId: "a1",
      position: "after",
      summary: "用户在比较耳机 [frame: 12]",
    });
  });

  it("最后一条被压缩的是用户消息：画在紧跟着的回答开头", () => {
    const visible = [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "u2", role: "user" },
      { id: "a2", role: "assistant" },
    ];
    expect(compactionBoundary([summary, visible[3]], visible)).toMatchObject({ messageId: "a2", position: "before" });
  });

  it("没压缩过、保留的第一条不在界面上（历史还没翻到）：不画", () => {
    const visible = [{ id: "u1", role: "user" }, { id: "a1", role: "assistant" }];
    expect(compactionBoundary(visible, visible)).toBeNull();
    expect(compactionBoundary([summary, { id: "zzz" }], visible)).toBeNull();
    expect(compactionBoundary([summary, visible[0]], visible)).toBeNull();
  });
});

/* ---------------- 本机 CLI 模型：和 API 模型同一套工具；只有工具没能启动的那一轮、桥接之前的旧消息写兜底说明 ---------------- */

describe("CLI 轮次的过程行（cliTools on / off / 旧消息）", () => {
  const idle = { running: false, waiting: false, errored: false, stopped: false, hasParts: true, elapsedMs: null };
  const searched = buildTurnModel(
    [tool("search_segments", { query: "耳机" }, { count: 4 }), tool("get_frame_text", { ids: [1, 2] }, { count: 2 }), text("答案")],
    { running: false },
  );

  it("cliFallbackOf：off 看元数据；没有 cliTools 元数据、没有工具步骤、不在跑、正常写完了的 CLI 消息才算旧消息", () => {
    const old = { startedAt: 100, finishedAt: 200, finishReason: "stop" };
    expect(cliFallbackOf({ cliTools: "off" }, { providerType: "codex-cli", hasToolParts: false, running: false })).toBe("off");
    expect(cliFallbackOf(old, { providerType: "claude-cli", hasToolParts: false, running: false })).toBe("legacy");
    // 工具照常可用的 CLI 轮次（调了工具 / 没调工具直接回答）：和 API 模型一样
    expect(cliFallbackOf({ cliTools: "on" }, { providerType: "claude-cli", hasToolParts: true, running: false })).toBeNull();
    expect(cliFallbackOf({ cliTools: "on", ...old }, { providerType: "codex-cli", hasToolParts: false, running: false })).toBeNull();
    expect(cliFallbackOf(old, { providerType: "claude-cli", hasToolParts: true, running: false })).toBeNull();
    // 还在跑的、API 模型
    expect(cliFallbackOf(undefined, { providerType: "claude-cli", hasToolParts: false, running: true })).toBeNull();
    expect(cliFallbackOf(old, { providerType: "openai", hasToolParts: false, running: false })).toBeNull();
    expect(cliFallbackOf(old, { providerType: "", hasToolParts: false, running: false })).toBeNull();
  });

  it("停止 / 出错的新 CLI 轮次（收不到 finish，元数据只有 start 那一份）不是旧消息", () => {
    // 「正在连接…」时按了停止：AI SDK 只发 abort，不发 finish；Ai.tsx 在 start 就标了 cliTools: "on"
    const stoppedNow = { providerType: "claude-cli", startedAt: 100, cliTools: "on" as const };
    expect(cliFallbackOf(stoppedNow, { providerType: "claude-cli", hasToolParts: false, running: false })).toBeNull();
    // 就算 start 的标记没写上（比如别的入口存的消息），没有 finishedAt 也不当旧消息
    const startOnly = { providerType: "codex-cli", startedAt: 100 };
    expect(cliFallbackOf(startOnly, { providerType: "codex-cli", hasToolParts: false, running: false })).toBeNull();
    // 出错：error 之后的 finish（带 cliTools: "on"）合并不进来，存下来的也只有 start 那一份
    const erroredSaved = { providerType: "codex-cli", startedAt: 100, cliTools: "on" as const };
    expect(cliFallbackOf(erroredSaved, { providerType: "codex-cli", hasToolParts: false, running: false })).toBeNull();
    // 这些轮次的一句话：停止写「已停止」，不写「只用了按关键词找到的截图文字」
    const stopped = stoppedOf({ type: "complete" }, stoppedNow, { running: false, waiting: false, errored: false });
    expect(stopped).toBe(true);
    const empty = buildTurnModel([{ type: "step-start" }], { running: false });
    expect(lineText(empty, { ...idle, stopped, cliFallback: cliFallbackOf(stoppedNow, { providerType: "claude-cli", hasToolParts: false, running: false }) })).toEqual({
      kind: "stopped",
      text: "已停止",
      timed: false,
    });
  });

  it("stoppedOf：运行时从不报 cancelled，按「开始过、没写完、不在跑」认", () => {
    const idleState = { running: false, waiting: false, errored: false };
    expect(stoppedOf({ type: "incomplete", reason: "cancelled" }, undefined, idleState)).toBe(true);
    expect(stoppedOf({ type: "complete" }, { startedAt: 1 }, idleState)).toBe(true);
    expect(stoppedOf({ type: "complete" }, { startedAt: 1, finishedAt: 2 }, idleState)).toBe(false);
    // 正在跑 / 等确认 / 正显示着出错：不算停止
    expect(stoppedOf({ type: "running" }, { startedAt: 1 }, { ...idleState, running: true })).toBe(false);
    expect(stoppedOf({ type: "requires-action" }, { startedAt: 1 }, { ...idleState, waiting: true })).toBe(false);
    expect(stoppedOf({ type: "incomplete", reason: "error" }, { startedAt: 1 }, { ...idleState, errored: true })).toBe(false);
    // 很早以前存的消息（没有 startedAt）：不知道，不说停止
    expect(stoppedOf({ type: "complete" }, {}, idleState)).toBe(false);
    expect(stoppedOf(undefined, undefined, idleState)).toBe(false);
  });

  it("cliTools on 的 CLI 轮次：和 API 模型一样只写用时（计数摘要在悬停提示里）", () => {
    const fallback = cliFallbackOf({ cliTools: "on" }, { providerType: "claude-cli", hasToolParts: true, running: false });
    expect(lineText(searched, { ...idle, cliFallback: fallback, elapsedMs: 14_000 })).toEqual({ kind: "done", text: "用时 14 秒", timed: true });
    expect(summarizeTurn(searched)).toBe("查了 4 段动态，细读 2 张截图");
  });

  it("cliTools off：「工具没能启动，这一轮没有回答」+ 一行原因；「重试 ›」只给最后一条、没有别的在跑", () => {
    const empty = buildTurnModel([{ type: "step-start" }], { running: false });
    expect(lineText(empty, { ...idle, cliFallback: "off", elapsedMs: 3000 })).toEqual({ kind: "off", text: "工具没能启动，这一轮没有回答", timed: false });
    expect(cliReasonText({ cliToolsReason: "mcp_start_timeout", cliToolsMessage: "pending" }, "claude-cli")).toBe(
      "Claude Code 等了 20 秒也没连上 ScreenMemo 的工具",
    );
    // 光秃秃的状态词不夹进中文句子
    expect(cliReasonText({ cliToolsReason: "mcp_start_failed", cliToolsMessage: "failed" }, "codex-cli")).toBe(
      "Codex 没能启动 ScreenMemo 的工具。重试一次；一直这样就重启 ScreenMemo",
    );
    expect(cliReasonText({ cliToolsReason: "mcp_start_failed", cliToolsMessage: "MCP client failed to start: program not found" }, "codex-cli")).toBe(
      "Codex 没能启动 ScreenMemo 的工具：MCP client failed to start: program not found",
    );
    // 主进程比界面旧（开发时界面热更新、主进程没重启）：说重启，不说重装
    expect(cliReasonText({ cliToolsReason: "runner_outdated", cliToolsMessage: "the CLI runner did not start ScreenMemo's tools" }, "claude-cli")).toBe(
      "ScreenMemo 需要重启才能为这一轮启动工具",
    );
    expect(cliReasonText({ cliToolsReason: "endpoint_failed", cliToolsMessage: "no tools for this turn" }, "claude-cli")).toBe(
      "ScreenMemo 没能为这一轮准备工具。重试一次；一直这样就重启 ScreenMemo",
    );
    expect(cliReasonText({ cliToolsReason: "flags_rejected" }, "codex-cli")).toBe("Codex 不支持外部工具，可能版本太旧。更新 Codex 后重试");
    expect(cliReasonText({ cliToolsReason: "runtime_missing" }, "claude-cli")).toBe("ScreenMemo 的工具组件不完整，重新安装 ScreenMemo 可以修复");
    expect(cliReasonText({ cliToolsReason: "endpoint_failed", cliToolsMessage: "listen EACCES" }, "claude-cli")).toBe(
      "ScreenMemo 没能为这一轮准备工具：listen EACCES",
    );
    expect(canRetryCliTurn("off", { isLast: true, threadRunning: false })).toBe(true);
    expect(canRetryCliTurn("off", { isLast: false, threadRunning: false })).toBe(false);
    expect(canRetryCliTurn("off", { isLast: true, threadRunning: true })).toBe(false);
  });

  it("旧 CLI 消息：中性的一句「只用了按关键词找到的截图文字」，不给按钮", () => {
    const old = buildTurnModel([text("你昨天在看线性代数")], { running: false });
    expect(lineText(old, { ...idle, cliFallback: "legacy" })).toEqual({ kind: "done", text: "只用了按关键词找到的截图文字", timed: false });
    expect(canRetryCliTurn("legacy", { isLast: true, threadRunning: false })).toBe(false);
    expect(canRetryCliTurn(null, { isLast: true, threadRunning: false })).toBe(false);
  });

  it("出错 / 停止 / 运行中优先于兜底说明", () => {
    const empty = buildTurnModel([], { running: false });
    expect(lineText(empty, { ...idle, errored: true, cliFallback: "off" }).kind).toBe("error");
    expect(lineText(empty, { ...idle, stopped: true, cliFallback: "legacy" }).text).toBe("已停止");
    expect(lineText(empty, { ...idle, running: true, hasParts: false, cliFallback: null }).text).toBe("正在连接…");
  });

  it("原因的说法只讲哪一环、怎么修，不说模型不行；每句都有英文", () => {
    const reasons = [
      "runtime_missing",
      "endpoint_failed",
      "flags_rejected",
      "protocol_unsupported",
      "mcp_start_failed",
      "mcp_start_timeout",
      "lockdown_unavailable",
      "runner_outdated",
    ] as const;
    // 带原话的、不带原话的两种说法都要有英文
    for (const reason of reasons) {
      for (const detail of ["x", "spawn ENOENT: no such file"]) {
        const { key } = bridgeFailureCopy(reason, detail, "Codex");
        expect(key).not.toMatch(/模型/);
        expect(PROCESS_EN[key], key).toBeTruthy();
      }
    }
    const keys = [
      "工具没能启动，这一轮没有回答",
      "只用了按关键词找到的截图文字",
      "重试 ›",
      "工具超时，没有拿到结果",
      "{cli} 取消了这次工具调用：{detail}",
      "这一轮查找的步骤太多，先停在这里。已经写出的部分保留，可以把问题问得更具体后重试",
    ];
    for (const key of keys) expect(PROCESS_EN[key], key).toBeTruthy();
    expect(PROCESS_EN["工具没能启动，这一轮没有回答"]).toBe("Tools didn't start, so there's no answer for this turn");
    expect(PROCESS_EN["只用了按关键词找到的截图文字"]).toBe("Used keyword-matched screenshot text only");
  });
});

describe("工具没能启动不怪模型：删掉的旧说法不再出现", () => {
  const SRC = fileURLToPath(new URL("../../", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name)) files.push(path);
    }
  };
  walk(SRC);
  // 拆开再拼：这个文件自己不该被验收的 grep 搜到
  const glue = (...parts: string[]) => parts.join("");
  const removedKeys = [
    glue("只用了相关的截图文字片段（当前模型不能调", "用工具）"),
    glue("换", "模型 ›"),
    glue("当前模型只", "能回答，不能执", "行动作"),
    glue("换", "模", "型"),
  ].map((key) => JSON.stringify(key));
  const phrases = [glue("不能调", "用工具"), glue("只", "能回答"), glue("不能执", "行动作"), glue("换", "模型 ›"), "can't use tools", "can only answer"];

  it("删掉的 key 在 src 里都不在了（界面文案、词典）", () => {
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const key of removedKeys) expect(source.includes(key), `${file} ${key}`).toBe(false);
    }
  });

  it("界面代码和词典里没有说模型用不了工具、劝人换个模型的话", () => {
    for (const file of files) {
      if (/\.test\.tsx?$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      for (const phrase of phrases) expect(source.includes(phrase), `${file} ${phrase}`).toBe(false);
    }
  });
});
