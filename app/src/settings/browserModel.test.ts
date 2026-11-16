import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_SETTINGS,
  actionErrors,
  alsoConnected,
  alsoDisconnected,
  browserAlert,
  browserAlertSnapshot,
  browserFamily,
  canConnect,
  canDisconnect,
  chromiumSourceMayRunIn,
  clearArgs,
  coerceBrowserSettings,
  coerceIntegrationStatus,
  coerceNormalize,
  coerceStats,
  coveredBy,
  decodePunycodeLabel,
  deletedCount,
  disconnectNoteKind,
  errorText,
  extensionHelpPlan,
  extensionOutdated,
  frameExclusionCount,
  guardOnlyKind,
  isMissingCommand,
  isOn,
  latestSource,
  listedBrowsers,
  otherBrowsers,
  otherRegistration,
  othersDisconnected,
  othersRegistered,
  recentDayKeys,
  recentDomains,
  restoreAt,
  revokedAmong,
  revokedInSettings,
  sameJson,
  setBrowserAlert,
  setupProgress,
  setupStepsView,
  skipNotice,
  SKIP_NOTICE_MS,
  sourceLive,
  startOfLocalDay,
  stepsOpenAfter,
  stillRecordingAfterRemoval,
  subscribeBrowserAlert,
  toUnicodeDomain,
  unprotectedBrowsers,
  unregisterThenClear,
  visibilityRefresher,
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
  guardOnly: false,
  error: null,
  skippedMessages: 0,
  skippedAt: null,
  revoked: false,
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

  it("does not list browsers that are only registered: one-click connect on Windows registers all four (#24)", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: true, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
        { id: "edge", installed: true, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
        { id: "brave", installed: false, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
        // not detected as installed (portable build) but the extension has reported in: listed
        { id: "chromium", installed: false, registered: true, manifestOk: true, sources: [source({ browser: "chromium" })], state: "connected" },
      ],
    });
    expect(listedBrowsers(st).map((b) => b.id)).toEqual(["chrome", "edge", "chromium"]);
  });
});

describe("disconnecting with Edge's registry fallback (#7 #10)", () => {
  // Windows one-click connect: all four keys are ours; Edge reads edge → chromium → chrome
  const oneClick = coerceIntegrationStatus({
    browsers: [
      { id: "chrome", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["chrome"], registration: { via: "chrome" }, manifestOk: true, sources: [] },
      { id: "edge", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["edge", "chromium", "chrome"], registration: { via: "edge" }, manifestOk: true, sources: [] },
      { id: "chromium", installed: false, registered: true, ownRegistration: true, unregisterKeys: ["chromium"], registration: { via: "chromium" }, manifestOk: true, sources: [] },
      { id: "brave", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["brave"], registration: { via: "brave" }, manifestOk: true, sources: [] },
    ],
  });

  it("carries ownRegistration, registration.via and unregisterKeys through", () => {
    const edge = oneClick!.browsers.find((b) => b.id === "edge")!;
    expect(edge).toMatchObject({ ownRegistration: true, via: "edge", unregisterKeys: ["edge", "chromium", "chrome"] });
    const viaChrome = coerceIntegrationStatus({
      browsers: [{ id: "edge", registered: true, ownRegistration: false, registration: { via: "chrome" }, unregisterKeys: ["chrome", "chrome", "opera"] }],
    })!.browsers[0];
    expect(viaChrome).toMatchObject({ ownRegistration: false, via: "chrome", unregisterKeys: ["chrome"] });
  });

  it("disconnecting Edge also disconnects the installed browsers whose keys it falls back to", () => {
    // Chromium isn't installed, so it isn't mentioned; Brave has its own key and is untouched
    expect(alsoDisconnected(oneClick, "edge")).toEqual(["chrome"]);
    // Edge still has its own key, so disconnecting Chrome leaves Edge connected
    expect(alsoDisconnected(oneClick, "chrome")).toEqual([]);
    expect(alsoDisconnected(oneClick, "brave")).toEqual([]);
  });

  it("an Edge row registered only through Chrome's key can be disconnected, and Chrome's confirm names Edge", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["chrome"], manifestOk: true },
        { id: "edge", installed: true, registered: true, ownRegistration: false, registration: { via: "chrome" }, unregisterKeys: ["chrome"], manifestOk: true },
      ],
    });
    const edge = st!.browsers.find((b) => b.id === "edge")!;
    expect(canDisconnect(edge)).toBe(true);
    expect(alsoDisconnected(st, "edge")).toEqual(["chrome"]);
    expect(alsoDisconnected(st, "chrome")).toEqual(["edge"]);
  });

  it("falls back to the old behaviour when the main process doesn't send the new fields", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: true, registered: true, manifestOk: true },
        { id: "edge", installed: true, registered: true, manifestOk: true },
        { id: "brave", installed: true, registered: false },
      ],
    });
    expect(st!.browsers.map((b) => [b.id, b.ownRegistration, b.via, b.unregisterKeys])).toEqual([
      ["chrome", true, null, ["chrome"]],
      ["edge", true, null, ["edge"]],
      ["brave", false, null, []],
    ]);
    expect(st!.browsers.map(canDisconnect)).toEqual([true, true, false]);
    expect(alsoDisconnected(st, "edge")).toEqual([]);
    expect(alsoDisconnected(st, "firefox" as never)).toEqual([]);
  });

  it("reads registry write failures that come back with the status instead of being thrown (#9)", () => {
    expect(
      actionErrors({
        browsers: [],
        errors: [
          { browser: "brave", error: "ERROR: Access is denied.\r\n" },
          { browser: "edge" },
          "nope",
          { browser: "chrome", error: "  multi\n line  " },
        ],
      }),
    ).toEqual([
      { browser: "brave", error: "ERROR: Access is denied." },
      { browser: "chrome", error: "multi line" },
    ]);
    expect(actionErrors({ browsers: [] })).toEqual([]);
    expect(actionErrors(null)).toEqual([]);
  });
});

