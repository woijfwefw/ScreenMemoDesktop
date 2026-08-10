#![cfg(target_os = "macos")]
//! macOS Vision OCR：通过独立的 Swift 小工具子进程识别（与主流程解耦，
//! 崩溃不影响引擎）。首次运行时用 swiftc 从内嵌源码编译。
//! 后续若中文效果不满足，再上 RapidOCR/ONNX（见 docs/技术选型.md）。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};
use serde_json::Value;
use tracing::{info, warn};

const SWIFT_SOURCE: &str = include_str!("ocr_vision.swift");

pub struct VisionOcr {
    helper: PathBuf,
}

impl VisionOcr {
    /// 确保 helper 可用：不存在则尝试 swiftc 编译；环境没有 swiftc 时返回 None（引擎降级为无 OCR）。
    pub fn ensure(data_dir: &Path) -> Result<Option<Self>> {
        let bin_dir = data_dir.join("bin");
        fs::create_dir_all(&bin_dir)?;
        let helper = bin_dir.join("ocr-vision");
        let src = bin_dir.join("ocr-vision.swift");

        let need_build = !helper.exists()
            || fs::read_to_string(&src).map(|s| s != SWIFT_SOURCE).unwrap_or(true);
        if need_build {
            let Ok(swiftc) = which_swiftc() else {
                warn!("未找到 swiftc，OCR 功能降级关闭（安装 Xcode Command Line Tools 后自动启用）");
                return Ok(None);
            };
            fs::write(&src, SWIFT_SOURCE)?;
            info!("正在编译 Vision OCR helper…");
            let sdk = macos_sdk_path()?;
            let out = Command::new(&swiftc)
                .args(["-O", "-sdk"])
                .arg(&sdk)
                .arg("-o")
                .arg(&helper)
                .arg(&src)
                .output()
                .context("调用 swiftc 失败")?;
            if !out.status.success() {
                warn!(
                    stderr = %String::from_utf8_lossy(&out.stderr),
                    "OCR helper 编译失败，OCR 功能降级关闭"
                );
                return Ok(None);
            }
            info!(path = %helper.display(), "OCR helper 就绪");
        }
        Ok(Some(Self { helper }))
    }

    /// 识别图片，返回按行拼接的全文（空串表示无文字）。
    pub fn recognize(&self, image_path: &Path) -> Result<String> {
        let out = Command::new(&self.helper).arg(image_path).output()?;
        if !out.status.success() {
            bail!(
                "ocr-vision 退出码 {:?}: {}",
                out.status.code(),
                String::from_utf8_lossy(&out.stderr)
            );
        }
        let lines: Value = serde_json::from_slice(&out.stdout).context("OCR 输出不是合法 JSON")?;
        let text = lines
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|l| l.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        Ok(text)
    }
}

fn which_swiftc() -> Result<PathBuf> {
    let out = Command::new("xcrun").args(["--find", "swiftc"]).output()?;
    if !out.status.success() {
        bail!("xcrun --find swiftc 失败");
    }
    Ok(PathBuf::from(
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
    ))
}

/// 直接调 swiftc 时不带 SDKROOT 会找不到标准库，显式取 SDK 路径。
fn macos_sdk_path() -> Result<String> {
    let out = Command::new("xcrun")
        .args(["--show-sdk-path", "--sdk", "macosx"])
        .output()?;
    if !out.status.success() {
        bail!("xcrun --show-sdk-path 失败");
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}
