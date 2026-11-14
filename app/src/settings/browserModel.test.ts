import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_SETTINGS,
  browserAlert,
  browserAlertSnapshot,
  browserFamily,
  clearArgs,
  coerceBrowserSettings,
  coerceIntegrationStatus,
  coerceNormalize,
  coerceStats,
  coveredBy,
  decodePunycodeLabel,
  deletedCount,
  errorText,
  extensionOutdated,
  isMissingCommand,
  latestSource,
  listedBrowsers,
  recentDayKeys,
  recentDomains,
  restoreAt,
  sameJson,
  setBrowserAlert,
  setupProgress,
  sourceLive,
  startOfLocalDay,
  subscribeBrowserAlert,
  toUnicodeDomain,
  unprotectedBrowsers,
  visibleSources,
  type SourceInfo,
} from "./browserModel";

const NOW = new Date(2026, 10, 14, 15, 30, 0).getTime();
const MIN = 60_000;

const source = (patch: Partial<SourceInfo> = {}): SourceInfo => ({
  source: "6f0c-1",
  browser: "chrome",
  browserVersion: "157.0",
  extensionVersion: "0.2.0",
  incognitoAllowed: true,
  lastReceivedAt: NOW - 2 * MIN,
  lastKind: "checkpoint",
  rows: 10,
  connected: true,
  live: null,
  outdated: null,
  paused: false,
  reason: null,
  error: null,
  ...patch,
});

describe("coerceBrowserSettings", () => {
  it("fills missing fields with defaults and de-duplicates domains", () => {
    expect(coerceBrowserSettings(undefined)).toEqual(DEFAULT_BROWSER_SETTINGS);
    expect(DEFAULT_BROWSER_SETTINGS).toMatchObject({ enabled: true, skipIncognito: true, recordSearch: true, recordDownloads: false, urlDetail: "full" });
    expect(DEFAULT_BROWSER_SETTINGS.excludedDomains).toEqual([]);
    const s = coerceBrowserSettings({ enabled: false, excludedDomains: ["a.example", "a.example", 7, " ", "b.example"], urlDetail: "path" });
    expect(s.enabled).toBe(false);
    expect(s.excludedDomains).toEqual(["a.example", "b.example"]);
    expect(s.urlDetail).toBe("full");
  });

  it("uses the given fallback (current values) for fields a partial reply leaves out", () => {
    const current = { ...DEFAULT_BROWSER_SETTINGS, recordDownloads: true, excludedDomains: ["x.example"] };
    expect(coerceBrowserSettings({ urlDetail: "domain" }, current)).toEqual({ ...current, urlDetail: "domain" });
  });
});

