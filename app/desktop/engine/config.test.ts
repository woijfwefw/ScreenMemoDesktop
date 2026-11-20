/**
 * 采集规则（config.json）：截图规则整份校验；浏览器策略单独读，截图字段写错时也跟着最新的排除清单走（和宿主一致）。
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureRules } from "./config.js";

let dir: string;
const write = (value: unknown) => writeFileSync(join(dir, "config.json"), typeof value === "string" ? value : JSON.stringify(value));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-rules-"));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("CaptureRules · 浏览器策略", () => {
  it("没有配置文件：默认开启接收、跳过无痕、不排除网站", () => {
    const rules = new CaptureRules(dir);
    expect(rules.refresh()).toBe(true);
    expect(rules.browserPolicy).toMatchObject({ enabled: true, skipIncognito: true, excludedDomains: [] });
  });

  it("截图字段写错：截图规则沿用上一份，排除的网站 / 无痕 / 总开关照样按新配置", () => {
    write({ capture_interval_ms: 3000, excluded_apps: ["a.exe"], excluded_domains: ["mail.example"] });
    const rules = new CaptureRules(dir);
    expect(rules.captureIntervalMs).toBe(3000);
    expect(rules.browserPolicy.excludedDomains).toEqual(["mail.example"]);

    write({
      capture_interval_ms: "fast",
      excluded_apps: ["a.exe", "b.exe"],
      excluded_domains: ["mail.example", "https://www.Bank.Example/login"],
      browser_skip_incognito: false,
    });
    expect(rules.refresh()).toBe(true);
    expect(rules.captureIntervalMs).toBe(3000);
    expect(rules.isExcluded("b.exe")).toBe(false);
    expect(rules.browserPolicy.excludedDomains).toEqual(["mail.example", "bank.example"]);
    expect(rules.browserPolicy.skipIncognito).toBe(false);

    write({ capture_interval_ms: -1, browser_extension_enabled: false, excluded_domains: ["mail.example"] });
    rules.refresh();
    expect(rules.browserPolicy.enabled).toBe(false);
    expect(rules.captureIntervalMs).toBe(3000);
  });

  it("启动时截图字段就不合法：不采集（loaded=false），但浏览器策略已按文件读", () => {
    write({ image_format: "bmp", excluded_domains: ["bank.example"] });
    const rules = new CaptureRules(dir);
    expect(rules.refresh()).toBe(false);
    expect(rules.browserPolicy.excludedDomains).toEqual(["bank.example"]);
  });

  it("写到一半的文件（不是 JSON）：两类规则都沿用上一份；同一份坏文件只警告一次", () => {
    write({ capture_interval_ms: 3000, excluded_domains: ["bank.example"] });
    const rules = new CaptureRules(dir);
    write('{"capture_interval_ms": 4000, "excluded_domains": [');
    expect(rules.refresh()).toBe(true);
    rules.refresh();
    rules.refresh();
    expect(rules.captureIntervalMs).toBe(3000);
    expect(rules.browserPolicy.excludedDomains).toEqual(["bank.example"]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("截图字段一直错着：每轮重读但只警告一次；改好后截图规则恢复更新", () => {
    write({ capture_interval_ms: 3000 });
    const rules = new CaptureRules(dir);
    write({ capture_interval_ms: "x", excluded_domains: ["bank.example"] });
    for (let i = 0; i < 5; i += 1) rules.refresh();
    expect(console.warn).toHaveBeenCalledTimes(1);
    write({ capture_interval_ms: 7000, excluded_domains: ["bank.example", "mail.example"] });
    rules.refresh();
    expect(rules.captureIntervalMs).toBe(7000);
    expect(rules.browserPolicy.excludedDomains).toEqual(["bank.example", "mail.example"]);
  });

  it("配置文件被删掉：回到默认（和宿主一样）", () => {
    write({ excluded_domains: ["bank.example"], browser_skip_incognito: false });
    const rules = new CaptureRules(dir);
    unlinkSync(join(dir, "config.json"));
    rules.refresh();
    expect(rules.browserPolicy).toMatchObject({ enabled: true, skipIncognito: true, excludedDomains: [] });
  });

  it("文件不是对象（如 null）：截图规则拒收，浏览器策略按默认（和宿主一致）", () => {
    write({ capture_interval_ms: 3000, excluded_domains: ["bank.example"] });
    const rules = new CaptureRules(dir);
    write("null");
    rules.refresh();
    expect(rules.captureIntervalMs).toBe(3000);
    expect(rules.browserPolicy.excludedDomains).toEqual([]);
  });
});

describe("CaptureRules · 内置排除", () => {
  it.each([
    "screenmemodesktop.exe", "ScreenMemoDesktop", "com.fqyw.screenmemo.desktop",
    // 原生助手：录制图标的菜单弹出时前台可能是它
    "screenmemo-native.exe", "ScreenMemo-Native.EXE", "screenmemo-native",
    "loginwindow",
  ])("%s 不截图，不用写进 excluded_apps", (appId) => {
    const rules = new CaptureRules(dir);
    rules.refresh();
    expect(rules.isExcluded(appId)).toBe(true);
  });

  it("别的应用、没有前台应用：照常截图", () => {
    const rules = new CaptureRules(dir);
    rules.refresh();
    expect(rules.isExcluded("screenmemo-native-helper.exe")).toBe(false);
    expect(rules.isExcluded("notepad.exe")).toBe(false);
    expect(rules.isExcluded(null)).toBe(false);
  });
});
