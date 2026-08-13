/**
 * 合并逻辑的纯函数回归测试。
 *
 * 重点保护一条不变量：**合并会物理删除上一段，它的摘要只剩下当前段正文里
 * 用 `---` 分隔的那几段**。这条一旦破，用户的数据是真的没了。
 * 安卓那边为此专门留了 SegmentSummaryManagerMergePreserveTest。
 */
import { describe, expect, it } from "vitest";
import {
  attachOriginals,
  buildTextFirstMerged,
  checkLimits,
  evenPick,
  inheritedImageDescriptions,
  mergeSamples,
  originalPartsOf,
  sourceEventCount,
  splitMergedParts,
} from "./merge";
import {
  clearDynamicsError,
  getDynamicsRuntime,
  imageDescriptionCoverageError,
  normalizeSegmentRefs,
  shouldYieldToManual,
  subscribeDynamicsRuntime,
  withAiLock,
  withTimeout,
} from "./segments";
import type { SegmentRow } from "./segments";
import type { FrameRow } from "../types";

const seg = (p: Partial<SegmentRow> & { id: number; startTime: number; endTime: number }): SegmentRow => ({
  status: "completed",
  error: null,
  result: null,
  samples: [],
  samplesTotal: 0,
  merged: false,
  mergeAttempted: false,
  mergePrevId: null,
  mergeDecisionReason: null,
  mergeForced: false,
  ...p,
});

const frame = (id: number, capturedAt: number): FrameRow =>
  ({ id, capturedAt, absPath: `/f/${id}.webp`, appId: "app" }) as FrameRow;

const MIN = 60_000;

const SEP = "\n\n<!--sm:original-->\n\n";

describe("splitMergedParts", () => {
  it("按原始事件标记切分", () => {
    expect(splitMergedParts(`A${SEP}B`)).toEqual(["A", "B"]);
  });

  // 这条是这次移植里最贵的一个教训：安卓用 `---` 当分隔符，
  // 而模型在引言和第一个小节之间写一条水平线是极常见的写法，
  // 一旦被当成分隔符就会误判「已带原始事件」→ 上一段摘要不写入 → 上一段被删 → 永久丢失
  it("模型自己写的 Markdown 水平线不是分隔符", () => {
    const withRule = "这段时间在看视频。\n\n---\n\n## 关键操作\n- 浏览";
    expect(splitMergedParts(withRule)).toEqual([withRule]);
  });

  it("兼容 CRLF 与标记行首尾空白", () => {
    expect(splitMergedParts("A\r\n  <!--sm:original-->  \r\nB")).toEqual(["A", "B"]);
  });

  it("空内容与字面量 null 都算没有摘要", () => {
    expect(splitMergedParts("  ")).toEqual([]);
    expect(splitMergedParts("null")).toEqual([]);
  });
});

describe("originalPartsOf", () => {
  it("普通事件：整段就是它自己的摘要", () => {
    expect(originalPartsOf("只有一段", null)).toEqual(["只有一段"]);
  });

  it("已经是合并事件：丢掉第一段（合并后的总结），只取原始事件", () => {
    const structured = JSON.stringify({ overall_summary: `合并总结${SEP}原A${SEP}原B` });
    expect(originalPartsOf("合并总结", structured)).toEqual(["原A", "原B"]);
  });

  it("structured 优先于 output_text（两者可能不一致，前者才带原始事件）", () => {
    const structured = JSON.stringify({ overall_summary: `新${SEP}旧` });
    expect(originalPartsOf("只有新的", structured)).toEqual(["旧"]);
  });
});

describe("attachOriginals", () => {
  it("把两段原始摘要追加到合并总结之后，写进 structured", () => {
    const r = attachOriginals("合并后", JSON.stringify({ overall_summary: "合并后" }), ["原A"], ["原B"]);
    expect(JSON.parse(r.structuredJson!).overall_summary).toBe(`合并后${SEP}原A${SEP}原B`);
  });

  it("重复调用不会把原始事件翻倍", () => {
    const once = attachOriginals("合并后", JSON.stringify({ overall_summary: "合并后" }), ["原A"], []);
    const twice = attachOriginals("合并后", once.structuredJson, ["原A"], []);
    expect(twice.structuredJson).toBe(once.structuredJson);
  });

  it("structured 缺失时退化到正文里追加，原始摘要照样不丢", () => {
    const r = attachOriginals("合并后", null, ["原A"], ["原B"]);
    expect(splitMergedParts(r.outputText)).toEqual(["合并后", "原A", "原B"]);
  });

  it("合并总结里带 Markdown 水平线时，原始摘要照样要追加（否则上一段被删就没了）", () => {
    const withRule = "看视频。\n\n---\n\n## 关键操作\n- 浏览";
    const r = attachOriginals(withRule, JSON.stringify({ overall_summary: withRule }), ["原A"], []);
    expect(JSON.parse(r.structuredJson!).overall_summary).toContain("原A");
    expect(splitMergedParts(JSON.parse(r.structuredJson!).overall_summary)).toEqual([withRule, "原A"]);
  });

  it("没有原始摘要时原样返回", () => {
    const r = attachOriginals("合并后", null, [], []);
    expect(r).toEqual({ outputText: "合并后", structuredJson: null });
  });
});

