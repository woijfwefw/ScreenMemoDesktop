//! PP-OCRv5 进程内推理（oar-ocr / ONNX Runtime，纯 CPU）。
//!
//! 选型结论（2026-08 调研，出处见 docs/技术选型.md 更新）：PP-OCRv5 mobile 是
//! 开源中文 OCR 第一档（中文印刷体识别精度 mobile 86%），det 4.6MB + rec 15.8MB
//! + 字典 72KB，双平台同一模型同一输出；Vision 降级为模型就绪前的临时引擎。
//!
//! 模型经 oar-ocr 的 auto-download 从 ModelScope 拉取（大陆网络友好，SHA-256
//! 校验、原子写入），缓存目录用 OAR_HOME 固定到引擎数据目录下的 models/。
//! 刻意不开 CoreML/DirectML：纯 CPU EP 才能保证 mac/win 输出逐位一致，
//! 且 mobile 档单帧亚秒~2 秒的耗时对 5 秒采集间隔绰绰有余。

use std::path::Path;

use anyhow::{Context, Result};
use oar_ocr::core::config::OrtSessionConfig;
use oar_ocr::domain::TextDetectionConfig;
use oar_ocr::prelude::{OAROCR, OAROCRBuilder};
use oar_ocr::processors::LimitType;
use tracing::info;

/// 标注在 screenshots.ocr_engine 上的引擎名。
pub const ENGINE_NAME: &str = "ppocr-v5-mobile";

pub struct PpOcr {
    inner: OAROCR,
}

// OAROCR 内部是 ort Session（Send+Sync），跨线程构建后移交主循环使用
unsafe impl Send for PpOcr {}
unsafe impl Sync for PpOcr {}

impl PpOcr {
    /// 构建引擎；模型缺失时会先下载（阻塞，放后台线程调用）。
    pub fn ensure(data_dir: &Path) -> Result<Self> {
        // 模型缓存进数据目录，跟随用户数据一起迁移/清理
        std::env::set_var("OAR_HOME", data_dir.join("models"));
        let started = std::time::Instant::now();
        let inner = OAROCRBuilder::new(
            "pp-ocrv5_mobile_det.onnx",
            "pp-ocrv5_mobile_rec.onnx",
            "ppocrv5_dict.txt",
        )
        // 限制线程数：常驻进程不与前台应用抢 CPU
        .ort_session(OrtSessionConfig {
            intra_threads: Some(2),
            inter_threads: Some(1),
            ..Default::default()
        })
        // 检测输入默认长边压到 960，Retina 截屏(≈2940px)会被压掉 2/3，
        // UI 小字漏检/掉字；提到 1920 保住小字，代价是 det 推理约 4 倍耗时
        //（release 下仍在秒级，远小于采集间隔）
        .text_detection_config(TextDetectionConfig {
            limit_side_len: Some(1920),
            limit_type: Some(LimitType::Max),
            ..Default::default()
        })
        .build()
        .map_err(|e| anyhow::anyhow!("构建 PP-OCRv5 失败: {e}"))?;
        info!(elapsed_ms = started.elapsed().as_millis() as u64, "PP-OCRv5 引擎就绪");
        Ok(Self { inner })
    }

    /// 识别一张截图，返回按阅读顺序拼接的全文（无文字时返回空串）。
    pub fn recognize(&self, image_path: &Path) -> Result<String> {
        let img = image::open(image_path)
            .with_context(|| format!("读取截图失败: {}", image_path.display()))?
            .to_rgb8();
        let results = self
            .inner
            .predict(vec![img])
            .map_err(|e| anyhow::anyhow!("PP-OCR 推理失败: {e}"))?;
        let Some(result) = results.first() else {
            return Ok(String::new());
        };
        let text = result
            .text_regions
            .iter()
            .filter_map(|r| r.text.as_deref())
            .collect::<Vec<_>>()
            .join("\n");
        Ok(text)
    }
}
