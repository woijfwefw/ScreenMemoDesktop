import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openDatabase } from '../shared/db.js';
import { readConfig } from '../shared/config.js';
import { frameRow } from './queries.js';
import { alignFrames, BROWSER_EVENT_COLS, browserEventFromRow, LOOKAHEAD_MS, LOOKBACK_MS } from '../shared/browser-align.js';
import { displayDomain } from '../shared/browser-url.js';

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
  const db = openDatabase();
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
  const db = openDatabase();
  const rows = all(db, `SELECT ${SEGMENT_COLS}
    FROM segments s LEFT JOIN segment_results r ON r.segment_id = s.id
    WHERE s.start_time >= ?3 AND s.start_time < ?2 AND s.end_time > ?1
      AND ${ROOT_SEGMENT_WHERE}
    ORDER BY s.start_time DESC`, [dayStart, dayEnd, dayStart - 7 * DAY_MS]).map(segmentRow);
  fillSegmentSamples(db, rows, UI_SAMPLE_LIMIT);
  // 只有动态页要（{ activity: true }）：自动归纳、批量补全与时间线右栏每次刷新都不该替它付这次扫描
  if (activity === true) fillSegmentActivity(db, rows);
  return rows;
}

/** 每段带回的窗口标题条数与单条长度上限 */
const ACTIVITY_TITLES = 6;
const ACTIVITY_TITLE_MAX = 200;

/**
 * 动态页的当段活动聚合：真实帧数、各应用帧数、帧数最多的窗口标题（装了浏览器扩展时，网页按网址聚合并带上域名）。
 * 一条查询取整段时间范围内的帧（四列，不带 OCR），再按 [start, end) 二分落到各段；
 * 与 plan_segments 规划窗口时一样不分设备。只读，不改表结构。
 * `device_id IN (SELECT id FROM devices)` 不筛掉任何行（device_id NOT NULL REFERENCES devices），
 * 只是让查询走 idx_screenshots_time(device_id, captured_at)：不带它就是整表扫描（连同行内的 OCR 文本页）。
 * 浏览器事件多取前 LOOKBACK_MS（截图那一刻的标签状态要从更早的事件重放出来）和后 LOOKAHEAD_MS。
 */
function fillSegmentActivity(db: DatabaseSync, rows: SegmentRow[]) {
  if (rows.length === 0) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of rows) {
    lo = Math.min(lo, row.startTime);
    hi = Math.max(hi, row.endTime);
  }
  const frames = all(db, `SELECT captured_at, app_id, window_title FROM screenshots
    WHERE device_id IN (SELECT id FROM devices) AND captured_at >= ?1 AND captured_at < ?2
    ORDER BY captured_at`, [lo, hi]);
  const times = frames.map((frame) => Number(frame.captured_at));
  const events = all(db, `SELECT ${BROWSER_EVENT_COLS} FROM browser_events
    WHERE ts >= ?1 AND ts < ?2 AND kind <> 'download' ORDER BY ts, id`, [lo - LOOKBACK_MS, hi + LOOKAHEAD_MS]).map(browserEventFromRow);
  const pages = events.length === 0 ? [] : alignFrames(frames.map((frame, i) => ({
    capturedAt: times[i],
    appId: (frame.app_id as string | null) ?? null,
    windowTitle: typeof frame.window_title === 'string' ? frame.window_title : null,
  })), events);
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
      const appId = (frames[i].app_id as string | null) ?? null;
      count += 1;
      apps.set(appId ?? '', (apps.get(appId ?? '') ?? 0) + 1);
      const raw = typeof frames[i].window_title === 'string' ? (frames[i].window_title as string).trim() : '';
      const page = pages[i];
      if (page?.url && page.domain) {
        // 同一网址算一条；标题取扩展给的标签标题（不带「- Google Chrome」这类后缀）
        const key = `${appId ?? ''}\u0000url\u0000${page.url}`;
        const hit = titles.get(key);
        if (hit) hit.frames += 1;
        else {
          const title = (page.title ?? raw).slice(0, ACTIVITY_TITLE_MAX);
          titles.set(key, { appId, title, frames: 1, url: page.url, domain: displayDomain(page.domain) ?? page.domain });
        }
        continue;
      }
      if (!raw) continue;
      const title = raw.length > ACTIVITY_TITLE_MAX ? raw.slice(0, ACTIVITY_TITLE_MAX) : raw;
      const key = `${appId ?? ''}\u0000${title}`;
      const hit = titles.get(key);
      if (hit) hit.frames += 1;
      else titles.set(key, { appId, title, frames: 1 });
    }
    row.frameCount = count;
    row.apps = [...apps.entries()]
      .map(([appId, n]) => ({ appId: appId || null, frames: n }))
      .sort((a, b) => b.frames - a.frames);
    row.titles = [...titles.values()].sort((a, b) => b.frames - a.frames).slice(0, ACTIVITY_TITLES);
  }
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