describe("guard-only sources: recording only what screenshot protection needs (review S1)", () => {
  it("parses the main process's guard_only state and the source's guardOnly flag instead of falling back", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        {
          id: "chromium", installed: true, registered: true, manifestOk: true, state: "guard_only",
          sources: [{ source: "s1", browser: "chromium", live: true, paused: false, guardOnly: true }],
        },
        { id: "chrome", installed: true, registered: true, manifestOk: true, state: "connected", sources: [{ source: "s2", browser: "chrome", guardOnly: "yes" }] },
      ],
    });
    const chromium = st!.browsers.find((b) => b.id === "chromium")!;
    expect(chromium.state).toBe("guard_only");
    expect(chromium.sources[0].guardOnly).toBe(true);
    expect(st!.browsers.find((b) => b.id === "chrome")!.sources[0].guardOnly).toBe(false);
  });

  it("an Opera whose recording sources are all guard-only is not shown as connected, but a normal one wins", () => {
    const status = (sources: SourceInfo[]) => coerceIntegrationStatus({ browsers: [], otherSources: sources });
    const guarded = source({ source: "op-1", browser: "opera", live: true, guardOnly: true });
    expect(otherBrowsers(status([guarded]))[0].state).toBe("guard_only");
    expect(otherBrowsers(status([guarded, source({ source: "op-2", browser: "opera", live: true })]))[0].state).toBe("connected");
    // a paused source's guardOnly is false (the host isn't recording); still paused
    expect(otherBrowsers(status([source({ source: "op-1", browser: "opera", live: true, paused: true })]))[0].state).toBe("paused");
  });

  it("counts as on: protected from excluded sites, step 3 done, and still recording after its registration is removed", () => {
    expect(isOn("guard_only")).toBe(true);
    expect(stillRecordingAfterRemoval(false, "guard_only")).toBe(true);
    const st = coerceIntegrationStatus({
      browsers: [{ id: "chromium", installed: true, registered: true, manifestOk: true, state: "guard_only", sources: [source({ browser: "chromium", live: true, guardOnly: true })] }],
    });
    expect(setupProgress(st).connected).toBe(true);
    // the guard still blocks excluded sites in an unrecognised Chromium browser like Arc
    expect(unprotectedBrowsers(st, [{ appId: "arc.exe", lastCapturedAt: NOW - MIN }], NOW)).toEqual([]);
  });

  it("explains it by brand: an unrecognised Chromium browser vs. another edition of a known brand (shown as excluded)", () => {
    expect(guardOnlyKind("guard_only", "chromium")).toBe("unknown_brand");
    expect(guardOnlyKind("guard_only", "chrome")).toBe("same_brand");
    expect(guardOnlyKind("guard_only", "opera")).toBe("same_brand");
    expect(guardOnlyKind("connected", "chromium")).toBeNull();
    expect(guardOnlyKind("paused", "chrome")).toBeNull();
  });
});

