import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "./paths.js";

const SCHEMA_VERSION = 15;

export function openDatabase(path = join(dataDir(), "screenmemo.db")): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // busy_timeout 要最先设：journal_mode 这一句也要拿锁，别的连接（引擎、宿主、数据 worker）正写着时，
    // 没设忙等就会立刻报 database is locked
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    migrate(db, path);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function migrate(db: DatabaseSync, path: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version < 3) {
      db.exec(`
        DROP TRIGGER IF EXISTS screenshots_ai;
        DROP TRIGGER IF EXISTS screenshots_ad;
        DROP TRIGGER IF EXISTS screenshots_au;
        DROP TABLE IF EXISTS screenshots_fts;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS screenshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL REFERENCES devices(id),
        captured_at INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        app_id TEXT,
        window_title TEXT,
        ocr_text TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        ocr_engine TEXT,
        file_size INTEGER NOT NULL DEFAULT 0,
        ocr_regions TEXT,
        history_compressed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_screenshots_time ON screenshots(device_id, captured_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_hash ON screenshots(content_hash);
    `);

    if (!hasColumn(db, "screenshots", "starred")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE screenshots ADD COLUMN note TEXT;
      `);
    }
    if (!hasColumn(db, "screenshots", "ocr_engine")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN ocr_engine TEXT;
        UPDATE screenshots SET ocr_engine = 'vision' WHERE ocr_text IS NOT NULL;
      `);
    }

    if (hasTable(db, "segments") && !hasColumn(db, "segments", "merged_into_id")) {
      db.exec(`
        ALTER TABLE segments ADD COLUMN merge_attempted INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merged_into_id INTEGER;
        ALTER TABLE segments ADD COLUMN merge_prev_id INTEGER;
        ALTER TABLE segments ADD COLUMN merge_decision_reason TEXT;
        ALTER TABLE segments ADD COLUMN merge_forced INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merge_decision_at INTEGER;
      `);
    }
    if (hasTable(db, "segments") && !hasColumn(db, "segments", "merged_flag")) {
      db.exec(`
        ALTER TABLE segments ADD COLUMN merged_flag INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merge_decision_json TEXT;
        CREATE INDEX IF NOT EXISTS idx_segments_merged_into ON segments(merged_into_id);
      `);
    }

    if (!hasColumn(db, "screenshots", "ocr_regions")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN ocr_regions TEXT;
        UPDATE screenshots SET ocr_engine = NULL
        WHERE ocr_engine IS NOT NULL AND ocr_engine != 'failed';
      `);
    }

    if (!hasColumn(db, "screenshots", "file_size")) {
      db.exec("ALTER TABLE screenshots ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0");
      if (path !== ":memory:") {
        const update = db.prepare("UPDATE screenshots SET file_size = ? WHERE id = ?");
        for (const row of db.prepare("SELECT id, file_path FROM screenshots").all()) {
          let size: number;
          try {
            size = statSync(join(dirname(path), String(row.file_path))).size;
          } catch {
            continue;
          }
          update.run(size, row.id);
        }
      }
    }

    if (!hasColumn(db, "screenshots", "history_compressed")) {
      db.exec("ALTER TABLE screenshots ADD COLUMN history_compressed INTEGER NOT NULL DEFAULT 0");
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_screenshots_starred
        ON screenshots(starred) WHERE starred = 1;
      -- 按应用的查询（应用页统计 / 近 30 天 / 最近一帧、app_days、frames_in_range(appId)）原来都是全表扫描。
      -- 带上 file_size 让应用统计变成覆盖索引扫描：30 万帧时 app_stats 从约 1.9 s 降到约 40 ms。
      CREATE INDEX IF NOT EXISTS idx_screenshots_app_time
        ON screenshots(app_id, captured_at, file_size);
      CREATE VIRTUAL TABLE IF NOT EXISTS screenshots_fts USING fts5(
        ocr_text,
        window_title,
        note,
        content='screenshots',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS screenshots_ai AFTER INSERT ON screenshots BEGIN
        INSERT INTO screenshots_fts(rowid, ocr_text, window_title, note)
        VALUES (new.id, new.ocr_text, new.window_title, new.note);
      END;
      CREATE TRIGGER IF NOT EXISTS screenshots_ad AFTER DELETE ON screenshots BEGIN
        INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title, note)
        VALUES ('delete', old.id, old.ocr_text, old.window_title, old.note);
      END;
      CREATE TRIGGER IF NOT EXISTS screenshots_au AFTER UPDATE ON screenshots BEGIN
        INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title, note)
        VALUES ('delete', old.id, old.ocr_text, old.window_title, old.note);
        INSERT INTO screenshots_fts(rowid, ocr_text, window_title, note)
        VALUES (new.id, new.ocr_text, new.window_title, new.note);
      END;
    `);

    if (version < 3) {
      db.exec("INSERT INTO screenshots_fts(screenshots_fts) VALUES('rebuild')");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL REFERENCES devices(id),
        start_time INTEGER NOT NULL,
        end_time INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        merge_attempted INTEGER NOT NULL DEFAULT 0,
        merged_into_id INTEGER,
        merge_prev_id INTEGER,
        merge_decision_reason TEXT,
        merge_forced INTEGER NOT NULL DEFAULT 0,
        merge_decision_at INTEGER,
        merged_flag INTEGER NOT NULL DEFAULT 0,
        merge_decision_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_segments_window
        ON segments(device_id, start_time, end_time);
      CREATE INDEX IF NOT EXISTS idx_segments_start ON segments(start_time DESC);
      CREATE INDEX IF NOT EXISTS idx_segments_merged_into ON segments(merged_into_id);

      CREATE TABLE IF NOT EXISTS segment_samples (
        segment_id INTEGER NOT NULL REFERENCES segments(id),
        screenshot_id INTEGER NOT NULL REFERENCES screenshots(id),
        position_index INTEGER NOT NULL,
        PRIMARY KEY (segment_id, screenshot_id)
      );
      CREATE TABLE IF NOT EXISTS segment_results (
        segment_id INTEGER PRIMARY KEY REFERENCES segments(id),
        ai_provider TEXT,
        ai_model TEXT,
        output_text TEXT,
        structured_json TEXT,
        categories TEXT,
        created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS ai_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL UNIQUE,
        segment_id INTEGER,
        operation TEXT NOT NULL,
        provider_id TEXT,
        provider_name TEXT,
        model TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        cost_kind TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_usage_segment ON ai_usage_events(segment_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_events(created_at);
    `);

    if (version < 13) {
      db.exec(`
        UPDATE segments
           SET merge_decision_reason = trim(json_extract(merge_decision_json, '$.reason'))
         WHERE merged_flag = 1
           AND json_valid(merge_decision_json)
           AND json_extract(merge_decision_json, '$.same_event') = 1
           AND typeof(json_extract(merge_decision_json, '$.reason')) = 'text'
           AND trim(json_extract(merge_decision_json, '$.reason')) <> ''
           AND (
             merge_decision_reason LIKE '%未找到上一事件%'
             OR merge_decision_reason LIKE '已合并 %；触发%系统禁止合并'
           );
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL DEFAULT '',
        provider_id TEXT,
        model TEXT,
        summary TEXT,
        summary_tokens INTEGER NOT NULL DEFAULT 0,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ai_conv_updated ON ai_conversations(updated_at DESC);
      CREATE TABLE IF NOT EXISTS ai_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        parts_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_msg_conv ON ai_messages(conversation_id, id);
      CREATE TABLE IF NOT EXISTS ai_tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        arguments_json TEXT,
        result_summary TEXT,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tool_conv ON ai_tool_calls(conversation_id, id);
    `);

    if (!hasColumn(db, "ai_conversations", "context_json")) {
      db.exec("ALTER TABLE ai_conversations ADD COLUMN context_json TEXT");
    }

    // 可选的浏览器扩展经 Native Messaging 宿主写入（desktop/browser/host.ts）；没装扩展时一直是空表。
    // 和截图按时间 + 前台窗口标题对齐（desktop/shared/browser-align.ts），不和 screenshots 建外键。
    db.exec(`
      CREATE TABLE IF NOT EXISTS browser_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        device_id TEXT,
        source TEXT NOT NULL,
        session_id TEXT NOT NULL,
        browser TEXT,
        kind TEXT NOT NULL,
        window_id INTEGER,
        tab_id INTEGER,
        focused INTEGER,
        url TEXT,
        domain TEXT,
        title TEXT,
        incognito INTEGER NOT NULL DEFAULT 0,
        excluded INTEGER NOT NULL DEFAULT 0,
        audible INTEGER,
        transition TEXT,
        search_engine TEXT,
        search_query TEXT,
        detail_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_browser_events_ts ON browser_events(ts);
      CREATE INDEX IF NOT EXISTS idx_browser_events_domain ON browser_events(domain, ts);
      -- 部分索引，只收标了排除 / 无痕的少数行：删浏览器记录前找「哪些帧可能算排除」、AI 筛帧前判断有没有可能排除时
      -- 不用整表扫描（desktop/data/segments.ts sensitiveEventTimes / exclusionPossible）
      CREATE INDEX IF NOT EXISTS idx_browser_events_excluded ON browser_events(ts) WHERE excluded <> 0;
      CREATE INDEX IF NOT EXISTS idx_browser_events_incognito ON browser_events(ts) WHERE incognito <> 0;
      -- 让窗口有焦点的行（window_focus、focused <> 0），按会话 + 窗口：删浏览器记录前判断后台窗口里停着的排除 / 无痕标签
      -- 附近有没有切到过这个窗口（desktop/data/segments.ts sensitiveEventTimes）。查询的条件要和这里的 WHERE 一字不差才用得上
      CREATE INDEX IF NOT EXISTS idx_browser_events_focus ON browser_events(session_id, window_id, ts)
        WHERE focused <> 0 OR kind = 'window_focus';
      -- 删浏览器记录而截图留着时（desktop/data/segments.ts deleteBrowserEventsKeepingExclusions）：
      -- 删之前对上「排除的网站」、删了就认不出来的帧。只存帧 id，不存网站、网址、标题；读取时这些帧照旧当排除网站处理。
      CREATE TABLE IF NOT EXISTS browser_frame_exclusions (
        screenshot_id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      -- 删掉的截图里不是浏览器的（browserFamilyOf(app_id) 为空，不可能对上排除的网站）：删的时候它是哪些动态事件的样本，
      -- 就各记一行，只存帧 id 和段 id（desktop/data/media.ts deleteFrameRecord）。AI 对话筛动态摘要时（desktop/data/aiFrames.ts），
      -- 这段看过的截图删了而这里有记录的照常算干净；没有记录的（浏览器的帧、这张表出现之前删的）看不出是不是排除的网站，按无法确认。
      -- 段不在了，记录跟着清掉（cleanupEmptySegments）；合并时跟着并进留下的那段（applyMerge）。
      CREATE TABLE IF NOT EXISTS deleted_nonbrowser_frames (
        screenshot_id INTEGER NOT NULL,
        segment_id INTEGER NOT NULL,
        PRIMARY KEY (screenshot_id, segment_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_deleted_nonbrowser_frames_segment ON deleted_nonbrowser_frames(segment_id);
    `);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function searchIds(db: DatabaseSync, query: string, limit: number, offset = 0): number[] {
  const q = query.trim();
  if (!q) return [];
  if ([...q].length >= 3) {
    const phrase = `"${q.replaceAll('"', '""')}"`;
    return db.prepare(`
      SELECT s.id FROM screenshots_fts f
      JOIN screenshots s ON s.id = f.rowid
      WHERE screenshots_fts MATCH ?
      ORDER BY s.captured_at DESC, s.id DESC LIMIT ? OFFSET ?
    `).all(phrase, limit, offset).map((row) => Number(row.id));
  }
  const pattern = `%${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  return db.prepare(`
    SELECT id FROM screenshots
    WHERE ocr_text LIKE ? ESCAPE '\\' OR window_title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\'
    ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(pattern, pattern, pattern, limit, offset).map((row) => Number(row.id));
}
