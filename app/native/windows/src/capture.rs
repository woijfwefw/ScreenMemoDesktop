//! capture / screenPermissionGranted / requestPermission。归属 M-capture。
//!
//! C#（ScreenMemoNative.cs ScreenPermissionGranted / Capture）：
//! - 权限：OpenInputDesktop(0, false, DESKTOP_READOBJECTS)，打不开（UAC 安全桌面、锁屏）是 false；requestPermission 同一个调用。
//! - 截图：只截主显示器（Screen.PrimaryScreen.Bounds，物理像素——进程已 SetProcessDPIAware），
//!   CopyFromScreen(SourceCopy) 即 BitBlt(SRCCOPY)，不带 CAPTUREBLT、不画鼠标；32 位 ARGB 位图存 PNG（RGBA 8 位、不透明）。
//! - 输出 `{bytes: PNG 的 base64, width, height}`（键的顺序照此）。
//! - 错误：不能截屏时 "The input desktop is not accessible for screen capture."；没有主屏 "No primary display is available."；
//!   其余是 GDI / GDI+ 异常原文（M-capture 核对文案）。
//!
//! PNG 只是无损的传输格式：编码器、压缩级别不同不影响像素（原型实测和 C# 逐像素一致）。
//!
//! 现在是原型实现（S0 从原型搬进来，去掉了测量用的 level 参数）。
use crate::protocol::Reply;
use base64::Engine as _;
use std::ptr::null_mut;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HBITMAP, SRCCOPY,
};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

/// 输入桌面可读（没锁屏、不在 UAC 安全桌面）才能截屏。
pub fn screen_permission_granted() -> bool {
    unsafe {
        match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) {
            Ok(desktop) => {
                let _ = CloseDesktop(desktop);
                true
            }
            Err(_) => false,
        }
    }
}

/// 主屏整屏截图，结果是拼好的 `{"bytes":…,"width":…,"height":…}`（base64 和数字都不需要转义）。
pub fn capture() -> Result<Reply, String> {
    if !screen_permission_granted() {
        return Err("The input desktop is not accessible for screen capture.".into());
    }
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    if width <= 0 || height <= 0 {
        return Err("No primary display is available.".into());
    }
    let mut frame = Frame::grab(width, height)?;
    let png = encode(frame.rgba(), width as u32, height as u32)?;
    drop(frame);
    let mut text = String::with_capacity(png.len().div_ceil(3) * 4 + 64);
    text.push_str("{\"bytes\":\"");
    base64::engine::general_purpose::STANDARD.encode_string(&png, &mut text);
    drop(png);
    text.push_str(&format!("\",\"width\":{width},\"height\":{height}}}"));
    Ok(Reply::RawJson(text))
}

/// 一帧截图：自顶向下的 32 位 DIB section，析构时释放。
struct Frame {
    bitmap: HBITMAP,
    bits: *mut u32,
    pixels: usize,
}

impl Frame {
    fn grab(width: i32, height: i32) -> Result<Frame, String> {
        unsafe {
            let screen = GetDC(None);
            if screen.is_invalid() {
                return Err("The screen device context is not available.".into());
            }
            let memory = CreateCompatibleDC(Some(screen));
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = null_mut();
            let result = match CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) => {
                    let frame = Frame { bitmap, bits: bits as *mut u32, pixels: width as usize * height as usize };
                    let previous = SelectObject(memory, bitmap.into());
                    let copied = BitBlt(memory, 0, 0, width, height, Some(screen), 0, 0, SRCCOPY);
                    SelectObject(memory, previous);
                    copied.map(|_| frame).map_err(|error| error.message())
                }
                Err(error) => Err(error.message()),
            };
            let _ = DeleteDC(memory);
            ReleaseDC(None, screen);
            result
        }
    }

    /// 原地把 BGRX 换成 RGBA（alpha 255），返回字节切片交给 PNG 编码器，不再另拷一份。
    fn rgba(&mut self) -> &[u8] {
        unsafe {
            let words = std::slice::from_raw_parts_mut(self.bits, self.pixels);
            for pixel in words.iter_mut() {
                let value = *pixel;
                *pixel = 0xFF00_0000 | (value & 0x0000_FF00) | ((value >> 16) & 0xFF) | ((value & 0xFF) << 16);
            }
            std::slice::from_raw_parts(self.bits as *const u8, self.pixels * 4)
        }
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.bitmap.into());
        }
    }
}

fn encode(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut output = Vec::with_capacity(rgba.len() / 4);
    {
        let mut encoder = png::Encoder::new(&mut output, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        // GDI+ 的 PNG 带 sRGB 块（Perceptual），照样写
        encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
        // Fast（fdeflate）：CPU 约为 C# 的 1/3，照样无损
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|error| error.to_string())?;
        writer.write_image_data(rgba).map_err(|error| error.to_string())?;
        writer.finish().map_err(|error| error.to_string())?;
    }
    Ok(output)
}
