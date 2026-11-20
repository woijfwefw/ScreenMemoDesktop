/**
 * 引导「权限」那一步的「登录电脑时在后台开始录制」复选框（react-dom/client + testing/miniDom）：
 * - 缺省勾选；点到最后一步「进入 ScreenMemo」时带着勾选值调 set_open_at_login，然后才进入主界面；
 * - 主进程那次调用失败也照样进入；
 * - 重新走引导时沿用用户确认过的值（ack 为 true 时）；值没改就不再调 set_open_at_login（它会顺带把 stop_on_quit 写成关），
 *   改了才写。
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
      case "list_installed_apps":
      case "load_capture_rules":
        return [];
      default:
        return null;
    }
  }),
  convertFileSrc: (p: string) => p,
  Channel: class {},
}));

const dom = installMiniDom();
const { document, window } = dom;
Object.assign(window as any, { setInterval, clearInterval, getSelection: () => null });

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: Onboarding } = await import("./Onboarding");
const { resetLoginItemSyncForTests } = await import("../shell/LoginItemSync");

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const cmds = (name: string) => backend.calls.filter((c) => c.cmd === name);
const primary = (root: MiniElement) =>
  root.querySelectorAll("button").find((b) => b.getAttribute("data-variant") === "primary") as MiniElement;
const loginCheckbox = (root: MiniElement) =>
  root
    .querySelectorAll("label")
    .find((l) => (l.textContent ?? "").includes("登录电脑时在后台开始录制"))
    ?.querySelector("input") ?? null;

const mounts: (() => void)[] = [];
async function mount(onDone: () => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(h(Onboarding, { onDone })));
  await settle();
  mounts.push(() => {
    flushSync(() => root.unmount());
    container.remove();
  });
  return container;
}
/** 欢迎 →（开始设置）隐私 →（继续）权限 */
async function toPermissionStep(container: MiniElement) {
  flushSync(() => primary(container).click());
  flushSync(() => primary(container).click());
  await settle();
}
/** 权限 →（继续）记录范围 →（进入 ScreenMemo） */
async function finish(container: MiniElement) {
  flushSync(() => primary(container).click());
  await settle();
  expect(primary(container).textContent).toContain("进入 ScreenMemo");
  flushSync(() => primary(container).click());
  await settle();
}

afterEach(() => {
  while (mounts.length) mounts.pop()!();
  resetLoginItemSyncForTests();
  backend.calls.length = 0;
  backend.fail.clear();
});
afterAll(async () => {
  await settle();
  dom.uninstall();
});

describe("引导 › 登录时后台录制", () => {
  it("缺省勾选；进入时带着勾选值调 set_open_at_login，再进入主界面", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    const box = loginCheckbox(container);
    expect(box, "权限那一步的复选框").not.toBeNull();
    expect((box as any).checked).toBe(true);
    await finish(container);
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("取消勾选：带 enabled:false", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    const box = loginCheckbox(container)!;
    flushSync(() => {
      (box as any).checked = false;
      box.click();
    });
    expect((loginCheckbox(container) as any).checked).toBe(false);
    await finish(container);
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: false } }]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("主进程调用失败也照样进入", async () => {
    backend.settings = null;
    backend.fail.add("engine_settings");
    backend.fail.add("set_open_at_login");
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    await finish(container);
    expect(cmds("set_open_at_login")).toHaveLength(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("重新走引导：沿用之前确认过的「关」；没改就不再写", async () => {
    backend.settings = { openAtLogin: false, openAtLoginAck: true };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    expect((loginCheckbox(container) as any).checked).toBe(false);
    await finish(container);
    expect(cmds("set_open_at_login")).toHaveLength(0);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("重新走引导、之前确认过「开」且没改：不调 set_open_at_login（不把手动打开的「关闭时停止录制」改回关）", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: true, stopOnQuit: true };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    expect((loginCheckbox(container) as any).checked).toBe(true);
    await finish(container);
    expect(cmds("set_open_at_login")).toHaveLength(0);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("重新走引导时改了选择：照常写新值", async () => {
    backend.settings = { openAtLogin: false, openAtLoginAck: true };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    const box = loginCheckbox(container)!;
    flushSync(() => {
      (box as any).checked = true;
      box.click();
    });
    await finish(container);
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
  });
});
