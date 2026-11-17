import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { turnTiming } = await import("./context");
const { canRetryCliTurn, cliFallbackOf, cliReasonText, lineText, stoppedOf } = await import("./TurnProcess");
const { bridgeFailureCopy } = await import("../../ai/cliTools");
const { default: PROCESS_EN } = await import("./strings/process");
const {
  ANSWER_START_CHARS,
  autoExpanded,
  buildTurnModel,
  compactionBoundary,
  formatDuration,
  layoutMessageParts,
  partSignature,
  summarizeTurn,
  turnElapsed,
} = await import("./toolPresenter");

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

describe("buildTurnModel：一条消息只有一个过程（分组）", () => {
  it("工具和推理都进步骤，最后一个步骤之后的文字是正文", () => {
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
    expect(model.items.map((item) => item.type)).toEqual(["reasoning", "tool"]);
    expect(model.answerText).toBe("昨天下午主要在学线性代数。");
    expect(model.hasProcess).toBe(true);
    const step = model.items[1];
    expect(step.type === "tool" && step.label).toBe("搜索动态「线性代数」");
    expect(step.type === "tool" && step.detail).toBe("6 段");
    expect(step.type === "tool" && step.durationMs).toBe(1200);
  });

  it("模型在工具之间插的文字是步骤之间的说明，不进正文", () => {
    const model = buildTurnModel(
      [
        text("我先看看使用时长"),
        tool("search_segments", {}, { count: 2 }),
        text("再看看截图"),
        tool("get_images", { ids: [1, 2] }, { count: 2, frame_ids: [1, 2] }),
        text("结论：……"),
      ],
      { running: false },
    );
    expect(model.items.map((item) => item.type)).toEqual(["note", "tool", "note", "tool"]);
    expect(model.items[0].type === "note" && model.items[0].text).toBe("我先看看使用时长");
    expect(model.answerText).toBe("结论：……");
    // get_images 看过的截图：缩略图条
    const images = model.items[3];
    expect(images.type === "tool" && images.frameIds).toEqual([1, 2]);
  });

  it("同一个 toolCallId 出现两次（concat 合并的几条消息）：保留第一次的位置、最后一次的状态（和 assistant-ui 的去重一致）", () => {
    const first = tool("configure_mcp_server", { action: "disable", name: "Notion" }, undefined, "approval-requested");
    const later = { ...first, state: "output-available", output: { ok: true, tools_changed: true } };
    const model = buildTurnModel([first, text("好的，"), later, text("已经停用了。")], { running: false });
    expect(model.tools).toHaveLength(1);
    expect(model.tools[0].status).toBe("done");
    // assistant-ui 把后一次去掉、留在第一次的位置：两段文字都在最后一个步骤之后，都是正文（不会既是说明又进正文）
    expect(model.items.map((item) => item.type)).toEqual(["tool"]);
    expect(model.answerText).toBe("好的，已经停用了。");
  });

  it("update_todos 不单独成步：最新一次里还没做完的项变成 ○ 计划步骤；current_time 不成步（过程里不列「理解问题」）", () => {
    const model = buildTurnModel(
      [
        tool("current_time", {}, { now_local: "2026-11-16 15:41" }),
        tool("update_todos", { items: [{ text: "搜索动态", status: "pending" }, { text: "写周报", status: "pending" }] }, { count: 2 }),
        tool("search_segments", { query: "course" }, { count: 23 }),
        tool(
          "update_todos",
          {
            items: [
              { text: "搜索动态", status: "completed" },
              { text: "按课程汇总，写周报", status: "in_progress" },
              { text: "导出文件", status: "pending" },
            ],
          },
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
    expect(model.items.map((item) => (item.type === "tool" ? item.name : item.type))).toEqual(["search_segments"]);
    expect(model.plan.map((p) => [p.text, p.status])).toEqual([
      ["按课程汇总，写周报", "in_progress"],
      ["导出文件", "pending"],
    ]);
    expect(model.tools.map((step) => step.name)).toEqual(["search_segments"]);
    expect("timeParts" in model).toBe(false);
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

describe("同类工具连续 ≥3 次合并成一行", () => {
  it("3 次细读截图文字合并：「细读 5 张截图的文字」", () => {
    const model = buildTurnModel(
      [
        tool("get_frame_text", { ids: [1, 2] }, { count: 2, duration_ms: 300 }),
        tool("get_frame_text", { ids: [3] }, { count: 1, duration_ms: 200 }),
        tool("get_frame_text", { ids: [4, 5] }, { count: 2, duration_ms: 500 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(model.items).toHaveLength(1);
    const group = model.items[0];
    expect(group.type).toBe("group");
    if (group.type !== "group") return;
    expect(group.label).toBe("细读 5 张截图的文字");
    expect(group.items.map((item) => item.type)).toEqual(["tool", "tool", "tool"]);
    expect(group.durationMs).toBe(1000);
    expect(group.status).toBe("done");
    // 合并不影响计数：摘要按每次调用算
    expect(model.tools).toHaveLength(3);
  });

  it("推理 / 说明打断合并：夹在中间的推理不再收进组里，前后各算各的", () => {
    const model = buildTurnModel(
      [
        tool("get_frame_text", { ids: [1] }, { count: 1 }),
        tool("get_frame_text", { ids: [2] }, { count: 1 }),
        tool("get_frame_text", { ids: [3] }, { count: 1 }),
        reasoning("还不够"),
        tool("get_frame_text", { ids: [4] }, { count: 1 }),
        tool("get_frame_text", { ids: [5] }, { count: 1 }),
        tool("get_frame_text", { ids: [6] }, { count: 1 }),
        text("再看看"),
        tool("get_frame_text", { ids: [7] }, { count: 1 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(model.items.map((item) => item.type)).toEqual(["group", "reasoning", "group", "note", "tool"]);
    for (const item of model.items) if (item.type === "group") expect(item.items.every((x) => x.type === "tool")).toBe(true);
  });

  it("组的搜索词去重、按先后；组里有一行没恢复的失败时整组照常是完成，只记 failedCount", () => {
    const model = buildTurnModel(
      [
        tool("search_screenshots_ocr", { query: "本周" }, { count: 2 }),
        tool("search_screenshots_ocr", { query: "上周" }, { count: 3 }),
        tool("search_screenshots_ocr", { query: "本周" }, { error: "范围太大" }),
        tool("search_screenshots_ocr", { query: " " }, { count: 1 }),
        tool("search_screenshots_ocr", { query: "近7天" }, { count: 4 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(model.items).toHaveLength(1);
    const group = model.items[0];
    if (group.type !== "group") throw new Error("not a group");
    expect(group.queries).toEqual(["本周", "上周", "近7天"]);
    // 第 3 次（失败）后面跟的是同名的第 4 次：算重试，不是没恢复的失败
    expect(group.retryCount).toBe(1);
    expect(group.failedCount).toBe(0);
    expect(group.items).toHaveLength(4);
    expect(group.label).toBe("在截图文字里找了 4 次");
    const failing = buildTurnModel(
      [
        tool("search_screenshots_ocr", { query: "a" }, { count: 2 }),
        tool("search_screenshots_ocr", { query: "b" }, { count: 3 }),
        tool("search_screenshots_ocr", { query: "c" }, { count: 1 }),
        tool("search_screenshots_ocr", { query: "d" }, { error: "坏了" }),
        tool("get_images", { ids: [1] }, { count: 1 }),
      ],
      { running: false },
    );
    const g = failing.items[0];
    if (g.type !== "group") throw new Error("not a group");
    expect(g.status).toBe("done");
    expect(g.failedCount).toBe(1);
    // 全部失败才是失败（同一类、不同名的工具：不算重试）
    const allFailed = buildTurnModel(
      [
        tool("get_segment_result", { segment_id: 1 }, { error: "动态事件 #1 不存在" }),
        tool("get_segment_samples", { segment_id: 2 }, { error: "动态事件 #2 不存在" }),
        tool("get_segment_result", { segment_id: 3 }, { error: "动态事件 #3 不存在" }),
      ],
      { running: false },
    );
    const all = allFailed.items[0];
    if (all.type !== "group") throw new Error("not a group");
    expect([all.status, all.failedCount, all.retryCount]).toEqual(["error", 3, 0]);
  });

  it("只有 2 次不合并；被别的工具隔开的不算连续", () => {
    const two = buildTurnModel([tool("search_segments", {}, { count: 1 }), tool("search_segments", {}, { count: 2 })], { running: false });
    expect(two.items.map((item) => item.type)).toEqual(["tool", "tool"]);
    const split = buildTurnModel(
      [
        tool("search_segments", {}, { count: 1 }),
        tool("search_segments", {}, { count: 1 }),
        tool("get_images", { ids: [1] }, { count: 1 }),
        tool("search_segments", {}, { count: 1 }),
      ],
      { running: false },
    );
    expect(split.items.map((item) => item.type)).toEqual(["tool", "tool", "tool", "tool"]);
  });

  it("搜索动态 3 次：「搜索动态 3 次 · 9 段」；get_segment_result 和 get_segment_samples 算同一类", () => {
    const searches = buildTurnModel(
      [tool("search_segments", { query: "a" }, { count: 2 }), tool("search_segments", { query: "b" }, { count: 3 }), tool("search_segments", {}, { count: 4 })],
      { running: false },
    );
    const group = searches.items[0];
    expect(group.type === "group" && [group.label, group.detail]).toEqual(["搜索动态 3 次", "9 段"]);
    const opens = buildTurnModel(
      [tool("get_segment_result", { segment_id: 1 }, {}), tool("get_segment_samples", { segment_id: 1 }, { count: 4 }), tool("get_segment_result", { segment_id: 2 }, {})],
      { running: false },
    );
    expect(opens.items[0].type === "group" && opens.items[0].label).toBe("打开 3 段动态");
  });

  it("组里有一次还在跑：组是运行中", () => {
    const model = buildTurnModel(
      [tool("search_screenshots_ocr", { query: "a" }, { count: 1 }), tool("search_screenshots_ocr", { query: "b" }, { count: 0 }), tool("search_screenshots_ocr", { query: "c" })],
      { running: true },
    );
    expect(model.items[0].type === "group" && model.items[0].status).toBe("running");
    expect(model.current?.type === "tool" && model.current.running).toBe("正在截图文字里找「c」");
  });

  it("子代理、改 MCP 配置、生成图片不合并", () => {
    const model = buildTurnModel(
      [tool("generate_image", { prompt: "a" }, { count: 1, images: [] }), tool("generate_image", { prompt: "b" }, { count: 1, images: [] }), tool("generate_image", { prompt: "c" }, { count: 1, images: [] })],
      { running: false },
    );
    expect(model.items.map((item) => item.type)).toEqual(["tool", "tool", "tool"]);
    expect(model.generated).toHaveLength(3);
  });
});

/* ---------------- 折叠：失败后重试、翻页、被切开的推理 ---------------- */

const invalid = (name: string, rawInput: any, detail = "limit: Too big: expected number to be <=50") => ({
  type: `tool-${name}`,
  toolCallId: `call_${++seq}`,
  state: "output-error",
  rawInput,
  errorText: `Invalid input for ${name}: ${detail}`,
  providerExecuted: true,
});
const range = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };
const page = (offset: number, count: number, next: number | null, extra: any = {}) =>
  tool("search_segments", { ...range, limit: 50, offset }, { count, next_offset: next, has_more: next != null, total_count: 379, duration_ms: 10, ...extra });

describe("失败后重试：折进重试成功的那一行", () => {
  it("错 + 对 → 一行，retries 1 次，状态完成；行上不出现校验器原句", () => {
    const model = buildTurnModel([invalid("search_segments", { ...range, limit: 100 }), tool("search_segments", { ...range, limit: 50 }, { count: 30 }), text("答案")], {
      running: false,
    });
    expect(model.items).toHaveLength(1);
    const step = model.items[0];
    if (step.type !== "tool") throw new Error("not a tool");
    expect(step.status).toBe("done");
    expect(step.retries).toHaveLength(1);
    expect(step.retries?.[0].rawError).toBe("Invalid input for search_segments: limit: Too big: expected number to be <=50");
    expect(step.retries?.[0].error).toBe("参数不对，没有执行");
    expect(step.error).toBeUndefined();
    // 折叠前的全部工具步骤还在（摘要、计数用）
    expect(model.tools).toHaveLength(2);
  });

  it("错 + 错 + 对 → retries 2 次；中间隔着推理也算", () => {
    const model = buildTurnModel(
      [invalid("search_segments", { limit: 100 }), reasoning("改一下"), invalid("search_segments", { limit: 80 }), tool("search_segments", { limit: 50 }, { count: 3 })],
      { running: false },
    );
    expect(model.items.map((item) => item.type)).toEqual(["reasoning", "tool"]);
    const step = model.items[1];
    expect(step.type === "tool" && step.retries?.length).toBe(2);
  });

  it("失败后面跟的是别的工具：留下一行没恢复的失败（标签按 rawInput 写，报错是人话）", () => {
    const model = buildTurnModel(
      [
        invalid("search_screenshots_ocr", { query: "", start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" }, "query: Too small: expected string to have >=1 characters"),
        tool("search_ai_image_meta", {}, { count: 3 }),
      ],
      { running: false },
    );
    const step = model.items[0];
    if (step.type !== "tool") throw new Error("not a tool");
    expect(step.status).toBe("error");
    expect(step.label).toBe("列出 11/16–11/17 的截图");
    expect(step.error).toBe("参数不对，没有执行");
    expect(step.rawError).toContain("Too small");
    // 失败的步骤能点开看 AI 收到的报错原句
    expect(step.hasContext).toBe(true);
  });

  it("子代理、生成图片、改 MCP 设置失败后不当重试折叠", () => {
    const model = buildTurnModel(
      [tool("generate_image", { prompt: "a" }, { error: "额度不够" }), tool("generate_image", { prompt: "a" }, { count: 1, images: [] })],
      { running: false },
    );
    expect(model.items.map((item) => item.type === "tool" && item.status)).toEqual(["error", "done"]);
  });
});

describe("翻页：同一次查询翻的多页合成一行", () => {
  it("offset 0/50/…/350，中间隔着别的工具 → 一行 8 页 · 379 段", () => {
    const model = buildTurnModel(
      [
        page(0, 50, 50),
        tool("search_ai_image_meta", {}, { count: 3 }),
        tool("get_segment_samples", { segment_id: 1 }, { count: 3 }),
        ...[50, 100, 150, 200, 250, 300].map((offset) => page(offset, 50, offset + 50)),
        page(350, 29, null),
        text("答案"),
      ],
      { running: false },
    );
    const segs = model.items.filter((item) => item.type === "tool" && item.kind === "segSearch");
    expect(segs).toHaveLength(1);
    const step = segs[0];
    if (step.type !== "tool") throw new Error("not a tool");
    expect(step.pages).toHaveLength(8);
    expect(step.label).toBe("搜索了 11/09–11/15 的动态");
    expect(step.detail).toBe("共 8 页 · 379 段");
    expect(step.durationMs).toBe(80);
    // 位置和 key 用第一页的
    expect(model.items[0]).toBe(step);
    expect(step.key).toBe(model.tools[0].key);
  });

  it("不是从第 1 页开始翻的：「第 2–8 页」；中间插了推理就不再接", () => {
    const from2 = buildTurnModel([...[50, 100, 150, 200, 250, 300].map((offset) => page(offset, 50, offset + 50)), page(350, 29, null)], { running: false });
    const step = from2.items[0];
    expect(step.type === "tool" && step.detail).toBe("第 2–8 页 · 329 段");
    const broken = buildTurnModel([page(0, 50, 50), reasoning("再翻一页"), page(50, 50, 100)], { running: false });
    expect(broken.items.map((item) => item.type)).toEqual(["tool", "reasoning", "tool"]);
  });

  it("参数不同（换了时间段）不接；翻页那一行带上前面的重试", () => {
    const model = buildTurnModel(
      [invalid("search_segments", { ...range, limit: 100 }), page(0, 50, 50), tool("search_segments", { start_local: "2026-11-16 00:00", limit: 50, offset: 50 }, { count: 3 }), page(50, 50, 100)],
      { running: false },
    );
    expect(model.items).toHaveLength(2);
    const [paged, other] = model.items;
    expect(paged.type === "tool" && [paged.pages?.length, paged.retries?.length, paged.detail]).toEqual([2, 1, "共 2 页 · 100 段"]);
    expect(other.type === "tool" && other.pages).toBeUndefined();
  });

  it("最后一页还在跑：这一行在跑，之前的页数照算", () => {
    const model = buildTurnModel([page(0, 50, 50), tool("search_segments", { ...range, limit: 50, offset: 50 })], { running: true });
    const step = model.items[0];
    if (step.type !== "tool") throw new Error("not a tool");
    expect(step.status).toBe("running");
    expect(step.pages).toHaveLength(2);
    expect(model.current?.type === "tool" && model.current.status).toBe("running");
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
    expect(model.items.map((item) => item.type)).toEqual(["reasoning", "tool", "tool", "reasoning", "tool", "reasoning"]);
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
  });

  it("等你确认 / 已拒绝的 MCP 配置调用", () => {
    const waiting = buildTurnModel([tool("configure_mcp_server", { action: "remove", name: "x" }, undefined, "approval-requested")], { running: false });
    expect(waiting.tools[0].status).toBe("waiting");
    expect(waiting.tools[0].detail).toBe("需要你确认");
    expect(waiting.current?.type).toBe("tool");
    expect(waiting.approvals).toHaveLength(1);
    const denied = buildTurnModel(
      [{ ...tool("configure_mcp_server", { action: "remove" }), state: "output-denied", approval: { id: "a", approved: false } }],
      { running: false },
    );
    expect(denied.tools[0].status).toBe("denied");
  });

  it("没有结果、消息也不在跑了：停住了（不是转圈）", () => {
    const model = buildTurnModel([tool("get_images", { ids: [1, 2, 3] })], { running: false });
    expect(model.tools[0].status).toBe("stopped");
    const live = buildTurnModel([tool("get_images", { ids: [1, 2, 3] })], { running: true });
    expect(live.tools[0].status).toBe("running");
    expect(live.tools[0].running).toBe("正在查看截图 3 张");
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

describe("自动收起：第一个正文 token 到达时收起；用户手动开合过的以用户为准", () => {
  it("工具之后只有一句短说明：还不算开始写回答", () => {
    const model = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("我再看看截图")], { running: true });
    expect(model.answerStarted).toBe(false);
    expect(autoExpanded({ running: true, waiting: false, answerStartedOnce: model.answerStarted })).toBe(true);
  });

  it("正文够长或换行了：开始写回答 → 收起", () => {
    const long = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("昨".repeat(ANSWER_START_CHARS))], { running: true });
    expect(long.answerStarted).toBe(true);
    const newline = buildTurnModel([tool("search_segments", {}, { count: 1 }), text("结论\n- 13:05")], { running: true });
    expect(newline.answerStarted).toBe(true);
    expect(autoExpanded({ running: true, waiting: false, answerStartedOnce: true })).toBe(false);
  });

  it("完成后、历史消息默认收起；等你确认时展开", () => {
    expect(autoExpanded({ running: false, waiting: false, answerStartedOnce: false })).toBe(false);
    expect(autoExpanded({ running: false, waiting: true, answerStartedOnce: false })).toBe(true);
  });

  it("运行中第一层说的是最后一个在跑的步骤；正文开始后说「正在写回答」由组件按 answerText 判断", () => {
    const model = buildTurnModel([tool("search_segments", { query: "耳机" })], { running: true });
    expect(model.current?.type === "tool" && model.current.running).toBe("正在搜索动态「耳机」");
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

  it("停止：「已停止 · 用时 12 秒」；没有计时只写「已停止」", () => {
    expect(lineText(model, { ...idle, stopped: true, elapsedMs: 12_400 })).toEqual({ kind: "stopped", text: "已停止 · 用时 12 秒", timed: true });
    expect(lineText(model, { ...idle, stopped: true })).toEqual({ kind: "stopped", text: "已停止", timed: false });
  });

  it("运行中、等确认、出错不变（时间由组件另拼在后面）", () => {
    const live = buildTurnModel([tool("search_segments", { query: "耳机" })], { running: true });
    expect(lineText(live, { ...idle, running: true, elapsedMs: 12_000 })).toEqual({ kind: "running", text: "正在搜索动态「耳机」", timed: false });
    expect(lineText(live, { ...idle, running: true, hasParts: false, elapsedMs: 1000 }).text).toBe("正在连接…");
    expect(lineText(model, { ...idle, waiting: true, elapsedMs: 5000 })).toEqual({ kind: "waiting", text: "等你确认", timed: false });
    expect(lineText(model, { ...idle, errored: true, elapsedMs: 5000 })).toEqual({ kind: "error", text: "查到一半出错了", timed: false });
  });

  it("英文：Took 3m 11s、Stopped after 12s、Done", async () => {
    const { setLangPref } = await import("../../i18n");
    setLangPref("en");
    try {
      expect(lineText(model, { ...idle, elapsedMs: 191_605 }).text).toBe("Took 3m 11s");
      expect(lineText(model, { ...idle, stopped: true, elapsedMs: 12_000 }).text).toBe("Stopped after 12s");
      expect(lineText(model, idle).text).toBe("Done");
      const folded = buildTurnModel(
        [
          { type: "tool-search_segments", toolCallId: "en1", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: limit: x" },
          ...[0, 50, 100, 150, 200, 250, 300, 350].map((offset) => tool("search_segments", { limit: 50, offset }, { count: 50, next_offset: offset + 50 })),
        ],
        { running: false },
      );
      const step = folded.items[0];
      expect(step.type === "tool" && step.detail).toBe("8 pages · 400");
      expect(PROCESS_EN["重试 1 次"]).toBe("retried once");
      expect(PROCESS_EN["参数不对，没有执行"]).toBe("Invalid parameters, so it didn't run");
    } finally {
      setLangPref("zh");
    }
  });

  it("完成后的同类计数摘要（悬停提示里用）按工具类别汇总", () => {
    const model = buildTurnModel(
      [
        tool("search_segments", {}, { count: 4 }),
        tool("search_segments", {}, { count: 2 }),
        tool("get_frame_text", { ids: [1, 2] }, { count: 2 }),
        text("答案"),
      ],
      { running: false },
    );
    expect(summarizeTurn(model)).toBe("查了 6 段动态，细读 2 张截图");
  });

  it("只有推理：「想了想」；什么都没有：「写回答」", () => {
    expect(summarizeTurn(buildTurnModel([reasoning("嗯"), text("答")], { running: false }))).toBe("想了想");
    expect(summarizeTurn(buildTurnModel([text("答")], { running: false }))).toBe("写回答");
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
