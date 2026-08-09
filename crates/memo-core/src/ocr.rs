use anyhow::Result;

use crate::capture::Frame;

/// 识别出的一行文本及其归一化坐标（0..1）。
pub struct OcrLine {
    pub text: String,
    pub confidence: f32,
    pub bbox: [f32; 4],
}

/// OCR 引擎抽象（调研结论：可插拔，默认 RapidOCR/PP-OCRv5 via ort，
/// 系统引擎作为低功耗备选）：
/// - rapid：RapidOCR ONNX，中文最优、双平台一致
/// - macOS：Vision（VNRecognizeTextRequest）
/// - Windows：Windows.Media.Ocr
pub trait OcrEngine: Send {
    fn recognize(&mut self, frame: &Frame) -> Result<Vec<OcrLine>>;
}
