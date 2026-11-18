/**
 * 合成夹具：按「对话 4」（Codex CLI，40 次工具调用、4 次失败）运行时的 part 结构造的一条 assistant 消息。
 * 只保留形状：工具名、状态、参数结构、条数、total_count、next_offset / has_more、duration_ms、推理 id（X 和 X#2）、
 * 动态 / 帧的 id 和时刻（D03 的范围条、刻度、引用钉要用）、正文里的 [frame: …] / [seg: …] 引用；
 * 不带任何截图文字、动态摘要和标题、窗口标题、文件路径。搜索词换成中性的「词1」…「词11」，应用名换成 AppA / AppB / AppC，
 * 动态标题是「示例动态」，正文是几句中性的示例。
 * 正文用 text part（库里存的是 data-sm-text，界面拿到的是 text）。
 * 时间全部按本地时间构造（和机器时区无关）：这一轮开始于 2026-11-17 16:24:53（周二），用时 3 分 11 秒。
 */
import type { RawPart } from "../toolPresenter";

/** 这一轮开始 / 结束的时刻（metadata.startedAt / finishedAt） */
export const CONV4_STARTED_AT = new Date(2026, 10, 17, 16, 24, 53, 986).getTime();
export const CONV4_FINISHED_AT = CONV4_STARTED_AT + 191_605;

/** 本周（截至这一轮开始）、上周（结束写成纯日期：parseLocal 取次日零点） */
const THIS_WEEK = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };
const LAST_WEEK = { start_local: "2026-11-09 00:00", end_local: "2026-11-15" };

let seq = 0;
const id = () => `exec-${String(++seq).padStart(4, "0")}`;

const done = (name: string, input: Record<string, unknown>, output: Record<string, unknown>): RawPart => ({
  type: `tool-${name}`,
  toolCallId: id(),
  state: "output-available",
  input,
  output: { tool: name, ...output },
  providerExecuted: true,
});
const invalid = (name: string, rawInput: Record<string, unknown>, detail: string): RawPart => ({
  type: `tool-${name}`,
  toolCallId: id(),
  state: "output-error",
  rawInput,
  errorText: `Invalid input for ${name}: ${detail}`,
  providerExecuted: true,
});
const TOO_BIG = "limit: Too big: expected number to be <=50";
const TOO_SMALL = "query: Too small: expected string to have >=1 characters";

/** 结果里的一段动态（只有 id、起止、应用；摘要没发） */
const seg = (segmentId: number, start: string, end: string) => ({
  segment_id: segmentId,
  start_local: start,
  end_local: end,
  merged: false,
  apps: ["AppA"],
  sample_count: 3,
  summary_withheld: true,
});
/** 结果里的一帧（没有截图文字） */
const frame = (frameId: number, time: string, app = "AppA") => ({ id: frameId, time_local: time, app, excerpt: "" });

const segs = (
  range: typeof THIS_WEEK,
  offset: number,
  count: number,
  next: number | null,
  total: number,
  duration: number,
  segments: ReturnType<typeof seg>[] = [],
) => done("search_segments", { ...range, limit: 50, offset }, { count, total_count: total, has_more: next != null, next_offset: next, segments, duration_ms: duration });
const ocr = (
  query: string,
  range: { start_local: string; end_local: string },
  limit: number,
  count: number,
  total: number,
  next: number | null,
  duration: number,
  extra: Record<string, unknown> = {},
  offset = 0,
  frames: ReturnType<typeof frame>[] = [],
) => done("search_screenshots_ocr", { query, ...range, ...extra, limit, offset }, { count, total_count: total, has_more: next != null, next_offset: next, frames, duration_ms: duration });

