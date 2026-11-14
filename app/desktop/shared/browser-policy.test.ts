import { describe, expect, it } from "vitest";
import {
  BROWSER_CONFIG_KEYS, browserAppExcluded, browserConfigPatch, browserPauseReason, captureIntervalOf, heartbeatStaleAfterMs, readBrowserPolicy,
} from "./browser-policy.js";

const NOW = new Date(2026, 10, 14, 12, 0, 0).getTime();

describe("readBrowserPolicy", () => {
  it("默认：接收扩展、跳过无痕、不排除、记搜索词、不记下载、完整网址", () => {
    expect(readBrowserPolicy({})).toEqual({
      enabled: true, skipIncognito: true, excludedDomains: [], recordSearch: true, recordDownloads: false, urlDetail: "full",
    });
    expect(readBrowserPolicy(null).enabled).toBe(true);
    expect(readBrowserPolicy([1, 2]).recordSearch).toBe(true);
  });

  it("写错的规则忽略并去重；类型不对的值按默认", () => {
    expect(readBrowserPolicy({
      excluded_domains: ["Bank.example", "*.bank.example", 7, "nope"],
      browser_skip_incognito: false,
      browser_extension_enabled: false,
      browser_record_search: false,
      browser_record_downloads: true,
      browser_url_detail: "domain",
    })).toEqual({ enabled: false, skipIncognito: false, excludedDomains: ["bank.example"], recordSearch: false, recordDownloads: true, urlDetail: "domain" });
    const odd = readBrowserPolicy({ browser_record_search: "no", browser_record_downloads: "yes", browser_url_detail: "path" });
    expect(odd).toMatchObject({ recordSearch: true, recordDownloads: false, urlDetail: "full" });
  });

  it("browserConfigPatch：只写给出的、类型对的字段，键名和 readBrowserPolicy 读的一致", () => {
    const patch = browserConfigPatch({ recordSearch: false, urlDetail: "domain", excludedDomains: ["https://www.Bank.example/x", "bad"], enabled: "x" as unknown as boolean });
    expect(patch).toEqual({ browser_record_search: false, browser_url_detail: "domain", excluded_domains: ["bank.example"] });
    expect(readBrowserPolicy(patch)).toMatchObject({ recordSearch: false, urlDetail: "domain", excludedDomains: ["bank.example"] });
    expect(Object.values(BROWSER_CONFIG_KEYS)).toContain("browser_record_downloads");
  });
});

describe("录制状态联动", () => {
  it("采集间隔和引擎取法一致：非负整数才算，缺省走环境变量 / 5 秒，最少 500 ms", () => {
    expect(captureIntervalOf({}, {})).toBe(5000);
    expect(captureIntervalOf({ capture_interval_ms: 20_000 }, {})).toBe(20_000);
    expect(captureIntervalOf({ capture_interval_ms: 100 }, {})).toBe(500);
    expect(captureIntervalOf({ capture_interval_ms: -1 }, { SM_CAPTURE_INTERVAL_MS: "8000" })).toBe(8000);
    expect(captureIntervalOf({ capture_interval_ms: "7000" }, {})).toBe(5000);
    expect(heartbeatStaleAfterMs(5000)).toBe(30_000);
    expect(heartbeatStaleAfterMs(20_000)).toBe(60_000);
  });

  it("excluded_apps 里有品牌完全一致的浏览器才算排除；认不出品牌（chromium）的只认排除了 chromium 这一种", () => {
    const config = { excluded_apps: ["chrome.exe", "code.exe"] };
    expect(browserAppExcluded(config, "chrome")).toBe(true);
    expect(browserAppExcluded(config, "edge")).toBe(false);
    // 排除 chrome.exe 不能让 Thorium 之类认不出品牌的停记（停了守卫就没有它的标签状态）
    expect(browserAppExcluded(config, "chromium")).toBe(false);
    expect(browserAppExcluded({ excluded_apps: ["msedge.exe", "arc.exe", "360se.exe"] }, "chromium")).toBe(false);
    expect(browserAppExcluded({ excluded_apps: ["chromium.exe"] }, "chromium")).toBe(true);
    expect(browserAppExcluded({ excluded_apps: ["thorium.exe"] }, "chromium")).toBe(true);
    expect(browserAppExcluded(config, null)).toBe(false);
    expect(browserAppExcluded({ excluded_apps: ["C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"] }, "edge")).toBe(true);
    expect(browserAppExcluded({ excluded_apps: ["code.exe"] }, "chrome")).toBe(false);
    expect(browserAppExcluded({}, "chrome")).toBe(false);
  });

  it("暂停原因：关闭 > 浏览器被排除 > 心跳过期；心跳在未来（时钟回拨）当作新鲜", () => {
    const base = { config: {}, policy: readBrowserPolicy({}), browser: "chrome", now: NOW, env: {} };
    expect(browserPauseReason({ ...base, heartbeatAt: NOW - 5000 })).toBeNull();
    expect(browserPauseReason({ ...base, heartbeatAt: NOW - 31_000 })).toBe("paused");
    expect(browserPauseReason({ ...base, heartbeatAt: null })).toBe("paused");
    expect(browserPauseReason({ ...base, heartbeatAt: NOW + 60_000 })).toBeNull();
    expect(browserPauseReason({ ...base, config: { capture_interval_ms: 20_000 }, heartbeatAt: NOW - 50_000 })).toBeNull();
    const excluded = { excluded_apps: ["chrome.exe"] };
    expect(browserPauseReason({ ...base, config: excluded, heartbeatAt: NOW })).toBe("app_excluded");
    expect(browserPauseReason({ ...base, config: excluded, policy: readBrowserPolicy({ browser_extension_enabled: false }), heartbeatAt: null })).toBe("disabled");
  });
});
