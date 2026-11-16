/**
 * 浏览器扩展记录在数据层的读取：day_segments({ activity: true }) 的窗口聚合、查看器的 frame_page、
 * AI 的 segment_browser_context。三处共用一道「读取时套用当前策略」的过滤（关闭接收、排除网站、无痕、
 * 搜索词、只记域名），按设备分开对齐。临时数据目录里的新库，不碰真实数据。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../shared/db.js";
import { blankRow, insertRows, readPolicy, rowsFor } from "../browser/record.js";
import { domainOf, searchQueryOf, stripSearchQuery } from "../shared/browser-url.js";
import {
  browserReadPolicy, downloadState, excludedByPolicy, isAppNameTitle, SEARCH_ENGINE_NAMES, searchEngineName, segmentCommands, visiblePage,
} from "./segments.js";

const T = (h: number, m: number, s = 0) => new Date(2026, 10, 14, h, m, s).getTime();
const DAY = "2026-11-14";

type Ev = {
  ts: number;
  kind: string;
  source?: string;
  session?: string;
  browser?: string | null;
  device?: string | null;
  windowId?: number | null;
  tabId?: number | null;
  focused?: boolean | null;
  url?: string | null;
  domain?: string | null;
  title?: string | null;
  incognito?: boolean;
  excluded?: boolean;
  transition?: string | null;
  engine?: string | null;
  query?: string | null;
  detail?: Record<string, unknown> | null;
};

function addEvent(db: DatabaseSync, e: Ev) {
  db.prepare(`INSERT INTO browser_events
    (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused,
     url, domain, title, incognito, excluded, transition, search_engine, search_query, detail_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    e.ts, e.ts, e.device === undefined ? "d1" : e.device, e.source ?? "profile-b", e.session ?? "s2",
    e.browser === undefined ? "chrome" : e.browser, e.kind, e.windowId ?? null, e.tabId ?? null,
    e.focused === undefined || e.focused === null ? null : e.focused ? 1 : 0,
    e.url ?? null, e.domain ?? null, e.title ?? null, e.incognito ? 1 : 0, e.excluded ? 1 : 0,
    e.transition ?? null, e.engine ?? null, e.query ?? null, e.detail ? JSON.stringify(e.detail) : null,
  );
}

const config = (value: Record<string, unknown> | null) => {
  const file = join(tmp.dir, "config.json");
  if (value === null) rmSync(file, { force: true });
  else writeFileSync(file, JSON.stringify(value));
};

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-seg-browser-"));
  const db = openDatabase();
  db.exec("INSERT OR IGNORE INTO devices (id, name, platform) VALUES ('d1', 'pc', 'windows'), ('d2', 'laptop', 'windows')");
  const shot = db.prepare(
    "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES ('d1', ?, ?, ?, ?, ?)",
  );
  const shotWithId = db.prepare(
    "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES (?, 'd1', ?, ?, ?, ?, ?)",
  );
  const segment = db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (?, 'd1', ?, ?, 'pending')");

  /* 段 1（09:00–09:05）：扩展连上之前只有窗口标题；之后一个英文网页、一个 IDN 网页（id 1..6） */
  const frames: [number, string, string][] = [
    [T(9, 0, 5), "chrome.exe", "Earlier page - Google Chrome"],
    [T(9, 0, 30), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 0, 35), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 0, 40), "chrome.exe", "Pull requests · acme/app - Google Chrome"],
    [T(9, 1, 30), "chrome.exe", "例子 - Google Chrome"],
    [T(9, 2, 0), "code.exe", "main.ts - app - Visual Studio Code"],
  ];
  frames.forEach(([at, app, title], i) => shot.run(at, `f/${i}.webp`, `h${i}`, app, title));
  segment.run(1, T(9, 0), T(9, 5));

  const ctx = { deviceId: "d1", source: "profile-a", sessionId: "s1", browser: "chrome" };
  const policy = readPolicy({});
  const write = (event: Record<string, unknown>, ts: number) => insertRows(db, ctx, rowsFor({ ...event, ts }, policy, ts), ts);
  insertRows(db, ctx, [blankRow(T(9, 0, 20), "hello")], T(9, 0, 20));
  write({ kind: "checkpoint", windows: [{ windowId: 1, focused: true, tab: { id: 3, windowId: 1, url: "https://github.com/acme/app/pulls", title: "Pull requests · acme/app" } }] }, T(9, 0, 21));
  write({ kind: "tab_activated", focused: true, tab: { id: 4, windowId: 1, url: "https://例子.测试/页面", title: "例子" } }, T(9, 1, 20));

  /* 段 2（10:00–10:05）：搜索结果页、当时没跳过的无痕页、标题只是浏览器名 / 没有标题的帧（按焦点认）、
     另一台设备的同名标签、导航里的搜索词、下载 */
  segment.run(2, T(10, 0), T(10, 5));
  addEvent(db, { ts: T(9, 59, 0), kind: "hello" });
  addEvent(db, {
    ts: T(9, 59, 10), kind: "checkpoint", windowId: 1, tabId: 10, focused: true,
    url: "https://www.google.com/search?q=hello+world&hl=en", domain: "google.com", title: "hello world - Google Search",
  });
  shotWithId.run(101, T(10, 0, 5), "f/101.webp", "h101", "chrome.exe", "hello world - Google Search - Google Chrome");
  addEvent(db, {
    ts: T(10, 1, 0), kind: "tab_activated", windowId: 1, tabId: 11, focused: true, incognito: true,
    url: "https://secret.example/x", domain: "secret.example", title: "Secret page",
  });
  shotWithId.run(102, T(10, 1, 5), "f/102.webp", "h102", "chrome.exe", "Secret page - Google Chrome");
  addEvent(db, {
    ts: T(10, 2, 0), kind: "tab_activated", windowId: 1, tabId: 12, focused: true,
    url: "https://news.example/a", domain: "news.example", title: "News A",
  });
  shotWithId.run(103, T(10, 2, 5), "f/103.webp", "h103", "chrome.exe", "Google Chrome");
  shotWithId.run(104, T(10, 2, 10), "f/104.webp", "h104", "chrome.exe", "");
  addEvent(db, {
    ts: T(10, 3, 0), kind: "checkpoint", source: "profile-c", session: "s3", device: "d2", windowId: 1, tabId: 20, focused: true,
    url: "https://other-device.example/", domain: "other-device.example", title: "Other device",
  });
  shotWithId.run(105, T(10, 3, 5), "f/105.webp", "h105", "chrome.exe", "Other device - Google Chrome");
  const nav = (ts: number, query: string, extra: Partial<Ev> = {}) => addEvent(db, {
    ts, kind: "navigation", windowId: 1, tabId: 12, transition: "typed",
    url: `https://www.bing.com/search?q=${encodeURIComponent(query)}`, domain: "bing.com", engine: "bing", query, ...extra,
  });
  nav(T(10, 3, 30), "rust sqlite");
  nav(T(10, 3, 31), "rust sqlite");
  nav(T(10, 3, 35), "device two", { source: "profile-c", session: "s3", device: "d2" });
  nav(T(10, 3, 40), "private stuff", { incognito: true });
  /* 0.2.1 之前的宿主给后台标签的导航也存了搜索词：读取时不给 */
  nav(T(10, 3, 45), "background tab query", { tabId: 13, detail: { active: false } });
  const download = (ts: number, id: number, filename: string, domain: string, state: string, referrerDomain: string) => addEvent(db, {
    ts, kind: "download", browser: "chrome", url: `https://${domain}/${filename}`, domain, title: filename, transition: state,
    detail: { id, referrerDomain },
  });
  download(T(10, 4, 0), 5, "report.pdf", "files.example", "in_progress", "docs.example");
  download(T(10, 4, 10), 5, "report.pdf", "files.example", "complete", "docs.example");
  download(T(10, 4, 20), 6, "statement.pdf", "cdn.example", "complete", "bank.example");

  /* 段 3（11:00–11:10）：一个窗口两帧、十个窗口各一帧、一个网页一帧 → 最多 8 条，网页排在同样一帧的窗口前 */
  segment.run(3, T(11, 0), T(11, 10));
  shotWithId.run(201, T(11, 0, 0), "f/201.webp", "h201", "code.exe", "a.ts");
  shotWithId.run(202, T(11, 0, 10), "f/202.webp", "h202", "code.exe", "a.ts");
  for (let k = 0; k < 10; k++) {
    shotWithId.run(210 + k, T(11, 1, k * 10), `f/${210 + k}.webp`, `h${210 + k}`, "code.exe", `file${k}.ts`);
  }
  addEvent(db, {
    ts: T(11, 8, 0), kind: "checkpoint", windowId: 1, tabId: 30, focused: true,
    url: "https://docs.example/guide", domain: "docs.example", title: "Guide",
  });
  shotWithId.run(230, T(11, 8, 5), "f/230.webp", "h230", "chrome.exe", "Guide - Google Chrome");

  /* 12:00–12:05：十条搜索（第一条很长）——上限与截断 */
  for (let k = 0; k < 10; k++) nav(T(12, 0, k * 10), k === 0 ? "x".repeat(150) : `query ${k}`);
  db.close();
});

