//! 录制图标的图像：应用图标右下角叠一个白边红点；内嵌图标画不出来时就是一个居中的红点。归属 M-tray。
//!
//! 逐项照 C#（ScreenMemoNative.cs CreateRecordingIcon / DrawAppIcon / LoadAppIcon）走 GDI+ flat API，调用顺序、参数都和
//! System.Drawing 内部发出的一样，所以 HICON 的像素和 C# 逐位相同（同一台机器、同一个 gdiplus.dll）：
//! - 尺寸 SystemInformation.SmallIconSize = GetSystemMetrics(SM_CXSMICON / SM_CYSMICON)（进程 system DPI aware，随系统缩放变）。
//! - `new Bitmap(w, h, Format32bppArgb)` → GdipCreateBitmapFromScan0；`Graphics.FromImage` → GdipGetImageGraphicsContext；
//!   `Clear(Color.Transparent)` → GdipGraphicsClear(0x00FFFFFF)；AntiAlias / HighQualityBicubic / PixelOffsetMode.HighQuality。
//! - 应用图标：从内嵌的 icon.ico（[`APP_ICON_ICO`]，和 exe 图标同一个文件 app/build/icon.ico）挑帧——不小于目标尺寸里最小的，
//!   没有就取最大的；帧都是 PNG：`Image.FromStream` → GdipLoadImageFromStream + GdipImageForceValidation，
//!   `new Bitmap(image)` → 同尺寸 32bppARGB 位图上 Clear(Transparent) 再用默认设置 DrawImage 一遍（这一步会按预乘 alpha 舍入，
//!   必须照做才逐位一致），再 DrawImage(rect) 画满整个图标。
//! - 红点：直径 0.58w（没有应用图标时 0.8w 居中），白圈宽 max(1, w/16)，红 (232,17,35)；FillEllipse 宽高都减 0.5。浮点全用 f32，
//!   和 C# 的 float 运算顺序一致。
//! - `Bitmap.GetHicon` → GdipCreateHICONFromBitmap。
//! - 错误：GDI+ 状态码按 System.Drawing 的 StatusException 转成 .NET 异常的英文原文；DrawAppIcon 只接住 ArgumentException /
//!   IOException / ExternalException（画不出应用图标就退回居中红点），其余（OutOfMemory 等）照 C# 往上抛成 showIndicator 的错误。
//!
//! GDI+ 只在画图标时 GdiplusStartup、画完 GdiplusShutdown（GDI+ 按引用计数，和别的模块同时用也没关系）：
//! 图标一个进程通常只画一次，不让 GDI+ 的后台线程和缓存常驻。
use std::ptr::null_mut;
use windows::Win32::Graphics::GdiPlus::{
    GdipCreateBitmapFromScan0, GdipCreateHICONFromBitmap, GdipCreateSolidFill, GdipDeleteBrush, GdipDeleteGraphics, GdipDisposeImage,
    GdipDrawImageRectI, GdipFillEllipse, GdipGetImageGraphicsContext, GdipGetImageHeight, GdipGetImageWidth, GdipGraphicsClear,
    GdipImageForceValidation, GdipLoadImageFromStream, GdipSetInterpolationMode, GdipSetPixelOffsetMode, GdipSetSmoothingMode,
    GdiplusShutdown, GdiplusStartup, GdiplusStartupInput, GdiplusStartupOutput, GpBitmap, GpBrush, GpGraphics, GpImage, GpSolidFill,
    InterpolationModeHighQualityBicubic, PixelOffsetModeHighQuality, SmoothingModeAntiAlias, Status,
};
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, HICON, SM_CXSMICON, SM_CYSMICON};

/// 应用图标（.ico 原始字节）。路径相对于本文件：app/native/windows/src → app/build/icon.ico。
pub static APP_ICON_ICO: &[u8] = include_bytes!("../../../build/icon.ico");

/// PixelFormat32bppARGB（gdipluspixelformats.h 的宏：10 | 32 << 8 | Alpha | GDI | Canonical）。
const PIXEL_FORMAT_32BPP_ARGB: i32 = 0x0026_200A;
/// Color.Transparent（A=0，RGB 是白色）。
const TRANSPARENT: u32 = 0x00FF_FFFF;
/// Color.White。
const WHITE: u32 = 0xFFFF_FFFF;
/// Color.FromArgb(232, 17, 35)。
const RED: u32 = 0xFFE8_1123;
/// .NET 的 OutOfMemoryException 默认消息（MemoryStream 等托管分配失败时 C# 抛的就是它）。
const OUT_OF_MEMORY: &str = "Insufficient memory to continue the execution of the program.";

