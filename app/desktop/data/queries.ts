import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { normalizeDomainRule } from "../shared/browser-url.js";
import { openDatabase, searchIds } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";

const FRAME_COLUMNS = "id, captured_at, file_path, app_id, ocr_text, device_id, starred, note, ocr_regions, file_size, window_title";
/** 不带 OCR 区域坐标（约占一行的 3/4）：时间线整天拉取用；命中框只在搜索结果里画，搜索走 search_frames */
const FRAME_COLUMNS_NO_REGIONS = FRAME_COLUMNS.replace("ocr_regions", "NULL AS ocr_regions");
const MESSAGE_COLUMNS = "id, role, content, parts_json, created_at";

export function frameRow(row: any) {
  return {
    id: Number(row.id),
    capturedAt: Number(row.captured_at),
    absPath: join(dataDir(), row.file_path),
    appId: row.app_id ?? null,
    ocrText: row.ocr_text ?? null,
    deviceId: row.device_id,
    starred: Number(row.starred) !== 0,
    note: row.note ?? null,
    ocrRegions: row.ocr_regions ?? null,
    fileSize: Number(row.file_size),
    windowTitle: (row.window_title as string | null | undefined) ?? null,
  };
}

function storedMessage(row: any) {
  return {
    id: Number(row.id),
    role: row.role,
    content: row.content,
    partsJson: row.parts_json ?? null,
    createdAt: Number(row.created_at),
  };
}

function conversationRow(row: any) {
  return {
    id: Number(row.id),
    title: row.title,
    model: row.model ?? null,
    updatedAt: Number(row.updated_at),
    messageCount: Number(row.message_count),
  };
}

function withDatabase<T>(action: (db: DatabaseSync) => T): T {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function dayRange(day: string): [number, number] {
  const start = new Date(`${day}T00:00:00`).getTime();
  if (!Number.isFinite(start)) throw new Error("time");
  return [start, start + 24 * 3600 * 1000];
}

/* ---------------- 应用详情页（app_detail）与按窗口筛选 ---------------- */

/**
 * 使用时长的估算：每一帧算到同一设备的下一帧为止，单次最多算这么久。
 * 引擎按间隔截图、画面没变就不存（感知哈希去重），所以相邻两帧的间隔就是「这一屏停留了多久」；
 * 离开电脑、锁屏、暂停录制时间隔会很长，封顶免得把离开的时间算进去。
 * 本机实测（30 天 1.4 万帧）间隔 p95 ≈ 35 秒、p99 ≈ 2.3 分钟。
 */
export const USAGE_GAP_CAP_MS = 120_000;
/** 应用详情的统计窗口：含今天的 30 个本地日 */
const DETAIL_DAYS = 30;
/** 常用窗口最多带回几个 */
const DETAIL_WINDOWS = 40;
/** 相关动态最多带回几条 */
const DETAIL_SEGMENTS = 12;

/** 不可见的方向 / 零宽字符：Telegram 这类窗口标题里夹着 U+200E，同一个聊天会被拆成看起来一样的两组 */
const INVISIBLE_MARKS = /[​-‏‪-‮⁠-⁩﻿]/g;

/**
 * 窗口标题的分组键：去掉不可见字符、合并空白、去掉开头 / 结尾的未读计数
 * （「(3) Inbox」「[2] 群聊」「聊天 @ 账号 (37085)」），截到 200 字。没有标题 = 空串。
 * 应用详情的「常用窗口」按它聚合，点一行筛选截图时也按它匹配（注册成 SQL 函数 sm_title_key）。
 */
export function titleKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(INVISIBLE_MARKS, "").replace(/\s+/g, " ").trim();
  s = s.replace(/^[([]\d{1,6}\+?[)\]]\s*/, "").replace(/\s*\(\d{1,6}\+?\)$/, "").trim();
  return s.length > 200 ? s.slice(0, 200) : s;
}

/** 在这个连接上注册 sm_title_key（每次 withDatabase 都是新连接） */
function registerTitleKey(db: DatabaseSync) {
  db.function("sm_title_key", { deterministic: true }, (raw) => titleKey(raw));
}

/** 按窗口筛选的条件：titleKey 是字符串时才筛（空串 = 没有窗口标题的帧） */
function titleFilter(db: DatabaseSync, key: unknown): { sql: string; params: string[] } {
  if (typeof key !== "string") return { sql: "", params: [] };
  registerTitleKey(db);
  return { sql: " AND sm_title_key(window_title) = ?", params: [key] };
}

const pad2 = (n: number) => String(n).padStart(2, "0");
/** 本地日期键 YYYY-MM-DD（与 SQLite date(..., 'localtime') 一致） */
const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
/** now 所在本地日往前 back 天的本地零点（逐日构造 Date，跨夏令时也对） */
const localMidnight = (now: number, back = 0) => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
};

