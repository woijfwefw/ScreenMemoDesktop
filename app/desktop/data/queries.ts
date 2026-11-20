import { join } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches, normalizeDomainRule } from "../shared/browser-url.js";
import { readConfig } from "../shared/config.js";
import { searchIds } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";
import { withDatabase } from "./connection.js";

const FRAME_COLUMNS = "id, captured_at, file_path, app_id, ocr_text, device_id, starred, note, ocr_regions, file_size, window_title";
/** 不带 OCR 区域坐标（约占一行的 3/4）：时间线整天拉取用；命中框只在搜索结果里画，搜索走 search_frames */
const FRAME_COLUMNS_NO_REGIONS = FRAME_COLUMNS.replace("ocr_regions", "NULL AS ocr_regions");
const MESSAGE_COLUMNS = "id, role, content, parts_json, created_at";

export function frameRow(row: any) {
  return frameRowIn(dataDir(), row);
}

/** 一批行在循环外取一次 dataDir()：查询里写 .map(frameRows())（frameRow 每行都取一次目录，留给零散的调用和别的模块） */
export function frameRows(directory = dataDir()) {
  return (row: any) => frameRowIn(directory, row);
}

function frameRowIn(directory: string, row: any) {
  return {
    id: Number(row.id),
    capturedAt: Number(row.captured_at),
    absPath: join(directory, row.file_path),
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
    title: String(row.title ?? ""),
    model: row.model ?? null,
    updatedAt: Number(row.updated_at),
    messageCount: Number(row.message_count),
    pinned: Number(row.pinned ?? 0) !== 0,
    source: (row.source as string | null | undefined) ?? null,
  };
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

/** 在这个连接上注册 sm_title_key（不开常驻连接时每次 withDatabase 都是新连接；常驻连接上重复注册只是覆盖同一个函数） */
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

/* ---------------- AI 助手页的会话栏：列表、按内容搜索、置顶、软删除、整段导出 ---------------- */

/**
 * 会话栏一行要的列。c 的列都在 idx_ai_conv_list（只收没删除的对话的覆盖索引，shared/db.ts）里：列表不回表，
 * 不用顺着 context_json（整段模型上下文）的溢出页去读排在它后面的 pinned / source。消息数走 idx_ai_msg_conv。
 */
const CONVERSATION_COLUMNS = `c.id, c.title, c.model, c.updated_at, c.pinned, c.source,
  (SELECT count(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count`;
/** 没有软删除的对话（和 idx_ai_conv_list 的 WHERE 一字不差，查询才用得上那个部分索引） */
const LIVE_CONVERSATION = "c.deleted_at IS NULL";
const DEFAULT_PAGE = 30;
const MAX_PAGE = 200;
/** 第一页另带的置顶对话最多几个（正常人置顶不会到这个数，只防异常数据把一次返回撑大） */
const MAX_PINNED = 500;

type Where = { sql: string[]; params: SQLInputValue[] };

const pageLimit = (value: unknown) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_PAGE) : DEFAULT_PAGE;
};

/** 渲染进程传来的对话 id：正整数，否则当作不存在 */
function conversationId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("会话不存在");
  return id;
}

/** 翻页游标（上一页最后一行的 updated_at、id）：按 (updated_at, id) 倒序，行值比较走 idx_ai_conv_list 的范围 */
function addCursor(where: Where, args: any): void {
  if (args?.beforeUpdatedAt == null || args?.beforeId == null) return;
  const updatedAt = Number(args.beforeUpdatedAt);
  const id = Number(args.beforeId);
  if (!Number.isFinite(updatedAt) || !Number.isFinite(id)) return;
  where.sql.push("(c.updated_at, c.id) < (?, ?)");
  where.params.push(updatedAt, id);
}

function conversationPage(db: DatabaseSync, where: Where, limit: number) {
  const rows = db.prepare(`
    SELECT ${CONVERSATION_COLUMNS} FROM ai_conversations c
    WHERE ${[LIVE_CONVERSATION, ...where.sql].join(" AND ")}
    ORDER BY c.updated_at DESC, c.id DESC LIMIT ?
  `).all(...where.params, limit + 1);
  const items = rows.slice(0, limit).map(conversationRow);
  const hasMore = rows.length > limit;
  const last = items.at(-1);
  return { items, hasMore, nextCursor: hasMore && last ? { updatedAt: last.updatedAt, id: last.id } : null };
}

const escapeLike = (text: string) => text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

/**
 * 「文字里含这个词」的 SQL 条件（不分大小写）。SQLite 的 LIKE 只折叠 ASCII 字母：词里有西里尔、希腊、带重音的拉丁字母这类
 * 分大小写的非 ASCII 字符时，改用这个连接上注册的 sm_fold（JS 的 toLowerCase）两边都转小写再比；中文、日文没有大小写，照旧用 LIKE。
 */
function textContains(db: DatabaseSync, query: string): { sql: (column: string) => string; params: (count: number) => string[] } {
  const unicodeCase = [...query].some((ch) => ch > "\u007f" && ch.toLowerCase() !== ch.toUpperCase());
  if (unicodeCase) {
    db.function("sm_fold", { deterministic: true }, (value) => (typeof value === "string" ? value.toLowerCase() : null));
    const folded = query.toLowerCase();
    return { sql: (column) => `instr(sm_fold(${column}), ?) > 0`, params: (count) => Array(count).fill(folded) };
  }
  const pattern = `%${escapeLike(query)}%`;
  return { sql: (column) => `${column} LIKE ? ESCAPE '\\'`, params: (count) => Array(count).fill(pattern) };
}

/**
 * search_conversations：标题或消息正文里有这个词的对话（正文 = 用户写的话和 AI 的回答文字，即 ai_messages.content；
 * 工具调用和结果在 parts_json 里，不搜）。P0 用 LIKE，按 updated_at 倒序翻页，游标同 list_conversations；软删除的不返回。
 */
function searchConversations(db: DatabaseSync, args: any) {
  const query = String(args?.query ?? "").trim().slice(0, 200);
  const limit = pageLimit(args?.limit);
  if (!query) return conversationPage(db, { sql: [], params: [] }, limit);
  const match = textContains(db, query);
  const where: Where = {
    sql: [`(${match.sql("c.title")} OR EXISTS (SELECT 1 FROM ai_messages m
      WHERE m.conversation_id = c.id AND ${match.sql("m.content")}))`],
    params: match.params(2),
  };
  addCursor(where, args);
  return conversationPage(db, where, limit);
}

/** list_conversations 的旧参数 query：只按标题筛（不分 ASCII 大小写）。按内容搜走 search_conversations */
function listConversations(db: DatabaseSync, args: any) {
  if (args?.conversationId != null) {
    const id = Number(args.conversationId);
    const row = Number.isSafeInteger(id)
      ? db.prepare(`SELECT ${CONVERSATION_COLUMNS} FROM ai_conversations c WHERE c.id = ? AND ${LIVE_CONVERSATION}`).get(id)
      : undefined;
    return { items: row ? [conversationRow(row)] : [], hasMore: false, nextCursor: null };
  }
  const limit = pageLimit(args?.limit);
  const query = String(args?.query ?? "").trim().toLowerCase();
  const where: Where = { sql: [], params: [] };
  if (query) {
    where.sql.push("instr(lower(c.title), ?) > 0");
    where.params.push(query);
  }
  const first = args?.beforeUpdatedAt == null && !query;
  addCursor(where, args);
  const page = conversationPage(db, where, limit);
  if (!first) return page;
  // 第一页另带全部置顶的（会话栏「置顶」组；它们也可能出现在 items 里，调用方按 id 去重）
  const pinned = db.prepare(`
    SELECT ${CONVERSATION_COLUMNS} FROM ai_conversations c
    WHERE ${LIVE_CONVERSATION} AND c.pinned <> 0
    ORDER BY c.updated_at DESC, c.id DESC LIMIT ?
  `).all(MAX_PINNED).map(conversationRow);
  return { ...page, pinned };
}

