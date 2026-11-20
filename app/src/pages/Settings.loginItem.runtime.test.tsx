/**
 * 设置 › 录制 ›「录制引擎」分组里的「登录系统时在后台开始录制」（真的挂载整个设置页：react-dom/client + testing/miniDom）：
 * - 是这一组的第一行；开关调 set_open_at_login，并用返回的 engine_settings 刷新（打开时 stop_on_quit 一起变成关，那一行的说明跟着变）；
 * - dev 版：开关禁用，说明「开发版不会注册开机启动。」；
 * - 在 Windows「启动应用」里被关掉：说明 + 〔打开启动应用设置〕按钮，点了调 open_login_item_settings；
 * - 注册失败 / 找不到登录项（not-found）：显示「没能设置开机启动：{原因}」；调用失败时原因去掉 Electron IPC 的外壳；
 * - 窗口重新获得焦点 / 变为可见时重读登录项状态（去系统设置里改完回来），只合并登录项字段；
 * - 两项都开时「关闭 ScreenMemo 时停止录制」那一行显示提示；说明里不再有「没有托盘图标」；
 * - 搜「开机」只找到新的这一行，「打开应用时自动开始录制」不再命中。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../testing/miniDom";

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

type LoginItem = {
  supported: boolean;
  registered: boolean;
  approvedBySystem: boolean | null;
  status: string;
  reason?: string;
};
const backend = vi.hoisted(() => ({
  settings: null as any,
  /** set_open_at_login 的返回（不给就按参数改 settings） */
  onSetOpenAtLogin: null as null | ((enabled: boolean) => any),
  calls: [] as { cmd: string; args: any }[],
}));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    backend.calls.push({ cmd, args });
    switch (cmd) {
      case "engine_settings":
        return backend.settings;
      case "set_open_at_login": {
        const enabled = !!args?.enabled;
        if (backend.onSetOpenAtLogin) return backend.onSetOpenAtLogin(enabled);
        backend.settings = {
          ...backend.settings,
          openAtLogin: enabled,
          openAtLoginAck: true,
          stopOnQuit: enabled ? false : backend.settings.stopOnQuit,
        };
        return backend.settings;
      }
      case "load_capture_rules":
        return [];
      case "screen_permission_granted":
        return true;
      case "ocr_status":
        return { backend: "ppocr", ready: true, pendingReocr: 0 };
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

const baseSettings = (login: Partial<LoginItem> & { status: string }, extra: Record<string, unknown> = {}) => ({
  captureIntervalMs: 5000,
  phashThreshold: 12,
  autoStart: true,
  stopOnQuit: true,
  openAtLogin: true,
  openAtLoginAck: true,
  loginItem: { supported: true, registered: true, approvedBySystem: true, ...login },
  ...extra,
});

let mounted: { container: MiniElement; unmount: () => void } | null = null;
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() =>
    root.render(h(Settings, { engine: null, onEngine: () => {}, apps: [], icons: {}, requestIcons: () => {} })),
  );
  await settle();
  mounted = {
    container,
    unmount: () => {
      flushSync(() => root.unmount());
      container.remove();
    },
  };
  return container;
}

const rowOf = (container: MiniElement, id: string) =>
  container.querySelectorAll("div").find((d) => d.id === `set-row-${id}`) ?? null;
