/**
 * AI 对话筛「排除的网站」用的轻量读取（渲染进程 src/ai/browserExclusion.ts、src/ai/segmentExclusion.ts）。
 * 一张帧属不属于排除的网站由 segment_browser_context 按 id 自己去读、自己判断；这里只回答两件事，都只读 id 和拍摄时间，
 * 不读 OCR 全文和区域坐标——一页动态摘要的筛查不必把几千行帧数据搬进渲染进程：
 * - ai_frame_times：这批帧现在还在不在、什么时候拍的（不在的就是删掉了）；
 * - ai_segment_frame_refs：一批动态事件各自的文字看过哪些截图（structured_json 的 seen_frames，原样给，由 AI 一侧校验）、
 *   现在的样本、结果里引用到的帧（经过、敏感操作、代表截图、逐图描述、合并前原文里的帧 id），以及这些帧里现在还在的那些的拍摄时间，
 *   和已经删掉、但删的时候确认了不是排除网站的那些（deletedNonBrowser）。
 * - ai_deleted_frames：一批帧里已经删掉、删的时候确认了不是排除网站的那些（nonBrowser，历史重放用）。
 * 删帧会连 segment_samples 和 browser_frame_exclusions 一起删，删完以后数据层再也看不出它属于哪个网站。所以删的那一刻判断一次
 * （media.ts deleteFrames，按当时的规则，同 segment_browser_context 的 excludedFrameIds），能确认不是排除网站的记进
 * deleted_clean_frames（按 id 区间存）：不是浏览器的帧；浏览器的帧对不上任何网页、或者对上的网页当时不算排除，
 * 没有删记录时留下的记号，也不是刚截的（扩展断开时排队的事件可能晚到）。无痕页面不管跳不跳过无痕都不算。
 * 从没有过网页记录的库，升级前删的帧也都算（shared/db.ts 迁移时补）。
 * AI 一侧把这些当干净的；别的「记下的 / 引用到的帧现在不在了」（删的时候可能是排除网站的、有过网页记录的库里升级前删的）
 * 当作无法确认，摘要不发。
 * 和 AI 一侧的约定（字段名照旧，免得老的渲染端读不懂）：deletedNonBrowser / nonBrowser 现在是「删的时候确认干净的帧」，
 * 不只是非浏览器的帧；还在的帧不列。
 * 只读；每条命令开一次库，用完关掉。
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openDatabase } from '../shared/db.js';

/** 一次最多查多少帧 / 多少段（search_segments 一页最多 50 段，合并事件约 200 张样本） */
const MAX_FRAMES = 50_000;
const MAX_SEGMENTS = 200;
const CHUNK = 500;

export type FrameTime = { id: number; capturedAt: number };

export type SegmentFrameRefs = {
  segmentId: number;
  /** structured_json（v2）里的 seen_frames 原样；不是 v2、没有这一项、读不出来时为 null */
  seenFrames: unknown[] | null;
  /** 现在的样本（按顺序） */
  sampleIds: number[];
  /** v2 结果里引用到的帧 id（去重） */
  refIds: number[];
};

function idList(value: unknown, max: number): number[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<number>();
  for (const item of value) {
    const id = Number(item);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    if (ids.size >= max) break;
  }
  return [...ids];
}

function inChunks<T>(db: DatabaseSync, ids: readonly number[], sql: (marks: string) => string, map: (row: Record<string, any>) => T): T[] {
  const out: T[] = [];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const rows = db.prepare(sql(chunk.map(() => '?').join(','))).all(...(chunk as SQLInputValue[]));
    out.push(...rows.map(map));
  }
  return out;
}

function frameTimes(db: DatabaseSync, ids: readonly number[]): FrameTime[] {
  return inChunks(db, ids, (marks) => `SELECT id, captured_at FROM screenshots WHERE id IN (${marks})`,
    (row) => ({ id: Number(row.id), capturedAt: Number(row.captured_at) }))
    .sort((a, b) => a.capturedAt - b.capturedAt || a.id - b.id);
}

/**
 * 这批帧里已经删掉、删的时候确认了不是排除网站的帧（落在 deleted_clean_frames 的某个区间里；还在的帧不算），按 id 排。
 * 每个 id 按主键找一次「起点不大于它的最后一个区间」。segment_browser_context 也用它算 missingFrameIds
 */
export function deletedNonBrowser(db: DatabaseSync, ids: readonly number[]): number[] {
  if (ids.length === 0 || !db.prepare('SELECT 1 AS x FROM deleted_clean_frames LIMIT 1').get()) return [];
  const unique = [...new Set(ids)];
  const marked: number[] = [];
  for (let start = 0; start < unique.length; start += CHUNK) {
    const rows = db.prepare(`SELECT j.value AS id FROM json_each(?) j
      WHERE (SELECT r.last_id FROM deleted_clean_frames r WHERE r.first_id <= j.value ORDER BY r.first_id DESC LIMIT 1) >= j.value`)
      .all(JSON.stringify(unique.slice(start, start + CHUNK)));
    for (const row of rows) marked.push(Number(row.id));
  }
  if (marked.length === 0) return [];
  const present = new Set(frameTimes(db, marked).map((f) => f.id));
  return marked.filter((id) => !present.has(id)).sort((a, b) => a - b);
}