/** 对话来源只收短的标记（"ask:timeline"、以后的 "automation:12"），别的都当手动开的 */
function conversationSource(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}(:[a-z0-9_-]{1,64})?$/i.test(value) ? value : null;
}

/**
 * 真正删掉对话（连消息、工具调用留痕和「模型上下文」的原文一起：ai_tool_calls 的参数里有检索词，ai_context_texts 里有用户追加的要求、
 * 装的技能和外接 MCP 的说明，不能留孤儿行）。在调用方的事务里跑。返回删掉的对话数。
 */
function deleteConversations(db: DatabaseSync, ids: readonly number[]): number {
  if (ids.length === 0) return 0;
  const messages = db.prepare("DELETE FROM ai_messages WHERE conversation_id = ?");
  const calls = db.prepare("DELETE FROM ai_tool_calls WHERE conversation_id = ?");
  const texts = db.prepare("DELETE FROM ai_context_texts WHERE conversation_id = ?");
  const conversation = db.prepare("DELETE FROM ai_conversations WHERE id = ?");
  let removed = 0;
  for (const id of ids) {
    messages.run(id);
    calls.run(id);
    texts.run(id);
    removed += Number(conversation.run(id).changes);
  }
  return removed;
}

/* ----- 「模型上下文」的大段原文（ai_context_texts；渲染进程 src/pages/ai/api.ts、src/ai/contextManifest.ts 镜像这些上限） ----- */

/** 原文的种类（白名单） */
const CONTEXT_TEXT_KINDS: ReadonlySet<string> = new Set(["system", "tools", "cli-base"]);
/** textHash 的写法：14 位十六进制 + "-" + body 的 UTF-8 字节数 */
const CONTEXT_HASH_RE = /^[0-9a-f]{14}-\d+$/;
/** 一段原文最多这么多 UTF-8 字节：渲染进程已经截好并标了 truncated，这里超了直接拒收，不自己截（存下的要和清单里的 hash 对得上） */
const CONTEXT_TEXT_MAX_BYTES = 256 * 1024;
/** save_context_texts 一次最多几条、load_context_texts 一次最多几个 hash */
const SAVE_CONTEXT_TEXTS_MAX = 16;
const LOAD_CONTEXT_TEXTS_MAX = 32;

/**
 * save_context_texts { conversationId, texts: { hash, kind, body }[] }：同一对话按 hash 去重（INSERT OR IGNORE）。
 * 对话不存在、条数超了、hash 写法不对、hash 里的字节数和 body 对不上、kind 不认识、body 超过上限：整批拒收、报错
 */
function saveContextTexts(db: DatabaseSync, args: any): void {
  const id = conversationId(args?.conversationId);
  const texts: unknown[] = Array.isArray(args?.texts) ? args.texts : [];
  if (texts.length > SAVE_CONTEXT_TEXTS_MAX) throw new Error(`一次最多保存 ${SAVE_CONTEXT_TEXTS_MAX} 段原文`);
  const rows = texts.map((item) => {
    const { hash, kind, body } = (item ?? {}) as Record<string, unknown>;
    if (typeof hash !== "string" || !CONTEXT_HASH_RE.test(hash)) throw new Error("原文的 hash 不对");
    if (typeof kind !== "string" || !CONTEXT_TEXT_KINDS.has(kind)) throw new Error("原文的种类不对");
    if (typeof body !== "string") throw new Error("原文不是文字");
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > CONTEXT_TEXT_MAX_BYTES) throw new Error("原文太长");
    if (Number(hash.slice(hash.indexOf("-") + 1)) !== bytes) throw new Error("原文的 hash 不对");
    return { hash, kind, body };
  });
  transaction(db, () => {
    if (!db.prepare("SELECT 1 AS x FROM ai_conversations WHERE id = ?").get(id)) throw new Error("会话不存在");
    const insert = db.prepare(`
      INSERT OR IGNORE INTO ai_context_texts (conversation_id, hash, kind, body, created_at) VALUES (?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    for (const row of rows) insert.run(id, row.hash, row.kind, row.body, now);
  });
}

/** load_context_texts { conversationId, hashes } → { hash, kind, body }[]：只给这个对话存过的；写法不对的 hash 跳过 */
function loadContextTexts(db: DatabaseSync, args: any): { hash: string; kind: string; body: string }[] {
  const id = conversationId(args?.conversationId);
  const hashes = [...new Set((Array.isArray(args?.hashes) ? args.hashes : []).filter((h: unknown): h is string => typeof h === "string" && CONTEXT_HASH_RE.test(h)))];
  if (hashes.length > LOAD_CONTEXT_TEXTS_MAX) throw new Error(`一次最多读 ${LOAD_CONTEXT_TEXTS_MAX} 段原文`);
  if (hashes.length === 0) return [];
  return db.prepare(`
    SELECT hash, kind, body FROM ai_context_texts
    WHERE conversation_id = ? AND hash IN (SELECT value FROM json_each(?))
  `).all(id, JSON.stringify(hashes)).map((row) => ({ hash: String(row.hash), kind: String(row.kind), body: String(row.body) }));
}

/**
 * purge_deleted_conversations：真正删掉软删除的对话。
 *   { ids }           只删这几个（还没撤销的；撤销了、本来就没删的不动）
 *   { deletedBefore } 只删在这个时刻之前软删除的（启动时清上次没删完的，不碰这次刚删、还在 10 秒撤销期里的）
 *   都不给            全部软删除的
 * 走部分索引 idx_ai_conv_deleted，不整表找。
 */
function purgeDeletedConversations(db: DatabaseSync, args: any): { purged: number } {
  const conditions = ["deleted_at IS NOT NULL"];
  const params: SQLInputValue[] = [];
  if (Array.isArray(args?.ids)) {
    const ids = [...new Set(args.ids.map(Number).filter((id: number) => Number.isSafeInteger(id) && id > 0))] as number[];
    if (ids.length === 0) return { purged: 0 };
    conditions.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(ids));
  }
  const before = Number(args?.deletedBefore);
  if (args?.deletedBefore != null && Number.isFinite(before)) {
    conditions.push("deleted_at < ?");
    params.push(before);
  }
  return transaction(db, () => {
    const ids = db.prepare(`SELECT id FROM ai_conversations INDEXED BY idx_ai_conv_deleted WHERE ${conditions.join(" AND ")}`)
      .all(...params).map((row) => Number(row.id));
    return { purged: deleteConversations(db, ids) };
  });
}

/* ----- 整段导出成 Markdown（主进程 export_conversation 弹保存对话框，内容由这里拼） ----- */

export type ExportLabels = { user: string; assistant: string; untitled: string };
const DEFAULT_LABELS: ExportLabels = { user: "你", assistant: "AI", untitled: "新对话" };

/** 渲染进程传来的标题文字（已按界面语言翻译）：单行、不超过 40 字，坏的用默认 */
function exportLabels(raw: any): ExportLabels {
  const pick = (value: unknown, fallback: string) => {
    if (typeof value !== "string") return fallback;
    const clean = value.replace(/\s+/g, " ").trim();
    return clean && clean.length <= 40 ? clean : fallback;
  };
  return {
    user: pick(raw?.user, DEFAULT_LABELS.user),
    assistant: pick(raw?.assistant, DEFAULT_LABELS.assistant),
    untitled: pick(raw?.untitled, DEFAULT_LABELS.untitled),
  };
}

/** 文件名：去掉 Windows / macOS 不允许的字符和结尾的点、空格，最多 80 字；避开 CON、NUL 这类保留名 */
export function exportFileName(title: string, fallback = "chat"): string {
  let name = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  name = [...name].slice(0, 80).join("").replace(/[. ]+$/, "").trim();
  if (!name) name = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) name = `_${name}`;
  return `${name}.md`;
}

/** 本地时间 YYYY-MM-DD HH:mm（数字写法，不随界面语言变；导出文件给谁看都读得懂） */
const localStamp = (ms: number) => {
  const d = new Date(ms);
  return `${localDay(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const localClock = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** 围栏代码块（``` 或 ~~~ 开头，同样的围栏结束；没结束的到文末） */
const FENCE = /^[ \t]*(`{3,}|~{3,})([^\n]*)\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm;
/** 只给界面用、导出时去掉的代码块（围栏开头的第一个词） */
const UI_FENCE = /^(?:followups|timeline)-v1(?![\w-])/i;

/**
 * 一条消息的正文 → 导出用的 Markdown：
 * - 去掉给界面用的代码块：followups-v1（跟进建议）、timeline-v1（时间带的范围 JSON，对读者没有信息量；和复制 / 单条导出的
 *   cleanAnswerText 一致）；
 * - 行内应用标记 [app: 名称] / [app: 名称|包名] 只留名称（代码块里的不动）；
 * - 截图 / 动态 / 网页的引用标记 [frame:id] 等原样保留（导出文件里点不开，但能对回应用里的记录）。
 */
export function exportMessageText(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const block of text.matchAll(FENCE)) {
    out.push(text.slice(last, block.index).replace(/\[app:\s*([^\]|\n]+?)\s*(?:\|[^\]\n]*)?\]/g, "$1"));
    if (!UI_FENCE.test(block[2].trim())) out.push(block[0]);
    last = block.index! + block[0].length;
  }
  out.push(text.slice(last).replace(/\[app:\s*([^\]|\n]+?)\s*(?:\|[^\]\n]*)?\]/g, "$1"));
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

