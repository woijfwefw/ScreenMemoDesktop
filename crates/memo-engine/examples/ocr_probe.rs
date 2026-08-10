//! OCR 配置矩阵实验：在同一张截图上对比不同 det/rec 组合与参数的识别质量。
//!
//! 用法：OAR_HOME=<models目录> cargo run --release -p memo-engine --example ocr_probe -- <图片路径>
//! 输出：每个配置的耗时/总字数/探针字符串命中情况（验证掉字是否修复）。

use std::path::PathBuf;
use std::time::Instant;

use oar_ocr::core::config::OrtSessionConfig;
use oar_ocr::domain::TextDetectionConfig;
use oar_ocr::prelude::OAROCRBuilder;
use oar_ocr::processors::LimitType;

/// 已知掉字的探针：出现完整串 = 修复；出现残串 = 仍掉字
const PROBES: &[(&str, &str)] = &[
    ("安卓项目桌面端选型", "安卓项"),
    ("应用正在运行", "应正在运"),
    ("工具循环", "具循环"),
    ("首页+设置+引擎托管", "页+设置"),
];

struct Case {
    name: &'static str,
    det: &'static str,
    rec: &'static str,
    dict: &'static str,
    unclip: f32,
    box_thresh: f32,
    limit: u32,
}

fn main() -> anyhow::Result<()> {
    let img_path = std::env::args().nth(1).map(PathBuf::from).expect("用法: ocr_probe <图片路径>");
    let img = image::open(&img_path)?.to_rgb8();
    println!("图片: {} ({}x{})\n", img_path.display(), img.width(), img.height());

    let cases = [
        Case { name: "PP-OCRv6 tiny", det: "pp-ocrv6_tiny_det.onnx", rec: "pp-ocrv6_tiny_rec.onnx", dict: "ppocrv6_tiny_dict.txt", unclip: 1.5, box_thresh: 0.6, limit: 1920 },
    ];

    for case in &cases {
        let build_started = Instant::now();
        let ocr = OAROCRBuilder::new(case.det, case.rec, case.dict)
            .ort_session(OrtSessionConfig {
                intra_threads: Some(4),
                inter_threads: Some(1),
                ..Default::default()
            })
            .region_batch_size(8)
            .text_detection_config(TextDetectionConfig {
                limit_side_len: Some(case.limit),
                limit_type: Some(LimitType::Max),
                unclip_ratio: case.unclip,
                box_threshold: case.box_thresh,
                ..Default::default()
            })
            .build();
        let ocr = match ocr {
            Ok(o) => o,
            Err(e) => {
                println!("=== {} ===\n  构建失败: {e}\n", case.name);
                continue;
            }
        };
        let build_ms = build_started.elapsed().as_millis();

        let started = Instant::now();
        let results = match ocr.predict(vec![img.clone()]) {
            Ok(r) => r,
            Err(e) => {
                println!("=== {} ===\n  推理失败: {e}\n", case.name);
                continue;
            }
        };
        let infer_ms = started.elapsed().as_millis();
        let text: String = results[0]
            .text_regions
            .iter()
            .filter_map(|r| r.text.as_deref())
            .collect::<Vec<_>>()
            .join("\n");

        println!("=== {} ===", case.name);
        println!("  构建 {build_ms}ms · 推理 {infer_ms}ms · 共 {} 字 · {} 个文本块", text.chars().count(), results[0].text_regions.len());
        for (full, partial) in PROBES {
            let status = if text.contains(full) {
                "✅ 完整"
            } else if text.contains(partial) {
                "❌ 仍掉字"
            } else {
                "⚠️ 未检出"
            };
            println!("  [{status}] {full}");
        }
        println!();
    }
    Ok(())
}
