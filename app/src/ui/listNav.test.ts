/**
 * 列表键盘导航（ui/listNav.ts）：挪高亮、首字母跳、连续输入缓冲、下拉按键表。
 */
import { describe, expect, it } from "vitest";
import { createTypeahead, matchTypeahead, moveActive, selectKeyAction, type SelectKeyAction } from "./listNav";

const none = () => false;
const disabledAt =
  (...idx: number[]) =>
  (i: number) =>
    idx.includes(i);

describe("moveActive", () => {
  it("↑↓ 逐行移动，到头不回绕", () => {
    expect(moveActive(0, "ArrowDown", 3, none)).toBe(1);
    expect(moveActive(2, "ArrowDown", 3, none)).toBe(2);
    expect(moveActive(1, "ArrowUp", 3, none)).toBe(0);
    expect(moveActive(0, "ArrowUp", 3, none)).toBe(0);
  });

  it("跳过禁用行；后面全是禁用行就留在原地", () => {
    expect(moveActive(0, "ArrowDown", 4, disabledAt(1, 2))).toBe(3);
    expect(moveActive(3, "ArrowUp", 4, disabledAt(1, 2))).toBe(0);
    expect(moveActive(1, "ArrowDown", 4, disabledAt(2, 3))).toBe(1);
  });

  it("Home / End 到第一个 / 最后一个可用行", () => {
    expect(moveActive(2, "Home", 5, disabledAt(0))).toBe(1);
    expect(moveActive(1, "End", 5, disabledAt(4))).toBe(3);
  });

  it("PgDn / PgUp 一次 10 行，夹在两端，落点禁用时找最近的可用行", () => {
    expect(moveActive(0, "PageDown", 30, none)).toBe(10);
    expect(moveActive(25, "PageDown", 30, none)).toBe(29);
    expect(moveActive(15, "PageUp", 30, none)).toBe(5);
    expect(moveActive(3, "PageUp", 30, none)).toBe(0);
    expect(moveActive(0, "PageDown", 30, disabledAt(10))).toBe(11);
    // 目标往后全禁用：退回到当前行之后最近的可用行
    expect(moveActive(0, "PageDown", 12, disabledAt(10, 11))).toBe(9);
    expect(moveActive(0, "PageDown", 20, none, 5)).toBe(5);
  });

  it("还没有高亮行：往下的键落到第一个可用行，往上的键落到最后一个", () => {
    expect(moveActive(-1, "ArrowDown", 4, disabledAt(0))).toBe(1);
    expect(moveActive(-1, "ArrowUp", 4, disabledAt(3))).toBe(2);
  });

  it("空列表 / 全部禁用", () => {
    expect(moveActive(-1, "ArrowDown", 0, none)).toBe(-1);
    expect(moveActive(-1, "ArrowDown", 3, () => true)).toBe(-1);
  });
});

describe("matchTypeahead", () => {
  const labels = ["Apple", "apricot", "Banana", "blueberry", "Cherry"];

  it("不分大小写按开头匹配；多字符查询从当前行本身开始找", () => {
    expect(matchTypeahead(labels, "b", -1, none)).toBe(2);
    expect(matchTypeahead(labels, "BL", 2, none)).toBe(3);
    expect(matchTypeahead(labels, "ap", 0, none)).toBe(0);
    expect(matchTypeahead(labels, "apr", 0, none)).toBe(1);
  });

  it("连按同一个字母：从下一行开始，在匹配项之间轮换", () => {
    expect(matchTypeahead(labels, "a", 0, none)).toBe(1);
    expect(matchTypeahead(labels, "aa", 1, none)).toBe(0);
    expect(matchTypeahead(labels, "bbb", 3, none)).toBe(2);
  });

  it("跳过禁用行；没有匹配返回 -1", () => {
    expect(matchTypeahead(labels, "b", -1, disabledAt(2))).toBe(3);
    expect(matchTypeahead(labels, "z", 0, none)).toBe(-1);
    expect(matchTypeahead(labels, "", 0, none)).toBe(-1);
  });

  it("中文标签同样按开头匹配", () => {
    const zh = ["本地", "云端", "本机 CLI", "自定义"];
    expect(matchTypeahead(zh, "云", -1, none)).toBe(1);
    expect(matchTypeahead(zh, "本", 0, none)).toBe(2);
    expect(matchTypeahead(zh, "本机", -1, none)).toBe(2);
  });
});