/// 画好的录制图标（调用方负责 DestroyIcon）。失败时是 C# 对应异常的消息。
pub fn recording_icon() -> Result<HICON, String> {
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) };
    render(APP_ICON_ICO, width, height).map_err(|error| error.message())
}

/// CreateRecordingIcon，尺寸和图标文件由参数给（测试用不同的尺寸、空图标文件验证）。
pub(crate) fn render(ico: &[u8], width: i32, height: i32) -> Result<HICON, Error> {
    let _session = Session::start()?;
    let bitmap = Image::bitmap(width, height)?;
    {
        let graphics = Graphics::from_image(&bitmap)?;
        check(unsafe { GdipGraphicsClear(graphics.0, TRANSPARENT) })?;
        check(unsafe { GdipSetSmoothingMode(graphics.0, SmoothingModeAntiAlias) })?;
        check(unsafe { GdipSetInterpolationMode(graphics.0, InterpolationModeHighQualityBicubic) })?;
        check(unsafe { GdipSetPixelOffsetMode(graphics.0, PixelOffsetModeHighQuality) })?;
        let drew_app = draw_app_icon(&graphics, ico, width, height)?;
        let (w, h) = (width as f32, height as f32);
        let diameter = if drew_app { w * 0.58 } else { w * 0.8 };
        let x = if drew_app { w - diameter } else { (w - diameter) / 2.0 };
        let y = if drew_app { h - diameter } else { (h - diameter) / 2.0 };
        let ring = 1f32.max(w / 16.0);
        graphics.fill_ellipse(WHITE, x, y, diameter - 0.5, diameter - 0.5)?;
        graphics.fill_ellipse(RED, x + ring, y + ring, diameter - 2.0 * ring - 0.5, diameter - 2.0 * ring - 0.5)?;
    }
    let mut icon = HICON::default();
    check(unsafe { GdipCreateHICONFromBitmap(bitmap.0 as *mut GpBitmap, &mut icon) })?;
    Ok(icon)
}

/// DrawAppIcon：画上应用图标返回 true；ArgumentException / IOException / ExternalException 一类的失败返回 false，
/// 其余的照 C# 往上抛。
fn draw_app_icon(graphics: &Graphics, ico: &[u8], width: i32, height: i32) -> Result<bool, Error> {
    let drawn = load_app_icon(ico, width).and_then(|image| match image {
        Some(image) => check(unsafe { GdipDrawImageRectI(graphics.0, image.0, 0, 0, width, height) }).map(|()| true),
        None => Ok(false),
    });
    match drawn {
        Err(error) if error.caught_by_draw_app_icon() => Ok(false),
        other => other,
    }
}

/// LoadAppIcon：挑帧、解 PNG、`new Bitmap(image)` 复制一份。没有合适的帧返回 None（C# 返回 null）。
fn load_app_icon(ico: &[u8], target: i32) -> Result<Option<Image>, Error> {
    let Some(frame) = pick_frame(ico, target) else { return Ok(None) };
    if !is_png(frame) {
        // C# 用 new Icon(stream, size).ToBitmap() 解 BMP 帧；内嵌的 icon.ico 每一帧都是 PNG（有测试守着），这条路走不到
        return Ok(None);
    }
    let stream = unsafe { SHCreateMemStream(Some(frame)) }.ok_or(Error::Managed(OUT_OF_MEMORY))?;
    let mut loaded = null_mut::<GpImage>();
    check(unsafe { GdipLoadImageFromStream(&stream, &mut loaded) })?;
    let original = Image(loaded);
    check(unsafe { GdipImageForceValidation(original.0) })?;
    let (mut width, mut height) = (0u32, 0u32);
    check(unsafe { GdipGetImageWidth(original.0, &mut width) })?;
    check(unsafe { GdipGetImageHeight(original.0, &mut height) })?;
    // new Bitmap(Image) = new Bitmap(original, original.Width, original.Height)：新建 32bppARGB，Clear(Transparent)，
    // 默认设置（Bilinear、无抗锯齿）DrawImage(original, 0, 0, w, h)
    let copy = Image::bitmap(width as i32, height as i32)?;
    {
        let graphics = Graphics::from_image(&copy)?;
        check(unsafe { GdipGraphicsClear(graphics.0, TRANSPARENT) })?;
        check(unsafe { GdipDrawImageRectI(graphics.0, original.0, 0, 0, width as i32, height as i32) })?;
    }
    Ok(Some(copy))
}

