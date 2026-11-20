//! appIcon 的图像部分：`Icon.ExtractAssociatedIcon(path)` → `icon.ToBitmap()` → HighQualityBicubic 画到 64×64 → PNG → base64。
//!
//! System.Drawing（.NET Framework 4.x，助手面向 4.0 → DontSupportPngFramesInIcons）的做法逐步照搬，GDI+ 调用一一对应：
//! - ExtractAssociatedIcon：`new Uri(path)`——UNC 路径抛 ArgumentException；相对路径先 GetFullPath；
//!   然后 shell32!ExtractAssociatedIconW(hInst = NULL, MAX_PATH 缓冲, index 0)，拿到系统「大图标」
//!   （SM_CXICON，进程 system-aware，125% 下是 40×40）。返回 NULL → 结果 null。
//! - ToBitmap（句柄来的图标走 BmpFrame，bestBitDepth = 0）：
//!   1. GetIconInfo；颜色位图是 32 位时 FromHbitmap + LockBits（原格式），任一像素的第 4 字节非 0 就把原始字节逐字节拷进
//!      新的 32bppArgb 位图（带 alpha 的图标）。
//!   2. 否则：new Bitmap(图标尺寸)，FromHicon（按掩码）画上去（默认插值，1:1）；FromHicon / DrawImage 抛 ArgumentException
//!      时退回 DrawIconEx 画到 GDI+ 的 HDC。最后 MakeTransparent(0x0D0B0C)（色键，清掉 GDI+ GetDC 留下的哨兵色）。
//! - new Bitmap(64, 64, 32bppArgb)，InterpolationMode = HighQualityBicubic，DrawImage(source, 0, 0, 64, 64)。
//! - PNG：C# 用 GDI+ 的 PNG 编码器（32bppArgb → 8 位 RGBA）；这里 LockBits 读出同样的 ARGB 自己编码，像素逐位相同，
//!   PNG 字节不同（没有 gAMA / pHYs 等块）。
use base64::Engine;
use windows::Win32::Foundation::HINSTANCE;
use windows::Win32::Graphics::Gdi::{DeleteObject, GetObjectW, BITMAP, HBITMAP, HDC, HGDIOBJ};
use windows::Win32::Graphics::GdiPlus::{
    ColorAdjustTypeDefault, GdipDrawImageRectI, GdipDrawImageRectRectI, GdipGetDC, GdipGraphicsClear, GdipReleaseDC,
    GdipSetImageAttributesColorKeys, GdipSetInterpolationMode, InterpolationModeHighQualityBicubic, UnitPixel,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, DrawIconEx, GetIconInfo, DI_NORMAL, HICON, ICONINFO};

use super::dotnet;
use super::gdiplus::{self, check, Bitmap, GdipError, Graphics, ImageAttributes, LOCK_READ, LOCK_WRITE, PIXEL_FORMAT_32BPP_ARGB};
use crate::text;

windows::core::link!("shell32.dll" "system" fn ExtractAssociatedIconW(hinst: HINSTANCE, psziconpath: windows::core::PWSTR, piicon: *mut u16) -> HICON);

/// 输出边长（C#：new Bitmap(64, 64)）。
const SIZE: i32 = 64;

/// MakeTransparent 的色键：Color.FromArgb(0x0d, 0x0b, 0x0c).ToArgb()。
const FAKE_TRANSPARENCY: u32 = 0xFF0D_0B0C;

/// `Color.Transparent.ToArgb()`
const TRANSPARENT: u32 = 0x00FF_FFFF;

/// 文件（调用方已确认 File.Exists）的关联图标 → 64×64 PNG 的 base64；没有图标是 None。
pub fn png_base64(path: &str) -> Result<Option<String>, String> {
    let Some(icon) = extract_associated_icon(path)? else { return Ok(None) };
    gdiplus::startup()?;
    let source = to_bitmap(icon.0)?;
    let target = Bitmap::new(SIZE, SIZE, PIXEL_FORMAT_32BPP_ARGB)?;
    {
        let graphics = Graphics::from_image(&target)?;
        check(unsafe { GdipSetInterpolationMode(graphics.0, InterpolationModeHighQualityBicubic) })?;
        check(unsafe { GdipDrawImageRectI(graphics.0, source.image(), 0, 0, SIZE, SIZE) })?;
    }
    let rgba = read_rgba(&target, SIZE, SIZE)?;
    let png = encode_png(&rgba, SIZE as u32, SIZE as u32)?;
    Ok(Some(base64::engine::general_purpose::STANDARD.encode(png)))
}

/// 拥有的 HICON（Icon.Dispose → DestroyIcon）。
struct OwnedIcon(HICON);

impl Drop for OwnedIcon {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyIcon(self.0);
        }
    }
}

/// UNC：`new Uri(path).IsUnc`（\\server\share、//server/share）。
fn is_unc(path: &str) -> bool {
    let mut units = path.encode_utf16();
    let separator = |unit: Option<u16>| matches!(unit, Some(0x5C) | Some(0x2F));
    separator(units.next()) && separator(units.next())
}

