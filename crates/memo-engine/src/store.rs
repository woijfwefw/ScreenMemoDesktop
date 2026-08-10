use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use chrono::{Local, TimeZone};
use image::RgbaImage;
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use tracing::info;

/// 存储层：截图文件进文件系统，元数据与 OCR 全文进 SQLite/FTS5。
pub struct Store {
    conn: Connection,
    data_dir: PathBuf,
    pub device_id: String,
}

impl Store {
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir.join("screenshots"))?;
        let conn = memo_core::db::open(&data_dir.join("screenmemo.db"))?;
        let device_id = ensure_device(&conn, data_dir)?;
        Ok(Self {
            conn,
            data_dir: data_dir.to_path_buf(),
            device_id,
        })
    }

    /// 保存一帧：JPEG 落盘 + 入库。返回 Some(row_id)；内容重复返回 None。
    pub fn save_frame(
        &self,
        img: &RgbaImage,
        captured_at_ms: i64,
        app_id: Option<&str>,
        window_title: Option<&str>,
        ocr_text: Option<&str>,
    ) -> Result<Option<i64>> {
        // RGBA -> RGB -> JPEG(82)
        let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut Cursor::new(&mut bytes), 82)
            .encode_image(&rgb)
            .context("JPEG 编码失败")?;

        let digest = Sha256::digest(&bytes);
        let content_hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();

        // 内容级去重（不同于相邻帧 pHash：这里防的是完全相同的字节）
        let exists: bool = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM screenshots WHERE content_hash = ?1)",
                params![content_hash],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if exists {
            return Ok(None);
        }

        // screenshots/YYYY/MM/DD/HHMMSS_mmm_hash8.jpg
        let dt = Local
            .timestamp_millis_opt(captured_at_ms)
            .single()
            .context("非法时间戳")?;
        let rel = format!(
            "screenshots/{}/{}_{}.jpg",
            dt.format("%Y/%m/%d"),
            dt.format("%H%M%S_%3f"),
            &content_hash[..8]
        );
        let abs = self.data_dir.join(&rel);
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&abs, &bytes)?;

        self.conn.execute(
            "INSERT INTO screenshots
               (device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![self.device_id, captured_at_ms, rel, content_hash, app_id, window_title, ocr_text],
        )?;
        Ok(Some(self.conn.last_insert_rowid()))
    }

    /// 查某帧的相对文件路径。
    pub fn file_path_of(&self, id: i64) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT file_path FROM screenshots WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .ok())
    }

    /// 相对路径 → 数据目录下的绝对路径。
    pub fn abs_path(&self, rel: &str) -> PathBuf {
        self.data_dir.join(rel)
    }

    /// 补写 OCR 全文并标注引擎（FTS 触发器会自动同步索引）。
    pub fn set_ocr_text(&self, id: i64, text: &str, engine: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE screenshots SET ocr_text = ?2, ocr_engine = ?3 WHERE id = ?1",
            params![id, text, engine],
        )?;
        Ok(())
    }

    /// 只标注引擎不动文本（识别失败/空结果时防止重试风暴）。
    pub fn set_ocr_engine(&self, id: i64, engine: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE screenshots SET ocr_engine = ?2 WHERE id = ?1",
            params![id, engine],
        )?;
        Ok(())
    }

    /// 下一个待用新引擎重识别的帧（新帧优先——搜索价值最高）。
    pub fn next_reocr_frame(&self, target_engine: &str) -> Result<Option<(i64, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, file_path FROM screenshots
                 WHERE ocr_engine IS NULL OR (ocr_engine != ?1 AND ocr_engine != 'failed')
                 ORDER BY captured_at DESC LIMIT 1",
                params![target_engine],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok())
    }

    /// 待重识别帧数（状态展示用）。
    pub fn reocr_pending_count(&self, target_engine: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM screenshots
             WHERE ocr_engine IS NULL OR (ocr_engine != ?1 AND ocr_engine != 'failed')",
            params![target_engine],
            |r| r.get(0),
        )?)
    }

    /// 已记录的总帧数（日志/自检用）。
    pub fn frame_count(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("SELECT count(*) FROM screenshots", [], |r| r.get(0))?)
    }

    /// FTS5 全文检索命中数（自检/后续 API 用）。
    #[allow(dead_code)]
    pub fn search_count(&self, query: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM screenshots_fts WHERE screenshots_fts MATCH ?1",
            params![query],
            |r| r.get(0),
        )?)
    }
}

/// 设备身份：首次启动生成 UUID 存文件，库里 upsert 设备记录。
fn ensure_device(conn: &Connection, data_dir: &Path) -> Result<String> {
    let id_file = data_dir.join("device_id");
    let device_id = if id_file.exists() {
        fs::read_to_string(&id_file)?.trim().to_string()
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        fs::write(&id_file, &id)?;
        id
    };
    let name = hostname::get()
        .ok()
        .and_then(|h| h.into_string().ok())
        .unwrap_or_else(|| "本机".into());
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    conn.execute(
        "INSERT INTO devices (id, name, platform) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name",
        params![device_id, name, platform],
    )?;
    info!(device_id, name, platform, "设备身份就绪");
    Ok(device_id)
}