type Usage = { frames: number; ms: number };
const usage = (): Usage => ({ frames: 0, ms: 0 });

/** 与 segments.ts 同义：没被合并进别的段（或合并目标已不存在）的根段、有能显示的归纳结果 */
const ROOT_SEGMENT = `(s.merged_into_id IS NULL OR s.merged_into_id <= 0
  OR NOT EXISTS (SELECT 1 FROM segments root WHERE root.id = s.merged_into_id))`;
const USABLE_RESULT = `(
  (r.output_text IS NOT NULL AND LOWER(TRIM(r.output_text)) NOT IN ('', 'null'))
  OR (r.structured_json IS NOT NULL AND LOWER(TRIM(r.structured_json)) NOT IN ('', 'null'))
)`;

/**
 * 应用详情页一次取齐（同一个读事务）：
 * - total：全部历史的帧数 / 占用 / 首次 / 最近 / 活跃天数（覆盖索引 idx_screenshots_app_time）；
 * - today / week / month、daily（近 30 天有记录的日子）、hours（近 30 天按小时）：帧数 + 估算的使用时长；
 * - windows：近 30 天按窗口标题（titleKey）聚合，按时长降序；
 * - related：这个应用占了一成以上画面的已归纳动态（最新在前）。
 * 时长要「下一帧」：对这个应用近 30 天的每一帧，在 idx_screenshots_time (device_id, captured_at) 里找同设备的下一帧，
 * 代价跟着这个应用的帧数走，不用把全部应用的帧都拉出来排一遍。
 */
function appDetail(db: DatabaseSync, appId: string, now: number) {
  const since = localMidnight(now, DETAIL_DAYS - 1);
  const weekStart = localMidnight(now, 6);
  const todayStart = localMidnight(now);

  const t = db.prepare(`
    SELECT count(*) AS n, coalesce(sum(file_size),0) AS bytes, min(captured_at) AS first, max(captured_at) AS last,
           count(DISTINCT date(captured_at/1000, 'unixepoch', 'localtime')) AS days
    FROM screenshots WHERE app_id = ?
  `).get(appId)!;

  const today = usage();
  const week = usage();
  const month = usage();
  const hours = Array.from({ length: 24 }, usage);
  const daily = new Map<string, Usage>();
  const windows = new Map<string, Usage & { lastAt: number }>();
  const rows = db.prepare(`
    SELECT s.captured_at AS t, s.window_title AS title,
      (SELECT n.captured_at FROM screenshots n
        WHERE n.device_id = s.device_id AND n.captured_at > s.captured_at
        ORDER BY n.captured_at LIMIT 1) AS next
    FROM screenshots s WHERE s.app_id = ? AND s.captured_at >= ? AND s.captured_at <= ?
  `).iterate(appId, since, now);
  for (const row of rows) {
    const at = Number(row.t);
    const next = row.next == null ? now : Number(row.next);
    const ms = Math.min(USAGE_GAP_CAP_MS, Math.max(0, next - at));
    const add = (u: Usage) => {
      u.frames += 1;
      u.ms += ms;
    };
    add(month);
    if (at >= weekStart) add(week);
    if (at >= todayStart) add(today);
    add(hours[new Date(at).getHours()]);
    const day = localDay(at);
    let d = daily.get(day);
    if (!d) daily.set(day, (d = usage()));
    add(d);
    const key = titleKey(row.title);
    let w = windows.get(key);
    if (!w) windows.set(key, (w = { ...usage(), lastAt: at }));
    add(w);
    if (at > w.lastAt) w.lastAt = at;
  }

  // 相关动态：从这个应用第一次出现以后的段里，按开始时间倒序找，够数就停
  const related: {
    id: number;
    startTime: number;
    endTime: number;
    merged: boolean;
    outputText: string | null;
    structuredJson: string | null;
    categories: string | null;
    appFrames: number;
    allFrames: number;
  }[] = [];
  if (t.first != null) {
    const countAll = db.prepare(`
      SELECT count(*) AS n FROM screenshots
      WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ? AND captured_at < ?
    `);
    const segs = db.prepare(`
      SELECT s.id, s.start_time, s.end_time, s.merged_flag, r.output_text, r.structured_json, r.categories,
        (SELECT count(*) FROM screenshots x
          WHERE x.app_id = ?1 AND x.captured_at >= s.start_time AND x.captured_at < s.end_time) AS app_frames
      FROM segments s JOIN segment_results r ON r.segment_id = s.id
      WHERE s.status = 'completed' AND s.end_time > ?2 AND ${ROOT_SEGMENT} AND ${USABLE_RESULT}
      ORDER BY s.start_time DESC
    `).iterate(appId, Number(t.first));
    for (const s of segs) {
      const appFrames = Number(s.app_frames);
      if (appFrames < 2) continue;
      const allFrames = Number(countAll.get(s.start_time, s.end_time)!.n);
      if (allFrames > 0 && appFrames / allFrames < 0.1) continue;
      related.push({
        id: Number(s.id),
        startTime: Number(s.start_time),
        endTime: Number(s.end_time),
        merged: Number(s.merged_flag) !== 0,
        outputText: (s.output_text as string | null) ?? null,
        structuredJson: (s.structured_json as string | null) ?? null,
        categories: (s.categories as string | null) ?? null,
        appFrames,
        allFrames: Math.max(allFrames, appFrames),
      });
      if (related.length >= DETAIL_SEGMENTS) break;
    }
  }

  const windowList = [...windows.entries()]
    .map(([key, w]) => ({ key, ...w }))
    .sort((a, b) => b.ms - a.ms || b.frames - a.frames || b.lastAt - a.lastAt);
  return {
    appId,
    now,
    sinceMs: since,
    capMs: USAGE_GAP_CAP_MS,
    total: {
      frames: Number(t.n),
      bytes: Number(t.bytes),
      firstAt: t.first == null ? null : Number(t.first),
      lastAt: t.last == null ? null : Number(t.last),
      activeDays: Number(t.days),
    },
    today,
    week,
    month,
    daily: [...daily.entries()].map(([day, u]) => ({ day, ...u })).sort((a, b) => a.day.localeCompare(b.day)),
    hours,
    windows: windowList.slice(0, DETAIL_WINDOWS),
    windowCount: windowList.length,
    related,
  };
}

