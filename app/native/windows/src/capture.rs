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
//! - raw 模式（C# 没有，录制引擎用）：请求带 `args.raw = {"path": 绝对路径}` 时不编 PNG，把像素原样写进这个文件，
//!   回 `{"format":"rgba","path":原样,"width","height","stride","ppmX","ppmY"}`（没有 bytes），见 [`RawTarget`]。
//!   像素就是 PNG 模式里交给编码器的同一份：自顶向下、每像素 R G B A、alpha 一律 255、stride = width × 4、行间无填充。
//!   为什么写 RGBA 而不是 DIB 原生的 BGRA：引擎要交给 sharp，sharp 的 raw 输入只认 RGB(A) 顺序，B / R 总得有人换。
//!   助手里这一遍是现成的（PNG 模式本来就在原地换，1080p 约 1–2 ms）；换到引擎里要么 JS 再扫一遍 8 MB（实测约 2.6 ms），
//!   要么 sharp 用 recomb 换通道（实测每次多约 22 ms，去重和存帧各一次）。所以由助手换，引擎原样用。
//!   ppmX / ppmY 是 PNG 模式写进 pHYs 的每米像素数（位图 DPI 按 GDI+ 的规则换算好的）：引擎存 PNG 格式时要用它补 pHYs，存出来的文件才和 PNG 模式逐字节相同
//!   （webp / jpeg 不写 DPI，raw 与 PNG 输入编出来本来就逐字节相同）。
//!   写文件的细节见 [`write_raw_file`]：新建或覆盖写、写完才回响应，引擎收到响应时文件已经完整。引擎读完立即删掉文件
//!   （desktop/shared/native.ts 的 readRawCapture），所以平时每帧都是新建。
//!   为什么用临时文件而不是共享内存（CreateFileMapping）：文件这条路 Windows / macOS 一样做、出错好查，开销是助手写约 2.5–3 ms、
//!   引擎读加删约 1.5–2.5 ms（1080p）。但文件不能一直留着每帧覆盖：缓存管理器的延迟写回 1–5 s 内就会把脏页写回物理盘，
//!   FILE_ATTRIBUTE_TEMPORARY 挡不住（实测几乎每帧整帧 7–8 MB 落盘，默认 5 s 一帧约 6 GB/小时）；读完就删，脏页随文件丢弃，
//!   物理写入降到噪声水平，代价每帧约 0.5–0.9 ms。这样文件方案的 CPU 和磁盘写入都已经可以忽略（相对省下的 PNG 编解码），
//!   共享内存再省的那 1–3 ms 不值得多一套映射的生命周期管理和 macOS 的另一套实现。
//! - 错误文案（C# 回的是 GetBaseException().Message）：
//!   - 不能截屏："The input desktop is not accessible for screen capture."；没有主屏："No primary display is available."
//!   - 宽或高 ≤ 0（new Bitmap 抛 ArgumentException）："Parameter is not valid."
//!   - 位图 / DC 分配失败（GDI+ Status.OutOfMemory）："Out of memory."；PNG 编码失败（ExternalException）：
//!     "A generic error occurred in GDI+."——这三条是 System.Drawing 的资源字符串，C# 随 .NET 语言包本地化，这里固定英文原文
//!     （和 protocol.rs 对框架消息的处理一致）。
//!   - BitBlt 失败（RDP 断开、切换会话的瞬间）：`new Win32Exception()`，消息是 FormatMessage(GetLastError())、去掉末尾的
//!     空白和 '.'——系统语言的文本，和 C# 逐字相同（见 [`win32_exception_message`]）。
use crate::protocol::{write_string, Args, Reply};
use base64::Engine as _;
use serde_json::Value;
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

/// 主屏整屏截图。不带 raw 时结果是拼好的 `{"bytes":…,"width":…,"height":…}`（base64 和数字都不需要转义），和 C# 相同；
/// 带 raw（[`RawTarget::from_args`] 认出来的）时把原始像素写进文件，见 [`raw_reply`]。
pub fn capture(args: &Args) -> Result<Reply, String> {
    // 先校验参数：路径不合格时不截屏，直接回错
    let raw = RawTarget::from_args(args)?;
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
    if let Some(target) = raw {
        let (dpi_x, dpi_y) = bitmap_dpi();
        return raw_reply(frame.rgba(), &target, width, height, (pixels_per_meter(dpi_x), pixels_per_meter(dpi_y))).map(Reply::RawJson);
    }
    let png = encode(frame.rgba(), width as u32, height as u32)?;
    drop(frame);
    Ok(Reply::RawJson(png_reply(&png, width, height)))
}

