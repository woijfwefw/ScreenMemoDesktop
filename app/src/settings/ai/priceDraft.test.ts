/**
 * 单价框的草稿逻辑：Esc 还原不提交（原来那份实现按 Esc 反而会保存）、留空 = 按 models.dev 估算、
 * 非数字 / 负数当没填、值没变不提交。
 */
import { describe, expect, it, vi } from "vitest";
import { createPriceEditor, parsePrice, priceDraftText } from "./priceDraft";

/** 模拟一个输入框：blur() 同步触发 onBlur（和浏览器一样），读的是框里此刻的文字 */
function harness(value?: number) {
  const onCommit = vi.fn<(v: number | undefined) => void>();
  const drafts: string[] = [];
  const editor = createPriceEditor({ get: () => ({ value, onCommit }), setDraft: (d) => void drafts.push(d) });
  const input = { value: priceDraftText(value), focused: true, blur: () => {} };
  input.blur = () => {
    if (!input.focused) return;
    input.focused = false;
    editor.blur(input.value);
  };
  return { editor, input, onCommit, drafts };
}

describe("parsePrice", () => {
  it("空、空白、非数字、负数都是 undefined", () => {
    expect(parsePrice("")).toBeUndefined();
    expect(parsePrice("   ")).toBeUndefined();
    expect(parsePrice("abc")).toBeUndefined();
    expect(parsePrice("-1")).toBeUndefined();
  });

  it("0 是合法单价；最多保留 4 位小数", () => {
    expect(parsePrice("0")).toBe(0);
    expect(parsePrice(" 2.5 ")).toBe(2.5);
    expect(parsePrice("0.123456")).toBe(0.1235);
  });
});

describe("createPriceEditor", () => {
  it("Esc：还原成原值、失焦，不提交（失焦那一刻框里还是刚敲的字）", () => {
    const { editor, input, onCommit, drafts } = harness(3);
    input.value = "7";
    const handled = editor.keyDown("Escape", input);
    expect(handled).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    expect(drafts.at(-1)).toBe("3");
    expect(input.focused).toBe(false);
  });

  it("Esc 之后再次编辑、正常失焦照常提交（还原标记不会残留）", () => {
    const { editor, input, onCommit } = harness(3);
    input.value = "7";
    editor.keyDown("Escape", input);
    input.focused = true;
    input.value = "4";
    input.blur();
    expect(onCommit).toHaveBeenCalledWith(4);
  });

  it("框已经不在焦点上时按 Esc：标记不留到下一次失焦", () => {
    const { editor, input, onCommit } = harness(3);
    input.focused = false;
    editor.keyDown("Escape", input);
    input.focused = true;
    input.value = "5";
    input.blur();
    expect(onCommit).toHaveBeenCalledWith(5);
  });

  it("Enter：失焦并提交", () => {
    const { editor, input, onCommit, drafts } = harness(3);
    input.value = "4.25";
    expect(editor.keyDown("Enter", input)).toBe(false);
    expect(onCommit).toHaveBeenCalledWith(4.25);
    expect(drafts.at(-1)).toBe("4.25");
  });

  it("清空后失焦：提交 undefined（改回按 models.dev 估算）", () => {
    const { input, onCommit, drafts } = harness(3);
    input.value = "";
    input.blur();
    expect(onCommit).toHaveBeenCalledWith(undefined);
    expect(drafts.at(-1)).toBe("");
  });

  it("值没变不提交；负数当没填（本来就没填时也不提交）", () => {
    const same = harness(3);
    same.input.value = "3";
    same.input.blur();
    expect(same.onCommit).not.toHaveBeenCalled();

    const empty = harness(undefined);
    empty.input.value = "-2";
    empty.input.blur();
    expect(empty.onCommit).not.toHaveBeenCalled();
    expect(empty.drafts.at(-1)).toBe("");
  });

  it("其他按键不处理", () => {
    const { editor, input, onCommit } = harness(3);
    expect(editor.keyDown("a", input)).toBe(false);
    expect(input.focused).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
