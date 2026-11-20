/**
 * LoginItemSync（主界面挂载后对齐登录项 + 告诉主进程界面语言；react-dom/client + testing/miniDom）：
 * - 老用户升级（ack 为 false、openAtLogin 缺省为 true）：调 set_open_at_login({ enabled: true })，右下角提示一次；
 *   「知道了」后本次运行重挂不再出现；下次启动（ack 已是 true）走 sync_login_item，不提示；
 * - 升级时登录项没生效（注册失败 / 被系统拦下）：不说「已开启」，换成对应说明；
 * - 开发版 / 不支持的系统（engine_settings 的 loginItem 是 dev / unsupported）：不调 set_open_at_login——不写 ack、
 *   不把「关闭时停止录制」改成关，也不提示；之后同一份数据换成打包版，照样提示一次；
 * - 已 ack：只调 sync_login_item，不改设置、不提示；
 * - 〔设置〕跳到设置 › 录制的那一行；
 * - 引导里的选择没写进去（调用失败）：记在 localStorage，挂载后按那个值再写一次，不提示；补写也失败就留到下次启动，
 *   不会被当成老用户升级；
 * - save_ui_lang：启动时一次，语言偏好变化时再写一次；
 * - 旧主进程 / 命令失败：不提示、不报错。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, type MiniElement } from "../testing/miniDom";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const backend = vi.hoisted(() => ({
  settings: null as any,
  /** set_open_at_login 之后登录项在系统里的状态（主进程注册失败等也是正常返回，只是 status 不同） */
  loginItem: { supported: true, registered: true, approvedBySystem: true, status: "ok" } as any,
  fail: new Set<string>(),
  calls: [] as { cmd: string; args: any }[],
}));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    backend.calls.push({ cmd, args });
    if (backend.fail.has(cmd)) throw new Error(`no handler for ${cmd}`);
    switch (cmd) {
      case "engine_settings":
        return backend.settings;
      case "set_open_at_login":
        // 同主进程 desktop/settings.ts：打开时一起把「关闭时停止录制」写成关
        backend.settings = {
          ...backend.settings,
          openAtLogin: !!args?.enabled,
          openAtLoginAck: true,
          ...(args?.enabled ? { stopOnQuit: false } : {}),
          loginItem: args?.enabled ? backend.loginItem : { ...backend.loginItem, registered: false, status: "off" },
        };
        return backend.settings;
      case "sync_login_item":
        return backend.settings;
      default:
        return null;
    }
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));
const nav = vi.hoisted(() => ({ opened: [] as { id: string; anchor?: string }[] }));
vi.mock("../settings/model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings/model")>();
  return { ...actual, openSettingsSection: (id: string, anchor?: string) => void nav.opened.push({ id, anchor }) };
});

const dom = installMiniDom();
const { document } = dom;

