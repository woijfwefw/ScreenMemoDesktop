//! memo-engine：无 GUI 的常驻采集引擎。
//!
//! 架构约定（screenpipe 模式）：本进程独立于 UI 存在，负责
//! 定时截屏 → 帧去重 → OCR → SQLite/FTS5 写入，并向壳进程
//! 暴露 localhost API。UI 崩溃或退出不影响录制。

use std::time::Duration;

use anyhow::Result;
use tracing::info;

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
    let db_path = data_dir.join("screenmemo.db");
    let _conn = memo_core::db::open(&db_path)?;
    info!("数据库就绪: {}", db_path.display());

    // TODO(采集): 接入平台 ScreenCapturer 实现（macOS SCK / Windows WGC）
    // TODO(OCR): 接入 OcrEngine（RapidOCR via ort，系统引擎兜底）
    // TODO(API): localhost HTTP，供 Tauri 壳查询时间线/搜索
    // TODO(看门狗): 心跳、卡死自愈、崩溃后启动恢复
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = tick.tick() => {
                info!("engine heartbeat (采集管线未接入)");
            }
            _ = tokio::signal::ctrl_c() => {
                info!("收到退出信号，引擎停止");
                break;
            }
        }
    }
    Ok(())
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