describe("browsers outside the four rows: Opera, Vivaldi… (#17 #22)", () => {
  const status = coerceIntegrationStatus({
    browsers: [{ id: "chrome", installed: true, registered: true, manifestOk: true, sources: [], state: "not_set_up" }],
    otherSources: [
      source({ source: "op-1", browser: "opera", live: true, paused: false }),
      source({ source: "op-2", browser: "opera", live: false, lastReceivedAt: NOW - 3 * 24 * 3600_000 }),
      source({ source: "vi-1", browser: "vivaldi", live: false, lastKind: "disconnect" }),
      source({ source: "anon-9", browser: "opera", live: true }),
      source({ source: "x", browser: null, live: true }),
      source({ source: "c-1", browser: "chrome", live: true }),
    ],
  });

  it("keeps their sources (no anon- / brandless / known-browser ones) and groups them by brand", () => {
    expect(status!.otherSources.map((s) => s.source)).toEqual(["op-1", "op-2", "vi-1"]);
    expect(otherBrowsers(status).map((o) => [o.id, o.state, o.sources.length])).toEqual([
      ["opera", "connected", 2],
      ["vivaldi", "disconnected", 1],
    ]);
    expect(coerceIntegrationStatus({ browsers: [] })!.otherSources).toEqual([]);
  });

  it("a connected or paused Opera counts as protected; a disconnected Vivaldi does not", () => {
    const apps = [
      { appId: "opera.exe", lastCapturedAt: NOW - MIN },
      { appId: "vivaldi.exe", lastCapturedAt: NOW - 2 * MIN },
    ];
    // Vivaldi has connected before (its row says "Not connected"), so it's "not connected", not "not supported" (settings#5)
    expect(unprotectedBrowsers(status, apps, NOW)).toEqual([{ family: "vivaldi", supported: true }]);
    const paused = coerceIntegrationStatus({
      browsers: [],
      otherSources: [source({ source: "op-1", browser: "opera", live: true, paused: true, lastReceivedAt: NOW - 3600_000 })],
    });
    expect(otherBrowsers(paused)[0].state).toBe("paused");
    expect(unprotectedBrowsers(paused, apps.slice(0, 1), NOW)).toEqual([]);
  });

  it("an Opera-only setup counts as seen and connected for the setup steps", () => {
    expect(setupProgress(status)).toMatchObject({ seen: true, connected: true });
  });

  it("an Opera that connected before but is offline now is reported as not connected, a brand never seen as not supported (settings#5)", () => {
    const offline = coerceIntegrationStatus({
      browsers: [],
      otherSources: [source({ source: "op-1", browser: "opera", live: false, lastKind: "disconnect", lastReceivedAt: NOW - 3600_000 })],
    });
    expect(otherBrowsers(offline).map((o) => o.state)).toEqual(["disconnected"]);
    expect(
      unprotectedBrowsers(offline, [{ appId: "opera.exe", lastCapturedAt: NOW - MIN }, { appId: "firefox.exe", lastCapturedAt: NOW - MIN }], NOW),
    ).toEqual([
      { family: "opera", supported: true },
      { family: "firefox", supported: false },
    ]);
  });
});

describe("Opera / Vivaldi borrow Google Chrome's registration on Windows (settings#3 cross#4)", () => {
  const withOpera = (browsers: unknown[], otherVia: unknown = "chrome") =>
    coerceIntegrationStatus({
      browsers,
      otherVia,
      otherSources: [source({ source: "op-1", browser: "opera", live: true }), source({ source: "vi-1", browser: "vivaldi", live: false, lastKind: "disconnect" })],
    });
  const chrome = { id: "chrome", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["chrome"], manifestOk: true };
  const edge = { id: "edge", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["edge", "chromium", "chrome"], manifestOk: true };
  const brave = { id: "brave", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["brave"], manifestOk: true };

  it("reads otherVia only when it is one of the four browsers", () => {
    expect(withOpera([chrome])!.otherVia).toBe("chrome");
    expect(withOpera([chrome], "opera")!.otherVia).toBeNull();
    expect(coerceIntegrationStatus({ browsers: [] })!.otherVia).toBeNull();
    expect(otherRegistration(withOpera([chrome]))?.id).toBe("chrome");
    expect(otherRegistration(withOpera([chrome], null))).toBeNull();
  });

  it("disconnecting Chrome, or Edge with its fallback to Chrome's key, names the borrowing browsers in the confirmation", () => {
    const st = withOpera([chrome, edge, brave]);
    expect(othersDisconnected(st, "chrome")).toEqual(["opera", "vivaldi"]);
    expect(othersDisconnected(st, "edge")).toEqual(["opera", "vivaldi"]);
    expect(othersDisconnected(st, "brave")).toEqual([]);
    // Edge only deletes its own key when Chromium's key belongs to someone else: Chrome's key (and Opera) stay
    expect(othersDisconnected(withOpera([chrome, { ...edge, unregisterKeys: ["edge"] }]), "edge")).toEqual([]);
    // Chrome's key is already gone: nothing more to disconnect
    expect(othersDisconnected(withOpera([{ ...chrome, registered: false, ownRegistration: false, unregisterKeys: [] }, edge]), "edge")).toEqual([]);
    // unknown platform rule / old main process: don't claim anything
    expect(othersDisconnected(withOpera([chrome, edge], null), "chrome")).toEqual([]);
  });

  it("step 1 counts the registration Opera borrows when only Opera has connected", () => {
    // Chrome isn't installed and has no sources, so it isn't listed, but Opera connects through its key
    const st = withOpera([{ ...chrome, installed: false }]);
    expect(listedBrowsers(st)).toEqual([]);
    expect(setupProgress(st)).toMatchObject({ registered: true, broken: false });
    const removed = withOpera([{ ...chrome, installed: false, registered: false, ownRegistration: false, unregisterKeys: [] }]);
    expect(setupProgress(removed).registered).toBe(false);
  });
});