const switchIn = (row: MiniElement) => row.querySelector("button.ui-switch") as MiniElement;
const buttonWith = (root: MiniElement, text: string) =>
  root.querySelectorAll("button").find((b) => (b.textContent ?? "").includes(text)) ?? null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  backend.calls.length = 0;
  backend.onSetOpenAtLogin = null;
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("设置 › 录制引擎 › 登录系统时在后台开始录制", () => {
  it("是「录制引擎」分组的第一行；Windows 说明讲通知区域的录制图标", async () => {
    backend.settings = baseSettings({ status: "ok" });
    const container = await mount();
    const box = rowOf(container, "openAtLogin")?.parentElement as MiniElement;
    expect(box?.className).toBe("set-group-box");
    expect(box.children[0]?.id).toBe("set-row-openAtLogin");
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).toContain("登录系统时在后台开始录制");
    expect(row.textContent).toContain("通知区域会显示录制图标");
    expect(switchIn(row).getAttribute("aria-checked")).toBe("true");
    expect(switchIn(row).hasAttribute("disabled")).toBe(false);
  });

  it("开关调 set_open_at_login，并用返回值刷新（打开时 stopOnQuit 也变成关）", async () => {
    backend.settings = baseSettings({ status: "off", registered: false }, { openAtLogin: false });
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(switchIn(row).getAttribute("aria-checked")).toBe("false");
    flushSync(() => switchIn(row).click());
    await settle();
    expect(backend.calls.filter((c) => c.cmd === "set_open_at_login")).toEqual([
      { cmd: "set_open_at_login", args: { enabled: true } },
    ]);
    expect(switchIn(rowOf(container, "openAtLogin")!).getAttribute("aria-checked")).toBe("true");
    const stop = rowOf(container, "stopOnQuit")!;
    expect(switchIn(stop).getAttribute("aria-checked")).toBe("false");
    expect(stop.textContent).toContain("关掉窗口后继续在后台录制，可从通知区域的录制图标停止。");
    // 登录项字段不随 save_engine_settings 回写
    expect(backend.calls.some((c) => c.cmd === "save_engine_settings")).toBe(false);
  });

  it("dev 版：开关禁用，说明开发版不注册", async () => {
    backend.settings = baseSettings({ status: "dev", registered: false, approvedBySystem: null });
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(switchIn(row).hasAttribute("disabled")).toBe(true);
    expect(row.textContent).toContain("开发版不会注册开机启动。");
    expect(buttonWith(row, "打开启动应用设置")).toBeNull();
  });

  it("在 Windows「启动应用」里被关掉：说明 + 跳转按钮，点了调 open_login_item_settings", async () => {
    backend.settings = baseSettings({ status: "disabled-by-system", approvedBySystem: false });
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).toContain("已在 Windows「启动应用」中关闭，要恢复请在那里重新打开。");
    const jump = buttonWith(row, "打开启动应用设置");
    expect(jump).not.toBeNull();
    flushSync(() => jump!.click());
    await settle();
    expect(backend.calls.filter((c) => c.cmd === "open_login_item_settings")).toHaveLength(1);
  });

  it("注册失败：显示原因；调用失败：显示错误并退回原值", async () => {
    backend.settings = baseSettings({ status: "error", registered: false, reason: "拒绝访问" });
    const container = await mount();
    expect(rowOf(container, "openAtLogin")!.textContent).toContain("没能设置开机启动：拒绝访问");

    // Electron IPC 抛出来的错误带一层外壳：只显示主进程给的原因
    backend.onSetOpenAtLogin = () => {
      throw new Error("Error invoking remote method 'screenmemo:invoke': Error: boom");
    };
    flushSync(() => switchIn(rowOf(container, "openAtLogin")!).click());
    await settle();
    expect(switchIn(rowOf(container, "openAtLogin")!).getAttribute("aria-checked")).toBe("true");
    const alert = container.querySelectorAll("div").find((d) => d.getAttribute("role") === "alert");
    expect(alert?.textContent).toBe("没能设置开机启动：boom");
  });

  it("找不到登录项（not-found）：显示失败说明，不当成已生效", async () => {
    backend.settings = baseSettings({ status: "not-found", registered: false, approvedBySystem: null });
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).toContain("没能设置开机启动：找不到 ScreenMemo 的登录项，请重新安装 ScreenMemo。");

    // 主进程给了原因就用主进程的
    mounted!.unmount();
    mounted = null;
    backend.settings = baseSettings({ status: "not-found", registered: false, reason: "plist missing" });
    const again = await mount();
    expect(rowOf(again, "openAtLogin")!.textContent).toContain("没能设置开机启动：plist missing");
  });

  it("去系统里重新允许后回到窗口：重读登录项状态，说明和跳转按钮跟着消失", async () => {
    backend.settings = baseSettings({ status: "disabled-by-system", approvedBySystem: false }, { stopOnQuit: false });
    const container = await mount();
    expect(buttonWith(rowOf(container, "openAtLogin")!, "打开启动应用设置")).not.toBeNull();

    // 用户在 Windows「启动应用」里重新打开；同时设置页别的字段已经在本地改过，不能被这次重读覆盖
    backend.settings = baseSettings({ status: "ok" }, { stopOnQuit: true, captureIntervalMs: 9999 });
    const reads = backend.calls.filter((c) => c.cmd === "engine_settings").length;
    window.dispatchEvent(miniEvent("focus", { bubbles: false }));
    await settle();
    expect(backend.calls.filter((c) => c.cmd === "engine_settings").length).toBe(reads + 1);
    const row = rowOf(container, "openAtLogin")!;
    expect(row.textContent).not.toContain("已在 Windows「启动应用」中关闭");
    expect(buttonWith(row, "打开启动应用设置")).toBeNull();
    // 只合并了登录项字段：stopOnQuit 仍是本地的值
    expect(switchIn(rowOf(container, "stopOnQuit")!).getAttribute("aria-checked")).toBe("false");

    // visibilitychange 也会重读
    backend.settings = baseSettings({ status: "disabled-by-system", approvedBySystem: false });
    document.dispatchEvent(miniEvent("visibilitychange", { bubbles: false }));
    await settle();
    expect(buttonWith(rowOf(container, "openAtLogin")!, "打开启动应用设置")).not.toBeNull();
  });

  it("两项都开时「关闭 ScreenMemo 时停止录制」显示提示；不再说没有托盘图标", async () => {
    backend.settings = baseSettings({ status: "ok" }, { stopOnQuit: true, openAtLogin: true });
    const container = await mount();
    const stop = rowOf(container, "stopOnQuit")!;
    expect(stop.textContent).toContain("已开启「登录时后台录制」：关窗口会停止录制，直到下次登录或再次打开 ScreenMemo。");
    expect(container.textContent).not.toContain("没有托盘图标");
    expect(rowOf(container, "autostart")!.textContent).toContain(
      "点开 ScreenMemo 时如果没在录制，就自动开始（需已授权屏幕录制）。",
    );
  });

  it("旧主进程（不返回 openAtLogin）：开关禁用并提示重启", async () => {
    backend.settings = { captureIntervalMs: 5000, phashThreshold: 12, autoStart: true, stopOnQuit: true };
    const container = await mount();
    const row = rowOf(container, "openAtLogin")!;
    expect(switchIn(row).hasAttribute("disabled")).toBe(true);
    expect(row.textContent).toContain("重启 ScreenMemo 后才能使用这个选项");
  });

  it("搜「开机」：只命中登录时后台录制，「打开应用时自动开始录制」不在结果里", async () => {
    backend.settings = baseSettings({ status: "ok" });
    const container = await mount();
    const input = container.querySelectorAll("input").find((i) => i.getAttribute("type") === "search" || i.getAttribute("placeholder")?.includes("搜索"));
    expect(input, "设置页的搜索框").toBeTruthy();
    flushSync(() => {
      (input as any).value = "开机";
      input!.dispatchEvent(miniEvent("input"));
    });
    await settle();
    expect(rowOf(container, "openAtLogin")).not.toBeNull();
    expect(rowOf(container, "autostart")).toBeNull();
  });
});
