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

/// PE 导入表里的 DLL 名（PE32+）。
fn imported_dlls(bytes: &[u8]) -> Vec<String> {
    let u16_at = |offset: usize| u16::from_le_bytes(bytes[offset..offset + 2].try_into().unwrap()) as usize;
    let u32_at = |offset: usize| u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
    let pe = u32_at(0x3C);
    let sections = u16_at(pe + 6);
    let optional = pe + 24;
    assert_eq!(u16_at(optional), 0x20B, "PE32+");
    let section_table = optional + u16_at(pe + 20);
    // RVA → 文件偏移
    let offset_of = |rva: usize| {
        (0..sections)
            .map(|index| section_table + index * 40)
            .find_map(|header| {
                let (virtual_size, address, raw) = (u32_at(header + 8), u32_at(header + 12), u32_at(header + 20));
                (rva >= address && rva < address + virtual_size.max(u32_at(header + 16))).then(|| rva - address + raw)
            })
            .expect("RVA inside a section")
    };
    // 数据目录 1 = 导入表（PE32+ 的数据目录从可选头 112 字节处开始）
    let imports = u32_at(optional + 112 + 8);
    assert!(imports != 0, "the exe has an import table");
    let mut names = Vec::new();
    let mut descriptor = offset_of(imports);
    while u32_at(descriptor + 12) != 0 {
        let name = offset_of(u32_at(descriptor + 12));
        let end = bytes[name..].iter().position(|&byte| byte == 0).unwrap();
        names.push(String::from_utf8_lossy(&bytes[name..name + end]).into_owned());
        descriptor += 20;
    }
    names
}

#[test]
fn exe_links_the_c_runtime_statically() {
    // .cargo/config.toml 的 +crt-static：只依赖系统 DLL，不要 VCRUNTIME140.dll / UCRT 的 api-ms-win-crt-*
    // （没装 VC++ 运行库的机器上，缺了它们助手根本起不来）。环境里的 RUSTFLAGS 会悄悄顶掉 config 里的设置。
    let dlls = imported_dlls(&std::fs::read(EXE).expect("read exe"));
    assert!(dlls.iter().any(|dll| dll.eq_ignore_ascii_case("kernel32.dll")), "{dlls:?}");
    let runtime: Vec<&String> = dlls
        .iter()
        .filter(|dll| {
            let dll = dll.to_ascii_lowercase();
            ["vcruntime", "msvcp", "msvcr", "ucrtbase", "concrt", "api-ms-win-crt-"].iter().any(|prefix| dll.starts_with(prefix))
        })
        .collect();
    assert!(runtime.is_empty(), "imports the C runtime: {runtime:?} (all imports: {dlls:?})");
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
