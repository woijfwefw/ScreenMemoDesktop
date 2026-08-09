use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;

/// 打开（或创建）主数据库并完成迁移。
///
/// 存储原则（来自选型调研的结论）：
/// - 单库 SQLite + WAL，允许引擎与壳进程并发访问；
/// - 截图文件走文件系统，库中只存路径与内容哈希；
/// - 全文检索用 FTS5 external-content 表 + 触发器维护；
/// - 记录按 device_id 分区，追加写入，合并无冲突。
pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    migrate(&conn)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> Result<()> {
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
            content_rowid='id'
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
    Ok(())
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
        let hits: i64 = conn.query_row(
            "SELECT count(*) FROM screenshots_fts WHERE screenshots_fts MATCH 'ScreenMemo'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(hits, 1);

        std::fs::remove_file(&path)?;
        Ok(())
    }
}
