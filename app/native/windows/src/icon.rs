//! 录制图标的图像：应用图标右下角叠一个白边红点；内嵌图标解不出来时就是一个红点。归属 M-tray。
//!
//! C#（ScreenMemoNative.cs CreateRecordingIcon / LoadAppIcon，GDI+ 画）：
//! - 尺寸 SystemInformation.SmallIconSize（SM_CXSMICON × SM_CYSMICON，进程 DPI aware 时随系统 DPI 变）。
//! - 从内嵌的 icon.ico（[`APP_ICON_ICO`]，和 exe 图标同一个文件 app/build/icon.ico）挑帧：不小于目标尺寸里最小的，没有就取最大的；
//!   PNG 帧用 GDI+ 解，BMP 帧用 Icon(stream, size)；HighQualityBicubic 画满整个图标。
//! - 红点：直径 0.58w（没有应用图标时 0.8w 居中），白圈宽 max(1, w/16)，红 (232,17,35)，抗锯齿；FillEllipse 宽高都减 0.5。
//! - Bitmap.GetHicon。
//!
//! 现在是原型实现（盒式缩放 + 4×4 超采样，和 GDI+ 平均差 4.8/255）。要逐像素一致可以改用 GDI+ flat API
//! （Cargo.toml 已开 Win32_Graphics_GdiPlus），由 M-tray 决定。
use std::ptr::null_mut;
use windows::Win32::Graphics::Gdi::{CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
use windows::Win32::UI::WindowsAndMessaging::{CreateIconIndirect, GetSystemMetrics, HICON, ICONINFO, SM_CXSMICON, SM_CYSMICON};

/// 应用图标（.ico 原始字节）。路径相对于本文件：app/native/windows/src → app/build/icon.ico。
pub static APP_ICON_ICO: &[u8] = include_bytes!("../../../build/icon.ico");

/// 预乘 alpha 的 RGBA，0..1。
type Rgba = [f32; 4];

/// 画好的录制图标（调用方负责 DestroyIcon）。
pub fn recording_icon() -> Option<HICON> {
    let (canvas, width, height) = render();
    unsafe { to_hicon(&canvas, width, height) }
}

fn render() -> (Vec<Rgba>, usize, usize) {
    let width = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(16) as usize;
    let height = unsafe { GetSystemMetrics(SM_CYSMICON) }.max(16) as usize;
    let mut canvas = vec![[0f32; 4]; width * height];
    let drew_app = draw_app_icon(&mut canvas, width, height);
    let (w, h) = (width as f32, height as f32);
    let diameter = if drew_app { w * 0.58 } else { w * 0.8 };
    let x = if drew_app { w - diameter } else { (w - diameter) / 2.0 };
    let y = if drew_app { h - diameter } else { (h - diameter) / 2.0 };
    let ring = (w / 16.0).max(1.0);
    let canvas_size = (width, height);
    fill_ellipse(&mut canvas, canvas_size, (x, y, diameter - 0.5, diameter - 0.5), [1.0, 1.0, 1.0]);
    let inner = diameter - 2.0 * ring - 0.5;
    fill_ellipse(&mut canvas, canvas_size, (x + ring, y + ring, inner, inner), [232.0 / 255.0, 17.0 / 255.0, 35.0 / 255.0]);
    (canvas, width, height)
}

fn draw_app_icon(canvas: &mut [Rgba], width: usize, height: usize) -> bool {
    let Some(frame) = pick_frame(APP_ICON_ICO, width) else { return false };
    let Some((pixels, frame_width, frame_height)) = decode_png(frame) else { return false };
    resample(&pixels, frame_width, frame_height, canvas, width, height);
    true
}

/// 和 C# 一样挑帧：不小于目标尺寸里最小的，没有就取最大的。
fn pick_frame(ico: &[u8], target: usize) -> Option<&[u8]> {
    let count = u16::from_le_bytes([*ico.get(4)?, *ico.get(5)?]) as usize;
    let mut best: Option<(usize, usize)> = None;
    for index in 0..count {
        let entry = 6 + index * 16;
        if entry + 16 > ico.len() {
            break;
        }
        let width = if ico[entry] == 0 { 256 } else { ico[entry] as usize };
        let better = match best {
            None => true,
            Some((_, best_width)) => {
                (width >= target && (best_width < target || width < best_width)) || (best_width < target && width > best_width)
            }
        };
        if better {
            best = Some((index, width));
        }
    }
    let entry = 6 + best?.0 * 16;
    let length = u32::from_le_bytes(ico[entry + 8..entry + 12].try_into().ok()?) as usize;
    let offset = u32::from_le_bytes(ico[entry + 12..entry + 16].try_into().ok()?) as usize;
    ico.get(offset..offset.checked_add(length)?)
}

/// 解 PNG 帧（应用图标的帧都是 PNG），返回预乘的像素。
fn decode_png(bytes: &[u8]) -> Option<(Vec<Rgba>, usize, usize)> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0u8; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let (width, height) = (info.width as usize, info.height as usize);
    let channels = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::GrayscaleAlpha => 2,
        _ => return None,
    };
    let pixels = buffer[..width * height * channels]
        .chunks_exact(channels)
        .map(|p| {
            let (r, g, b, a) = if channels == 4 { (p[0], p[1], p[2], p[3]) } else { (p[0], p[0], p[0], p[1]) };
            let alpha = a as f32 / 255.0;
            [r as f32 / 255.0 * alpha, g as f32 / 255.0 * alpha, b as f32 / 255.0 * alpha, alpha]
        })
        .collect();
    Some((pixels, width, height))
}

