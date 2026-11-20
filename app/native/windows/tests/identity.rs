//! 产物的身份：GUI 子系统、版本资源。通知区域设置和系统通知的来源都显示 FileDescription，托盘条目按 exe 路径区分——
//! 这些和以前的 C# 产物不一样，升级后用户的托盘设置就接不上。
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};

const EXE: &str = env!("CARGO_BIN_EXE_screenmemo-native");

fn version_string(data: &[u8], name: &str) -> Option<String> {
    let query = HSTRING::from(format!("\\StringFileInfo\\000004b0\\{name}"));
    let mut pointer = std::ptr::null_mut();
    let mut length = 0u32;
    unsafe {
        if !VerQueryValueW(data.as_ptr().cast(), PCWSTR(query.as_ptr()), &mut pointer, &mut length).as_bool() {
            return None;
        }
        let units = std::slice::from_raw_parts(pointer as *const u16, length as usize);
        let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
        Some(String::from_utf16_lossy(&units[..end]))
    }
}

#[test]
fn version_resource_matches_the_csharp_helper() {
    let path = HSTRING::from(EXE);
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(path.as_ptr()), None) };
    assert!(size > 0, "the exe has a version resource");
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(PCWSTR(path.as_ptr()), None, size, data.as_mut_ptr().cast()) }.expect("read version info");
    let expected = [
        ("FileDescription", "ScreenMemo"),
        ("ProductName", "ScreenMemo"),
        ("Comments", "ScreenMemo"),
        ("InternalName", "screenmemo-native.exe"),
        ("OriginalFilename", "screenmemo-native.exe"),
        ("FileVersion", "0.0.0.0"),
        ("ProductVersion", "0.0.0.0"),
    ];
    for (name, value) in expected {
        assert_eq!(version_string(&data, name).as_deref(), Some(value), "{name}");
    }
}

#[test]
fn exe_is_named_and_built_as_a_gui_program() {
    assert!(EXE.ends_with("screenmemo-native.exe"), "{EXE}");
    let bytes = std::fs::read(EXE).expect("read exe");
    let pe = u32::from_le_bytes(bytes[0x3C..0x40].try_into().unwrap()) as usize;
    assert_eq!(&bytes[pe..pe + 4], b"PE\0\0");
    // 可选头里的 Subsystem：2 = Windows GUI（没有控制台，不会再配一个 conhost.exe）
    let subsystem = u16::from_le_bytes(bytes[pe + 24 + 68..pe + 24 + 70].try_into().unwrap());
    assert_eq!(subsystem, 2);
}