afterEach(() => config(null));

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

const seg = (id: number) => segmentCommands.day_segments({ day: DAY, activity: true }).find((s: { id: number }) => s.id === id);
const context = (extra: Record<string, unknown> = {}) => segmentCommands.segment_browser_context({
  frameIds: [101, 102, 103, 104, 105], start: T(10, 0), end: T(10, 5), includeSearches: true, includeDownloads: true, ...extra,
});

describe("day_segments 活动聚合 + 浏览器事件", () => {
  it("对上网址的帧按网址聚合（标签标题、Unicode 域名），其余照旧是窗口标题；每条带帧 id，同样帧数时网页在前", () => {
    const s = seg(1);
    expect(s.frameCount).toBe(6);
    expect(s.titles).toEqual([
      { appId: "chrome.exe", title: "Pull requests · acme/app", frames: 3, url: "https://github.com/acme/app/pulls", domain: "github.com", frameIds: [2, 3, 4] },
      { appId: "chrome.exe", title: "例子", frames: 1, url: "https://xn--fsqu00a.xn--0zwm56d/%E9%A1%B5%E9%9D%A2", domain: "例子.测试", frameIds: [5] },
      { appId: "chrome.exe", title: "Earlier page - Google Chrome", frames: 1, frameIds: [1] },
      { appId: "code.exe", title: "main.ts - app - Visual Studio Code", frames: 1, frameIds: [6] },
    ]);
  });

  it("不带 activity 的调用方不付这次聚合", () => {
    const [s] = segmentCommands.day_segments({ day: DAY });
    expect(s.titles).toBeUndefined();
  });

  it("无痕页默认不显示；标题只是浏览器名或没有标题的帧按焦点认；另一台设备的事件不对到本机的帧上", () => {
    expect(seg(2).titles).toEqual([
      { appId: "chrome.exe", title: "News A", frames: 2, url: "https://news.example/a", domain: "news.example", frameIds: [103, 104] },
      {
        appId: "chrome.exe", title: "hello world - Google Search", frames: 1,
        url: "https://www.google.com/search?q=hello+world&hl=en", domain: "google.com", frameIds: [101],
      },
      { appId: "chrome.exe", title: "Secret page - Google Chrome", frames: 1, frameIds: [102] },
      { appId: "chrome.exe", title: "Other device - Google Chrome", frames: 1, frameIds: [105] },
    ]);
  });

  it("最多 8 条：先按帧数，同样帧数时网页条目排在纯窗口标题前", () => {
    const titles = seg(3).titles;
    expect(titles).toHaveLength(8);
    expect(titles.map((t: { title: string }) => t.title)).toEqual([
      "a.ts", "Guide", "file0.ts", "file1.ts", "file2.ts", "file3.ts", "file4.ts", "file5.ts",
    ]);
    expect(titles[0].frameIds).toEqual([201, 202]);
  });
});

