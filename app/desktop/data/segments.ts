import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { everHadBrowserEvents } from '../shared/db.js';
import { readConfig } from '../shared/config.js';
import { withDatabase } from './connection.js';
import { excludedAppSet, frameRow, invalidateBrowserSourcesCache, latestHelloIds } from './queries.js';
import {
  alignFrames, alignFramesGuarded, BROWSER_EVENT_COLS, browserEventFromRow, browserFamilyOf, LOOKAHEAD_MS, LOOKBACK_MS, normalizeTitle,
  type AlignFrame, type BrowserEvent, type BrowserMatch, type GuardedMatch,
} from '../shared/browser-align.js';
import { readBrowserPolicy, type BrowserPolicy } from '../shared/browser-policy.js';
import { displayDomain, domainMatches, searchQueryOf, stripSearchQuery } from '../shared/browser-url.js';
import { yieldTurn } from './dispatch.js';
import { deletedNonBrowser } from './aiFrames.js';

type DbRow = Record<string, any>;
type FrameRow = ReturnType<typeof frameRow>;

type UsageSummary = {
  requests: number;
  usageRequests: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
};

type SegmentRow = {
  id: number;
  startTime: number;
  endTime: number;
  status: string;
  error: string | null;
  result: {
    aiProvider: string | null;
    aiModel: string | null;
    outputText: string | null;
    structuredJson: string | null;
    categories: string | null;
  } | null;
  samples: FrameRow[];
  samplesTotal: number;
  merged: boolean;
  mergeAttempted: boolean;
  mergePrevId: number | null;
  mergeDecisionReason: string | null;
  mergeForced: boolean;
  usage: UsageSummary;
  /** 只有 day_segments 带：当段活动聚合（动态页展示用，AI 链路不读） */
  frameCount?: number;
  apps?: { appId: string | null; frames: number }[];
  /** 窗口标题按帧数降序；浏览器扩展对得上网址的帧按网址聚合，带 url / domain（显示用 Unicode 域名） */
  titles?: { appId: string | null; title: string; frames: number; url?: string; domain?: string; frameIds?: number[] }[];
  /** 这段时间的网页记录用户清除过（按时间 / 全部清除、历史过期）：没有网址不是因为扩展没连上；没清除过时不带 */
  browserCleared?: true;
};

const FRAME_COLS = 'id, captured_at, file_path, app_id, ocr_text, device_id, starred, note, ocr_regions, file_size, window_title';
const SEGMENT_COLS = `s.id, s.start_time, s.end_time, s.status, s.error,
  r.ai_provider, r.ai_model, r.output_text, r.structured_json, r.categories,
  s.merged_flag, s.merge_attempted, s.merge_prev_id, s.merge_decision_reason, s.merge_forced`;
const ROOT_SEGMENT_WHERE = `(s.merged_into_id IS NULL OR s.merged_into_id <= 0
  OR NOT EXISTS (SELECT 1 FROM segments root WHERE root.id = s.merged_into_id))`;
const HAS_USABLE_RESULT = `(
  (r.output_text IS NOT NULL AND LOWER(TRIM(r.output_text)) NOT IN ('', 'null'))
  OR (r.structured_json IS NOT NULL AND LOWER(TRIM(r.structured_json)) NOT IN ('', 'null'))
)`;
const UPSERT_SEGMENT_RESULT = `INSERT INTO segment_results
  (segment_id, ai_provider, ai_model, output_text, structured_json, categories, created_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  ON CONFLICT(segment_id) DO UPDATE SET
    ai_provider = excluded.ai_provider, ai_model = excluded.ai_model,
    output_text = excluded.output_text, structured_json = excluded.structured_json,
    categories = excluded.categories, created_at = excluded.created_at`;
const UI_SAMPLE_LIMIT = 24;
const DAY_MS = 24 * 3600 * 1000;

function bind(sql: string, args: SQLInputValue[]) {
  const values: SQLInputValue[] = [];
  let numbered = false;
  const text = sql.replace(/\?(\d+)/g, (_placeholder, index: string) => {
    numbered = true;
    values.push(args[Number(index) - 1] ?? null);
    return '?';
  });
  return { text, values: numbered ? values : args };
}

function all(db: DatabaseSync, sql: string, args: SQLInputValue[] = []): DbRow[] {
  const { text, values } = bind(sql, args);
  return db.prepare(text).all(...values);
}

function get(db: DatabaseSync, sql: string, args: SQLInputValue[] = []): DbRow | undefined {
  const { text, values } = bind(sql, args);
  return db.prepare(text).get(...values);
}

function run(db: DatabaseSync, sql: string, args: SQLInputValue[] = []) {
  const { text, values } = bind(sql, args);
  return db.prepare(text).run(...values);
}

function required(row: DbRow | undefined, message = 'Query returned no rows'): DbRow {
  if (!row) throw new Error(message);
  return row;
}

function segmentParams(): [number, number] {
  const config = readConfig();
  const duration = config.segment_duration_sec;
  const interval = config.segment_sample_interval_sec;
  const durationSec = typeof duration === 'number' && Number.isInteger(duration) && duration >= 0 ? duration : 300;
  const intervalSec = typeof interval === 'number' && Number.isInteger(interval) && interval >= 0 ? interval : 20;
  return [Math.min(3600, Math.max(60, durationSec)) * 1000, Math.min(120, Math.max(5, intervalSec)) * 1000];
}

function emptyUsage(): UsageSummary {
  return {
    requests: 0,
    usageRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
  };
}

function segmentRow(row: DbRow): SegmentRow {
  const outputText = row.output_text ?? null;
  const structuredJson = row.structured_json ?? null;
  return {
    id: row.id,
    startTime: row.start_time,
    endTime: row.end_time,
    status: row.status,
    error: row.error ?? null,
    result: outputText !== null || structuredJson !== null ? {
      aiProvider: row.ai_provider ?? null,
      aiModel: row.ai_model ?? null,
      outputText,
      structuredJson,
      categories: row.categories ?? null,
    } : null,
    samples: [],
    samplesTotal: 0,
    merged: (row.merged_flag ?? 0) !== 0,
    mergeAttempted: (row.merge_attempted ?? 0) !== 0,
    mergePrevId: row.merge_prev_id ?? null,
    mergeDecisionReason: row.merge_decision_reason ?? null,
    mergeForced: (row.merge_forced ?? 0) !== 0,
    usage: emptyUsage(),
  };
}

function fillSegmentUsage(db: DatabaseSync, rows: SegmentRow[]) {
  for (const row of rows) {
    const usage = required(get(db, `SELECT COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL
        OR total_tokens IS NOT NULL THEN 1 ELSE 0 END), 0) AS usage_requests,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(CASE WHEN cost_kind = 'reported' THEN cost_usd ELSE 0 END), 0) AS reported_cost_usd,
      COALESCE(SUM(CASE WHEN cost_kind = 'estimated' THEN cost_usd ELSE 0 END), 0) AS estimated_cost_usd
      FROM ai_usage_events WHERE segment_id = ?1`, [row.id]));
    row.usage = {
      requests: usage.requests,
      usageRequests: usage.usage_requests,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      reasoningTokens: usage.reasoning_tokens,
      cacheReadTokens: usage.cache_read_tokens,
      cacheWriteTokens: usage.cache_write_tokens,
      totalTokens: usage.total_tokens,
      reportedCostUsd: usage.reported_cost_usd,
      estimatedCostUsd: usage.estimated_cost_usd,
    };
  }
}

function fillSegmentSamples(db: DatabaseSync, rows: SegmentRow[], limit: number | null) {
  const frameSql = `SELECT s.${FRAME_COLS.replaceAll(', ', ', s.')} FROM screenshots s
    JOIN segment_samples m ON m.screenshot_id = s.id
    WHERE m.segment_id = ?1 ORDER BY m.position_index ASC`;
  for (const row of rows) {
    const ids = all(db, `SELECT screenshot_id FROM segment_samples WHERE segment_id = ?1
      ORDER BY position_index ASC`, [row.id]).map((sample) => sample.screenshot_id as number);
    row.samplesTotal = ids.length;
    if (limit !== null && limit > 0 && ids.length > limit) {
      const step = ids.length / limit;
      const picked = Array.from({ length: limit }, (_, index) => ids[Math.min(Math.floor(index * step), ids.length - 1)]);
      const placeholders = picked.map(() => '?').join(',');
      row.samples = all(db, `SELECT ${FRAME_COLS} FROM screenshots
        WHERE id IN (${placeholders}) ORDER BY captured_at ASC`, picked).map(frameRow);
    } else {
      row.samples = all(db, frameSql, [row.id]).map(frameRow);
    }
  }
  fillSegmentUsage(db, rows);
}

function localDayRange(day: string): [number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error('invalid date');
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const date = Number(match[3]);
  const start = new Date(0);
  start.setFullYear(year, month, date);
  start.setHours(0, 0, 0, 0);
  if (start.getFullYear() !== year || start.getMonth() !== month || start.getDate() !== date) {
    throw new Error('invalid date');
  }
  return [start.getTime(), start.getTime() + DAY_MS];
}

function nearestFrame(frames: DbRow[], target: number): DbRow | undefined {
  let nearest: DbRow | undefined;
  let distance = Infinity;
  for (const frame of frames) {
    const next = Math.abs(frame.captured_at - target);
    if (next < distance) {
      nearest = frame;
      distance = next;
    }
  }
  return nearest;
}

function planSegments({ day }: any): number {
  const [dayStart, dayEnd] = localDayRange(day);
  const nowMs = Date.now();
  const [durationMs, sampleIntervalMs] = segmentParams();
  return withDatabase((db) => planSegmentsIn(db, dayStart, dayEnd, nowMs, durationMs, sampleIntervalMs));
}

function planSegmentsIn(db: DatabaseSync, dayStart: number, dayEnd: number, nowMs: number, durationMs: number, sampleIntervalMs: number): number {
  const frameEnd = Math.min(dayEnd + durationMs, Math.max(nowMs, dayEnd));
  const frames = all(db, `SELECT id, captured_at, device_id FROM screenshots
    WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC`, [dayStart, frameEnd]);
  const existing = all(db, `SELECT start_time, end_time FROM segments
    WHERE end_time > ?1 AND start_time < ?2`, [dayStart - durationMs, frameEnd]);
  let created = 0;
  let cursor = 0;
  const advance = (boundary: number) => {
    while (cursor < frames.length && frames[cursor].captured_at < boundary) cursor += 1;
  };
  while (cursor < frames.length) {
    const anchor = frames[cursor];
    const anchorAt = anchor.captured_at;
    if (anchorAt >= dayEnd) break;
    const covering = existing.find((window) => anchorAt >= window.start_time && anchorAt < window.end_time);
    if (covering) {
      advance(covering.end_time);
      continue;
    }
    const winStart = anchorAt;
    const winEnd = winStart + durationMs;
    if (winEnd > nowMs) break;
    const overlapping = existing.find((window) => window.start_time < winEnd && window.end_time > winStart);
    if (overlapping) {
      advance(overlapping.end_time);
      continue;
    }
    const inWindow = frames.filter((frame) => frame.captured_at >= winStart && frame.captured_at < winEnd);
    run(db, `INSERT OR IGNORE INTO segments
      (device_id, start_time, end_time, status, created_at, updated_at)
      VALUES (?1, ?2, ?3, 'pending', ?4, ?4)`, [anchor.device_id, winStart, winEnd, nowMs]);
    const segmentId = required(get(db, `SELECT id FROM segments
      WHERE device_id = ?1 AND start_time = ?2 AND end_time = ?3`, [anchor.device_id, winStart, winEnd])).id;
    const slots = Math.max(1, Math.trunc(durationMs / sampleIntervalMs));
    const picked = new Set<number>();
    for (let index = 0; index < slots; index += 1) {
      const nearest = nearestFrame(inWindow, winStart + index * sampleIntervalMs);
      if (nearest && !picked.has(nearest.id)) {
        picked.add(nearest.id);
        run(db, `INSERT OR IGNORE INTO segment_samples (segment_id, screenshot_id, position_index)
          VALUES (?1, ?2, ?3)`, [segmentId, nearest.id, index]);
      }
    }
    if (picked.size === 0) {
      try {
        run(db, 'DELETE FROM segments WHERE id = ?1', [segmentId]);
      } catch {
        // 空窗口的删除失败不影响后续窗口规划。
      }
    } else {
      created += 1;
    }
    advance(winEnd);
  }
  return created;
}

function daySegments({ day, activity }: any): SegmentRow[] {
  const [dayStart, dayEnd] = localDayRange(day);
  // 时间线右栏每 60 s 轮询一次：数据 worker 里走常驻连接，不再每次开库 + 迁移（见 connection.ts）
  return withDatabase((db) => {
    const rows = all(db, `SELECT ${SEGMENT_COLS}
      FROM segments s LEFT JOIN segment_results r ON r.segment_id = s.id
      WHERE s.start_time >= ?3 AND s.start_time < ?2 AND s.end_time > ?1
        AND ${ROOT_SEGMENT_WHERE}
      ORDER BY s.start_time DESC`, [dayStart, dayEnd, dayStart - 7 * DAY_MS]).map(segmentRow);
    fillSegmentSamples(db, rows, UI_SAMPLE_LIMIT);
    // 只有动态页要（{ activity: true }）：自动归纳、批量补全与时间线右栏每次刷新都不该替它付这次扫描
    if (activity === true) fillSegmentActivity(db, rows);
    return rows;
  });
}