/// 和 C# 一样挑帧：不小于目标尺寸里最小的，没有就取最大的；目录项越界、偏移不合法时返回 None。
fn pick_frame(ico: &[u8], target: i32) -> Option<&[u8]> {
    if ico.len() < 6 {
        return None;
    }
    let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
    let mut best: Option<(usize, i32)> = None;
    let mut index = 0;
    while index < count && 6 + index * 16 + 16 <= ico.len() {
        let entry = 6 + index * 16;
        let width = if ico[entry] == 0 { 256 } else { ico[entry] as i32 };
        let better = match best {
            None => true,
            Some((_, best_width)) => {
                (width >= target && (best_width < target || width < best_width)) || (best_width < target && width > best_width)
            }
        };
        if better {
            best = Some((index, width));
        }
        index += 1;
    }
    let entry = 6 + best?.0 * 16;
    let length = i32::from_le_bytes(ico[entry + 8..entry + 12].try_into().ok()?);
    let offset = i32::from_le_bytes(ico[entry + 12..entry + 16].try_into().ok()?);
    if offset < 0 || length <= 0 || offset as i64 + length as i64 > ico.len() as i64 {
        return None;
    }
    Some(&ico[offset as usize..offset as usize + length as usize])
}

/// C#：`length > 8` 且以 89 50 4E 47 开头。
fn is_png(frame: &[u8]) -> bool {
    frame.len() > 8 && frame.starts_with(&[0x89, 0x50, 0x4E, 0x47])
}

/// 失败：GDI+ 的状态码，或者 C# 里托管代码自己抛的异常（消息固定）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Gdiplus(i32),
    Managed(&'static str),
}

impl Error {
    /// System.Drawing 的 SafeNativeMethods.Gdip.StatusException 给出的 .NET 英文原文。
    pub(crate) fn message(&self) -> String {
        let text = match *self {
            Error::Managed(text) => text,
            Error::Gdiplus(status) => match status {
                1 | 7 => "A generic error occurred in GDI+.",
                2 => "Parameter is not valid.",
                3 => "Out of memory.",
                4 => "Object is currently in use elsewhere.",
                5 => "Buffer is too small (internal GDI+ error).",
                6 => "Not implemented.",
                8 => "Bitmap region is already locked.",
                9 => "Function was ended.",
                10 => "File not found.",
                11 => "Overflow error.",
                12 => "File access is denied.",
                13 => "Image format is unknown.",
                14 => "Font '?' cannot be found.",
                15 => "Font '?' does not support style '?'.",
                16 => "Only TrueType fonts are supported. This is not a TrueType font.",
                17 => "Current version of GDI+ does not support this feature.",
                18 => "GDI+ is not properly initialized (internal GDI+ error).",
                19 => "Property cannot be found.",
                20 => "Property is not supported.",
                _ => "Unknown GDI+ error occurred.",
            },
        };
        text.to_string()
    }

    /// DrawAppIcon 的 catch：ArgumentException、IOException（含 FileNotFoundException）、ExternalException。
    /// 接不住的：OutOfMemoryException（3、5、托管分配）、InvalidOperationException（4、8）、NotImplementedException（6）、
    /// OverflowException（11）。
    fn caught_by_draw_app_icon(&self) -> bool {
        match *self {
            Error::Managed(_) => false,
            Error::Gdiplus(status) => !matches!(status, 3 | 4 | 5 | 6 | 8 | 11),
        }
    }
}

fn check(status: Status) -> Result<(), Error> {
    if status.0 == 0 {
        Ok(())
    } else {
        Err(Error::Gdiplus(status.0))
    }
}

/// GdiplusStartup / GdiplusShutdown（System.Drawing 用的 StartupInput：版本 1，不关后台线程和外部编解码器）。
struct Session(usize);