describe("读取时套用当前策略", () => {
  it("关闭接收：不带任何浏览器字段，帧照常按窗口标题统计", () => {
    config({ browser_extension_enabled: false });
    const s = seg(1);
    expect(s.frameCount).toBe(6);
    expect(s.titles.some((t: { url?: string; domain?: string }) => t.url !== undefined || t.domain !== undefined)).toBe(false);
    expect(s.titles[0]).toEqual({ appId: "chrome.exe", title: "Pull requests · acme/app - Google Chrome", frames: 3, frameIds: [2, 3, 4] });
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    // 不能发给 AI 的帧照样算（跳过无痕默认开：102 是当时记下的无痕页），别的什么都不给
    expect(context()).toEqual({ pages: [], searches: [], downloads: [], excludedFrameIds: [102], missingFrameIds: [] });
  });

  it("关闭接收时，排除的网站照样不发给 AI（以前拦下的截图不会因为关了接收就放出去）", () => {
    config({ browser_extension_enabled: false, excluded_domains: ["google.com", "news.example"] });
    // 105 的窗口标题对不上本机任何标签，但截图那一刻本机 Chrome 有焦点的是 news.example：照守卫规则②也算（复审 privacy#2）
    expect(context()).toEqual({ pages: [], searches: [], downloads: [], excludedFrameIds: [101, 102, 103, 104, 105], missingFrameIds: [] });
    config({ browser_extension_enabled: false, browser_skip_incognito: false });
    expect(context()).toEqual({ pages: [], searches: [], downloads: [], excludedFrameIds: [], missingFrameIds: [] });
  });

  it("后来才排除的网站（含子域名、Unicode 写法）：清掉网址、域名、标题，帧按窗口标题统计", () => {
    config({ excluded_domains: ["github.com", "例子.测试"] });
    const s = seg(1);
    expect(s.titles).toEqual([
      { appId: "chrome.exe", title: "Pull requests · acme/app - Google Chrome", frames: 3, frameIds: [2, 3, 4] },
      { appId: "chrome.exe", title: "Earlier page - Google Chrome", frames: 1, frameIds: [1] },
      { appId: "chrome.exe", title: "例子 - Google Chrome", frames: 1, frameIds: [5] },
      { appId: "code.exe", title: "main.ts - app - Visual Studio Code", frames: 1, frameIds: [6] },
    ]);
    expect(segmentCommands.frame_page({ frameId: 2 })).toBeNull();
    // 按焦点认出的帧同样清掉：标题只是浏览器名的那帧回到窗口标题，没有标题的那帧不进列表（frameCount 照算）
    config({ excluded_domains: ["*.news.example"] });
    const s2 = seg(2);
    expect(s2.frameCount).toBe(5);
    expect(s2.titles.some((t: { domain?: string }) => t.domain === "news.example")).toBe(false);
    expect(s2.titles).toContainEqual({ appId: "chrome.exe", title: "Google Chrome", frames: 1, frameIds: [103] });
  });

  it("关掉「跳过无痕」后，当时记下的无痕页照常显示", () => {
    config({ browser_skip_incognito: false });
    const secret = seg(2).titles.find((t: { frameIds: number[] }) => t.frameIds.includes(102));
    expect(secret).toMatchObject({ url: "https://secret.example/x", domain: "secret.example", title: "Secret page" });
  });

  it("只记域名：网址只留到网站；关掉「记录搜索词」：网址里的搜索词参数去掉", () => {
    config({ browser_url_detail: "domain" });
    expect(seg(1).titles[0]).toMatchObject({ url: "https://github.com/", frames: 3 });
    config({ browser_record_search: false });
    const google = seg(2).titles.find((t: { frameIds: number[] }) => t.frameIds.includes(101));
    expect(google.url).toBe("https://www.google.com/search?hl=en");
  });
});