/* ---------------- 浏览器扩展记录：读取时套用当前策略 ---------------- */

/**
 * 读数据时的浏览器策略：每次读都取 config.json 的当前值（落库时的规则可能已经变了）。
 * 前三项来自 readBrowserPolicy；后三项是约定的新键，这里按约定的默认值自己读。
 *   browser_record_search    默认 true；false 时网址里的搜索词不再显示，也不给 AI
 *   browser_record_downloads 默认 false；false 时下载记录不给 AI
 *   browser_url_detail       'full'（默认）| 'domain'：只显示到网站（协议 + 主机）
 */
export type BrowserReadPolicy = BrowserPolicy & {
  recordSearch: boolean;
  recordDownloads: boolean;
  urlDetail: 'full' | 'domain';
};

export function browserReadPolicy(config: Record<string, any> = readConfig()): BrowserReadPolicy {
  return {
    ...readBrowserPolicy(config),
    recordSearch: config.browser_record_search !== false,
    recordDownloads: config.browser_record_downloads === true,
    urlDetail: config.browser_url_detail === 'domain' ? 'domain' : 'full',
  };
}

/** 套过当前策略、可以显示 / 交给 AI 的网页；domain 是存储用的 ASCII（punycode）写法 */
export type VisiblePage = { url: string; domain: string; title: string | null; how: BrowserMatch['how'] };

/**
 * 当前策略下这个标签算排除：落库时就排除的、命中现在的 excluded_domains（含子域名）的，以及跳过无痕时的无痕页面。
 * 不看接收开关：关了「接收浏览器扩展的网页记录」也照样算（只是不再给网址、标题这些），
 * 免得关掉接收后，以前拦下的截图又发给服务商。一帧的截图能不能发给 AI 看 excludedFrame（还要照守卫规则②看焦点标签）。
 */
export function excludedByPolicy(
  match: Pick<BrowserMatch, 'excluded' | 'incognito' | 'domain'> | null | undefined,
  policy: BrowserReadPolicy,
): boolean {
  return !!match && (match.excluded || (match.incognito && policy.skipIncognito) || domainMatches(match.domain, policy.excludedDomains));
}

/**
 * 当前策略下这一帧的截图不能发给 AI（删的时候也不算确认干净）：对上的网页算排除（excludedByPolicy），
 * 或者照引擎守卫规则②，截图那一刻（及之后 LOOKAHEAD_MS 内）在线、同一种浏览器的会话有焦点窗口的活动标签算排除，
 * 不管帧有没有窗口标题（alignForExclusion / alignFramesGuarded 的 focus，复审 privacy#2）。
 */
export function excludedFrame(aligned: GuardedMatch, policy: BrowserReadPolicy): boolean {
  return excludedByPolicy(aligned.match, policy) || excludedByPolicy(aligned.focus, policy);
}

/**
 * 抽屉（day_segments）、查看器（frame_page）、AI（segment_browser_context）共用的唯一一道过滤：
 *   - 关闭接收（browser_extension_enabled=false）：什么都不给；
 *   - 排除的网站（落库时或现在的清单，以及删记录前记下的帧，见 alignWithPolicy）、跳过无痕时的无痕页面：
 *     不给网址、域名、标题，帧照常按窗口标题统计；
 *   - 关掉「记录搜索词」：网址里的搜索词参数去掉（和宿主落库时同一组，见 withoutSearchTerms）；只记域名：网址只留到网站。
 * 返回 null = 这一帧当作没对上网页。截图能不能发给 AI 另看 excludedFrame（不看接收开关，还照守卫规则②看焦点标签）。
 */
export function visiblePage(match: BrowserMatch | null | undefined, policy: BrowserReadPolicy): VisiblePage | null {
  if (!policy.enabled || !match || !match.url || !match.domain) return null;
  if (match.excluded || (match.incognito && policy.skipIncognito)) return null;
  if (domainMatches(match.domain, policy.excludedDomains)) return null;
  let url = match.url;
  if (!policy.recordSearch) url = withoutSearchTerms(url);
  if (policy.urlDetail === 'domain') url = siteOnly(url);
  return { url, domain: match.domain, title: match.title, how: match.how };
}

/**
 * 去掉网址里的搜索词：先删宿主落库时删的同一组参数（stripSearchQuery：搜索词本身，以及 oq、bs、pq、as_q 这类
 * 「原始输入」「上一次搜索」），再删值和搜索词一模一样的其他参数（引擎自己另带一份的写法）。只会比宿主多删、不会少删。
 */
function withoutSearchTerms(url: string): string {
  const hit = searchQueryOf(url);
  const stripped = stripSearchQuery(url) ?? url;
  if (!hit) return stripped;
  let parsed: URL;
  try {
    parsed = new URL(stripped);
  } catch {
    return stripped;
  }
  let removed = false;
  for (const name of [...new Set(parsed.searchParams.keys())]) {
    if (parsed.searchParams.getAll(name).some((value) => value.replace(/\s+/g, ' ').trim().slice(0, 500) === hit.query)) {
      parsed.searchParams.delete(name);
      removed = true;
    }
  }
  return removed ? parsed.href : stripped;
}

/** 只记域名时：网址只留协议 + 主机（+ 端口） */
function siteOnly(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== 'null' ? `${parsed.origin}/` : url;
  } catch {
    return url;
  }
}

/** 浏览器自己的名字（不同语言的常见写法）；窗口标题只是这个时，它和应用名一样没有信息量 */
const BROWSER_PRODUCT_NAMES: Record<string, readonly string[]> = {
  chrome: ['google chrome'],
  edge: ['microsoft edge'],
  brave: ['brave', 'brave browser'],
  vivaldi: ['vivaldi'],
  opera: ['opera', 'opera gx'],
  chromium: ['chromium'],
  arc: ['arc'],
  firefox: ['firefox', 'mozilla firefox'],
  '360': ['360安全浏览器', '360极速浏览器', '360 secure browser'],
  qq: ['qq浏览器', 'qq browser'],
  sogou: ['搜狗浏览器', '搜狗高速浏览器'],
  yandex: ['yandex', 'yandex browser', 'яндекс браузер'],
};

/** 窗口标题是不是就是应用名（可执行文件名、浏览器名）：这样的帧可以按有焦点窗口认网页 */
export function isAppNameTitle(windowTitle: string | null | undefined, appId: string | null | undefined): boolean {
  const title = normalizeTitle(windowTitle);
  if (!title || !appId) return false;
  if (title === appId.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '')) return true;
  const family = browserFamilyOf(appId);
  return family !== null && (title === family || (BROWSER_PRODUCT_NAMES[family] ?? []).includes(title));
}

type AlignableFrame = { id: number; capturedAt: number; appId: string | null; windowTitle: string | null; deviceId: string | null };
type DeviceEvent = BrowserEvent & { deviceId: string | null };

function alignableFrame(row: DbRow): AlignableFrame {
  return {
    id: Number(row.id),
    capturedAt: Number(row.captured_at),
    appId: (row.app_id as string | null) ?? null,
    windowTitle: typeof row.window_title === 'string' ? row.window_title : null,
    deviceId: (row.device_id as string | null) ?? null,
  };
}

/** 对齐用的事件（不含下载），ts ∈ [from, to) */
function loadAlignEvents(db: DatabaseSync, from: number, to: number): DeviceEvent[] {
  return all(db, `SELECT ${BROWSER_EVENT_COLS}, device_id FROM browser_events
    WHERE ts >= ?1 AND ts < ?2 AND kind <> 'download' ORDER BY ts, id`, [from, to])
    .map((row) => ({ ...browserEventFromRow(row), deviceId: (row.device_id as string | null) ?? null }));
}

/**
 * 帧逐一对齐（同样顺序返回），按设备分开：只用同一台设备（或没记设备）的扩展事件。
 * 窗口标题就是应用名的帧当作没有标题，让对齐退回「有焦点窗口的活动标签」。不是浏览器的帧、没有事件时给 none()。
 */
function alignByDevice<T>(
  frames: readonly AlignableFrame[],
  events: readonly DeviceEvent[],
  align: (frames: AlignFrame[], events: readonly DeviceEvent[]) => T[],
  none: () => T,
): T[] {
  const out = frames.map(none);
  if (events.length === 0) return out;
  const byDevice = new Map<string, number[]>();
  frames.forEach((frame, i) => {
    if (!browserFamilyOf(frame.appId)) return;
    const key = frame.deviceId ?? '';
    const list = byDevice.get(key);
    if (list) list.push(i);
    else byDevice.set(key, [i]);
  });
  for (const [device, indexes] of byDevice) {
    const own = device ? events.filter((event) => event.deviceId === null || event.deviceId === device) : events;
    const aligned = align(indexes.map((i) => ({
      capturedAt: frames[i].capturedAt,
      appId: frames[i].appId,
      windowTitle: isAppNameTitle(frames[i].windowTitle, frames[i].appId) ? null : frames[i].windowTitle,
    })), own);
    indexes.forEach((i, k) => {
      out[i] = aligned[k];
    });
  }
  return out;
}

/** 帧逐一对上标签（显示网址用，见 alignByDevice） */
function alignBrowserFrames(frames: readonly AlignableFrame[], events: readonly DeviceEvent[]): (BrowserMatch | null)[] {
  return alignByDevice(frames, events, alignFrames, () => null);
}

const NO_GUARDED_MATCH: GuardedMatch = Object.freeze({ match: null, focus: null });

/** 判断能不能发给 AI 用的对齐（见 alignFramesGuarded / excludedFrame）：焦点标签按 policy 判断敏感不敏感 */
function alignBrowserFramesGuarded(
  frames: readonly AlignableFrame[],
  events: readonly DeviceEvent[],
  policy: BrowserReadPolicy,
): GuardedMatch[] {
  return alignByDevice(frames, events, (own, ownEvents) => alignFramesGuarded(own, ownEvents, (tab) => excludedByPolicy(tab, policy)),
    () => NO_GUARDED_MATCH);
}

/** 给的帧里记在 browser_frame_exclusions 的（删浏览器记录前对上排除网站的帧，见 deleteBrowserEventsKeepingExclusions） */
function withheldFrameIds(db: DatabaseSync, ids: readonly number[]): Set<number> {
  const out = new Set<number>();
  if (ids.length === 0 || !get(db, 'SELECT 1 AS x FROM browser_frame_exclusions LIMIT 1')) return out;
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    for (const row of all(db, `SELECT screenshot_id FROM browser_frame_exclusions
      WHERE screenshot_id IN (${chunk.map(() => '?').join(',')})`, chunk)) out.add(Number(row.screenshot_id));
  }
  return out;
}

/** 记下的帧：当成对上了排除网站（没有网址、域名、标题），不管现在还能对上什么 */
function withheldMatch(frame: AlignableFrame, match: BrowserMatch | null): BrowserMatch {
  return {
    tabId: match?.tabId ?? -1,
    windowId: match?.windowId ?? null,
    url: null,
    domain: null,
    title: null,
    incognito: match?.incognito ?? false,
    excluded: true,
    at: match?.at ?? frame.capturedAt,
    sessionId: match?.sessionId ?? '',
    source: match?.source ?? '',
    browser: match?.browser ?? null,
    how: match?.how ?? 'focus',
  };
}

/**
 * 一批帧的对齐结果：关闭接收、没有浏览器帧时不读事件。
 * 删浏览器记录前记下的帧（browser_frame_exclusions）一律当排除网站：那些行已经删了，对齐认不出来，
 * 或者（按焦点认的帧）会退回更早的标签、被安到别的网页上。
 */
function alignWithPolicy(db: DatabaseSync, frames: readonly AlignableFrame[], policy: BrowserReadPolicy): (BrowserMatch | null)[] {
  return alignFramesFromDb(db, frames, policy, alignBrowserFrames, () => null, withheldMatch);
}

/**
 * 判断截图能不能发给 AI 用的对齐（excludedFrame 的输入；segment_browser_context 的 excludedFrameIds）：
 * alignWithPolicy 的结果（match，pages 照旧用它），再加照引擎守卫规则②认出的焦点标签（focus，见 alignFramesGuarded）。
 * 抽屉、查看器显示网址不走这里：规则②只决定截图发不发，不改帧对上的网页。
 */
function alignForExclusion(db: DatabaseSync, frames: readonly AlignableFrame[], policy: BrowserReadPolicy): GuardedMatch[] {
  return alignFramesFromDb(db, frames, policy, (all, events) => alignBrowserFramesGuarded(all, events, policy), () => NO_GUARDED_MATCH,
    (frame, aligned) => ({ match: withheldMatch(frame, aligned.match), focus: aligned.focus }));
}

