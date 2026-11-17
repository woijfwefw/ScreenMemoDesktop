/**
 * 验收：按「对话 4」的结构合成的一轮（__fixtures__/conv4Shape.ts，不带用户数据）按新规则排出来的过程步骤：
 * 15 行（13 个动作、2 段旁白）；失败后重试成功的折进成功那一行，翻页合成一行，被切开的推理接成一段，
 * 推理打断同类合并；只有一行没恢复的失败（列出截图那一次），不出现校验器的英文原句。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { buildTurnModel, summarizeTurn } = await import("./toolPresenter");
const { lineText } = await import("./TurnProcess");
const { conv4Parts } = await import("./__fixtures__/conv4Shape");

type Row = { type: string; kind?: string; label?: string; detail?: string; retries?: number; pages?: number; status?: string };

describe("对话 4 的结构 → 过程步骤", () => {
  const parts = conv4Parts();
  const model = buildTurnModel(parts, { running: false, keyPrefix: "m4" });

  it("40 个工具 part（4 次失败）、3 个推理 part；折叠前的工具步骤一个不少", () => {
    expect(parts.filter((p) => p.type.startsWith("tool-"))).toHaveLength(40);
    expect(parts.filter((p) => p.type === "tool-update_todos")).toHaveLength(1);
    expect(parts.filter((p) => p.state === "output-error")).toHaveLength(4);
    expect(parts.filter((p) => p.type === "reasoning")).toHaveLength(3);
    // update_todos 不成步：39 个
    expect(model.tools).toHaveLength(39);
    expect(model.answerText).toContain("结论");
  });

  it("排成 15 行：每行的种类、标签、命中数、重试、翻页", () => {
    const rows: Row[] = model.items.map((item) => {
      if (item.type === "reasoning" || item.type === "note") return { type: item.type };
      if (item.type === "group") return { type: "group", kind: item.kind, label: item.label, detail: item.detail, retries: item.retryCount, status: item.status };
      return {
        type: "tool",
        kind: item.kind,
        label: item.label,
        detail: item.detail,
        retries: item.retries?.length ?? 0,
        pages: item.pages?.length ?? 0,
        status: item.status,
      };
    });
    expect(rows).toEqual([
      { type: "reasoning" },
      { type: "tool", kind: "segSearch", label: "搜索了 11/16–11/17 的动态", detail: "30 段", retries: 1, pages: 0, status: "done" },
      { type: "tool", kind: "segSearch", label: "搜索了 11/09–11/15 的动态", detail: "共 8 页 · 379 段", retries: 1, pages: 8, status: "done" },
      { type: "tool", kind: "ocr", label: "列出 11/16–11/17 的截图", detail: undefined, retries: 0, pages: 0, status: "error" },
      { type: "tool", kind: "meta", label: "按画面内容查找", detail: "3 张", retries: 0, pages: 0, status: "done" },
      { type: "group", kind: "segOpen", label: "打开 3 段动态", detail: undefined, retries: 0, status: "done" },
      { type: "group", kind: "ocr", label: "在截图文字里找了 7 次", detail: "189 处", retries: 1, status: "done" },
      { type: "reasoning" },
      { type: "group", kind: "ocr", label: "在截图文字里找了 3 次", detail: "23 处", retries: 0, status: "done" },
      { type: "tool", kind: "frameText", label: "细读截图里的文字", detail: "3 张", retries: 0, pages: 0, status: "done" },
      { type: "group", kind: "ocr", label: "在截图文字里找了 6 次", detail: "141 处", retries: 0, status: "done" },
      { type: "tool", kind: "frameText", label: "细读截图里的文字", detail: "2 张", retries: 0, pages: 0, status: "done" },
      { type: "tool", kind: "segOpen", label: "打开动态「示例动态」", detail: "78 张截图", retries: 0, pages: 0, status: "done" },
      { type: "tool", kind: "ocr", label: "在 AppA 的截图文字里找「词6」", detail: "0 处", retries: 0, pages: 0, status: "done" },
      { type: "tool", kind: "ocr", label: "在 AppB 的截图文字里找「词6」", detail: "4 处", retries: 0, pages: 0, status: "done" },
    ]);
  });

  it("被切开的推理接成一段，放在前一段的位置；组里的搜索词去重按先后", () => {
    const second = model.items[7];
    expect(second.type === "reasoning" && second.text).toBe("记录把多个应用合在同一时段。另外，上周同期的记录不完整，会影响比较。");
    const groups = model.items.filter((item) => item.type === "group");
    expect(groups.map((g) => g.type === "group" && g.queries)).toEqual([[], ["词1", "词2", "词3", "词4"], ["词5", "词6", "词7"], ["词6", "词8", "词9", "词10", "词11"]]);
    // 「近7天」那一步翻了 2 页：在组里是一行「共 2 页 · 30 处」，组的次数按行数算
    const last = groups[3];
    if (last.type !== "group") throw new Error("not a group");
    expect(last.items).toHaveLength(6);
    const paged = last.items.find((item) => item.type === "tool" && item.pages);
    expect(paged?.type === "tool" && [paged.detail, paged.short, paged.scope]).toEqual(["共 2 页 · 30 处", "「词6」", "11/14–11/15"]);
    const withApp = last.items[1];
    expect(withApp.type === "tool" && [withApp.short, withApp.scope]).toEqual(["「词8」", "11/16–11/17 · AppA"]);
  });

  it("整个列表只有一行失败，说的是人话；没有校验器原句", () => {
    const flat = model.items.flatMap((item) => (item.type === "group" ? item.items : [item]));
    const errors = flat.filter((item) => item.type === "tool" && item.status === "error");
    expect(errors).toHaveLength(1);
    const text = JSON.stringify(
      model.items.map((item) =>
        item.type === "tool"
          ? [item.label, item.detail, item.error]
          : item.type === "group"
            ? [item.label, item.detail, ...item.items.map((x) => (x.type === "tool" ? [x.label, x.detail, x.error] : null))]
            : null,
      ),
    );
    expect(text).not.toMatch(/Invalid input|Too big|Too small|<1 秒/);
    expect(errors[0].type === "tool" && errors[0].error).toBe("参数不对，没有执行");
  });

  it("过程行：完成后只写用时；悬停提示里的计数摘要不变", () => {
    const line = lineText(model, { running: false, waiting: false, errored: false, stopped: false, cliFallback: null, hasParts: true, elapsedMs: 191_605 });
    expect(line).toEqual({ kind: "done", text: "用时 3 分 11 秒", timed: true });
    // summarizeTurn 仍按每一次成功的调用累加（409 = 30 + 50×7 + 29）
    expect(summarizeTurn(model)).toMatch(/^查了 409 段动态，/);
  });
});