describe("integration status", () => {
  it("parses rows defensively, keeps known browsers only and orders them", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "edge", installed: true, registered: true, manifestOk: true, sources: [{ source: "s1", browser: "edge" }], state: "connected" },
        { id: "firefox", installed: true },
        { id: "chrome", installed: true, registered: false, sources: "nope", state: "weird" },
        { id: "chrome", installed: false },
      ],
      guard: { failed: true, error: "SQLITE_BUSY" },
      devMode: true,
    });
    expect(st?.browsers.map((b) => b.id)).toEqual(["chrome", "edge"]);
    expect(st?.browsers[0]).toMatchObject({ state: "not_set_up", sources: [] });
    expect(st?.browsers[1].sources[0]).toMatchObject({ source: "s1", incognitoAllowed: null, lastReceivedAt: null });
    expect(st?.guard).toMatchObject({ failed: true, error: "SQLITE_BUSY" });
    expect(st?.devMode).toBe(true);
    expect(st?.extensionDir).toBeNull();
    expect(coerceIntegrationStatus(null)).toBeNull();
    expect(coerceIntegrationStatus({})).toBeNull();
  });

  it("hides anonymous and brandless sources", () => {
    const list = [source(), source({ source: "anon-1" }), source({ source: "x", browser: null })];
    expect(visibleSources(list).map((s) => s.source)).toEqual(["6f0c-1"]);
  });

  it("is live only within ~7 minutes of the last received row and not after a disconnect", () => {
    expect(sourceLive(source(), NOW)).toBe(true);
    expect(sourceLive(source({ lastReceivedAt: NOW - 8 * MIN }), NOW)).toBe(false);
    expect(sourceLive(source({ lastKind: "disconnect" }), NOW)).toBe(false);
    expect(sourceLive(source({ lastReceivedAt: null }), NOW)).toBe(false);
  });

  it("without the main process's outdated flag, falls back to a live source not reporting incognito access", () => {
    expect(extensionOutdated(source({ incognitoAllowed: null }), NOW)).toBe(true);
    expect(extensionOutdated(source({ incognitoAllowed: false }), NOW)).toBe(false);
    expect(extensionOutdated(source({ incognitoAllowed: null, lastKind: "disconnect" }), NOW)).toBe(false);
    // the fallback stays as narrow as before: a paused session with no incognito field is not flagged
    expect(extensionOutdated(source({ incognitoAllowed: null, lastKind: "disconnect", paused: true }), NOW)).toBe(false);
  });

  it("prefers the main process's outdated flag over the incognito heuristic", () => {
    // the flag wins in both directions
    expect(extensionOutdated(source({ outdated: true, incognitoAllowed: true }), NOW)).toBe(true);
    expect(extensionOutdated(source({ outdated: false, incognitoAllowed: null }), NOW)).toBe(false);
    // only for sources that are connected now: live by the last row, live per the main process, or paused
    const quiet = { lastReceivedAt: NOW - 30 * MIN, lastKind: "disconnect" };
    expect(extensionOutdated(source({ outdated: true, ...quiet }), NOW)).toBe(false);
    expect(extensionOutdated(source({ outdated: true, ...quiet, live: true }), NOW)).toBe(true);
    expect(extensionOutdated(source({ outdated: true, ...quiet, paused: true }), NOW)).toBe(true);
    expect(extensionOutdated(source({ outdated: true, ...quiet, live: false, paused: false }), NOW)).toBe(false);
  });

  it("reads outdated / live from the status reply only when they are booleans", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        {
          id: "chrome",
          registered: true,
          sources: [
            { source: "a", browser: "chrome", outdated: true, live: false },
            { source: "b", browser: "chrome", outdated: "yes", live: 1 },
            { source: "c", browser: "chrome" },
          ],
        },
      ],
      extensionDir: "D:\\src\\app\\browser-extension",
    });
    expect(st?.browsers[0].sources.map((s) => [s.outdated, s.live])).toEqual([
      [true, false],
      [null, null],
      [null, null],
    ]);
    expect(st?.extensionDir).toBe("D:\\src\\app\\browser-extension");
  });

  it("picks the most recent source", () => {
    const a = source({ source: "a", lastReceivedAt: NOW - 10 * MIN });
    const b = source({ source: "b", lastReceivedAt: NOW - MIN });
    expect(latestSource([a, b])?.source).toBe("b");
    expect(latestSource([])).toBeNull();
  });

  it("derives setup progress and which browsers to list", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: true, registered: true, manifestOk: false, sources: [], state: "not_set_up" },
        { id: "edge", installed: true, registered: true, manifestOk: true, sources: [source({ browser: "edge" })], state: "connected" },
        { id: "brave", installed: false, registered: false, sources: [], state: "not_set_up" },
      ],
    });
    expect(setupProgress(st)).toEqual({ registered: false, broken: true, seen: true, connected: true });
    expect(listedBrowsers(st).map((b) => b.id)).toEqual(["chrome", "edge"]);
    expect(setupProgress(null)).toEqual({ registered: false, broken: false, seen: false, connected: false });
  });
});

