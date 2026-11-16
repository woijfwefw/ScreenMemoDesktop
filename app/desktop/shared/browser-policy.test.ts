import { describe, expect, it } from "vitest";
import { browserFamilyOf } from "./browser-align.js";
import {
  BROWSER_CONFIG_KEYS, browserAppExcluded, browserAppExclusion, browserConfigPatch, browserPauseReason, captureIntervalOf, heartbeatStaleAfterMs,
  readBrowserPolicy,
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

  it("excluded_apps：报出了品牌、这个品牌在本平台上的进程全被排除才停记（all）", () => {
    const config = { excluded_apps: ["chrome.exe", "code.exe"] };
    expect(browserAppExclusion(config, "chrome", "win32")).toBe("all");
    expect(browserAppExcluded(config, "chrome", "win32")).toBe(true);
    expect(browserAppExclusion(config, "edge", "win32")).toBe("none");
    expect(browserAppExclusion({ excluded_apps: ["C:\\Program Files\\Microsoft\\Edge\\Application\\MSEDGE.EXE"] }, "edge", "win32")).toBe("all");
    expect(browserAppExclusion({ excluded_apps: ["code.exe"] }, "chrome", "win32")).toBe("none");
    expect(browserAppExclusion({}, "chrome", "win32")).toBe("none");
    expect(browserAppExclusion({ excluded_apps: [7, null] }, "chrome", "win32")).toBe("none");
    // macOS 按 bundle id 比：exe 名不算；Chrome 正式版 / Beta / Canary 都报 chrome，全排除了才算
    expect(browserAppExclusion(config, "chrome", "darwin")).toBe("none");
    expect(browserAppExclusion({ excluded_apps: ["com.google.Chrome"] }, "chrome", "darwin")).toBe("some");
    expect(browserAppExclusion({ excluded_apps: ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary"] }, "chrome", "darwin")).toBe("all");
    // Windows 上的 bundle id 不算
    expect(browserAppExclusion({ excluded_apps: ["com.google.Chrome"] }, "chrome", "win32")).toBe("none");
  });

  it("excluded_apps：说不准扩展在不在被排除的进程里（some）——品牌认不出、没报品牌、同品牌只排除了一部分；认不出品牌的永远不停记", () => {
    // 认不出品牌（Arc、360、Thorium、以 chrome.exe 运行的 Ungoogled Chromium 都报 chromium）：任何 Chromium 系进程被排除都说不准
    for (const app of ["chromium.exe", "thorium.exe", "chrome.exe", "arc.exe", "360se.exe", "qqbrowser.exe", "sogouexplorer.exe", "msedge.exe"]) {
      expect(browserAppExclusion({ excluded_apps: [app] }, "chromium", "win32")).toBe("some");
      expect(browserAppExcluded({ excluded_apps: [app] }, "chromium", "win32")).toBe(false);
    }
    expect(browserAppExclusion({ excluded_apps: ["firefox.exe"] }, "chromium", "win32")).toBe("none");
    expect(browserAppExclusion({ excluded_apps: ["company.thebrowser.Browser"] }, "chromium", "darwin")).toBe("some");
    // 所有 Chromium 系进程都排除了也不算一定：认不出品牌的可能是表里没有的浏览器
    const everyChromium = ["chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe", "thorium.exe", "arc.exe", "360chrome.exe", "360se.exe", "qqbrowser.exe", "sogouexplorer.exe"];
    expect(browserAppExclusion({ excluded_apps: everyChromium }, "chromium", "win32")).toBe("some");
    // 没报品牌：可能是任何浏览器
    expect(browserAppExclusion({ excluded_apps: ["firefox.exe"] }, null, "win32")).toBe("some");
    expect(browserAppExclusion({ excluded_apps: ["code.exe"] }, null, "win32")).toBe("none");
    // Firefox 和它的分支都报 firefox：只排除其中一个说不准是哪个
    expect(browserAppExclusion({ excluded_apps: ["librewolf.exe"] }, "firefox", "win32")).toBe("some");
    expect(browserAppExclusion({ excluded_apps: ["firefox.exe"] }, "firefox", "win32")).toBe("some");
    expect(browserAppExclusion({ excluded_apps: ["firefox.exe", "waterfox.exe", "librewolf.exe", "floorp.exe", "zen.exe"] }, "firefox", "win32")).toBe("all");
  });

  it("名字和原型属性：「constructor.exe」不是浏览器", () => {
    expect(browserFamilyOf("constructor.exe")).toBeNull();
    expect(browserFamilyOf("toString")).toBeNull();
    expect(browserAppExclusion({ excluded_apps: ["constructor.exe"] }, "chrome", "win32")).toBe("none");
  });

  it("暂停原因：关闭 > 浏览器被排除 > 心跳过期；心跳在未来（时钟回拨）当作新鲜", () => {
    const base = { config: {}, policy: readBrowserPolicy({}), browser: "chrome", now: NOW, env: {}, platform: "win32" };
    expect(browserPauseReason({ ...base, heartbeatAt: NOW - 5000 })).toBeNull();
    expect(browserPauseReason({ ...base, heartbeatAt: NOW - 31_000 })).toBe("paused");
    expect(browserPauseReason({ ...base, heartbeatAt: null })).toBe("paused");
    expect(browserPauseReason({ ...base, heartbeatAt: NOW + 60_000 })).toBeNull();
    expect(browserPauseReason({ ...base, config: { capture_interval_ms: 20_000 }, heartbeatAt: NOW - 50_000 })).toBeNull();
    const excluded = { excluded_apps: ["chrome.exe"] };
    expect(browserPauseReason({ ...base, config: excluded, heartbeatAt: NOW })).toBe("app_excluded");
    expect(browserPauseReason({ ...base, config: excluded, policy: readBrowserPolicy({ browser_extension_enabled: false }), heartbeatAt: null })).toBe("disabled");
    // 认不出品牌的不按 app_excluded 停记（宿主改成只写守卫要用的行）
    expect(browserPauseReason({ ...base, browser: "chromium", config: { excluded_apps: ["chromium.exe"] }, heartbeatAt: NOW })).toBeNull();
  });
});