/** alignWithPolicy / alignForExclusion 共用：读 [最早一帧 − LOOKBACK_MS, 最晚一帧 + LOOKAHEAD_MS] 的事件对齐，再套记号 */
function alignFramesFromDb<T>(
  db: DatabaseSync,
  frames: readonly AlignableFrame[],
  policy: BrowserReadPolicy,
  align: (frames: readonly AlignableFrame[], events: readonly DeviceEvent[]) => T[],
  none: () => T,
  withhold: (frame: AlignableFrame, aligned: T) => T,
): T[] {
  const browserFrames = frames.filter((frame) => browserFamilyOf(frame.appId));
  if (!policy.enabled || browserFrames.length === 0) return frames.map(none);
  let lo = Infinity;
  let hi = -Infinity;
  for (const frame of browserFrames) {
    lo = Math.min(lo, frame.capturedAt);
    hi = Math.max(hi, frame.capturedAt);
  }
  const out = align(frames, loadAlignEvents(db, lo - LOOKBACK_MS, hi + LOOKAHEAD_MS + 1));
  const withheld = withheldFrameIds(db, browserFrames.map((frame) => frame.id));
  if (withheld.size > 0) {
    frames.forEach((frame, i) => {
      if (withheld.has(frame.id)) out[i] = withhold(frame, out[i]);
    });
  }
  return out;
}

/**
 * 现在有没有可能有帧算排除（excludedFrame）：清单不空，或者有删记录时记下的帧、落库时就标了排除的行、
 * 跳过无痕时的无痕行。都是索引上的一次查找；全都没有时不用对齐。
 */
function exclusionPossible(db: DatabaseSync, policy: BrowserReadPolicy): boolean {
  return policy.excludedDomains.length > 0
    || db.prepare('SELECT 1 AS x FROM browser_frame_exclusions LIMIT 1').get() !== undefined
    || db.prepare('SELECT 1 AS x FROM browser_events WHERE excluded <> 0 LIMIT 1').get() !== undefined
    || (policy.skipIncognito && db.prepare('SELECT 1 AS x FROM browser_events WHERE incognito <> 0 LIMIT 1').get() !== undefined);
}

/** 删除浏览器记录的条件（WHERE 子句，不带 WHERE；参数用 ?），只引用 browser_events 自己的列 */
export type BrowserEventScope = { sql: string; params: SQLInputValue[] };

/** 找「删了就认不出是排除网站」的帧时，一次对齐最多多长时间的帧（事件另外往前多读 LOOKBACK_MS） */
const KEEP_CHUNK_MS = 6 * 3600_000;

/** 会改标签状态的事件（BrowserTimeline.apply 里写 tabs / active / focused 的几种）；出声、下载、hello 这些对不上任何帧 */
const STATE_KINDS = new Set(['tab_activated', 'tab_updated', 'checkpoint', 'window_focus', 'navigation']);

const SENSITIVE_COLS = 'id, ts, kind, session_id, window_id, focused, title';

/**
 * 这一行自己就可能让帧对上（不用看别的行）：
 *   - 有标题：帧的窗口标题可能对上它（任何窗口的活动标签都比，见 BrowserTimeline.match）；
 *   - 让窗口有焦点（window_focus、focused <> 0）：按焦点认得到它（没有标题的帧，以及判断能不能发给 AI 时照守卫规则②的所有帧，
 *     见 alignFramesGuarded）；
 *   - 不知道是哪个窗口：没法往下判断，当它能对上。
 * 剩下的是后台窗口里没有标题的行（扩展每 5 分钟的 checkpoint 会把每个窗口的活动标签都报一遍，排除 / 无痕的照样报，
 * 只是没有标题）：标题对不上，只有这个窗口在附近有过焦点，按焦点认才可能认到它，见 sensitiveEventTimes。
 */
function triggersAlone(row: DbRow): boolean {
  return normalizeTitle(typeof row.title === 'string' ? row.title : null) !== ''
    || row.window_id === null || row.window_id === undefined
    || row.kind === 'window_focus'
    || (row.focused !== null && row.focused !== undefined && Number(row.focused) !== 0);
}

/**
 * 现在可能让帧算排除的事件时间（升序）：落库时就标了排除的行、域名命中现在清单的行、跳过无痕时的无痕行；只看 id ≤ ceiling，
 * 只看会改标签状态的几种事件（STATE_KINDS）。
 * 后台窗口里没有标题的这类行（triggersAlone 为假）只有在同一会话、同一窗口前后 LOOKBACK_MS 内有过焦点
 * （window_focus 或 focused <> 0 的行）时才算：按焦点认（没有标题的帧，或者照守卫规则②），得那个窗口有焦点、活动标签是它；
 * 焦点要在帧之前 LOOKBACK_MS 里设上（或者帧之后 LOOKAHEAD_MS 内切过去），
 * 帧又在这一行之后 LOOKBACK_MS 里，所以焦点行离这一行不超过 LOOKBACK_MS。焦点切到别的标签（带 tabId 的 window_focus、
 * 别的标签的 tab_activated）会换掉活动标签，算进来只是多对齐几块，不会漏。这样后台窗口里一直开着排除网站或无痕页、
 * 却从没切过去时，它每 5 分钟的 checkpoint 不会让整段历史都去对齐。
 * 全走索引，不读整表：excluded / incognito 各有一个只收这些行的部分索引；域名沿 (domain, ts) 索引一次一跳地列出不同的域名
 * （每跳一次 B 树查找），命中清单的再按域名取；焦点行走 idx_browser_events_focus（会话 + 窗口 + 时间，只收有焦点的行）。
 * 条件里不写 id ≤ ceiling：写了 SQLite 会改走主键整表扫描，所以取出 id 在这里比。
 */
function sensitiveEventTimes(db: DatabaseSync, policy: BrowserReadPolicy, ceiling: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  /** 会话 + 窗口 → 后台行的时间 */
  const background = new Map<string, { sessionId: string; windowId: number; times: number[] }>();
  const take = (rows: Iterable<DbRow>) => {
    for (const row of rows) {
      const id = Number(row.id);
      if (id > ceiling || seen.has(id) || !STATE_KINDS.has(String(row.kind))) continue;
      seen.add(id);
      const ts = Number(row.ts);
      if (triggersAlone(row)) {
        out.push(ts);
        continue;
      }
      const sessionId = String(row.session_id ?? '');
      const windowId = Number(row.window_id);
      const key = `${sessionId}\u0000${windowId}`;
      const group = background.get(key);
      if (group) group.times.push(ts);
      else background.set(key, { sessionId, windowId, times: [ts] });
    }
  };
  take(db.prepare(`SELECT ${SENSITIVE_COLS} FROM browser_events WHERE excluded <> 0`).iterate());
  if (policy.skipIncognito) take(db.prepare(`SELECT ${SENSITIVE_COLS} FROM browser_events WHERE incognito <> 0`).iterate());
  if (policy.excludedDomains.length > 0) {
    const next = db.prepare('SELECT domain FROM browser_events WHERE domain > ? ORDER BY domain LIMIT 1');
    const byDomain = db.prepare(`SELECT ${SENSITIVE_COLS} FROM browser_events WHERE domain = ?`);
    for (let row = next.get(''); row; row = next.get(String(row.domain))) {
      if (domainMatches(String(row.domain), policy.excludedDomains)) take(byDomain.iterate(String(row.domain)));
    }
  }
  if (background.size > 0) {
    // 条件要和 idx_browser_events_focus 的 WHERE 一字不差（focused <> 0 OR kind = 'window_focus'），SQLite 才用这个部分索引
    const focusRows = db.prepare(`SELECT ts FROM browser_events
      WHERE session_id = ? AND window_id = ? AND ts >= ? AND ts <= ? AND (focused <> 0 OR kind = 'window_focus') ORDER BY ts`);
    for (const { sessionId, windowId, times } of background.values()) {
      times.sort((a, b) => a - b);
      // 相邻的 ±LOOKBACK_MS 合成一段，一段查一次焦点行
      for (let i = 0; i < times.length;) {
        let j = i + 1;
        while (j < times.length && times[j] - LOOKBACK_MS <= times[j - 1] + LOOKBACK_MS) j += 1;
        const focus = focusRows.all(sessionId, windowId, times[i] - LOOKBACK_MS, times[j - 1] + LOOKBACK_MS)
          .map((row) => Number(row.ts));
        if (focus.length > 0) {
          let k = 0;
          for (let m = i; m < j; m += 1) {
            const t = times[m];
            while (k < focus.length && focus[k] < t - LOOKBACK_MS) k += 1;
            if (k < focus.length && focus[k] <= t + LOOKBACK_MS) out.push(t);
          }
        }
        i = j;
      }
    }
  }
  return out.sort((a, b) => a - b);
}

/**
 * 敏感事件 t 能让 [t − LOOKAHEAD_MS, t + LOOKBACK_MS] 里的帧对上排除的标签：往后最多 LOOKBACK_MS，是因为扩展每 5 分钟
 * 发一次 checkpoint 重报每个窗口的活动标签（排除 / 无痕照样标着），对齐的回看窗口也就这么长（见 browser-align.ts）。
 * 重叠的合并，再切成不超过 KEEP_CHUNK_MS 的块；返回半开区间 [start, end)。
 */
