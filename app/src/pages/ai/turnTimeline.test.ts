/**
 * turnTimeline.ts（D03 §2.4）：工具区间、查询窗口、开始时刻、帧时刻；turnTimeline 只剩 window / frameTimes
 * （fix2：运行中的进度带——readRanges / front / segsRead / hot——已删）。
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
   turnTimeline：查询窗口 + 帧时刻
   ===================================================================== */

type Part = { type: string; [key: string]: any };
const LAST_WEEK = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };
const THIS_WEEK = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };

describe("paramSignature", () => {
  it("去掉 offset / limit、键排序：同一串翻页的签名相同", () => {
    expect(paramSignature({ ...LAST_WEEK, limit: 50, offset: 0 })).toBe(paramSignature({ offset: 150, ...LAST_WEEK, limit: 20 }));
    expect(paramSignature({ ...LAST_WEEK, query: "x" })).not.toBe(paramSignature(LAST_WEEK));
    expect(paramSignature(undefined)).toBe("{}");
  });
});

describe("turnTimeline", () => {
  it("window = queryWindowOf（全部带区间调用的外包），frameTimes = frameTimesOf；只有这两样", () => {
    const parts: Part[] = [
      call("search_segments", { ...THIS_WEEK, limit: 50, offset: 0 }),
      call("search_segments", { ...LAST_WEEK, limit: 50, offset: 0 }),
      {
        type: "tool-get_segment_samples",
        toolCallId: "samples",
        state: "output-available",
        input: { segment_id: 693, limit: 3 },
        output: { segment_id: 693, count: 1, frames: [{ id: 18048, time_local: "2026-11-17 12:22:10" }] },
      },
    ];
    const line = turnTimeline(parts, { startedAt: STARTED });
    expect(line.window).toEqual({ start: at(2026, 11, 9), end: at(2026, 11, 17, 16, 24) });
    expect(line.frameTimes.get(18048)).toBe(at(2026, 11, 17, 12, 22, 10));
    expect(Object.keys(line).sort()).toEqual(["frameTimes", "window"]);
  });

  it("参数还在流（input-streaming）的调用不算进窗口；没有带区间的调用 → window 为 null", () => {
    const streaming: Part = { type: "tool-search_segments", toolCallId: "s1", state: "input-streaming", input: { start_local: "2026-11-09 00:00", end_local: "2026-11-1" } };
    expect(turnTimeline([streaming], { startedAt: STARTED }).window).toBeNull();
    expect(turnTimeline([call("get_frame_text", { ids: [1] })], { startedAt: STARTED }).window).toBeNull();
  });
});
