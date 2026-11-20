import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./shared/db.js", () => ({ openDatabase: () => ({ prepare: () => ({ get: () => ({ count: 0 }) }), close() {} }) }));
// 临时数据目录（不碰真实的 %APPDATA%）
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("./shared/paths.js", () => ({ dataDir: () => tmp.dir }));

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureLoginItem, engineStopsOnQuit, settingsCommands, type LoginItemProvider } from "./settings.js";
import type { LoginItemState } from "./login-item.js";

const config = () => JSON.parse(readFileSync(join(tmp.dir, "config.json"), "utf8"));
const base = { captureIntervalMs: 5000, phashThreshold: 12, autoStart: true };
/** 没注入登录项实现时（单元测试、非主进程）的状态 */
const unsupported: LoginItemState = { supported: false, registered: false, approvedBySystem: null, status: "unsupported" };
const loginDefaults = { openAtLogin: true, openAtLoginAck: false, loginItem: unsupported };

describe("关闭 ScreenMemo 时停止录制（stop_on_quit）", () => {
  beforeEach(() => { tmp.dir = mkdtempSync(join(tmpdir(), "sm-engine-")); });
  afterEach(() => { rmSync(tmp.dir, { recursive: true, force: true }); });

  it("没有配置文件时缺省开启", () => {
    expect(engineStopsOnQuit()).toBe(true);
    expect(settingsCommands.engine_settings({}).stopOnQuit).toBe(true);
  });

  it("非布尔的脏值按缺省处理", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ stop_on_quit: "no" }));
    expect(engineStopsOnQuit()).toBe(true);
  });

  it("保存后读回：关闭、再打开", () => {
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    expect(config().stop_on_quit).toBe(false);
    expect(engineStopsOnQuit()).toBe(false);
    expect(settingsCommands.engine_settings({})).toEqual({ ...base, stopOnQuit: false, ...loginDefaults });
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: true } });
    expect(config().stop_on_quit).toBe(true);
    expect(engineStopsOnQuit()).toBe(true);
  });

  it("旧界面传来的对象没有这个字段：保留已存的值，不删键", () => {
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    settingsCommands.save_engine_settings({ settings: { ...base, autoStart: false } });
    expect(config()).toMatchObject({ stop_on_quit: false, auto_start: false });
    expect(engineStopsOnQuit()).toBe(false);
  });

  it("保存不会动其他配置项", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ excluded_apps: ["a.exe"], ocr_model: "mobile" }));
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: false } });
    expect(config()).toMatchObject({ excluded_apps: ["a.exe"], ocr_model: "mobile", stop_on_quit: false });
  });

  it("保存引擎设置不动登录时后台录制的键", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ open_at_login: false, open_at_login_ack: true }));
    settingsCommands.save_engine_settings({ settings: { ...base, stopOnQuit: true } });
    expect(config()).toMatchObject({ open_at_login: false, open_at_login_ack: true });
  });
});

/** 假的登录项实现：记下 sync 收到的 desired */
function fakeLoginItem(state: LoginItemState = { supported: true, registered: true, approvedBySystem: true, status: "ok" }) {
  const calls = { state: 0, sync: [] as boolean[], open: 0 };
  const provider: LoginItemProvider = {
    state: () => { calls.state += 1; return state; },
    sync: (desired) => { calls.sync.push(desired); return { ...state, registered: desired, status: desired ? state.status : "off" }; },
    openSystemSettings: () => { calls.open += 1; },
  };
  return { provider, calls };
}

