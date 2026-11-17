/**
 * Thread 的「停止」键（真的用 react-dom/client + assistant-ui 的 external store 运行时挂载，DOM 是 testing/miniDom）：
 * 发送 / 停止是两个按钮、按运行状态换着挂。点了停止，运行一停停止键就被卸掉 —— 焦点原来就掉到 <body> 上，
 * 键盘用户按完停止接着打字就打进了空气里。现在点停止时先把焦点放回输入框。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, nodeLabel, type MiniElement } from "../../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");
// 视口自动滚动、输入框自动长高用到的观察器：这里不需要它们真的工作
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
const { document } = dom;
const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { AssistantRuntimeProvider, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { Thread } = await import("./Thread");

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterAll(async () => {
  await settle();
  dom.uninstall();
});

const Nothing = () => null;

describe("Thread：停止", () => {
  it("点停止：焦点回到输入框；停止键随即换成发送键，焦点没有掉到 <body> 上", async () => {
    const onCancel = vi.fn();
    let stop: () => void = () => {};
    function Harness() {
      const [isRunning, setRunning] = useState(true);
      stop = () => setRunning(false);
      const runtime = useExternalStoreRuntime({
        messages: [],
        isRunning,
        convertMessage: (m: any) => m,
        onNew: async () => {},
        onCancel: async () => {
          onCancel();
          setRunning(false);
        },
      });
      return h(AssistantRuntimeProvider, {
        runtime,
        children: h(Thread, { components: { AssistantMessage: Nothing, UserMessage: Nothing }, autoFocus: false }),
      });
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    flushSync(() => root.render(h(Harness)));
    await settle();

    const input = document.querySelector("textarea.aui-composer-input") as MiniElement;
    const cancel = document.querySelector("button.aui-composer-cancel") as MiniElement;
    expect(input, "输入框").toBeTruthy();
    expect(cancel, "运行中有停止键").toBeTruthy();
    expect(document.querySelector("button.aui-composer-send")).toBeNull();

    // 键盘用户 Tab 到停止键上按 Enter / 鼠标点它：焦点先在停止键上
    cancel.focus();
    cancel.click();
    await settle();
    stop();
    await settle();

    expect(onCancel).toHaveBeenCalled();
    expect(cancel.isConnected, "停止键已经卸掉").toBe(false);
    expect(document.querySelector("button.aui-composer-send"), "换成了发送键").toBeTruthy();
    expect(nodeLabel(document.activeElement)).toBe("textarea.aui-composer-input");
    expect(document.activeElement === input).toBe(true);

    flushSync(() => root.unmount());
  });
});