describe("frame_page（查看器「网页」行）", () => {
  it("按标题对上的帧", () => {
    expect(segmentCommands.frame_page({ frameId: 2 })).toEqual({
      url: "https://github.com/acme/app/pulls", domain: "github.com", title: "Pull requests · acme/app", how: "title",
    });
    expect(segmentCommands.frame_page({ frameId: 5 })).toMatchObject({ domain: "例子.测试", how: "title" });
  });

  it("没有标题 / 标题就是浏览器名时按焦点认", () => {
    expect(segmentCommands.frame_page({ frameId: 103 })).toEqual({
      url: "https://news.example/a", domain: "news.example", title: "News A", how: "focus",
    });
    expect(segmentCommands.frame_page({ frameId: 104 })).toMatchObject({ how: "focus" });
  });

  it("对不上、不是浏览器、另一台设备、不存在的帧、默认跳过的无痕页 → null", () => {
    expect(segmentCommands.frame_page({ frameId: 1 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 6 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 105 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 99999 })).toBeNull();
    expect(segmentCommands.frame_page({ frameId: 102 })).toBeNull();
  });
});

describe("segment_browser_context（AI 归纳）", () => {
  it("网站 + 标签标题（不带网址）；搜索词含导航行和对上网址的兜底解析，去掉连续重复、别的设备和无痕的；下载默认不给", () => {
    expect(context()).toEqual({
      pages: [
        { frameId: 101, domain: "google.com", title: "hello world - Google Search", how: "title" },
        { frameId: 103, domain: "news.example", title: "News A", how: "focus" },
        { frameId: 104, domain: "news.example", title: "News A", how: "focus" },
      ],
      searches: [
        { ts: T(10, 0, 5), engine: "Google", query: "hello world" },
        { ts: T(10, 3, 30), engine: "Bing", query: "rust sqlite" },
      ],
      downloads: [],
      // 102 是当时没跳过的无痕页：现在跳过无痕（默认），截图不发给 AI
      excludedFrameIds: [102],
      missingFrameIds: [],
    });
  });

  it("没要搜索词和下载时不给", () => {
    const r = context({ includeSearches: false, includeDownloads: false });
    expect(r.searches).toEqual([]);
    expect(r.downloads).toEqual([]);
    expect(r.pages).toHaveLength(3);
  });

  it("关掉「记录搜索词」时即使要了也不给", () => {
    config({ browser_record_search: false });
    expect(context().searches).toEqual([]);
  });

  it("开了「记录下载」：同一下载取最后的状态；来源网站被排除的下载不给", () => {
    config({ browser_record_downloads: true });
    expect(context().downloads).toEqual([
      { ts: T(10, 4, 0), filename: "report.pdf", domain: "files.example", state: "complete" },
      { ts: T(10, 4, 20), filename: "statement.pdf", domain: "cdn.example", state: "complete" },
    ]);
    config({ browser_record_downloads: true, excluded_domains: ["bank.example"] });
    expect(context().downloads.map((d: { filename: string }) => d.filename)).toEqual(["report.pdf"]);
  });

  it("对上排除网站的帧：不给上下文，列进 excludedFrameIds；它的搜索词也不给", () => {
    config({ excluded_domains: ["google.com", "bing.com"] });
    const r = context();
    expect(r.excludedFrameIds).toEqual([101, 102]);
    expect(r.pages.map((p: { frameId: number }) => p.frameId)).toEqual([103, 104]);
    expect(r.searches).toEqual([]);
  });

  it("排除只看 excludedFrameIds：和 pages 不重叠，pages 不带 excluded / incognito 标记；按焦点认出的帧也算", () => {
    // 规则按宿主同一套写法规范化（www. 去掉）；103（标题就是浏览器名）、104（没有标题）是按焦点认出的；
    // 105 的标题对不上本机任何标签，截图那一刻本机 Chrome 有焦点的是 news.example，照守卫规则②也算（复审 privacy#2）
    config({ excluded_domains: ["news.example", "www.google.com"] });
    const r = context();
    expect(r.excludedFrameIds).toEqual([101, 102, 103, 104, 105]);
    expect(r.pages).toEqual([]);
    // 默认跳过的无痕页不在 pages 里，截图也不发给 AI（和排除的网站一样列进 excludedFrameIds）
    config(null);
    const open = context();
    expect(open.excludedFrameIds).toEqual([102]);
    expect(open.pages.some((p: { frameId: number }) => p.frameId === 102)).toBe(false);
    // 关掉「跳过无痕」：当时记下的无痕页照常给
    config({ browser_skip_incognito: false });
    const shown = context();
    expect(shown.excludedFrameIds).toEqual([]);
    expect(shown.pages.some((p: { frameId: number }) => p.frameId === 102)).toBe(true);
    // 后来排除了无痕页的网站：算排除；另一台设备的同名网站对不到本机的帧上，不算
    config({ excluded_domains: ["secret.example", "other-device.example"] });
    const r2 = context();
    expect(r2.excludedFrameIds).toEqual([102]);
    const pageIds = r2.pages.map((p: { frameId: number }) => p.frameId);
    expect(pageIds).toEqual([101, 103, 104]);
    for (const p of r2.pages) {
      expect(p).not.toHaveProperty("excluded");
      expect(p).not.toHaveProperty("incognito");
    }
  });

  it("下载状态只给 complete / interrupted / in_progress，认不出的为 null", () => {
    config({ browser_record_downloads: true });
    const db = openDatabase();
    try {
      for (const [k, state] of ["in_progress", "interrupted", "weird", "complete"].entries()) {
        addEvent(db, {
          ts: T(13, 0, k), kind: "download", url: `https://files.example/f${k}.zip`, domain: "files.example",
          title: `f${k}.zip`, transition: state, detail: { id: 100 + k },
        });
      }
    } finally {
      db.close();
    }
    const r = segmentCommands.segment_browser_context({ frameIds: [], start: T(13, 0), end: T(13, 1), includeDownloads: true });
    expect(r.downloads.map((d: { filename: string; state: string | null }) => [d.filename, d.state])).toEqual([
      ["f0.zip", "in_progress"], ["f1.zip", "interrupted"], ["f2.zip", null], ["f3.zip", "complete"],
    ]);
  });

  it("搜索词最多 8 条、每条 100 字", () => {
    const r = segmentCommands.segment_browser_context({ frameIds: [], start: T(12, 0), end: T(12, 5), includeSearches: true });
    expect(r.searches).toHaveLength(8);
    expect(r.searches[0].query).toBe("x".repeat(100));
    expect(r.searches[7].query).toBe("query 7");
  });
});

