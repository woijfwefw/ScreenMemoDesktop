use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;

/// 打开（或创建）主数据库并完成迁移。
///
/// 存储原则（来自选型调研的结论）：
/// - 单库 SQLite + WAL，允许引擎与壳进程并发访问；
/// - 截图文件走文件系统，库中只存路径与内容哈希；
/// - 全文检索用 FTS5 external-content 表（trigram 分词，中英文子串均可索引检索）；
/// - 记录按 device_id 分区，追加写入，合并无冲突。
pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    migrate(&conn)?;
    Ok(conn)
}

const SCHEMA_VERSION: i64 = 14;

fn migrate(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;

    // v1 → v2：FTS 从默认 unicode61 换成 trigram（unicode61 把连续汉字当一个词，
    // 中文词语检索全部落空）。v2 → v3：收藏（星标+备注），备注列入 FTS。
    // 结构变更都走「丢弃索引重建」；新建库上这些 DROP 是无害空操作。
    if version < 3 {
        conn.execute_batch(
            r#"
            DROP TRIGGER IF EXISTS screenshots_ai;
            DROP TRIGGER IF EXISTS screenshots_ad;
            DROP TRIGGER IF EXISTS screenshots_au;
            DROP TABLE IF EXISTS screenshots_fts;
            "#,
        )?;
    }

    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS devices (
            id       TEXT PRIMARY KEY,
            name     TEXT NOT NULL,
            platform TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS screenshots (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            device_id    TEXT NOT NULL REFERENCES devices(id),
            captured_at  INTEGER NOT NULL,
            file_path    TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            app_id       TEXT,
            window_title TEXT,
            ocr_text     TEXT,
            starred      INTEGER NOT NULL DEFAULT 0,
            note         TEXT,
            ocr_engine   TEXT,
            file_size    INTEGER NOT NULL DEFAULT 0,
            ocr_regions  TEXT,
            history_compressed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_screenshots_time
            ON screenshots(device_id, captured_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_hash
            ON screenshots(content_hash);
        "#,
    )?;

    // 旧库补列（CREATE IF NOT EXISTS 不会给已有表加列；按列探测做到幂等）
    let has_starred: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'starred'")?
        .exists([])?;
    if !has_starred {
        conn.execute_batch(
            r#"
            ALTER TABLE screenshots ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE screenshots ADD COLUMN note TEXT;
            "#,
        )?;
    }
    // v5：记录每帧的 OCR 引擎（换更好的引擎后可增量重识别旧帧）
    let has_ocr_engine: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'ocr_engine'")?
        .exists([])?;
    if !has_ocr_engine {
        conn.execute("ALTER TABLE screenshots ADD COLUMN ocr_engine TEXT", [])?;
        // 已有 OCR 文本的旧帧标记为 vision（历史唯一引擎），无文本的留空待补
        conn.execute(
            "UPDATE screenshots SET ocr_engine = 'vision' WHERE ocr_text IS NOT NULL",
            [],
        )?;
    }

    // v8：动态前向合并字段（旧库补列；相邻同类事件合并成一条更长的时间线）
    let has_merge: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('segments') WHERE name = 'merged_into_id'")?
        .exists([])?;
    if has_segments_table(conn)? && !has_merge {
        conn.execute_batch(
            r#"
            ALTER TABLE segments ADD COLUMN merge_attempted INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE segments ADD COLUMN merged_into_id INTEGER;
            ALTER TABLE segments ADD COLUMN merge_prev_id INTEGER;
            ALTER TABLE segments ADD COLUMN merge_decision_reason TEXT;
            ALTER TABLE segments ADD COLUMN merge_forced INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE segments ADD COLUMN merge_decision_at INTEGER;
            "#,
        )?;
    }

    // v11：合并事件标记与判定原文。
    // merged_flag 让 UI 能把「合并出来的事件」和普通事件区分开（安卓 segments.merged_flag）；
    // merge_decision_json 保留模型判定的原始 JSON，出问题时能复盘是模型判错还是解析错。
    let has_merged_flag: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('segments') WHERE name = 'merged_flag'")?
        .exists([])?;
    if has_segments_table(conn)? && !has_merged_flag {
        conn.execute_batch(
            r#"
            ALTER TABLE segments ADD COLUMN merged_flag INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE segments ADD COLUMN merge_decision_json TEXT;
            CREATE INDEX IF NOT EXISTS idx_segments_merged_into ON segments(merged_into_id);
            "#,
        )?;
    }

    // v7：OCR 文本块坐标（搜索命中在原图上画高亮框）。JSON: [[x,y,w,h,"text"],...]
    let has_regions: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'ocr_regions'")?
        .exists([])?;
    if !has_regions {
        conn.execute("ALTER TABLE screenshots ADD COLUMN ocr_regions TEXT", [])?;
        // 旧帧没有坐标：清掉 ocr_engine 让引擎重识别一轮补齐坐标
        conn.execute(
            "UPDATE screenshots SET ocr_engine = NULL WHERE ocr_engine IS NOT NULL AND ocr_engine != 'failed'",
            [],
        )?;
    }

    // v6：file_size 列（按应用聚合统计用；对齐安卓端 app_stats 的 total_size）。
    // 旧帧从磁盘补一次真实大小（file_path 相对库文件所在目录）。
    let has_file_size: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'file_size'")?
        .exists([])?;
    if !has_file_size {
        conn.execute(
            "ALTER TABLE screenshots ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
        let base = conn
            .path()
            .and_then(|p| std::path::Path::new(p).parent().map(|d| d.to_path_buf()));
        if let Some(base) = base {
            let rows: Vec<(i64, String)> = conn
                .prepare("SELECT id, file_path FROM screenshots")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;
            for (id, rel) in rows {
                if let Ok(meta) = std::fs::metadata(base.join(&rel)) {
                    conn.execute(
                        "UPDATE screenshots SET file_size = ?2 WHERE id = ?1",
                        rusqlite::params![id, meta.len() as i64],
                    )?;
                }
            }
        }
    }

    // v14：历史压缩只处理一次。标记落在截图行上，避免每天自动维护时重复
    // JPEG 转码造成画质逐轮下降，也避免对本来就无法进一步缩小的图片反复解码。
    let has_history_compressed: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'history_compressed'")?
        .exists([])?;
    if !has_history_compressed {
        conn.execute(
            "ALTER TABLE screenshots ADD COLUMN history_compressed INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    conn.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_screenshots_starred
            ON screenshots(starred) WHERE starred = 1;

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
        "#,
    )?;

    if version < 3 {
        // 重建 trigram 索引（新建空库上同样无害）
        conn.execute("INSERT INTO screenshots_fts(screenshots_fts) VALUES('rebuild')", [])?;
    }

    // v4：动态（AI 事件归纳）。窗口/采样/结果三张表，结构对齐安卓端
    // segments / segment_samples / segment_results 的概念（简化：无合并链路字段）。
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS segments (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            device_id  TEXT NOT NULL REFERENCES devices(id),
            start_time INTEGER NOT NULL,
            end_time   INTEGER NOT NULL,
            status     TEXT NOT NULL DEFAULT 'pending',
            error      TEXT,
            created_at INTEGER,
            updated_at INTEGER,
            -- v8 合并链路（对齐安卓 SegmentSummaryManager 的前向合并）
            merge_attempted       INTEGER NOT NULL DEFAULT 0,
            merged_into_id        INTEGER,
            merge_prev_id         INTEGER,
            merge_decision_reason TEXT,
            merge_forced          INTEGER NOT NULL DEFAULT 0,
            merge_decision_at     INTEGER,
            -- v11 合并事件标记 + 判定原文
            merged_flag           INTEGER NOT NULL DEFAULT 0,
            merge_decision_json   TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_segments_window
            ON segments(device_id, start_time, end_time);
        CREATE INDEX IF NOT EXISTS idx_segments_start
            ON segments(start_time DESC);
        CREATE INDEX IF NOT EXISTS idx_segments_merged_into
            ON segments(merged_into_id);

        CREATE TABLE IF NOT EXISTS segment_samples (
            segment_id     INTEGER NOT NULL REFERENCES segments(id),
            screenshot_id  INTEGER NOT NULL REFERENCES screenshots(id),
            position_index INTEGER NOT NULL,
            PRIMARY KEY (segment_id, screenshot_id)
        );

        CREATE TABLE IF NOT EXISTS segment_results (
            segment_id      INTEGER PRIMARY KEY REFERENCES segments(id),
            ai_provider     TEXT,
            ai_model        TEXT,
            output_text     TEXT,
            structured_json TEXT,
            categories      TEXT,
            created_at      INTEGER
        );

        -- 每次动态模型调用单独记账。segment_id 不设外键：重建/删除卡片后，
        -- 已经发生的 token 与费用仍是历史支出；语义合并时会把上一段记录迁到当前段。
        CREATE TABLE IF NOT EXISTS ai_usage_events (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id         TEXT NOT NULL UNIQUE,
            segment_id         INTEGER,
            operation          TEXT NOT NULL,
            provider_id        TEXT,
            provider_name      TEXT,
            model              TEXT,
            input_tokens       INTEGER,
            output_tokens      INTEGER,
            reasoning_tokens   INTEGER,
            cache_read_tokens  INTEGER,
            cache_write_tokens INTEGER,
            total_tokens       INTEGER,
            cost_usd           REAL,
            cost_kind          TEXT,
            created_at         INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_usage_segment ON ai_usage_events(segment_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_events(created_at);
        "#,
    )?;

    // v13：旧版递归合并完成后还会继续找更早事件，并把最后的
    // “未找到上一事件/触发限制”覆盖到已经合并成功的卡片上。判定 JSON
    // 仍保留着最后一次成功的 same_event 原因，可安全恢复。取消/失败场景
    // 不自动猜测，避免把尚未落库的判定误当成成功原因。
    if version < 13 {
        conn.execute_batch(
            r#"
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
            "#,
        )?;
    }

    // v9：AI 对话持久化（对齐安卓 ai_conversations / ai_messages_full）。
    // 桌面端做简化版：会话元数据 + 全量转写稿 + 压缩摘要，
    // 不做安卓的 raw/full 双表（那是为跨轮工具协议原样重放，桌面暂不需要）。
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS ai_conversations (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            title             TEXT NOT NULL DEFAULT '',
            provider_id       TEXT,
            model             TEXT,
            summary           TEXT,
            summary_tokens    INTEGER NOT NULL DEFAULT 0,
            compaction_count  INTEGER NOT NULL DEFAULT 0,
            created_at        INTEGER NOT NULL,
            updated_at        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_conv_updated
            ON ai_conversations(updated_at DESC);

        CREATE TABLE IF NOT EXISTS ai_messages (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id),
            role            TEXT NOT NULL,
            content         TEXT NOT NULL,
            -- 工具活动与证据引用的原始结构（UI 重放用）
            parts_json      TEXT,
            created_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_msg_conv
            ON ai_messages(conversation_id, id);

        -- v10：工具调用详情（对齐安卓 ai_tool_call_details，可按会话回溯排查）
        CREATE TABLE IF NOT EXISTS ai_tool_calls (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id INTEGER NOT NULL,
            tool_name       TEXT NOT NULL,
            arguments_json  TEXT,
            result_summary  TEXT,
            duration_ms     INTEGER,
            created_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_tool_conv
            ON ai_tool_calls(conversation_id, id);
        "#,
    )?;

    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
}

fn has_segments_table(conn: &Connection) -> Result<bool> {
    Ok(conn
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='segments'")?
        .exists([])?)
}

/// 全文检索（混合策略）：
/// - 查询 ≥3 个字符：走 trigram FTS 索引（中英文子串均可）；
/// - 更短的查询：trigram 无法索引，回退 LIKE 扫描（数据量内可接受）。
/// 返回按时间倒序的 screenshot id 列表。
pub fn search_ids(conn: &Connection, query: &str, limit: u32) -> Result<Vec<i64>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    if q.chars().count() >= 3 {
        // trigram MATCH：加引号做字面短语，防注入
        let escaped = format!("\"{}\"", q.replace('"', "\"\""));
        let mut stmt = conn.prepare(
            "SELECT s.id FROM screenshots_fts f
             JOIN screenshots s ON s.id = f.rowid
             WHERE screenshots_fts MATCH ?1
             ORDER BY s.captured_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(rusqlite::params![escaped, limit], |r| r.get(0))?;
        for row in rows {
            ids.push(row?);
        }
    } else {
        let pattern = format!(
            "%{}%",
            q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
        );
        let mut stmt = conn.prepare(
            "SELECT id FROM screenshots
             WHERE ocr_text LIKE ?1 ESCAPE '\\' OR window_title LIKE ?1 ESCAPE '\\'
                OR note LIKE ?1 ESCAPE '\\'
             ORDER BY captured_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(rusqlite::params![pattern, limit], |r| r.get(0))?;
        for row in rows {
            ids.push(row?);
        }
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_creates_schema_and_fts() -> Result<()> {
        let dir = std::env::temp_dir().join("memo-core-test-db");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("t-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let conn = open(&path)?;
        conn.execute(
            "INSERT INTO devices (id, name, platform) VALUES ('d1', 'test', 'macos')",
            [],
        )?;
        conn.execute(
            "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, ocr_text)
             VALUES ('d1', 0, 'a.png', 'h1', '你好 ScreenMemo 桌面端')",
            [],
        )?;
        // 英文（≥3 字符，trigram 索引路径）
        assert_eq!(search_ids(&conn, "ScreenMemo", 10)?.len(), 1);
        // 中文词语（≥3 字符，trigram 索引路径）
        conn.execute(
            "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, ocr_text)
             VALUES ('d1', 1, 'b.png', 'h2', '季度预算表已经更新完毕')",
            [],
        )?;
        assert_eq!(search_ids(&conn, "季度预算", 10)?.len(), 1);
        // 两字中文（LIKE 回退路径）
        assert_eq!(search_ids(&conn, "预算", 10)?.len(), 1);
        // 无命中
        assert!(search_ids(&conn, "不存在的词", 10)?.is_empty());
        // UPDATE 触发器同步索引
        conn.execute("UPDATE screenshots SET ocr_text = '改成了别的内容' WHERE id = 2", [])?;
        assert!(search_ids(&conn, "季度预算", 10)?.is_empty());
        assert_eq!(search_ids(&conn, "别的内容", 10)?.len(), 1);
        // 收藏备注纳入检索（trigram 与 LIKE 两条路径）
        conn.execute("UPDATE screenshots SET starred = 1, note = '重要的转账凭证' WHERE id = 1", [])?;
        assert_eq!(search_ids(&conn, "转账凭证", 10)?, vec![1]);
        assert_eq!(search_ids(&conn, "转账", 10)?, vec![1]);

        std::fs::remove_file(&path)?;
        Ok(())
    }

    #[test]
    fn migrates_v2_db_to_v3() -> Result<()> {
        let dir = std::env::temp_dir().join("memo-core-test-db");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("mig-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);

        // 手工造一个 v2 库（无 starred/note 列的旧结构）
        {
            let conn = Connection::open(&path)?;
            conn.execute_batch(
                r#"
                CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL);
                CREATE TABLE screenshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL REFERENCES devices(id),
                    captured_at INTEGER NOT NULL,
                    file_path TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    app_id TEXT, window_title TEXT, ocr_text TEXT
                );
                CREATE VIRTUAL TABLE screenshots_fts USING fts5(
                    ocr_text, window_title,
                    content='screenshots', content_rowid='id', tokenize='trigram'
                );
                INSERT INTO devices VALUES ('d1', 'old', 'macos');
                INSERT INTO screenshots (device_id, captured_at, file_path, content_hash, ocr_text)
                VALUES ('d1', 0, 'a.png', 'h1', '旧库里的历史记录');
                PRAGMA user_version = 2;
                "#,
            )?;
        }

        let conn = open(&path)?;
        // 旧数据补了默认值，历史 OCR 在重建后的索引里仍可检索
        let starred: i64 = conn.query_row("SELECT starred FROM screenshots WHERE id = 1", [], |r| r.get(0))?;
        assert_eq!(starred, 0);
        assert_eq!(search_ids(&conn, "历史记录", 10)?, vec![1]);
        conn.execute("UPDATE screenshots SET note = '迁移后新增的备注' WHERE id = 1", [])?;
        assert_eq!(search_ids(&conn, "新增的备注", 10)?, vec![1]);

        std::fs::remove_file(&path)?;
        Ok(())
    }

    /// v10 老库升到当前版本：补合并列与用量表，已有动态数据不动。
    /// 这条路径只有真实用户的库会走到（新建库直接是 v11 的建表语句），
    /// 补列写错的话表现是「打开就崩」，所以必须有一个只跑迁移的用例。
    #[test]
    fn migrates_v10_db_to_v11_merge_columns() -> Result<()> {
        let dir = std::env::temp_dir().join("memo-core-test-db");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("mig11-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);

        // v10 的 segments：有 v8 的 6 个合并列，但没有 v11 的两列
        {
            let conn = Connection::open(&path)?;
            conn.execute_batch(
                r#"
                CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL);
                CREATE TABLE screenshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL REFERENCES devices(id),
                    captured_at INTEGER NOT NULL,
                    file_path TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    app_id TEXT, window_title TEXT, ocr_text TEXT
                );
                CREATE VIRTUAL TABLE screenshots_fts USING fts5(
                    ocr_text, window_title,
                    content='screenshots', content_rowid='id', tokenize='trigram'
                );
                CREATE TABLE segments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL REFERENCES devices(id),
                    start_time INTEGER NOT NULL,
                    end_time INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending',
                    error TEXT, created_at INTEGER, updated_at INTEGER,
                    merge_attempted INTEGER NOT NULL DEFAULT 0,
                    merged_into_id INTEGER,
                    merge_prev_id INTEGER,
                    merge_decision_reason TEXT,
                    merge_forced INTEGER NOT NULL DEFAULT 0,
                    merge_decision_at INTEGER
                );
                INSERT INTO devices VALUES ('d1', 'old', 'macos');
                INSERT INTO segments (device_id, start_time, end_time, status)
                VALUES ('d1', 1000, 2000, 'completed');
                PRAGMA user_version = 10;
                "#,
            )?;
        }

        let conn = open(&path)?;
        // 老动态还在，且新列拿到了默认值（不是 NULL——merged_flag 是 NOT NULL DEFAULT 0）
        let (merged, decision): (i64, Option<String>) = conn.query_row(
            "SELECT merged_flag, merge_decision_json FROM segments WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(merged, 0);
        assert_eq!(decision, None);
        // 合并查询依赖这个索引，漏建的话大库上会全表扫
        let has_index: bool = conn
            .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_segments_merged_into'")?
            .exists([])?;
        assert!(has_index);
        let has_usage_table: bool = conn
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_usage_events'")?
            .exists([])?;
        assert!(has_usage_table);
        let has_history_compressed: bool = conn
            .prepare("SELECT 1 FROM pragma_table_info('screenshots') WHERE name = 'history_compressed'")?
            .exists([])?;
        assert!(has_history_compressed);
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        assert_eq!(version, SCHEMA_VERSION);

        // 幂等：再打开一次不应该因为重复 ALTER 而失败
        drop(conn);
        let conn = open(&path)?;
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM segments", [], |r| r.get(0))?;
        assert_eq!(n, 1);

        std::fs::remove_file(&path)?;
        Ok(())
    }

    #[test]
    fn migrates_v12_terminal_merge_reason_to_last_successful_reason() -> Result<()> {
        let dir = std::env::temp_dir().join("memo-core-test-db");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("mig13-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);

        {
            let conn = open(&path)?;
            conn.execute("INSERT OR IGNORE INTO devices VALUES ('d1', 'test', 'macos')", [])?;
            conn.execute(
                "INSERT INTO segments (
                    device_id, start_time, end_time, status, merged_flag,
                    merge_attempted, merge_decision_reason, merge_decision_json
                 ) VALUES ('d1', 1000, 2000, 'completed', 1, 1, ?1, ?2)",
                rusqlite::params![
                    "未找到上一事件，跳过合并",
                    r#"{"reason":"最后一次成功合并的原因","same_event":true,"primary_activity":"working"}"#,
                ],
            )?;
            // 取消发生在后续候选上时，不能拿尚未落库的判定覆盖成功原因。
            conn.execute(
                "INSERT INTO segments (
                    device_id, start_time, end_time, status, merged_flag,
                    merge_attempted, merge_decision_reason, merge_decision_json
                 ) VALUES ('d1', 3000, 4000, 'completed', 1, 1, ?1, ?2)",
                rusqlite::params![
                    "已取消，未执行合并",
                    r#"{"reason":"这次判定并未完成合并","same_event":true,"primary_activity":"working"}"#,
                ],
            )?;
            conn.pragma_update(None, "user_version", 12)?;
        }

        let conn = open(&path)?;
        let repaired: String = conn.query_row(
            "SELECT merge_decision_reason FROM segments WHERE start_time = 1000",
            [],
            |r| r.get(0),
        )?;
        let untouched: String = conn.query_row(
            "SELECT merge_decision_reason FROM segments WHERE start_time = 3000",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(repaired, "最后一次成功合并的原因");
        assert_eq!(untouched, "已取消，未执行合并");

        drop(conn);
        std::fs::remove_file(&path)?;
        Ok(())
    }
}