describe("Connect only rewrites one browser's registration: name the browsers that come back with it (S3)", () => {
  // Windows, after disconnecting Edge with its fallback: the Edge, Chromium and Chrome keys are gone, Brave's is left.
  // Writing Chrome's key back (Chrome row, or the Opera row borrowing it) also brings Edge back: it falls back to Chrome's key
  const afterEdge = (patch: { chrome?: object; edge?: object } = {}, otherVia: unknown = "chrome") =>
    coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: true, registered: false, ownRegistration: false, unregisterKeys: [], registerAlso: ["edge"], manifestOk: false, ...patch.chrome },
        { id: "edge", installed: true, registered: false, ownRegistration: false, unregisterKeys: [], registerAlso: [], manifestOk: false, ...patch.edge },
        { id: "chromium", installed: false, registered: false, ownRegistration: false, unregisterKeys: [], registerAlso: ["edge"], manifestOk: false },
        { id: "brave", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["brave"], registerAlso: [], manifestOk: true },
      ],
      otherVia,
      otherSources: [
        source({ source: "op-1", browser: "opera", live: false, lastKind: "disconnect", revoked: true }),
        source({ source: "vi-1", browser: "vivaldi", live: false, lastKind: "disconnect" }),
      ],
    });

  it("reads registerAlso defensively: known browsers only, no duplicates, never the row itself; missing → []", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", registerAlso: ["edge", "edge", "opera", "chrome"] },
        { id: "edge", registerAlso: "edge" },
        { id: "brave" },
      ],
    });
    expect(st!.browsers.map((b) => [b.id, b.registerAlso])).toEqual([
      ["chrome", ["edge"]],
      ["edge", []],
      ["brave", []],
    ]);
  });

  it("the Opera row's Connect (writes Chrome's key) names Edge and the other borrowing browsers, not Opera itself", () => {
    const st = afterEdge();
    expect(alsoConnected(st, "chrome", "opera")).toEqual(["edge", "vivaldi"]);
    expect(alsoConnected(st, "chrome", "vivaldi")).toEqual(["edge", "opera"]);
  });

  it("the Chrome row's Connect names Edge and the browsers borrowing Chrome's registration", () => {
    expect(alsoConnected(afterEdge(), "chrome")).toEqual(["edge", "opera", "vivaldi"]);
    // Edge's own Connect only writes Edge's key: nothing else comes back
    expect(alsoConnected(afterEdge(), "edge")).toEqual([]);
    expect(alsoConnected(afterEdge(), "brave")).toEqual([]);
  });

  it("names nothing when the target is already connected, and leaves out browsers the page doesn't list", () => {
    expect(alsoConnected(afterEdge({ chrome: { registered: true, ownRegistration: true, unregisterKeys: ["chrome"] } }), "chrome", "opera")).toEqual([]);
    // Edge not installed and never seen: not listed, not named
    expect(alsoConnected(afterEdge({ edge: { installed: false } }), "chrome", "opera")).toEqual(["vivaldi"]);
    // Chromium isn't listed either, but Edge (listed) comes back through Chromium's key
    expect(alsoConnected(afterEdge(), "chromium")).toEqual(["edge"]);
    // Opera etc. only follow the registration they borrow; unknown on macOS / Linux
    expect(alsoConnected(afterEdge({}, null), "chrome")).toEqual(["edge"]);
    expect(alsoConnected(null, "chrome")).toEqual([]);
  });

  it("warns when one of them was disconnected in settings; a first-time connect is just a note", () => {
    const revokedEdge = afterEdge({ edge: { sources: [source({ source: "e-1", browser: "edge", lastKind: "disconnect", revoked: true })], state: "not_set_up" } });
    expect(revokedAmong(revokedEdge, ["edge"])).toBe(true);
    // Opera's host quit because of the marker too
    expect(revokedAmong(afterEdge(), ["edge", "opera"])).toBe(true);
    // Vivaldi closed normally, Edge never connected: nothing the user turned off comes back
    expect(revokedAmong(afterEdge(), ["edge", "vivaldi"])).toBe(false);
    expect(revokedAmong(revokedEdge, [])).toBe(false);
    expect(revokedAmong(null, ["edge"])).toBe(false);
  });
});

