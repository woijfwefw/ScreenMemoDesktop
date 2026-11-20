//! capture / screenPermissionGranted / requestPermission。归属 M-capture。
//!
//! C#（ScreenMemoNative.cs ScreenPermissionGranted / Capture），逐项照抄：
//! - 权限：OpenInputDesktop(0, false, DESKTOP_READOBJECTS)，打不开（UAC 安全桌面、锁屏）是 false；requestPermission 同一个调用。
//! - 范围：只截主显示器 `Screen.PrimaryScreen.Bounds`（WinForms：EnumDisplayMonitors 里第一个带 MONITORINFOF_PRIMARY 的
//!   rcMonitor；一个显示器都枚举不到时退回虚拟屏；进程启动后第一次用到时 SM_CMONITORS 为 0 则一直用虚拟屏）。
//!   坐标是本进程（SetProcessDPIAware，system-aware）看到的像素，和 C# 相同 → 像素逐位相同。
//!   有意的偏差：WinForms 把 Screen.AllScreens 缓存在静态字段里，靠 SystemEvents 的 DisplaySettingsChanging 失效；
//!   那个隐藏窗口建在第一次截图的主线程上，而主线程平时阻塞在读 stdin、不抽消息，要等下一次 showIndicator /
//!   hideIndicator（Control.Invoke 的等待会抽消息）才失效——在那之前改了分辨率 / 主屏，C# 还按旧矩形截（裁掉或补黑）。
//!   这里每次截图都重新枚举，显示设置一变就按新的主屏截。显示设置不变时两边完全相同。
//! - 取像素：`Graphics.CopyFromScreen(SourceCopy)` 即 GetDC(NULL) → BitBlt(SRCCOPY)，不带 CAPTUREBLT、不画鼠标；
//!   GDI+ 把 32 位 DIB 存成 Format32bppArgb 时 alpha 一律 255。这里 BitBlt 到自顶向下的 32 位 DIB section，原地换成 RGBA。
//! - PNG：RGBA 8 位、不隔行，附加块和 GDI+ 一样且顺序相同：sRGB(Perceptual)、gAMA(45455)、pHYs(位图 DPI，即屏幕
//!   LOGPIXELSX/Y，换算成每米像素数)。压缩用 png crate 的 Fast 档（fdeflate）：无损，CPU 约为 GDI+ 的 1/3，
//!   复杂画面体积和 GDI+ 相当、简单画面大一些（引擎拿到后反正会重新编码，只多一点管道传输）。
//! - 输出 `{bytes: PNG 的 base64, width, height}`（键的顺序照此）。
//! - 错误文案（C# 回的是 GetBaseException().Message）：
//!   - 不能截屏："The input desktop is not accessible for screen capture."；没有主屏："No primary display is available."
//!   - 宽或高 ≤ 0（new Bitmap 抛 ArgumentException）："Parameter is not valid."
//!   - 位图 / DC 分配失败（GDI+ Status.OutOfMemory）："Out of memory."；PNG 编码失败（ExternalException）：
//!     "A generic error occurred in GDI+."——这三条是 System.Drawing 的资源字符串，C# 随 .NET 语言包本地化，这里固定英文原文
//!     （和 protocol.rs 对框架消息的处理一致）。
//!   - BitBlt 失败（RDP 断开、切换会话的瞬间）：`new Win32Exception()`，消息是 FormatMessage(GetLastError())、去掉末尾的
//!     空白和 '.'——系统语言的文本，和 C# 逐字相同（见 [`win32_exception_message`]）。
use crate::protocol::Reply;
use base64::Engine as _;
use std::ptr::null_mut;
use std::sync::OnceLock;
use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::{GetLastError, SetLastError, ERROR_INSUFFICIENT_BUFFER, LPARAM, RECT, WIN32_ERROR};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC, GetDeviceCaps, GetMonitorInfoW,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HMONITOR, LOGPIXELSX, LOGPIXELSY,
    MONITORINFO, SRCCOPY,
};
use windows::Win32::System::Diagnostics::Debug::{
    FormatMessageW, FORMAT_MESSAGE_ARGUMENT_ARRAY, FORMAT_MESSAGE_FROM_SYSTEM, FORMAT_MESSAGE_IGNORE_INSERTS,
};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, MONITORINFOF_PRIMARY, SM_CMONITORS, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

