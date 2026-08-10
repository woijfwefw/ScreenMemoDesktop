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

const SCHEMA_VERSION: i64 = 2;

fn migrate(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;

    // v1 → v2：FTS 从默认 unicode61 换成 trigram（unicode61 把连续汉字当一个词，
    // 中文词语检索全部落空）。丢弃旧索引重建；新建库上这些 DROP 是无害空操作。
    if version < 2 {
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
            ocr_text     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_screenshots_time
            ON screenshots(device_id, captured_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_hash
            ON screenshots(content_hash);

        CREATE VIRTUAL TABLE IF NOT EXISTS screenshots_fts USING fts5(
            ocr_text,
            window_title,
            content='screenshots',
            content_rowid='id',
            tokenize='trigram'
        );
        CREATE TRIGGER IF NOT EXISTS screenshots_ai AFTER INSERT ON screenshots BEGIN
            INSERT INTO screenshots_fts(rowid, ocr_text, window_title)
            VALUES (new.id, new.ocr_text, new.window_title);
        END;
        CREATE TRIGGER IF NOT EXISTS screenshots_ad AFTER DELETE ON screenshots BEGIN
            INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title)
            VALUES ('delete', old.id, old.ocr_text, old.window_title);
        END;
        CREATE TRIGGER IF NOT EXISTS screenshots_au AFTER UPDATE ON screenshots BEGIN
            INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title)
            VALUES ('delete', old.id, old.ocr_text, old.window_title);
            INSERT INTO screenshots_fts(rowid, ocr_text, window_title)
            VALUES (new.id, new.ocr_text, new.window_title);
        END;
        "#,
    )?;

    if version < 2 {
        // 重建 trigram 索引（新建空库上同样无害）
        conn.execute("INSERT INTO screenshots_fts(screenshots_fts) VALUES('rebuild')", [])?;
    }
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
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

        std::fs::remove_file(&path)?;
        Ok(())
    }
}