function candidateWindows(times: readonly number[]): [number, number][] {
  const merged: [number, number][] = [];
  for (const t of times) {
    const lo = t - LOOKAHEAD_MS;
    const hi = t + LOOKBACK_MS + 1;
    const last = merged[merged.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  const out: [number, number][] = [];
  for (const [lo, hi] of merged) {
    for (let start = lo; start < hi; start += KEEP_CHUNK_MS) out.push([start, Math.min(hi, start + KEEP_CHUNK_MS)]);
  }
  return out;
}

/**
 * 删前算排除、删后不再算排除的浏览器帧（按当前策略；不管现在开没开接收，免得关着接收时删记录、再打开后漏掉）。
 * 帧要算排除，回看窗口里得有一条敏感事件（sensitiveEventTimes），所以只看这些事件附近的帧（candidateWindows），
 * 删一个没排除的网站、或者清单里的网站很少去时，绝大多数历史根本不读。每块再按顺序做便宜的判断：
 *   1. 事件窗口 [块开头 − LOOKBACK_MS, 块结尾 + LOOKAHEAD_MS) 里没有要删的行（按 ts 索引的 EXISTS）→ 删了也不变，跳过；
 *   2. 读块里的帧（非浏览器帧不对齐）和事件，对齐一遍，删前算排除的帧（excludedFrame，含照守卫规则②按焦点认的）才是候选；
 *   3. 候选帧再拿删后还在的事件对齐一遍（对齐结果只看截图那一刻之前、之后 LOOKAHEAD_MS 以内的事件，和同批还有哪些帧无关）；
 *      删后一条事件都不剩（清除全部就是这样）就不用对齐，全部记下。
 */
function framesLosingExclusion(db: DatabaseSync, scope: BrowserEventScope, ceiling: number): number[] {
  const policy: BrowserReadPolicy = { ...browserReadPolicy(), enabled: true };
  const times = sensitiveEventTimes(db, policy, ceiling);
  if (times.length === 0) return [];
  const doomedNear = db.prepare(`SELECT 1 AS x FROM browser_events
    WHERE ts >= ? AND ts < ? AND id <= ? AND kind <> 'download' AND (${scope.sql}) LIMIT 1`);
  const frameRows = db.prepare(`SELECT id, captured_at, app_id, window_title, device_id FROM screenshots
    WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ? AND captured_at < ? ORDER BY captured_at`);
  const eventRows = db.prepare(`SELECT ${BROWSER_EVENT_COLS}, device_id, CASE WHEN (${scope.sql}) THEN 1 ELSE 0 END AS doomed
    FROM browser_events WHERE ts >= ? AND ts < ? AND id <= ? AND kind <> 'download' ORDER BY ts, id`);
  const out = new Set<number>();
  for (const [start, end] of candidateWindows(times)) {
    const from = start - LOOKBACK_MS;
    const to = end + LOOKAHEAD_MS;
    if (!doomedNear.get(from, to, ceiling, ...scope.params)) continue;
    const frames = frameRows.all(start, end).map(alignableFrame).filter((frame) => browserFamilyOf(frame.appId));
    if (frames.length === 0) continue;
    const events = eventRows.all(...scope.params, from, to, ceiling).map((row) => ({
      ...browserEventFromRow(row), deviceId: (row.device_id as string | null) ?? null, doomed: Number(row.doomed) !== 0,
    }));
    const before = alignBrowserFramesGuarded(frames, events, policy);
    const losing = frames.filter((_frame, i) => excludedFrame(before[i], policy));
    if (losing.length === 0) continue;
    const rest = events.filter((event) => !event.doomed);
    if (rest.length === 0) {
      for (const frame of losing) out.add(frame.id);
      continue;
    }
    const after = alignBrowserFramesGuarded(losing, rest, policy);
    losing.forEach((frame, i) => {
      if (!excludedFrame(after[i], policy)) out.add(frame.id);
    });
  }
  return [...out];
}

/**
 * 扩展连不上宿主时会把事件排队，连上后补发（排队超过 10 分钟的丢掉，见 browser-extension/background.js QUEUE_MAX_AGE_MS），
 * 时间是事件发生的时间：这么近截的浏览器帧，删的时候对不上，之后可能又对得上（可能就是排除的网站）
 */
const LATE_EVENTS_MS = 20 * 60_000;

/** 要删的帧的范围（WHERE 子句，不带 WHERE；参数用 ?），只引用 screenshots 自己的列 */
export type FrameScope = { sql: string; params: SQLInputValue[] };

/** framesPossiblyExcluded 按的规则：不看接收开关；无痕页面不管现在跳不跳过无痕都算 */
function possiblyExcludedPolicy(): BrowserReadPolicy {
  return { ...browserReadPolicy(), enabled: true, skipIncognito: true };
}

/**
 * framesPossiblyExcluded 用到的排除规则（排除清单；跳过无痕在那里总是算上）的指纹，一样就是按同一套规则算。
 * 删帧要跑好几分钟（media.ts deleteFrames），每批删之前比一次：中途改了规则才按新规则重算还没删的帧。
 * 只看会改变判断的部分：清单换个写法（大小写、www.、顺序）、改接收开关、搜索词、网址详略都不算变。
 */
export function possiblyExcludedRulesKey(): string {
  const policy = possiblyExcludedPolicy();
  return JSON.stringify([policy.skipIncognito, [...policy.excludedDomains].sort()]);
}

/**
 * 要删的帧（scope）里，删了以后看不出是不是排除网站的浏览器帧，删之前调（删帧时记「确认干净」用，见 media.ts deleteFrames）：
 *   - 删浏览器记录时留下了记号的（browser_frame_exclusions）；
 *   - 按当时的规则算排除的（excludedFrame，同 segment_browser_context 的 excludedFrameIds，不看接收开关；
 *     带窗口标题的帧也照守卫规则②看截图那一刻有焦点的标签）；
 *     无痕页面不管现在跳不跳过无痕都算（跳过无痕默认开，关掉期间截的无痕页面之后又打开跳过时要扣下）；
 *   - 有过网页记录、而且是刚截的（LATE_EVENTS_MS 内）：排队的事件可能还没到。
 * 不是浏览器的帧、对不上任何网页的、对上的网页不算排除的都不在里面：删的时候就确认干净了。
 * 和 framesLosingExclusion 一样只对齐敏感事件附近的帧（sensitiveEventTimes / candidateWindows），删几十万帧也只读这几块。
 * 删帧开始时算一次；删除中途规则变了（possiblyExcludedRulesKey），deleteFrames 拿新规则对还没删的帧再算一次、并进来，
 * 中途留下的记号它每批自己查。
 * 之后再改排除规则不影响已经删掉的帧（和删网页记录同一个取舍：删的时候认不出来的，之后也认不出来）。
 */
export function framesPossiblyExcluded(db: DatabaseSync, scope: FrameScope, now = Date.now()): Set<number> {
  const out = new Set<number>();
  const addBrowser = (rows: Iterable<DbRow>) => {
    for (const row of rows) if (browserFamilyOf(row.app_id as string | null)) out.add(Number(row.id));
  };
  addBrowser(db.prepare(`SELECT id, app_id FROM screenshots
    WHERE id IN (SELECT screenshot_id FROM browser_frame_exclusions) AND (${scope.sql})`).iterate(...scope.params));
  if (!everHadBrowserEvents(db)) return out;
  addBrowser(db.prepare(`SELECT id, app_id FROM screenshots
    WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ? AND (${scope.sql})`).iterate(now - LATE_EVENTS_MS, ...scope.params));
  const policy = possiblyExcludedPolicy();
  const times = sensitiveEventTimes(db, policy, Number.MAX_SAFE_INTEGER);
  if (times.length === 0) return out;
  const frameRows = db.prepare(`SELECT id, captured_at, app_id, window_title, device_id FROM screenshots
    WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ? AND captured_at < ? AND (${scope.sql}) ORDER BY captured_at`);
  for (const [start, end] of candidateWindows(times)) {
    const frames = frameRows.all(start, end, ...scope.params).map(alignableFrame).filter((frame) => browserFamilyOf(frame.appId));
    if (frames.length === 0) continue;
    const aligned = alignBrowserFramesGuarded(frames, loadAlignEvents(db, start - LOOKBACK_MS, end + LOOKAHEAD_MS), policy);
    frames.forEach((frame, i) => {
      if (excludedFrame(aligned[i], policy)) out.add(frame.id);
    });
  }
  return out;
}

/** 每批删多少行按上一批的耗时调，让一批持写锁大约这么久 */
const DELETE_BATCH_TARGET_MS = 100;
/** 连着删（批与批之间只有极短的空档）累计这么久，就停 DELETE_YIELD_MS */
const DELETE_YIELD_EVERY_MS = 400;
/**
 * 让出写锁多久：要长过 SQLite 忙等时最长的轮询间隔（100 ms），等着写库的引擎、宿主（busy_timeout 5 秒）才一定能插进来。
 * 这样别人最多等五六百毫秒，远低于 busy_timeout。
 */
const DELETE_YIELD_MS = 120;
/** 第一批的行数：还不知道一行要删多久（冷缓存、慢盘），先小一点 */
const DELETE_BATCH_FIRST = 200;
const DELETE_BATCH_MIN = 50;
const DELETE_BATCH_MAX = 10_000;

const pauseCell = new Int32Array(new SharedArrayBuffer(4));
/** 同步地停一会儿（数据 worker 本来就是串行的，停的时候没有别的命令要跑） */
function pause(ms: number): void {
  Atomics.wait(pauseCell, 0, 0, ms);
}

/**
 * 把 count 行分批删：run(start, end) 删第 [start, end) 行（一条语句、自动提交，一批一个短事务），返回删掉的行数。
 * 每批的成本要和这一批的行数成正比、和表多大无关（按明确的 id 删，不按范围加条件扫），持锁时间才按耗时调得住。
 * 写锁一次只持有一批的时间，累计到 DELETE_YIELD_EVERY_MS 就停 DELETE_YIELD_MS 让别的连接写进去。返回删掉的总行数。
 * 删帧（media.ts deleteFrames）也用它：一批帧一个事务。
 */
export function deleteInBatches(count: number, run: (start: number, end: number) => number): number {
  let deleted = 0;
  let size = DELETE_BATCH_FIRST;
  let held = 0;
  for (let i = 0; i < count;) {
    const j = Math.min(count, i + size);
    const began = performance.now();
    deleted += run(i, j);
    const took = performance.now() - began;
    i = j;
    if (i >= count) break;
    size = nextBatchSize(size, took);
    held += took;
    if (held >= DELETE_YIELD_EVERY_MS) {
      pause(DELETE_YIELD_MS);
      held = 0;
    }
  }
  return deleted;
}

function nextBatchSize(size: number, took: number): number {
  return Math.min(DELETE_BATCH_MAX, Math.max(DELETE_BATCH_MIN,
    Math.round(size * Math.min(2, DELETE_BATCH_TARGET_MS / Math.max(1, took)))));
}

/**
 * 同 deleteInBatches，给一跑几分钟的删帧用（media.ts deleteFrames：带 OCR 全文的帧，FTS5 trigram 索引里逐个三字组删，
 * 约 1 ms 多一帧，几十万帧要好几分钟）。每一批提交以后（安全点，没有做到一半的事）yieldTurn()：数据 worker 里排着的命令
 * 先跑（dispatch.ts），时间线、动态页的命令最多等一批（约 100 ms），不用等整个删除跑完。让出写锁时也不阻塞线程。
 */
export async function deleteInBatchesAsync(count: number, run: (start: number, end: number) => number): Promise<number> {
  let deleted = 0;
  let size = DELETE_BATCH_FIRST;
  let held = 0;
  for (let i = 0; i < count;) {
    const j = Math.min(count, i + size);
    const began = performance.now();
    deleted += run(i, j);
    const took = performance.now() - began;
    i = j;
    if (i >= count) break;
    size = nextBatchSize(size, took);
    held += took;
    if (held >= DELETE_YIELD_EVERY_MS) {
      await new Promise((resolve) => setTimeout(resolve, DELETE_YIELD_MS));
      held = 0;
    }
    await yieldTurn();
  }
  return deleted;
}

/** 记下这些帧（INSERT OR IGNORE），每 2000 帧一个短事务 */
function markFramesExcluded(db: DatabaseSync, ids: readonly number[]): void {
  if (ids.length === 0) return;
  const now = Date.now();
  const mark = db.prepare('INSERT OR IGNORE INTO browser_frame_exclusions (screenshot_id, created_at) VALUES (?, ?)');
  for (let start = 0; start < ids.length; start += 2000) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids.slice(start, start + 2000)) mark.run(id, now);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 保留原始错误
      }
      throw error;
    }
  }
}

/**
 * 删浏览器记录而截图留着：清除浏览器记录（按时间 / 网站 / 全部）、历史过期后留下的收藏帧、删别的浏览器应用的记录。
 * 帧对的是哪个网页，只在读取时由这些行算出来；行一删，原来对上「排除的网站」（或跳过无痕时的无痕页面）的帧就认不出来了——
 * 截图会重新发给 AI，按焦点认的帧还可能被安到更早的别的网页上。所以删之前先找出这样的帧（framesLosingExclusion），记进
 * browser_frame_exclusions，读取时照旧当排除网站处理（alignWithPolicy）。只存帧 id，不存网站、网址、标题；
 * 记下的帧不再跟着排除清单变：以后把网站移出清单，这些截图也不会再发给 AI（宁可少发），要放开只能在设置里清掉全部记号
 * （browser_frame_exclusions_clear）。截图删掉时记号一起删。
 * 先把记号提交，再读出要删的 id（只读，不持写锁），按明确的 id 分批删（deleteInBatches）：每批的成本只和这一批的行数有关，
 * 要删的行稀疏地散在几百万行里（按网站删一个很少去的网站）时也不会一条语句持锁扫大半张表；写锁不会一次持有好几秒，
 * 引擎、宿主照常写库。中途出错时记号已经在了，已删的那部分照样认得出排除。
 * 只删开始时已经在表里的行（id ≤ 当时最大的 id）：计算和删除对的是同一批行，期间宿主新写的行不动（行写进去以后不会再改）。
 * 另外两件事（都不存网址、标题）：
 *   - 某个来源最近一次 hello 要删时，把它的 detail_json 留进 browser_source_hello（keepLatestHellos）：
 *     正在用的会话的 hello 删了，browser_sources 仍知道它只写守卫要用的行、扩展版本、能不能进无痕窗口；
 *   - recordCleared（按时间 / 全部清除、历史过期）：记下删掉的这些行覆盖的时间段（browser_events_cleared），
 *     动态抽屉对这段时间的段不说「扩展未连接」。按网站删、删应用不记（别的网页记录还在）。
 * 返回删掉的条数。
 */
export function deleteBrowserEventsKeepingExclusions(
  db: DatabaseSync,
  scope: BrowserEventScope,
  options: { recordCleared?: boolean } = {},
): number {
  const ceiling = Number(db.prepare('SELECT max(id) AS v FROM browser_events').get()?.v ?? 0);
  if (ceiling <= 0) return 0;
  try {
    markFramesExcluded(db, framesLosingExclusion(db, scope, ceiling));
    keepLatestHellos(db, scope, ceiling);
    const doomed: number[] = [];
    let lo = Infinity;
    let hi = -Infinity;
    for (const row of db.prepare(`SELECT id, ts FROM browser_events WHERE (${scope.sql}) AND id <= ?`).iterate(...scope.params, ceiling)) {
      doomed.push(Number(row.id));
      const ts = Number(row.ts);
      if (ts < lo) lo = ts;
      if (ts > hi) hi = ts;
    }
    // 帧对的是截图那一刻之前 LOOKBACK_MS 里的事件：删掉的最后一行之后这么久的帧也认不出网页了
    if (options.recordCleared && doomed.length > 0) recordClearedRange(db, lo - LOOKAHEAD_MS, hi + LOOKBACK_MS);
    // 升序删：相邻的行多半在同一页上
    const ids = Float64Array.from(doomed).sort();
    const remove = db.prepare('DELETE FROM browser_events WHERE id IN (SELECT value FROM json_each(?))');
    return deleteInBatches(ids.length, (start, end) => Number(remove.run(JSON.stringify(Array.from(ids.subarray(start, end)))).changes));
  } finally {
    invalidateBrowserSourcesCache();
  }
}

/**
 * 每个来源最近一次 hello 在这次要删的行里时，留下它的浏览器名和 detail_json（版本、incognitoAllowed、guardOnly、protocol）。
 * 最近一次 hello 取 browser_sources 的累计（有缓存时不整表扫描），每个来源再按主键看一行。
 */