const { createElement: h, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const mod = await import("./LoginItemSync");
const { default: LoginItemSync, resetLoginItemSyncForTests, saveOnboardingLoginChoice } = mod;
const { setLangPref } = await import("../i18n");

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const cmds = (name: string) => backend.calls.filter((c) => c.cmd === name);
/** 模拟下次启动：模块级状态清空，localStorage 里待补写的选择留着 */
function resetModuleOnly() {
  const kept = store.get("sm_login_choice_pending");
  resetLoginItemSyncForTests();
  if (kept !== undefined) store.set("sm_login_choice_pending", kept);
}

const mounts: (() => void)[] = [];
async function mount(onOpenSettings = () => {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  // 和 main.tsx 一样包 StrictMode：effect 跑两遍也只对齐一次、只提示一次
  flushSync(() => root.render(h(StrictMode, null, h(LoginItemSync, { onOpenSettings }))));
  await settle();
  const unmount = () => {
    flushSync(() => root.unmount());
    container.remove();
  };
  mounts.push(unmount);
  return { container, unmount };
}
const card = (container: MiniElement) => container.querySelector("div.lis-card");
const buttonWith = (root: MiniElement, text: string) =>
  root.querySelectorAll("button").find((b) => (b.textContent ?? "").includes(text)) ?? null;

const upgraded = () => ({ captureIntervalMs: 5000, phashThreshold: 12, autoStart: true, stopOnQuit: true, openAtLogin: true, openAtLoginAck: false });
const acked = (on = true) => ({ ...upgraded(), openAtLogin: on, openAtLoginAck: true, stopOnQuit: !on });

afterEach(() => {
  while (mounts.length) mounts.pop()!();
  resetLoginItemSyncForTests();
  backend.calls.length = 0;
  backend.fail.clear();
  backend.loginItem = { supported: true, registered: true, approvedBySystem: true, status: "ok" };
  nav.opened.length = 0;
  setLangPref("zh");
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("LoginItemSync", () => {
  it("老用户升级：确认缺省开并提示一次；「知道了」后重挂不再出现；下次启动只对齐", async () => {
    backend.settings = upgraded();
    const first = await mount();
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
    expect(cmds("sync_login_item")).toHaveLength(0);
    const c = card(first.container)!;
    expect(c, "升级提示").not.toBeNull();
    expect(c.getAttribute("role")).toBe("status");
    expect(c.textContent).toContain(
      "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从通知区域的录制图标停止。",
    );
    flushSync(() => buttonWith(c, "知道了")!.click());
    expect(card(first.container)).toBeNull();

    // 同一次运行里重挂：不再对齐、不再提示
    first.unmount();
    mounts.pop();
    const again = await mount();
    expect(card(again.container)).toBeNull();
    expect(cmds("set_open_at_login")).toHaveLength(1);

    // 下次启动：ack 已是 true
    again.unmount();
    mounts.pop();
    resetLoginItemSyncForTests();
    backend.calls.length = 0;
    const next = await mount();
    expect(card(next.container)).toBeNull();
    expect(cmds("set_open_at_login")).toHaveLength(0);
    expect(cmds("sync_login_item")).toHaveLength(1);
  });

  it("已 ack：只调 sync_login_item，不改设置、不提示（关着的也不会被打开）", async () => {
    backend.settings = acked(false);
    const { container } = await mount();
    expect(cmds("engine_settings")).toHaveLength(1);
    expect(cmds("sync_login_item")).toHaveLength(1);
    expect(cmds("set_open_at_login")).toHaveLength(0);
    expect(card(container)).toBeNull();
  });

  it("〔设置〕跳到设置 › 录制的「登录系统时在后台开始录制」那一行", async () => {
    backend.settings = upgraded();
    const onOpenSettings = vi.fn();
    const { container } = await mount(onOpenSettings);
    flushSync(() => buttonWith(card(container)!, "设置")!.click());
    expect(nav.opened).toEqual([{ id: "recording", anchor: "set-row-openAtLogin" }]);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(card(container)).toBeNull();
  });

  it("升级时登录项没生效（注册失败）：不说「已开启」，换成失败说明并保留〔设置〕", async () => {
    backend.settings = upgraded();
    backend.loginItem = { supported: true, registered: false, approvedBySystem: null, status: "error", reason: "拒绝访问" };
    const { container } = await mount();
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
    const c = card(container)!;
    expect(c, "失败也要提示一次（ack 已写，以后不会再出现）").not.toBeNull();
    expect(c.textContent).not.toContain("已开启");
    expect(c.textContent).toContain("没能设置开机启动：拒绝访问");
    expect(buttonWith(c, "设置")).not.toBeNull();
  });

  it("升级时被系统拦下（Windows 启动应用里关着）：显示对应说明", async () => {
    backend.settings = upgraded();
    backend.loginItem = { supported: true, registered: true, approvedBySystem: false, status: "disabled-by-system" };
    const { container } = await mount();
    const c = card(container)!;
    expect(c.textContent).not.toContain("已开启");
    expect(c.textContent).toContain("已在 Windows「启动应用」中关闭，要恢复请在那里重新打开。");
  });

  it("开发版 / 系统不支持：不替用户确认（不写 ack、不把「关闭时停止录制」改成关），也不提示", async () => {
    for (const status of ["dev", "unsupported"]) {
      resetLoginItemSyncForTests();
      backend.calls.length = 0;
      backend.loginItem = { supported: status !== "unsupported", registered: false, approvedBySystem: null, status };
      // 主进程的 engine_settings 带着登录项的当前状态
      backend.settings = { ...upgraded(), loginItem: backend.loginItem };
      const { container, unmount } = await mount();
      expect(cmds("set_open_at_login"), status).toHaveLength(0);
      expect(backend.settings.openAtLoginAck, status).toBe(false);
      expect(backend.settings.stopOnQuit, `${status}：关掉窗口仍会停止录制`).toBe(true);
      expect(card(container), status).toBeNull();
      unmount();
      mounts.pop();
    }
  });

  it("dev 版跑过之后，同一份数据换成打包版：照样按升级提示一次", async () => {
    backend.loginItem = { supported: true, registered: false, approvedBySystem: null, status: "dev" };
    backend.settings = { ...upgraded(), loginItem: backend.loginItem };
    const dev = await mount();
    expect(card(dev.container)).toBeNull();
    dev.unmount();
    mounts.pop();

    // 打包版（dev 版和打包版共用数据目录）：ack 还是 false
    resetLoginItemSyncForTests();
    backend.calls.length = 0;
    backend.loginItem = { supported: true, registered: true, approvedBySystem: true, status: "ok" };
    backend.settings = { ...backend.settings, loginItem: { supported: true, registered: false, approvedBySystem: null, status: "off" } };
    const packaged = await mount();
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
    expect(card(packaged.container)?.textContent).toContain("关掉窗口也会继续录制");
  });

  it("引导里的选择没写进去：挂载后按那个值再写一次，不提示", async () => {
    backend.settings = upgraded();
    backend.fail.add("set_open_at_login");
    await saveOnboardingLoginChoice(false);
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: false } }]);
    expect(store.get("sm_login_choice_pending"), "没写进去的选择记在 localStorage").toBe("0");
    backend.fail.clear();
    backend.calls.length = 0;
    const { container } = await mount();
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: false } }]);
    expect(backend.settings.openAtLogin).toBe(false);
    expect(card(container)).toBeNull();
    expect(store.has("sm_login_choice_pending"), "补写成功后删掉").toBe(false);
  });

  it("补写也失败：选择留到下次启动（渲染进程重载也不丢），不会被当成老用户升级", async () => {
    backend.settings = upgraded();
    backend.fail.add("set_open_at_login");
    await saveOnboardingLoginChoice(false);
    const first = await mount();
    expect(card(first.container)).toBeNull();
    expect(store.get("sm_login_choice_pending")).toBe("0");

    // 下次启动（模块状态清空，只剩 localStorage）：主进程好了
    first.unmount();
    mounts.pop();
    resetModuleOnly();
    backend.fail.clear();
    backend.calls.length = 0;
    const next = await mount();
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: false } }]);
    expect(cmds("engine_settings"), "有待补写的选择时不走升级分支").toHaveLength(0);
    expect(backend.settings.openAtLogin).toBe(false);
    expect(card(next.container)).toBeNull();
    expect(store.has("sm_login_choice_pending")).toBe(false);
  });

  it("引导里的选择写进去了：挂载后照常对齐，不再补写", async () => {
    backend.settings = upgraded();
    await saveOnboardingLoginChoice(true);
    backend.calls.length = 0;
    const { container } = await mount();
    expect(cmds("set_open_at_login")).toHaveLength(0);
    expect(cmds("sync_login_item")).toHaveLength(1);
    expect(card(container)).toBeNull();
  });

  it("旧主进程 / 命令失败：不提示、不报错", async () => {
    backend.settings = { captureIntervalMs: 5000, phashThreshold: 12, autoStart: true };
    const a = await mount();
    expect(card(a.container)).toBeNull();
    expect(cmds("set_open_at_login")).toHaveLength(0);

    a.unmount();
    mounts.pop();
    resetLoginItemSyncForTests();
    backend.fail.add("engine_settings");
    backend.fail.add("save_ui_lang");
    const b = await mount();
    expect(card(b.container)).toBeNull();
  });

  it("save_ui_lang：启动时写一次当前界面语言，语言偏好变化时再写", async () => {
    backend.settings = acked(true);
    await mount();
    expect(cmds("save_ui_lang")).toEqual([{ cmd: "save_ui_lang", args: { lang: "zh" } }]);
    flushSync(() => setLangPref("en"));
    await settle();
    expect(cmds("save_ui_lang").map((c) => c.args.lang)).toEqual(["zh", "en"]);
  });
});