/** 正文：引用了 5 帧（14538、14381、2317、2755+2757）和 4 段动态（207、357、375、530） */
export const CONV4_ANSWER = [
  "## 结论",
  "",
  "本周比上周多一些。[frame: 14538] 上周同期的对比见 [frame: 14381]。",
  "",
  "- **11/12 17:46–19:49 [seg:207]** 示例一。",
  "- **11/13 13:19–14:03 [seg:357]** 示例二。",
  "- **11/14 14:24–15:10 [seg:375]** 示例三。",
  "- **11/14 16:48–18:00 [seg:530]** 示例四。",
  "",
  "记录从 11/10 13:55 开始 [frame: 2317]，之后 [frame: 2755, 2757]。",
].join("\n");

export function conv4Parts(): RawPart[] {
  seq = 0;
  const day14 = { start_local: "2026-11-14 00:00", end_local: "2026-11-15" };
  return [
    { type: "step-start" },
    { type: "reasoning", id: "r:msg_shape_a", text: "先按周统计本周和上周的记录。", state: "done" },
    done(
      "update_todos",
      { items: [{ text: "核对两周的记录", status: "in_progress" }, { text: "汇总并比较", status: "pending" }] },
      { count: 2, items: [{ text: "核对两周的记录", status: "in_progress" }, { text: "汇总并比较", status: "pending" }], duration_ms: 0 },
    ),
    /* 3 */ invalid("search_segments", { ...THIS_WEEK, limit: 100, offset: 0 }, TOO_BIG),
    /* 4 */ segs(THIS_WEEK, 0, 30, null, 30, 127, [seg(693, "2026-11-17 12:22:53", "2026-11-17 14:22:13")]),
    /* 5 */ invalid("search_segments", { ...LAST_WEEK, limit: 100, offset: 0 }, TOO_BIG),
    /* 6 */ segs(LAST_WEEK, 0, 50, 50, 379, 83, [
      seg(530, "2026-11-14 16:48:34", "2026-11-14 18:00:26"),
      seg(375, "2026-11-14 14:24:46", "2026-11-14 15:10:10"),
      seg(357, "2026-11-13 13:19:26", "2026-11-13 14:03:46"),
    ]),
    /* 7 */ invalid("search_screenshots_ocr", { query: "", ...THIS_WEEK, limit: 2, offset: 0 }, TOO_SMALL),
    /* 8 */ done("search_ai_image_meta", { ...THIS_WEEK, limit: 3, offset: 0 }, { count: 3, total_count: 1052, has_more: true, next_offset: 3, matches: [], duration_ms: 144 }),
    /* 9 */ done(
      "get_segment_samples",
      { segment_id: 693, limit: 3 },
      {
        segment_id: 693,
        count: 3,
        frames: [frame(18048, "2026-11-17 12:22:53"), frame(18052, "2026-11-17 12:23:13", "AppB"), frame(18053, "2026-11-17 12:23:33", "AppC")],
        duration_ms: 59,
      },
    ),
    /* 10–16 */
    segs(LAST_WEEK, 50, 50, 100, 379, 30),
    segs(LAST_WEEK, 100, 50, 150, 379, 13),
    segs(LAST_WEEK, 150, 50, 200, 379, 114, [seg(207, "2026-11-12 17:46:36", "2026-11-12 19:49:48")]),
    segs(LAST_WEEK, 200, 50, 250, 379, 148),
    segs(LAST_WEEK, 250, 50, 300, 379, 18),
    segs(LAST_WEEK, 300, 50, 350, 379, 75),
    segs(LAST_WEEK, 350, 29, null, 379, 103, [seg(16, "2026-11-10 15:31:27", "2026-11-10 15:36:27"), seg(1, "2026-11-10 13:55:53", "2026-11-10 14:00:53")]),
    /* 17 */ done(
      "get_segment_samples",
      { segment_id: 1, limit: 2 },
      { segment_id: 1, count: 2, frames: [frame(2317, "2026-11-10 13:55:53"), frame(2318, "2026-11-10 13:56:03")], duration_ms: 45 },
    ),
    /* 18 */ done(
      "get_segment_samples",
      { segment_id: 16, limit: 2 },
      { segment_id: 16, count: 2, frames: [frame(2755, "2026-11-10 15:31:27", "AppB"), frame(2757, "2026-11-10 15:31:42", "AppB")], duration_ms: 71 },
    ),
    /* 19 */ invalid("search_screenshots_ocr", { query: "", start_local: "2026-11-09 00:00", end_local: "2026-11-10 16:24", limit: 1, offset: 0 }, TOO_SMALL),
    /* 20–26 */
    ocr("词1", LAST_WEEK, 20, 0, 0, null, 1368),
    ocr("词2", LAST_WEEK, 20, 10, 10, null, 5454),
    ocr("词3", LAST_WEEK, 20, 20, 34, 20, 5454),
    ocr("词2", THIS_WEEK, 50, 50, 52, 50, 4099),
    ocr("词3", THIS_WEEK, 50, 50, 123, 50, 4105),
    ocr("词1", THIS_WEEK, 50, 9, 9, null, 4033),
    ocr("词4", THIS_WEEK, 50, 50, 57, 50, 4031),
    /* 27 */ { type: "reasoning", id: "r:msg_shape_b", text: "记录把多个应用合在同一时段。另外，上周同期的记录", state: "done" },
    /* 28–30 */
    ocr("词5", LAST_WEEK, 20, 2, 2, null, 3316),
    ocr("词6", LAST_WEEK, 20, 20, 103, 20, 3310),
    ocr("词7", LAST_WEEK, 20, 1, 1, null, 3309),
    /* 31 */ { type: "reasoning", id: "r:msg_shape_b#2", text: "不完整，会影响比较。", state: "done" },
    /* 32 */ done(
      "get_frame_text",
      { ids: [15856, 17484, 18048] },
      {
        count: 3,
        frames: [frame(15856, "2026-11-16 13:49:59"), frame(17484, "2026-11-17 08:52:33", "AppC"), frame(18048, "2026-11-17 12:22:53")],
        duration_ms: 3740,
      },
    ),
    /* 33–39 */
    ocr("词6", THIS_WEEK, 50, 21, 21, null, 3994),
    ocr("词8", THIS_WEEK, 50, 50, 59, 50, 4069, { app: "AppA" }),
    ocr("词9", LAST_WEEK, 20, 20, 336, 20, 3644, { app: "AppA" }),
    ocr("词10", LAST_WEEK, 20, 20, 476, 20, 3422, { app: "AppA" }),
    ocr("词6", day14, 20, 20, 30, 20, 3550, {}, 0, [frame(14381, "2026-11-14 16:55:15", "AppB"), frame(14538, "2026-11-14 17:25:13")]),
    ocr("词6", day14, 20, 10, 30, null, 1301, {}, 20),
    ocr("词11", LAST_WEEK, 20, 0, 0, null, 1230),
    /* 40 */ done(
      "get_frame_text",
      { ids: [14381, 14538] },
      { count: 2, frames: [frame(14381, "2026-11-14 16:55:15", "AppB"), frame(14538, "2026-11-14 17:25:13")], duration_ms: 1317 },
    ),
    /* 41 */ done(
      "get_segment_result",
      { segment_id: 693, max_chars: 5000 },
      {
        segment_id: 693,
        start_local: "2026-11-17 12:22:53",
        end_local: "2026-11-17 14:22:13",
        status: "completed",
        sample_count: 78,
        output_text: "示例动态",
        structured_json: JSON.stringify({ v: 2, title: "示例动态", overall_summary: "", steps: [], notes: [], frames: [], image_descriptions: [] }),
        truncated: false,
        duration_ms: 77,
      },
    ),
    /* 42 */ ocr("词6", LAST_WEEK, 50, 0, 0, null, 1126, { app: "AppA" }),
    /* 43 */ ocr("词6", LAST_WEEK, 50, 4, 4, null, 1938, { app: "AppB" }),
    { type: "text", text: CONV4_ANSWER },
    { type: "data-sm-message-meta", data: { providerType: "codex-cli", startedAt: CONV4_STARTED_AT, finishedAt: CONV4_FINISHED_AT, cliTools: "on" } },
  ];
}
