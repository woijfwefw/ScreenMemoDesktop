/**
 * 合成夹具：按「对话 4」（Codex CLI，40 次工具调用、4 次失败）运行时的 part 结构造的一条 assistant 消息。
 * 只保留形状：工具名、状态、参数结构、条数、next_offset、duration_ms、推理 id（X 和 X#2）；
 * 不带任何截图文字、动态摘要和标题、窗口标题、文件路径。搜索词换成中性的「词1」…「词11」，应用名换成 AppA / AppB。
 * 正文用 text part（库里存的是 data-sm-text，界面拿到的是 text）。
 */
import type { RawPart } from "../toolPresenter";

/** 本周（截至今天）、上周 */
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

const segs = (range: typeof THIS_WEEK, offset: number, count: number, next: number | null, total: number, duration: number) =>
  done("search_segments", { ...range, limit: 50, offset }, { count, total_count: total, has_more: next != null, next_offset: next, segments: [], duration_ms: duration });
const ocr = (
  query: string,
  range: { start_local: string; end_local: string },
  limit: number,
  count: number,
  next: number | null,
  duration: number,
  extra: Record<string, unknown> = {},
  offset = 0,
) => done("search_screenshots_ocr", { query, ...range, ...extra, limit, offset }, { count, has_more: next != null, next_offset: next, frames: [], duration_ms: duration });

export function conv4Parts(): RawPart[] {
  seq = 0;
  return [
    { type: "step-start" },
    { type: "reasoning", id: "r:msg_shape_a", text: "先按周统计本周和上周的记录。", state: "done" },
    done(
      "update_todos",
      { items: [{ text: "核对两周的记录", status: "in_progress" }, { text: "汇总并比较", status: "pending" }] },
      { count: 2, items: [{ text: "核对两周的记录", status: "in_progress" }, { text: "汇总并比较", status: "pending" }], duration_ms: 0 },
    ),
    /* 3 */ invalid("search_segments", { ...THIS_WEEK, limit: 100, offset: 0 }, TOO_BIG),
    /* 4 */ segs(THIS_WEEK, 0, 30, null, 30, 127),
    /* 5 */ invalid("search_segments", { ...LAST_WEEK, limit: 100, offset: 0 }, TOO_BIG),
    /* 6 */ segs(LAST_WEEK, 0, 50, 50, 379, 83),
    /* 7 */ invalid("search_screenshots_ocr", { query: "", ...THIS_WEEK, limit: 2, offset: 0 }, TOO_SMALL),
    /* 8 */ done("search_ai_image_meta", { ...THIS_WEEK, limit: 3, offset: 0 }, { count: 3, total_count: 1052, has_more: true, next_offset: 3, matches: [], duration_ms: 144 }),
    /* 9 */ done("get_segment_samples", { segment_id: 11, limit: 3 }, { segment_id: 11, count: 3, frames: [], duration_ms: 59 }),
    /* 10–16 */
    segs(LAST_WEEK, 50, 50, 100, 379, 30),
    segs(LAST_WEEK, 100, 50, 150, 379, 13),
    segs(LAST_WEEK, 150, 50, 200, 379, 114),
    segs(LAST_WEEK, 200, 50, 250, 379, 148),
    segs(LAST_WEEK, 250, 50, 300, 379, 18),
    segs(LAST_WEEK, 300, 50, 350, 379, 75),
    segs(LAST_WEEK, 350, 29, null, 379, 103),
    /* 17 */ done("get_segment_samples", { segment_id: 12, limit: 2 }, { segment_id: 12, count: 2, frames: [], duration_ms: 45 }),
    /* 18 */ done("get_segment_samples", { segment_id: 13, limit: 2 }, { segment_id: 13, count: 2, frames: [], duration_ms: 71 }),
    /* 19 */ invalid("search_screenshots_ocr", { query: "", start_local: "2026-11-09 00:00", end_local: "2026-11-10 16:24", limit: 1, offset: 0 }, TOO_SMALL),
    /* 20–26 */
    ocr("词1", LAST_WEEK, 20, 0, null, 1368),
    ocr("词2", LAST_WEEK, 20, 10, null, 5454),
    ocr("词3", LAST_WEEK, 20, 20, 20, 5454),
    ocr("词2", THIS_WEEK, 50, 50, 50, 4099),
    ocr("词3", THIS_WEEK, 50, 50, 50, 4105),
    ocr("词1", THIS_WEEK, 50, 9, null, 4033),
    ocr("词4", THIS_WEEK, 50, 50, 50, 4031),
    /* 27 */ { type: "reasoning", id: "r:msg_shape_b", text: "记录把多个应用合在同一时段。另外，上周同期的记录", state: "done" },
    /* 28–30 */
    ocr("词5", LAST_WEEK, 20, 2, null, 3316),
    ocr("词6", LAST_WEEK, 20, 20, 20, 3310),
    ocr("词7", LAST_WEEK, 20, 1, null, 3309),
    /* 31 */ { type: "reasoning", id: "r:msg_shape_b#2", text: "不完整，会影响比较。", state: "done" },
    /* 32 */ done("get_frame_text", { ids: [101, 102, 103] }, { count: 3, frames: [{ id: 101 }, { id: 102 }, { id: 103 }], duration_ms: 3740 }),
    /* 33–39 */
    ocr("词6", THIS_WEEK, 50, 21, null, 3994),
    ocr("词8", THIS_WEEK, 50, 50, 50, 4069, { app: "AppA" }),
    ocr("词9", LAST_WEEK, 20, 20, 20, 3644, { app: "AppA" }),
    ocr("词10", LAST_WEEK, 20, 20, 20, 3422, { app: "AppA" }),
    ocr("词6", { start_local: "2026-11-14 00:00", end_local: "2026-11-15" }, 20, 20, 20, 3550),
    ocr("词6", { start_local: "2026-11-14 00:00", end_local: "2026-11-15" }, 20, 10, null, 1301, {}, 20),
    ocr("词11", LAST_WEEK, 20, 0, null, 1230),
    /* 40 */ done("get_frame_text", { ids: [104, 105] }, { count: 2, frames: [{ id: 104 }, { id: 105 }], duration_ms: 1317 }),
    /* 41 */ done(
      "get_segment_result",
      { segment_id: 11, max_chars: 5000 },
      {
        segment_id: 11,
        start_local: "2026-11-17 12:00:00",
        end_local: "2026-11-17 14:00:00",
        status: "completed",
        sample_count: 78,
        output_text: "示例动态",
        structured_json: JSON.stringify({ v: 2, title: "示例动态", overall_summary: "", steps: [], notes: [], frames: [], image_descriptions: [] }),
        truncated: false,
        duration_ms: 77,
      },
    ),
    /* 42 */ ocr("词6", LAST_WEEK, 50, 0, null, 1126, { app: "AppA" }),
    /* 43 */ ocr("词6", LAST_WEEK, 50, 4, null, 1938, { app: "AppB" }),
    { type: "text", text: "## 结论\n\n本周比上周多一些。" },
    { type: "data-sm-message-meta", data: { providerType: "codex-cli", startedAt: 1_000_000, finishedAt: 1_191_605, cliTools: "on" } },
  ];
}
