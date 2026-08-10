//! memo-engine：无 GUI 的常驻采集引擎。
//!
//! 采集链路：定时截屏 → pHash 去重 → (Vision OCR) → JPEG 落盘 + SQLite/FTS5 入库。
//! 本进程独立于 UI 存在，UI 崩溃或退出不影响录制（screenpipe 模式）。

mod config;
mod dedupe;
mod frontmost;
#[cfg(target_os = "macos")]
mod ocr_vision;
mod store;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use tracing::{info, warn};

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "memo_engine=info".into()),
        )
        .init();

    let data_dir = data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    let store = store::Store::open(&data_dir)?;
    info!(data_dir = %data_dir.display(), "数据库与存储就绪");

    #[cfg(target_os = "macos")]
    let ocr = ocr_vision::VisionOcr::ensure(&data_dir)?;

    // 可调参数（后续接入配置文件/壳进程控制）
    let interval_ms = env_u64("SM_CAPTURE_INTERVAL_MS", 5000);
    let phash_threshold = env_u64("SM_PHASH_THRESHOLD", 12) as u32;
    let max_frames = env_u64("SM_MAX_FRAMES", 0); // 0 = 不限，>0 用于冒烟测试
    let mut deduper = dedupe::FrameDeduper::new(phash_threshold);
    let mut rules = config::CaptureRules::new(&data_dir);
    info!(interval_ms, phash_threshold, "开始采集：定时截屏 → 去重 → OCR → 入库");

    let mut saved: u64 = 0;
    let mut tick = tokio::time::interval(Duration::from_millis(interval_ms));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = tick.tick() => {
                rules.refresh();
                match capture_once(&store, &mut deduper, &rules) {
                    Ok(Some(id)) => {
                        saved += 1;
                        // OCR 补写（macOS Vision；失败不影响帧记录）
                        #[cfg(target_os = "macos")]
                        if let Some(ocr) = ocr.as_ref() {
                            run_ocr(&store, ocr, id);
                        }
                        info!(id, saved, "已记录一帧");
                        if max_frames > 0 && saved >= max_frames {
                            info!("达到 SM_MAX_FRAMES={max_frames}，冒烟测试结束");
                            break;
                        }
                    }
                    Ok(None) => {} // 画面未变化或内容重复，静默跳过
                    Err(e) => warn!("采集失败: {e:#}"),
                }
            }
            _ = tokio::signal::ctrl_c() => {
                info!("收到退出信号，引擎停止（共记录 {saved} 帧）");
                break;
            }
        }
    }
    info!(total = store.frame_count()?, "本库累计帧数");
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_ocr(store: &store::Store, ocr: &ocr_vision::VisionOcr, id: i64) {
    let Ok(Some(rel)) = store.file_path_of(id) else { return };
    match ocr.recognize(&store.abs_path(&rel)) {
        Ok(text) if !text.is_empty() => {
            if let Err(e) = store.set_ocr_text(id, &text) {
                warn!(id, "写入 OCR 文本失败: {e:#}");
            } else {
                info!(id, chars = text.chars().count(), "OCR 完成");
            }
        }
        Ok(_) => {}
        Err(e) => warn!(id, "OCR 失败: {e:#}"),
    }
}

/// 单次采集：返回 Some(row_id) 表示新记录了一帧。
fn capture_once(
    store: &store::Store,
    deduper: &mut dedupe::FrameDeduper,
    rules: &config::CaptureRules,
) -> Result<Option<i64>> {
    // 隐私拦截在最前：被排除的应用在前台时，根本不截屏
    let app_id = frontmost::frontmost_app();
    if rules.is_excluded(app_id.as_deref()) {
        return Ok(None);
    }

    let monitors = xcap::Monitor::all().context("枚举显示器失败（macOS 需要屏幕录制权限）")?;
    let monitor = monitors
        .iter()
        .find(|m| m.is_primary().unwrap_or(false))
        .or_else(|| monitors.first())
        .context("没有可用显示器")?;
    let img = monitor
        .capture_image()
        .context("截屏失败（macOS 需要屏幕录制权限）")?;

    if !deduper.changed(&img) {
        return Ok(None);
    }

    let captured_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;

    // 先落盘（OCR 由调用方补写，避免阻塞采集判定；后续演进为独立队列）
    store.save_frame(&img, captured_at_ms, app_id.as_deref(), None, None)
}

fn data_dir() -> Result<std::path::PathBuf> {
    // macOS: ~/Library/Application Support/ScreenMemoDesktop
    // Windows: %APPDATA%\ScreenMemoDesktop
    #[cfg(target_os = "macos")]
    let base = std::env::var("HOME").map(|h| {
        std::path::PathBuf::from(h)
            .join("Library")
            .join("Application Support")
    })?;
    #[cfg(target_os = "windows")]
    let base = std::env::var("APPDATA").map(std::path::PathBuf::from)?;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let base = std::env::var("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share"))?;

    Ok(base.join("ScreenMemoDesktop"))
}