function aiSearchSegments(args: any = {}) {
  const db = openDatabase();
  const query = (args.query ?? '').trim().toLowerCase();
  const app = (args.app ?? '').trim().toLowerCase();
  const limit = Math.min(50, Math.max(1, args.limit ?? 20));
  const offset = Math.min(args.offset ?? 0, 1_000_000);
  const whereSql = `${ROOT_SEGMENT_WHERE}
    AND (?1 IS NULL OR s.end_time > ?1)
    AND (?2 IS NULL OR s.start_time < ?2)
    AND (?3 = '' OR instr(lower(coalesce(r.output_text,'') || ' ' || coalesce(r.structured_json,'') || ' ' || coalesce(r.categories,'')), ?3) > 0)
    AND (?4 = '' OR instr(lower(coalesce(r.structured_json,'') || ' ' || coalesce(r.categories,'')), ?4) > 0)`;
  const params: SQLInputValue[] = [args.startMs ?? null, args.endMs ?? null, query, app];
  const totalCount = required(get(db, `SELECT count(*) AS total_count
    FROM segments s LEFT JOIN segment_results r ON r.segment_id=s.id WHERE ${whereSql}`, params)).total_count;
  const items = all(db, `SELECT s.id, s.start_time, s.end_time, s.status, s.merged_flag,
    r.output_text, r.structured_json,
    (SELECT count(*) FROM segment_samples sm WHERE sm.segment_id=s.id) AS sample_count
    FROM segments s LEFT JOIN segment_results r ON r.segment_id=s.id
    WHERE ${whereSql}
    ORDER BY s.start_time DESC, s.id DESC LIMIT ?5 OFFSET ?6`, [...params, limit, offset]).map((row) => ({
      id: row.id,
      startTime: row.start_time,
      endTime: row.end_time,
      status: row.status,
      merged: (row.merged_flag ?? 0) !== 0,
      ...segmentSummaryForTool(row.output_text ?? null, row.structured_json ?? null),
      sampleCount: row.sample_count,
    }));
  return { totalCount, hasMore: offset + items.length < totalCount, items };
}

function aiSegmentResult({ segmentId }: any) {
  const db = openDatabase();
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
  } catch {
    throw new Error(`动态事件 #${segmentId} 不存在`);
  }
}

function aiSegmentSamples({ segmentId, limit = 20 }: any): FrameRow[] {
  const db = openDatabase();
  return all(db, `SELECT s.${FRAME_COLS.replaceAll(', ', ', s.')} FROM screenshots s
    JOIN segment_samples sm ON sm.screenshot_id=s.id
    WHERE sm.segment_id=?1 ORDER BY sm.position_index ASC LIMIT ?2`, [segmentId, Math.min(60, Math.max(1, limit ?? 20))]).map(frameRow);
}

/**
 * 一段的全部采样帧（按顺序）：动态页详情抽屉的「截图」和每一步的截图要全部的（day_segments 只给每段 24 张，
 * 合并事件常有上百张）。只读。
 */
function segmentSamplesAll({ segmentId }: any): FrameRow[] {
  const db = openDatabase();
  return all(db, `SELECT s.${FRAME_COLS.replaceAll(', ', ', s.')} FROM screenshots s
    JOIN segment_samples sm ON sm.screenshot_id=s.id
    WHERE sm.segment_id=?1 ORDER BY sm.position_index ASC`, [segmentId]).map(frameRow);
}

function parseImageReference(value: any): number | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^#+/, '');
  return /^[+-]?\d+$/.test(raw) ? Number(raw) : null;
}