function keepLatestHellos(db: DatabaseSync, scope: BrowserEventScope, ceiling: number): void {
  const doomed = db.prepare(`SELECT id, source, browser, detail_json FROM browser_events WHERE id = ? AND id <= ? AND (${scope.sql})`);
  const keep = db.prepare(`INSERT INTO browser_source_hello (source, hello_id, browser, detail_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET hello_id = excluded.hello_id, browser = excluded.browser, detail_json = excluded.detail_json
    WHERE excluded.hello_id > browser_source_hello.hello_id`);
  for (const helloId of latestHelloIds(db).values()) {
    const row = doomed.get(helloId, ceiling, ...scope.params);
    if (row) keep.run(String(row.source), Number(row.id), (row.browser as string | null) ?? null, (row.detail_json as string | null) ?? null);
  }
}

/** 记下清除过网页记录的时间段 [lo, hi]，和重叠的合成一段 */
function recordClearedRange(db: DatabaseSync, from: number, to: number): void {
  let lo = Math.floor(from);
  let hi = Math.ceil(to);
  db.exec('BEGIN IMMEDIATE');
  try {
    const overlapping = db.prepare('SELECT start_ts, end_ts FROM browser_events_cleared WHERE end_ts >= ? AND start_ts <= ?').all(lo, hi);
    const remove = db.prepare('DELETE FROM browser_events_cleared WHERE start_ts = ?');
    for (const row of overlapping) {
      lo = Math.min(lo, Number(row.start_ts));
      hi = Math.max(hi, Number(row.end_ts));
      remove.run(Number(row.start_ts));
    }
    db.prepare('INSERT INTO browser_events_cleared (start_ts, end_ts) VALUES (?, ?)').run(lo, hi);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 保留原始错误
    }
    throw error;
  }
}

/** 删记录时记下的帧有多少（设置页显示，见 browser_frame_exclusions_clear） */
export function browserFrameExclusionCount(db: DatabaseSync): number {
  return Number(db.prepare('SELECT count(*) AS n FROM browser_frame_exclusions').get()?.n ?? 0);
}

/**
 * 清掉删记录时记下的全部帧：这些截图之后只按还剩下的浏览器记录和现在的规则判断——对应的记录已经删了，
 * 多半认不出原来是哪个网站，会照常发给 AI。用户明确确认后才调。分批删，返回清掉的条数。
 */
export function clearBrowserFrameExclusions(db: DatabaseSync): number {
  const ids = Float64Array.from(db.prepare('SELECT screenshot_id FROM browser_frame_exclusions ORDER BY screenshot_id').all()
    .map((row) => Number(row.screenshot_id)));
  // 表里全是要删的行：按主键范围删，扫到的就是这一批
  const remove = db.prepare('DELETE FROM browser_frame_exclusions WHERE screenshot_id >= ? AND screenshot_id <= ?');
  return deleteInBatches(ids.length, (start, end) => Number(remove.run(ids[start], ids[end - 1]).changes));
}

const clip = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
};

/** 每段带回的窗口标题条数与单条长度上限（抽屉也最多显示这么多） */
const ACTIVITY_TITLES = 8;
const ACTIVITY_TITLE_MAX = 200;

/**
 * 动态页的当段活动聚合：真实帧数、各应用帧数、帧数最多的窗口标题（装了浏览器扩展时，网页按网址聚合并带上域名）。
 * 一条查询取整段时间范围内的帧（五列，不带 OCR），再按 [start, end) 二分落到各段；
 * 与 plan_segments 规划窗口时一样不分设备（对齐浏览器事件时才按设备分开）。只读，不改表结构。
 * `device_id IN (SELECT id FROM devices)` 不筛掉任何行（device_id NOT NULL REFERENCES devices），
 * 只是让查询走 idx_screenshots_time(device_id, captured_at)：不带它就是整表扫描（连同行内的 OCR 文本页）。
 * 浏览器事件多取前 LOOKBACK_MS（截图那一刻的标签状态要从更早的事件重放出来）和后 LOOKAHEAD_MS，
 * 对上的网页过一遍 visiblePage（当前策略）。每条带上它覆盖的帧 id（渲染端按帧判断隐私遮挡）。
 * 最多 ACTIVITY_TITLES 条，按帧数降序；帧数相同时网页条目排在纯窗口标题前面。
 * 和清除过网页记录的时间段（browser_events_cleared）有重叠的段带 browserCleared。
 */
function fillSegmentActivity(db: DatabaseSync, rows: SegmentRow[]) {
  if (rows.length === 0) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of rows) {
    lo = Math.min(lo, row.startTime);
    hi = Math.max(hi, row.endTime);
  }
  const cleared = all(db, 'SELECT start_ts, end_ts FROM browser_events_cleared WHERE end_ts >= ?1 AND start_ts < ?2', [lo, hi]);
  if (cleared.length > 0) {
    for (const row of rows) {
      if (cleared.some((range) => Number(range.end_ts) >= row.startTime && Number(range.start_ts) < row.endTime)) row.browserCleared = true;
    }
  }
  const frames = all(db, `SELECT id, captured_at, app_id, window_title, device_id FROM screenshots
    WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ?1 AND captured_at < ?2
    ORDER BY captured_at`, [lo, hi]).map(alignableFrame);
  const times = frames.map((frame) => frame.capturedAt);
  const policy = browserReadPolicy();
  const matches = alignWithPolicy(db, frames, policy);
  const lowerBound = (target: number) => {
    let a = 0;
    let b = times.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (times[mid] < target) a = mid + 1;
      else b = mid;
    }
    return a;
  };
  type TitleEntry = NonNullable<SegmentRow['titles']>[number];
  for (const row of rows) {
    const apps = new Map<string, number>();
    const titles = new Map<string, TitleEntry>();
    let count = 0;
    for (let i = lowerBound(row.startTime); i < frames.length && times[i] < row.endTime; i += 1) {
      const frame = frames[i];
      const appId = frame.appId;
      count += 1;
      apps.set(appId ?? '', (apps.get(appId ?? '') ?? 0) + 1);
      const raw = frame.windowTitle?.trim() ?? '';
      const page = visiblePage(matches[i], policy);
      if (page) {
        // 同一网址算一条；标题取扩展给的标签标题（不带「- Google Chrome」这类后缀）
        const key = `${appId ?? ''}\u0000url\u0000${page.url}`;
        const hit = titles.get(key);
        if (hit) {
          hit.frames += 1;
          hit.frameIds!.push(frame.id);
        } else {
          const title = (page.title ?? raw).slice(0, ACTIVITY_TITLE_MAX);
          titles.set(key, {
            appId, title, frames: 1, url: page.url, domain: displayDomain(page.domain) ?? page.domain, frameIds: [frame.id],
          });
        }
        continue;
      }
      if (!raw) continue;
      const title = raw.length > ACTIVITY_TITLE_MAX ? raw.slice(0, ACTIVITY_TITLE_MAX) : raw;
      const key = `${appId ?? ''}\u0000${title}`;
      const hit = titles.get(key);
      if (hit) {
        hit.frames += 1;
        hit.frameIds!.push(frame.id);
      } else titles.set(key, { appId, title, frames: 1, frameIds: [frame.id] });
    }
    row.frameCount = count;
    row.apps = [...apps.entries()]
      .map(([appId, n]) => ({ appId: appId || null, frames: n }))
      .sort((a, b) => b.frames - a.frames);
    // sort 是稳定的：帧数、是否网页都相同的条目保持首次出现的顺序
    row.titles = [...titles.values()]
      .sort((a, b) => b.frames - a.frames || Number(b.url !== undefined) - Number(a.url !== undefined))
      .slice(0, ACTIVITY_TITLES);
  }
}

/**
 * 查看器「网页」行：这一帧对上的网页（取 [t − LOOKBACK_MS, t + LOOKAHEAD_MS] 的事件对齐，再套当前策略）。
 * domain 是显示用的 Unicode 写法（与 day_segments 一致）；对不上、被策略挡掉时返回 null。只读。
 */
function framePage({ frameId }: any): { url: string; domain: string; title: string | null; how: BrowserMatch['how'] } | null {
  const policy = browserReadPolicy();
  if (!policy.enabled) return null;
  const id = Number(frameId);
  if (!Number.isSafeInteger(id)) return null;
  // 查看器每翻一帧调一次：数据 worker 里走常驻连接（见 connection.ts）
  return withDatabase((db) => {
    const row = get(db, 'SELECT id, captured_at, app_id, window_title, device_id FROM screenshots WHERE id = ?1', [id]);
    if (!row) return null;
    const frame = alignableFrame(row);
    const page = visiblePage(alignWithPolicy(db, [frame], policy)[0], policy);
    return page ? { url: page.url, domain: displayDomain(page.domain) ?? page.domain, title: page.title, how: page.how } : null;
  });
}

/** segment_browser_context 每块的条数与单条长度上限 */
const CONTEXT_SEARCHES = 8;
const CONTEXT_DOWNLOADS = 8;
const CONTEXT_TEXT_MAX = 100;
const CONTEXT_TITLE_MAX = 200;

export type DownloadState = 'complete' | 'interrupted' | 'in_progress';

type BrowserContext = {
  /** 排除的网站、跳过的无痕页面不在这里（也没有 excluded / incognito 标记）：排除只看 excludedFrameIds */
  pages: { frameId: number; domain: string; title: string | null; how: BrowserMatch['how'] }[];
  /** engine 是给人看的名字（searchEngineName），认不出时为 null */
  searches: { ts: number; engine: string | null; query: string }[];
  downloads: { ts: number; filename: string; domain: string | null; state: DownloadState | null }[];
  /**
   * 对上了现在排除的网站的帧、跳过无痕时的无痕页面，截图那一刻有焦点的标签是这样的帧（照守卫规则②，不管有没有窗口标题；
   * 见 excludedFrame），以及删浏览器记录前记下的帧（browser_frame_exclusions）：
   * AI 请求里要把这些图整张拿掉。哪些帧属于排除网站，以这一项为准（已删、无法确认的另见 missingFrameIds，也整张不发）；
   * 关了接收也照样给
   */
  excludedFrameIds: number[];
  /**
   * 请求了、但问的时候已经不在 screenshots 里的帧，去掉删的时候确认了不是排除网站的（deleted_clean_frames）；按请求的顺序。
   * 删帧会连记号一起删，再也看不出它是不是排除的网站，AI 一侧按「删了、无法确认」处理：文字、图片都不发，相关摘要扣下。
   * 渲染端是先读帧（OCR、样本、段看过的截图）再问这里，两条命令之间数据 worker 可能删掉了一批（长任务两批之间先跑排着的命令，
   * dispatch.ts）。和 excludedFrameIds 一样不看接收开关；旧版数据 worker 没有这一项
   */
  missingFrameIds: number[];
};

/**
 * 搜索引擎 / 站内搜索的显示名。键是 shared/browser-url.ts SEARCH_RULES 的 engine id（落库在 search_engine 列，
 * 宿主和兜底解析都用 searchQueryOf 得到它），值会原样写进 AI 提示词。用各家自己的品牌写法，不随界面语言变
 * （和应用名一样是专有名词）。id → 显示名只在这里映射。
 */
export const SEARCH_ENGINE_NAMES: Readonly<Record<string, string>> = {
  google: 'Google',
  bing: 'Bing',
  duckduckgo: 'DuckDuckGo',
  baidu: 'Baidu',
  yandex: 'Yandex',
  yahoo: 'Yahoo!',
  naver: 'Naver',
  ecosia: 'Ecosia',
  brave: 'Brave Search',
  startpage: 'Startpage',
  qwant: 'Qwant',
  seznam: 'Seznam',
  sogou: 'Sogou',
  so360: '360 Search',
  kagi: 'Kagi',
  youtube: 'YouTube',
  bilibili: 'bilibili',
  github: 'GitHub',
  wikipedia: 'Wikipedia',
  amazon: 'Amazon',
  reddit: 'Reddit',
  x: 'X (Twitter)',
  stackoverflow: 'Stack Overflow',
  zhihu: 'Zhihu',
};

/** engine id → 显示名；没有 id 时为 null，表里没有的（更新版宿主新加的引擎）原样返回 id */
export function searchEngineName(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const key = id.trim().toLowerCase();
  if (!key) return null;
  return Object.hasOwn(SEARCH_ENGINE_NAMES, key) ? SEARCH_ENGINE_NAMES[key] : id.trim();
}

/**
 * 下载状态（browser_events.transition，扩展给的 chrome.downloads DownloadItem.state 原样落库）→ 约定的三种；
 * 认不出的为 null（提示词里就不写状态）。
 */
export function downloadState(value: unknown): DownloadState | null {
  if (typeof value !== 'string') return null;
  switch (value.trim().toLowerCase().replace(/[\s-]+/g, '_')) {
    case 'complete':
    case 'completed':
      return 'complete';
    case 'interrupted':
    case 'cancelled':
    case 'canceled':
    case 'failed':
      return 'interrupted';
    case 'in_progress':
    case 'inprogress':
      return 'in_progress';
    default:
      return null;
  }
}

const finiteNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function framesByIds(db: DatabaseSync, ids: readonly number[]): AlignableFrame[] {
  const out: AlignableFrame[] = [];
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    out.push(...all(db, `SELECT id, captured_at, app_id, window_title, device_id FROM screenshots
      WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk).map(alignableFrame));
  }
  return out;
}

/**
 * AI 归纳用的浏览器上下文（只读，沿用 LOOKBACK_MS）：
 *   pages     每张样本帧对上的网站 + 标签标题：只要按窗口标题对上的；按焦点对上的只在窗口标题为空或就是应用名时才用。不带网址。
 *   searches  includeSearches 且开着「记录搜索词」时：[start, end] 里导航行的搜索词，再用样本帧对上的网址兜底解析；
 *             按时间排、去掉连续重复，最多 8 条、每条 100 字；engine 是显示名（Google、Bing、Baidu…）
 *   downloads includeDownloads 且开着「记录下载」时：[start, end] 里的下载（同一下载取最后的状态），最多 8 条；
 *             state 是 'complete' | 'interrupted' | 'in_progress'（认不出为 null）
 *   excludedFrameIds 对上了排除网站的样本帧（含删浏览器记录前记下的帧、跳过无痕时的无痕页面，以及照守卫规则②截图那一刻
 *             焦点在这些页面上的帧，不管有没有窗口标题，见 excludedFrame）：哪些帧属于排除网站
 *             以它为准（pages 里不会出现这些帧）
 *   missingFrameIds 请求了、问的时候已经删掉、删的时候又没确认干净的帧（见 BrowserContext）：和 excludedFrameIds
 *             一样不能发（帧和它的判断在同一条命令里读，中间不会再插进删除）
 * 全部先过当前策略（visiblePage / excludedFrame）。关闭接收时 pages、searches、downloads 是空的，
 * excludedFrameIds、missingFrameIds 照样算（不看接收开关，见 excludedByPolicy）：关掉接收不能让以前拦下的截图发出去。
 */
function segmentBrowserContext(args: any = {}): BrowserContext {
  const policy = browserReadPolicy();
  const result: BrowserContext = { pages: [], searches: [], downloads: [], excludedFrameIds: [], missingFrameIds: [] };
  const ids = [...new Set((Array.isArray(args.frameIds) ? args.frameIds : [])
    .map(Number).filter((id: number) => Number.isSafeInteger(id)))] as number[];
  if (!policy.enabled && ids.length === 0) return result;
  const wantSearches = policy.enabled && args.includeSearches === true && policy.recordSearch;
  const wantDownloads = policy.enabled && args.includeDownloads === true && policy.recordDownloads;
  return withDatabase((db) => {
    const byId = new Map(framesByIds(db, ids).map((frame) => [frame.id, frame]));
    // 已经删掉的帧：删的时候确认干净的照旧算干净，其余看不出是不是排除的网站（排除规则里有没有东西都一样，
    // 删的时候按当时的规则判断过）
    const gone = ids.filter((id) => !byId.has(id));
    if (gone.length > 0) {
      const clean = new Set(deletedNonBrowser(db, gone));
      result.missingFrameIds = gone.filter((id) => !clean.has(id));
    }
    if (!policy.enabled && !exclusionPossible(db, policy)) return result;
    const frames = ids.flatMap((id) => byId.get(id) ?? []);
    const aligned = alignForExclusion(db, frames, { ...policy, enabled: true });
    const fallbackSearches: BrowserContext['searches'] = [];
    frames.forEach((frame, i) => {
      const match = aligned[i].match;
      if (excludedFrame(aligned[i], policy)) {
        result.excludedFrameIds.push(frame.id);
        return;
      }
      if (!policy.enabled) return;
      const page = visiblePage(match, policy);
      if (!page) return;
      if (page.how === 'focus' && normalizeTitle(frame.windowTitle) && !isAppNameTitle(frame.windowTitle, frame.appId)) return;
      result.pages.push({
        frameId: frame.id,
        domain: displayDomain(page.domain) ?? page.domain,
        title: page.title ? clip(page.title, CONTEXT_TITLE_MAX) : null,
        how: page.how,
      });
      const hit = wantSearches ? searchQueryOf(match!.url) : null;
      if (hit) fallbackSearches.push({ ts: frame.capturedAt, engine: searchEngineName(hit.engine), query: hit.query });
    });

    if (!policy.enabled) return result;
    const times = frames.map((frame) => frame.capturedAt);
    const start = finiteNumber(args.start) ?? (times.length ? Math.min(...times) : null);
    const end = finiteNumber(args.end) ?? (times.length ? Math.max(...times) : null);
    if (start === null || end === null || (!wantSearches && !wantDownloads)) return result;
    const devices = new Set(frames.map((frame) => frame.deviceId).filter((device): device is string => device !== null));
    const sameDevice = (row: DbRow) => devices.size === 0 || row.device_id == null || devices.has(row.device_id);
    const hidden = (row: DbRow) => Number(row.excluded ?? 0) !== 0
      || (Number(row.incognito ?? 0) !== 0 && policy.skipIncognito)
      || domainMatches(row.domain, policy.excludedDomains);

    if (wantSearches) {
      const found = all(db, `SELECT id, ts, domain, incognito, excluded, search_engine, search_query, device_id
        FROM browser_events WHERE kind = 'navigation' AND search_query IS NOT NULL AND ts >= ?1 AND ts <= ?2
          -- 0.2.1 之前的宿主连后台标签的导航也存了搜索词；后台的不算这段时间的搜索
          AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.active') IS NOT 0 ELSE 1 END
        ORDER BY ts, id`, [start, end])
        .filter((row) => sameDevice(row) && !hidden(row))
        .map((row) => ({ ts: Number(row.ts), engine: searchEngineName(row.search_engine), query: String(row.search_query) }));
      const merged = [...found, ...fallbackSearches.filter((s) => s.ts >= start && s.ts <= end)]
        .sort((a, b) => a.ts - b.ts);
      let previous = '';
      for (const search of merged) {
        const query = clip(search.query.replace(/\s+/g, ' ').trim(), CONTEXT_TEXT_MAX);
        if (!query) continue;
        const key = `${search.engine ?? ''}\u0000${query.toLowerCase()}`;
        if (key === previous) continue;
        previous = key;
        result.searches.push({ ts: search.ts, engine: search.engine, query });
        if (result.searches.length >= CONTEXT_SEARCHES) break;
      }
    }

    if (wantDownloads) {
      const byDownload = new Map<string, BrowserContext['downloads'][number]>();
      for (const row of all(db, `SELECT id, ts, domain, title, transition, incognito, excluded, detail_json, device_id
        FROM browser_events WHERE kind = 'download' AND ts >= ?1 AND ts <= ?2 ORDER BY ts, id`, [start, end])) {
        if (!sameDevice(row) || hidden(row) || typeof row.title !== 'string' || !row.title.trim()) continue;
        let detail: any = null;
        try {
          detail = typeof row.detail_json === 'string' ? JSON.parse(row.detail_json) : null;
        } catch {
          detail = null;
        }
        if (domainMatches(typeof detail?.referrerDomain === 'string' ? detail.referrerDomain : null, policy.excludedDomains)) continue;
        const key = Number.isSafeInteger(detail?.id) ? `id:${detail.id}` : `f:${row.title}\u0000${row.domain ?? ''}`;
        const state = downloadState(row.transition);
        const prior = byDownload.get(key);
        if (prior) prior.state = state ?? prior.state;
        else {
          byDownload.set(key, {
            ts: Number(row.ts),
            filename: clip(row.title.trim(), CONTEXT_TEXT_MAX),
            domain: typeof row.domain === 'string' ? displayDomain(row.domain) ?? row.domain : null,
            state,
          });
        }
      }
      result.downloads = [...byDownload.values()].slice(0, CONTEXT_DOWNLOADS);
    }
    return result;
  });
}

function jsonStringList(value: any, key: string): string[] {
  const rows = value?.[key];
  return Array.isArray(rows)
    ? rows.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : [];
}

function firstCharacters(value: string, count: number): string {
  return Array.from(value).slice(0, count).join('');
}

const toolText = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const toolList = (value: unknown): any[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
function toolClock(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 助手 search_segments 拿到的摘要。v2（"v": 2）依次是：标题、正文、经过（时间 + 标签（补充））、涉及的名称、
 * 记下的要点、合并前各段的标题；截到 3000 字（这是工具返回的体积上限，不是模型输出的限制）。老数据只给正文。
 */
function segmentSummaryForTool(output: string | null, structured: string | null) {
  let parsed: any;
  try {
    parsed = structured === null ? undefined : JSON.parse(structured);
  } catch {
    parsed = undefined;
  }
  if (parsed?.v === 2) {
    const lines: string[] = [];
    const title = toolText(parsed.title);
    const body = typeof parsed.overall_summary === 'string' ? parsed.overall_summary.trim() : '';
    if (title) lines.push(title);
    if (body) lines.push(body);
    const steps = toolList(parsed.steps).map((step) => {
      const range = [toolClock(step.start_ms), toolClock(step.end_ms)].filter(Boolean).join('–');
      const detail = toolText(step.detail);
      return `${range ? `${range} ` : ''}${toolText(step.label)}${detail ? `（${detail}）` : ''}`.trim();
    }).filter(Boolean);
    if (steps.length) lines.push(`经过：${steps.join('；')}`);
    const names = toolList(parsed.entities).map((entity) => toolText(entity.name)).filter(Boolean);
    if (names.length) lines.push(`涉及：${names.join('、')}`);
    const notes = jsonStringList(parsed, 'notes');
    if (notes.length) lines.push(`记下的：${notes.join('；')}`);
    const originals = toolList(parsed.originals).map((item) => {
      const range = [toolClock(item.start_ms), toolClock(item.end_ms)].filter(Boolean).join('–');
      return `${range ? `${range} ` : ''}${toolText(item.title)}`.trim();
    }).filter(Boolean);
    if (originals.length) lines.push(`合并自：${originals.join('；')}`);
    return {
      summary: firstCharacters(lines.join('\n'), 3000),
      apps: jsonStringList(parsed, 'apps'),
      categories: jsonStringList(parsed, 'categories'),
    };
  }
  const raw = typeof parsed?.overall_summary === 'string' ? parsed.overall_summary : (output ?? '');
  return {
    summary: firstCharacters(raw.split('<!--sm:original-->')[0].trim(), 1600),
    apps: jsonStringList(parsed, 'apps'),
    categories: jsonStringList(parsed, 'categories'),
  };
}

/**
 * 一页动态各自样本帧出自哪些应用（app_id，按样本张数从多到少；排除的应用不列）。还没归纳 / 归纳失败的段没有 AI 写的应用名，
 * AI 对话拿它告诉模型这段时间在用什么，不必再一段段去翻样本
 */
function sampleAppsOf(db: DatabaseSync, segmentIds: readonly number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (segmentIds.length === 0) return out;
  let excluded: Set<string>;
  try {
    excluded = excludedAppSet(readConfig());
  } catch {
    excluded = new Set();
  }
  for (const row of all(db, `SELECT sm.segment_id AS seg, sc.app_id AS app, count(*) AS n
    FROM segment_samples sm JOIN screenshots sc ON sc.id = sm.screenshot_id
    WHERE sm.segment_id IN (SELECT value FROM json_each(?1)) AND sc.app_id IS NOT NULL AND sc.app_id <> ''
    GROUP BY sm.segment_id, sc.app_id ORDER BY sm.segment_id, n DESC, sc.app_id`, [JSON.stringify(segmentIds)])) {
    const app = String(row.app);
    if (excluded.has(app.toLowerCase())) continue;
    const seg = Number(row.seg);
    const list = out.get(seg);
    if (list) list.push(app);
    else out.set(seg, [app]);
  }
  return out;
}

/**
 * AI 对话 search_segments 的一页。summarizedOnly：只要有 AI 摘要的段（翻一大段时间时跳过还没归纳 / 归纳失败的空行）；
 * 每段带 sampleApps（样本帧的 app_id，见 sampleAppsOf）
 */
function aiSearchSegments(args: any = {}) {
  return withDatabase((db) => {
    const query = (args.query ?? '').trim().toLowerCase();
    const app = (args.app ?? '').trim().toLowerCase();
    const limit = Math.min(50, Math.max(1, args.limit ?? 20));
    const offset = Math.min(args.offset ?? 0, 1_000_000);
    const whereSql = `${ROOT_SEGMENT_WHERE}
      AND (?1 IS NULL OR s.end_time > ?1)
      AND (?2 IS NULL OR s.start_time < ?2)
      AND (?3 = '' OR instr(lower(coalesce(r.output_text,'') || ' ' || coalesce(r.structured_json,'') || ' ' || coalesce(r.categories,'')), ?3) > 0)
      AND (?4 = '' OR instr(lower(coalesce(r.structured_json,'') || ' ' || coalesce(r.categories,'')), ?4) > 0)
      AND (?5 = 0 OR (s.status = 'completed' AND ${HAS_USABLE_RESULT}))`;
    const params: SQLInputValue[] = [args.startMs ?? null, args.endMs ?? null, query, app, args.summarizedOnly ? 1 : 0];
    const totalCount = required(get(db, `SELECT count(*) AS total_count
      FROM segments s LEFT JOIN segment_results r ON r.segment_id=s.id WHERE ${whereSql}`, params)).total_count;
    const rows = all(db, `SELECT s.id, s.start_time, s.end_time, s.status, s.merged_flag,
      r.output_text, r.structured_json,
      (SELECT count(*) FROM segment_samples sm WHERE sm.segment_id=s.id) AS sample_count
      FROM segments s LEFT JOIN segment_results r ON r.segment_id=s.id
      WHERE ${whereSql}
      ORDER BY s.start_time DESC, s.id DESC LIMIT ?6 OFFSET ?7`, [...params, limit, offset]);
    const sampleApps = sampleAppsOf(db, rows.map((row) => Number(row.id)));
    const items = rows.map((row) => ({
      id: row.id,
      startTime: row.start_time,
      endTime: row.end_time,
      status: row.status,
      merged: (row.merged_flag ?? 0) !== 0,
      ...segmentSummaryForTool(row.output_text ?? null, row.structured_json ?? null),
      sampleCount: row.sample_count,
      sampleApps: sampleApps.get(Number(row.id)) ?? [],
    }));
    return { totalCount, hasMore: offset + items.length < totalCount, items };
  });
}

function aiSegmentResult({ segmentId }: any) {
  return withDatabase((db) => {
    try {
      const row = required(get(db, `SELECT s.id, s.start_time, s.end_time, s.status, s.merged_flag,
        r.ai_provider, r.ai_model, r.output_text, r.structured_json, r.categories,
        (SELECT count(*) FROM segment_samples sm WHERE sm.segment_id=s.id) AS sample_count
        FROM segments s LEFT JOIN segment_results r ON r.segment_id=s.id WHERE s.id=?1`, [segmentId]));
      return {
        id: row.id,
        startTime: row.start_time,
        endTime: row.end_time,
        status: row.status,
        merged: (row.merged_flag ?? 0) !== 0,
        aiProvider: row.ai_provider ?? null,
        aiModel: row.ai_model ?? null,
        outputText: row.output_text ?? null,
        structuredJson: row.structured_json ?? null,
        categories: row.categories ?? null,
        sampleCount: row.sample_count,
      };
    } catch (error) {
      throw new Error(`动态事件 #${segmentId} 不存在`, { cause: error });
    }
  });
}

