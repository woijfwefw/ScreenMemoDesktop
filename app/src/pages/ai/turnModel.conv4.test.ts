/**
 * 验收（D03 附录 A）：按「对话 4」的结构合成的一轮（__fixtures__/conv4Shape.ts，不带用户数据）按 D03 的分组规则排出来的过程列表：
 * 11 行（9 个动作、2 段推理），顺序和文字同稿子；失败全部并进后面同名成功的那一行（「参数不对，已重试」），没有没恢复的失败；
 * 截图文字 21 次聚合成一行（找到 1,317 处、关键词表 11 格、用时 1 分 2 秒）；「看交给 AI 的内容」摘要是 AI 真正收到的条数。
 * 周起始钉成周一（zh-CN）：这一轮开始于 11/17（周二），11/16–11/17 是本周、11/9–11/15 是上周。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const { setLangPref } = await import("../../i18n");
const { buildTurnModel, givenSummaryText, summarizeTurn } = await import("./toolPresenter");
const { lineText } = await import("./TurnProcess");
const { CONV4_STARTED_AT, conv4Parts } = await import("./__fixtures__/conv4Shape");

type ProcessRow = import("./toolPresenter").ProcessRow;
type TurnModel = import("./toolPresenter").TurnModel;

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();

/** 把「系统区域」钉成 zh-CN（周一起；weekStartDay() 读 Intl.DateTimeFormat().resolvedOptions().locale） */
const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
let restoreLocale: () => void = () => {};
beforeAll(() => {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale: "zh-CN" };
  });
  restoreLocale = () => spy.mockRestore();
});
afterAll(() => restoreLocale());

const build = (): TurnModel => buildTurnModel(conv4Parts(), { running: false, keyPrefix: "m4", startedAt: CONV4_STARTED_AT });
const rowsOf = (model: TurnModel) => model.items.filter((item): item is ProcessRow => item.type === "row");

