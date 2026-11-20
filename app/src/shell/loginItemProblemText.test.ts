/**
 * loginItemProblemText / loginItemReasonText：主进程的稳定原因代码（desktop/login-item.ts LOGIN_ITEM_REASON）翻成人话，
 * 中英文都有；系统给的原始错误信息原样显示。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
vi.mock("../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));

const { loginItemProblemText, loginItemReasonText } = await import("./LoginItemSync");
const { setLangPref } = await import("../i18n");
const { LOGIN_ITEM_REASON } = await import("../../desktop/login-item");

const error = (reason?: string) => ({ supported: true, registered: false, approvedBySystem: null, status: "error" as const, ...(reason === undefined ? {} : { reason }) });
const notFound = (reason?: string) => ({ ...error(reason), status: "not-found" as const });

afterEach(() => setLangPref("zh"));

describe("登录项失败原因代码的翻译", () => {
  it.each([
    [LOGIN_ITEM_REASON.notVisibleAfterRegister, "写入了开机启动，但系统里找不到它（可能被安全软件或策略拦截）",
      "Sign-in launch was written but the system doesn't show it (it may have been blocked by security software or policy)"],
    [LOGIN_ITEM_REASON.notFoundAfterRegister, "系统找不到 ScreenMemo 的登录项（安装包可能不完整），请重新安装 ScreenMemo。",
      "macOS couldn't find ScreenMemo's login item (the app bundle may be incomplete). Reinstall ScreenMemo."],
    [LOGIN_ITEM_REASON.registerFailed, "系统没有接受 ScreenMemo 的登录项。如果 ScreenMemo 不是从「应用程序」文件夹打开的，请把它移到那里，重新打开后再试。",
      "macOS didn't accept ScreenMemo's login item. If ScreenMemo isn't running from the Applications folder, move it there, reopen it, and try again."],
    [LOGIN_ITEM_REASON.noSystemSettings, "这个系统没有登录项设置", "This system has no login item settings"],
  ])("%s → 中英文说明", (code, zh, en) => {
    setLangPref("zh");
    expect(loginItemReasonText(code)).toBe(zh);
    expect(loginItemProblemText(error(code), false)).toBe(`没能设置开机启动：${zh}`);
    setLangPref("en");
    expect(loginItemReasonText(code)).toBe(en);
    expect(loginItemProblemText(error(code), true)).toBe(`Couldn't set up sign-in launch: ${en}`);
  });

  it("注册后 SMAppService 仍报 not-found：not-found 状态带代码也翻译", () => {
    expect(loginItemProblemText(notFound(LOGIN_ITEM_REASON.notFoundAfterRegister), true))
      .toBe("没能设置开机启动：系统找不到 ScreenMemo 的登录项（安装包可能不完整），请重新安装 ScreenMemo。");
  });

  it.each(["拒绝访问", "EACCES: permission denied", "not-visible", "toString", "__proto__"])("不认识的原因 %s 原样显示", (reason) => {
    expect(loginItemReasonText(reason)).toBe(reason);
    expect(loginItemProblemText(error(reason), false)).toBe(`没能设置开机启动：${reason}`);
    setLangPref("en");
    expect(loginItemProblemText(error(reason), false)).toBe(`Couldn't set up sign-in launch: ${reason}`);
  });

  it("没有原因：error 显示「未知错误」，not-found 显示重新安装的说明", () => {
    expect(loginItemReasonText(undefined)).toBeNull();
    expect(loginItemReasonText("  ")).toBeNull();
    expect(loginItemProblemText(error(), false)).toBe("没能设置开机启动：未知错误");
    expect(loginItemProblemText(notFound(), true)).toBe("没能设置开机启动：找不到 ScreenMemo 的登录项，请重新安装 ScreenMemo。");
  });
});