const NOT_ACCESSIBLE: &str = "The input desktop is not accessible for screen capture.";
const NO_PRIMARY: &str = "No primary display is available.";
const INVALID_PARAMETER: &str = "Parameter is not valid.";
const OUT_OF_MEMORY: &str = "Out of memory.";
const GENERIC_ERROR: &str = "A generic error occurred in GDI+.";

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
        return Err(NOT_ACCESSIBLE.into());
    }
    let bounds = primary_screen_bounds().ok_or(NO_PRIMARY)?;
    let width = bounds.right - bounds.left;
    let height = bounds.bottom - bounds.top;
    if width <= 0 || height <= 0 {
        return Err(INVALID_PARAMETER.into());
    }
    let mut frame = Frame::grab(bounds.left, bounds.top, width, height)?;
    let png = encode(frame.rgba(), width as u32, height as u32)?;
    drop(frame);
    let mut text = String::with_capacity(png.len().div_ceil(3) * 4 + 64);
    text.push_str("{\"bytes\":\"");
    base64::engine::general_purpose::STANDARD.encode_string(&png, &mut text);
    drop(png);
    text.push_str(&format!("\",\"width\":{width},\"height\":{height}}}"));
    Ok(Reply::RawJson(text))
}

/// WinForms `Screen.PrimaryScreen.Bounds`。
fn primary_screen_bounds() -> Option<RECT> {
    // Screen 类的静态字段 multiMonitorSupport：类第一次用到时取一次
    static MULTI_MONITOR: OnceLock<bool> = OnceLock::new();
    if !*MULTI_MONITOR.get_or_init(|| unsafe { GetSystemMetrics(SM_CMONITORS) } != 0) {
        // new Screen(PRIMARY_MONITOR)：SystemInformation.VirtualScreen
        return Some(virtual_screen());
    }
    let monitors = enum_monitors();
    if monitors.is_empty() {
        return Some(virtual_screen());
    }
    for monitor in monitors {
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        // WinForms 不看返回值：失败时 info 是全零（不是主屏）
        let _ = unsafe { GetMonitorInfoW(monitor, &mut info) };
        if info.dwFlags & MONITORINFOF_PRIMARY != 0 {
            return Some(info.rcMonitor);
        }
    }
    None
}

fn enum_monitors() -> Vec<HMONITOR> {
    unsafe extern "system" fn collect(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let monitors = unsafe { &mut *(data.0 as *mut Vec<HMONITOR>) };
        monitors.push(monitor);
        BOOL(1)
    }
    let mut monitors: Vec<HMONITOR> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(collect), LPARAM(&mut monitors as *mut Vec<HMONITOR> as isize));
    }
    monitors
}

/// SystemInformation.VirtualScreen：有多显示器支持时是 SM_*VIRTUALSCREEN，否则是 (0, 0, SM_CXSCREEN, SM_CYSCREEN)。
fn virtual_screen() -> RECT {
    unsafe {
        if GetSystemMetrics(SM_CMONITORS) != 0 {
            let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
            RECT { left, top, right: left + GetSystemMetrics(SM_CXVIRTUALSCREEN), bottom: top + GetSystemMetrics(SM_CYVIRTUALSCREEN) }
        } else {
            RECT { left: 0, top: 0, right: GetSystemMetrics(SM_CXSCREEN), bottom: GetSystemMetrics(SM_CYSCREEN) }
        }
    }
}

/// 一帧截图：自顶向下的 32 位 DIB section，析构时释放。
struct Frame {
    bitmap: HBITMAP,
    bits: *mut u32,
    pixels: usize,
}