fn png_reply(png: &[u8], width: i32, height: i32) -> String {
    let mut text = String::with_capacity(png.len().div_ceil(3) * 4 + 64);
    text.push_str("{\"bytes\":\"");
    base64::engine::general_purpose::STANDARD.encode_string(png, &mut text);
    text.push_str(&format!("\",\"width\":{width},\"height\":{height}}}"));
    text
}

/// raw 模式：截到的像素（和 PNG 模式编码前同一份、同样换好的 RGBA）原样写进 `target`，
/// 回 `{"format":"rgba","path","width","height","stride","ppmX","ppmY"}`（ppm 是 PNG 模式会写进 pHYs 的值）。
/// 只给测试用的 `alsoPng`：同一份像素再编一张 PNG 放进 `bytes`，用来证明两条路径的像素和引擎最终存下的文件逐位相同——
/// 同一时刻对屏幕截两次做不到。
fn raw_reply(pixels: &[u8], target: &RawTarget, width: i32, height: i32, (ppm_x, ppm_y): (u32, u32)) -> Result<String, String> {
    let stride = width as usize * 4;
    write_raw_file(&target.path, pixels).map_err(|error| format!("Unable to write the raw frame: {error}"))?;
    let mut text = String::with_capacity(160 + target.path.len());
    text.push_str("{\"format\":\"rgba\",\"path\":");
    write_string(&mut text, &target.path);
    text.push_str(&format!(",\"width\":{width},\"height\":{height},\"stride\":{stride},\"ppmX\":{ppm_x},\"ppmY\":{ppm_y}"));
    if target.also_png {
        let png = encode_png(pixels, width as u32, height as u32, ppm_x, ppm_y).map_err(|_| GENERIC_ERROR.to_string())?;
        text.push_str(",\"bytes\":\"");
        base64::engine::general_purpose::STANDARD.encode_string(&png, &mut text);
        text.push('"');
    }
    text.push('}');
    Ok(text)
}

/// 请求里的 `raw` 参数：`{"path": 绝对路径, "alsoPng"?: true}`（alsoPng 只给测试用）。
///
/// 路径校验（助手只写引擎给的这一个文件，但不能被一个坏参数骗去覆盖别的东西）：
/// - 必须是本地盘的绝对路径 `X:\…`（`/` 也认作分隔符）；拒绝 UNC（`\\server\share`）、设备路径（`\\?\`、`\\.\`）、
///   盘符相对路径（`C:foo`）、根相对路径（`\foo`）、相对路径；
/// - 不能有 `.` / `..` 段（防止跳出引擎的临时目录），不能有 NUL、冒号（备用数据流 `file:stream`）、`*?"<>|` 和控制字符；
/// - 文件名必须以 `.raw` 结尾（引擎只用 `<数据目录>/tmp/capture/frame.raw`；挡住覆盖 exe / dll / 配置文件之类的误用）；
/// - 写的时候不跟随重解析点（目标是符号链接 / 联接时拒绝），见 [`write_raw_file`]。
pub struct RawTarget {
    pub path: String,
    pub also_png: bool,
}

impl RawTarget {
    /// 没有 raw（或者 raw 是 null）：None，走 PNG 模式。raw 不是对象、没有 path、path 不合格：报错。
    pub fn from_args(args: &Args) -> Result<Option<RawTarget>, String> {
        let raw = match args.get("raw") {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::Object(raw)) => raw,
            Some(_) => return Err(INVALID_RAW.into()),
        };
        let path = raw.get("path").and_then(Value::as_str).ok_or(INVALID_RAW)?;
        validate_raw_path(path)?;
        let also_png = raw.get("alsoPng").and_then(Value::as_bool).unwrap_or(false);
        Ok(Some(RawTarget { path: path.to_string(), also_png }))
    }
}

const INVALID_RAW: &str = "The raw capture target must be an object with an absolute path.";

