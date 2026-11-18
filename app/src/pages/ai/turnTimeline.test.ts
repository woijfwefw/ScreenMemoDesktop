/**
 * turnTimeline.ts（D03 §2.4）：工具区间、查询窗口、开始时刻、帧时刻（P0 写的这几组）；readRanges / front / segsRead / hot（A）。
 * 全部用本地时间构造，和机器时区无关。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入（toolPresenter 引了 i18n）
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { RANGED_TOOLS, frameTimesOf, paramSignature, queryWindowOf, toolRangeOf, turnStartOf, turnTimeline } = await import("./turnTimeline");

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
const STARTED = at(2026, 11, 17, 16, 24);

const call = (name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: `tool-${name}`,
  toolCallId: `c-${name}-${Math.random()}`,
  state: "output-available",
  input,
  output: { count: 1 },
  ...extra,
});

describe("toolRangeOf", () => {
  it("四个带区间的工具", () => {
    expect([...RANGED_TOOLS].sort()).toEqual(["get_app_usage", "search_ai_image_meta", "search_screenshots_ocr", "search_segments"]);
  });

  it("纯日期的 end 取次日零点；带时刻的照写", () => {
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15" }), STARTED)).toEqual({
      start: at(2026, 11, 9),
      end: at(2026, 11, 16),
    });
    expect(toolRangeOf(call("search_screenshots_ocr", { query: "x", start_local: "2026-11-12 16:04", end_local: "2026-11-12 18:30:15" }), STARTED)).toEqual({
      start: at(2026, 11, 12, 16, 4),
      end: at(2026, 11, 12, 18, 30, 15),
    });
  });

  it("没写 start（不限）或读不懂 → null；没写 end → 这一轮的开始时刻", () => {
    expect(toolRangeOf(call("search_segments", { query: "x" }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", { start_local: "上周一" }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-16" }), STARTED)).toEqual({ start: at(2026, 11, 16), end: STARTED });
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-16", end_local: "" }), STARTED)).toEqual({ start: at(2026, 11, 16), end: STARTED });
    // 开始时刻也不知道：没有终点
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-16" }), null)).toBeNull();
  });

  it("end <= start → null", () => {
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-16 10:00", end_local: "2026-11-16 09:00" }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", { start_local: "2026-11-18" }), STARTED)).toBeNull();
  });

  it("get_app_usage 优先用结果里规范化后的范围（没写 start 时工具按今天 0 点算）", () => {
    const usage = call("get_app_usage", {}, { output: { tool: "get_app_usage", start_local: "2026-11-17 00:00:00", end_local: "2026-11-17 16:24:00" } });
    expect(toolRangeOf(usage, STARTED)).toEqual({ start: at(2026, 11, 17), end: at(2026, 11, 17, 16, 24) });
    // 还在跑：只有 input，没写 start → null
    expect(toolRangeOf({ ...usage, state: "input-available", output: undefined }, STARTED)).toBeNull();
    const ranged = call("get_app_usage", { start_local: "2026-11-09", end_local: "2026-11-15" }, { output: { start_local: "2026-11-09 00:00:00", end_local: "2026-11-16 00:00:00" } });
    expect(toolRangeOf(ranged, STARTED)).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
  });

  it("失败的调用不算（output-error、结果带 {error}）；还在填参数的不算；运行中（input-available）算", () => {
    const input = { start_local: "2026-11-09", end_local: "2026-11-15" };
    expect(toolRangeOf(call("search_segments", input, { state: "output-error", errorText: "bad", output: undefined }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", input, { output: { error: "参数不对" } }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", input, { state: "input-streaming", output: undefined }), STARTED)).toBeNull();
    expect(toolRangeOf(call("search_segments", input, { state: "input-available", output: undefined }), STARTED)).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
  });

  it("dynamic-tool part（本机 CLI 模型）也认；不带区间的工具、非工具 part → null", () => {
    const dynamic = { type: "dynamic-tool", toolName: "search_segments", toolCallId: "d1", state: "output-available", input: { start_local: "2026-11-16" }, output: {} };
    expect(toolRangeOf(dynamic, STARTED)).toEqual({ start: at(2026, 11, 16), end: STARTED });
    expect(toolRangeOf(call("get_frame_text", { start_local: "2026-11-16" }), STARTED)).toBeNull();
    expect(toolRangeOf({ type: "text", text: "2026-11-16" }, STARTED)).toBeNull();
  });
});

describe("queryWindowOf", () => {
  it("全部带区间调用的外包；没有 → null", () => {
    const parts = [
      { type: "reasoning", text: "…" },
      call("search_segments", { start_local: "2026-11-16" }),
      call("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15" }),
      call("search_screenshots_ocr", { query: "x", start_local: "2026-11-08 00:00", end_local: "2026-11-10 16:24" }),
      call("search_segments", { query: "无区间" }),
      call("get_frame_text", { ids: [1] }),
    ];
    expect(queryWindowOf(parts, STARTED)).toEqual({ start: at(2026, 11, 8), end: STARTED });
    expect(queryWindowOf([call("get_frame_text", { ids: [1] })], STARTED)).toBeNull();
    expect(queryWindowOf([], STARTED)).toBeNull();
  });
});

describe("turnStartOf", () => {
  it("多条取最小；都没有用 pendingSince；再没有 → null", () => {
    expect(turnStartOf([{ metadata: { startedAt: 200 } }, { metadata: { startedAt: 100 } }, { metadata: {} }], 50)).toBe(100);
    expect(turnStartOf([{ metadata: {} }, {}], 50)).toBe(50);
    expect(turnStartOf([], null)).toBeNull();
    expect(turnStartOf([undefined, null])).toBeNull();
  });
});

describe("frameTimesOf", () => {
  it("frames[].{id,time_local}，先出现的为准；坏行跳过", () => {
    const parts = [
      call("search_screenshots_ocr", { query: "x" }, { output: { frames: [{ id: 14381, time_local: "2026-11-14 16:55:02" }, { id: "bad" }, { id: 7 }] } }),
      call("get_frame_text", { ids: [14381, 14538] }, { output: { frames: [{ id: 14381, time_local: "2026-11-14 00:00:00" }, { id: 14538, time_local: "2026-11-14 17:25:40" }] } }),
      call("get_images", { ids: [9] }, { state: "input-available", output: undefined }),
    ];
    const times = frameTimesOf(parts);
    expect(times.get(14381)).toBe(at(2026, 11, 14, 16, 55, 2));
    expect(times.get(14538)).toBe(at(2026, 11, 14, 17, 25, 40));
    expect(times.has(7)).toBe(false);
    expect(times.size).toBe(2);
  });
});

/* =====================================================================
   turnTimeline（A）：readRanges / front / segsRead / hot
   ===================================================================== */

