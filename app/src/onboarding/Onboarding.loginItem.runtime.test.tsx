/**
 * 引导「权限」那一步的「登录电脑时在后台开始录制」复选框（react-dom/client + testing/miniDom）：
 * - 缺省勾选；点到最后一步「进入 ScreenMemo」时带着勾选值调 set_open_at_login，然后才进入主界面；
 * - 主进程那次调用失败也照样进入；
 * - 重新走引导时沿用用户确认过的值（ack 为 true 时）；值没改就不再调 set_open_at_login（它会顺带把 stop_on_quit 写成关），
 *   改了才写；
 * - 复选框下面说清楚勾着进入以后关掉窗口也会继续录制、从哪儿停（和升级后的一次性提示一致）；重新走引导、勾着不改又不会
 *   改动「关闭时停止录制」时不说；这一步的标题、副标题、说明都走翻译；
 * - 键盘：鼠标点过复选框（焦点留在它上面）后 Enter 照样继续、Esc / ← 照样回上一步；文本框里的按键归文本框。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, type MiniElement } from "../testing/miniDom";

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
// miniDom 没有 HTMLInputElement：按标签名认，和浏览器里 <input> 的 instanceof 一样
vi.stubGlobal(
  "HTMLInputElement",
  class {
    static [Symbol.hasInstance](value: unknown) {
      return (value as MiniElement | null)?.localName === "input";
    }
  },
);

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { default: Onboarding } = await import("./Onboarding");
const { resetLoginItemSyncForTests } = await import("../shell/LoginItemSync");
const { setLangPref } = await import("../i18n");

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
  setLangPref("zh");
});

const CLOSE_NOTE = "勾选后，关掉窗口也会继续录制，可从通知区域的录制图标停止。";
const closeNote = (root: MiniElement) =>
  root.querySelectorAll("p").find((p) => (p.textContent ?? "").includes("关掉窗口也会继续录制")) ?? null;
const stepTitle = (root: MiniElement) => root.querySelector("h1")?.textContent ?? "";
/** 像浏览器一样在焦点元素上派发 keydown（冒泡到 window 上引导的全局快捷键） */
function press(target: MiniElement, key: string) {
  target.focus();
  flushSync(() => {
    target.dispatchEvent(miniEvent("keydown", { key }));
  });
}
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

describe("引导 › 权限那一步：说清楚关掉窗口也会继续录制", () => {
  it("全新安装（Windows）：复选框下面写明关掉窗口也会继续录制、从通知区域的录制图标停止，并关联到复选框", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false, stopOnQuit: true };
    const container = await mount(vi.fn());
    await toPermissionStep(container);
    const note = closeNote(container);
    expect(note, "复选框下面的说明").not.toBeNull();
    expect(note!.textContent).toBe(CLOSE_NOTE);
    const box = loginCheckbox(container)!;
    expect(box.getAttribute("aria-describedby")).toBe(note!.getAttribute("id"));
    expect(stepTitle(container)).toBe("无需额外权限");
    expect(container.textContent, "不再催着直接进入下一步").not.toContain("直接进入下一步");
  });

  it("英文界面：这一步的标题、副标题、复选框和说明都是英文", async () => {
    setLangPref("en");
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const container = await mount(vi.fn());
    await toPermissionStep(container);
    expect(stepTitle(container)).toBe("No extra permission needed");
    const text = container.textContent ?? "";
    expect(text).toContain("Windows doesn't need any extra permission to capture the screen.");
    expect(text).toContain("Start recording in the background when I sign in");
    expect(text).toContain(
      "While this is checked, closing the window doesn't stop recording. Stop it from the recording icon in the notification area.",
    );
    expect(text).not.toMatch(/无需额外权限|截屏|勾选后/);
  });

  it("重新走引导：之前确认过「开」、手动打开过「关闭时停止录制」——勾着不改不会再写，不说关窗口继续录", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: true, stopOnQuit: true };
    const container = await mount(vi.fn());
    await toPermissionStep(container);
    expect((loginCheckbox(container) as any).checked).toBe(true);
    expect(closeNote(container)).toBeNull();
    expect(loginCheckbox(container)!.hasAttribute("aria-describedby")).toBe(false);
  });

  it("重新走引导：之前确认过「开」且关窗口本来就继续录 / 之前确认过「关」：照样说明", async () => {
    for (const settings of [
      { openAtLogin: true, openAtLoginAck: true, stopOnQuit: false },
      { openAtLogin: false, openAtLoginAck: true, stopOnQuit: true },
    ]) {
      backend.settings = settings;
      const container = await mount(vi.fn());
      await toPermissionStep(container);
      expect(closeNote(container)?.textContent, JSON.stringify(settings)).toBe(CLOSE_NOTE);
      mounts.pop()!();
    }
  });
});