/** 结果里写的帧 id："123" / 123；别的写法（"#3"、范围读不出来的）不算 */
function refId(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];

/** v2 结果（以及合并前原文）里引用到的帧 id */
function referencedIds(result: Record<string, unknown>): number[] {
  const ids = new Set<number>();
  const add = (value: unknown) => {
    const id = refId(value);
    if (id !== null) ids.add(id);
  };
  const scan = (part: Record<string, unknown>) => {
    for (const step of list(part.steps)) {
      add(step.from_frame);
      add(step.to_frame);
    }
    for (const action of list(part.key_actions)) add(action.ref_image);
    for (const frame of list(part.frames)) add(frame.frame);
    for (const description of list(part.image_descriptions)) {
      add(description.from_file);
      add(description.to_file);
    }
  };
  scan(result);
  for (const original of list(result.originals)) scan(original);
  return [...ids];
}

function parseResult(json: unknown): Record<string, unknown> | null {
  if (typeof json !== 'string' || !json.trim()) return null;
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) && value.v === 2 ? value : null;
  } catch {
    return null;
  }
}

type SegmentFrameRefsReply = {
  segments: SegmentFrameRefs[];
  /** 这些段记下 / 引用到的帧里现在还在的（只有 id 和拍摄时间） */
  frames: FrameTime[];
  /**
   * 这些段记下 / 引用到的帧里已经删掉、删的时候确认了不是排除网站的（不是浏览器的帧，或者删的时候按当时的规则不算排除的
   * 浏览器帧；字段名沿用以前只记非浏览器帧时的名字）
   */
  deletedNonBrowser: number[];
};

function segmentFrameRefs(db: DatabaseSync, segmentIds: readonly number[]): SegmentFrameRefsReply {
  const rows = inChunks(db, segmentIds, (marks) => `SELECT s.id, r.structured_json FROM segments s
    LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id IN (${marks})`, (row) => row);
  const samples = new Map<number, number[]>();
  for (const row of inChunks(db, segmentIds, (marks) => `SELECT segment_id, screenshot_id FROM segment_samples
    WHERE segment_id IN (${marks}) ORDER BY segment_id, position_index`, (r) => r)) {
    const id = Number(row.segment_id);
    const own = samples.get(id) ?? [];
    own.push(Number(row.screenshot_id));
    samples.set(id, own);
  }
  const byId = new Map<number, SegmentFrameRefs>();
  for (const row of rows) {
    const segmentId = Number(row.id);
    const result = parseResult(row.structured_json);
    byId.set(segmentId, {
      segmentId,
      seenFrames: result && Array.isArray(result.seen_frames) ? result.seen_frames : null,
      sampleIds: samples.get(segmentId) ?? [],
      refIds: result ? referencedIds(result) : [],
    });
  }
  const segments = segmentIds.flatMap((id) => byId.get(id) ?? []);
  const wanted = new Set<number>();
  for (const segment of segments) {
    for (const id of [...idList(segment.seenFrames, MAX_FRAMES), ...segment.sampleIds, ...segment.refIds]) {
      if (wanted.size >= MAX_FRAMES) break;
      wanted.add(id);
    }
  }
  const frames = frameTimes(db, [...wanted]);
  const present = new Set(frames.map((f) => f.id));
  return { segments, frames, deletedNonBrowser: deletedNonBrowser(db, [...wanted].filter((id) => !present.has(id))) };
}

function withDatabase<T>(action: (db: DatabaseSync) => T): T {
  const db = openDatabase();
  try {
    return action(db);
  } finally {
    db.close();
  }
}

export const aiFrameCommands: Record<string, (args: any) => any> = {
  /** { ids } → 现在还在的帧 { id, capturedAt }（按拍摄时间排）；不在的就是删掉了 */
  ai_frame_times: (args = {}) => {
    const ids = idList(args.ids, MAX_FRAMES);
    return ids.length === 0 ? [] : withDatabase((db) => frameTimes(db, ids));
  },
  /**
   * { segmentIds } → { segments（不在的段不列）, frames（这些段记下 / 引用到的帧里现在还在的）,
   *   deletedNonBrowser（其中已经删掉、删的时候确认了不是排除网站的） }
   */
  ai_segment_frame_refs: (args = {}): SegmentFrameRefsReply => {
    const ids = idList(args.segmentIds, MAX_SEGMENTS);
    return ids.length === 0 ? { segments: [], frames: [], deletedNonBrowser: [] } : withDatabase((db) => segmentFrameRefs(db, ids));
  },
  /**
   * { ids } → { nonBrowser：其中已经删掉、删的时候确认了不是排除网站的帧 }；还在的、没确认的（删的时候可能是排除网站的、
   * 有过网页记录的库里升级前删的）不列
   */
  ai_deleted_frames: (args = {}) => {
    const ids = idList(args.ids, MAX_FRAMES);
    return { nonBrowser: ids.length === 0 ? [] : withDatabase((db) => deletedNonBrowser(db, ids)) };
  },
};
