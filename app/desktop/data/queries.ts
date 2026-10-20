import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, searchIds } from "../shared/db.js";
import { dataDir } from "../shared/paths.js";

const FRAME_COLUMNS = "id, captured_at, file_path, app_id, ocr_text, device_id, starred, note, ocr_regions, file_size";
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
    const usage = db.prepare("SELECT count(DISTINCT app_id) AS apps, coalesce(sum(file_size),0) AS bytes FROM screenshots").get()!;
    return {
      totalCount: Number(total.count),
      todayCount: Number(todayCount.count),
      lastCapturedAt: total.last == null ? null : Number(total.last),
      devices,
      days,
      dayCount: days.length,
      appCount: Number(usage.apps),
      totalSize: Number(usage.bytes),
    };
  }),

  storage_stats: () => withDatabase((db) => db.prepare(`
    SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day,
           count(*) AS count, coalesce(sum(file_size),0) AS bytes
    FROM screenshots GROUP BY day ORDER BY day DESC LIMIT 30
  `).all().map((row) => ({ day: row.day, count: Number(row.count), bytes: Number(row.bytes) }))),

  day_frames: (args) => withDatabase((db) => {
    const [start, end] = dayRange(args.day);
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE captured_at >= ? AND captured_at < ?
      ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(start, end, args.limit ?? 1000, args.offset ?? 0).map(frameRow);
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

  frames_in_range: (args) => withDatabase((db) => {
    const appFilter = args.appId == null ? "" : " AND app_id = ?";
    const params = args.appId == null
      ? [args.startMs, args.endMs, args.limit ?? 2000, args.offset ?? 0]
      : [args.startMs, args.endMs, args.appId, args.limit ?? 2000, args.offset ?? 0];
    return db.prepare(`
      SELECT ${FRAME_COLUMNS} FROM screenshots
      WHERE captured_at >= ? AND captured_at < ?${appFilter}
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

  app_days: (args) => withDatabase((db) => db.prepare(`
    SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*) AS count
    FROM screenshots WHERE app_id = ? GROUP BY day ORDER BY day DESC
  `).all(args.appId).map((row) => ({ day: row.day, count: Number(row.count) }))),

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