describe("buildTextFirstMerged", () => {
  it("模型不给结构时，用两段原始结果拼出可用的兜底", () => {
    const prev = {
      outputText: "A 摘要",
      structuredJson: JSON.stringify({
        apps: ["微信"],
        categories: ["聊天"],
        timeline: [{ time: "10:00:00", app: "微信", action: "聊天", summary: "聊天" }],
        key_actions: [{ type: "other", app: "微信", detail: "发消息" }],
        overall_summary: "A 摘要",
      }),
    };
    const cur = {
      outputText: "B 摘要",
      structuredJson: JSON.stringify({ apps: ["微信", "Safari"], categories: ["浏览"], overall_summary: "B 摘要" }),
    };
    const r = buildTextFirstMerged(prev, cur);
    expect(r.structured.apps).toEqual(["微信", "Safari"]);
    expect(r.structured.categories).toEqual(["聊天", "浏览"]);
    expect(r.structured.key_actions).toHaveLength(1);
    // 兜底文本是「合并总结」本身，不能带原始事件标记：带了的话下一轮
    // originalPartsOf 会把 A 摘要当成合并总结丢掉，而 A 那一段已被删除
    expect(r.outputText).toBe("A 摘要\n\nB 摘要");
    expect(splitMergedParts(r.outputText)).toEqual(["A 摘要\n\nB 摘要"]);
  });

  it("模型兜底合并时继承两边的逐图描述", () => {
    const prev = {
      outputText: "A",
      structuredJson: JSON.stringify({
        overall_summary: "A",
        image_descriptions: [{ from_file: "101", to_file: "101", description: "图 A" }],
      }),
    };
    const cur = {
      outputText: "B",
      structuredJson: JSON.stringify({
        overall_summary: "B",
        image_descriptions: [{ from_file: "202", to_file: "203", description: "图 B" }],
      }),
    };
    expect(buildTextFirstMerged(prev, cur).structured.image_descriptions).toEqual([
      { from_file: "101", to_file: "101", description: "图 A" },
      { from_file: "202", to_file: "203", description: "图 B" },
    ]);
  });

  it("一边完全为空时不产生多余分隔线", () => {
    const r = buildTextFirstMerged({ outputText: null, structuredJson: null }, { outputText: "B", structuredJson: null });
    expect(r.outputText).toBe("B");
  });
});

describe("逐图描述", () => {
  it("合并继承原描述并去掉完全重复项", () => {
    const same = { from_file: "10", to_file: "11", description: "连续画面" };
    const got = inheritedImageDescriptions(
      JSON.stringify({ image_descriptions: [same] }),
      JSON.stringify({ image_descriptions: [same, { from_file: "12", to_file: "12", description: "下一张" }] }),
    );
    expect(got).toEqual([same, { from_file: "12", to_file: "12", description: "下一张" }]);
  });

  it("覆盖校验接受连续范围，并指出遗漏与重复", () => {
    expect(
      imageDescriptionCoverageError(
        {
          image_descriptions: [
            { from_file: "#1", to_file: "#2", description: "前两张" },
            { from_file: "#3", to_file: "#4", description: "后两张" },
          ],
        },
        4,
      ),
    ).toBeNull();
    expect(
      imageDescriptionCoverageError(
        { image_descriptions: [{ from_file: "#1", to_file: "#2", description: "只写了前两张" }] },
        3,
      ),
    ).toContain("遗漏 #3");
    expect(
      imageDescriptionCoverageError(
        {
          image_descriptions: [
            { from_file: "#1", to_file: "#2", description: "范围一" },
            { from_file: "#2", to_file: "#3", description: "范围二" },
          ],
        },
        3,
      ),
    ).toContain("重复覆盖 #2");
  });

  it("落库前把图片序号映射成真实帧 id", () => {
    const input = {
      overall_summary: "总结",
      apps: [],
      categories: [],
      timeline: [],
      key_actions: [{ type: "other", app: "A", ref_image: "#2", detail: "操作" }],
      image_descriptions: [{ from_file: "#1", to_file: "#2", description: "两张图" }],
    };
    const got = normalizeSegmentRefs(input, [frame(101, 1), frame(202, 2)]);
    expect(got.key_actions[0].ref_image).toBe("202");
    expect(got.image_descriptions[0]).toMatchObject({ from_file: "101", to_file: "202" });
  });
});