function aiSegmentSamples({ segmentId, limit = 20 }: any): FrameRow[] {
  return withDatabase((db) => {
    return all(db, `SELECT s.${FRAME_COLS.replaceAll(', ', ', s.')} FROM screenshots s
      JOIN segment_samples sm ON sm.screenshot_id=s.id
      WHERE sm.segment_id=?1 ORDER BY sm.position_index ASC LIMIT ?2`, [segmentId, Math.min(60, Math.max(1, limit ?? 20))]).map(frameRow);
  });
}

/**
 * 一段的全部采样帧（按顺序）：动态页详情抽屉的「截图」和每一步的截图要全部的（day_segments 只给每段 24 张，
 * 合并事件常有上百张）。只读。
 */
function segmentSamplesAll({ segmentId }: any): FrameRow[] {
  return withDatabase((db) => {
    return all(db, `SELECT s.${FRAME_COLS.replaceAll(', ', ', s.')} FROM screenshots s
      JOIN segment_samples sm ON sm.screenshot_id=s.id
      WHERE sm.segment_id=?1 ORDER BY sm.position_index ASC`, [segmentId]).map(frameRow);
  });
}

/** ai_segment_rows 一次最多取几段（正文引用的动态一般几段；多的截掉） */
const AI_SEGMENT_ROWS_MAX = 50;
/** 被合并的段顺着 merged_into_id 往上找还在的根段，最多走几步（坏数据成环时也停得下来） */
const ROOT_HOPS = 8;

/** ids 去重、只留正的安全整数（数字或纯数字字符串），保持请求的顺序，截到 AI_SEGMENT_ROWS_MAX 个 */
function segmentRowIds(raw: unknown): number[] {
  const out: number[] = [];
  if (!Array.isArray(raw)) return out;
  for (const value of raw) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n <= 0 || out.includes(n)) continue;
    out.push(n);
    if (out.length >= AI_SEGMENT_ROWS_MAX) break;
  }
  return out;
}

/** 一段的完整行（daySegments({ activity: true }) 给动态页的同一形状：样本、用量、帧数、各应用帧数、窗口 / 网页标题） */
function fullSegmentRow(db: DatabaseSync, id: number): SegmentRow | null {
  const hit = get(db, `SELECT ${SEGMENT_COLS}
    FROM segments s LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1`, [id]);
  if (!hit) return null;
  const rows = [segmentRow(hit)];
  fillSegmentSamples(db, rows, UI_SAMPLE_LIMIT);
  fillSegmentActivity(db, rows);
  return rows[0];
}

/**
 * AI 页（D03）的动态行：来源里的 Day One 行、正文动态 chip / 议程时段的应用图标、页内动态抽屉。只读，不改表结构。
 * args：{ ids: number[]; full?: boolean; titles?: boolean }。返回 { rows }，按请求的顺序，库里没有的 id 不返回：
 * - 每行：id（请求的）、rootId（被合并进了还在的根段时是根段，否则是自己；不加 ROOT_SEGMENT_WHERE——正文引用的老 id
 *   合并之后也要能打开）、这一段自己的起止、apps（真 app id，按帧数降序；排除的应用和 null / 空串不列）、
 *   frameCount（[start, end) 里全部设备、全部应用的帧数，和 fillSegmentActivity 给动态页抽屉头部的帧数同一个口径）、
 *   thumbId（样本里按 position_index 第一张不是排除应用的帧；自己没有样本时用根段的）。
 * - full: true（只给页内抽屉，一次一个 id）：再带上根段的完整行 row（= daySegments({ activity: true }) 里同一段的形状）。
 * - titles: true（来源 Day One 行的短标题，一批最多 50 个）：只给 id / rootId / 起止，和这一段**自己**的轻量行 row
 *   （segmentRow：状态、归纳结果；没有样本、窗口标题、各应用帧数）——只在 rootId === id 时给（被合并进别的段的，
 *   根段的标题概括的是合并后的整段，不拿）；不数应用帧数、不找代表帧。标题只要 status / result（toEventVM）。
 * 每段一条 GROUP BY：`device_id IN (SELECT id FROM devices)` 让它走 idx_screenshots_time（同 fillSegmentActivity），
 * app_id 要回表——最多 50 段、每段几百到几千帧，可以接受。经 withDatabase：数据 worker 里用常驻连接，
 * 别处（测试、主进程）用完就关（不等 GC：Windows 上开着的句柄会挡住改名 / 删库）。
 */
function aiSegmentRows(args: any = {}) {
  const ids = segmentRowIds(args?.ids);
  if (ids.length === 0) return { rows: [] };
  const full = args?.full === true;
  const titlesOnly = !full && args?.titles === true;
  let excluded: Set<string>;
  try {
    excluded = excludedAppSet(readConfig());
  } catch {
    excluded = new Set();
  }
  return withDatabase((db) => ({ rows: titlesOnly ? segmentTitleRows(db, ids) : segmentRowsOf(db, ids, excluded, full) }));
}

/** ids → 库里有的那些段的 { id, start_time, end_time, merged_into_id }，和沿着 merged_into_id 找还在的根段 */
function segmentRoots(db: DatabaseSync, ids: readonly number[]) {
  const known = new Map<number, DbRow>();
  for (const row of all(db, `SELECT s.id, s.start_time, s.end_time, s.merged_into_id FROM segments s
    WHERE s.id IN (SELECT value FROM json_each(?1))`, [JSON.stringify(ids)])) known.set(Number(row.id), row);
  const segmentById = (id: number): DbRow | undefined => {
    const hit = known.get(id);
    if (hit) return hit;
    const row = get(db, 'SELECT id, start_time, end_time, merged_into_id FROM segments WHERE id = ?1', [id]);
    if (row) known.set(id, row);
    return row;
  };
  const rootOf = (id: number): number => {
    let current = id;
    const seen = new Set([id]);
    for (let hop = 0; hop < ROOT_HOPS; hop += 1) {
      const next = Number(segmentById(current)?.merged_into_id ?? 0);
      if (!Number.isSafeInteger(next) || next <= 0 || seen.has(next) || !segmentById(next)) break;
      seen.add(next);
      current = next;
    }
    return current;
  };
  return { known, rootOf };
}

/** titles: true 的行：起止 + rootId + 自己的轻量行（只在自己就是根段时） */
function segmentTitleRows(db: DatabaseSync, ids: readonly number[]): Record<string, unknown>[] {
  const { known, rootOf } = segmentRoots(db, ids);
  const rows: Record<string, unknown>[] = [];
  for (const id of ids) {
    const seg = known.get(id);
    if (!seg) continue;
    const rootId = rootOf(id);
    const out: Record<string, unknown> = { id, rootId, startTime: Number(seg.start_time), endTime: Number(seg.end_time) };
    if (rootId === id) {
      const hit = get(db, `SELECT ${SEGMENT_COLS}
        FROM segments s LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1`, [id]);
      if (hit) out.row = segmentRow(hit);
    }
    rows.push(out);
  }
  return rows;
}

/** 普通的行（和 full 的完整行） */
function segmentRowsOf(db: DatabaseSync, ids: readonly number[], excluded: ReadonlySet<string>, full: boolean): Record<string, unknown>[] {
  const { known, rootOf } = segmentRoots(db, ids);
  const thumbOf = (segmentId: number): number | null => {
    for (const sample of all(db, `SELECT sm.screenshot_id AS id, sc.app_id AS app
      FROM segment_samples sm JOIN screenshots sc ON sc.id = sm.screenshot_id
      WHERE sm.segment_id = ?1 ORDER BY sm.position_index`, [segmentId])) {
      const app = typeof sample.app === 'string' ? sample.app : '';
      if (app && excluded.has(app.toLowerCase())) continue;
      return Number(sample.id);
    }
    return null;
  };
  const fullRows = new Map<number, SegmentRow | null>();
  const rows: Record<string, unknown>[] = [];
  for (const id of ids) {
    const seg = known.get(id);
    if (!seg) continue;
    const startTime = Number(seg.start_time);
    const endTime = Number(seg.end_time);
    const rootId = rootOf(id);
    let frameCount = 0;
    const apps: [string, number][] = [];
    for (const row of all(db, `SELECT app_id, count(*) AS n FROM screenshots
      WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ?1 AND captured_at < ?2
      GROUP BY app_id`, [startTime, endTime])) {
      const n = Number(row.n);
      frameCount += n;
      const app = typeof row.app_id === 'string' ? row.app_id : '';
      if (app && !excluded.has(app.toLowerCase())) apps.push([app, n]);
    }
    apps.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const thumbId = thumbOf(id) ?? (rootId !== id ? thumbOf(rootId) : null);
    const out: Record<string, unknown> = { id, rootId, startTime, endTime, apps: apps.map(([app]) => app), frameCount, thumbId };
    if (full) {
      if (!fullRows.has(rootId)) fullRows.set(rootId, fullSegmentRow(db, rootId));
      const row = fullRows.get(rootId);
      if (row) out.row = row;
    }
    rows.push(out);
  }
  return rows;
}

function parseImageReference(value: any): number | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^#+/, '');
  return /^[+-]?\d+$/.test(raw) ? Number(raw) : null;
}

/** 逐图描述的 from_file / to_file 原样（字符串或数字）；别的写法为 null */
function rawFrameRef(value: unknown): string | number | null {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? value : null;
}

/**
 * 逐图描述检索。每条带：
 *   frameIds         描述范围里现在的全部样本帧（按顺序，不截断）：发给模型作可引用的帧、给 UI 缓存。
 *   coveredFrameIds  同 frameIds（早先的调用方按这个名字读）。
 *   fromFile/toFile  描述写的截图范围，原样（同 structured_json 里的 from_file / to_file）。渲染端（agent.ts search_ai_image_meta）
 *                    按这段看过的截图（seen_frames）里落在这个范围的、现在属于排除网站或删了无法确认的帧决定扣不扣这条描述，
 *                    和 get_segment_result 同一个判断；不按 frameIds：它是现在的样本，含归纳时就被拿掉、模型没看过的帧，
 *                    也不含已经删掉的帧。
 */
function aiSearchImageMeta(args: any = {}) {
  return withDatabase((db) => searchImageMeta(db, args));
}