type Part = { type: string; [key: string]: any };
const pad = (n: number) => String(n).padStart(2, "0");
/** 本地毫秒 → 工具结果里的 YYYY-MM-DD HH:mm:ss */
const local = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const seg = (id: number, start: number, end: number) => ({ segment_id: id, start_local: local(start), end_local: local(end), apps: [], sample_count: 3 });

const THIS_WEEK = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };
const LAST_WEEK = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };
const HOUR = 3600_000;
const MIN = 60_000;

let next = 0;
const page = (range: Record<string, string>, offset: number, segments: ReturnType<typeof seg>[], hasMore: boolean, extra: Record<string, unknown> = {}): Part => ({
  type: "tool-search_segments",
  toolCallId: `seg-${++next}`,
  state: "output-available",
  input: { ...range, limit: 50, offset, ...extra },
  output: { tool: "search_segments", count: segments.length, has_more: hasMore, next_offset: hasMore ? offset + segments.length : null, segments },
});
const running = (part: Part): Part => ({ ...part, state: "input-available", output: undefined });
const failed = (name: string, input: Record<string, unknown>): Part => ({ type: `tool-${name}`, toolCallId: `bad-${++next}`, state: "output-error", rawInput: input, errorText: "Invalid input" });

/** 上周从新到旧的 50 段一页：第 n 页（0 起）各段落在 [hi − (n+1)·span, hi − n·span) 里 */
function lastWeekPage(n: number, lowest: number) {
  const hi = at(2026, 11, 16) - n * 10 * HOUR;
  const lo = n === 3 ? lowest : hi - 10 * HOUR;
  const list: ReturnType<typeof seg>[] = [];
  for (let i = 0; i < 50; i += 1) {
    const start = hi - ((i + 1) / 50) * (hi - lo);
    list.push(seg(1000 + n * 50 + i, start, start + 5 * MIN));
  }
  return list;
}

