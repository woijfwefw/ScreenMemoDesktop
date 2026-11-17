/**
 * 用户消息的原地编辑（Ai.tsx 的 SmUserMessage，真的用 react-dom/client + assistant-ui 的 external store 运行时挂载，
 * DOM 是 testing/miniDom）。
 *
 * 回归 1：编辑状态原来是组件自己的 useState。assistant-ui 按下标给消息组件做 key，往上翻到顶自动载入更早的历史时
 *   前面插进来一批消息（偶数条，同一下标上还是用户消息，组件实例被复用）：开着的编辑框带着打好的字和焦点跳到了
 *   一条更早的消息上，按 Enter 就从那条更早的消息截断重发（把它之后的对话从库里删掉）。
 * 回归 2：Esc / 「取消」只是收起编辑框，焦点掉到 <body> 上；从输入框里按 ↑ 进来的键盘用户就此丢了位置。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, type MiniElement } from "../../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("ResizeObserver", NoopObserver);
vi.stubGlobal("MutationObserver", NoopObserver);

const dom = installMiniDom();
const { document, window } = dom;
const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { AiPageContext, createStore } = await import("./context");
const { createUserEditStore } = await import("./userEdit");
const { SmUserMessage, EDIT_LAST_EVENT } = await import("../Ai");

type Msg = { id: string; role: "user" | "assistant"; parts: Array<{ type: "text"; text: string }> };
const msg = (n: number): Msg => ({
  id: `db_${n}`,
  role: n % 2 === 1 ? "user" : "assistant",
  parts: [{ type: "text", text: n % 2 === 1 ? `问题${n}` : `回答${n}` }],
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function makePage() {
  const composerInput = document.createElement("textarea");
  composerInput.setAttribute("class", "aui-composer-input");
  document.body.appendChild(composerInput);
  return {
    composerInput,
    value: {
      userEdit: createUserEditStore(),
      resendEdited: vi.fn(),
      composer: { focus: vi.fn(() => composerInput.focus()) },
      evidence: { getFrame: () => undefined, framesVersion: 0, collectFrames() {}, hover: createStore(null) },
      nav: { openViewer() {} },
    },
  };
}

const AssistantStub = () => {
  const text = useAuiState((s) => (s.message.content[0] as { text?: string } | undefined)?.text ?? "");
  return h("p", { className: "stub-assistant" }, text);
};

function mount(messages: Msg[], page: ReturnType<typeof makePage>) {
  function Harness({ list }: { list: Msg[] }) {
    const runtime = useExternalStoreRuntime({
      messages: list,
      isRunning: false,
      convertMessage: (m: Msg) => ({ id: m.id, role: m.role, content: m.parts }),
      onNew: async () => {},
    });
    return h(
      AssistantRuntimeProvider,
      { runtime },
      h(
        AiPageContext.Provider,
        { value: page.value as never },
        // 和 Thread.tsx 一样用 children 渲染函数（assistant-ui 按下标给每条消息一个 key）
        h(ThreadPrimitive.Messages, { children: () => h(Row) }),
      ),
    );
  }
  // 和 Thread.tsx 的 ThreadMessage 一样：按角色挑组件（同一下标角色不变时实例复用）
  function Row() {
    const role = useAuiState((s) => s.message.role);
    return role === "user" ? h(SmUserMessage) : h(AssistantStub);
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  // 渲染里抛的错别被 React 吞成「整棵树卸掉」：直接让测试失败
  const root = createRoot(container as unknown as HTMLElement, {
    onUncaughtError: (error) => {
      uncaught.push(error);
    },
  });
  const render = (list: Msg[]) => flushSync(() => root.render(h(Harness, { list })));
  render(messages);
  roots.push(root);
  return { container, render };
}

const roots: Array<ReturnType<typeof createRoot>> = [];
const uncaught: unknown[] = [];
afterEach(() => {
  expect(uncaught.splice(0), "渲染时抛出的错误").toEqual([]);
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  for (const node of document.body.childNodes.slice()) document.body.removeChild(node);
  document.activeElement = document.body;
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

/** 页面上从上到下：普通用户气泡显示的文字，编辑框显示成「[编辑]文字」 */
function userRows(container: MiniElement): string[] {
  return container
    .querySelectorAll(".ai-user-msg, .ai-user-edit")
    .map((el) =>
      el.classList.contains("ai-user-edit") ? `[编辑]${(el.querySelector("textarea") as unknown as { value: string }).value}` : el.querySelector(".ai-user-bubble")!.textContent,
    );
}