describe("checkLimits", () => {
  const prev = seg({ id: 1, startTime: 0, endTime: 5 * MIN });
  const at = (startMin: number) => seg({ id: 2, startTime: startMin * MIN, endTime: (startMin + 5) * MIN });

  it("跨度与间隔都在限制内时放行", () => {
    expect(checkLimits(prev, at(5), {})).toBeNull();
  });

  it("恰好等于阈值仍然放行（安卓用的是严格大于）", () => {
    // 跨度恰好 60 分钟
    expect(checkLimits(prev, seg({ id: 2, startTime: 55 * MIN, endTime: 60 * MIN }), { mergeMaxSpanSec: 3600 })).toBeNull();
    // 间隔恰好 10 分钟
    expect(checkLimits(prev, at(15), { mergeMaxGapSec: 600 })).toBeNull();
  });

  it("超出跨度限制时拦下并说明原因", () => {
    const r = checkLimits(prev, seg({ id: 2, startTime: 55 * MIN, endTime: 61 * MIN }), { mergeMaxSpanSec: 3600 });
    expect(r).toContain("整体跨度限制");
  });

  it("超出间隔限制时拦下", () => {
    expect(checkLimits(prev, at(16), { mergeMaxGapSec: 600 })).toContain("时间间隔限制");
  });

  it("阈值为 0 表示不限制，而不是零容忍", () => {
    expect(checkLimits(prev, at(600), { mergeMaxSpanSec: 0, mergeMaxGapSec: 0 })).toBeNull();
  });

  it("负值按 0 处理（同样是不限制）", () => {
    expect(checkLimits(prev, at(600), { mergeMaxSpanSec: -1, mergeMaxGapSec: -1 })).toBeNull();
  });

  it("两段重叠时间隔算 0，不能取绝对值", () => {
    // cur 早于 prev 结束：间隔应为 0 而不是负数/绝对值
    const overlapping = seg({ id: 2, startTime: 3 * MIN, endTime: 8 * MIN });
    expect(checkLimits(prev, overlapping, { mergeMaxGapSec: 1 })).toBeNull();
  });

  it("prev 比 cur 晚时跨度仍按并集算", () => {
    const later = seg({ id: 9, startTime: 60 * MIN, endTime: 65 * MIN });
    const r = checkLimits(later, seg({ id: 2, startTime: 0, endTime: 5 * MIN }), { mergeMaxSpanSec: 3600 });
    expect(r).toContain("整体跨度限制");
  });

  it("默认值对齐安卓：跨度 3 小时 / 间隔 1 小时", () => {
    expect(checkLimits(prev, at(181), {})).toContain("整体跨度限制");
    expect(checkLimits(prev, at(66), {})).toContain("时间间隔限制");
  });

  it("普通事件与合并事件都按原始事件数量计数", () => {
    const merged = seg({
      id: 3,
      startTime: 5 * MIN,
      endTime: 20 * MIN,
      merged: true,
      result: {
        aiProvider: "test",
        aiModel: "test",
        outputText: "合并总结",
        structuredJson: JSON.stringify({ overall_summary: `合并总结${SEP}原A${SEP}原B${SEP}原C` }),
        categories: "[]",
      },
    });
    expect(sourceEventCount(prev)).toBe(1);
    expect(sourceEventCount(merged)).toBe(3);
    expect(checkLimits(prev, merged, { mergeMaxEvents: 4 })).toBeNull();
    expect(checkLimits(prev, merged, { mergeMaxEvents: 3 })).toContain("原始事件数量限制：4 个 > 3 个");
  });

  it("原始事件数量为 0 或负数时不限制", () => {
    expect(checkLimits(prev, at(5), { mergeMaxEvents: 1 })).toContain("原始事件数量限制");
    expect(checkLimits(prev, at(5), { mergeMaxEvents: 0 })).toBeNull();
    expect(checkLimits(prev, at(5), { mergeMaxEvents: -1 })).toBeNull();
  });
});

