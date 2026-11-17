/**
 * toolPayload：发给模型的工具结果（agent.ts toModelOutput）和界面上「交给 AI 的内容」共用的纯函数。
 * - modelVisibleOutput 只去掉只给重放用的字段；
 * - imagesModelText 是 get_images 发给模型的原句，逐行、按顺序；
 * - recordImagesSent 同一次调用先写的为准（toolCallId + 结果指纹）、有上限、写入时通知订阅者。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../platform", () => ({ invoke: vi.fn(async () => null), Channel: class {} }));

const { BROWSER_CHECK_FAILED, withheldNote } = await import("./browserExclusion");
const {
  CLI_RESULT_CHARS,
  IMAGES_UNCHECKED,
  REPLAY_ONLY_FIELDS,
  imagesGoneNote,
  imagesModelText,
  imagesSentFor,
  modelVisibleOutput,
  recordImagesSent,
  subscribeImagesSent,
} = await import("./toolPayload");

const none = { ids: [] as number[], skipped: 0, gone: 0, unchecked: false, unsure: false };

describe("modelVisibleOutput", () => {
  it("只去掉 exclusion_key / exclusion_check，其余字段（含 duration_ms、count）原样、顺序不变；不改原对象", () => {
    const output = { tool: "search_segments", count: 2, exclusion_key: "v2:on:1:0:x", segments: [{ segment_id: 1 }], exclusion_check: { 1: [3] }, duration_ms: 12 };
    const visible = modelVisibleOutput(output);
    expect(visible).toEqual({ tool: "search_segments", count: 2, segments: [{ segment_id: 1 }], duration_ms: 12 });
    expect(Object.keys(visible)).toEqual(["tool", "count", "segments", "duration_ms"]);
    expect(output.exclusion_key).toBe("v2:on:1:0:x");
    expect(output.exclusion_check).toEqual({ 1: [3] });
    expect(REPLAY_ONLY_FIELDS).toEqual(["exclusion_key", "exclusion_check"]);
  });

  it("非对象、数组原样返回（同一个引用）", () => {
    const list = [{ exclusion_key: "k" }];
    expect(modelVisibleOutput(list)).toBe(list);
    expect(modelVisibleOutput(null)).toBeNull();
    expect(modelVisibleOutput("text")).toBe("text");
    expect(modelVisibleOutput(3)).toBe(3);
  });
});

describe("imagesModelText（get_images 发给模型的那段文字）", () => {
  it("每一行的原句", () => {
    expect(imagesModelText({ ...none, ids: [3, 5] })).toBe("已按顺序加载 frame id：3, 5。请只依据这些图片观察。");
    expect(imagesModelText(none)).toBe("没有加载任何截图。");
    expect(imagesModelText({ ...none, skipped: 2 })).toBe(`没有加载任何截图。\n${withheldNote(2)}`);
    expect(imagesModelText({ ...none, unsure: true })).toBe(`没有加载任何截图。\n${BROWSER_CHECK_FAILED}`);
    expect(imagesModelText({ ...none, unchecked: true })).toBe(`没有加载任何截图。\n${IMAGES_UNCHECKED}`);
    expect(imagesModelText({ ...none, gone: 1 })).toBe(`没有加载任何截图。\n${imagesGoneNote(1)}`);
    expect(imagesGoneNote(1)).toBe("有 1 帧的截图已经删除或读不出来，这次没有加载。回答时如实说明，不要猜测画面内容");
  });

  it("几行同时有时按固定顺序：加载 → 排除的网站 → 判断读不到 → 无法确认还在 → 删了", () => {
    expect(imagesModelText({ ids: [7], skipped: 1, gone: 2, unchecked: true, unsure: true }).split("\n")).toEqual([
      "已按顺序加载 frame id：7。请只依据这些图片观察。",
      withheldNote(1),
      BROWSER_CHECK_FAILED,
      IMAGES_UNCHECKED,
      imagesGoneNote(2),
    ]);
  });
});

describe("recordImagesSent", () => {
  it("先写的为准；toolCallId 为空不记；每次真正记下时通知一次订阅者", () => {
    const fn = vi.fn();
    const off = subscribeImagesSent(fn);
    try {
      recordImagesSent("pay-1", { ...none, ids: [1, 2] });
      recordImagesSent("pay-1", { ...none, ids: [9] });
      recordImagesSent(undefined, { ...none, ids: [4] });
      recordImagesSent("", { ...none, ids: [4] });
      expect(imagesSentFor("pay-1")?.ids).toEqual([1, 2]);
      expect(imagesSentFor("")).toBeUndefined();
      expect(fn).toHaveBeenCalledTimes(1);
      recordImagesSent("pay-2", { ...none, noVision: true });
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
    recordImagesSent("pay-3", none);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("同一个 toolCallId 对上另一次调用（结果指纹不同）：换成新的；查的时候按存下的结果对", () => {
    const turn1 = { frame_ids: [10, 11], duration_ms: 40 };
    const turn2 = { frame_ids: [20], duration_ms: 12 };
    recordImagesSent("b1", { ...none, ids: [10, 11] }, turn1);
    // 同一次调用再跑一次（结果一样）：先写的为准
    recordImagesSent("b1", { ...none, ids: [10] }, turn1);
    expect(imagesSentFor("b1", turn1)?.ids).toEqual([10, 11]);
    // 下一轮又编出了 b1：不是同一次调用
    recordImagesSent("b1", { ...none, ids: [20] }, turn2);
    expect(imagesSentFor("b1", turn2)?.ids).toEqual([20]);
    expect(imagesSentFor("b1", turn1)).toBeUndefined();
    // 只对 id、结果对不上：不拿别的调用的记录
    expect(imagesSentFor("b1", { frame_ids: [20], duration_ms: 13 })).toBeUndefined();
  });

  it("最多记 500 次调用：第 501 个写进来时最旧的被丢掉", () => {
    for (let i = 0; i < 501; i += 1) recordImagesSent(`cap-${i}`, { ...none, ids: [i] });
    expect(imagesSentFor("cap-0")).toBeUndefined();
    expect(imagesSentFor("cap-1")?.ids).toEqual([1]);
    expect(imagesSentFor("cap-500")?.ids).toEqual([500]);
  });

  it("CLI 结果上限和工具桥一致（渲染进程不能 import desktop，这里守住两边同步）", async () => {
    const { MAX_RESULT_SIZE_CHARS } = await import("../../desktop/cli-bridge/protocol");
    expect(CLI_RESULT_CHARS).toBe(MAX_RESULT_SIZE_CHARS);
  });
});