function type(el: MiniElement, text: string) {
  (el as unknown as { value: string }).value = text;
  el.dispatchEvent(miniEvent("input"));
}
const key = (el: MiniElement, k: string) => el.dispatchEvent(miniEvent("keydown", { key: k }));

describe("SmUserMessage：原地编辑", () => {
  it("开着编辑框时载入更早的历史：编辑框跟着原来那条消息走，Enter 重发的也是它", async () => {
    const page = makePage();
    const { container, render } = mount(range(51, 54), page);
    await settle();
    expect(userRows(container)).toEqual(["问题51", "问题53"]);

    // 点 db_53 上的铅笔，改字
    container.querySelectorAll("button.ai-user-edit-btn")[1].click();
    await settle();
    const textarea = container.querySelector("textarea.ai-user-edit-input")!;
    expect(textarea, "编辑框").toBeTruthy();
    type(textarea, "改过的问题");
    await settle();
    expect(userRows(container)).toEqual(["问题51", "[编辑]改过的问题"]);

    // 往上翻到顶：前面插进 10 条（db_41…db_50，偶数条，下标 2 上还是用户消息 —— 组件实例被复用）
    render([...range(41, 50), ...range(51, 54)]);
    await settle();
    expect(userRows(container)).toEqual(["问题41", "问题43", "问题45", "问题47", "问题49", "问题51", "[编辑]改过的问题"]);

    // Enter：重发 db_53（不是现在占着原来那个下标的 db_43）
    const now = container.querySelector("textarea.ai-user-edit-input")!;
    key(now, "Enter");
    await settle();
    expect(page.value.resendEdited).toHaveBeenCalledTimes(1);
    expect(page.value.resendEdited).toHaveBeenCalledWith("db_53", "改过的问题");
    expect(container.querySelector(".ai-user-edit")).toBeNull();
  });

  it("从铅笔进来，Esc 收起：焦点回到这条消息的铅笔按钮", async () => {
    const page = makePage();
    const { container } = mount(range(51, 54), page);
    await settle();
    const pencil = container.querySelectorAll("button.ai-user-edit-btn")[1];
    pencil.focus();
    pencil.click();
    await settle();
    const textarea = container.querySelector("textarea.ai-user-edit-input")!;
    expect(nodeLabel(document.activeElement)).toBe("textarea.ai-user-edit-input");
    key(textarea, "Escape");
    await settle();
    expect(container.querySelector(".ai-user-edit")).toBeNull();
    const pencils = container.querySelectorAll("button.ai-user-edit-btn");
    expect(nodeLabel(document.activeElement)).toBe("button.ui-iconbtn.ai-user-edit-btn");
    expect(document.activeElement === pencils[1]).toBe(true);
    expect(page.value.resendEdited).not.toHaveBeenCalled();
  });

  it("从输入框按 ↑ 进来（编辑最后一条用户消息），「取消」收起：焦点回到输入框", async () => {
    const page = makePage();
    const { container } = mount(range(51, 54), page);
    await settle();
    const detail: { handled?: boolean } = {};
    window.dispatchEvent(miniEvent(EDIT_LAST_EVENT, { detail }));
    await settle();
    expect(detail.handled).toBe(true);
    expect(userRows(container)).toEqual(["问题51", "[编辑]问题53"]);
    const cancel = container.querySelector(".ai-user-edit-actions")!.querySelectorAll("button")[0];
    expect(cancel.textContent).toBe("取消");
    cancel.focus();
    cancel.click();
    await settle();
    expect(container.querySelector(".ai-user-edit")).toBeNull();
    expect(page.value.composer.focus).toHaveBeenCalled();
    expect(nodeLabel(document.activeElement)).toBe("textarea.aui-composer-input");
  });
});