/// 面积平均缩放（缩小时等同盒式滤波；放大时退化成最近邻）。
fn resample(source: &[Rgba], source_width: usize, source_height: usize, target: &mut [Rgba], width: usize, height: usize) {
    let scale_x = source_width as f32 / width as f32;
    let scale_y = source_height as f32 / height as f32;
    for ty in 0..height {
        let (y0, y1) = (ty as f32 * scale_y, (ty + 1) as f32 * scale_y);
        for tx in 0..width {
            let (x0, x1) = (tx as f32 * scale_x, (tx + 1) as f32 * scale_x);
            let mut sum = [0f32; 4];
            let mut weight = 0f32;
            for sy in y0.floor() as usize..(y1.ceil() as usize).min(source_height) {
                let wy = (y1.min(sy as f32 + 1.0) - y0.max(sy as f32)).max(0.0);
                for sx in x0.floor() as usize..(x1.ceil() as usize).min(source_width) {
                    let wx = (x1.min(sx as f32 + 1.0) - x0.max(sx as f32)).max(0.0);
                    let pixel = source[sy * source_width + sx];
                    for channel in 0..4 {
                        sum[channel] += pixel[channel] * wx * wy;
                    }
                    weight += wx * wy;
                }
            }
            if weight > 0.0 {
                target[ty * width + tx] = sum.map(|value| value / weight);
            }
        }
    }
}

/// 抗锯齿填充椭圆（每像素 4×4 超采样），按 source-over 叠到画布上。
fn fill_ellipse(canvas: &mut [Rgba], (width, height): (usize, usize), (x, y, w, h): (f32, f32, f32, f32), color: [f32; 3]) {
    let (cx, cy, rx, ry) = (x + w / 2.0, y + h / 2.0, w / 2.0, h / 2.0);
    if rx <= 0.0 || ry <= 0.0 {
        return;
    }
    for py in 0..height {
        for px in 0..width {
            let mut inside = 0;
            for sy in 0..4 {
                for sx in 0..4 {
                    let dx = (px as f32 + (sx as f32 + 0.5) / 4.0 - cx) / rx;
                    let dy = (py as f32 + (sy as f32 + 0.5) / 4.0 - cy) / ry;
                    if dx * dx + dy * dy <= 1.0 {
                        inside += 1;
                    }
                }
            }
            if inside == 0 {
                continue;
            }
            let coverage = inside as f32 / 16.0;
            let pixel = &mut canvas[py * width + px];
            for channel in 0..3 {
                pixel[channel] = color[channel] * coverage + pixel[channel] * (1.0 - coverage);
            }
            pixel[3] = coverage + pixel[3] * (1.0 - coverage);
        }
    }
}

/// 32 位 DIB（非预乘 BGRA）+ 全零掩码 → HICON。
unsafe fn to_hicon(canvas: &[Rgba], width: usize, height: usize) -> Option<HICON> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = null_mut();
    let color = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
    let bytes = std::slice::from_raw_parts_mut(bits as *mut u8, width * height * 4);
    for (index, pixel) in canvas.iter().enumerate() {
        let alpha = pixel[3].clamp(0.0, 1.0);
        let straight = |value: f32| if alpha > 0.0 { (value / alpha).clamp(0.0, 1.0) } else { 0.0 };
        let byte = |value: f32| (value * 255.0 + 0.5) as u8;
        bytes[index * 4] = byte(straight(pixel[2]));
        bytes[index * 4 + 1] = byte(straight(pixel[1]));
        bytes[index * 4 + 2] = byte(straight(pixel[0]));
        bytes[index * 4 + 3] = byte(alpha);
    }
    let mask = CreateBitmap(width as i32, height as i32, 1, 1, None);
    let icon = CreateIconIndirect(&ICONINFO { fIcon: true.into(), xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color }).ok();
    let _ = DeleteObject(color.into());
    let _ = DeleteObject(mask.into());
    icon
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_icon_has_a_png_frame_for_small_sizes() {
        for target in [16, 20, 24, 32] {
            let frame = pick_frame(APP_ICON_ICO, target).expect("a frame");
            assert!(decode_png(frame).is_some(), "frame for {target} decodes");
        }
    }
}
