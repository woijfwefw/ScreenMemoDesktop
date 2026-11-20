/**
 * LoginItemSync 的 macOS 文案（IS_MAC 在模块加载时读 navigator.userAgent，所以先打桩再 import）：
 * - 升级提示说「菜单栏的录制图标」；
 * - 需要在「登录项」里批准：显示批准说明，不说「已开启」。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../testing/miniDom";

vi.stubGlobal("navigator", {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 ScreenMemoDesktop Electron",
  language: "zh-CN",
});
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const backend = vi.hoisted(() => ({
  settings: null as any,
  status: "ok",
}));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    switch (cmd) {
      case "engine_settings":
        return backend.settings;
      case "set_open_at_login":
        backend.settings = {
          ...backend.settings,
          openAtLogin: !!args?.enabled,
          openAtLoginAck: true,
          loginItem: { supported: true, registered: true, approvedBySystem: backend.status === "ok", status: backend.status },
        };
        return backend.settings;
      default:
        return null;
    }
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const dom = installMiniDom();
const { document } = dom;

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: LoginItemSync, resetLoginItemSyncForTests } = await import("./LoginItemSync");

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const upgraded = () => ({ captureIntervalMs: 5000, phashThreshold: 12, autoStart: true, stopOnQuit: true, openAtLogin: true, openAtLoginAck: false });

let unmount: (() => void) | null = null;
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(LoginItemSync, { onOpenSettings: () => {} })));
  await settle();
  unmount = () => {
    flushSync(() => root.unmount());
    container.remove();
  };
  return container;
}
const card = (container: MiniElement) => container.querySelector("div.lis-card");

afterEach(() => {
  unmount?.();
  unmount = null;
  resetLoginItemSyncForTests();
  backend.status = "ok";
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("LoginItemSync（macOS）", () => {
  it("升级提示说菜单栏的录制图标", async () => {
    backend.settings = upgraded();
    const c = card(await mount())!;
    expect(c).not.toBeNull();
    expect(c.textContent).toContain(
      "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从菜单栏的录制图标停止。",
    );
    expect(c.textContent).not.toContain("通知区域");
  });

  it("需要在「登录项」里批准：显示批准说明，不说已开启", async () => {
    backend.settings = upgraded();
    backend.status = "requires-approval";
    const c = card(await mount())!;
    expect(c).not.toBeNull();
    expect(c.textContent).not.toContain("已开启");
    expect(c.textContent).toContain("需要在「系统设置 › 通用 › 登录项」中允许 ScreenMemo。");
  });
});
