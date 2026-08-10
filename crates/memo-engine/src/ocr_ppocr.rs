//! PP-OCR 进程内推理（oar-ocr / ONNX Runtime，纯 CPU）。
//!
//! 选型结论（2026-08 调研+矩阵实验，出处见 docs/技术选型.md）：**默认最高精度档
//! = PP-OCRv6 small**（v6 修复 v5 全系的 Retina UI 小字掉字，且更快）；
//! config.json 里 `ocr_model: "mobile"` 可切 v6 tiny 轻量档。
//! Vision 降级为模型就绪前的临时引擎。
//!
//! 模型经 oar-ocr 的 auto-download 从 ModelScope 拉取（大陆网络友好，SHA-256
//! 校验、原子写入），缓存目录用 OAR_HOME 固定到引擎数据目录下的 models/。
//! 刻意不开 CoreML/DirectML：纯 CPU EP 才能保证 mac/win 输出逐位一致。
//! OCR 在独立工作线程运行，绝不拖慢采集节拍。

use std::path::Path;

use anyhow::{Context, Result};
use oar_ocr::core::config::OrtSessionConfig;
use oar_ocr::domain::TextDetectionConfig;
use oar_ocr::prelude::{OAROCR, OAROCRBuilder};
use oar_ocr::processors::LimitType;
use tracing::info;

/// OCR 模型档位。
///
/// 2026-08-10 矩阵实验结论（examples/ocr_probe.rs，M 系 MacBook Air release）：
/// v5 系（mobile/server rec，各 unclip/box_thresh 组合）在 Retina UI 小字上
/// 存在系统性掉字，调参无效；**PP-OCRv6 全系修复全部掉字探针**。
/// 实测单帧：v6 small 6.5s / v6 tiny 1.6s / v6 medium 26s（过慢弃用）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ModelTier {
    /// 极限精度（可选，config ocr_model="medium"）：v6 medium，单帧 ~26s，
    /// 比 small 多认约 1% 字符；采集高峰会积压，仅推荐性能富余的机器
    Medium,
    /// 最高精度（默认）：PP-OCRv6 small（det 9.9MB + rec 21MB，单帧 ~6.5s）
    Best,
    /// 轻量：PP-OCRv6 tiny（det 1.7MB + rec 4.5MB，单帧 ~1.6s）
    Mobile,
}

impl ModelTier {
    pub fn from_config(value: Option<&str>) -> Self {
        match value {
            Some("medium") => Self::Medium,
            Some("mobile") => Self::Mobile,
            _ => Self::Best,
        }
    }

    /// 标注在 screenshots.ocr_engine 上的引擎名（换档位会触发旧帧增量重识别）。
    pub fn engine_name(self) -> &'static str {
        match self {
            Self::Medium => "ppocr-v6-medium",
            Self::Best => "ppocr-v6-small",
            Self::Mobile => "ppocr-v6-tiny",
        }
    }

    fn det_model(self) -> &'static str {
        match self {
            Self::Medium => "pp-ocrv6_medium_det.onnx",
            Self::Best => "pp-ocrv6_small_det.onnx",
            Self::Mobile => "pp-ocrv6_tiny_det.onnx",
        }
    }

    fn rec_model(self) -> &'static str {
        match self {
            Self::Medium => "pp-ocrv6_medium_rec.onnx",
            Self::Best => "pp-ocrv6_small_rec.onnx",
            Self::Mobile => "pp-ocrv6_tiny_rec.onnx",
        }
    }

    fn dict(self) -> &'static str {
        match self {
            Self::Mobile => "ppocrv6_tiny_dict.txt",
            _ => "ppocrv6_dict.txt",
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
        let inner = OAROCRBuilder::new(tier.det_model(), tier.rec_model(), tier.dict())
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
            .map_err(|e| anyhow::anyhow!("构建 PP-OCR 失败: {e}"))?;
        info!(
            tier = ?tier,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "PP-OCR 引擎就绪"
        );
        Ok(Self { inner, tier })
    }

    pub fn engine_name(&self) -> &'static str {
        self.tier.engine_name()
    }

    /// 识别一张截图：返回（按阅读顺序拼接的全文，文本块坐标 JSON）。
    /// 坐标格式 [[x,y,w,h,"text"],…]（原图像素系），供搜索命中画高亮框。
    pub fn recognize(&self, image_path: &Path) -> Result<(String, String)> {
        let img = image::open(image_path)
            .with_context(|| format!("读取截图失败: {}", image_path.display()))?
            .to_rgb8();
        let results = self
            .inner
            .predict(vec![img])
            .map_err(|e| anyhow::anyhow!("PP-OCR 推理失败: {e}"))?;
        let Some(result) = results.first() else {
            return Ok((String::new(), String::new()));
        };
        let mut lines: Vec<&str> = Vec::new();
        let mut regions: Vec<serde_json::Value> = Vec::new();
        for r in &result.text_regions {
            let Some(text) = r.text.as_deref() else { continue };
            lines.push(text);
            let xs: Vec<f32> = r.bounding_box.points.iter().map(|p| p.x).collect();
            let ys: Vec<f32> = r.bounding_box.points.iter().map(|p| p.y).collect();
            let (Some(&minx), Some(&miny)) = (
                xs.iter().min_by(|a, b| a.total_cmp(b)),
                ys.iter().min_by(|a, b| a.total_cmp(b)),
            ) else {
                continue;
            };
            let maxx = xs.iter().cloned().fold(minx, f32::max);
            let maxy = ys.iter().cloned().fold(miny, f32::max);
            regions.push(serde_json::json!([
                minx.round() as i32,
                miny.round() as i32,
                (maxx - minx).round() as i32,
                (maxy - miny).round() as i32,
                text
            ]));
        }
        let text = lines.join("\n");
        let regions_json = if regions.is_empty() {
            String::new()
        } else {
            serde_json::to_string(&regions).unwrap_or_default()
        };
        Ok((text, regions_json))
    }
}