/* ---------------- 浏览器扩展记录（browser_events）：来源、统计、删除范围 ---------------- */

const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * browser_events_stats / delete_browser_events 的范围（WHERE 子句，不带 WHERE）：
 *   { all: true }    全部
 *   { domain }       这个网站及其子域名（规则写法同排除清单：网址、*.x、Unicode 都行），也包括来源是它的下载
 *   { from?, to? }   按 ts，含两端；只给一端就是另一端不设限
 * 什么都没给返回 null；domain 不是网站时抛错。
 */
export function browserEventScope(args: any): { sql: string; params: SQLInputValue[] } | null {
  if (args?.all === true) return { sql: "1 = 1", params: [] };
  if (args?.domain !== undefined && args?.domain !== null) {
    const domain = normalizeDomainRule(args.domain);
    if (!domain) throw new Error("不是有效的网站");
    const suffix = `.${domain}`;
    const referrer = "CASE WHEN kind = 'download' AND json_valid(detail_json) THEN json_extract(detail_json, '$.referrerDomain') END";
    return {
      sql: `(domain = ? OR substr(domain, ?) = ? OR ${referrer} = ? OR substr(${referrer}, ?) = ?)`,
      params: [domain, -suffix.length, suffix, domain, -suffix.length, suffix],
    };
  }
  const from = finite(args?.from);
  const to = finite(args?.to);
  if (from === null && to === null) return null;
  const parts: string[] = [];
  const params: SQLInputValue[] = [];
  if (from !== null) {
    parts.push("ts >= ?");
    params.push(from);
  }
  if (to !== null) {
    parts.push("ts <= ?");
    params.push(to);
  }
  return { sql: parts.join(" AND "), params };
}

const parseDetail = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
const detailText = (detail: Record<string, unknown> | null, key: string) =>
  typeof detail?.[key] === "string" ? (detail[key] as string) : null;

/** 一个来源的累计：行数、最近收到时间、最近一行 / 最近一次 hello / 最近一行带浏览器名的 id、按类型的行数 */
type SourceAgg = {
  rows: number;
  lastReceivedAt: number;
  lastId: number;
  helloId: number | null;
  browserId: number | null;
  kinds: Record<string, number>;
};

/**
 * browser_sources 的累计缓存（数据 worker 进程内）。设置页「浏览器」每 5 秒轮询一次连接状态，browser_events 不设上限地增长
 * （默认不过期，每次导航都有一行），每次都整表 GROUP BY 会一直占着数据 worker。宿主只往表里追加（AUTOINCREMENT 的 id 只增不减），
 * 所以记下读到的最大 id，之后只读 id 更大的新行（按主键的范围查找）。
 * 删行都在这个 worker 里（deleteBrowserEventsKeepingExclusions），删完调 invalidateBrowserSourcesCache；
 * 另外最小 / 最大 id 对不上（别处删了行、换了库）或超过 SOURCES_CACHE_TTL_MS 时整表重算一次兜底。
 */