function aiSearchImageMeta(args: any = {}) {
  const db = openDatabase();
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
      let frameIds: number[];
      if (from !== null && to !== null) {
        const lo = Math.min(from, to);
        const hi = Math.max(from, to);
        frameIds = sampleIds.filter((id) => id >= lo && id <= hi).slice(0, 8);
      } else {
        const id = from ?? to;
        frameIds = id === null ? [] : [id];
      }
      if (frameIds.length === 0) {
        const id = from ?? to;
        if (id !== null) frameIds.push(id);
      }
      hits.push({
        segmentId: row.id,
        startTime: row.start_time,
        endTime: row.end_time,
        description: firstCharacters(description, 1600),
        ...(keywords.length ? { keywords } : {}),
        frameIds,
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
  const db = openDatabase();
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
}

function writeSegmentResult(db: DatabaseSync, args: any, nowMs: number) {
  run(db, UPSERT_SEGMENT_RESULT, [args.segmentId, args.aiProvider, args.aiModel,
    args.outputText, args.structuredJson, args.categories, nowMs]);
}

function saveSegmentResult(args: any): null {
  const nowMs = Date.now();
  const db = openDatabase();
  writeSegmentResult(db, args, nowMs);
  run(db, `UPDATE segments SET status = 'completed', error = NULL, updated_at = ?2 WHERE id = ?1`, [args.segmentId, nowMs]);
  return null;
}

function resetDaySegments({ day }: any): number {
  const [dayStart, dayEnd] = localDayRange(day);
  const db = openDatabase();
  const ids = all(db, 'SELECT id FROM segments WHERE start_time < ?2 AND end_time > ?1', [dayStart, dayEnd]);
  for (const { id } of ids) {
    run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [id]);
    run(db, 'DELETE FROM segment_results WHERE segment_id = ?1', [id]);
    run(db, 'DELETE FROM segments WHERE id = ?1', [id]);
  }
  return ids.length;
}

function deleteSegment({ segmentId }: any): null {
  const db = openDatabase();
  run(db, 'DELETE FROM segment_samples WHERE segment_id = ?1', [segmentId]);
  run(db, 'DELETE FROM segment_results WHERE segment_id = ?1', [segmentId]);
  const result = run(db, 'DELETE FROM segments WHERE id = ?1', [segmentId]);
  if (Number(result.changes) !== 1) throw new Error('时间段不存在');
  return null;
}

function mergePrevCandidate({ segmentId }: any) {
  const db = openDatabase();
  let window: DbRow;
  try {
    window = required(get(db, 'SELECT start_time, end_time FROM segments WHERE id = ?1', [segmentId]));
  } catch {
    throw new Error('时间段不存在');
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
}

function updateMergeDecision({ segmentId, prevSegmentId, decisionJson, reason, forced }: any): null {
  const db = openDatabase();
  run(db, `UPDATE segments SET merge_prev_id = ?2,
    merge_decision_json = COALESCE(?3, merge_decision_json),
    merge_decision_reason = ?4, merge_forced = ?5, merge_decision_at = ?6
    WHERE id = ?1`, [segmentId, prevSegmentId ?? null, decisionJson ?? null, reason ?? null, Number(forced), Date.now()]);
  return null;
}

function setMergeAttempted({ segmentId, attempted }: any): null {
  run(openDatabase(), 'UPDATE segments SET merge_attempted = ?2 WHERE id = ?1', [segmentId, Number(attempted)]);
  return null;
}

function applyMerge(args: any): SegmentRow {
  const { segmentId, prevSegmentId, forced } = args;
  if (segmentId === prevSegmentId) throw new Error('不能与自身合并');
  const [durationMs, sampleIntervalMs] = segmentParams();
  const db = openDatabase();
  const nowMs = Date.now();
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw new Error(`开始合并事务失败：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const window = (id: number): DbRow => {
      try {
        return required(get(db, 'SELECT start_time, end_time FROM segments WHERE id = ?1', [id]));
      } catch {
        throw new Error(`时间段 #${id} 不存在`);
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
}

function markSegmentFailed({ segmentId, error }: any): null {
  run(openDatabase(), `UPDATE segments SET status = 'failed', error = ?2, updated_at = ?3
    WHERE id = ?1`, [segmentId, error, Date.now()]);
  return null;
}

export const segmentCommands: Record<string, (args: any) => any> = {
  plan_segments: planSegments,
  day_segments: daySegments,
  ai_search_segments: aiSearchSegments,
  ai_segment_result: aiSegmentResult,
  ai_segment_samples: aiSegmentSamples,
  segment_samples: segmentSamplesAll,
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
