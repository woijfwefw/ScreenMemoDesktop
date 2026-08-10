//! PP-OCRv5 进程内推理（oar-ocr / ONNX Runtime，纯 CPU）。
//!
//! 选型结论（2026-08 调研，出处见 docs/技术选型.md）：PP-OCRv5 是开源中文 OCR
//! 第一档。**默认 server 档（最高精度，中文印刷体识别精度 90.1%，det 88MB +
//! rec 85MB）**；config.json 里 `ocr_model: "mobile"` 可切轻量档（86%，约 21MB）。
//! Vision 降级为模型就绪前的临时引擎。
//!
//! 模型经 oar-ocr 的 auto-download 从 ModelScope 拉取（大陆网络友好，SHA-256
//! 校验、原子写入），缓存目录用 OAR_HOME 固定到引擎数据目录下的 models/。
//! 刻意不开 CoreML/DirectML：纯 CPU EP 才能保证 mac/win 输出逐位一致。
//! server 档单帧秒级——OCR 在独立工作线程运行，绝不拖慢采集节拍。

use std::path::Path;

use anyhow::{Context, Result};
use oar_ocr::core::config::OrtSessionConfig;
use oar_ocr::domain::TextDetectionConfig;
use oar_ocr::prelude::{OAROCR, OAROCRBuilder};
use oar_ocr::processors::LimitType;
use tracing::info;

/// OCR 模型档位。
///
/// 实测（M 系 MacBook Air，release）：server 全套单帧 ~25s 不可用；掉字根因在
/// 识别（rec）阶段而非检测（det）——mobile det @1920 已能找全文本行。
/// 故最高精度档 = mobile det（快）+ server rec（精度 90.1%），单帧秒级。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ModelTier {
    /// 最高精度（默认）：mobile det + server rec（85MB）
    Best,
    /// 轻量：全 mobile（det 4.6MB + rec 15.8MB）
    Mobile,
}

impl ModelTier {
    pub fn from_config(value: Option<&str>) -> Self {
        match value {
            Some("mobile") => Self::Mobile,
            _ => Self::Best,
        }
    }

    /// 标注在 screenshots.ocr_engine 上的引擎名（换档位会触发旧帧增量重识别）。
    pub fn engine_name(self) -> &'static str {
        match self {
            Self::Best => "ppocr-v5-best",
            Self::Mobile => "ppocr-v5-mobile",
        }
    }

    fn det_model(self) -> &'static str {
        "pp-ocrv5_mobile_det.onnx"
    }

    fn rec_model(self) -> &'static str {
        match self {
            Self::Best => "pp-ocrv5_server_rec.onnx",
            Self::Mobile => "pp-ocrv5_mobile_rec.onnx",
        }
    }
}

pub struct PpOcr {
    inner: OAROCR,
    tier: ModelTier,
}

// OAROCR 内部是 ort Session（Send+Sync），跨线程构建后移交工作线程使用
unsafe impl Send for PpOcr {}
unsafe impl Sync for PpOcr {}

impl PpOcr {
    /// 构建引擎；模型缺失时会先下载（阻塞，放后台线程调用）。
    pub fn ensure(data_dir: &Path, tier: ModelTier) -> Result<Self> {
        // 模型缓存进数据目录，跟随用户数据一起迁移/清理
        std::env::set_var("OAR_HOME", data_dir.join("models"));
        let started = std::time::Instant::now();
        let inner = OAROCRBuilder::new(tier.det_model(), tier.rec_model(), "ppocrv5_dict.txt")
            // 线程上限 4：server rec 需要吞吐，但仍给前台应用留余量
            .ort_session(OrtSessionConfig {
                intra_threads: Some(4),
                inter_threads: Some(1),
                ..Default::default()
            })
            // 识别按 8 个文本行一批，提升 server rec 吞吐
            .region_batch_size(8)
            // 检测输入默认长边压到 960，Retina 截屏(≈2940px)会被压掉 2/3，
            // UI 小字漏检/掉字；提到 1920 保住小字
            .text_detection_config(TextDetectionConfig {
                limit_side_len: Some(1920),
                limit_type: Some(LimitType::Max),
                ..Default::default()
            })
            .build()
            .map_err(|e| anyhow::anyhow!("构建 PP-OCRv5 失败: {e}"))?;
        info!(
            tier = ?tier,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "PP-OCRv5 引擎就绪"
        );
        Ok(Self { inner, tier })
    }

    pub fn engine_name(&self) -> &'static str {
        self.tier.engine_name()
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
