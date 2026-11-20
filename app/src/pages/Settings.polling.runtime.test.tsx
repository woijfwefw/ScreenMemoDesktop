/**
 * 设置页开着时的轮询（Windows；真的挂载整个设置页：react-dom/client + testing/miniDom，setInterval 用假的）：
 * - 屏幕录制权限（screen_permission_granted，每问一次都经主进程的原生助手）：不轮询——打开时、窗口重新获得焦点、
 *   变回可见时各问一次，助手才等得到「空闲 60 秒释放」；
 * - OCR 状态（ocr_status，每次都在主进程开库数一遍）：5 秒一次，窗口隐藏 / 最小化时停，变回可见立刻刷新一次。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent } from "../testing/miniDom";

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

const backend = vi.hoisted(() => ({ calls: [] as { cmd: string; args: any }[] }));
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
        return true;
      case "ocr_status":
        return { backend: "ppocr-v5", ready: true, pendingReocr: 0 };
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
const count = (cmd: string) => backend.calls.filter((c) => c.cmd === cmd).length;
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
function setHidden(hidden: boolean) {
  Object.assign(document as any, { hidden, visibilityState: hidden ? "hidden" : "visible" });
  document.dispatchEvent(miniEvent("visibilitychange", { bubbles: false }));
}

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

describe("设置页的轮询（Windows）", () => {
  it("屏幕录制权限不轮询：打开时问一次，之后只在窗口重新获得焦点 / 变回可见时问", async () => {
    const container = await mount();
    expect(count("screen_permission_granted")).toBe(1);
    expect(container.textContent).toContain("已授权");

    await advance(60_000);
    expect(count("screen_permission_granted"), "开着设置页也不每 3 秒问一次").toBe(1);

    window.dispatchEvent(miniEvent("focus", { bubbles: false }));
    await settle();
    expect(count("screen_permission_granted")).toBe(2);

    setHidden(true);
    await advance(60_000);
    expect(count("screen_permission_granted")).toBe(2);
    setHidden(false);
    await settle();
    expect(count("screen_permission_granted")).toBe(3);
  });

  it("OCR 状态 5 秒一次；窗口隐藏时停，变回可见立刻刷新一次再接着轮询", async () => {
    await mount();
    expect(count("ocr_status")).toBe(1);
    await advance(15_000);
    expect(count("ocr_status")).toBe(4);

    setHidden(true);
    await advance(5 * 60_000);
    expect(count("ocr_status"), "最小化时不轮询").toBe(4);
    expect(count("screen_permission_granted"), "最小化时也不问权限").toBe(1);

    setHidden(false);
    await settle();
    expect(count("ocr_status")).toBe(5);
    await advance(5_000);
    expect(count("ocr_status")).toBe(6);
  });

  it("离开设置页：两个轮询都停掉", async () => {
    await mount();
    unmount!();
    unmount = null;
    const before = { perm: count("screen_permission_granted"), ocr: count("ocr_status") };
    await advance(60_000);
    window.dispatchEvent(miniEvent("focus", { bubbles: false }));
    setHidden(false);
    await settle();
    expect(count("screen_permission_granted")).toBe(before.perm);
    expect(count("ocr_status")).toBe(before.ocr);
  });
});