impl Session {
    fn start() -> Result<Session, Error> {
        let input = GdiplusStartupInput { GdiplusVersion: 1, ..Default::default() };
        let mut output = GdiplusStartupOutput::default();
        let mut token = 0usize;
        check(unsafe { GdiplusStartup(&mut token, &input, &mut output) })?;
        Ok(Session(token))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        unsafe { GdiplusShutdown(self.0) }
    }
}

/// GpImage（也用来装 GpBitmap），Drop 时 GdipDisposeImage。
struct Image(*mut GpImage);

impl Image {
    /// `new Bitmap(width, height, PixelFormat.Format32bppArgb)`。
    fn bitmap(width: i32, height: i32) -> Result<Image, Error> {
        let mut bitmap = null_mut::<GpBitmap>();
        check(unsafe { GdipCreateBitmapFromScan0(width, height, 0, PIXEL_FORMAT_32BPP_ARGB, None, &mut bitmap) })?;
        Ok(Image(bitmap as *mut GpImage))
    }
}

impl Drop for Image {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = GdipDisposeImage(self.0);
            }
        }
    }
}

/// GpGraphics，Drop 时 GdipDeleteGraphics。
struct Graphics(*mut GpGraphics);

impl Graphics {
    fn from_image(image: &Image) -> Result<Graphics, Error> {
        let mut graphics = null_mut::<GpGraphics>();
        check(unsafe { GdipGetImageGraphicsContext(image.0, &mut graphics) })?;
        Ok(Graphics(graphics))
    }

    /// `using (var brush = new SolidBrush(color)) graphics.FillEllipse(brush, x, y, w, h);`
    fn fill_ellipse(&self, color: u32, x: f32, y: f32, width: f32, height: f32) -> Result<(), Error> {
        let mut brush = null_mut::<GpSolidFill>();
        check(unsafe { GdipCreateSolidFill(color, &mut brush) })?;
        let result = check(unsafe { GdipFillEllipse(self.0, brush as *mut GpBrush, x, y, width, height) });
        unsafe {
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
        }
        result
    }
}

impl Drop for Graphics {
    fn drop(&mut self) {
        unsafe {
            let _ = GdipDeleteGraphics(self.0);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use windows::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HGDIOBJ,
    };
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};