export type ExportMessage = { role: string; content: string; createdAt: number };

/**
 * 整段对话 → Markdown：标题、起止时间和模型，然后每条消息一节（「你 · 15:41」「AI · 15:42」，换了一天写完整日期）。
 * 只导出用户写的话和 AI 的回答文字，不导出工具调用、推理和截图（parts_json）。
 */
export function conversationMarkdown(
  conversation: { title: string; model: string | null; createdAt: number },
  messages: readonly ExportMessage[],
  labels: ExportLabels = DEFAULT_LABELS,
): string {
  const title = conversation.title.trim() || labels.untitled;
  const lines = [`# ${title.replace(/\s+/g, " ")}`, ""];
  const kept = messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({ ...message, text: exportMessageText(message.content) }))
    .filter((message) => message.text);
  const first = kept[0]?.createdAt ?? conversation.createdAt;
  const lastAt = kept.at(-1)?.createdAt ?? first;
  const span = localDay(first) === localDay(lastAt) ? `${localStamp(first)}–${localClock(lastAt)}` : `${localStamp(first)} – ${localStamp(lastAt)}`;
  lines.push([span, conversation.model].filter(Boolean).join(" · "), "");
  let day = localDay(first);
  for (const message of kept) {
    const sameDay = localDay(message.createdAt) === day;
    day = localDay(message.createdAt);
    const when = sameDay ? localClock(message.createdAt) : localStamp(message.createdAt);
    lines.push(`## ${message.role === "user" ? labels.user : labels.assistant} · ${when}`, "", message.text, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function conversationExport(db: DatabaseSync, args: any) {
  const id = conversationId(args?.conversationId);
  const row = db.prepare("SELECT title, model, created_at FROM ai_conversations WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) throw new Error("会话不存在");
  const labels = exportLabels(args?.labels);
  const messages = db.prepare("SELECT role, content, created_at FROM ai_messages WHERE conversation_id = ? ORDER BY id ASC")
    .all(id).map((m) => ({ role: String(m.role), content: String(m.content ?? ""), createdAt: Number(m.created_at) }));
  const title = String(row.title ?? "").trim();
  return {
    title: title || labels.untitled,
    fileName: exportFileName(title || labels.untitled),
    markdown: conversationMarkdown({ title, model: (row.model as string | null) ?? null, createdAt: Number(row.created_at) }, messages, labels),
  };
}

/* ---------------- AI 助手页：本机数据概况（S1 数据卡、右栏「AI 能看到」「这个范围里有什么」） ---------------- */

const DAY_MS = 86_400_000;
/** 浏览器扩展判活：最近一行不超过约 7 分钟（checkpoint 每 5 分钟一次）且不是 disconnect，同设置页（src/settings/browserModel.ts） */
const BROWSER_LIVE_MS = 7 * 60_000;
/** 范围里的帧超过这么多就不估时长（只给张数）：时长要把这段时间的帧按设备排一遍 */
const DURATION_FRAME_CAP = 200_000;
/** 每个应用一行，最多这么多行 */
const MAX_SCOPE_APPS = 100;

/** 排除的应用（config.json excluded_apps）：统计里不单列它们，名字不出现在 AI 页上。比较不分大小写——拿不准就当排除 */
export function excludedAppSet(config: Record<string, any>): Set<string> {
  const apps = Array.isArray(config.excluded_apps) ? config.excluded_apps : [];
  return new Set(apps.filter((app: unknown): app is string => typeof app === "string" && app.trim() !== "").map((app: string) => app.toLowerCase()));
}

/** 下一个本地零点（逐日构造 Date，跨夏令时也对） */
const nextLocalMidnight = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};

const deviceList = (db: DatabaseSync) => db.prepare("SELECT id FROM devices").all().map((row) => String(row.id));

/**
 * 有截图的本地日数和最早一帧：每台设备在 idx_screenshots_time (device_id, captured_at) 上「这一刻之后的第一帧」一跳一天，
 * 查找次数 = 有数据的天数，不按天 GROUP BY 整表（home_stats 那样每行算一次 date()）。
 */
function screenshotDays(db: DatabaseSync, devices: readonly string[]): { days: number; earliest: number | null; latest: number | null } {
  const next = db.prepare("SELECT captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? ORDER BY captured_at LIMIT 1");
  const last = db.prepare("SELECT captured_at FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1");
  const days = new Set<string>();
  let earliest: number | null = null;
  let latest: number | null = null;
  for (const device of devices) {
    let cursor = Number.MIN_SAFE_INTEGER;
    // 一天至少跳一次；上限只防坏数据（例如截图时间是乱的）把这里拖成死循环
    for (let hops = 0; hops < 100_000; hops++) {
      const row = next.get(device, cursor);
      if (!row) break;
      const at = Number(row.captured_at);
      if (earliest === null || at < earliest) earliest = at;
      days.add(localDay(at));
      const following = nextLocalMidnight(at);
      if (!(following > cursor)) break;
      cursor = following;
    }
    const top = last.get(device);
    if (top && (latest === null || Number(top.captured_at) > latest)) latest = Number(top.captured_at);
  }
  return { days: days.size, earliest, latest };
}

type AppSpan = { appId: string | null; frames: number; ms: number; ids?: number[] };

/**
 * [start, end) 里每个应用的帧数（可选带帧 id，算时长用）。在 idx_screenshots_app_time (app_id, captured_at) 上
 * 先跳着列出出现过的应用（每个应用一次查找），再按应用数这段时间的帧：都是覆盖索引，不回表、不读 OCR。
 */
function appFramesInRange(db: DatabaseSync, start: number, end: number, withIds: boolean): AppSpan[] {
  const first = db.prepare("SELECT app_id FROM screenshots WHERE app_id IS NOT NULL ORDER BY app_id LIMIT 1");
  const after = db.prepare("SELECT app_id FROM screenshots WHERE app_id > ? ORDER BY app_id LIMIT 1");
  const count = db.prepare("SELECT count(*) AS n FROM screenshots WHERE app_id = ? AND captured_at >= ? AND captured_at < ?");
  const ids = db.prepare("SELECT id FROM screenshots WHERE app_id = ? AND captured_at >= ? AND captured_at < ?");
  const out: AppSpan[] = [];
  const collect = (appId: string | null, frames: number, list?: number[]) => {
    if (frames > 0) out.push({ appId, frames, ms: 0, ...(list ? { ids: list } : {}) });
  };
  for (let row = first.get(), guard = 0; row && guard < 100_000; row = after.get(String(row.app_id)), guard++) {
    const appId = String(row.app_id);
    if (withIds) {
      const list = ids.all(appId, start, end).map((r) => Number(r.id));
      collect(appId, list.length, list);
    } else {
      collect(appId, Number(count.get(appId, start, end)?.n ?? 0));
    }
  }
  if (withIds) {
    const list = db.prepare("SELECT id FROM screenshots WHERE app_id IS NULL AND captured_at >= ? AND captured_at < ?").all(start, end).map((r) => Number(r.id));
    collect(null, list.length, list);
  } else {
    collect(null, Number(db.prepare("SELECT count(*) AS n FROM screenshots WHERE app_id IS NULL AND captured_at >= ? AND captured_at < ?").get(start, end)?.n ?? 0));
  }
  return out;
}

/**
 * 给 appFramesInRange 的每个应用估使用时长（同 app_detail：每一帧算到同一设备的下一帧为止，单次封顶 USAGE_GAP_CAP_MS，
 * 这里另外不超过范围的结束）。按设备在 idx_screenshots_time 上把这段时间的帧顺序过一遍（覆盖索引），帧 → 应用用上一步的 id。
 */
function fillDurations(db: DatabaseSync, spans: AppSpan[], devices: readonly string[], start: number, end: number, now: number): void {
  const owner = new Map<number, AppSpan>();
  for (const span of spans) for (const id of span.ids ?? []) owner.set(id, span);
  const frames = db.prepare("SELECT id, captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? AND captured_at < ? ORDER BY captured_at, id");
  const after = db.prepare("SELECT captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? ORDER BY captured_at LIMIT 1");
  const stop = Math.min(end, Math.max(start, now));
  for (const device of devices) {
    let prev: { at: number; span: AppSpan | undefined } | null = null;
    const credit = (next: number) => {
      if (!prev?.span) return;
      prev.span.ms += Math.min(USAGE_GAP_CAP_MS, Math.max(0, Math.min(next, stop) - prev.at));
    };
    for (const row of frames.iterate(device, start, end)) {
      const at = Number(row.captured_at);
      credit(at);
      prev = { at, span: owner.get(Number(row.id)) };
    }
    if (prev) {
      const next = after.get(device, end);
      credit(next ? Number(next.captured_at) : now);
    }
  }
}

/** [start, end) 里已归纳、能给 AI 看的动态（没被合并掉的根段、有能显示的结果），按开始时间往前多看 7 天找跨进来的长段（同 day_segments） */
function summarizedSegmentIds(db: DatabaseSync, start: number, end: number): number[] {
  return db.prepare(`
    SELECT s.id FROM segments s JOIN segment_results r ON r.segment_id = s.id
    WHERE s.start_time >= ? AND s.start_time < ? AND s.end_time > ?
      AND s.status = 'completed' AND ${ROOT_SEGMENT} AND ${USABLE_RESULT}
  `).all(start - 7 * DAY_MS, end, start).map((row) => Number(row.id));
}

/** 每段动态现在的样本帧出自哪些应用（样本删光了的段没有应用） */
function segmentApps(db: DatabaseSync, segmentIds: readonly number[]): Map<number, Set<string | null>> {
  const out = new Map<number, Set<string | null>>();
  const CHUNK = 500;
  for (let i = 0; i < segmentIds.length; i += CHUNK) {
    const chunk = segmentIds.slice(i, i + CHUNK);
    for (const row of db.prepare(`
      SELECT DISTINCT ss.segment_id AS seg, sc.app_id AS app FROM segment_samples ss
      JOIN screenshots sc ON sc.id = ss.screenshot_id
      WHERE ss.segment_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(chunk))) {
      const seg = Number(row.seg);
      let apps = out.get(seg);
      if (!apps) out.set(seg, (apps = new Set()));
      apps.add((row.app as string | null) ?? null);
    }
  }
  return out;
}

/** 已归纳的动态最后整理到的时刻：从最新开始的段里往回找（idx_segments_start），取最近 50 段的最晚结束时间 */
function lastSummarizedAt(db: DatabaseSync): number | null {
  const value = db.prepare(`
    SELECT max(end_time) AS v FROM (
      SELECT s.end_time FROM segments s JOIN segment_results r ON r.segment_id = s.id
      WHERE s.status = 'completed' AND ${ROOT_SEGMENT} AND ${USABLE_RESULT}
      ORDER BY s.start_time DESC LIMIT 50)
  `).get()?.v;
  return value == null ? null : Number(value);
}

/**
 * 浏览器扩展：连着没有（有在记网页的来源判活，同设置页：不算 anon- 和不知道品牌的来源、不算只写守卫要用的行的来源），
 * 和 [start, end) 里能给 AI 看的网页记录条数：前台的导航（有网址），按现在的规则去掉排除的网站、跳过无痕时的无痕页面
 * （同 visiblePage）。关了「接收浏览器扩展的网页记录」时什么都不给（连着也不算）。
 */
function browserExtensionStatus(db: DatabaseSync, config: Record<string, any>, start: number, end: number, now: number) {
  const policy = readBrowserPolicy(config);
  if (!policy.enabled) return { connected: false, todayRecords: 0 };
  const connected = browserSources(db).some((source) =>
    !source.source.startsWith("anon-") && !!source.browser && !source.guardOnly && source.lastKind !== "disconnect"
    && now - source.lastReceivedAt <= BROWSER_LIVE_MS);
  let records = 0;
  for (const row of db.prepare(`
    SELECT domain, count(*) AS n FROM browser_events
    WHERE ts >= ? AND ts < ? AND kind = 'navigation' AND url IS NOT NULL AND excluded = 0${policy.skipIncognito ? " AND incognito = 0" : ""}
    GROUP BY domain
  `).all(start, end)) {
    if (!domainMatches(row.domain as string | null, policy.excludedDomains)) records += Number(row.n);
  }
  return { connected, todayRecords: records };
}

/**
 * ai_local_stats：S1「AI 能看到的数据」卡和右栏用的本机概况。只有数字和时刻，没有标题、网址、文字。
 * - earliestDay / daysWithData：有截图的最早一天、有截图的天数；lastCapturedAt：最近一帧（「今天仍在录制」）；
 * - todayScreenshots：今天的截图（不算排除的应用——排除前录下的帧不当作 AI 能用的数据报给用户）；
 * - todaySegments：今天已归纳的动态段；lastSummarizedAt：动态最后整理到哪一刻；
 * - autoSummaries：数据层不知道（看的是对话设置里动态有没有配好模型），给 null，渲染进程补；
 * - browserExtension：扩展连着没有 + 今天能给 AI 看的网页记录条数；
 * - excludedApps / excludedSites：排除清单的条数（只给数量）。
 */
function aiLocalStats(db: DatabaseSync, args: any) {
  const now = Number.isFinite(Number(args?.now)) && args?.now != null ? Number(args.now) : Date.now();
  const config = readConfig();
  const excluded = excludedAppSet(config);
  const todayStart = localMidnight(now);
  const todayEnd = nextLocalMidnight(now);
  db.exec("BEGIN");
  try {
    const devices = deviceList(db);
    const days = screenshotDays(db, devices);
    const today = appFramesInRange(db, todayStart, todayEnd, false)
      .filter((span) => span.appId === null || !excluded.has(span.appId.toLowerCase()))
      .reduce((sum, span) => sum + span.frames, 0);
    return {
      earliestDay: days.earliest === null ? null : localDay(days.earliest),
      daysWithData: days.days,
      todayScreenshots: today,
      todaySegments: summarizedSegmentIds(db, todayStart, todayEnd).length,
      lastSummarizedAt: lastSummarizedAt(db),
      autoSummaries: null,
      browserExtension: browserExtensionStatus(db, config, todayStart, todayEnd, now),
      excludedApps: excluded.size,
      excludedSites: readBrowserPolicy(config).excludedDomains.length,
      lastCapturedAt: days.latest,
    };
  } finally {
    db.exec("COMMIT");
  }
}

/**
 * ai_scope_stats：一个时间范围（本地毫秒 [start, end)）里有什么——截图张数、已归纳的动态段数，按应用细分（带估算的使用时长）。
 * apps：只看这些应用（范围 chip 选了应用时）；动态按「样本帧里有这个应用」算。
 * 排除的应用不单列、也不算进总数（名字不出现在 AI 页上）；删掉的帧本来就不在库里。范围里的帧太多（超过 DURATION_FRAME_CAP）时不估时长。
 */
function aiScopeStats(db: DatabaseSync, args: any) {
  const start = Number(args?.start);
  const end = Number(args?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("时间范围不对");
  const now = Number.isFinite(Number(args?.now)) && args?.now != null ? Number(args.now) : Date.now();
  const excluded = excludedAppSet(readConfig());
  const wanted = Array.isArray(args?.apps)
    ? new Set((args.apps as unknown[]).filter((app): app is string => typeof app === "string" && app !== ""))
    : null;
  const keep = (appId: string | null) =>
    (appId === null || !excluded.has(appId.toLowerCase())) && (wanted === null || (appId !== null && wanted.has(appId)));
  db.exec("BEGIN");
  try {
    const devices = deviceList(db);
    const counted = appFramesInRange(db, start, end, false);
    const total = counted.reduce((sum, span) => sum + span.frames, 0);
    const timed = total <= DURATION_FRAME_CAP;
    const spans = timed ? appFramesInRange(db, start, end, true) : counted;
    if (timed) fillDurations(db, spans, devices, start, end, now);
    const kept = spans.filter((span) => keep(span.appId));

    const segmentIds = summarizedSegmentIds(db, start, end);
    const segApps = segmentApps(db, segmentIds);
    const segmentsPerApp = new Map<string, number>();
    let segments = 0;
    for (const id of segmentIds) {
      const apps = segApps.get(id) ?? new Set<string | null>();
      if (wanted === null || [...apps].some((app) => app !== null && keep(app))) segments += 1;
      for (const app of apps) if (app !== null) segmentsPerApp.set(app, (segmentsPerApp.get(app) ?? 0) + 1);
    }

    const perApp = kept
      .filter((span): span is AppSpan & { appId: string } => span.appId !== null && span.appId !== "")
      .map((span) => ({
        appId: span.appId,
        screenshots: span.frames,
        segments: segmentsPerApp.get(span.appId) ?? 0,
        ...(timed ? { durationMs: span.ms } : {}),
      }))
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0) || b.screenshots - a.screenshots || a.appId.localeCompare(b.appId))
      .slice(0, MAX_SCOPE_APPS);
    return {
      start,
      end,
      screenshots: kept.reduce((sum, span) => sum + span.frames, 0),
      segments,
      perApp,
    };
  } finally {
    db.exec("COMMIT");
  }
}

/* ---------------- AI 助手页 D03：时间带的覆盖数据 ---------------- */

/** 让语句逐行返回数组（node:sqlite 的 setReturnArrays；比逐行建对象快几倍）；运行时没有这个方法 → false（按对象读） */
function returnArrays(stmt: StatementSync): boolean {
  const s = stmt as unknown as { setReturnArrays?: (enabled: boolean) => void };
  if (typeof s.setReturnArrays !== "function") return false;
  s.setReturnArrays(true);
  return true;
}

/**
 * 一次覆盖查询最多逐帧走这么多帧：超过就只数不走（tooMany），渲染端不画时间带。
 * 逐帧那一遍是这里唯一贵的部分；数据 worker 是单队列（dispatch.ts），不能让一次覆盖查询堵住时间线 / 动态页的命令
 */
export const COVERAGE_FRAME_CAP = 300_000;
/** 覆盖查询最长的时间范围（渲染端超过就不画时间带） */
const COVERAGE_MAX_SPAN_MS = 62 * DAY_MS;
let coverageFrameCap = COVERAGE_FRAME_CAP;
/** 测试用：临时把上限调小（不传 = 还原成 COVERAGE_FRAME_CAP），免得为了测 tooMany 造 30 万帧 */
export function setCoverageFrameCap(cap?: number): void {
  coverageFrameCap = cap ?? COVERAGE_FRAME_CAP;
}

/**
 * ai_time_coverage：{ start, end, bucketMs?, now? }（本地毫秒 [start, end)）→ 这段时间按桶、按应用的帧数和估算停留时长，
 * AI 页时间带用来画「哪段时间有记录、主要在用哪个应用」。只有 app id 和数字，没有标题 / 文字。
 * - apps：区间里出现过的应用（排除的应用不列，名字不出现在 AI 页上）；
 * - cells：扁平四元组 [bucketIndex, appIndex, frames, ms]*，按 bucket、app 排序；appIndex -1 = 没有应用 / 排除的应用
 *   （算「有记录」，渲染端画成「其他」灰，不会出现假的「没有记录」）；
 * - 每帧记到它自己所在的桶 floor((at − start) / bucketMs)；ms 同 ai_scope_stats：到同一设备的下一帧为止，单次封顶
 *   USAGE_GAP_CAP_MS，不超过 min(end, now)，最后一帧算到区间后第一帧（没有算到 now）。一帧的 ms 可以大于桶宽，只用来比谁占主导；
 * - firstAt / lastAt：区间里第一帧 / 最后一帧；
 * - 帧数超过 COVERAGE_FRAME_CAP：只数不走，apps / cells 为空、tooMany: true。
 * 全走覆盖索引（idx_screenshots_app_time、idx_screenshots_time），不读带 OCR 全文的表本身。
 * node:sqlite 把 JS 数字绑成 REAL：桶号在 JS 里算，不在 SQL 里 GROUP BY。
 */
function aiTimeCoverage(db: DatabaseSync, args: any) {
  const start = Number(args?.start);
  const end = Number(args?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("时间范围不对");
  if (end - start > COVERAGE_MAX_SPAN_MS) throw new Error("时间范围太长");
  const now = Number.isFinite(Number(args?.now)) && args?.now != null ? Number(args.now) : Date.now();
  const bucketMs = Math.max(1000, Math.ceil((end - start) / 20_000), Math.trunc(Number(args?.bucketMs) || 60_000));
  const excluded = excludedAppSet(readConfig());
  db.exec("BEGIN");
  try {
    // 先只数（同 aiScopeStats：不带 id，便宜）；超过上限直接返回，不做逐帧那一遍
    const total = appFramesInRange(db, start, end, false).reduce((sum, span) => sum + span.frames, 0);
    if (total > coverageFrameCap) return { start, end, bucketMs, apps: [], cells: [], firstAt: null, lastAt: null, tooMany: true as const };

    // 帧 id → 应用下标（覆盖索引 idx_screenshots_app_time）；排除的应用、null / 空串 = -1（默认值，不用取它们的 id）。
    // 逐行返回数组、owner 用定长的 Int32Array（id 不太稀疏时）：30 万帧时把这一步和下面逐帧那一遍从约 0.9s 压到约 0.2s
    // ——数据 worker 是单队列，AI 自己的检索排在它后面
    const apps: string[] = [];
    const lists: { index: number; ids: number[] }[] = [];
    let minId = Infinity;
    let maxId = -Infinity;
    let listed = 0;
    const firstApp = db.prepare("SELECT app_id FROM screenshots WHERE app_id IS NOT NULL ORDER BY app_id LIMIT 1");
    const nextApp = db.prepare("SELECT app_id FROM screenshots WHERE app_id > ? ORDER BY app_id LIMIT 1");
    const idsOf = db.prepare("SELECT id FROM screenshots WHERE app_id = ? AND captured_at >= ? AND captured_at < ?");
    const idArrays = returnArrays(idsOf);
    for (let row = firstApp.get(), guard = 0; row && guard < 100_000; row = nextApp.get(String(row.app_id)), guard++) {
      const appId = String(row.app_id);
      if (!appId || excluded.has(appId.toLowerCase())) continue;
      const ids: number[] = [];
      for (const r of idsOf.all(appId, start, end) as unknown[]) {
        const id = Number(idArrays ? (r as unknown[])[0] : (r as { id: unknown }).id);
        ids.push(id);
        if (id < minId) minId = id;
        if (id > maxId) maxId = id;
      }
      if (ids.length === 0) continue;
      lists.push({ index: apps.push(appId) - 1, ids });
      listed += ids.length;
    }
    const span = listed > 0 ? maxId - minId + 1 : 0;
    let ownerOf: (id: number) => number;
    if (listed > 0 && span <= 4 * listed + 1024) {
      const table = new Int32Array(span).fill(-1);
      for (const { index, ids } of lists) for (const id of ids) table[id - minId] = index;
      ownerOf = (id) => (id >= minId && id <= maxId ? table[id - minId] : -1);
    } else {
      // id 太稀疏（跨了很多被删掉的帧）：退回 Map
      const map = new Map<number, number>();
      for (const { index, ids } of lists) for (const id of ids) map.set(id, index);
      ownerOf = (id) => map.get(id) ?? -1;
    }

    // 逐设备按时间走一遍（idx_screenshots_time 覆盖，同 fillDurations 的语句），累加到 (桶, 应用)
    const stride = apps.length + 1;
    const acc = new Map<number, [number, number]>();
    const add = (at: number, app: number, ms: number) => {
      const key = Math.floor((at - start) / bucketMs) * stride + (app + 1);
      const slot = acc.get(key);
      if (slot) {
        slot[0] += 1;
        slot[1] += ms;
      } else {
        acc.set(key, [1, ms]);
      }
    };
    const frames = db.prepare("SELECT id, captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? AND captured_at < ? ORDER BY captured_at, id");
    const frameArrays = returnArrays(frames);
    const after = db.prepare("SELECT captured_at FROM screenshots WHERE device_id = ? AND captured_at >= ? ORDER BY captured_at LIMIT 1");
    const stop = Math.min(end, Math.max(start, now));
    const credit = (at: number, next: number) => Math.min(USAGE_GAP_CAP_MS, Math.max(0, Math.min(next, stop) - at));
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for (const device of deviceList(db)) {
      let prevAt = 0;
      let prevApp = -1;
      let has = false;
      for (const row of frames.all(device, start, end) as unknown[]) {
        const at = Number(frameArrays ? (row as unknown[])[1] : (row as { captured_at: unknown }).captured_at);
        const id = Number(frameArrays ? (row as unknown[])[0] : (row as { id: unknown }).id);
        if (has) add(prevAt, prevApp, credit(prevAt, at));
        prevAt = at;
        prevApp = ownerOf(id);
        has = true;
        if (firstAt === null || at < firstAt) firstAt = at;
        if (lastAt === null || at > lastAt) lastAt = at;
      }
      if (has) {
        const next = after.get(device, end);
        add(prevAt, prevApp, credit(prevAt, next ? Number(next.captured_at) : now));
      }
    }

    const cells: number[] = [];
    for (const key of [...acc.keys()].sort((a, b) => a - b)) {
      const [count, ms] = acc.get(key)!;
      cells.push(Math.floor(key / stride), (key % stride) - 1, count, Math.round(ms));
    }
    return { start, end, bucketMs, apps, cells, firstAt, lastAt };
  } finally {
    db.exec("COMMIT");
  }
}

/* ---------------- AI 对话 search_screenshots_ocr 的一页 ---------------- */

/** 一页最多几帧（同渲染进程 src/ai/toolArgs.ts PAGE_MAX） */
const AI_FRAMES_PAGE_MAX = 50;
const AI_FRAMES_OFFSET_MAX = 1_000_000;

const finiteMs = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const pageInt = (value: unknown, lo: number, hi: number, fallback: number) => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/**
 * ai_search_frames：{ query?, startMs?, endMs?, appIds?, limit?, offset? } → { totalCount, hasMore, items }（按拍摄时间从新到旧）。
 * - query 非空：在 OCR 文字、窗口标题、备注里找这一段文字（3 个字及以上走 FTS5 trigram，更短的走 LIKE，同 searchIds）；
 *   query 为空：不按文字筛，按时间列出截图（「看看那段时间有哪些截图」）；
 * - 时间范围 [startMs, endMs)、应用（appIds，精确的 app_id；空数组 = 一个应用都没对上，什么都不返回）都在 SQL 里筛，
 *   totalCount 是筛完的真实条数。原来渲染进程先取范围里最早的 5000 帧再在内存里找：一周上万帧时后几天的截图根本没搜到，
 *   条数也不对（对话里「使用概况」上周实有 3 处、报 0 处），每次还要把几千行 OCR 全文搬过 IPC（3–5 秒）；
 * - 只按时间列（或短词 LIKE）时，范围先走 idx_screenshots_time（每台设备一段），不扫整表。
 * 只读。
 */
function aiSearchFrames(db: DatabaseSync, args: any) {
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const startMs = finiteMs(args?.startMs);
  const endMs = finiteMs(args?.endMs);
  const appIds = Array.isArray(args?.appIds)
    ? [...new Set((args.appIds as unknown[]).filter((id): id is string => typeof id === "string" && id !== ""))]
    : null;
  const limit = pageInt(args?.limit ?? 20, 1, AI_FRAMES_PAGE_MAX, 20);
  const offset = pageInt(args?.offset ?? 0, 0, AI_FRAMES_OFFSET_MAX, 0);
  if (appIds !== null && appIds.length === 0) return { totalCount: 0, hasMore: false, items: [] };

  const fts = [...query].length >= 3;
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (fts) {
    where.push("screenshots_fts MATCH ?");
    params.push(`"${query.replaceAll('"', '""')}"`);
  } else if (startMs !== null || endMs !== null) {
    // 按时间范围：每台设备在 idx_screenshots_time 上一段（screenshots.device_id 引用 devices）
    where.push("s.device_id IN (SELECT id FROM devices)");
  }
  if (startMs !== null) {
    where.push("s.captured_at >= ?");
    params.push(startMs);
  }
  if (endMs !== null) {
    where.push("s.captured_at < ?");
    params.push(endMs);
  }
  if (appIds !== null) {
    where.push(`s.app_id IN (${appIds.map(() => "?").join(",")})`);
    params.push(...appIds);
  }
  if (query && !fts) {
    const pattern = `%${query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
    where.push("(s.ocr_text LIKE ? ESCAPE '\\' OR s.window_title LIKE ? ESCAPE '\\' OR s.note LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern, pattern);
  }
  const from = fts ? "screenshots_fts f JOIN screenshots s ON s.id = f.rowid" : "screenshots s";
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  db.exec("BEGIN");
  try {
    const totalCount = Number(db.prepare(`SELECT count(*) AS n FROM ${from} ${whereSql}`).get(...params)?.n ?? 0);
    const ids = db.prepare(`SELECT s.id FROM ${from} ${whereSql} ORDER BY s.captured_at DESC, s.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset).map((row) => Number(row.id));
    const items = ids.length === 0 ? [] : db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots WHERE id IN (${ids.map(() => "?").join(",")})
      ORDER BY captured_at DESC, id DESC
    `).all(...ids).map(frameRows());
    return { totalCount, hasMore: offset + items.length < totalCount, items };
  } finally {
    db.exec("COMMIT");
  }
}

/**
 * 首页统计的应用数 / 总大小 / 星标数。原来是一条 SQL，里面的 sum(starred <> 0) 让它用不上任何覆盖索引，
 * 只能把带 OCR 全文的 screenshots 整表扫一遍（2.2 万帧 130 ms，每 15 s 一次）。拆成两条：
 * - apps / bytes 只碰 app_id、file_size：走覆盖索引 idx_screenshots_app_time (app_id, captured_at, file_size)，不回表；
 * - 星标数走部分索引 idx_screenshots_starred（WHERE starred = 1）。starred 只会被写成 0 / 1
 *   （set_star；列是 NOT NULL DEFAULT 0），所以和原来的 sum(starred <> 0) 数出来一样；收藏页、存储页也都按 starred = 1 数。
 */
export function homeUsage(db: DatabaseSync): { apps: number; bytes: number; starred: number } {
  const usage = db.prepare(
    "SELECT count(DISTINCT app_id) AS apps, coalesce(sum(file_size),0) AS bytes FROM screenshots",
  ).get()!;
  const starred = db.prepare("SELECT count(*) AS n FROM screenshots WHERE starred = 1").get()!;
  return { apps: Number(usage.apps), bytes: Number(usage.bytes), starred: Number(starred.n) };
}

/**
 * 按天拉帧：条件只写 captured_at 的范围（本地日的 [0 点, 次日 0 点)），不在 captured_at 上套 date() 之类的函数，
 * 这样能走 idx_screenshots_captured (captured_at)（schema 19）按范围找、倒着读就是要的顺序（索引里同一时刻按 rowid 排，
 * 正好是 id），不用全表扫描再排序。参数：start, end, limit, offset
 */
export function dayFramesSql(columns: string): string {
  return `
      SELECT ${columns} FROM screenshots
      WHERE captured_at >= ? AND captured_at < ?
      ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
    `;
}

/** dayOcrSignature 最多逐个列出这么多种 ocr_engine，再多的合成一项（正常只有 NULL、'failed' 和一两个引擎名） */
const OCR_ENGINE_KINDS_MAX = 32;

/**
 * 某一天帧的 OCR 进度签名（day_ocr_progress）：这一天里每种 ocr_engine 各有几帧，拼成一个字符串（NULL 记成「-」）。
 * 时间线选中过去某天时拿它当 day_frames 的重拉依赖：OCR worker 按 captured_at 倒序先做新帧，积压的旧帧晚些才写
 * ocr_text，schema 19 还会把失败的帧放回队列重做一次。OCR worker 每处理一帧都会把它从一种 ocr_engine 挪到另一种
 * （NULL → 引擎名 / 'failed'，换了引擎时旧引擎名 → 新引擎名，'failed' → NULL），这一天的签名就跟着变；帧数变了也会变。
 *
 * 不写成按天 GROUP BY ocr_engine：captured_at 范围走 idx_screenshots_captured 得逐行回表读 ocr_engine，而它排在
 * ocr_text 后面，长 OCR 文字的溢出页也要跟着读。这里先在 idx_screenshots_ocr_pick (ocr_engine, captured_at)（schema 19 建）
 * 上一个个跳出全库有哪几种 ocr_engine，再对每种按 (ocr_engine = ?, captured_at 范围) 在同一个索引上数：全程只读索引，
 * 代价跟这一天的帧数走，不随总帧数涨。参数：start, end（同 dayRange）
 */
export function dayOcrSignature(db: DatabaseSync, start: number, end: number): string {
  // 只记这一天里有的种类（数是 0 的不写）：别的天出现 / 消失一种 ocr_engine 不会让这一天的签名变
  const parts: string[] = [];
  const push = (kind: string, n: unknown) => {
    if (Number(n) > 0) parts.push(`${kind}:${Number(n)}`);
  };
  push("-", db.prepare(
    "SELECT count(*) AS n FROM screenshots WHERE ocr_engine IS NULL AND captured_at >= ? AND captured_at < ?",
  ).get(start, end)!.n);
  const first = db.prepare("SELECT ocr_engine AS engine FROM screenshots WHERE ocr_engine IS NOT NULL ORDER BY ocr_engine LIMIT 1");
  const next = db.prepare("SELECT ocr_engine AS engine FROM screenshots WHERE ocr_engine > ? ORDER BY ocr_engine LIMIT 1");
  const count = db.prepare("SELECT count(*) AS n FROM screenshots WHERE ocr_engine = ? AND captured_at >= ? AND captured_at < ?");
  let row = first.get();
  for (let kinds = 0; row; kinds += 1) {
    const engine = row.engine as string;
    if (kinds === OCR_ENGINE_KINDS_MAX) {
      push("…", db.prepare(
        "SELECT count(*) AS n FROM screenshots WHERE ocr_engine >= ? AND captured_at >= ? AND captured_at < ?",
      ).get(engine, start, end)!.n);
      break;
    }
    push(String(engine), count.get(engine, start, end)!.n);
    row = next.get(engine);
  }
  return parts.join("|");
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
    const usage = homeUsage(db);
    return {
      totalCount: Number(total.count),
      todayCount: Number(todayCount.count),
      lastCapturedAt: total.last == null ? null : Number(total.last),
      devices,
      days,
      dayCount: days.length,
      appCount: usage.apps,
      totalSize: usage.bytes,
      starredCount: usage.starred,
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
    return db.prepare(dayFramesSql(columns))
      .all(start, end, args.all ? -1 : args.limit ?? 1000, args.offset ?? 0).map(frameRows());
  }),

  // 这一天帧的 OCR 进度签名（见 dayOcrSignature）：时间线选中过去某天时轮询它，变了才重拉 day_frames
  day_ocr_progress: (args) => withDatabase((db) => {
    const [start, end] = dayRange(args.day);
    return dayOcrSignature(db, start, end);
  }),

  search_frames: (args) => withDatabase((db) => {
    const ids = searchIds(db, args.query, args.limit ?? 200, args.offset ?? 0);
    if (ids.length === 0) return [];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE id IN (${ids.map(() => "?").join(",")})
      ORDER BY captured_at DESC, id DESC
    `).all(...ids).map(frameRows());
  }),

  // AI 对话 search_screenshots_ocr：按文字找 / 按时间列，时间、应用都在 SQL 里筛，带真实总数（见 aiSearchFrames）
  ai_search_frames: (args = {}) => withDatabase((db) => aiSearchFrames(db, args)),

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
    `).all(...params).map(frameRows());
  }),

  frames_by_ids: (args) => withDatabase((db) => {
    const ids: number[] = args.ids;
    if (ids.length === 0) return [];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE id IN (${ids.map(() => "?").join(",")})
      ORDER BY captured_at ASC, id ASC
    `).all(...ids).map(frameRows());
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
      const toFrame = frameRows();
      for (const row of db.prepare(`
        SELECT s.id, s.captured_at, s.file_path, s.app_id, s.ocr_text, s.device_id, s.starred, s.note,
               NULL AS ocr_regions, s.file_size, s.window_title
        FROM (SELECT app_id, max(captured_at) AS m FROM screenshots GROUP BY app_id) g
        JOIN screenshots s ON s.app_id IS g.app_id AND s.captured_at = g.m
      `).all()) {
        const frame = toFrame(row);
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
  `).all(args.limit ?? 2000, args.offset ?? 0).map(frameRows())),

  // 会话栏：按 updated_at 倒序翻页（游标 beforeUpdatedAt + beforeId）。行带 pinned / source；软删除的不返回。
  // 第一页（没有游标、没有 query、没有 conversationId）另带 pinned：全部置顶的对话。
  // conversationId：只取这一条（恢复上次打开的对话）；query（旧参数）：只按标题筛，按内容搜用 search_conversations
  list_conversations: (args = {}) => withDatabase((db) => listConversations(db, args)),

  // { query, beforeUpdatedAt?, beforeId?, limit? } → 同 list_conversations 的一页：标题或消息正文里有这个词的对话
  search_conversations: (args = {}) => withDatabase((db) => searchConversations(db, args)),

  // { conversationId, pinned }：置顶 / 取消置顶（不改 updated_at，不打乱「今天 / 昨天」分组）
  set_conversation_pinned: (args = {}) => withDatabase((db) => {
    const result = db.prepare(`UPDATE ai_conversations SET pinned = ? WHERE id = ? AND deleted_at IS NULL`)
      .run(args.pinned ? 1 : 0, conversationId(args.conversationId));
    if (Number(result.changes) !== 1) throw new Error("会话不存在");
  }),

  // { conversationId }：软删除（标 deleted_at，列表 / 搜索 / 导出不再给）。删过的再删一次不报错
  soft_delete_conversation: (args = {}) => withDatabase((db) => {
    const id = conversationId(args.conversationId);
    const result = db.prepare("UPDATE ai_conversations SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(Date.now(), id);
    if (Number(result.changes) !== 1 && !db.prepare("SELECT 1 AS x FROM ai_conversations WHERE id = ?").get(id)) {
      throw new Error("会话不存在");
    }
  }),

  // { conversationId } → { restored }：撤销软删除；已经真正删掉了（或本来就没删）时 restored = false
  undo_delete_conversation: (args = {}) => withDatabase((db) => {
    const result = db.prepare("UPDATE ai_conversations SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL")
      .run(conversationId(args.conversationId));
    return { restored: Number(result.changes) === 1 };
  }),

  // { ids?, deletedBefore? } → { purged }：真正删掉软删除的对话（见 purgeDeletedConversations）
  purge_deleted_conversations: (args = {}) => withDatabase((db) => purgeDeletedConversations(db, args)),

  // { conversationId, labels? } → { title, fileName, markdown }：整段导出的内容（主进程 export_conversation 弹框、写文件）
  conversation_export: (args = {}) => withDatabase((db) => conversationExport(db, args)),

  // AI 助手页：本机数据概况（只有数字和时刻）
  ai_local_stats: (args = {}) => withDatabase((db) => aiLocalStats(db, args)),

  // { start, end, apps? } → 这段时间的截图数、已归纳的动态数，按应用细分（排除的应用不列）
  ai_scope_stats: (args = {}) => withDatabase((db) => aiScopeStats(db, args)),

  // { start, end, bucketMs?, now? } → 时间带的覆盖：按桶、按应用的帧数和估算停留时长（排除的应用不列名，D03）
  ai_time_coverage: (args = {}) => withDatabase((db) => aiTimeCoverage(db, args)),

  // source（可选）：对话从哪来，"ask:timeline" 这类短标记；别的写法当手动开的
  create_conversation: (args = {}) => withDatabase((db) => {
    const now = Date.now();
    return Number(db.prepare(`
      INSERT INTO ai_conversations (title, model, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(args.title ?? "", args.model ?? null, conversationSource(args.source), now, now).lastInsertRowid);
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

  // 「模型上下文」的大段原文：{ conversationId, texts } 存（按 hash 去重）、{ conversationId, hashes } 读（见 saveContextTexts / loadContextTexts）
  save_context_texts: (args = {}) => withDatabase((db) => saveContextTexts(db, args)),
  load_context_texts: (args = {}) => withDatabase((db) => loadContextTexts(db, args)),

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

  // 立即删掉（不经软删除）：连工具调用留痕、「模型上下文」的原文一起删
  delete_conversation: (args) => withDatabase((db) => transaction(db, () => {
    deleteConversations(db, [conversationId(args.conversationId)]);
  })),
};