function searchImageMeta(db: DatabaseSync, args: any) {
  const query = (args.query ?? '').trim().toLowerCase();
  const app = (args.app ?? '').trim().toLowerCase();
  const rows = all(db, `SELECT s.id, s.start_time, s.end_time, r.structured_json, r.ai_provider, r.ai_model
    FROM segments s JOIN segment_results r ON r.segment_id=s.id
    WHERE r.structured_json IS NOT NULL
      AND (?1 IS NULL OR s.end_time > ?1)
      AND (?2 IS NULL OR s.start_time < ?2)
    ORDER BY s.start_time DESC LIMIT 5000`, [args.startMs ?? null, args.endMs ?? null]);
  const hits: DbRow[] = [];
  for (const row of rows) {
    let value: any;
    try {
      value = JSON.parse(row.structured_json);
    } catch {
      continue;
    }
    const apps = jsonStringList(value, 'apps');
    if (app && !apps.some((name) => name.toLowerCase().includes(app))) continue;
    const descriptions = Array.isArray(value?.image_descriptions) ? value.image_descriptions : [];
    if (descriptions.length === 0) continue;
    let sampleIds: number[];
    try {
      sampleIds = all(db, `SELECT screenshot_id FROM segment_samples WHERE segment_id=?1
        ORDER BY position_index ASC`, [row.id]).map((sample) => sample.screenshot_id);
    } catch {
      sampleIds = [];
    }
    for (const item of descriptions) {
      const description = typeof item?.description === 'string' ? item.description.trim() : '';
      // v2 的关键词单独放在 keywords[] 里（老数据写在描述末尾的「关键词：…」）：两处都要能搜到
      const keywords = Array.isArray(item?.keywords)
        ? item.keywords.filter((k: unknown): k is string => typeof k === 'string').map((k: string) => k.trim()).filter(Boolean)
        : [];
      if (!description) continue;
      if (query && !description.toLowerCase().includes(query) && !keywords.some((k: string) => k.toLowerCase().includes(query))) continue;
      const from = parseImageReference(item?.from_file);
      const to = parseImageReference(item?.to_file);
      let covered: number[];
      if (from !== null && to !== null) {
        const lo = Math.min(from, to);
        const hi = Math.max(from, to);
        covered = sampleIds.filter((id) => id >= lo && id <= hi);
      } else {
        const id = from ?? to;
        covered = id === null ? [] : [id];
      }
      if (covered.length === 0) {
        const id = from ?? to;
        if (id !== null) covered.push(id);
      }
      hits.push({
        segmentId: row.id,
        startTime: row.start_time,
        endTime: row.end_time,
        description: firstCharacters(description, 1600),
        ...(keywords.length ? { keywords } : {}),
        frameIds: covered,
        coveredFrameIds: covered,
        fromFile: rawFrameRef(item?.from_file),
        toFile: rawFrameRef(item?.to_file),
        apps: [...apps],
        aiProvider: row.ai_provider ?? null,
        aiModel: row.ai_model ?? null,
      });
    }
  }
  const totalCount = hits.length;
  const offset = args.offset ?? 0;
  const limit = Math.min(50, Math.max(1, args.limit ?? 20));
  const items = hits.slice(offset, offset + limit);
  return { totalCount, hasMore: offset + items.length < totalCount, items };
}

function recordAiUsage({ event }: any): null {
  if (!event.requestId?.trim()) throw new Error('用量记录缺少 request id');
  const nonNegative = (value: number | null | undefined) => value == null ? null : Math.max(0, value);
  const cost = typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd >= 0 ? event.costUsd : null;
  const costKind = event.costKind === 'reported' || event.costKind === 'estimated' ? event.costKind : null;
  return withDatabase((db) => {
    run(db, `INSERT OR IGNORE INTO ai_usage_events (
      request_id, segment_id, operation, provider_id, provider_name, model,
      input_tokens, output_tokens, reasoning_tokens, cache_read_tokens,
      cache_write_tokens, total_tokens, cost_usd, cost_kind, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`, [
        event.requestId, event.segmentId ?? null, event.operation, event.providerId, event.providerName, event.model,
        nonNegative(event.inputTokens), nonNegative(event.outputTokens), nonNegative(event.reasoningTokens),
        nonNegative(event.cacheReadTokens), nonNegative(event.cacheWriteTokens), nonNegative(event.totalTokens),
        cost, costKind, Date.now(),
      ]);
    return null;
  });
}

function writeSegmentResult(db: DatabaseSync, args: any, nowMs: number) {
  run(db, UPSERT_SEGMENT_RESULT, [args.segmentId, args.aiProvider, args.aiModel,
    args.outputText, args.structuredJson, args.categories, nowMs]);
}

function saveSegmentResult(args: any): null {
  const nowMs = Date.now();
  return withDatabase((db) => {
    writeSegmentResult(db, args, nowMs);
    run(db, `UPDATE segments SET status = 'completed', error = NULL, updated_at = ?2 WHERE id = ?1`, [args.segmentId, nowMs]);
    return null;
  });
}

function resetDaySegments({ day }: any): number {
  const [dayStart, dayEnd] = localDayRange(day);
  return withDatabase((db) => {
    const ids = all(db, 'SELECT id FROM segments WHERE start_time < ?2 AND end_time > ?1', [dayStart, dayEnd]);
    for (const { id } of ids) {
      run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [id]);
      run(db, 'DELETE FROM segment_results WHERE segment_id = ?1', [id]);
      run(db, 'DELETE FROM segments WHERE id = ?1', [id]);
    }
    return ids.length;
  });
}

function deleteSegment({ segmentId }: any): null {
  return withDatabase((db) => {
    run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [segmentId]);
    run(db, 'DELETE FROM segment_results WHERE segment_id = ?1', [segmentId]);
    const result = run(db, 'DELETE FROM segments WHERE id = ?1', [segmentId]);
    if (Number(result.changes) !== 1) throw new Error('时间段不存在');
    return null;
  });
}

function mergePrevCandidate({ segmentId }: any) {
  return withDatabase((db) => {
    let window: DbRow;
    try {
      window = required(get(db, 'SELECT start_time, end_time FROM segments WHERE id = ?1', [segmentId]));
    } catch (error) {
      // cause 留着原始错误：连接坏了（I/O、库损坏）时 withDatabase 据此丢掉常驻连接
      throw new Error('时间段不存在', { cause: error });
    }
    const overlapSql = `SELECT ${SEGMENT_COLS}
      FROM segments s JOIN segment_results r ON r.segment_id = s.id
      WHERE ${ROOT_SEGMENT_WHERE} AND s.id <> ?1 AND s.status = 'completed'
        AND s.start_time < ?3 AND s.end_time > ?2 AND ${HAS_USABLE_RESULT}
      ORDER BY s.start_time ASC, s.end_time ASC, s.id ASC LIMIT 1`;
    const prevSql = `SELECT ${SEGMENT_COLS}
      FROM segments s JOIN segment_results r ON r.segment_id = s.id
      WHERE ${ROOT_SEGMENT_WHERE} AND s.id <> ?1 AND s.status = 'completed'
        AND s.end_time <= ?2 AND ${HAS_USABLE_RESULT}
      ORDER BY s.end_time DESC LIMIT 1`;
    const previous = get(db, overlapSql, [segmentId, window.start_time, window.end_time])
      ?? get(db, prevSql, [segmentId, window.start_time]);
    if (!previous) return null;
    const current = required(get(db, `SELECT ${SEGMENT_COLS} FROM segments s
      LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1`, [segmentId]));
    const rows = [segmentRow(previous), segmentRow(current)];
    fillSegmentSamples(db, rows, null);
    return { prev: rows[0], cur: rows[1] };
  });
}

function updateMergeDecision({ segmentId, prevSegmentId, decisionJson, reason, forced }: any): null {
  return withDatabase((db) => {
    run(db, `UPDATE segments SET merge_prev_id = ?2,
      merge_decision_json = COALESCE(?3, merge_decision_json),
      merge_decision_reason = ?4, merge_forced = ?5, merge_decision_at = ?6
      WHERE id = ?1`, [segmentId, prevSegmentId ?? null, decisionJson ?? null, reason ?? null, Number(forced), Date.now()]);
    return null;
  });
}

function setMergeAttempted({ segmentId, attempted }: any): null {
  withDatabase((db) => run(db, 'UPDATE segments SET merge_attempted = ?2 WHERE id = ?1', [segmentId, Number(attempted)]));
  return null;
}

function applyMerge(args: any): SegmentRow {
  const { segmentId, prevSegmentId, forced } = args;
  if (segmentId === prevSegmentId) throw new Error('不能与自身合并');
  const [durationMs, sampleIntervalMs] = segmentParams();
  // 事务在这条命令里开、在这条命令里提交或回滚，不会留在常驻连接上（见 connection.ts）
  return withDatabase((db) => {
    const nowMs = Date.now();
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw new Error(`开始合并事务失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    try {
      const window = (id: number): DbRow => {
        try {
          return required(get(db, 'SELECT start_time, end_time FROM segments WHERE id = ?1', [id]));
        } catch (error) {
          throw new Error(`时间段 #${id} 不存在`, { cause: error });
        }
      };
      const current = window(segmentId);
      const previous = window(prevSegmentId);
      const deviceId = required(get(db, 'SELECT device_id FROM segments WHERE id = ?1', [segmentId])).device_id;
      const mergedStart = Math.min(current.start_time, previous.start_time);
      const mergedEnd = Math.max(current.end_time, previous.end_time);
      const ids = all(db, `SELECT DISTINCT sh.id, sh.captured_at FROM screenshots sh
        JOIN segment_samples m ON m.screenshot_id = sh.id
        WHERE m.segment_id IN (?1, ?2)`, [segmentId, prevSegmentId]);
      const inWindow = all(db, `SELECT id, captured_at FROM screenshots
        WHERE captured_at >= ?1 AND captured_at < ?2 AND device_id = ?3
        ORDER BY captured_at ASC`, [mergedStart, mergedEnd, deviceId]);
      if (inWindow.length > 0) {
        const span = Math.max(mergedEnd - mergedStart, durationMs);
        const slots = Math.max(1, Math.trunc(span / sampleIntervalMs));
        const known = new Set<number>(ids.map((frame) => frame.id));
        const added = new Set<number>();
        for (let index = 0; index < slots; index += 1) {
          const nearest = nearestFrame(inWindow, mergedStart + index * sampleIntervalMs);
          if (nearest && !known.has(nearest.id) && !added.has(nearest.id)) {
            added.add(nearest.id);
            ids.push({ id: nearest.id, captured_at: nearest.captured_at });
          }
        }
      }
      ids.sort((left, right) => left.captured_at - right.captured_at || left.id - right.id);
      run(db, 'UPDATE ai_usage_events SET segment_id = ?1 WHERE segment_id = ?2', [segmentId, prevSegmentId]);
      // 删掉的截图确认干净的记录（deleted_clean_frames）按截图 id 存、和段无关，合并不用管
      run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [prevSegmentId]);
      run(db, 'DELETE FROM segment_results WHERE segment_id = ?1', [prevSegmentId]);
      run(db, 'DELETE FROM segments WHERE id = ?1', [prevSegmentId]);
      run(db, `UPDATE segments SET start_time = ?2, end_time = ?3, merged_flag = 1,
        merge_attempted = 1, merge_prev_id = ?4, merge_forced = ?5,
        status = 'completed', error = NULL, updated_at = ?6
        WHERE id = ?1`, [segmentId, mergedStart, mergedEnd, prevSegmentId, Number(forced), nowMs]);
      run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [segmentId]);
      for (let index = 0; index < ids.length; index += 1) {
        run(db, `INSERT OR IGNORE INTO segment_samples (segment_id, screenshot_id, position_index)
          VALUES (?1, ?2, ?3)`, [segmentId, ids[index].id, index]);
      }
      writeSegmentResult(db, args, nowMs);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 保留触发事务回滚的原始错误。
      }
      throw error;
    }
    const row = segmentRow(required(get(db, `SELECT ${SEGMENT_COLS} FROM segments s
      LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1`, [segmentId])));
    fillSegmentSamples(db, [row], null);
    return row;
  });
}

function markSegmentFailed({ segmentId, error }: any): null {
  withDatabase((db) => run(db, `UPDATE segments SET status = 'failed', error = ?2, updated_at = ?3
    WHERE id = ?1`, [segmentId, error, Date.now()]));
  return null;
}

export const segmentCommands: Record<string, (args: any) => any> = {
  plan_segments: planSegments,
  day_segments: daySegments,
  ai_search_segments: aiSearchSegments,
  ai_segment_result: aiSegmentResult,
  ai_segment_samples: aiSegmentSamples,
  segment_samples: segmentSamplesAll,
  ai_segment_rows: aiSegmentRows,
  frame_page: framePage,
  segment_browser_context: segmentBrowserContext,
  ai_search_image_meta: aiSearchImageMeta,
  record_ai_usage: recordAiUsage,
  save_segment_result: saveSegmentResult,
  reset_day_segments: resetDaySegments,
  delete_segment: deleteSegment,
  merge_prev_candidate: mergePrevCandidate,
  update_merge_decision: updateMergeDecision,
  set_merge_attempted: setMergeAttempted,
  apply_merge: applyMerge,
  mark_segment_failed: markSegmentFailed,
};