describe("createTypeahead", () => {
  it("500ms 内连续输入拼在一起，超时后从头开始", () => {
    const ta = createTypeahead();
    expect(ta.push("a", 1000)).toBe("a");
    expect(ta.pending(1200)).toBe(true);
    expect(ta.push("p", 1300)).toBe("ap");
    expect(ta.push("r", 1800)).toBe("apr");
    expect(ta.pending(2400)).toBe(false);
    expect(ta.push("b", 2400)).toBe("b");
    ta.reset();
    expect(ta.pending(2401)).toBe(false);
    expect(ta.push("c", 2402)).toBe("c");
  });
});

describe("selectKeyAction", () => {
  const closed = { open: false, active: -1, selected: 2, count: 5, isDisabled: none };
  const opened = { open: true, active: 3, selected: 2, count: 5, isDisabled: none };
  const act = (s: Parameters<typeof selectKeyAction>[0], key: string, extra: Record<string, boolean> = {}): SelectKeyAction =>
    selectKeyAction(s, { key, ...extra });

  it("收起时 ↓ / ↑ / Alt+↓ / Enter / 空格打开并高亮当前选中项", () => {
    for (const key of ["ArrowDown", "ArrowUp", "Enter", " "]) expect(act(closed, key)).toEqual({ type: "open", active: 2 });
    expect(act(closed, "ArrowDown", { altKey: true })).toEqual({ type: "open", active: 2 });
  });

  it("收起时选中项禁用 / 不在列表里：高亮第一个可用项", () => {
    expect(act({ ...closed, selected: -1, isDisabled: disabledAt(0) }, "ArrowDown")).toEqual({ type: "open", active: 1 });
    expect(act({ ...closed, isDisabled: disabledAt(2) }, "Enter")).toEqual({ type: "open", active: 0 });
  });

  it("收起时 Home / End 打开并跳到首 / 尾；可打印字符走首字母", () => {
    expect(act(closed, "Home")).toEqual({ type: "open", active: 0 });
    expect(act(closed, "End")).toEqual({ type: "open", active: 4 });
    expect(act(closed, "b")).toEqual({ type: "typeahead", char: "b" });
    expect(act(closed, "云")).toEqual({ type: "typeahead", char: "云" });
  });

  it("输入法合成中、Ctrl / ⌘ 组合键、其他键都不处理", () => {
    expect(act(closed, "ArrowDown", { isComposing: true })).toEqual({ type: "none" });
    expect(act(opened, "Enter", { isComposing: true })).toEqual({ type: "none" });
    expect(act(closed, "Process")).toEqual({ type: "none" });
    expect(act(closed, "c", { ctrlKey: true })).toEqual({ type: "none" });
    expect(act(closed, "Escape")).toEqual({ type: "none" });
    expect(act(closed, "Tab")).toEqual({ type: "none" });
    expect(act({ ...closed, count: 0 }, "ArrowDown")).toEqual({ type: "none" });
  });

  it("展开时 Enter / 空格 / Alt+↑ 选中高亮项", () => {
    expect(act(opened, "Enter")).toEqual({ type: "commit", index: 3 });
    expect(act(opened, " ")).toEqual({ type: "commit", index: 3 });
    expect(act(opened, "ArrowUp", { altKey: true })).toEqual({ type: "commit", index: 3 });
  });

  it("展开时连续输入中的空格是查询的一部分", () => {
    expect(act({ ...opened, typing: true }, " ")).toEqual({ type: "typeahead", char: " " });
  });

  it("展开时 Esc 收起；Tab 收起但不选中", () => {
    expect(act(opened, "Escape")).toEqual({ type: "close" });
    expect(act(opened, "Tab")).toEqual({ type: "close" });
  });

  it("展开时高亮项禁用：Enter 只收起不选中", () => {
    expect(act({ ...opened, isDisabled: disabledAt(3) }, "Enter")).toEqual({ type: "close" });
  });

  it("展开时 ↑↓ Home End PgUp PgDn 挪高亮，不回绕", () => {
    expect(act(opened, "ArrowDown")).toEqual({ type: "move", active: 4 });
    expect(act({ ...opened, active: 4 }, "ArrowDown")).toEqual({ type: "move", active: 4 });
    expect(act(opened, "ArrowUp")).toEqual({ type: "move", active: 2 });
    expect(act(opened, "Home")).toEqual({ type: "move", active: 0 });
    expect(act(opened, "End")).toEqual({ type: "move", active: 4 });
    expect(act(opened, "PageUp")).toEqual({ type: "move", active: 0 });
    expect(act(opened, "PageDown")).toEqual({ type: "move", active: 4 });
    expect(act(opened, "x")).toEqual({ type: "typeahead", char: "x" });
  });
});