type SourcesCache = { path: string; minId: number; maxId: number; builtAt: number; sources: Map<string, SourceAgg> };
let sourcesCache: SourcesCache | null = null;
const SOURCES_CACHE_TTL_MS = 10 * 60_000;

/** 删过 browser_events 的行之后调：下一次 browser_sources / browser_events_stats 整表重算 */
export function invalidateBrowserSourcesCache(): void {
  sourcesCache = null;
}

const maxNumber = (a: number | null, b: unknown): number | null => (b == null ? a : a === null ? Number(b) : Math.max(a, Number(b)));

/** id > afterId 的行按来源、类型累计进 into，返回读到的最大 id */
function scanSources(db: DatabaseSync, afterId: number, into: Map<string, SourceAgg>): number {
  let maxId = afterId;
  for (const row of db.prepare(`
    SELECT source, kind, count(*) AS n, max(received_at) AS last_received_at, max(id) AS last_id,
           max(CASE WHEN kind = 'hello' THEN id END) AS hello_id,
           max(CASE WHEN browser IS NOT NULL THEN id END) AS browser_id
    FROM browser_events WHERE id > ? GROUP BY source, kind
  `).all(afterId)) {
    const source = String(row.source);
    let agg = into.get(source);
    if (!agg) into.set(source, (agg = { rows: 0, lastReceivedAt: -Infinity, lastId: 0, helloId: null, browserId: null, kinds: {} }));
    const n = Number(row.n);
    const kind = String(row.kind);
    agg.rows += n;
    agg.kinds[kind] = (agg.kinds[kind] ?? 0) + n;
    agg.lastReceivedAt = Math.max(agg.lastReceivedAt, Number(row.last_received_at));
    agg.lastId = Math.max(agg.lastId, Number(row.last_id));
    agg.helloId = maxNumber(agg.helloId, row.hello_id);
    agg.browserId = maxNumber(agg.browserId, row.browser_id);
    maxId = Math.max(maxId, Number(row.last_id));
  }
  return maxId;
}

/** 当前的按来源累计：有缓存时只读新行 */
function sourceAggregates(db: DatabaseSync): Map<string, SourceAgg> {
  const path = join(dataDir(), "screenmemo.db");
  const now = Date.now();
  const minId = Number(db.prepare("SELECT min(id) AS v FROM browser_events").get()?.v ?? 0);
  const maxId = Number(db.prepare("SELECT max(id) AS v FROM browser_events").get()?.v ?? 0);
  const cache = sourcesCache;
  // 缓存时表是空的（minId 记 0）：之后有了行，从头读起也只是读新行
  const sameRows = cache !== null && maxId >= cache.maxId && (cache.minId === 0 || minId <= cache.minId);
  if (cache && sameRows && cache.path === path && now - cache.builtAt < SOURCES_CACHE_TTL_MS) {
    if (maxId > cache.maxId) cache.maxId = scanSources(db, cache.maxId, cache.sources);
    if (cache.minId === 0) cache.minId = minId;
    return cache.sources;
  }
  const sources = new Map<string, SourceAgg>();
  sourcesCache = { path, minId, maxId: scanSources(db, 0, sources), builtAt: now, sources };
  return sources;
}

/** 每个来源现在表里最近一次 hello 的 id（没有 hello 的来源不列）；走 sourceAggregates 的缓存，不整表扫描 */
export function latestHelloIds(db: DatabaseSync): Map<string, number> {
  const out = new Map<string, number>();
  for (const [source, agg] of sourceAggregates(db)) if (agg.helloId !== null) out.set(source, agg.helloId);
  return out;
}

/**
 * 每个扩展来源（一个浏览器配置一个 source）一行：浏览器、版本（取最近一次 hello）、最近一行的收到时间和类型、行数。
 * 是否在线由调用方按 lastReceivedAt / lastKind 判断（checkpoint 每 5 分钟一次，就是心跳）。
 * 额外带上 protocol（扩展协议版本）、deviceId 和按类型的行数 kinds（只给诊断用）。不带网址、标题。
 * 最近一次 hello 被清除记录、历史过期删掉时，用删之前留下的那一份（browser_source_hello，segments.ts keepLatestHellos）；
 * 表里还有更新的 hello 就用表里的。
 * 累计走 sourceAggregates 的缓存：轮询时只读新行，加上每个来源三次按主键的查找。
 */
