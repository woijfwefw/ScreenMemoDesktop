/**
 * liveText.ts：运行中的两行字。
 * - lastSentence：最新推理的最后一个完整句子（半句不出、Markdown 和证据标记去掉、中英文都按 Intl.Segmenter 切）；
 * - liveLineOf：活标题的一句话 + 进度（翻页串「200 / 379 段」、细读「11/14 16:55、17:25」，同一天只写一次日期）。
 * 用对话 4 的结构截到两个时刻（稿子 running.png）：41 秒（上周第 5 页在跑）、2 分 38 秒（第 40 次调用细读 2 张截图在跑）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const { setLangPref } = await import("../../i18n");
const { frameTimesText, lastSentence, liveLineOf, plainReasoning } = await import("./liveText");
const { buildTurnModel } = await import("./toolPresenter");
const { CONV4_STARTED_AT, conv4Parts } = await import("./__fixtures__/conv4Shape");

afterEach(() => setLangPref("zh"));

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
/** 周一起（zh-CN）：11/16–11/17 是本周、11/9–11/15 是上周 */
function monday<T>(fn: () => T): T {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale: "zh-CN" };
  });
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}
/** 对话 4 截到第 n 个 part（第 n 个还在跑：去掉结果） */
function runningAt(n: number) {
  const parts = conv4Parts().slice(0, n + 1);
  const { output: _output, ...pending } = parts[n] as any;
  parts[n] = { ...pending, state: "input-available" };
  return monday(() => buildTurnModel(parts, { running: true, startedAt: CONV4_STARTED_AT }));
}

describe("lastSentence：最后一个完整句子", () => {
  it("中文：只取以句末标点结尾的最后一句；半句不出", () => {
    expect(lastSentence("我会按周一到周日统计，先查看本周截至今天的应用用时。然后对比上周", "zh")).toBe("我会按周一到周日统计，先查看本周截至今天的应用用时。");
    expect(lastSentence("先看本周。再看上周！最后汇总？", "zh")).toBe("最后汇总？");
    expect(lastSentence("我正在核对画面里已有的时长统计；另外，上周同期的记录不完整，会影响增减比较。", "zh")).toBe(
      "我正在核对画面里已有的时长统计；另外，上周同期的记录不完整，会影响增减比较。",
    );
    expect(lastSentence("还在想，没写完", "zh")).toBeNull();
    expect(lastSentence("我先看看……", "zh")).toBe("我先看看……");
  });

  it("英文按句号切", () => {
    expect(lastSentence("I'll count Monday to Sunday. Then I'll compare it with last", "en")).toBe("I'll count Monday to Sunday.");
    expect(lastSentence("First this week. Then last week!", "en")).toBe("Then last week!");
    expect(lastSentence("Still thinking", "en")).toBeNull();
  });

  it("Markdown 记号、证据标记、链接去掉；加密推理（没有文字）→ null", () => {
    expect(lastSentence("**结论**：先看`本周`的记录 [frame: 12, 13]。", "zh")).toBe("结论：先看本周的记录。");
    expect(lastSentence("## 计划\n- 先看 [动态](sm://x) [seg:207]。\n- 再", "zh")).toBe("计划 先看 动态。");
    expect(plainReasoning("> 引用\n1. 第一步 [web: 2]")).toBe("引用 第一步");
    expect(lastSentence("", "zh")).toBeNull();
    expect(lastSentence(null, "zh")).toBeNull();
  });
});

describe("liveLineOf：活标题的一句话和进度", () => {
  it("41 秒那一刻（上周第 5 页在跑）：「正在翻上周的动态」+「200 / 379 段」", () => {
    const model = runningAt(13);
    expect(liveLineOf(model, { hasParts: true })).toEqual({ text: "正在翻上周的动态", meta: "200 / 379 段" });
  });

  it("2 分 38 秒那一刻（细读 2 张在跑）：「正在细读 2 张截图里的文字」+「11/14 16:55、17:25」（时刻来自同一轮截图文字的结果）", () => {
    const model = runningAt(40);
    expect(liveLineOf(model, { hasParts: true })).toEqual({ text: "正在细读 2 张截图里的文字", meta: "11/14 16:55、17:25" });
    // 同一时刻带下那一句：拼起来的推理的最后一整句
    const reasoning = [...model.items].reverse().find((item) => item.type === "reasoning");
    expect(lastSentence(reasoning?.type === "reasoning" ? reasoning.text : "", "zh")).toBe("另外，上周同期的记录不完整，会影响比较。");
  });

  it("英文：Going through last week's Moments · 200 of 379；Nov 14 16:55, 17:25", () => {
    setLangPref("en");
    expect(liveLineOf(runningAt(13), { hasParts: true })).toEqual({ text: "Going through last week's Moments", meta: "200 of 379" });
    expect(liveLineOf(runningAt(40), { hasParts: true })).toEqual({ text: "Reading the text in 2 screenshots closely", meta: "Nov 14 16:55, 17:25" });
  });

  it("结果里没有时刻的帧再查证据缓存；都查不到就不写进度", () => {
    const parts = [{ type: "tool-get_frame_text", toolCallId: "x", state: "input-available", input: { ids: [7, 8] } }];
    const model = buildTurnModel(parts, { running: true });
    expect(liveLineOf(model, { hasParts: true })).toEqual({ text: "正在细读 2 张截图里的文字" });
    const timeOf = (id: number) => (id === 7 ? at(2026, 11, 13, 9, 5) : at(2026, 11, 14, 10, 0));
    expect(liveLineOf(model, { hasParts: true, timeOf }).meta).toBe("11/13 09:05、11/14 10:00");
  });

  it("连接中「正在连接…」；在想「正在想…」；正文开始后「正在写回答」", () => {
    expect(liveLineOf(buildTurnModel([], { running: true }), { hasParts: false }).text).toBe("正在连接…");
    expect(liveLineOf(buildTurnModel([{ type: "reasoning", text: "嗯", state: "streaming" }], { running: true }), { hasParts: true })).toEqual({ text: "正在想…" });
    expect(liveLineOf(buildTurnModel([{ type: "reasoning", text: "嗯", state: "done" }, { type: "text", text: "结论" }], { running: true }), { hasParts: true }).text).toBe(
      "正在写回答",
    );
  });

  it("frameTimesText：按时刻排，同一天只写一次日期", () => {
    expect(frameTimesText([at(2026, 11, 14, 17, 25), at(2026, 11, 14, 16, 55), at(2026, 11, 15, 8, 0)])).toBe("11/14 16:55、17:25、11/15 08:00");
  });
});