describe("Opera / Vivaldi rows after Disconnect all on macOS / Linux (S3)", () => {
  // macOS / Linux: which registration Opera reads is unknown (otherVia null); Disconnect all removed every registration
  // and Opera's host quit with revoked: true
  const allRemoved = coerceIntegrationStatus({
    browsers: [
      { id: "chrome", installed: true, registered: false, sources: [], state: "not_set_up" },
      { id: "edge", installed: true, registered: false, sources: [], state: "not_set_up" },
    ],
    otherVia: null,
    otherSources: [source({ source: "op-1", browser: "opera", live: false, connected: false, lastKind: "disconnect", revoked: true })],
  });

  it("with no registration left the borrowing browsers aren't registered; any registration counts when the platform rule is unknown", () => {
    expect(othersRegistered(allRemoved)).toBe(false);
    const oneBack = coerceIntegrationStatus({
      browsers: [{ id: "chrome", installed: true, registered: true, manifestOk: true }, { id: "edge", installed: true, registered: false }],
      otherVia: null,
    });
    expect(othersRegistered(oneBack)).toBe(true);
    expect(othersRegistered(null)).toBe(false);
  });

  it("on Windows they follow Google Chrome's registration", () => {
    const st = (chromeRegistered: boolean) =>
      coerceIntegrationStatus({
        browsers: [{ id: "chrome", registered: chromeRegistered }, { id: "brave", registered: true }],
        otherVia: "chrome",
      });
    expect(othersRegistered(st(false))).toBe(false);
    expect(othersRegistered(st(true))).toBe(true);
  });

  it("the Opera row says it was disconnected, not that it reconnected", () => {
    const opera = otherBrowsers(allRemoved)[0];
    expect(opera.state).toBe("disconnected");
    expect(disconnectNoteKind(othersRegistered(allRemoved), opera.sources, opera.state)).toBe("disconnected");
    // an old host still recording after everything was removed is called out
    const stillLive = coerceIntegrationStatus({
      browsers: [{ id: "chrome", installed: true, registered: false }],
      otherSources: [source({ source: "op-1", browser: "opera", live: true })],
    });
    const live = otherBrowsers(stillLive)[0];
    expect(disconnectNoteKind(othersRegistered(stillLive), live.sources, live.state)).toBe("still_recording");
  });

  it("disconnectNoteKind covers the four rows' cases too", () => {
    const revoked = [source({ revoked: true, lastKind: "disconnect" })];
    expect(disconnectNoteKind(true, revoked, "not_set_up")).toBe("reconnected");
    expect(disconnectNoteKind(false, revoked, "not_set_up")).toBe("disconnected");
    expect(disconnectNoteKind(false, [source()], "connected")).toBe("still_recording");
    expect(disconnectNoteKind(true, [source()], "connected")).toBeNull();
    expect(disconnectNoteKind(false, [source({ lastKind: "disconnect" })], "disconnected")).toBeNull();
  });
});

describe("step 1 ignores registrations of hidden browsers (settings#6)", () => {
  it("after disconnecting Edge only the hidden, not installed Brave key is left: step 1 is not done", () => {
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chrome", installed: false, registered: false, sources: [], state: "not_set_up" },
        { id: "edge", installed: true, registered: false, sources: [source({ browser: "edge", lastKind: "disconnect", lastReceivedAt: NOW - 3600_000 })], state: "not_set_up" },
        { id: "chromium", installed: false, registered: false, sources: [], state: "not_set_up" },
        { id: "brave", installed: false, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
      ],
    });
    expect(listedBrowsers(st).map((b) => b.id)).toEqual(["edge"]);
    expect(setupProgress(st)).toMatchObject({ registered: false, broken: false, connected: false });
    // a damaged hidden registration doesn't flag "fix connection" either
    const damaged = coerceIntegrationStatus({
      browsers: [
        { id: "edge", installed: true, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
        { id: "brave", installed: false, registered: true, manifestOk: false, sources: [], state: "not_set_up" },
      ],
    });
    expect(setupProgress(damaged)).toMatchObject({ registered: true, broken: false });
  });
});