impl Frame {
    fn grab(left: i32, top: i32, width: i32, height: i32) -> Result<Frame, String> {
        unsafe {
            // C# 的 DeviceContext.FromHwnd(IntPtr.Zero)：GetDC(NULL) 失败也不报错，交给下面的 BitBlt 失败
            let screen = GetDC(None);
            let memory = CreateCompatibleDC(Some(screen));
            if memory.is_invalid() {
                ReleaseDC(None, screen);
                return Err(OUT_OF_MEMORY.into());
            }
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
            let result = match CreateDIBSection(Some(memory), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) if !bits.is_null() => {
                    let frame = Frame { bitmap, bits: bits as *mut u32, pixels: width as usize * height as usize };
                    let previous = SelectObject(memory, bitmap.into());
                    // P/Invoke 的 SetLastError=true 在调用前清零：BitBlt 失败却没设错误码时 C# 报的是 0 的文案
                    SetLastError(WIN32_ERROR(0));
                    let copied = BitBlt(memory, 0, 0, width, height, Some(screen), left, top, SRCCOPY);
                    let error = GetLastError().0;
                    SelectObject(memory, previous);
                    match copied {
                        Ok(()) => Ok(frame),
                        Err(_) => Err(win32_exception_message(error)),
                    }
                }
                Ok(bitmap) => {
                    let _ = DeleteObject(bitmap.into());
                    Err(OUT_OF_MEMORY.into())
                }
                Err(_) => Err(OUT_OF_MEMORY.into()),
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

/// GDI+ 新建位图的 DPI：GDI+ 启动时屏幕 DC 的 LOGPIXELSX / LOGPIXELSY（system-aware 进程里就是系统 DPI，整个会话不变）。
fn bitmap_dpi() -> (i32, i32) {
    static DPI: OnceLock<(i32, i32)> = OnceLock::new();
    *DPI.get_or_init(|| unsafe {
        let screen = GetDC(None);
        let dpi = (GetDeviceCaps(Some(screen), LOGPIXELSX), GetDeviceCaps(Some(screen), LOGPIXELSY));
        ReleaseDC(None, screen);
        if dpi.0 > 0 && dpi.1 > 0 {
            dpi
        } else {
            (96, 96)
        }
    })
}

/// GDI+ 的 PNG 编码器把 DPI 换成 pHYs 的每米像素数：dpi / 0.0254 向下取整（C# 基线实测，72–480 dpi 逐个核对过：
/// 96 → 3779、120 → 4724，四舍五入会有 203 个对不上）。
fn pixels_per_meter(dpi: i32) -> u32 {
    (f64::from(dpi) / 0.0254).floor() as u32
}

fn encode(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let (dpi_x, dpi_y) = bitmap_dpi();
    encode_png(rgba, width, height, pixels_per_meter(dpi_x), pixels_per_meter(dpi_y)).map_err(|_| GENERIC_ERROR.to_string())
}

fn encode_png(rgba: &[u8], width: u32, height: u32, ppm_x: u32, ppm_y: u32) -> Result<Vec<u8>, png::EncodingError> {
    let mut output = Vec::with_capacity(rgba.len() / 4);
    {
        let mut encoder = png::Encoder::new(&mut output, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        // GDI+：sRGB(Perceptual) 之后跟 gAMA(1/2.2)
        encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
        encoder.set_source_gamma(png::ScaledFloat::from_scaled(45455));
        // Fast（fdeflate）：CPU 约为 C# 的 1/3，照样无损
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header()?;
        // pHYs 放在 gAMA 之后（png crate 自己写会排在 sRGB 前面，GDI+ 排在后面）
        let mut phys = [0u8; 9];
        phys[0..4].copy_from_slice(&ppm_x.to_be_bytes());
        phys[4..8].copy_from_slice(&ppm_y.to_be_bytes());
        phys[8] = 1; // 单位：米
        writer.write_chunk(png::chunk::pHYs, &phys)?;
        writer.write_image_data(rgba)?;
        writer.finish()?;
    }
    Ok(output)
}

/// .NET Framework 的 Win32Exception(error).Message（Win32Exception.GetErrorMessage / TryGetErrorMessage）：
/// FormatMessage(IGNORE_INSERTS | FROM_SYSTEM | ARGUMENT_ARRAY, 语言 0)，缓冲区 256 字符起、不够就 ×4 直到 64K；
/// 去掉末尾所有 ≤ 0x20 的字符和 '.'；找不到消息时是 "Unknown error (0x十六进制小写)"。
fn win32_exception_message(error: u32) -> String {
    let mut capacity = 256usize;
    loop {
        let mut buffer = vec![0u16; capacity + 1];
        let length = unsafe {
            FormatMessageW(
                FORMAT_MESSAGE_IGNORE_INSERTS | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_ARGUMENT_ARRAY,
                None,
                error,
                0,
                PWSTR(buffer.as_mut_ptr()),
                (capacity + 1) as u32,
                None,
            )
        } as usize;
        if length != 0 {
            let mut units = &buffer[..length.min(buffer.len())];
            if let Some(end) = units.iter().position(|&unit| unit == 0) {
                units = &units[..end];
            }
            while let Some(&last) = units.last() {
                if last > 32 && last != u16::from(b'.') {
                    break;
                }
                units = &units[..units.len() - 1];
            }
            return String::from_utf16_lossy(units);
        }
        if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
            break;
        }
        capacity *= 4;
        if capacity >= 65 * 1024 {
            break;
        }
    }
    format!("Unknown error (0x{error:x})")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_carries_gdiplus_chunks_in_gdiplus_order() {
        // 2×1：红、半透明蓝（alpha 原样保存，截图里恒为 255）
        let rgba = [255u8, 0, 0, 255, 0, 0, 255, 128];
        let png = encode_png(&rgba, 2, 1, 4724, 4724).unwrap();
        let mut chunks = Vec::new();
        let mut offset = 8;
        while offset < png.len() {
            let length = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind = std::str::from_utf8(&png[offset + 4..offset + 8]).unwrap().to_string();
            let data = png[offset + 8..offset + 8 + length].to_vec();
            chunks.push((kind, data));
            offset += 12 + length;
        }
        let kinds: Vec<&str> = chunks.iter().map(|(kind, _)| kind.as_str()).filter(|kind| *kind != "IDAT").collect();
        assert_eq!(kinds, ["IHDR", "sRGB", "gAMA", "pHYs", "IEND"]);
        assert_eq!(chunks[0].1[8..13], [8, 6, 0, 0, 0]); // 8 位 RGBA、不隔行
        assert_eq!(chunks[1].1, [0]); // Perceptual
        assert_eq!(chunks[2].1, 45455u32.to_be_bytes());
        assert_eq!(chunks[3].1, [0, 0, 0x12, 0x74, 0, 0, 0x12, 0x74, 1]);
        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        assert_eq!(pixels, rgba);
    }

    #[test]
    fn dpi_to_pixels_per_meter_matches_gdiplus() {
        // C# 基线：Bitmap.SetResolution(dpi, dpi) 后存 PNG 读出的 pHYs
        assert_eq!(pixels_per_meter(72), 2834);
        assert_eq!(pixels_per_meter(96), 3779);
        assert_eq!(pixels_per_meter(120), 4724);
        assert_eq!(pixels_per_meter(144), 5669);
        assert_eq!(pixels_per_meter(192), 7559);
        assert_eq!(pixels_per_meter(240), 9448);
    }

    #[test]
    fn win32_messages_follow_dotnet_trimming() {
        // 系统语言的文本，末尾的 '.'、空白、换行都去掉；中文的 '。' 保留
        for code in [0u32, 5, 6, 8] {
            let message = win32_exception_message(code);
            assert!(!message.is_empty());
            assert!(!message.ends_with('.') && !message.ends_with(char::is_whitespace), "{message:?}");
        }
        assert_eq!(win32_exception_message(0xDEAD_BEEF), "Unknown error (0xdeadbeef)");
    }

    /// 全量对照（text.rs 的 parity 测试用的同一份 C# 数据）：`P dpi x y unit` 是 GDI+ 存 PNG 的 pHYs，
    /// `W code 消息` 是 new Win32Exception(code).Message。
    #[test]
    #[ignore]
    fn parity_with_dotnet_dump() {
        let path = std::env::var("SCREENMEMO_TEXT_PARITY").expect("SCREENMEMO_TEXT_PARITY");
        let data = std::fs::read_to_string(path).expect("read dump");
        let (mut checked, mut failures) = (0, Vec::new());
        for line in data.lines() {
            let fields: Vec<&str> = line.split('\t').collect();
            match fields[0] {
                "P" => {
                    let dpi: i32 = fields[1].parse().unwrap();
                    let expected: u32 = fields[2].parse().unwrap();
                    if pixels_per_meter(dpi) != expected {
                        failures.push(format!("dpi {dpi}: gdi+ {expected} rust {}", pixels_per_meter(dpi)));
                    }
                }
                "D" => {
                    // C# 数据是在 SetProcessDPIAware 之后生成的；本测试进程也先 system-aware
                    let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::SetProcessDPIAware() };
                    let expected: u32 = fields[3].parse().unwrap();
                    let actual = pixels_per_meter(bitmap_dpi().0);
                    if actual != expected {
                        failures.push(format!("default dpi: gdi+ {expected} rust {actual}"));
                    }
                }
                "W" => {
                    let code = u32::from_str_radix(fields[1], 16).unwrap();
                    let units: Vec<u16> =
                        fields[2].split(',').filter(|part| !part.is_empty()).map(|part| u16::from_str_radix(part, 16).unwrap()).collect();
                    let expected = String::from_utf16(&units).unwrap();
                    let actual = win32_exception_message(code);
                    if actual != expected {
                        failures.push(format!("win32 {code:x}: dotnet {expected:?} rust {actual:?}"));
                    }
                }
                _ => continue,
            }
            checked += 1;
        }
        eprintln!("checked {checked}, failures {}", failures.len());
        for failure in &failures {
            eprintln!("{failure}");
        }
        assert!(failures.is_empty());
        assert!(checked > 0);
    }

    #[test]
    fn primary_screen_is_at_origin() {
        // 主显示器的 rcMonitor 左上角恒为 (0, 0)
        if let Some(bounds) = primary_screen_bounds() {
            assert_eq!((bounds.left, bounds.top), (0, 0));
            assert!(bounds.right > 0 && bounds.bottom > 0);
        }
    }
}