describe("ai_search_image_meta：一条描述覆盖的全部样本帧都要筛", () => {
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => from + k);
  const search = () => segmentCommands.ai_search_image_meta({ startMs: T(14, 0), endMs: T(14, 10) }).items as {
    description: string; frameIds: number[]; coveredFrameIds: number[];
  }[];
  const find = (items: ReturnType<typeof search>, text: string) => items.find((item) => item.description.includes(text))!;

  beforeAll(() => {
    // 12 张样本：#401–#408 是 docs.example，#409–#412 是 bank.example（加排除规则之前归纳的，模型写成了一条描述）
    const db = openDatabase();
    try {
      const shot = db.prepare(
        "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash, app_id, window_title) VALUES (?, 'd1', ?, ?, ?, 'chrome.exe', ?)",
      );
      const ev = { source: "profile-img", session: "s-img", windowId: 1, focused: true };
      addEvent(db, { ts: T(14, 0, 0), kind: "hello", ...ev });
      addEvent(db, { ts: T(14, 0, 1), kind: "checkpoint", tabId: 1, url: "https://docs.example/d", domain: "docs.example", title: "Doc", ...ev });
      for (let k = 0; k < 8; k++) shot.run(401 + k, T(14, 0, 10 + k * 10), `f/${401 + k}.webp`, `h${401 + k}`, "Doc - Google Chrome");
      addEvent(db, { ts: T(14, 2, 0), kind: "tab_activated", tabId: 2, url: "https://bank.example/acct", domain: "bank.example", title: "Balance", ...ev });
      for (let k = 8; k < 12; k++) shot.run(401 + k, T(14, 2, 10 + (k - 8) * 10), `f/${401 + k}.webp`, `h${401 + k}`, "Balance - Google Chrome");
      db.prepare("INSERT INTO segments (id, device_id, start_time, end_time, status) VALUES (40, 'd1', ?, ?, 'completed')").run(T(14, 0), T(14, 5));
      const sample = db.prepare("INSERT INTO segment_samples (segment_id, screenshot_id, position_index) VALUES (40, ?, ?)");
      ids(401, 412).forEach((id, k) => sample.run(id, k));
      db.prepare("INSERT INTO segment_results (segment_id, ai_provider, ai_model, structured_json, created_at) VALUES (40, 'p', 'm', ?, 0)").run(JSON.stringify({
        v: 2,
        image_descriptions: [
          { from_file: "#401", to_file: "#412", description: "在 Chrome 里改文档，然后在网银查看余额" },
          { from_file: "401", to_file: "403", description: "只在改文档" },
        ],
      }));
    } finally {
      db.close();
    }
  });

  it("没有排除：frameIds 就是范围里的全部样本帧（不截到前 8 张），coveredFrameIds 相同", () => {
    const long = find(search(), "网银");
    expect(long.frameIds).toEqual(ids(401, 412));
    expect(long.coveredFrameIds).toEqual(ids(401, 412));
    expect(find(search(), "只在").frameIds).toEqual(ids(401, 403));
  });

  it("描述写的截图范围原样给（fromFile / toFile，同 structured_json）：渲染端按这段看过的截图和这个范围判断，和 get_segment_result 一致", () => {
    const items = search() as unknown as { description: string; fromFile: unknown; toFile: unknown }[];
    expect(items.find((item) => item.description.includes("网银"))).toMatchObject({ fromFile: "#401", toFile: "#412" });
    expect(items.find((item) => item.description.includes("只在"))).toMatchObject({ fromFile: "401", toFile: "403" });
  });

  it("先查到描述、后加排除、再重放：工具结果里存下的 frame_ids 带着范围后段的帧，重筛时认得出它们现在不能发", () => {
    // 第一轮：bank.example 还没排除，渲染端把 frameIds 原样存成 frame_ids
    const stored = find(search(), "网银").frameIds;
    expect(segmentCommands.segment_browser_context({ frameIds: stored }).excludedFrameIds).toEqual([]);
    // 用户随后把 bank.example 加进排除清单：重放（imageMetaModelOutput → rescreenIds）只按存下的 frame_ids 重筛，
    // 范围后段的 #409–#412 在里面，整条描述不再发
    config({ excluded_domains: ["bank.example"] });
    expect(segmentCommands.segment_browser_context({ frameIds: stored }).excludedFrameIds).toEqual(ids(409, 412));
    // 现在再查：同样给全部样本帧；不涉及它们的描述不变
    const items = search();
    expect(find(items, "网银").frameIds).toEqual(ids(401, 412));
    expect(find(items, "只在").frameIds).toEqual(ids(401, 403));
    // 关了接收也一样（不能因为关了接收就把描述放出去）
    config({ browser_extension_enabled: false, excluded_domains: ["bank.example"] });
    expect(segmentCommands.segment_browser_context({ frameIds: stored }).excludedFrameIds).toEqual(ids(409, 412));
  });
});