fn validate_raw_path(path: &str) -> Result<(), String> {
    let invalid = |reason: &str| Err(format!("Invalid raw capture path ({reason})."));
    let bytes = path.as_bytes();
    if path.len() > 32_000 {
        return invalid("too long");
    }
    // X:\ 或 X:/
    if bytes.len() < 4 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || !matches!(bytes[2], b'\\' | b'/') {
        return invalid("not an absolute local path");
    }
    let rest = &path[3..];
    if rest.chars().any(|c| (c as u32) < 0x20 || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
        return invalid("forbidden character");
    }
    let segments: Vec<&str> = rest.split(['\\', '/']).collect();
    if segments.iter().any(|segment| segment.is_empty() || *segment == "." || *segment == "..") {
        return invalid("empty, '.' or '..' segment");
    }
    let name = segments.last().copied().unwrap_or("");
    // Windows 会去掉文件名末尾的点和空格（"a.raw." 实际是 "a.raw"，"a.exe " 实际是 "a.exe"）：先挡住，后缀判断才可靠
    if name.ends_with(['.', ' ']) {
        return invalid("trailing dot or space");
    }
    if !name.to_ascii_lowercase().ends_with(".raw") || name.len() <= 4 {
        return invalid("file name must end with .raw");
    }
    Ok(())
}

/// 写 raw 文件（不存在就新建，存在就覆盖）；写完（返回）后引擎才收到响应，所以引擎读到的一定是完整的一帧。
///
/// - 不落盘靠的是引擎读完立即删文件（见模块顶部），不是这里的属性：文件一直留着、每帧覆盖时，FILE_ATTRIBUTE_TEMPORARY
///   挡不住延迟写回（实测几乎每帧整帧落盘）。TEMPORARY 仍然设上：它让缓存管理器尽量晚写回，几毫秒后文件就被删掉，脏页直接丢弃；
///   引擎读的时候也直接命中缓存。
///   不用 FILE_FLAG_DELETE_ON_CLOSE：助手关掉句柄文件就没了，引擎读不到。
/// - FILE_FLAG_OPEN_REPARSE_POINT：目标是符号链接 / 联接时打开的是链接本身而不是它指向的文件；之后发现是重解析点就拒绝
///   （不跟随链接去覆盖别处的文件）。
/// - 共享模式允许读 / 删：引擎读上一帧、退出时删目录都不会被这次打开挡住。
fn write_raw_file(path: &str, pixels: &[u8]) -> std::io::Result<()> {
    use std::fs::OpenOptions;
    use std::io::Write as _;
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TEMPORARY, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
    };
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_DELETE).0)
        .attributes(FILE_ATTRIBUTE_TEMPORARY.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    let metadata = file.metadata()?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 || !metadata.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "the target is not a regular file"));
    }
    // 先写再截断（而不是打开时就截断）：平时文件是新建的，截断不起作用；文件还在（引擎没来得及删、旧引擎不删）时
    // 同一分辨率原地覆盖，不用先缩成 0 再长回 8 MB
    file.write_all(pixels)?;
    file.set_len(pixels.len() as u64)?;
    Ok(())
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

    /// 原地把 BGRX 换成 RGBA（alpha 255），返回字节切片交给 PNG 编码器（或原样写进 raw 文件），不再另拷一份。
    /// 只能调一次（第二次会把 R / B 换回去）。
    fn rgba(&mut self) -> &[u8] {
        unsafe {
            bgrx_to_rgba(std::slice::from_raw_parts_mut(self.bits, self.pixels));
            std::slice::from_raw_parts(self.bits as *const u8, self.pixels * 4)
        }
    }
}

