/**
 * 扩展消息 → browser_events 行。所有隐私规则都在这里、落盘之前执行：
 *   - 无痕标签（browser_skip_incognito，默认开）：只留「这是一个无痕窗口」和时间，不留网址、标题、搜索词；无痕下载整条不存。
 *   - 排除的域名（excluded_domains）：只留「这是一个被排除的页面」，不留网址、标题，连域名也不存；相关下载整条不存。
 *   - 网址去掉账号口令、令牌类参数（见 shared/browser-url.ts）。
 *   - 扩展本来就不读页面内容、输入框和表单；这里也不接受这些字段。
 * 扩展只是把事实原样转过来，规则只有这一处，改设置立即生效（每条消息都按当前 config.json 判断）。
 */
import type { DatabaseSync } from "node:sqlite";
import { readBrowserPolicy, type BrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches, domainOf, sanitizeUrl, searchQueryOf } from "../shared/browser-url.js";

export type HostPolicy = BrowserPolicy;

/** 宿主用的规则就是 config.json 里的浏览器隐私设置 */
export const readPolicy = readBrowserPolicy;

export type EventRow = {
  ts: number;
  kind: string;
  windowId: number | null;
  tabId: number | null;
  focused: boolean | null;
  url: string | null;
  domain: string | null;
  title: string | null;
  incognito: boolean;
  excluded: boolean;
  audible: boolean | null;
  transition: string | null;
  searchEngine: string | null;
  searchQuery: string | null;
  detail: Record<string, unknown> | null;
};

type TabInfo = { id?: unknown; windowId?: unknown; url?: unknown; title?: unknown; incognito?: unknown; audible?: unknown };

const TITLE_MAX = 500;
const PAST_LIMIT_MS = 7 * 24 * 3600_000;
const FUTURE_LIMIT_MS = 60_000;

const int = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null;
const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const text = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const clean = value.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
};
const token = (value: unknown, max = 40): string | null =>
  typeof value === "string" && /^[A-Za-z0-9_.:+-]+$/.test(value) ? value.slice(0, max) : null;

/** 扩展给的时间（排队补发的事件会早一些）；离谱的就用收到的时间 */
export function eventTime(ts: unknown, now: number): number {
  return typeof ts === "number" && Number.isFinite(ts) && ts > now - PAST_LIMIT_MS && ts < now + FUTURE_LIMIT_MS
    ? Math.round(ts)
    : now;
}

type Page = Pick<EventRow, "url" | "domain" | "title" | "incognito" | "excluded">;

function page(rawUrl: unknown, rawTitle: unknown, incognito: boolean, policy: HostPolicy): Page {
  if (incognito && policy.skipIncognito) return { url: null, domain: null, title: null, incognito: true, excluded: false };
  const url = sanitizeUrl(rawUrl);
  const domain = domainOf(url);
  if (domainMatches(domain, policy.excludedDomains)) return { url: null, domain: null, title: null, incognito, excluded: true };
  return { url, domain, title: text(rawTitle, TITLE_MAX), incognito, excluded: false };
}

function blank(ts: number, kind: string): EventRow {
  return {
    ts, kind, windowId: null, tabId: null, focused: null, url: null, domain: null, title: null,
    incognito: false, excluded: false, audible: null, transition: null, searchEngine: null, searchQuery: null, detail: null,
  };
}

function tabRow(ts: number, kind: string, tab: TabInfo | null | undefined, focused: boolean | null, policy: HostPolicy): EventRow | null {
  const tabId = int(tab?.id);
  if (tab === null || tab === undefined || tabId === null) return null;
  return {
    ...blank(ts, kind),
    windowId: int(tab.windowId),
    tabId,
    focused,
    audible: bool(tab.audible),
    ...page(tab.url, tab.title, tab.incognito === true, policy),
  };
}

