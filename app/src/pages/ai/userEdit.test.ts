/**
 * 原地编辑用户消息（userEdit.ts + Ai.tsx 的 SmUserMessage）：编辑状态按消息 id 记，不按消息组件实例。
 *
 * 回归：编辑状态原来是 SmUserMessage 自己的 useState。assistant-ui 按下标给消息组件做 key，
 * 往上翻到顶自动载入更早的历史（一页 50 条，user / assistant 成对，前插后同一下标的角色不变）时，
 * 同一个组件实例换成了一条更早的消息 —— 开着的编辑框（带着已经打的字和焦点）跳到那条消息上，
 * 按 Enter 就从那条更早的消息截断，把它之后的对话从库里删掉。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cancelEdit, createUserEditStore, draftFor, setEditText, startEdit, takeEdit } from "./userEdit";

/** 按下标渲染的消息列表：slot i 显示 ids[i]（模拟 assistant-ui 的 key = index） */
const slotView = (ids: string[], store: ReturnType<typeof createUserEditStore>) => ids.map((id) => draftFor(store.get(), id));

describe("编辑状态按消息 id 记", () => {
  it("开着编辑框时前面插进一页更早的历史：编辑框跟着原来那条消息走，重发的也是它", () => {
    const store = createUserEditStore();
    let ids = ["db_51", "db_52", "db_53", "db_54"];
    // 在下标 2（db_53）上点铅笔、改字
    startEdit(store, "db_53", "原来的问题", "button");
    setEditText(store, "db_53", "改过的问题");
    expect(slotView(ids, store).map((d) => d?.text ?? null)).toEqual([null, null, "改过的问题", null]);

    // 往上翻到顶：前面插进 10 条（偶数条，同一下标上的角色不变，组件实例被复用）
    const older = Array.from({ length: 10 }, (_, i) => `db_${41 + i}`);
    ids = [...older, ...ids];
    const view = slotView(ids, store);
    // 原来那个下标（2）现在是 db_43：不显示编辑框
    expect(ids[2]).toBe("db_43");
    expect(view[2]).toBeNull();
    // 编辑框出现在 db_53 现在的位置，打的字还在
    expect(ids[12]).toBe("db_53");
    expect(view[12]?.text).toBe("改过的问题");
    expect(view.filter(Boolean)).toHaveLength(1);

    // 在 db_43 那个位置「重发」什么都不会发生；在 db_53 上重发，重发的是 db_53
    expect(takeEdit(store, "db_43")).toBeNull();
    expect(store.get()?.id).toBe("db_53");
    expect(takeEdit(store, "db_53")).toEqual({ id: "db_53", text: "改过的问题" });
    expect(store.get()).toBeNull();
  });

  it("同一时间只编辑一条：开始编辑别的消息时，原来那条的编辑框收起", () => {
    const store = createUserEditStore();
    startEdit(store, "a", "A", "button");
    startEdit(store, "b", "B", "composer");
    expect(draftFor(store.get(), "a")).toBeNull();
    expect(draftFor(store.get(), "b")).toEqual({ id: "b", text: "B", from: "composer" });
  });

  it("改字只改正在编辑的那条；draftFor 原样返回 store 里的对象（selector 不会让别的气泡重渲染）", () => {
    const store = createUserEditStore();
    startEdit(store, "a", "A", "button");
    const before = store.get();
    setEditText(store, "b", "不该写进来");
    expect(store.get()).toBe(before);
    expect(draftFor(store.get(), "a")).toBe(store.get());
    expect(draftFor(store.get(), null)).toBeNull();
    expect(draftFor(null, "a")).toBeNull();
  });

  it("重发：文字去掉首尾空白；空文字不发，只退出编辑", () => {
    const store = createUserEditStore();
    startEdit(store, "a", "  新问题 \n", "button");
    expect(takeEdit(store, "a")).toEqual({ id: "a", text: "新问题" });
    startEdit(store, "a", "   ", "button");
    expect(takeEdit(store, "a")).toBeNull();
    expect(store.get()).toBeNull();
  });

  it("取消：退出编辑并告诉调用方从哪里进来的（焦点还给铅笔按钮 / 输入框）；不是这条就不动", () => {
    const store = createUserEditStore();
    startEdit(store, "a", "A", "composer");
    expect(cancelEdit(store, "b")).toBeNull();
    expect(store.get()?.id).toBe("a");
    expect(cancelEdit(store, "a")).toBe("composer");
    expect(store.get()).toBeNull();
    startEdit(store, "a", "A", "button");
    expect(cancelEdit(store, "a")).toBe("button");
  });
});

// 组件本身的行为（载入更早历史后编辑框跟着消息走、Esc / 取消的焦点归还）在 userMessageEdit.runtime.test.ts 里真的挂载着测；
// 这里只查页面这一侧的接线（运行时测试里页面是假的）
describe("页面接线（Ai.tsx）", () => {
  const page = readFileSync(new URL("../Ai.tsx", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  it("页面：userEdit 进 AiPageContext；切对话（新对话 / 打开别的对话）时清空", () => {
    expect(page).toMatch(/const \[userEdit\] = useState\(createUserEditStore\);/);
    expect(page).toMatch(/resendEdited: resendEditedStable,\s*userEdit,/);
    const reset = page.slice(page.indexOf("const resetConversation = useCallback"), page.indexOf("const openConversation = useCallback"));
    expect(reset).toContain("userEdit.set(null);");
    const open = page.slice(page.indexOf("const openConversation = useCallback"), page.indexOf("const loadOlderMessages = useCallback"));
    expect(open).toContain("userEdit.set(null);");
  });
});