function browserSources(db: DatabaseSync) {
  const groups = [...sourceAggregates(db).entries()]
    .sort(([a, x], [b, y]) => y.lastReceivedAt - x.lastReceivedAt || (a < b ? -1 : a > b ? 1 : 0));
  const byId = db.prepare("SELECT kind, browser, device_id, detail_json FROM browser_events WHERE id = ?");
  const kept = new Map(db.prepare("SELECT source, hello_id, browser, detail_json FROM browser_source_hello").all()
    .map((row) => [String(row.source), row]));
  return groups.map(([source, group]) => {
    const last = byId.get(group.lastId);
    const saved = kept.get(source);
    const hello = saved && (group.helloId === null || Number(saved.hello_id) > group.helloId)
      ? saved
      : group.helloId === null ? undefined : byId.get(group.helloId);
    const branded = group.browserId === null ? undefined : byId.get(group.browserId);
    const detail = parseDetail(hello?.detail_json);
    return {
      source,
      browser: (branded?.browser as string | null | undefined) ?? (saved?.browser as string | null | undefined) ?? null,
      browserVersion: detailText(detail, "browserVersion"),
      extensionVersion: detailText(detail, "extensionVersion"),
      incognitoAllowed: typeof detail?.incognitoAllowed === "boolean" ? detail.incognitoAllowed : null,
      // 最近这段会话只写守卫要用的行（宿主说不准这个浏览器是不是「记录范围」里排除的那个，session.ts guardRows）
      guardOnly: detail?.guardOnly === true,
      lastReceivedAt: group.lastReceivedAt,
      lastKind: last ? String(last.kind) : null,
      rows: group.rows,
      protocol: typeof detail?.protocol === "number" ? detail.protocol : null,
      deviceId: (last?.device_id as string | null | undefined) ?? null,
      kinds: { ...group.kinds },
    };
  });
}

/**
 * browser_events_stats：条数、最早 / 最晚的 ts、按类型的条数 byKind（诊断里的「events by kind」和「没有导航事件」提示要它）。
 * 不带范围时条数和 byKind 取 sourceAggregates 的累计（不整表扫描），最早 / 最晚走 ts 索引；带范围时一条 GROUP BY kind。
 */
function browserEventsStats(db: DatabaseSync, args: any) {
  const scope = browserEventScope(args);
  const byKind: Record<string, number> = {};
  let count = 0;
  let earliest: number | null = null;
  let latest: number | null = null;
  if (!scope) {
    for (const agg of sourceAggregates(db).values()) {
      count += agg.rows;
      for (const [kind, n] of Object.entries(agg.kinds)) byKind[kind] = (byKind[kind] ?? 0) + n;
    }
    // min、max 分两条查询：一条里同时要两个时 SQLite 不走索引
    const lo = db.prepare("SELECT min(ts) AS v FROM browser_events").get()?.v;
    const hi = db.prepare("SELECT max(ts) AS v FROM browser_events").get()?.v;
    earliest = lo == null ? null : Number(lo);
    latest = hi == null ? null : Number(hi);
  } else {
    for (const row of db.prepare(`SELECT kind, count(*) AS n, min(ts) AS earliest, max(ts) AS latest
      FROM browser_events WHERE ${scope.sql} GROUP BY kind`).all(...scope.params)) {
      const n = Number(row.n);
      count += n;
      byKind[String(row.kind)] = n;
      earliest = earliest === null ? Number(row.earliest) : Math.min(earliest, Number(row.earliest));
      latest = latest === null ? Number(row.latest) : Math.max(latest, Number(row.latest));
    }
  }
  return { count, earliest, latest, byKind };
}