/** 对话 4 在「200 / 379 段」那一刻：本周串已完、上周串 4 页完成、第 5 页在跑；画面描述「本周」已完成；一次样本 */
function conv4AtPage5(): Part[] {
  const thisWeek = [seg(693, at(2026, 11, 17, 12, 22), at(2026, 11, 17, 14, 22)), seg(690, at(2026, 11, 16, 9, 36), at(2026, 11, 16, 11))];
  const front = at(2026, 11, 12, 16, 4);
  return [
    { type: "reasoning", text: "先按周统计。" },
    { type: "tool-update_todos", toolCallId: "todo", state: "output-available", input: { items: [] }, output: { count: 2 } },
    failed("search_segments", { ...THIS_WEEK, limit: 100, offset: 0 }),
    page(THIS_WEEK, 0, thisWeek, false),
    failed("search_segments", { ...LAST_WEEK, limit: 100, offset: 0 }),
    page(LAST_WEEK, 0, lastWeekPage(0, front), true),
    failed("search_screenshots_ocr", { query: "", ...THIS_WEEK }),
    { type: "tool-search_ai_image_meta", toolCallId: "meta", state: "output-available", input: { ...THIS_WEEK, limit: 3, offset: 0 }, output: { count: 3 } },
    {
      type: "tool-get_segment_samples",
      toolCallId: "samples",
      state: "output-available",
      input: { segment_id: 693, limit: 3 },
      output: { segment_id: 693, count: 1, frames: [{ id: 18048, time_local: "2026-11-17 12:22:10" }] },
    },
    page(LAST_WEEK, 50, lastWeekPage(1, front), true),
    page(LAST_WEEK, 100, lastWeekPage(2, front), true),
    page(LAST_WEEK, 150, lastWeekPage(3, front), true),
    running(page(LAST_WEEK, 200, [], true)),
  ];
}

describe("paramSignature", () => {
  it("去掉 offset / limit、键排序：同一串翻页的签名相同", () => {
    expect(paramSignature({ ...LAST_WEEK, limit: 50, offset: 0 })).toBe(paramSignature({ offset: 150, ...LAST_WEEK, limit: 20 }));
    expect(paramSignature({ ...LAST_WEEK, query: "x" })).not.toBe(paramSignature(LAST_WEEK));
    expect(paramSignature(undefined)).toBe("{}");
  });
});