describe("site exclusion promise (#22)", () => {
  const status = coerceIntegrationStatus({
    browsers: [
      { id: "chrome", installed: true, registered: true, manifestOk: true, sources: [source()], state: "connected" },
      { id: "edge", installed: true, registered: true, manifestOk: true, sources: [source({ browser: "edge", lastReceivedAt: NOW - 3600_000 })], state: "disconnected" },
    ],
    guard: { failed: false },
  });

  it("maps foreground app ids to browser families on Windows and macOS", () => {
    expect(browserFamily("msedge.exe")).toBe("edge");
    expect(browserFamily("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")).toBe("chrome");
    expect(browserFamily("com.brave.Browser")).toBe("brave");
    expect(browserFamily("code.exe")).toBeNull();
  });

  it("lists recently used browsers without a live session, unsupported ones included", () => {
    const apps = [
      { appId: "chrome.exe", lastCapturedAt: NOW - MIN },
      { appId: "msedge.exe", lastCapturedAt: NOW - 3 * 3600_000 },
      { appId: "firefox.exe", lastCapturedAt: NOW - 5 * 3600_000 },
      { appId: "brave.exe", lastCapturedAt: NOW - 30 * 24 * 3600_000 },
      { appId: "code.exe", lastCapturedAt: NOW },
    ];
    expect(unprotectedBrowsers(status, apps, NOW)).toEqual([
      { family: "edge", supported: true },
      { family: "firefox", supported: false },
    ]);
  });

  it("treats an unbranded Chromium session as covering any Chromium-family browser", () => {
    const st = coerceIntegrationStatus({
      browsers: [{ id: "chromium", installed: true, registered: true, manifestOk: true, sources: [source({ browser: "chromium" })], state: "connected" }],
    });
    expect(unprotectedBrowsers(st, [{ appId: "vivaldi.exe", lastCapturedAt: NOW }], NOW)).toEqual([]);
  });

  it("counts a paused session as protected (nothing is captured then)", () => {
    const st = coerceIntegrationStatus({
      browsers: [{ id: "edge", installed: true, registered: true, manifestOk: true, sources: [source({ browser: "edge", lastReceivedAt: NOW - 3600_000, paused: true })], state: "paused" }],
    });
    expect(unprotectedBrowsers(st, [{ appId: "msedge.exe", lastCapturedAt: NOW }], NOW)).toEqual([]);
  });

  it("raises the nav alert only when exclusions exist and the promise is broken", () => {
    const on = { ...DEFAULT_BROWSER_SETTINGS, excludedDomains: ["bank.example"] };
    const failed = { failed: true, error: null, lastEventAt: null, live: null, updatedAt: null };
    expect(browserAlert(on, null, [])).toBe(false);
    expect(browserAlert(on, failed, [])).toBe(true);
    expect(browserAlert(on, null, [{ family: "edge", supported: true }])).toBe(true);
    expect(browserAlert(DEFAULT_BROWSER_SETTINGS, failed, [])).toBe(false);
    expect(browserAlert({ ...on, enabled: false }, failed, [])).toBe(false);
    expect(browserAlert(null, failed, [])).toBe(false);
  });

  it("notifies alert subscribers only on change", () => {
    let calls = 0;
    const off = subscribeBrowserAlert(() => calls++);
    setBrowserAlert(true);
    setBrowserAlert(true);
    expect(browserAlertSnapshot()).toBe(true);
    setBrowserAlert(false);
    expect(calls).toBe(2);
    off();
    setBrowserAlert(true);
    expect(calls).toBe(2);
    setBrowserAlert(false);
  });
});

describe("clearing records (#30)", () => {
  it("builds the delete arguments for each range", () => {
    expect(clearArgs("all", NOW)).toEqual({ all: true });
    expect(clearArgs("hour", NOW)).toEqual({ from: NOW - 3600_000, to: NOW + MIN });
    expect(clearArgs("today", NOW)).toEqual({ from: startOfLocalDay(NOW), to: NOW + MIN });
    expect(clearArgs("week", NOW)).toEqual({ from: NOW - 7 * 24 * 3600_000, to: NOW + MIN });
    expect(new Date(startOfLocalDay(NOW)).getHours()).toBe(0);
  });

  it("parses stats and delete replies", () => {
    expect(coerceStats({ count: 12, earliest: 5, latest: 9 })).toEqual({ count: 12, earliest: 5, latest: 9 });
    expect(coerceStats({ count: 0 })).toEqual({ count: 0, earliest: null, latest: null });
    expect(coerceStats({})).toBeNull();
    expect(deletedCount({ deleted: 3 })).toBe(3);
    expect(deletedCount(undefined)).toBeNull();
  });
});