describe("登录时后台录制（open_at_login）", () => {
  beforeEach(() => { tmp.dir = mkdtempSync(join(tmpdir(), "sm-engine-")); });
  afterEach(() => {
    configureLoginItem(null);
    rmSync(tmp.dir, { recursive: true, force: true });
  });

  it("缺省：openAtLogin 生效值为开，但还没 ack；没注入登录项实现时报告 unsupported", () => {
    expect(settingsCommands.engine_settings({})).toEqual({ ...base, stopOnQuit: true, ...loginDefaults });
  });

  it("非布尔的脏值按缺省开处理；ack 只认 true", () => {
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ open_at_login: "no", open_at_login_ack: "yes" }));
    expect(settingsCommands.engine_settings({})).toMatchObject({ openAtLogin: true, openAtLoginAck: false });
  });

  it("engine_settings 带上系统里登录项的状态（只读，不对齐）", () => {
    const { provider, calls } = fakeLoginItem({ supported: true, registered: true, approvedBySystem: false, status: "disabled-by-system" });
    configureLoginItem(provider);
    expect(settingsCommands.engine_settings({}).loginItem).toEqual({ supported: true, registered: true, approvedBySystem: false, status: "disabled-by-system" });
    expect(calls.sync).toEqual([]);
  });

  it("set_open_at_login(true)：写开 + ack，stop_on_quit 一起变成 false，并马上注册", () => {
    const { provider, calls } = fakeLoginItem();
    configureLoginItem(provider);
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ stop_on_quit: true, excluded_apps: ["a.exe"] }));
    const result = settingsCommands.set_open_at_login({ enabled: true });
    expect(config()).toMatchObject({ open_at_login: true, open_at_login_ack: true, stop_on_quit: false, excluded_apps: ["a.exe"] });
    expect(engineStopsOnQuit()).toBe(false);
    expect(calls.sync).toEqual([true]);
    expect(result).toMatchObject({ openAtLogin: true, openAtLoginAck: true, stopOnQuit: false, loginItem: { registered: true, status: "ok" } });
  });

  it("set_open_at_login(false)：写关 + ack，不动 stop_on_quit，并注销", () => {
    const { provider, calls } = fakeLoginItem();
    configureLoginItem(provider);
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify({ stop_on_quit: false }));
    const result = settingsCommands.set_open_at_login({ enabled: false });
    expect(config()).toEqual({ stop_on_quit: false, open_at_login: false, open_at_login_ack: true });
    expect(calls.sync).toEqual([false]);
    expect(result).toMatchObject({ openAtLogin: false, openAtLoginAck: true, stopOnQuit: false, loginItem: { status: "off" } });
  });

  it("set_open_at_login 参数不是布尔值：报错，配置不变", () => {
    expect(() => settingsCommands.set_open_at_login({ enabled: "true" })).toThrow("enabled");
    expect(existsSync(join(tmp.dir, "config.json"))).toBe(false);
  });

  it("注册失败：设置照样保存，loginItem 带上失败原因", () => {
    configureLoginItem({
      state: () => ({ supported: true, registered: false, approvedBySystem: null, status: "off" }),
      sync: () => { throw new Error("拒绝访问"); },
      openSystemSettings: () => {},
    });
    const result = settingsCommands.set_open_at_login({ enabled: true });
    expect(config()).toMatchObject({ open_at_login: true, open_at_login_ack: true });
    expect(result.loginItem).toMatchObject({ status: "error", reason: "拒绝访问" });
  });

  it("sync_login_item：还没 ack 时不动系统里的注册，只报告状态", () => {
    const { provider, calls } = fakeLoginItem();
    configureLoginItem(provider);
    const result = settingsCommands.sync_login_item({});
    expect(calls.sync).toEqual([]);
    expect(calls.state).toBe(1);
    expect(result).toMatchObject({ openAtLogin: true, openAtLoginAck: false });
  });

  it.each([
    [{ open_at_login_ack: true }, true],
    [{ open_at_login: true, open_at_login_ack: true }, true],
    [{ open_at_login: false, open_at_login_ack: true }, false],
  ])("sync_login_item：已 ack 时按 open_at_login 的生效值对齐（%j → %s）", (stored, desired) => {
    const { provider, calls } = fakeLoginItem();
    configureLoginItem(provider);
    writeFileSync(join(tmp.dir, "config.json"), JSON.stringify(stored));
    const result = settingsCommands.sync_login_item({});
    expect(calls.sync).toEqual([desired]);
    expect(result).toMatchObject({ openAtLogin: desired, openAtLoginAck: true });
    // 对齐不改用户的设置
    expect(config()).toEqual(stored);
  });

  it("open_login_item_settings：交给登录项实现；没有实现时报错", async () => {
    await expect(settingsCommands.open_login_item_settings({})).rejects.toThrow();
    const { provider, calls } = fakeLoginItem();
    configureLoginItem(provider);
    await settingsCommands.open_login_item_settings({});
    expect(calls.open).toBe(1);
  });

  it("save_ui_lang：只收 zh / en，写进 config.ui_lang", () => {
    settingsCommands.save_ui_lang({ lang: "en" });
    expect(config().ui_lang).toBe("en");
    settingsCommands.save_ui_lang({ lang: "zh" });
    expect(config().ui_lang).toBe("zh");
    expect(() => settingsCommands.save_ui_lang({ lang: "fr" })).toThrow();
    expect(config().ui_lang).toBe("zh");
  });
});
