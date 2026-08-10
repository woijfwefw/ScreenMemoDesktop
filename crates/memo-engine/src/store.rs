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

    /// 保存一帧：按编码设置落盘 + 入库。返回 Some(row_id)；内容重复返回 None。
    pub fn save_frame(
        &self,
        img: &RgbaImage,
        captured_at_ms: i64,
        app_id: Option<&str>,
        window_title: Option<&str>,
        ocr_text: Option<&str>,
        encode: &crate::config::EffectiveEncode,
    ) -> Result<Option<i64>> {
        let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
        let (bytes, ext) = encode_frame(&rgb, encode)?;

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
            "screenshots/{}/{}_{}.{ext}",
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
               (device_id, captured_at, file_path, content_hash, app_id, window_title, ocr_text, file_size)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![self.device_id, captured_at_ms, rel, content_hash, app_id, window_title, ocr_text, bytes.len() as i64],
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

    /// 补写 OCR 全文与文本块坐标，并标注引擎（FTS 触发器会自动同步索引）。
    pub fn set_ocr_text(&self, id: i64, text: &str, engine: &str, regions: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE screenshots SET ocr_text = ?2, ocr_engine = ?3, ocr_regions = ?4 WHERE id = ?1",
            params![id, text, engine, regions.filter(|s| !s.is_empty())],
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

/// 按编码设置产出字节流与扩展名。
/// - 未开目标大小：WebP 默认走**无损原图**（体积约 PNG 一半），JPEG/PNG 按设置；
/// - 开目标大小：强制有损（WebP 质量二分，压缩率优于 JPEG），
///   与安卓端"目标大小强制有损格式"同语义。
fn encode_frame(
    rgb: &image::RgbImage,
    encode: &crate::config::EffectiveEncode,
) -> Result<(Vec<u8>, &'static str)> {
    use crate::config::ImageFormat;
    if encode.use_target_size {
        let bytes = compress_to_target(rgb, encode.target_size_kb as usize * 1024)?;
        return Ok((bytes, "webp"));
    }
    match encode.format {
        ImageFormat::Webp => Ok((encode_webp_lossless(rgb)?, "webp")),
        ImageFormat::Png => {
            let mut bytes = Vec::new();
            rgb.write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Png)
                .context("PNG 编码失败")?;
            Ok((bytes, "png"))
        }
        ImageFormat::Jpeg => Ok((encode_jpeg(rgb, encode.quality)?, "jpg")),
    }
}

fn encode_jpeg(rgb: &image::RgbImage, quality: u8) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut Cursor::new(&mut bytes), quality)
        .encode_image(rgb)
        .context("JPEG 编码失败")?;
    Ok(bytes)
}

fn encode_webp_lossless(rgb: &image::RgbImage) -> Result<Vec<u8>> {
    let enc = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
    Ok(enc.encode_lossless().to_vec())
}

fn encode_webp_lossy(rgb: &image::RgbImage, quality: u8) -> Result<Vec<u8>> {
    let enc = webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height());
    Ok(enc.encode(quality as f32).to_vec())
}

/// 目标大小压缩：WebP 质量二分（算法对齐安卓端 compressToTargetSize——12 轮，
/// 记录「不超标里最大的」与「超标里最小的」，优先返回前者）。
fn compress_to_target(rgb: &image::RgbImage, target_bytes: usize) -> Result<Vec<u8>> {
    let (mut lo, mut hi) = (1u8, 100u8);
    let mut best_under: Option<Vec<u8>> = None;
    let mut best_over: Option<Vec<u8>> = None;
    for _ in 0..12 {
        if lo > hi {
            break;
        }
        let q = lo + (hi - lo) / 2;
        let bytes = encode_webp_lossy(rgb, q)?;
        if bytes.len() <= target_bytes {
            best_under = Some(bytes);
            lo = q + 1; // 还能再提质量
        } else {
            best_over = Some(bytes);
            hi = q.saturating_sub(1);
        }
        if hi == 0 {
            break;
        }
    }
    best_under
        .or(best_over)
        .context("目标大小压缩失败（未产出任何编码结果）")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_size_compression_stays_under_target() -> Result<()> {
        // 带噪声的渐变图（纯色图任何质量都极小，测不出二分）
        let img = image::RgbImage::from_fn(1280, 800, |x, y| {
            let n = ((x * 31 + y * 17) % 255) as u8;
            image::Rgb([(x % 256) as u8, (y % 256) as u8, n])
        });
        let target = 60 * 1024;
        let bytes = compress_to_target(&img, target)?;
        assert!(bytes.len() <= target, "压缩结果 {} 超过目标 {target}", bytes.len());
        // 目标大到质量 100 也达标时，应直接给最高质量（二分与压缩同为 WebP）
        let q100 = encode_webp_lossy(&img, 100)?;
        let roomy = compress_to_target(&img, q100.len() + 1024)?;
        assert_eq!(roomy.len(), q100.len());
        Ok(())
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