describe("对话 4 的结构 → 过程列表（附录 A）", () => {
  it("40 个工具 part（4 次失败）、3 个推理 part；合并前的工具调用一个不少", () => {
    const parts = conv4Parts();
    expect(parts.filter((p) => p.type.startsWith("tool-"))).toHaveLength(40);
    expect(parts.filter((p) => p.type === "tool-update_todos")).toHaveLength(1);
    expect(parts.filter((p) => p.state === "output-error")).toHaveLength(4);
    expect(parts.filter((p) => p.type === "reasoning")).toHaveLength(3);
    const model = build();
    // update_todos 是计划那一行，不进 tools：39 个
    expect(model.tools).toHaveLength(39);
    expect(model.answerText).toContain("结论");
  });

  it("排成 11 行：每行的种类、说法、命中数、重试、状态（顺序同稿子）", () => {
    const model = build();
    const rows = model.items.map((item) => {
      if (item.type !== "row") return { type: item.type };
      return { type: "row", kind: item.kind, label: item.label, detail: item.detail, retry: item.retry ?? null, status: item.status };
    });
    const invalid1 = { count: 1, invalid: true };
    expect(rows).toEqual([
      { type: "reasoning" },
      { type: "row", kind: "plan", label: "定了 2 步计划", detail: undefined, retry: null, status: "done" },
      { type: "row", kind: "segSearch", label: "翻本周的动态", detail: "30 段", retry: invalid1, status: "done" },
      { type: "row", kind: "segSearch", label: "翻上周的动态", detail: "8 页，共 379 段", retry: invalid1, status: "done" },
      { type: "row", kind: "meta", label: "按画面内容找本周的截图", detail: "3 张", retry: null, status: "done" },
      { type: "row", kind: "segOpen", label: "看了动态「示例动态」的 3 张截图", detail: undefined, retry: null, status: "done" },
      { type: "row", kind: "segOpen", label: "看了 2 段动态的截图", detail: "4 张", retry: null, status: "done" },
      { type: "row", kind: "ocr", label: "在截图文字里搜了 21 次", detail: "找到 1,317 处", retry: { count: 2, invalid: true }, status: "done" },
      { type: "reasoning" },
      { type: "row", kind: "frameText", label: "细读了 5 张截图里的文字", detail: undefined, retry: null, status: "done" },
      { type: "row", kind: "segOpen", label: "读了动态「示例动态」的完整总结", detail: undefined, retry: null, status: "done" },
    ]);
  });

  it("计划：最新一次的条目，编号列出（不标完成）", () => {
    const plan = rowsOf(build()).find((row) => row.kind === "plan")!;
    expect(plan.planItems).toEqual(["核对两周的记录", "汇总并比较"]);
    expect(plan.ranges).toEqual([]);
  });

  it("翻页读数：上周 8 页、读完 379 段；本周只有一页「30 段」", () => {
    const [thisWeek, lastWeek] = rowsOf(build()).filter((row) => row.kind === "segSearch");
    expect(thisWeek.paging).toEqual({ pages: 1, read: 30, total: 30, done: true });
    expect(lastWeek.paging).toEqual({ pages: 8, read: 379, total: 379, done: true });
    // 失败的那一次也在这一行里（「看交给 AI 的内容」先列它的报错原句）
    expect(lastWeek.members).toHaveLength(9);
    expect(lastWeek.members[0].status).toBe("error");
  });

  it("截图文字一行：21 次（含 2 次失败）、找到 1,317 处、关键词表按命中数排、用时 1 分 2 秒", () => {
    const ocr = rowsOf(build()).find((row) => row.kind === "ocr")!;
    expect(ocr.members).toHaveLength(21);
    expect(ocr.durationMs).toBe(62_753);
    expect(ocr.queries).toEqual([
      { q: "词10", calls: 1, hits: 476, given: 20 },
      { q: "词9", calls: 1, hits: 336, given: 20 },
      { q: "词6", calls: 6, hits: 158, given: 75 },
      { q: "词3", calls: 2, hits: 157, given: 70 },
      { q: "词2", calls: 2, hits: 62, given: 60 },
      { q: "词8", calls: 1, hits: 59, given: 50 },
      { q: "词4", calls: 1, hits: 57, given: 50 },
      { q: "词1", calls: 2, hits: 9, given: 9 },
      { q: "词5", calls: 1, hits: 2, given: 2 },
      { q: "词7", calls: 1, hits: 1, given: 1 },
      { q: "词11", calls: 1, hits: 0, given: 0 },
    ]);
    // 范围条：各签名区间的并集 = 整个查询窗口；不画帧刻度（几百个会糊成一片）
    expect(ocr.ranges).toEqual([{ start: at(2026, 11, 9), end: at(2026, 11, 17, 16, 24) }]);
    expect(ocr.ticks).toEqual([]);
  });

  it("范围条的时间段和帧刻度（附录 A 的范围条一列）", () => {
    const rows = rowsOf(build());
    const byLabel = (label: string) => rows.find((row) => row.label === label)!;
    const thisWeek = { start: at(2026, 11, 16), end: at(2026, 11, 17, 16, 24) };
    expect(byLabel("翻本周的动态").ranges).toEqual([thisWeek]);
    expect(byLabel("翻上周的动态").ranges).toEqual([{ start: at(2026, 11, 9), end: at(2026, 11, 16) }]);
    expect(byLabel("按画面内容找本周的截图").ranges).toEqual([thisWeek]);
    const seg693 = { start: at(2026, 11, 17, 12, 22, 53), end: at(2026, 11, 17, 14, 22, 13) };
    const samples693 = byLabel("看了动态「示例动态」的 3 张截图");
    expect(samples693.ranges).toEqual([seg693]);
    expect(samples693.ticks).toEqual([
      { id: 18048, at: at(2026, 11, 17, 12, 22, 53) },
      { id: 18052, at: at(2026, 11, 17, 12, 23, 13) },
      { id: 18053, at: at(2026, 11, 17, 12, 23, 33) },
    ]);
    const two = byLabel("看了 2 段动态的截图");
    expect(two.ranges).toEqual([
      { start: at(2026, 11, 10, 13, 55, 53), end: at(2026, 11, 10, 14, 0, 53) },
      { start: at(2026, 11, 10, 15, 31, 27), end: at(2026, 11, 10, 15, 36, 27) },
    ]);
    expect(two.ticks.map((tick) => tick.id)).toEqual([2317, 2318, 2755, 2757]);
    expect(byLabel("读了动态「示例动态」的完整总结").ranges).toEqual([seg693]);
  });

  it("细读一行：5 张缩略图（两次结果的并集，按出现先后）、刻度带时刻、用时 5 秒", () => {
    const frames = rowsOf(build()).find((row) => row.kind === "frameText")!;
    expect(frames.frameIds).toEqual([15856, 17484, 18048, 14381, 14538]);
    expect(frames.ticks.every((tick) => tick.at != null)).toBe(true);
    expect(frames.durationMs).toBe(5_057);
    expect(frames.ranges).toEqual([]);
  });

  it("没有没恢复的失败；行上不出现校验器原句", () => {
    const model = build();
    const rows = rowsOf(model);
    expect(rows.filter((row) => row.status === "error")).toHaveLength(0);
    const text = JSON.stringify(rows.map((row) => [row.label, row.detail, row.error, row.running]));
    expect(text).not.toMatch(/Invalid input|Too big|Too small|<1 秒/);
  });

  it("被切开的推理接成一段，放在前一段的位置", () => {
    const second = build().items[8];
    expect(second.type === "reasoning" && second.text).toBe("记录把多个应用合在同一时段。另外，上周同期的记录不完整，会影响比较。");
  });

  it("看交给 AI 的内容：AI 真正收到的条数；摘要写前 4 项", () => {
    const model = build();
    expect(model.given).toEqual({ segments: 409, ocr: 357, fullText: 5, summaries: 1, samples: 7, descriptions: 3 });
    expect(givenSummaryText(model.given)).toBe("动态 409 段 · 截图文字 357 处 · 5 张截图全文 · 1 段动态总结");
  });

  it("过程行：完成后只写用时；悬停提示里的计数摘要不变", () => {
    const model = build();
    const line = lineText(model, { running: false, waiting: false, errored: false, stopped: false, cliFallback: null, hasParts: true, elapsedMs: 191_605 });
    expect(line).toEqual({ kind: "done", text: "用时 3 分 11 秒", timed: true });
    // summarizeTurn 仍按每一次成功的调用累加（409 = 30 + 50×7 + 29）
    expect(summarizeTurn(model)).toMatch(/^查了 409 段动态，/);
  });

  it("英文：整句（不把 This week 拼进句子）、分组的数字", () => {
    setLangPref("en");
    try {
      const rows = rowsOf(build());
      const texts = rows.map((row) => [row.label, row.detail].filter(Boolean).join(" · "));
      expect(texts).toContain("Went through this week's Moments · 30");
      expect(texts).toContain("Went through last week's Moments · 8 pages, 379 in all");
      expect(texts).toContain("Searched screenshot text 21 times · 1,317 matches");
      expect(texts).toContain("Made a 2-step plan");
      expect(texts).toContain("Read the text in 5 screenshots closely");
      expect(texts).toContain('Looked at 3 screenshots from "示例动态"');
      expect(texts).toContain("Looked at screenshots from 2 Moments · 4");
      expect(texts.join("\n").replace(/示例动态/g, "")).not.toMatch(/[一-鿿]/);
      expect(givenSummaryText(build().given)).toBe("409 Moments · 357 text matches · Full text of 5 screenshots · 1 Moment summary");
    } finally {
      setLangPref("zh");
    }
  });
});