describe("Connect on a listed row that isn't installed (verify:S3)", () => {
  // Windows, one-click connect wrote all four keys; a Chromium-family browser the extension can't name reports "chromium"
  // and shows up in the Chromium row, though Chromium itself isn't installed. The user disconnected that row:
  // Chromium's key is gone, its host quit because of the marker, Chrome's key is still there
  const forkSource = source({ source: "ch-1", browser: "chromium", live: false, connected: false, lastKind: "disconnect", revoked: true });
  const st = coerceIntegrationStatus({
    browsers: [
      { id: "chrome", installed: true, registered: true, ownRegistration: true, unregisterKeys: ["chrome"], manifestOk: true, sources: [], state: "not_set_up" },
      { id: "chromium", installed: false, registered: false, ownRegistration: false, unregisterKeys: [], manifestOk: false, sources: [forkSource], state: "not_set_up" },
      { id: "brave", installed: false, registered: false, ownRegistration: false, unregisterKeys: [], manifestOk: false, sources: [], state: "not_set_up" },
    ],
    otherVia: "chrome",
  })!;
  const row = (id: string) => st.browsers.find((b) => b.id === id)!;

  it("offers Connect on the Chromium row, so it doesn't take Disconnect all to bring that browser back", () => {
    expect(listedBrowsers(st).map((b) => b.id)).toEqual(["chrome", "chromium"]);
    expect(canConnect(row("chromium"))).toBe(true);
    // step 1 counts Chrome's registration as done, so "Connect browsers" isn't offered there either
    expect(setupProgress(st).registered).toBe(true);
    // the row says it was disconnected in settings, not that it never connected
    expect(disconnectNoteKind(row("chromium").registered, row("chromium").sources, row("chromium").state)).toBe("disconnected");
  });

  it("still not on rows that are connected, or that the page doesn't list", () => {
    expect(canConnect(row("chrome"))).toBe(false);
    // not installed and never seen: not listed, nothing to connect
    expect(canConnect(row("brave"))).toBe(false);
    // installed but not registered: the usual Connect
    expect(canConnect({ ...row("brave"), installed: true })).toBe(true);
    // anon- and brandless sources aren't shown, so they don't make a row connectable
    expect(canConnect({ ...row("brave"), sources: [source({ source: "anon-1", browser: "brave" }), source({ source: "x-1", browser: null })] })).toBe(false);
  });
});

describe("Disconnect all with clearing: a failed clear isn't a failed disconnect (ui#6)", () => {
  const fake = (fail: Partial<Record<string, Error>>) => {
    const calls: [string, Record<string, unknown> | undefined][] = [];
    const call = async (command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      if (fail[command]) throw fail[command];
      return command === "browser_unregister" ? { browsers: [], errors: [] } : { deleted: 3 };
    };
    return { calls, call };
  };

  it("returns the new status and the clear error when only clearing fails", async () => {
    const error = new Error("database or disk is full");
    const { calls, call } = fake({ delete_browser_events: error });
    const out = await unregisterThenClear(call, {}, true);
    expect(out.raw).toEqual({ browsers: [], errors: [] });
    expect(out.clearFailure).toEqual({ error });
    expect(calls.map(([c]) => c)).toEqual(["browser_unregister", "delete_browser_events"]);
    expect(calls[1][1]).toEqual({ all: true });
  });

  it("clears after disconnecting, and doesn't clear when not asked", async () => {
    const both = fake({});
    expect(await unregisterThenClear(both.call, {}, true)).toEqual({ raw: { browsers: [], errors: [] }, clearFailure: null });
    expect(both.calls.map(([c]) => c)).toEqual(["browser_unregister", "delete_browser_events"]);
    const one = fake({});
    const args = { browsers: ["edge"], fallback: true };
    expect((await unregisterThenClear(one.call, args, false)).clearFailure).toBeNull();
    expect(one.calls).toEqual([["browser_unregister", args]]);
  });

  it("still throws when disconnecting itself fails, without clearing", async () => {
    const { calls, call } = fake({ browser_unregister: new Error("boom") });
    await expect(unregisterThenClear(call, {}, true)).rejects.toThrow("boom");
    expect(calls.map(([c]) => c)).toEqual(["browser_unregister"]);
  });
});

describe("after disconnecting (settings#1)", () => {
  it("flags a browser still recording after its registration was removed", () => {
    expect(stillRecordingAfterRemoval(false, "connected")).toBe(true);
    expect(stillRecordingAfterRemoval(false, "paused")).toBe(true);
    expect(stillRecordingAfterRemoval(true, "connected")).toBe(false);
    expect(stillRecordingAfterRemoval(false, "not_set_up")).toBe(false);
  });

  it("knows a browser was disconnected in settings until it connects again", () => {
    const st = coerceIntegrationStatus({ browsers: [{ id: "edge", sources: [{ source: "e-1", browser: "edge", revoked: true }, { source: "e-2", browser: "edge", revoked: "yes" }] }] });
    expect(st!.browsers[0].sources.map((s) => s.revoked)).toEqual([true, false]);
    expect(revokedInSettings(st!.browsers[0].sources, "not_set_up")).toBe(true);
    expect(revokedInSettings(st!.browsers[0].sources, "connected")).toBe(false);
    expect(revokedInSettings([source()], "disconnected")).toBe(false);
    // another profile connected and closed normally afterwards: that's the latest disconnect
    const later = [source({ source: "e-1", revoked: true, lastReceivedAt: NOW - 3600_000 }), source({ source: "e-2", lastKind: "disconnect", lastReceivedAt: NOW - 60_000 })];
    expect(revokedInSettings(later, "disconnected")).toBe(false);
    expect(revokedInSettings(later.slice(0, 1), "disconnected")).toBe(true);
  });
});