describe("excluded sites editor (#21)", () => {
  it("parses normalize_domain_rule replies", () => {
    expect(coerceNormalize({ ok: true, domain: "xn--fsqu00a.xn--0zwm56d", display: "例子.测试" })).toEqual({
      ok: true,
      domain: "xn--fsqu00a.xn--0zwm56d",
      display: "例子.测试",
    });
    // 没给 display 时自己转
    expect(coerceNormalize({ ok: true, domain: "xn--fsqu00a.xn--0zwm56d" })).toMatchObject({ display: "例子.测试" });
    expect(coerceNormalize({ ok: false, error: "不是网站" })).toEqual({ ok: false, error: "不是网站" });
    expect(coerceNormalize({ ok: true })).toBeNull();
  });

  it("detects rules already covered by the list (same or subdomain)", () => {
    expect(coveredBy("mail.bank.example", ["bank.example"])).toBe("bank.example");
    expect(coveredBy("bank.example", ["bank.example"])).toBe("bank.example");
    expect(coveredBy("notbank.example", ["bank.example"])).toBeNull();
  });

  it("restores a removed rule at its old position", () => {
    expect(restoreAt(["a", "c"], "b", 1)).toEqual(["a", "b", "c"]);
    expect(restoreAt(["a"], "b", 9)).toEqual(["a", "b"]);
    expect(restoreAt(["a", "b"], "b", 0)).toEqual(["a", "b"]);
  });

  it("collects recently visited sites from segment web entries, skipping excluded ones", () => {
    const rows = [
      {
        titles: [
          { appId: "chrome.exe", title: "Video", frames: 9, url: "https://www.bilibili.com/video/1", domain: "bilibili.com" },
          { appId: "chrome.exe", title: "Inbox", frames: 4, url: "https://mail.bank.example/", domain: "mail.bank.example" },
          { appId: "code.exe", title: "main.ts", frames: 30 },
        ],
      },
      { titles: [{ appId: "msedge.exe", title: "例子", frames: 2, url: "https://xn--fsqu00a.xn--0zwm56d/", domain: "例子.测试" }] },
      { titles: [{ appId: "chrome.exe", title: "More", frames: 3, url: "https://bilibili.com/x", domain: "Bilibili.com" }] },
      {},
    ];
    expect(recentDomains(rows, ["bank.example"])).toEqual([
      { domain: "bilibili.com", frames: 12 },
      { domain: "例子.测试", frames: 2 },
    ]);
    expect(recentDomains(rows, [], 1)).toHaveLength(1);
  });

  it("lists calendar days backwards", () => {
    expect(recentDayKeys(NOW, 3)).toEqual(["2026-11-14", "2026-11-13", "2026-11-12"]);
    expect(recentDayKeys(new Date(2026, 2, 1, 12).getTime(), 2)).toEqual(["2026-03-01", "2026-02-28"]);
  });
});

describe("punycode display", () => {
  it("decodes IDN labels to Unicode", () => {
    expect(toUnicodeDomain("xn--fsqu00a.xn--0zwm56d")).toBe("例子.测试");
    expect(toUnicodeDomain("xn--mnchen-3ya.de")).toBe("münchen.de");
    expect(toUnicodeDomain("xn--bcher-kva.example")).toBe("bücher.example");
    expect(toUnicodeDomain("xn--80akhbyknj4f.xn--p1ai")).toBe("испытание.рф");
    expect(toUnicodeDomain("example.com")).toBe("example.com");
  });

  it("keeps labels it cannot decode", () => {
    expect(decodePunycodeLabel("a-!!")).toBeNull();
    expect(toUnicodeDomain("xn--a-!!.example")).toBe("xn--a-!!.example");
  });
});

describe("misc", () => {
  it("recognises a missing desktop command", () => {
    expect(isMissingCommand(new Error("Error invoking remote method 'screenmemo:invoke': Error: 未知桌面命令：browser_settings"))).toBe(true);
    expect(isMissingCommand(new Error("database is locked"))).toBe(false);
  });

  it("strips the Electron IPC prefix from error text", () => {
    expect(errorText(new Error("Error invoking remote method 'screenmemo:invoke': Error: 无法写入注册表"))).toBe("无法写入注册表");
    expect(errorText("plain")).toBe("plain");
  });

  it("compares poll results by value", () => {
    expect(sameJson({ a: [1] }, { a: [1] })).toBe(true);
    expect(sameJson({ a: [1] }, { a: [2] })).toBe(false);
  });
});
