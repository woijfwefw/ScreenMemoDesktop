/**
 * 设置 › 录制引擎 › 登录系统时在后台开始录制：macOS 分支（IS_MAC 在模块加载时读 navigator.userAgent，
 * 所以先打桩 userAgent 再 import 设置页；react-dom/client + testing/miniDom）：
 * - 说明讲菜单栏的录制图标；
 * - requires-approval / disabled-by-system：说明「需要在「系统设置 › 通用 › 登录项」中允许 ScreenMemo。」+〔打开系统设置〕，
 *   点了调 open_login_item_settings；
 * - 屏幕录制没授权且开关为开：提示登录时不会开始录制（开关为关时不提示）；
 * - 「关闭 ScreenMemo 时停止录制」为关：说明是菜单栏版。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../testing/miniDom";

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

const backend = vi.hoisted(() => ({
  settings: null as any,
  perm: true,
  calls: [] as { cmd: string; args: any }[],
}));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    backend.calls.push({ cmd, args });
    switch (cmd) {
      case "engine_settings":
        return backend.settings;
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
Object.assign(window as any, { setInterval, clearInterval });

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: Settings } = await import("./Settings");

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

const baseSettings = (status: string, extra: Record<string, unknown> = {}) => ({
  captureIntervalMs: 5000,
  phashThreshold: 12,
  autoStart: true,
  stopOnQuit: false,
  openAtLogin: true,
  openAtLoginAck: true,
  loginItem: { supported: true, registered: true, approvedBySystem: status === "ok", status },
  ...extra,
});

let mounted: (() => void) | null = null;
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() =>
    root.render(h(Settings, { engine: null, onEngine: () => {}, apps: [], icons: {}, requestIcons: () => {} })),
  );
  await settle();
  mounted = () => {
    flushSync(() => root.unmount());
    container.remove();
  };
  return container;
}

const rowOf = (container: MiniElement, id: string) =>
  container.querySelectorAll("div").find((d) => d.id === `set-row-${id}`) ?? null;
const buttonWith = (root: MiniElement, text: string) =>
  root.querySelectorAll("button").find((b) => (b.textContent ?? "").includes(text)) ?? null;

const APPROVAL = "需要在「系统设置 › 通用 › 登录项」中允许 ScreenMemo。";
const NO_PERM = "尚未授权屏幕录制，登录时不会开始录制。";

afterEach(() => {
  mounted?.();
  mounted = null;
  backend.calls.length = 0;
  backend.perm = true;
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("设置 › 登录系统时在后台开始录制（macOS）", () => {
  it("说明讲菜单栏；requires-approval：批准说明 +〔打开系统设置〕，点了调 open_login_item_settings", async () => {
    backend.settings = baseSettings("requires-approval");
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).toContain("菜单栏会显示录制图标");
    expect(row.textContent).not.toContain("通知区域");
    expect(row.textContent).toContain(APPROVAL);
    expect(buttonWith(row, "打开启动应用设置")).toBeNull();
    const jump = buttonWith(row, "打开系统设置");
    expect(jump).not.toBeNull();
    flushSync(() => jump!.click());
    await settle();
    expect(backend.calls.filter((c) => c.cmd === "open_login_item_settings")).toHaveLength(1);
  });

  it("disabled-by-system 在 macOS 上也是去「登录项」里允许", async () => {
    backend.settings = baseSettings("disabled-by-system");
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).toContain(APPROVAL);
    expect(row.textContent).not.toContain("Windows");
    expect(buttonWith(row, "打开系统设置")).not.toBeNull();
  });

  it("屏幕录制没授权且开关为开：提示登录时不会开始录制；开关为关时不提示", async () => {
    backend.perm = false;
    backend.settings = baseSettings("ok");
    const container = await mount();
    expect(rowOf(container, "openAtLogin")!.textContent).toContain(NO_PERM);

    mounted!();
    mounted = null;
    backend.settings = baseSettings("off", { openAtLogin: false });
    const off = await mount();
    expect(rowOf(off, "openAtLogin")!.textContent).not.toContain(NO_PERM);
  });

  it("「关闭 ScreenMemo 时停止录制」为关：说明是菜单栏的录制图标", async () => {
    backend.settings = baseSettings("ok", { stopOnQuit: false });
    const container = await mount();
    const stop = rowOf(container, "stopOnQuit")!;
    expect(stop.textContent).toContain("关掉窗口后继续在后台录制，可从菜单栏的录制图标停止。");
    expect(stop.textContent).not.toContain("通知区域");
  });
});