describe("skipped messages are a time-limited notice, not a lasting error (host#2)", () => {
  it("reads the counters and shows them only for a while", () => {
    const parsed = coerceIntegrationStatus({
      browsers: [{ id: "chrome", sources: [{ source: "c-1", browser: "chrome", skippedMessages: 2, skippedAt: NOW - MIN }, { source: "c-2", browser: "chrome", skippedMessages: "x" }] }],
    })!.browsers[0].sources;
    expect(parsed.map((s) => [s.skippedMessages, s.skippedAt])).toEqual([[2, NOW - MIN], [0, null]]);
    expect(skipNotice(parsed, NOW)).toBe(2);
    expect(skipNotice([...parsed, source({ source: "c-3", skippedMessages: 3, skippedAt: NOW - 5 * MIN })], NOW)).toBe(5);
    expect(skipNotice(parsed, NOW - MIN + SKIP_NOTICE_MS + 1)).toBeNull();
    expect(skipNotice([source()], NOW)).toBeNull();
  });
});

describe("screenshots withheld from the AI after deleting records (data#4, contract C2)", () => {
  it("parses the stats and clear replies", () => {
    expect(frameExclusionCount({ count: 12 })).toBe(12);
    expect(frameExclusionCount({ count: -1 })).toBe(0);
    expect(frameExclusionCount({ cleared: 7 }, "cleared")).toBe(7);
    expect(frameExclusionCount({ cleared: 7 })).toBeNull();
    expect(frameExclusionCount(null)).toBeNull();
  });
});

describe("setup steps (#11 #25)", () => {
  it("packaged builds without store links say the extension isn't available yet instead of the unpacked-folder steps", () => {
    const all = ["chrome", "edge"] as const;
    expect(extensionHelpPlan(all, false, null, {})).toEqual({ stores: [], unpacked: [], unavailable: ["chrome", "edge"] });
    expect(extensionHelpPlan(all, false, null, { edge: "https://store.example/edge" })).toEqual({
      stores: ["edge"],
      unpacked: [],
      unavailable: ["chrome"],
    });
    // the developer flow only when the main process hands over the extension folder
    expect(extensionHelpPlan(all, true, "D:\\src\\app\\browser-extension", { edge: "https://store.example/edge" })).toEqual({
      stores: [],
      unpacked: ["chrome", "edge"],
      unavailable: [],
    });
    expect(extensionHelpPlan(all, true, null, {})).toEqual({ stores: [], unpacked: [], unavailable: ["chrome", "edge"] });
  });

  it("keeps the steps reachable after the user collapsed them and the connection dropped", () => {
    // connected: collapsed by default, toggle shown
    expect(setupStepsView(null, true)).toEqual({ open: false, toggle: true });
    // user expands, then collapses
    expect(setupStepsView(false, true)).toEqual({ open: false, toggle: true });
    // connection drops: back to the default, which shows the steps
    const after = stepsOpenAfter(false, true, false);
    expect(after).toBeNull();
    expect(setupStepsView(after, false)).toEqual({ open: true, toggle: false });
    // even before the reset lands, a choice the user made keeps the toggle on screen
    expect(setupStepsView(false, false)).toEqual({ open: false, toggle: true });
    // unchanged connection keeps the user's choice
    expect(stepsOpenAfter(true, true, true)).toBe(true);
    expect(stepsOpenAfter(true, false, true)).toBeNull();
  });
});

