//! GDI+ flat API 的最小封装（公共）：appIcon（apps/associated_icon.rs）和录制图标（icon.rs）都照 System.Drawing 的调用顺序
//! 逐个调同样的 GDI+ 函数，像素才会逐位一致（HighQualityBicubic 的预滤波、FromHICON 的掩码处理都在 GDI+ 里，自己重写对不上）。
//! 状态码 → 异常消息照 System.Drawing 的 SafeNativeMethods.Gdip.StatusException（.NET 英文原文），两处共用 [`status_message`]。
//!
//! 两种启动方式：
//! - [`startup`]：整个进程一次、不关（System.Drawing 的静态初始化；appIcon 用，只在 Electron 主进程拉起的助手里出现）。
//! - icon.rs 的 Session：画录制图标时 GdiplusStartup、画完 GdiplusShutdown（GDI+ 按引用计数，和上面同时用也没关系），
//!   让引擎底下常驻的助手不留 GDI+ 的后台线程和缓存。
use std::sync::OnceLock;
use windows::Win32::Graphics::GdiPlus::{
    BitmapData, GdipBitmapLockBits, GdipBitmapUnlockBits, GdipCreateBitmapFromHBITMAP, GdipCreateBitmapFromHICON,
    GdipCreateBitmapFromScan0, GdipCreateImageAttributes, GdipDeleteGraphics, GdipDisposeImage, GdipDisposeImageAttributes,
    GdipGetImageGraphicsContext, GdipGetImageHeight, GdipGetImagePixelFormat, GdipGetImageWidth, GdiplusStartup, GdiplusStartupInput,
    GpBitmap, GpGraphics, GpImage, GpImageAttributes, Rect, Status,
};

pub const PIXEL_FORMAT_32BPP_ARGB: i32 = 0x0026_200A;
pub const LOCK_READ: u32 = 1;
pub const LOCK_WRITE: u32 = 2;

/// 一次 GDI+ 调用失败：消息 + 是不是 ArgumentException（System.Drawing 的 FromHicon 那段 catch 要分辨）。
#[derive(Debug)]
pub struct GdipError {
    pub argument: bool,
    pub message: String,
}

impl From<GdipError> for String {
    fn from(error: GdipError) -> String {
        error.message
    }
}

/// StatusException：非 0 状态码 → (是不是 ArgumentException, .NET 异常消息)。
pub fn status_exception(status: i32) -> (bool, &'static str) {
    match status {
        1 | 7 => (false, "A generic error occurred in GDI+."),
        2 => (true, "Parameter is not valid."),
        3 => (false, "Out of memory."),
        4 => (false, "Object is currently in use elsewhere."),
        5 => (false, "Buffer is too small (internal GDI+ error)."),
        6 => (false, "Not implemented."),
        8 => (false, "Bitmap region is already locked."),
        9 => (false, "Function was ended."),
        10 => (false, "File not found."),
        11 => (false, "Overflow error."),
        12 => (false, "File access is denied."),
        13 => (true, "Image format is unknown."),
        14 => (true, "Font '?' cannot be found."),
        15 => (true, "Font '?' does not support style '?'."),
        16 => (true, "Only TrueType fonts are supported. This is not a TrueType font."),
        17 => (false, "Current version of GDI+ does not support this feature."),
        18 => (false, "GDI+ is not properly initialized (internal GDI+ error)."),
        19 => (true, "Property cannot be found."),
        20 => (true, "Property is not supported."),
        _ => (false, "Unknown GDI+ error occurred."),
    }
}

/// 状态码对应的 .NET 异常消息。
pub fn status_message(status: i32) -> &'static str {
    status_exception(status).1
}

/// 状态码 0 是成功，其余照 StatusException 变成 [`GdipError`]。
pub fn check(status: Status) -> Result<(), GdipError> {
    if status.0 == 0 {
        return Ok(());
    }
    let (argument, message) = status_exception(status.0);
    Err(GdipError { argument, message: message.to_string() })
}

/// System.Drawing 的静态初始化：GdiplusStartup（版本 1，带后台线程），整个进程一次，不关（C# 也是进程结束才关）。
pub fn startup() -> Result<(), GdipError> {
    static STARTED: OnceLock<i32> = OnceLock::new();
    let status = *STARTED.get_or_init(|| {
        let input = GdiplusStartupInput { GdiplusVersion: 1, ..Default::default() };
        let mut token = 0usize;
        unsafe { GdiplusStartup(&mut token, &input, std::ptr::null_mut()) }.0
    });
    check(Status(status))
}

/// GpBitmap（Dispose = GdipDisposeImage）。
pub struct Bitmap(pub *mut GpBitmap);

