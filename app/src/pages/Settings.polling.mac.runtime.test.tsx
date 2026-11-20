/**
 * 设置页的屏幕录制权限：macOS 分支（IS_MAC 在模块加载时读 navigator.userAgent，所以先打桩 userAgent 再 import 设置页；
 * react-dom/client + testing/miniDom，setInterval 用假的）：
 * - 还没授权时每 3 秒问一次（用户可能开着系统设置去授权），状态跟着变；
 * - 授权了就不再轮询（每问一次都经主进程的原生助手，问个不停助手就释放不了）；
 * - 窗口隐藏时不问；回到窗口时再问一次，授权被撤销了就接着轮询。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../testing/miniDom";

vi.stubGlobal("navigator", {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 ScreenMemoDesktop Electron",
  language: "zh-CN",
});
const store = new Map<string, string>([
  ["sm_lang", "zh"],
  ["sm_settings_section", "recording"],
]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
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
vi.stubGlobal("IntersectionObserver", NoopObserver);

const backend = vi.hoisted(() => ({ perm: false, calls: [] as { cmd: string; args: any }[] }));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    backend.calls.push({ cmd, args });
    switch (cmd) {
      case "engine_settings":
        return {
          captureIntervalMs: 5000,
          phashThreshold: 12,
          autoStart: true,
          stopOnQuit: true,
          openAtLogin: false,
          openAtLoginAck: true,
          loginItem: { supported: true, registered: false, approvedBySystem: null, status: "off" },
        };
      case "load_capture_rules":
        return [];
      case "screen_permission_granted":
        return backend.perm;
      case "ocr_status":
        return { backend: "vision", ready: true, pendingReocr: 0 };
      case "ocr_model":
        return "";
      case "dynamics_settings":
      case "quality_settings":
        return {};
      default:
        return null;
    }
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const dom = installMiniDom();
const { document, window } = dom;

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: Settings } = await import("./Settings");

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const asks = () => backend.calls.filter((c) => c.cmd === "screen_permission_granted").length;
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
function setHidden(hidden: boolean) {
  Object.assign(document as any, { hidden, visibilityState: hidden ? "hidden" : "visible" });
  document.dispatchEvent(miniEvent("visibilitychange", { bubbles: false }));
}
const permRow = (container: MiniElement) =>
  container.querySelectorAll("div").find((d) => d.id === "set-row-permission") ?? null;

let unmount: (() => void) | null = null;
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() =>
    root.render(h(Settings, { engine: null, onEngine: () => {}, apps: [], icons: {}, requestIcons: () => {} })),
  );
  await settle();
  unmount = () => {
    flushSync(() => root.unmount());
    container.remove();
  };
  return container;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  backend.calls.length = 0;
  backend.perm = false;
  Object.assign(document as any, { hidden: false, visibilityState: "visible" });
});
afterEach(() => {
  unmount?.();
  unmount = null;
  vi.useRealTimers();
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("设置 › 屏幕录制权限（macOS）", () => {
  it("没授权时每 3 秒问；授权了就不再轮询；回到窗口时再问，被撤销了接着轮询", async () => {
    const container = await mount();
    expect(asks()).toBe(1);
    expect(permRow(container)!.textContent).toContain("未授权");
    await advance(9_000);
    expect(asks()).toBe(4);

    // 用户在系统设置里授权了（ScreenMemo 的窗口没失焦）
    backend.perm = true;
    await advance(3_000);
    expect(permRow(container)!.textContent).toContain("已授权");
    const granted = asks();
    await advance(5 * 60_000);
    expect(asks(), "授权以后不再轮询").toBe(granted);

    // 去系统设置里撤销了，回到 ScreenMemo
    backend.perm = false;
    window.dispatchEvent(miniEvent("focus", { bubbles: false }));
    await settle();
    expect(asks()).toBe(granted + 1);
    expect(permRow(container)!.textContent).toContain("未授权");
    await advance(3_000);
    expect(asks()).toBe(granted + 2);
  });

  it("窗口隐藏时不问；变回可见立刻问一次", async () => {
    await mount();
    setHidden(true);
    await advance(60_000);
    expect(asks()).toBe(1);
    setHidden(false);
    await settle();
    expect(asks()).toBe(2);
  });
});