/** 一条扩展事件 → 0..n 行。认不出的事件、缺字段的事件返回 []（扩展比宿主新时不至于写坏数据）。 */
export function rowsFor(event: unknown, policy: HostPolicy, now: number): EventRow[] {
  if (event === null || typeof event !== "object") return [];
  const e = event as Record<string, any>;
  const ts = eventTime(e.ts, now);
  switch (e.kind) {
    case "tab_activated":
    case "tab_updated":
    case "tab_audible": {
      const row = tabRow(ts, e.kind, e.tab, bool(e.focused), policy);
      return row ? [row] : [];
    }
    case "window_focus": {
      const windowId = int(e.windowId);
      if (windowId === null) return [];
      if (windowId < 0) return [{ ...blank(ts, "window_focus"), windowId: -1, focused: false }];
      const row = tabRow(ts, "window_focus", e.tab, true, policy);
      // 扩展看得见窗口却查不到标签（极少见）：仍记下焦点
      return [row ?? { ...blank(ts, "window_focus"), windowId, focused: true, incognito: e.incognito === true }];
    }
    case "window_removed": {
      const windowId = int(e.windowId);
      return windowId === null ? [] : [{ ...blank(ts, "window_removed"), windowId }];
    }
    case "checkpoint": {
      const windows = Array.isArray(e.windows) ? e.windows.slice(0, 100) : [];
      return windows.flatMap((w: Record<string, any>) => {
        const row = tabRow(ts, "checkpoint", w?.tab, bool(w?.focused), policy);
        return row ? [row] : [];
      });
    }
    case "navigation": {
      const tabId = int(e.tabId);
      if (tabId === null) return [];
      const p = page(e.url, null, e.incognito === true, policy);
      const qualifiers = Array.isArray(e.qualifiers) ? e.qualifiers.map((q: unknown) => token(q)).filter(Boolean) : [];
      const transition = [e.via === "history" ? "spa" : null, token(e.transition), ...qualifiers].filter(Boolean).join("+") || null;
      const search = p.url ? searchQueryOf(p.url) : null;
      return [{
        ...blank(ts, "navigation"),
        windowId: int(e.windowId),
        tabId,
        ...p,
        title: null,
        transition,
        searchEngine: search?.engine ?? null,
        searchQuery: search?.query ?? null,
      }];
    }
    case "download":
      return downloadRows(ts, e.download, policy);
    default:
      return [];
  }
}

function downloadRows(ts: number, d: Record<string, any> | null | undefined, policy: HostPolicy): EventRow[] {
  if (!d || typeof d !== "object") return [];
  if (d.incognito === true && policy.skipIncognito) return [];
  const url = sanitizeUrl(d.finalUrl || d.url);
  const domain = domainOf(url);
  const referrer = sanitizeUrl(d.referrer);
  const referrerDomain = domainOf(referrer);
  if (domainMatches(domain, policy.excludedDomains) || domainMatches(referrerDomain, policy.excludedDomains)) return [];
  // 只留文件名，不留本机目录
  const filename = typeof d.filename === "string" ? d.filename.split(/[\\/]/).pop() : null;
  return [{
    ...blank(ts, "download"),
    url,
    domain,
    title: text(filename, TITLE_MAX),
    incognito: d.incognito === true,
    transition: token(d.state),
    detail: {
      id: int(d.id),
      mime: text(d.mime, 100),
      totalBytes: int(d.totalBytes),
      fileSize: int(d.fileSize),
      danger: token(d.danger),
      error: token(d.error),
      referrerDomain,
      startTime: text(d.startTime, 40),
      endTime: text(d.endTime, 40),
    },
  }];
}

export type SessionContext = {
  deviceId: string | null;
  source: string;
  sessionId: string;
  browser: string | null;
};

const INSERT = `INSERT INTO browser_events
  (ts, received_at, device_id, source, session_id, browser, kind, window_id, tab_id, focused,
   url, domain, title, incognito, excluded, audible, transition, search_engine, search_query, detail_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const flag = (value: boolean | null) => (value === null ? null : value ? 1 : 0);

export function insertRows(db: DatabaseSync, ctx: SessionContext, rows: readonly EventRow[], now: number): number {
  if (rows.length === 0) return 0;
  const statement = db.prepare(INSERT);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      statement.run(
        row.ts, now, ctx.deviceId, ctx.source, ctx.sessionId, ctx.browser, row.kind, row.windowId, row.tabId, flag(row.focused),
        row.url, row.domain, row.title, row.incognito ? 1 : 0, row.excluded ? 1 : 0, flag(row.audible), row.transition,
        row.searchEngine, row.searchQuery, row.detail ? JSON.stringify(row.detail) : null,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return rows.length;
}

/** 扩展报的浏览器名 → 小写短标识；认不出就是 null */
export function browserName(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9]{1,20}$/.test(value) ? value : null;
}

/** 扩展实例 id（每个浏览器配置一个随机 uuid） */
export function sourceId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : null;
}

export { blank as blankRow };