describe("evenPick", () => {
  it("不足数量时原样返回", () => {
    expect(evenPick([1, 2, 3], 5)).toEqual([1, 2, 3]);
  });

  it("均匀抽样且不越界、不重复到末尾之外", () => {
    const r = evenPick([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
    expect(r).toHaveLength(5);
    expect(r[0]).toBe(1);
    expect(r.every((v) => v >= 1 && v <= 10)).toBe(true);
  });

  it("count <= 0 或空列表返回空", () => {
    expect(evenPick([1, 2], 0)).toEqual([]);
    expect(evenPick([], 3)).toEqual([]);
  });
});

describe("mergeSamples", () => {
  it("按拍摄时间排序并按 id 去重", () => {
    const a = [frame(1, 300), frame(2, 100)];
    const b = [frame(2, 100), frame(3, 200)];
    expect(mergeSamples(a, b).map((f) => f.id)).toEqual([2, 3, 1]);
  });

  it("图片数预检看的是去重之后的数量", () => {
    const a = [frame(1, 1), frame(2, 2)];
    expect(mergeSamples(a, a)).toHaveLength(2);
  });
});

describe("withTimeout", () => {
  it("到点自己 abort，理由说明是超时", async () => {
    const t = withTimeout(undefined, 20);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.signal.aborted).toBe(true);
    expect(String((t.signal as AbortSignal).reason)).toContain("超时");
    t.done();
  });

  it("外层信号 abort 时跟着 abort（用户点停止要能立刻断流）", () => {
    const outer = new AbortController();
    const t = withTimeout(outer.signal, 60_000);
    expect(t.signal.aborted).toBe(false);
    outer.abort(new Error("用户已取消"));
    expect(t.signal.aborted).toBe(true);
    t.done();
  });

  it("外层已经 abort 时立即生效，不会漏掉", () => {
    const outer = new AbortController();
    outer.abort(new Error("早就取消了"));
    const t = withTimeout(outer.signal, 60_000);
    expect(t.signal.aborted).toBe(true);
    t.done();
  });

  it("done() 之后计时器不再触发（请求正常结束不该留下悬挂的 abort）", async () => {
    const outer = new AbortController();
    const t = withTimeout(outer.signal, 20);
    t.done();
    await new Promise((r) => setTimeout(r, 60));
    expect(t.signal.aborted).toBe(false);
  });
});

describe("让路机制（手动操作抢占后台自动归纳）", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("持锁方看到有人举手就收工，等锁方随即拿到锁", async () => {
    const order: string[] = [];
    // 模拟自动归纳：跑到看见 shouldYieldToManual() 为真就退出
    const holder = withAiLock(async () => {
      for (let i = 0; i < 200; i++) {
        if (shouldYieldToManual()) {
          order.push("自动归纳让路");
          return;
        }
        await sleep(5);
      }
      order.push("自动归纳跑完了（没让路）");
    });
    await sleep(30);
    const waiter = withAiLock(async () => {
      order.push("手动操作拿到锁");
    });
    await Promise.all([holder, waiter]);
    expect(order).toEqual(["自动归纳让路", "手动操作拿到锁"]);
  });

  it("持锁方赖着不放时，等锁方超时报错而不是永久卡住", async () => {
    const holder = withAiLock(async () => {
      await sleep(300); // 不看让路标志
    });
    await sleep(20);
    await expect(withAiLock(async () => {}, 100)).rejects.toThrow(/没有让出/);
    await holder;
  });

  it("锁释放后标志清零，不会一直卡在「有人在等」", async () => {
    await withAiLock(async () => {});
    expect(shouldYieldToManual()).toBe(false);
  });
});

describe("批量运行时 store（切页面不丢状态）", () => {
  it("未变化时快照引用稳定（useSyncExternalStore 的硬性要求，否则无限重渲染）", () => {
    const a = getDynamicsRuntime();
    const b = getDynamicsRuntime();
    expect(a).toBe(b);
  });

  it("patch 后换新引用并通知订阅者", () => {
    const before = getDynamicsRuntime();
    let notified = 0;
    const off = subscribeDynamicsRuntime(() => notified++);
    clearDynamicsError();
    expect(notified).toBe(1);
    expect(getDynamicsRuntime()).not.toBe(before);
    off();
  });

  it("退订之后不再收到通知", () => {
    let notified = 0;
    const off = subscribeDynamicsRuntime(() => notified++);
    off();
    clearDynamicsError();
    expect(notified).toBe(0);
  });
})