describe("visibilityRefresher (#27)", () => {
  it("refreshes right away when it becomes visible again, then at most once per interval while visible", () => {
    let visible = true;
    let at = 0;
    let runs = 0;
    const r = visibilityRefresher({ isVisible: () => visible, refresh: () => runs++, intervalMs: 10_000, now: () => at });
    expect(r.check()).toBe(true);
    at = 3_000;
    expect(r.check()).toBe(false);
    // hidden (another settings category): no refresh
    visible = false;
    at = 4_000;
    expect(r.check()).toBe(false);
    at = 20_000;
    expect(r.check()).toBe(false);
    // shown again: refresh immediately, without waiting for the interval
    visible = true;
    at = 20_500;
    expect(r.check()).toBe(true);
    at = 25_000;
    expect(r.check()).toBe(false);
    at = 30_500;
    expect(r.check()).toBe(true);
    expect(runs).toBe(3);
  });

  it("a quick switch away and back within the interval still refreshes", () => {
    let visible = true;
    let at = 0;
    let runs = 0;
    const r = visibilityRefresher({ isVisible: () => visible, refresh: () => runs++, intervalMs: 10_000, now: () => at });
    r.check();
    visible = false;
    at = 1_000;
    r.check();
    visible = true;
    at = 2_000;
    expect(r.check()).toBe(true);
    expect(runs).toBe(2);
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

  it("an unbranded (chromium) source doesn't cover browsers whose extension always reports its own brand (ui#2)", () => {
    // Windows: Arc / Thorium / 360 with the extension (reports chromium) is live; Edge, Brave, Opera were used without it
    const st = coerceIntegrationStatus({
      browsers: [
        { id: "chromium", installed: false, registered: true, manifestOk: true, sources: [source({ source: "arc-1", browser: "chromium" })], state: "connected" },
        { id: "edge", installed: true, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
        { id: "chrome", installed: false, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
      ],
    });
    const apps = [
      { appId: "msedge.exe", lastCapturedAt: NOW - MIN },
      { appId: "brave.exe", lastCapturedAt: NOW - 2 * MIN },
      { appId: "opera.exe", lastCapturedAt: NOW - 3 * MIN },
      { appId: "arc.exe", lastCapturedAt: NOW - 4 * MIN },
      { appId: "360chrome.exe", lastCapturedAt: NOW - 5 * MIN },
      { appId: "thorium.exe", lastCapturedAt: NOW - 6 * MIN },
      // Google Chrome isn't installed: chrome.exe can only be a Chromium build (Ungoogled), which may be the live source
      { appId: "chrome.exe", lastCapturedAt: NOW - 7 * MIN },
    ];
    expect(unprotectedBrowsers(st, apps, NOW)).toEqual([
      { family: "edge", supported: true },
      { family: "brave", supported: true },
      { family: "opera", supported: false },
    ]);
    const on = { ...DEFAULT_BROWSER_SETTINGS, excludedDomains: ["bank.example"] };
    expect(browserAlert(on, null, unprotectedBrowsers(st, apps.slice(0, 1), NOW))).toBe(true);
  });

  it("chrome.exe isn't covered by an unbranded source while Google Chrome is installed, nor Chrome's macOS bundle (ui#2)", () => {
    const st = (chromeInstalled: boolean) =>
      coerceIntegrationStatus({
        browsers: [
          { id: "chrome", installed: chromeInstalled, registered: true, manifestOk: true, sources: [], state: "not_set_up" },
          { id: "chromium", installed: true, registered: true, manifestOk: true, sources: [source({ source: "ch-1", browser: "chromium" })], state: "connected" },
        ],
      });
    const chromeExe = [{ appId: "chrome.exe", lastCapturedAt: NOW - MIN }];
    expect(unprotectedBrowsers(st(true), chromeExe, NOW)).toEqual([{ family: "chrome", supported: true }]);
    expect(unprotectedBrowsers(st(false), chromeExe, NOW)).toEqual([]);
    expect(unprotectedBrowsers(st(false), [{ appId: "com.google.Chrome", lastCapturedAt: NOW - MIN }], NOW)).toEqual([
      { family: "chrome", supported: true },
    ]);
    // one uncovered process is enough to list the browser
    expect(unprotectedBrowsers(st(false), [...chromeExe, { appId: "com.google.Chrome.beta", lastCapturedAt: NOW - 2 * MIN }], NOW)).toEqual([
      { family: "chrome", supported: true },
    ]);
  });

  it("chromiumSourceMayRunIn: which processes an unbranded Chromium extension can live in", () => {
    for (const app of ["msedge.exe", "brave.exe", "opera.exe", "com.microsoft.edgemac", "com.brave.Browser", "firefox.exe", "code.exe"]) {
      expect(chromiumSourceMayRunIn(app, browserFamily(app)), app).toBe(false);
    }
    for (const app of ["chromium.exe", "thorium.exe", "arc.exe", "vivaldi.exe", "360se.exe", "qqbrowser.exe", "SogouExplorer.exe"]) {
      expect(chromiumSourceMayRunIn(app, browserFamily(app)), app).toBe(true);
    }
    expect(chromiumSourceMayRunIn("chrome.exe", "chrome")).toBe(true);
    expect(chromiumSourceMayRunIn("chrome.exe", "chrome", true)).toBe(false);
    expect(chromiumSourceMayRunIn("com.google.Chrome.canary", "chrome")).toBe(false);
    expect(chromiumSourceMayRunIn("google-chrome-stable", "chrome")).toBe(false);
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