describe("turnTimeline", () => {
  it("对话 4「200 / 379 段」那一刻：front = 11/12 16:04，本周整段读完，上周读到 [front, 11/16)", () => {
    const line = turnTimeline(conv4AtPage5(), { startedAt: STARTED, running: true });
    expect(line.window).toEqual({ start: at(2026, 11, 9), end: STARTED });
    expect(line.front).toBe(at(2026, 11, 12, 16, 4));
    // 本周 [11/16, 11/17 16:24) 与上周 [11/12 16:04, 11/16) 相接 → 合成一段
    expect(line.readRanges).toEqual([{ start: at(2026, 11, 12, 16, 4), end: STARTED }]);
    // 返回过的段按读到的先后，去重
    expect(line.segsRead.slice(0, 3).map((s) => s.id)).toEqual([693, 690, 1000]);
    expect(line.segsRead.length).toBe(2 + 200);
    expect(line.frameTimes.get(18048)).toBe(at(2026, 11, 17, 12, 22, 10));
    expect(line.hot).toEqual([]);
  });

  it("运行中：一开始（还没有完成页）front = 区间结束、什么都没读到", () => {
    const line = turnTimeline([running(page(LAST_WEEK, 0, [], true))], { startedAt: STARTED, running: true });
    expect(line.window).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
    expect(line.front).toBe(at(2026, 11, 16));
    expect(line.readRanges).toEqual([]);
  });

  it("参数还在流（input-streaming，API 模型的 tool-input-delta）的调用不开串、不定前沿：半截的 end_local 不会让前沿跳到错的时刻", () => {
    const streaming = (input: Record<string, unknown> | undefined): Part => ({ type: "tool-search_segments", toolCallId: "s1", state: "input-streaming", input });
    for (const input of [undefined, { start_local: "2026-11-09 00:00", end_local: "2026-11-1" }, { start_local: "2026-11-09 00:00" }]) {
      const line = turnTimeline([streaming(input)], { startedAt: STARTED, running: true });
      expect(line.window, JSON.stringify(input)).toBeNull();
      expect(line.front, JSON.stringify(input)).toBeNull();
      expect(line.readRanges).toEqual([]);
    }
    // 已经在扫的那一串后面又来了一页还在流的：前沿还是已完成各页算出来的
    const front = at(2026, 11, 13, 10);
    const parts: Part[] = [page(LAST_WEEK, 0, [seg(1, front, front + HOUR)], true), { ...running(page(LAST_WEEK, 50, [], true)), state: "input-streaming", input: { start_local: "2026-11-09 0" } }];
    expect(turnTimeline(parts, { startedAt: STARTED, running: true }).front).toBe(front);
    // 参数齐了（input-available）照常开串
    expect(turnTimeline([running(page(LAST_WEEK, 0, [], true))], { startedAt: STARTED, running: true }).front).toBe(at(2026, 11, 16));
  });

  it("最后一页 has_more=false → 整个调用区间读完，不再是前沿；老结果没有 has_more 时看 next_offset", () => {
    const parts: Part[] = [page(LAST_WEEK, 0, lastWeekPage(0, 0), true), page(LAST_WEEK, 50, [seg(5, at(2026, 11, 13), at(2026, 11, 13, 1))], false)];
    const line = turnTimeline(parts, { startedAt: STARTED, running: true });
    expect(line.readRanges).toEqual([{ start: at(2026, 11, 9), end: at(2026, 11, 16) }]);
    expect(line.front).toBeNull();
    const old = { ...parts[1], output: { ...parts[1].output, has_more: undefined, next_offset: null } };
    expect(turnTimeline([parts[0], old], { startedAt: STARTED, running: true }).front).toBeNull();
  });

  it("front 只取最后一个还在扫的无 query 串；这一轮结束了 → null", () => {
    const front1 = at(2026, 11, 15, 10);
    const front2 = at(2026, 11, 17, 9);
    const parts: Part[] = [
      page(LAST_WEEK, 0, [seg(1, front1, front1 + HOUR)], true),
      page(THIS_WEEK, 0, [seg(2, front2, front2 + HOUR)], true),
    ];
    expect(turnTimeline(parts, { startedAt: STARTED, running: true }).front).toBe(front2);
    expect(turnTimeline([parts[1], parts[0]], { startedAt: STARTED, running: true }).front).toBe(front1);
    const done = turnTimeline(parts, { startedAt: STARTED, running: false });
    expect(done.front).toBeNull();
    // 读到的范围照算（完成态不用，但不出错）
    expect(done.readRanges).toEqual([
      { start: front1, end: at(2026, 11, 16) },
      { start: front2, end: STARTED },
    ]);
  });

  it("有 query 的串只算返回的各段；完成的 OCR / 画面描述 / 应用用时算整个调用区间；失败的不算", () => {
    const parts: Part[] = [
      page(LAST_WEEK, 0, [seg(7, at(2026, 11, 10, 9), at(2026, 11, 10, 10)), seg(8, at(2026, 11, 11, 20), at(2026, 11, 11, 21))], true, { query: "耳机" }),
      { type: "tool-search_screenshots_ocr", toolCallId: "o1", state: "output-available", input: { query: "x", start_local: "2026-11-13 08:00", end_local: "2026-11-13 12:00" }, output: { count: 0, frames: [] } },
      { type: "tool-search_ai_image_meta", toolCallId: "m1", state: "output-available", input: { query: "y", start_local: "2026-11-14 08:00", end_local: "2026-11-14 09:00" }, output: { error: "坏了" } },
      { type: "dynamic-tool", toolName: "get_app_usage", toolCallId: "u1", state: "output-available", input: {}, output: { start_local: "2026-11-17 00:00:00", end_local: "2026-11-17 16:24:00" } },
      running({ type: "tool-search_screenshots_ocr", toolCallId: "o2", input: { query: "z", start_local: "2026-11-15 08:00", end_local: "2026-11-15 12:00" } }),
    ];
    const line = turnTimeline(parts, { startedAt: STARTED, running: true });
    expect(line.readRanges).toEqual([
      { start: at(2026, 11, 10, 9), end: at(2026, 11, 10, 10) },
      { start: at(2026, 11, 11, 20), end: at(2026, 11, 11, 21) },
      { start: at(2026, 11, 13, 8), end: at(2026, 11, 13, 12) },
      { start: at(2026, 11, 17), end: STARTED },
    ]);
    // 有 query 的串不是「按时间扫」：没有前沿
    expect(line.front).toBeNull();
  });

  it("完成的动态总结 / 样本：这一段的区间（样本用同轮已知的起止，否则样本帧时刻 min..max）", () => {
    const parts: Part[] = [
      { type: "tool-get_segment_result", toolCallId: "r", state: "output-available", input: { segment_id: 11 }, output: { segment_id: 11, start_local: "2026-11-12 12:00:00", end_local: "2026-11-12 14:00:00" } },
      { type: "tool-get_segment_samples", toolCallId: "s1", state: "output-available", input: { segment_id: 11 }, output: { segment_id: 11, frames: [] } },
      {
        type: "tool-get_segment_samples",
        toolCallId: "s2",
        state: "output-available",
        input: { segment_id: 12 },
        output: { segment_id: 12, frames: [{ id: 1, time_local: "2026-11-10 13:55:00" }, { id: 2, time_local: "2026-11-10 15:31:00" }] },
      },
      page(LAST_WEEK, 0, [], true, { query: "只为了有窗口" }),
    ];
    const line = turnTimeline(parts, { startedAt: STARTED, running: true });
    expect(line.readRanges).toEqual([
      { start: at(2026, 11, 10, 13, 55), end: at(2026, 11, 10, 15, 32) },
      { start: at(2026, 11, 12, 12), end: at(2026, 11, 12, 14) },
    ]);
  });

  it("hot：运行中正在细读 / 查看的帧（input.ids），时刻从同轮工具结果里查；查不到为 null；结束后为空", () => {
    const parts: Part[] = [
      { type: "tool-search_screenshots_ocr", toolCallId: "o", state: "output-available", input: { query: "x", ...LAST_WEEK }, output: { frames: [{ id: 14381, time_local: "2026-11-14 16:55:02" }, { id: 14538, time_local: "2026-11-14 17:25:40" }] } },
      running({ type: "tool-get_frame_text", toolCallId: "f", input: { ids: [14381, 14538, 99, 14381] } }),
      { type: "tool-get_images", toolCallId: "g", state: "output-available", input: { ids: [5] }, output: { count: 1 } },
    ];
    expect(turnTimeline(parts, { startedAt: STARTED, running: true }).hot).toEqual([
      { id: 14381, at: at(2026, 11, 14, 16, 55, 2) },
      { id: 14538, at: at(2026, 11, 14, 17, 25, 40) },
      { id: 99, at: null },
    ]);
    expect(turnTimeline(parts, { startedAt: STARTED, running: false }).hot).toEqual([]);
  });

  it("完成的一轮：window = queryWindowOf，front 为 null，hot 为空；没有窗口时 readRanges 为空", () => {
    const parts = [call("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15" })];
    const line = turnTimeline(parts, { startedAt: STARTED, running: false });
    expect(line.window).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 16) });
    expect(line.front).toBeNull();
    expect(line.hot).toEqual([]);
    expect(turnTimeline([call("get_frame_text", { ids: [1] })], { startedAt: STARTED, running: true }).readRanges).toEqual([]);
  });
});