/// 32 位 DIB 的像素（按 u32 读是 0xXXRRGGBB，内存里 B G R X）原地换成内存里 R G B A、alpha 255。
fn bgrx_to_rgba(words: &mut [u32]) {
    for pixel in words.iter_mut() {
        let value = *pixel;
        *pixel = 0xFF00_0000 | (value & 0x0000_FF00) | ((value >> 16) & 0xFF) | ((value & 0xFF) << 16);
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

    fn raw_args(raw: Value) -> Args {
        let mut args = Args::new();
        args.insert("raw".into(), raw);
        args
    }

    #[test]
    fn raw_target_absent_or_null_means_png_mode() {
        assert!(RawTarget::from_args(&Args::new()).unwrap().is_none());
        assert!(RawTarget::from_args(&raw_args(Value::Null)).unwrap().is_none());
    }

    #[test]
    fn raw_target_accepts_absolute_local_raw_files() {
        for path in
            [r"C:\Users\me\AppData\Roaming\ScreenMemoDesktop\tmp\capture\frame-0.raw", "D:/data/tmp/capture/frame-1.RAW", r"c:\a.raw"]
        {
            let target = RawTarget::from_args(&raw_args(serde_json::json!({ "path": path }))).unwrap().unwrap();
            assert_eq!(target.path, path);
            assert!(!target.also_png);
        }
        let target = RawTarget::from_args(&raw_args(serde_json::json!({ "path": r"C:\t\f.raw", "alsoPng": true }))).unwrap().unwrap();
        assert!(target.also_png);
    }

    #[test]
    fn raw_target_rejects_dangerous_paths() {
        for path in [
            "frame.raw",
            r"capture\frame.raw",
            r"\frame.raw",
            "C:frame.raw",
            r"\\server\share\frame.raw",
            r"\\?\C:\frame.raw",
            r"\\.\PhysicalDrive0",
            r"C:\tmp\..\Windows\frame.raw",
            r"C:\tmp\.\frame.raw",
            r"C:\tmp\\frame.raw",
            r"C:\tmp\frame.raw:stream",
            r"C:\tmp\frame.raw.",
            r"C:\tmp\frame.raw ",
            r"C:\tmp\frame.exe",
            r"C:\Windows\System32\drivers\etc\hosts",
            r"C:\tmp\.raw",
            r"C:\tmp\fr*me.raw",
            "C:\\tmp\\fr\u{1}me.raw",
            r"C:\tmp\",
            "",
        ] {
            assert!(RawTarget::from_args(&raw_args(serde_json::json!({ "path": path }))).is_err(), "{path:?} should be rejected");
        }
        // raw 不是对象 / 没有 path / path 不是字符串
        for raw in [serde_json::json!(true), serde_json::json!(r"C:\a.raw"), serde_json::json!({}), serde_json::json!({ "path": 1 })] {
            assert_eq!(RawTarget::from_args(&raw_args(raw)).err().as_deref(), Some(INVALID_RAW));
        }
    }

    fn scratch_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("screenmemo-native-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn raw_file_is_overwritten_in_place_and_marked_temporary() {
        use std::os::windows::fs::MetadataExt as _;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY;
        let dir = scratch_dir("overwrite");
        let path = dir.join("frame-0.raw");
        let path = path.to_str().unwrap();
        write_raw_file(path, &[1u8; 64]).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [1u8; 64]);
        assert_ne!(std::fs::metadata(path).unwrap().file_attributes() & FILE_ATTRIBUTE_TEMPORARY.0, 0);
        // 同样大小：原地覆盖
        write_raw_file(path, &[2u8; 64]).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [2u8; 64]);
        // 变小（分辨率变了）：截断到新长度，不留旧帧的尾巴
        write_raw_file(path, &[3u8; 16]).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [3u8; 16]);
        // 变大
        write_raw_file(path, &[4u8; 128]).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [4u8; 128]);
        // 引擎正开着读上一帧（共享读写删）时照样能写
        let reader = std::fs::File::open(path).unwrap();
        write_raw_file(path, &[5u8; 128]).unwrap();
        drop(reader);
        assert_eq!(std::fs::read(path).unwrap(), [5u8; 128]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn raw_file_is_recreated_as_temporary_after_the_engine_deletes_it() {
        // 引擎每帧读完就删（不让文件一直留着被延迟写回到磁盘）：下一帧助手重新建，照样带 TEMPORARY、内容完整
        use std::os::windows::fs::MetadataExt as _;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY;
        let dir = scratch_dir("recreate");
        let path = dir.join("frame.raw");
        let path = path.to_str().unwrap();
        for frame in 0..4u8 {
            write_raw_file(path, &[frame; 256]).unwrap();
            assert_ne!(std::fs::metadata(path).unwrap().file_attributes() & FILE_ATTRIBUTE_TEMPORARY.0, 0);
            assert_eq!(std::fs::read(path).unwrap(), [frame; 256]);
            std::fs::remove_file(path).unwrap();
            assert!(!std::path::Path::new(path).exists());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn raw_file_refuses_to_follow_a_symlink_or_write_a_directory() {
        let dir = scratch_dir("reparse");
        let victim = dir.join("victim.txt");
        std::fs::write(&victim, b"keep me").unwrap();
        let link = dir.join("frame-0.raw");
        // 建符号链接要开发者模式或管理员权限；建不了就只测目录
        if std::os::windows::fs::symlink_file(&victim, &link).is_ok() {
            assert!(write_raw_file(link.to_str().unwrap(), &[9u8; 8]).is_err());
            assert_eq!(std::fs::read(&victim).unwrap(), b"keep me");
        }
        let folder = dir.join("folder.raw");
        std::fs::create_dir(&folder).unwrap();
        assert!(write_raw_file(folder.to_str().unwrap(), &[9u8; 8]).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 同一份 DIB 像素：raw 文件的字节 = PNG 模式那张 PNG 解码出的像素（逐位），响应的字段和 alsoPng 的 PNG 也对。
    #[test]
    fn raw_file_and_png_carry_the_same_pixels() {
        let (width, height) = (37i32, 11i32);
        // 32 位 DIB 的样子：0xXXRRGGBB，X（BitBlt 写的保留字节）随便填，换完必须是 255
        let mut words: Vec<u32> =
            (0..(width * height) as u32).map(|index| index.wrapping_mul(2_654_435_761) & 0x00FF_FFFF | (index % 3) << 24).collect();
        let original = words.clone();
        bgrx_to_rgba(&mut words);
        let pixels: Vec<u8> = words.iter().flat_map(|word| word.to_ne_bytes()).collect();
        for (index, word) in original.iter().enumerate() {
            let [b, g, r, _] = word.to_le_bytes();
            assert_eq!(pixels[index * 4..index * 4 + 4], [r, g, b, 255]);
        }
        let dir = scratch_dir("pixels");
        let path = dir.join("frame-0.raw").to_str().unwrap().to_string();
        let target = RawTarget { path: path.clone(), also_png: true };
        let reply = raw_reply(&pixels, &target, width, height, (4724, 3779)).unwrap();
        let parsed: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(parsed["format"], "rgba");
        assert_eq!(parsed["path"], path.as_str());
        assert_eq!((parsed["width"].as_i64(), parsed["height"].as_i64(), parsed["stride"].as_i64()), (Some(37), Some(11), Some(148)));
        assert_eq!((parsed["ppmX"].as_u64(), parsed["ppmY"].as_u64()), (Some(4724), Some(3779)));
        let file = std::fs::read(&path).unwrap();
        assert_eq!(file, pixels);
        // alsoPng 的 PNG 就是 PNG 模式那张（同一个编码函数、同样的 pHYs），解出来与 raw 文件逐位相同
        let png = base64::engine::general_purpose::STANDARD.decode(parsed["bytes"].as_str().unwrap()).unwrap();
        assert_eq!(png, encode_png(&pixels, width as u32, height as u32, 4724, 3779).unwrap());
        let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut decoded = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut decoded).unwrap();
        assert_eq!(decoded, file);
        // 不带 alsoPng 时没有 bytes；路径里需要转义的字符照 C# 的规则转义
        let plain = raw_reply(&pixels, &RawTarget { path: path.clone(), also_png: false }, width, height, (4724, 3779)).unwrap();
        assert!(!plain.contains("\"bytes\""));
        assert!(plain.contains(&path.replace('\\', "\\\\")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn raw_write_failure_is_a_raw_frame_error() {
        let dir = scratch_dir("fail");
        // 目标是目录：写不了，错误文案带 raw frame（引擎据此回退 PNG）
        let path = dir.join("folder.raw");
        std::fs::create_dir(&path).unwrap();
        let target = RawTarget { path: path.to_str().unwrap().to_string(), also_png: false };
        let error = raw_reply(&[0u8; 4], &target, 1, 1, (3779, 3779)).unwrap_err();
        assert!(error.starts_with("Unable to write the raw frame: "), "{error}");
        std::fs::remove_dir_all(&dir).unwrap();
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