export const queryCommands: Record<string, (args: any) => any> = {
  home_stats: () => withDatabase((db) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const total = db.prepare("SELECT count(*) AS count, max(captured_at) AS last FROM screenshots").get()!;
    const todayCount = db.prepare("SELECT count(*) AS count FROM screenshots WHERE captured_at >= ?").get(today.getTime())!;
    const devices = db.prepare(`
      SELECT d.id, d.name, d.platform, count(s.id) AS count
      FROM devices d LEFT JOIN screenshots s ON s.device_id = d.id
      GROUP BY d.id ORDER BY count(s.id) DESC
    `).all().map((row) => ({ id: row.id, name: row.name, platform: row.platform, count: Number(row.count) }));
    const days = db.prepare(`
      SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*) AS count
      FROM screenshots GROUP BY day ORDER BY day DESC
    `).all().map((row) => ({ day: row.day, count: Number(row.count) }));
    const usage = db.prepare(`
      SELECT count(DISTINCT app_id) AS apps, coalesce(sum(file_size),0) AS bytes,
             coalesce(sum(starred <> 0),0) AS starred
      FROM screenshots
    `).get()!;
    return {
      totalCount: Number(total.count),
      todayCount: Number(todayCount.count),
      lastCapturedAt: total.last == null ? null : Number(total.last),
      devices,
      days,
      dayCount: days.length,
      appCount: Number(usage.apps),
      totalSize: Number(usage.bytes),
      starredCount: Number(usage.starred),
    };
  }),

  browser_sources: () => withDatabase(browserSources),

  // 浏览器记录的条数、最早 / 最晚时间（ts）和按类型的条数 byKind。
  // 可选 { domain } 或 { from, to }：只数这个范围（例如删除前的「N 条」）
  browser_events_stats: (args = {}) => withDatabase((db) => browserEventsStats(db, args)),

  storage_stats: () => withDatabase((db) => db.prepare(`
    SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day,
           count(*) AS count, coalesce(sum(file_size),0) AS bytes
    FROM screenshots GROUP BY day ORDER BY day DESC LIMIT 30
  `).all().map((row) => ({ day: row.day, count: Number(row.count), bytes: Number(row.bytes) }))),

  // all: true → 整天全部帧（活动条 / 右栏 / 小时分组要的是全天，不能停在 1000 行）；
  // regions: false → 不带 OCR 区域坐标，整天拉取时把载荷压到约 1/4
  day_frames: (args) => withDatabase((db) => {
    const [start, end] = dayRange(args.day);
    const columns = args.regions === false ? FRAME_COLUMNS_NO_REGIONS : FRAME_COLUMNS;
    return db.prepare(`
      SELECT ${columns} FROM screenshots
      WHERE captured_at >= ? AND captured_at < ?
      ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(start, end, args.all ? -1 : args.limit ?? 1000, args.offset ?? 0).map(frameRow);
  }),

  search_frames: (args) => withDatabase((db) => {
    const ids = searchIds(db, args.query, args.limit ?? 200, args.offset ?? 0);
    if (ids.length === 0) return [];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE id IN (${ids.map(() => "?").join(",")})
      ORDER BY captured_at DESC, id DESC
    `).all(...ids).map(frameRow);
  }),

  // titleKey（可选，见 titleKey()）：只要这个窗口的帧
  frames_in_range: (args) => withDatabase((db) => {
    const appFilter = args.appId == null ? "" : " AND app_id = ?";
    const title = titleFilter(db, args.titleKey);
    const params = [
      args.startMs,
      args.endMs,
      ...(args.appId == null ? [] : [args.appId]),
      ...title.params,
      args.limit ?? 2000,
      args.offset ?? 0,
    ];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE captured_at >= ? AND captured_at < ?${appFilter}${title.sql}
      ORDER BY captured_at ASC, id ASC LIMIT ? OFFSET ?
    `).all(...params).map(frameRow);
  }),

  frames_by_ids: (args) => withDatabase((db) => {
    const ids: number[] = args.ids;
    if (ids.length === 0) return [];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE id IN (${ids.map(() => "?").join(",")})
      ORDER BY captured_at ASC, id ASC
    `).all(...ids).map(frameRow);
  }),

  app_stats: () => withDatabase((db) => db.prepare(`
    SELECT coalesce(app_id, '') AS app_id, count(*) AS count,
           coalesce(sum(file_size),0) AS total_size, coalesce(max(captured_at),0) AS last_captured_at
    FROM screenshots GROUP BY app_id ORDER BY max(captured_at) DESC
  `).all().map((row) => ({
    appId: row.app_id,
    count: Number(row.count),
    totalSize: Number(row.total_size),
    lastCapturedAt: Number(row.last_captured_at),
  }))),

  // 应用页一次往返取齐：每个应用的统计、近 30 天逐日帧数（sinceMs 起）、每个应用的最近一帧。
  // 都走 idx_screenshots_app_time (app_id, captured_at, file_size)：统计与逐日是覆盖索引扫描（不回表），
  // 最近一帧先在索引里求每个应用的 max(captured_at)，再按 (app_id, captured_at) 回表 K 次。
  // 三条放进同一个读事务，拿到同一份快照。
  app_overview: (args = {}) => withDatabase((db) => {
    const sinceMs = Number(args.sinceMs) || 0;
    db.exec("BEGIN");
    try {
      const apps = db.prepare(`
        SELECT coalesce(app_id, '') AS app_id, count(*) AS count, coalesce(sum(file_size),0) AS total_size,
               max(captured_at) AS last_captured_at, min(captured_at) AS first_captured_at,
               count(DISTINCT date(captured_at/1000, 'unixepoch', 'localtime')) AS active_days
        FROM screenshots GROUP BY app_id
      `).all().map((row) => ({
        appId: String(row.app_id),
        count: Number(row.count),
        totalSize: Number(row.total_size),
        lastCapturedAt: Number(row.last_captured_at),
        firstCapturedAt: Number(row.first_captured_at),
        activeDays: Number(row.active_days),
      }));
      const daily = db.prepare(`
        SELECT coalesce(app_id, '') AS app_id, date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*) AS count
        FROM screenshots WHERE captured_at >= ? GROUP BY app_id, day
      `).all(sinceMs).map((row) => ({ appId: String(row.app_id), day: String(row.day), count: Number(row.count) }));
      // 同一毫秒有两帧时保留 id 大的那一帧
      const latestBy = new Map<string, ReturnType<typeof frameRow>>();
      for (const row of db.prepare(`
        SELECT s.id, s.captured_at, s.file_path, s.app_id, s.ocr_text, s.device_id, s.starred, s.note,
               NULL AS ocr_regions, s.file_size, s.window_title
        FROM (SELECT app_id, max(captured_at) AS m FROM screenshots GROUP BY app_id) g
        JOIN screenshots s ON s.app_id IS g.app_id AND s.captured_at = g.m
      `).all()) {
        const frame = frameRow(row);
        const key = frame.appId ?? "";
        const prev = latestBy.get(key);
        if (!prev || frame.id > prev.id) latestBy.set(key, frame);
      }
      return { apps, daily, latest: [...latestBy.values()] };
    } finally {
      db.exec("COMMIT");
    }
  }),

  // titleKey（可选）：只数这个窗口（titleKey 相同）的帧——应用详情页按窗口筛选截图
  app_days: (args) => withDatabase((db) => {
    const filter = titleFilter(db, args.titleKey);
    return db.prepare(`
      SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*) AS count
      FROM screenshots WHERE app_id = ?${filter.sql} GROUP BY day ORDER BY day DESC
    `).all(args.appId, ...filter.params).map((row) => ({ day: row.day, count: Number(row.count) }));
  }),

  app_detail: (args) => withDatabase((db) => {
    db.exec("BEGIN");
    try {
      return appDetail(db, String(args.appId ?? ""), Number(args.now) || Date.now());
    } finally {
      db.exec("COMMIT");
    }
  }),

  set_star: (args) => withDatabase((db) => {
    const result = db.prepare("UPDATE screenshots SET starred = ? WHERE id = ?").run(args.starred ? 1 : 0, args.id);
    if (Number(result.changes) !== 1) throw new Error("帧不存在");
  }),

  set_note: (args) => withDatabase((db) => {
    const result = db.prepare("UPDATE screenshots SET note = ? WHERE id = ?").run(args.note.trim() || null, args.id);
    if (Number(result.changes) !== 1) throw new Error("帧不存在");
  }),

  favorite_frames: (args = {}) => withDatabase((db) => db.prepare(`
    SELECT ${FRAME_COLUMNS} FROM screenshots
    WHERE starred = 1 ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(args.limit ?? 2000, args.offset ?? 0).map(frameRow)),

  list_conversations: (args = {}) => withDatabase((db) => {
    const select = `
      SELECT c.id, c.title, c.model, c.updated_at,
             (SELECT count(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count
      FROM ai_conversations c
    `;
    if (args.conversationId != null) {
      const row = db.prepare(`${select} WHERE c.id = ?`).get(args.conversationId);
      return { items: row ? [conversationRow(row)] : [], hasMore: false, nextCursor: null };
    }
    const limit = args.limit ?? 30;
    const query = String(args.query ?? "").trim().toLowerCase();
    const conditions: string[] = [];
    const params: any[] = [];
    if (query) {
      conditions.push("instr(lower(c.title), ?) > 0");
      params.push(query);
    }
    if (args.beforeUpdatedAt != null && args.beforeId != null) {
      conditions.push("(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))");
      params.push(args.beforeUpdatedAt, args.beforeUpdatedAt, args.beforeId);
    }
    params.push(limit + 1);
    const rows = db.prepare(`
      ${select}
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY c.updated_at DESC, c.id DESC LIMIT ?
    `).all(...params);
    const items = rows.slice(0, limit).map(conversationRow);
    const hasMore = rows.length > limit;
    const last = items.at(-1);
    return {
      items,
      hasMore,
      nextCursor: hasMore && last ? { updatedAt: last.updatedAt, id: last.id } : null,
    };
  }),

  create_conversation: (args = {}) => withDatabase((db) => {
    const now = Date.now();
    return Number(db.prepare(`
      INSERT INTO ai_conversations (title, model, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(args.title ?? "", args.model ?? null, now, now).lastInsertRowid);
  }),

  load_messages: (args) => withDatabase((db) => {
    const limit = args.limit ?? 50;
    const before = args.beforeId != null;
    const params = before ? [args.conversationId, args.beforeId, limit + 1] : [args.conversationId, limit + 1];
    const rows = db.prepare(`
      SELECT ${MESSAGE_COLUMNS} FROM ai_messages
      WHERE conversation_id = ?${before ? " AND id < ?" : ""}
      ORDER BY id DESC LIMIT ?
    `).all(...params);
    const messages = rows.slice(0, limit).reverse().map(storedMessage);
    const hasMore = rows.length > limit;
    return { messages, hasMore, nextBeforeId: hasMore && messages.length ? messages[0].id : null };
  }),

  save_messages: (args) => withDatabase((db) => transaction(db, () => {
    const conversation = db.prepare("SELECT title FROM ai_conversations WHERE id = ?").get(args.conversationId);
    if (!conversation) throw new Error("会话不存在");
    const now = Date.now();
    const find = db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM ai_messages WHERE conversation_id = ? AND id = ?`);
    const insert = db.prepare(`
      INSERT INTO ai_messages (conversation_id, role, content, parts_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const update = db.prepare(`
      UPDATE ai_messages SET role = ?, content = ?, parts_json = ?, created_at = ?
      WHERE conversation_id = ? AND id = ?
    `);
    const saved = args.messages.map((message: any, index: number) => {
      let id = Number(message.id ?? 0);
      const previous = id > 0 ? find.get(args.conversationId, id) : undefined;
      if (id > 0 && !previous) throw new Error("消息不存在");
      const createdAt = Number(message.createdAt) > 0
        ? Number(message.createdAt)
        : previous ? Number(previous.created_at) : now + index;
      if (previous) {
        update.run(message.role, message.content, message.partsJson ?? null, createdAt, args.conversationId, id);
      } else {
        id = Number(insert.run(args.conversationId, message.role, message.content, message.partsJson ?? null, createdAt).lastInsertRowid);
      }
      return storedMessage(find.get(args.conversationId, id));
    });
    if (!String(conversation.title).trim()) {
      const first = db.prepare("SELECT content FROM ai_messages WHERE conversation_id = ? AND role = 'user' ORDER BY id ASC LIMIT 1").get(args.conversationId);
      if (first) {
        db.prepare("UPDATE ai_conversations SET title = ? WHERE id = ?")
          .run([...String(first.content)].slice(0, 30).join(""), args.conversationId);
      }
    }
    db.prepare("UPDATE ai_conversations SET updated_at = ? WHERE id = ?").run(now, args.conversationId);
    return saved;
  })),

  load_conversation_context: (args) => withDatabase((db) => {
    const row = db.prepare("SELECT context_json FROM ai_conversations WHERE id = ?").get(args.conversationId);
    if (row?.context_json != null) return JSON.parse(String(row.context_json));
    return db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM ai_messages WHERE conversation_id = ? ORDER BY id ASC`)
      .all(args.conversationId).map(storedMessage);
  }),

  save_conversation_context: (args) => withDatabase((db) => {
    const result = db.prepare("UPDATE ai_conversations SET context_json = ? WHERE id = ?")
      .run(JSON.stringify(args.messages), args.conversationId);
    if (Number(result.changes) !== 1) throw new Error("会话不存在");
  }),

  truncate_conversation_messages: (args) => withDatabase((db) => transaction(db, () => {
    db.prepare("DELETE FROM ai_messages WHERE conversation_id = ? AND id > ?").run(args.conversationId, args.afterId);
    db.prepare("UPDATE ai_conversations SET context_json = NULL, summary = NULL, summary_tokens = 0, updated_at = ? WHERE id = ?")
      .run(Date.now(), args.conversationId);
  })),

  save_conversation_summary: (args) => withDatabase((db) => {
    db.prepare(`
      UPDATE ai_conversations SET summary = ?, summary_tokens = ?,
      compaction_count = compaction_count + 1, updated_at = ? WHERE id = ?
    `).run(args.summary, args.summaryTokens, Date.now(), args.conversationId);
  }),

  load_conversation_summary: (args) => withDatabase((db) =>
    db.prepare("SELECT summary FROM ai_conversations WHERE id = ?").get(args.conversationId)?.summary ?? null),

  save_tool_call: (args) => withDatabase((db) => {
    const call = args.call;
    db.prepare(`
      INSERT INTO ai_tool_calls (conversation_id, tool_name, arguments_json, result_summary, duration_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(args.conversationId, call.toolName, call.argumentsJson ?? null, call.resultSummary ?? null, call.durationMs ?? null, Date.now());
  }),

  rename_conversation: (args) => withDatabase((db) => {
    db.prepare("UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ?")
      .run(args.title, Date.now(), args.conversationId);
  }),

  delete_conversation: (args) => withDatabase((db) => transaction(db, () => {
    db.prepare("DELETE FROM ai_messages WHERE conversation_id = ?").run(args.conversationId);
    db.prepare("DELETE FROM ai_conversations WHERE id = ?").run(args.conversationId);
  })),
};