describe("引导 › 键盘", () => {
  it("鼠标点过「权限」那一步的复选框后：Enter 照样继续，Esc / ← 照样回上一步", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const container = await mount(vi.fn());
    await toPermissionStep(container);
    expect(stepTitle(container)).toBe("无需额外权限");

    // 用鼠标取消勾选：焦点留在复选框上
    const box = loginCheckbox(container)!;
    box.focus();
    flushSync(() => {
      (box as any).checked = false;
      box.click();
    });
    expect((loginCheckbox(container) as any).checked).toBe(false);
    press(loginCheckbox(container)!, "Enter");
    await settle();
    expect(stepTitle(container), "Enter 进入下一步").toBe("哪些画面可以被记录");

    // 回到权限那一步，焦点在复选框上：Esc、← 都回上一步
    flushSync(() => container.querySelector("button.ob-skip")!.click());
    await settle();
    expect(stepTitle(container)).toBe("无需额外权限");
    press(loginCheckbox(container)!, "Escape");
    await settle();
    expect(container.querySelector("p.ob-bignum"), "回到隐私那一步").not.toBeNull();
    flushSync(() => primary(container).click());
    await settle();
    press(loginCheckbox(container)!, "ArrowLeft");
    await settle();
    expect(container.querySelector("p.ob-bignum")).not.toBeNull();
    // 选择没丢，进入时照样写取消勾选的值
    flushSync(() => primary(container).click());
    await settle();
    expect((loginCheckbox(container) as any).checked).toBe(false);
  });

  it("「记录范围」那一步：筛选框里的 Enter / ← 归筛选框；应用的复选框上 Enter 进入 ScreenMemo", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const onDone = vi.fn();
    const container = await mount(onDone);
    await toPermissionStep(container);
    flushSync(() => primary(container).click());
    await settle();
    expect(stepTitle(container)).toBe("哪些画面可以被记录");

    const filter = container.querySelectorAll("input").find((i) => i.getAttribute("placeholder") === "筛选应用…")!;
    press(filter, "Enter");
    press(filter, "ArrowLeft");
    press(filter, "Escape");
    await settle();
    expect(stepTitle(container), "文本框里的按键不翻页").toBe("哪些画面可以被记录");
    expect(onDone).not.toHaveBeenCalled();

    const appBox = container.querySelectorAll("input").find((i) => (i.getAttribute("aria-label") ?? "").startsWith("记录 "))!;
    expect(appBox, "演示应用的复选框").toBeTruthy();
    press(appBox, "Enter");
    await settle();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(cmds("set_open_at_login")).toEqual([{ cmd: "set_open_at_login", args: { enabled: true } }]);
  });

  it("焦点在主按钮上按 Enter：按钮自己处理（原生 click），不会连跳两步", async () => {
    backend.settings = { openAtLogin: true, openAtLoginAck: false };
    const container = await mount(vi.fn());
    await toPermissionStep(container);
    press(primary(container), "Enter");
    await settle();
    expect(stepTitle(container), "只派发了 keydown、没有 click：原地不动").toBe("无需额外权限");
  });
});