/// `X:\` 或 `X:/`：Uri 直接认成本地文件。
fn is_drive_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Icon.ExtractAssociatedIcon(filePath, 0)。
fn extract_associated_icon(path: &str) -> Result<Option<OwnedIcon>, String> {
    let mut file_path = path.to_string();
    if !is_unc(&file_path) && !is_drive_absolute(&file_path) {
        // UriFormatException（相对路径）→ Path.GetFullPath 后再 new Uri
        file_path = dotnet::full_path(&file_path).map_err(|error| error.message())?;
    }
    if is_unc(&file_path) {
        return Err(format!("Value of '{file_path}' is not valid for 'filePath'."));
    }
    if !dotnet::file_exists(&file_path) {
        return Err(file_path);
    }
    // StringBuilder(MAX_PATH).Append(filePath)：函数会把图标来源的路径写回这个缓冲区，至少要 MAX_PATH
    let mut buffer = text::to_wide(&file_path);
    buffer.resize(buffer.len().max(261), 0);
    let mut index = 0u16;
    let icon = unsafe { ExtractAssociatedIconW(HINSTANCE::default(), windows::core::PWSTR(buffer.as_mut_ptr()), &mut index) };
    if icon.is_invalid() {
        return Ok(None);
    }
    Ok(Some(OwnedIcon(icon)))
}

/// GetIconInfo 拿到的两张位图（用完 DeleteObject）。
struct IconBitmaps {
    color: HBITMAP,
    mask: HBITMAP,
}

impl IconBitmaps {
    fn of(icon: HICON) -> IconBitmaps {
        let mut info = ICONINFO::default();
        let _ = unsafe { GetIconInfo(icon, &mut info) };
        IconBitmaps { color: info.hbmColor, mask: info.hbmMask }
    }
}

impl Drop for IconBitmaps {
    fn drop(&mut self) {
        unsafe {
            if !self.color.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.color.0));
            }
            if !self.mask.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.mask.0));
            }
        }
    }
}

fn bitmap_info(bitmap: HBITMAP) -> BITMAP {
    let mut info = BITMAP::default();
    unsafe { GetObjectW(HGDIOBJ(bitmap.0), size_of::<BITMAP>() as i32, Some(&mut info as *mut BITMAP as *mut _)) };
    info
}

/// Icon.Size：颜色位图的尺寸；没有颜色位图（单色图标）时是掩码宽 × 掩码高 / 2。
fn icon_size(icon: HICON) -> (i32, i32) {
    let bitmaps = IconBitmaps::of(icon);
    if !bitmaps.color.is_invalid() {
        let info = bitmap_info(bitmaps.color);
        (info.bmWidth, info.bmHeight)
    } else if !bitmaps.mask.is_invalid() {
        let info = bitmap_info(bitmaps.mask);
        (info.bmWidth, info.bmHeight / 2)
    } else {
        (0, 0)
    }
}

/// Icon.ToBitmap → BmpFrame（句柄来的图标）。
fn to_bitmap(icon: HICON) -> Result<Bitmap, String> {
    if let Some(bitmap) = alpha_frame(icon)? {
        return Ok(bitmap);
    }
    // 最后一招：按掩码画（FromHicon），再清掉哨兵色
    let (width, height) = icon_size(icon);
    let bitmap = Bitmap::new(width, height, PIXEL_FORMAT_32BPP_ARGB)?;
    {
        let graphics = Graphics::from_image(&bitmap)?;
        let drawn = Bitmap::from_hicon(icon)
            .and_then(|source| check(unsafe { GdipDrawImageRectI(graphics.0, source.image(), 0, 0, width, height) }));
        match drawn {
            Ok(()) => {}
            // 「Sometimes FromHicon will crash with no real reason」：退回 Icon.Draw（DrawIconEx 到 GDI+ 的 HDC）
            Err(GdipError { argument: true, .. }) => draw_icon(&graphics, icon, width, height)?,
            Err(error) => return Err(error.message),
        }
    }
    Ok(make_transparent(bitmap, width, height)?)
}