describe("搜索引擎显示名与下载状态", () => {
  it("宿主认得的每个引擎 id 都有显示名（id 到显示名只在 SEARCH_ENGINE_NAMES 一处映射）", () => {
    const pages = [
      "https://www.google.co.jp/search?q=a", "https://www.bing.com/search?q=a", "https://duckduckgo.com/?q=a",
      "https://www.baidu.com/s?wd=a", "https://yandex.ru/search/?text=a", "https://search.yahoo.co.jp/search?p=a",
      "https://search.naver.com/search.naver?query=a", "https://www.ecosia.org/search?q=a", "https://search.brave.com/search?q=a",
      "https://www.startpage.com/sp/search?query=a", "https://www.qwant.com/?q=a", "https://search.seznam.cz/?q=a",
      "https://www.sogou.com/web?query=a", "https://www.so.com/s?q=a", "https://kagi.com/search?q=a",
      "https://www.youtube.com/results?search_query=a", "https://search.bilibili.com/all?keyword=a", "https://github.com/search?q=a",
      "https://en.wikipedia.org/w/index.php?search=a", "https://www.amazon.de/s?k=a", "https://www.reddit.com/search/?q=a",
      "https://x.com/search?q=a", "https://stackoverflow.com/search?q=a", "https://www.zhihu.com/search?q=a",
    ];
    const ids = pages.map((url) => searchQueryOf(url)?.engine);
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(ids).size).toBe(pages.length);
    for (const id of ids) expect(Object.keys(SEARCH_ENGINE_NAMES)).toContain(id);
    expect(ids.map(searchEngineName).slice(0, 4)).toEqual(["Google", "Bing", "DuckDuckGo", "Baidu"]);
  });

  it("searchEngineName：大小写无关；没有 id 为 null；表里没有的原样返回", () => {
    expect(searchEngineName("GOOGLE")).toBe("Google");
    expect(searchEngineName("so360")).toBe("360 Search");
    expect(searchEngineName("")).toBeNull();
    expect(searchEngineName(null)).toBeNull();
    expect(searchEngineName("toString")).toBe("toString");
    expect(searchEngineName("newengine")).toBe("newengine");
  });

  it("downloadState", () => {
    expect(downloadState("complete")).toBe("complete");
    expect(downloadState("COMPLETE")).toBe("complete");
    expect(downloadState("interrupted")).toBe("interrupted");
    expect(downloadState("in_progress")).toBe("in_progress");
    expect(downloadState("in-progress")).toBe("in_progress");
    expect(downloadState("paused")).toBeNull();
    expect(downloadState(null)).toBeNull();
    expect(downloadState(3)).toBeNull();
  });
});

