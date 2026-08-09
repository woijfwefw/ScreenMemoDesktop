use anyhow::Result;

/// 一帧原始截屏（RGBA），附带采集时的前台上下文。
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub app_id: Option<String>,
    pub window_title: Option<String>,
}

/// 屏幕采集抽象。平台实现：
/// - macOS：ScreenCaptureKit（screencapturekit-rs / xcap）
/// - Windows：Windows.Graphics.Capture（windows-capture crate）
pub trait ScreenCapturer: Send {
    /// 抓取主显示器当前帧。多显示器支持后续在此扩展。
    fn capture(&mut self) -> Result<Frame>;
}
