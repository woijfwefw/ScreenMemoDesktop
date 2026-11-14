/**
 * 扩展消息 → browser_events 行。所有隐私规则都在这里、落盘之前执行：
 *   - 无痕标签（browser_skip_incognito，默认开）：只留「这是一个无痕窗口」和时间，不留网址、标题、搜索词、导航来源；无痕下载整条不存。
 *   - 排除的域名（excluded_domains）：只留「这是一个被排除的页面」，不留网址、标题、导航来源，连域名也不存；相关下载整条不存。
 *     非网页地址里嵌着的网页地址（PDF 查看器、view-source:、blob:）也按嵌入地址的域名判断。
 *   - 网址去掉账号口令、令牌 / 会话 / 个人标识类参数；非网页协议只留协议和主机（见 shared/browser-url.ts）。
 *   - 「记录搜索词」关闭（browser_record_search = false）：不解析搜索词，并从网址里删掉搜索词参数。
 *   - 「只记域名」（browser_url_detail = 'domain'）：网址只留「协议://主机/」。
 *   - 「记录下载」默认关（browser_record_downloads）：关着时下载事件整条丢弃。
 *   - 后台标签的出声变化（tab_audible 且标签不在前台）：只留 tab / window id、是否出声和域名，不留网址和标题。
 *   - 后台标签的导航（navigation 且 active 不是 true，旧版扩展没有这一位也算）：只留 tab / window id 和域名，
 *     不留网址、搜索词和导航来源。用户切到这个标签时 tab_activated 会带上当时的网址和标题。
 *   - 扩展本来就不读页面内容、输入框和表单；这里也不接受这些字段。
 * 扩展只是把事实原样转过来，规则只有这一处，改设置几秒内生效（宿主每 5 秒、以及每条消息都按当前 config.json 判断）。
 */
import type { DatabaseSync } from "node:sqlite";
import { readBrowserPolicy, type BrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches, domainOf, embeddedDomainOf, originOnly, sanitizeUrl, searchQueryOf, stripSearchQuery } from "../shared/browser-url.js";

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

type TabInfo = { id?: unknown; windowId?: unknown; url?: unknown; title?: unknown; incognito?: unknown; audible?: unknown; active?: unknown };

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

type Page = Pick<EventRow, "url" | "domain" | "title" | "incognito" | "excluded"> & {
  /** 用来解析搜索词的网址（清洗过、还没删搜索参数、还没缩成域名）；不记搜索词时为 null */
  searchSource: string | null;
};

/** 网址按规则落库：清洗 → 排除判断 → 删搜索参数（不记搜索词时）→ 缩成域名（只记域名时） */
function page(rawUrl: unknown, rawTitle: unknown, incognito: boolean, policy: HostPolicy): Page {
  if (incognito && policy.skipIncognito) return { url: null, domain: null, title: null, incognito: true, excluded: false, searchSource: null };
  const clean = sanitizeUrl(rawUrl);
  const domain = domainOf(clean);
  if (domainMatches(domain ?? embeddedDomainOf(rawUrl), policy.excludedDomains)) {
    return { url: null, domain: null, title: null, incognito, excluded: true, searchSource: null };
  }
  const searchable = policy.recordSearch ? clean : stripSearchQuery(clean);
  return {
    url: policy.urlDetail === "domain" ? originOnly(searchable) : searchable,
    domain,
    title: text(rawTitle, TITLE_MAX),
    incognito,
    excluded: false,
    searchSource: policy.recordSearch ? clean : null,
  };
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
  const { searchSource: _unused, ...p } = page(tab.url, tab.title, tab.incognito === true, policy);
  return {
    ...blank(ts, kind),
    windowId: int(tab.windowId),
    tabId,
    focused,
    audible: bool(tab.audible),
    ...p,
  };
}

/** 一条扩展事件 → 0..n 行。认不出的事件、缺字段的事件返回 []（扩展比宿主新时不至于写坏数据）。 */
export function rowsFor(event: unknown, policy: HostPolicy, now: number): EventRow[] {
  if (event === null || typeof event !== "object") return [];
  const e = event as Record<string, any>;
  const ts = eventTime(e.ts, now);
  switch (e.kind) {
    case "tab_activated":
    case "tab_updated": {
      const row = tabRow(ts, e.kind, e.tab, bool(e.focused), policy);
      return row ? [row] : [];
    }
    case "tab_audible": {
      const row = tabRow(ts, e.kind, e.tab, bool(e.focused), policy);
      if (!row) return [];
      // 后台标签（或旧版扩展没说是不是前台）：用户可能从没看过这一页，只留域名
      return [e.tab?.active === true ? row : { ...row, url: null, title: null }];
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
      const { searchSource, ...p } = page(e.url, null, e.incognito === true, policy);
      // 前台标签的导航还是后台加载（新版扩展才有）
      const active = bool(e.active);
      // 后台标签（或旧版扩展没说是不是前台）：用户可能从没看过这一页（后台打开的链接、后台自己换网址的页面），
      // 和后台出声一样只留 tab / window id 和域名：不留网址、搜索词和导航来源
      const background = active !== true;
      // 无痕（且跳过无痕）、排除的页面：导航来源也不留，不依赖扩展手里可能过期的规则
      const hidden = background || p.excluded || (p.incognito && policy.skipIncognito);
      const qualifiers = Array.isArray(e.qualifiers) ? e.qualifiers.map((q: unknown) => token(q)).filter(Boolean) : [];
      const transition = hidden ? null : [e.via === "history" ? "spa" : null, token(e.transition), ...qualifiers].filter(Boolean).join("+") || null;
      const search = searchSource && !background ? searchQueryOf(searchSource) : null;
      return [{
        ...blank(ts, "navigation"),
        windowId: int(e.windowId),
        tabId,
        ...p,
        url: background ? null : p.url,
        title: null,
        transition,
        searchEngine: search?.engine ?? null,
        searchQuery: search?.query ?? null,
        detail: active === null ? null : { active },
      }];
    }
    case "download":
      return downloadRows(ts, e.download, policy);
    default:
      return [];
  }
}

function downloadRows(ts: number, d: Record<string, any> | null | undefined, policy: HostPolicy): EventRow[] {
  if (!policy.recordDownloads) return [];
  if (!d || typeof d !== "object") return [];
  if (d.incognito === true && policy.skipIncognito) return [];
  const raw = d.finalUrl || d.url;
  const url = sanitizeUrl(raw);
  const domain = domainOf(url);
  const referrer = sanitizeUrl(d.referrer);
  const referrerDomain = domainOf(referrer);
  const excluded = (value: string | null) => domainMatches(value, policy.excludedDomains);
  if (excluded(domain ?? embeddedDomainOf(raw)) || excluded(referrerDomain ?? embeddedDomainOf(d.referrer))) return [];
  // 只留文件名，不留本机目录
  const filename = typeof d.filename === "string" ? d.filename.split(/[\\/]/).pop() : null;
  return [{
    ...blank(ts, "download"),
    url: policy.urlDetail === "domain" ? originOnly(url) : url,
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
    try {
      db.exec("ROLLBACK");
    } catch {
      // COMMIT 失败时 SQLite 可能已经自动回滚，没有可回滚的事务了
    }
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