    /// HICON 的颜色位图（32 位自上而下 BGRA）和掩码（同样转成 32 位读出）。
    pub(crate) fn icon_pixels(icon: HICON, width: i32, height: i32) -> (Vec<u8>, Vec<u8>) {
        unsafe {
            let mut info = ICONINFO::default();
            GetIconInfo(icon, &mut info).expect("GetIconInfo");
            let read = |bitmap: HBITMAP| {
                let mut header = BITMAPINFO {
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
                let mut bytes = vec![0u8; (width * height * 4) as usize];
                let dc = GetDC(None);
                let lines = GetDIBits(dc, bitmap, 0, height as u32, Some(bytes.as_mut_ptr().cast()), &mut header, DIB_RGB_COLORS);
                ReleaseDC(None, dc);
                assert_eq!(lines, height, "GetDIBits");
                bytes
            };
            let color = read(info.hbmColor);
            let mask = read(info.hbmMask);
            let _ = DeleteObject(HGDIOBJ(info.hbmColor.0));
            let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
            (color, mask)
        }
    }

    fn pixel(color: &[u8], width: i32, x: i32, y: i32) -> [u8; 4] {
        let index = ((y * width + x) * 4) as usize;
        color[index..index + 4].try_into().unwrap()
    }

    #[test]
    fn every_frame_of_the_embedded_icon_is_png() {
        let count = u16::from_le_bytes([APP_ICON_ICO[4], APP_ICON_ICO[5]]) as i32;
        assert!(count > 0);
        for target in [1, 16, 20, 24, 28, 32, 40, 48, 64, 96, 256, 512] {
            let frame = pick_frame(APP_ICON_ICO, target).expect("a frame");
            assert!(is_png(frame), "frame for {target} is PNG");
        }
    }

    #[test]
    fn picks_the_smallest_frame_not_smaller_than_the_target() {
        // icon.ico 的帧：32、16、24、48、64、256
        let width_of = |frame: &[u8]| u32::from_be_bytes(frame[16..20].try_into().unwrap());
        for (target, expected) in
            [(16, 16), (17, 24), (20, 24), (24, 24), (28, 32), (32, 32), (40, 48), (48, 48), (64, 64), (65, 256), (300, 256)]
        {
            assert_eq!(width_of(pick_frame(APP_ICON_ICO, target).unwrap()), expected, "target {target}");
        }
        assert_eq!(pick_frame(&[], 16), None);
        assert_eq!(pick_frame(&[0, 0, 1, 0, 0, 0], 16), None, "没有目录项");
    }

    #[test]
    fn renders_the_app_icon_with_a_red_dot() {
        for size in [16, 20, 24, 32, 48] {
            let icon = render(APP_ICON_ICO, size, size).expect("render");
            let (color, mask) = icon_pixels(icon, size, size);
            unsafe {
                let _ = DestroyIcon(icon);
            }
            // 红点圆心（右下角那个圆的中心）是纯红、不透明
            let diameter = size as f32 * 0.58;
            let center = (size as f32 - diameter / 2.0) as i32;
            assert_eq!(pixel(&color, size, center, center), [35, 17, 232, 255], "size {size}");
            // 左上四分之一处是应用图标的不透明部分，不是红点
            let inside = size / 4;
            let [b, g, r, a] = pixel(&color, size, inside, inside);
            assert!(a > 200 && [b, g, r] != [35, 17, 232], "size {size}: app icon at ({inside},{inside}) = {:?}", [b, g, r, a]);
            assert_eq!(mask.len(), color.len());
        }
    }

    #[test]
    fn without_an_app_icon_draws_a_centered_dot() {
        let size = 20;
        let icon = render(&[], size, size).expect("render");
        let (color, _) = icon_pixels(icon, size, size);
        unsafe {
            let _ = DestroyIcon(icon);
        }
        assert_eq!(pixel(&color, size, size / 2, size / 2), [35, 17, 232, 255]);
        assert_eq!(pixel(&color, size, 0, 0)[3], 0, "角上透明");
    }

    #[test]
    fn errors_use_the_dotnet_messages() {
        assert_eq!(render(APP_ICON_ICO, 0, 16).unwrap_err().message(), "Parameter is not valid.");
        assert_eq!(Error::Gdiplus(1).message(), "A generic error occurred in GDI+.");
        assert_eq!(Error::Gdiplus(7).message(), "A generic error occurred in GDI+.");
        assert_eq!(Error::Gdiplus(3).message(), "Out of memory.");
        assert_eq!(Error::Gdiplus(99).message(), "Unknown GDI+ error occurred.");
        assert!(Error::Gdiplus(2).caught_by_draw_app_icon());
        assert!(Error::Gdiplus(10).caught_by_draw_app_icon(), "FileNotFoundException 是 IOException");
        assert!(!Error::Gdiplus(3).caught_by_draw_app_icon(), "OutOfMemoryException 不接");
    }

    /// 和 C# 逐像素比较用：`SCREENMEMO_ICON_DUMP=<目录> cargo test ... -- --ignored dump_recording_icons`，
    /// 每个尺寸写一个 rs-<尺寸>.bin（颜色 BGRA 接着掩码），另加 rs-system.bin（本机 SM_CXSMICON，进程 system DPI aware）。
    #[test]
    #[ignore]
    fn dump_recording_icons() {
        let directory = std::env::var("SCREENMEMO_ICON_DUMP").expect("SCREENMEMO_ICON_DUMP");
        let dump = |name: String, icon: HICON, width: i32, height: i32| {
            let (mut color, mask) = icon_pixels(icon, width, height);
            color.extend_from_slice(&mask);
            std::fs::write(std::path::Path::new(&directory).join(name), color).expect("write");
            unsafe {
                let _ = DestroyIcon(icon);
            }
        };
        for size in [16, 20, 24, 28, 32, 36, 40, 48, 64] {
            dump(format!("rs-{size}.bin"), render(APP_ICON_ICO, size, size).expect("render"), size, size);
        }
        dump("rs-nodot-20.bin".into(), render(&[], 20, 20).expect("render"), 20, 20);
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::SetProcessDPIAware();
        }
        let (width, height) = unsafe { (GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) };
        dump(format!("rs-system-{width}x{height}.bin"), recording_icon().expect("render"), width, height);
    }
}