impl Drop for Bitmap {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                GdipDisposeImage(self.0 as *mut GpImage);
            }
        }
    }
}

impl Bitmap {
    /// `new Bitmap(width, height, format)`
    pub fn new(width: i32, height: i32, format: i32) -> Result<Bitmap, GdipError> {
        let mut bitmap = std::ptr::null_mut();
        check(unsafe { GdipCreateBitmapFromScan0(width, height, 0, format, None, &mut bitmap) })?;
        Ok(Bitmap(bitmap))
    }

    /// `Image.FromHbitmap(hbitmap)`
    pub fn from_hbitmap(hbitmap: windows::Win32::Graphics::Gdi::HBITMAP) -> Result<Bitmap, GdipError> {
        let mut bitmap = std::ptr::null_mut();
        check(unsafe { GdipCreateBitmapFromHBITMAP(hbitmap, windows::Win32::Graphics::Gdi::HPALETTE::default(), &mut bitmap) })?;
        Ok(Bitmap(bitmap))
    }

    /// `Bitmap.FromHicon(hicon)`
    pub fn from_hicon(hicon: windows::Win32::UI::WindowsAndMessaging::HICON) -> Result<Bitmap, GdipError> {
        let mut bitmap = std::ptr::null_mut();
        check(unsafe { GdipCreateBitmapFromHICON(hicon, &mut bitmap) })?;
        Ok(Bitmap(bitmap))
    }

    pub fn image(&self) -> *mut GpImage {
        self.0 as *mut GpImage
    }

    pub fn size(&self) -> Result<(i32, i32), GdipError> {
        let (mut width, mut height) = (0u32, 0u32);
        check(unsafe { GdipGetImageWidth(self.image(), &mut width) })?;
        check(unsafe { GdipGetImageHeight(self.image(), &mut height) })?;
        Ok((width as i32, height as i32))
    }

    pub fn pixel_format(&self) -> Result<i32, GdipError> {
        let mut format = 0;
        check(unsafe { GdipGetImagePixelFormat(self.image(), &mut format) })?;
        Ok(format)
    }

    /// `LockBits(new Rectangle(0, 0, w, h), mode, format)`；返回的锁在 drop 时 UnlockBits。
    pub fn lock(&self, width: i32, height: i32, mode: u32, format: i32) -> Result<Locked<'_>, GdipError> {
        let rect = Rect { X: 0, Y: 0, Width: width, Height: height };
        let mut data = BitmapData::default();
        check(unsafe { GdipBitmapLockBits(self.0, &rect, mode, format, &mut data) })?;
        Ok(Locked { bitmap: self, data })
    }
}

/// LockBits 拿到的像素；drop 时 UnlockBits。
pub struct Locked<'a> {
    bitmap: &'a Bitmap,
    pub data: BitmapData,
}

impl Locked<'_> {
    /// 第 row 行（|Stride| 字节）。
    pub fn row(&self, row: usize) -> &[u8] {
        let stride = self.data.Stride.unsigned_abs() as usize;
        unsafe { std::slice::from_raw_parts((self.data.Scan0 as *const u8).offset(row as isize * self.data.Stride as isize), stride) }
    }

    pub fn row_mut(&mut self, row: usize) -> &mut [u8] {
        let stride = self.data.Stride.unsigned_abs() as usize;
        unsafe { std::slice::from_raw_parts_mut((self.data.Scan0 as *mut u8).offset(row as isize * self.data.Stride as isize), stride) }
    }
}

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        unsafe {
            GdipBitmapUnlockBits(self.bitmap.0, &mut self.data);
        }
    }
}

/// GpGraphics（Dispose = GdipDeleteGraphics）。
pub struct Graphics(pub *mut GpGraphics);

impl Graphics {
    /// `Graphics.FromImage(image)`
    pub fn from_image(bitmap: &Bitmap) -> Result<Graphics, GdipError> {
        let mut graphics = std::ptr::null_mut();
        check(unsafe { GdipGetImageGraphicsContext(bitmap.image(), &mut graphics) })?;
        Ok(Graphics(graphics))
    }
}

impl Drop for Graphics {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                GdipDeleteGraphics(self.0);
            }
        }
    }
}

/// GpImageAttributes（Dispose = GdipDisposeImageAttributes）。
pub struct ImageAttributes(pub *mut GpImageAttributes);

impl ImageAttributes {
    pub fn new() -> Result<ImageAttributes, GdipError> {
        let mut attributes = std::ptr::null_mut();
        check(unsafe { GdipCreateImageAttributes(&mut attributes) })?;
        Ok(ImageAttributes(attributes))
    }
}

impl Drop for ImageAttributes {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                GdipDisposeImageAttributes(self.0);
            }
        }
    }
}