/// BmpFrame 的第一段：32 位颜色位图里有 alpha 时，原样拷进 32bppArgb；否则 None。
fn alpha_frame(icon: HICON) -> Result<Option<Bitmap>, String> {
    let bitmaps = IconBitmaps::of(icon);
    if bitmaps.color.is_invalid() || bitmap_info(bitmaps.color).bmBitsPixel != 32 {
        return Ok(None);
    }
    let source = Bitmap::from_hbitmap(bitmaps.color)?;
    let (width, height) = source.size()?;
    let format = source.pixel_format()?;
    let source_data = source.lock(width, height, LOCK_READ, format)?;
    let stride = source_data.data.Stride.unsigned_abs() as usize;
    let has_alpha = (0..source_data.data.Height as usize)
        .any(|row| source_data.row(row).iter().skip(3).step_by(4).take(stride / 4).any(|&alpha| alpha != 0));
    if !has_alpha {
        return Ok(None);
    }
    let bitmap = Bitmap::new(source_data.data.Width as i32, source_data.data.Height as i32, PIXEL_FORMAT_32BPP_ARGB)?;
    {
        let mut target_data =
            bitmap.lock(source_data.data.Width as i32, source_data.data.Height as i32, LOCK_WRITE, PIXEL_FORMAT_32BPP_ARGB)?;
        // CopyBitmapData：按目标的 |Stride| 逐字节拷，源指针连续前进（两边同宽、都是 32 位，步长相同）
        let target_stride = target_data.data.Stride.unsigned_abs() as usize;
        let total = target_stride * target_data.data.Height as usize;
        let source_bytes: Vec<u8> =
            (0..source_data.data.Height as usize).flat_map(|row| source_data.row(row).to_vec()).take(total).collect();
        for row in 0..target_data.data.Height as usize {
            let start = row * target_stride;
            let end = (start + target_stride).min(source_bytes.len());
            if start < end {
                target_data.row_mut(row)[..end - start].copy_from_slice(&source_bytes[start..end]);
            }
        }
    }
    Ok(Some(bitmap))
}

/// Icon.Draw(graphics, rect)：取 GDI+ 的 HDC，DrawIconEx(DI_NORMAL) 按目标尺寸拉伸。
fn draw_icon(graphics: &Graphics, icon: HICON, width: i32, height: i32) -> Result<(), String> {
    let mut hdc = HDC::default();
    check(unsafe { GdipGetDC(graphics.0, &mut hdc) })?;
    let _ = unsafe { DrawIconEx(hdc, 0, 0, icon, width, height, 0, None, DI_NORMAL) };
    check(unsafe { GdipReleaseDC(graphics.0, hdc) })?;
    Ok(())
}

/// Bitmap.MakeTransparent(color)：新建 32bppArgb、Clear(Transparent)，带色键 DrawImage 过去，再换成新的。
fn make_transparent(bitmap: Bitmap, width: i32, height: i32) -> Result<Bitmap, GdipError> {
    let result = Bitmap::new(width, height, PIXEL_FORMAT_32BPP_ARGB)?;
    {
        let graphics = Graphics::from_image(&result)?;
        check(unsafe { GdipGraphicsClear(graphics.0, TRANSPARENT) })?;
        let attributes = ImageAttributes::new()?;
        check(unsafe {
            GdipSetImageAttributesColorKeys(attributes.0, ColorAdjustTypeDefault, true, FAKE_TRANSPARENCY, FAKE_TRANSPARENCY)
        })?;
        check(unsafe {
            GdipDrawImageRectRectI(
                graphics.0,
                bitmap.image(),
                0,
                0,
                width,
                height,
                0,
                0,
                width,
                height,
                UnitPixel,
                attributes.0,
                0,
                std::ptr::null_mut(),
            )
        })?;
    }
    Ok(result)
}

/// LockBits(32bppArgb) 读出 BGRA，换成 RGBA。
fn read_rgba(bitmap: &Bitmap, width: i32, height: i32) -> Result<Vec<u8>, GdipError> {
    let locked = bitmap.lock(width, height, LOCK_READ, PIXEL_FORMAT_32BPP_ARGB)?;
    let mut rgba = Vec::with_capacity((width * height * 4) as usize);
    for row in 0..height as usize {
        for pixel in locked.row(row)[..width as usize * 4].chunks_exact(4) {
            rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
        }
    }
    Ok(rgba)
}

fn encode_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|error| error.to_string())?;
    writer.write_image_data(rgba).map_err(|error| error.to_string())?;
    writer.finish().map_err(|error| error.to_string())?;
    Ok(png)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_classification() {
        assert!(is_unc(r"\\server\share\x.exe"));
        assert!(is_unc("//server/share/x.exe"));
        assert!(!is_unc(r"C:\x.exe"));
        assert!(is_drive_absolute(r"C:\x.exe"));
        assert!(is_drive_absolute("c:/x.exe"));
        assert!(!is_drive_absolute("C:x.exe"));
        assert!(!is_drive_absolute(r"\x.exe"));
    }

    #[test]
    fn unc_paths_are_rejected_like_system_drawing() {
        assert_eq!(png_base64(r"\\server\share\x.exe").unwrap_err(), r"Value of '\\server\share\x.exe' is not valid for 'filePath'.");
    }

    #[test]
    fn explorer_icon_is_a_64px_png() {
        crate::apps::ensure_sta();
        let windows = std::env::var("SystemRoot").unwrap();
        let encoded = png_base64(&format!(r"{windows}\explorer.exe")).unwrap().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let reader = decoder.read_info().unwrap();
        let info = reader.info();
        assert_eq!((info.width, info.height, info.color_type), (64, 64, png::ColorType::Rgba));
    }
}