describe("共享过滤函数", () => {
  const match = (extra: Record<string, unknown> = {}) => ({
    tabId: 1, windowId: 1, url: "https://mail.bank.example/inbox", domain: "mail.bank.example", title: "Inbox",
    incognito: false, excluded: false, at: 0, sessionId: "s", source: "p", browser: "chrome", how: "title" as const, ...extra,
  });

  it("visiblePage / excludedByPolicy 按当前策略判断", () => {
    const open = browserReadPolicy({});
    expect(visiblePage(match(), open)).toEqual({ url: "https://mail.bank.example/inbox", domain: "mail.bank.example", title: "Inbox", how: "title" });
    const strict = browserReadPolicy({ excluded_domains: ["bank.example"] });
    expect(visiblePage(match(), strict)).toBeNull();
    expect(excludedByPolicy(match(), strict)).toBe(true);
    expect(excludedByPolicy(match({ excluded: true, url: null, domain: null }), open)).toBe(true);
    // 排除不看接收开关：关了接收也照样算
    expect(excludedByPolicy(match(), browserReadPolicy({ browser_extension_enabled: false, excluded_domains: ["bank.example"] }))).toBe(true);
    expect(excludedByPolicy(match(), browserReadPolicy({ browser_extension_enabled: false }))).toBe(false);
    // 跳过无痕（默认）时无痕页面也算；关掉跳过就不算
    expect(excludedByPolicy(match({ incognito: true }), open)).toBe(true);
    expect(excludedByPolicy(match({ incognito: true }), browserReadPolicy({ browser_skip_incognito: false }))).toBe(false);
    expect(excludedByPolicy(null, strict)).toBe(false);
    expect(visiblePage(match({ incognito: true }), open)).toBeNull();
    expect(visiblePage(match({ url: "file:///C:/x.pdf", domain: null }), open)).toBeNull();
  });

  it("关掉「记录搜索词」：读取时和宿主落库时删同一组参数（oq、bs、pq 这类原始输入 / 上一次搜索也是搜索词）", () => {
    const policy = browserReadPolicy({ browser_record_search: false });
    const shown = (url: string) => visiblePage(match({ url, domain: domainOf(url) }), policy)?.url;
    expect(shown("https://www.google.com/search?q=rust+async+runtime&oq=rust+asy&sourceid=chrome"))
      .toBe("https://www.google.com/search?sourceid=chrome");
    expect(shown("https://www.baidu.com/s?wd=new+query&bs=previous+secret+search&oq=previous+secret+search"))
      .toBe("https://www.baidu.com/s");
    expect(shown("https://www.bing.com/search?q=abc&pq=ab&form=QBRE")).toBe("https://www.bing.com/search?form=QBRE");
    expect(shown("https://search.naver.com/search.naver?query=new&oquery=old&where=nexearch"))
      .toBe("https://search.naver.com/search.naver?where=nexearch");
    expect(shown("https://www.google.com/search?as_q=all+words&as_epq=exact+phrase&hl=en")).toBe("https://www.google.com/search?hl=en");
    // Google 把输入内容编码在 gs_lp 里；Bing 图片搜索
    expect(shown("https://www.google.com/search?q=divorce+lawyer+near+me&gs_lp=Egdnd3Mtd2l6IhZkaXZvcmNlIGxhd3llciBuZWFyIG1l&sclient=gws-wiz&hl=en"))
      .toBe("https://www.google.com/search?hl=en");
    expect(shown("https://www.bing.com/images/search?q=hiv+test+clinic&form=HDRSC3")).toBe("https://www.bing.com/images/search?form=HDRSC3");
    // Bing 视频点开结果后的播放页、百度的 prefixsug、Naver 的 acq（敲到一半的输入）
    expect(shown("https://www.bing.com/videos/riverview/relatedvideo?q=hiv+test+clinic&qpvt=hiv+test+clinic&mid=8A1B&FORM=VRDGAR"))
      .toBe("https://www.bing.com/videos/riverview/relatedvideo?mid=8A1B&FORM=VRDGAR");
    expect(shown("https://www.baidu.com/s?ie=utf-8&wd=hiv%20test%20clinic&rsv_pq=d2f1&rsv_t=8a1b&rsv_btype=i&prefixsug=hiv%2520te&rsp=0"))
      .toBe("https://www.baidu.com/s?ie=utf-8");
    expect(shown("https://search.naver.com/search.naver?where=nexearch&acr=1&acq=hiv+te&qdt=0&query=hiv+test+clinic"))
      .toBe("https://search.naver.com/search.naver?where=nexearch&acr=1&qdt=0");
    // Amazon 的 sprefix：敲到一半的输入后面跟着「,aps,耗时」
    expect(shown("https://www.amazon.com/s?k=hiv+test+kit&crid=2Q3RZ8W1ABCD&sprefix=hiv+te%2Caps%2C312&ref=nb_sb_ss_ts-doa-p_1_6"))
      .toBe("https://www.amazon.com/s?crid=2Q3RZ8W1ABCD&ref=nb_sb_ss_ts-doa-p_1_6");
    expect(shown(`https://www.amazon.co.jp/s?k=${encodeURIComponent("妊娠検査薬")}&sprefix=${encodeURIComponent("妊娠,aps,200")}&ref=nb_sb_ss_ts-doa-p_1_2`))
      .toBe("https://www.amazon.co.jp/s?ref=nb_sb_ss_ts-doa-p_1_2");
    // 每个已知引擎都和宿主（stripSearchQuery）一致；不是搜索页的网址原样保留
    for (const url of [
      "https://www.youtube.com/results?search_query=a+b&oq=a&sp=x", "https://www.so.com/s?q=a&pq=b&src=c",
      "https://www.sogou.com/web?query=a&oq=b&ie=utf8", "https://search.seznam.cz/?q=a&oq=b&sourceid=x",
      "https://www.amazon.de/s?k=a&field-keywords=a&ref=nb", "https://duckduckgo.com/?q=a&t=h_&ia=web",
      "https://image.baidu.com/search/index?tn=baiduimage&word=a", "https://yandex.ru/images/search?text=a&from=tabbar",
      "https://www.google.com/search?q=a&gs_ssp=x&ved=y&udm=2#imgrc=z",
      "https://www.bing.com/videos/riverview/relatedvideo?q=a+b&qpvt=a+b&mid=x", "https://www.baidu.com/s?wd=ab&prefixsug=a&tn=baidu",
      "https://search.naver.com/search.naver?query=ab&acq=a&where=nexearch",
      "https://www.amazon.com/s?k=ab+c&sprefix=ab%2Caps%2C90&crid=x", "https://www.amazon.co.jp/s?k=%E5%A6%8A%E5%A8%A0&sprefix=%E5%A6%8A%2Caps%2C200",
    ]) expect(shown(url)).toBe(stripSearchQuery(url));
    expect(shown("https://example.com/list?q=1&oq=2")).toBe("https://example.com/list?q=1&oq=2");
  });

  it("默认值与约定一致", () => {
    expect(browserReadPolicy({})).toMatchObject({
      enabled: true, skipIncognito: true, excludedDomains: [], recordSearch: true, recordDownloads: false, urlDetail: "full",
    });
  });

  it("isAppNameTitle：可执行文件名、浏览器名才算", () => {
    expect(isAppNameTitle("Google Chrome", "C:\\Program Files\\Google\\Chrome\\chrome.exe")).toBe(true);
    expect(isAppNameTitle("msedge", "msedge.exe")).toBe(true);
    expect(isAppNameTitle("Microsoft Edge", "com.microsoft.edgemac")).toBe(true);
    expect(isAppNameTitle("Google Chrome - Inbox", "chrome.exe")).toBe(false);
    expect(isAppNameTitle("", "chrome.exe")).toBe(false);
  });
});
