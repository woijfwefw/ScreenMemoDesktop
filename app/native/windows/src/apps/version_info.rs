//! `FileVersionInfo.GetVersionInfo(path).FileDescription`（.NET Framework 4.x）的移植。
//!
//! .NET 的取法（要逐项照搬，名字是用户看得到的应用名）：
//! 1. File.Exists 不成立：抛 FileNotFoundException(path)（消息就是路径本身）；GetFullPath 抛的异常先冒出来。
//! 2. GetFileVersionInfoSizeW / GetFileVersionInfoW（非 Ex 版，会取 MUI 本地化资源）；失败时所有字段是 null。
//! 3. 语言 = `\VarFileInfo\Translation` 的第一项：`(ReadInt16(p) << 16) + ReadInt16(p + 2)`（有符号相加）；没有就是 040904E4。
//! 4. 按这个语言取一整组字符串；「成功」的标准是 **FileVersion** 非空（不是 FileDescription）。不成功就依次试
//!    040904B0、040904E4、04090000（跳过和第 3 步相同的），成功就停。每试一次都会覆盖 FileDescription，
//!    所以全部不成功时，FileDescription 是最后一次试的结果（可能是空的，哪怕前面某次取到过）。
//! 5. 查询串是 C# 字面量 "\\\\StringFileInfo\\\\{0}\\\\{1}"，即双反斜杠，照抄。
use std::ffi::c_void;
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};

use super::dotnet::{self, PathError};
use crate::text;

/// GetVersionInfo 抛异常时，ListInstalledApps 那个 catch 接不接得住。
#[derive(Debug, PartialEq)]
pub enum Failure {
    /// ArgumentException：C# 跳过这个进程。
    Skip,
    /// 其它异常（FileNotFoundException 等）：整个 listInstalledApps 变成 error 响应，消息照 .NET。
    Error(String),
}

/// FileDescription：None 对应 .NET 的 null（没有版本资源）。
pub fn file_description(path: &str) -> Result<Option<String>, Failure> {
    if !dotnet::file_exists(path) {
        return Err(match dotnet::full_path(path) {
            Err(PathError::Argument(_)) => Failure::Skip,
            Err(other) => Failure::Error(other.message()),
            Ok(_) => Failure::Error(path.to_string()),
        });
    }
    let wide = text::to_wide(path);
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), None) };
    if size == 0 {
        return Ok(None);
    }
    let mut block = vec![0u8; size as usize];
    if unsafe { GetFileVersionInfoW(PCWSTR(wide.as_ptr()), None, size, block.as_mut_ptr() as *mut c_void) }.is_err() {
        return Ok(None);
    }
    Ok(Some(description_from_block(&block)))
}

/// 已经读进内存的版本资源 → FileDescription（第 3、4 步）。
fn description_from_block(block: &[u8]) -> String {
    let language = var_entry(block);
    let (mut description, found) = strings_for_code_page(block, language);
    if !found {
        for candidate in [0x040904B0, 0x040904E4, 0x04090000] {
            if candidate != language {
                let (next, found) = strings_for_code_page(block, candidate);
                description = next;
                if found {
                    break;
                }
            }
        }
    }
    description
}

/// GetVarEntry
fn var_entry(block: &[u8]) -> i32 {
    match query(block, r"\VarFileInfo\Translation") {
        Some((offset, _)) if offset + 4 <= block.len() => {
            let language = i16::from_le_bytes([block[offset], block[offset + 1]]) as i32;
            let code_page = i16::from_le_bytes([block[offset + 2], block[offset + 3]]) as i32;
            (language << 16).wrapping_add(code_page)
        }
        _ => 0x040904E4,
    }
}

/// GetVersionInfoForCodePage：返回 (FileDescription, FileVersion 非空)。
fn strings_for_code_page(block: &[u8], code_page: i32) -> (String, bool) {
    // ConvertTo8DigitHex：Convert.ToString(value, 16) 转大写、左补 0 到 8 位（负数本来就是 8 位补码）
    let hex = format!("{:08X}", code_page as u32);
    let description = string_value(block, &format!(r"\\StringFileInfo\\{hex}\\FileDescription"));
    let version = string_value(block, &format!(r"\\StringFileInfo\\{hex}\\FileVersion"));
    (description, !version.is_empty())
}

/// GetFileVersionString：VerQueryValue 成功且指针非空时，按 PtrToStringAuto 读到第一个 NUL；否则是空串。
fn string_value(block: &[u8], name: &str) -> String {
    let Some((offset, _)) = query(block, name) else { return String::new() };
    let units: Vec<u16> =
        block[offset..].chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).take_while(|&unit| unit != 0).collect();
    String::from_utf16_lossy(&units)
}

/// VerQueryValueW：返回值在 block 里的偏移和长度；失败、指针为空或指到 block 外面都是 None。
fn query(block: &[u8], name: &str) -> Option<(usize, u32)> {
    let wide = text::to_wide(name);
    let mut pointer: *mut c_void = std::ptr::null_mut();
    let mut length = 0u32;
    let ok = unsafe { VerQueryValueW(block.as_ptr() as *const c_void, PCWSTR(wide.as_ptr()), &mut pointer, &mut length) };
    if !ok.as_bool() || pointer.is_null() {
        return None;
    }
    let start = block.as_ptr() as usize;
    let at = pointer as usize;
    if at < start || at >= start + block.len() {
        return None;
    }
    Some((at - start, length))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_executables_have_descriptions() {
        let windows = std::env::var("SystemRoot").unwrap();
        let notepad = file_description(&format!(r"{windows}\System32\notepad.exe")).unwrap().unwrap();
        assert!(!notepad.is_empty());
        // 没有版本资源的文件：null
        let ini = format!(r"{windows}\win.ini");
        if dotnet::file_exists(&ini) {
            assert_eq!(file_description(&ini), Ok(None));
        }
    }

    #[test]
    fn missing_files_fail_like_dotnet() {
        assert_eq!(file_description(r"C:\screenmemo-missing\x.exe"), Err(Failure::Error(r"C:\screenmemo-missing\x.exe".to_string())));
        assert_eq!(file_description("C:\\bad|name.exe"), Err(Failure::Skip));
        assert_eq!(file_description(r"C:\a:b.exe"), Err(Failure::Error("The given path's format is not supported.".to_string())));
    }

    /// 手工拼一个 VS_VERSIONINFO：验证「以 FileVersion 判成功」和「失败时保留最后一次的 FileDescription」。
    fn block(tables: &[(&str, &[(&str, &str)])], translation: Option<(u16, u16)>) -> Vec<u8> {
        fn node(out: &mut Vec<u8>, key: &str, value: &[u8], value_length: u16, kind: u16, children: &[Vec<u8>]) {
            let start = out.len();
            out.extend_from_slice(&[0, 0]);
            out.extend_from_slice(&value_length.to_le_bytes());
            out.extend_from_slice(&kind.to_le_bytes());
            for unit in key.encode_utf16().chain(std::iter::once(0)) {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            while !out.len().is_multiple_of(4) {
                out.push(0);
            }
            out.extend_from_slice(value);
            while !out.len().is_multiple_of(4) {
                out.push(0);
            }
            for child in children {
                out.extend_from_slice(child);
                while !out.len().is_multiple_of(4) {
                    out.push(0);
                }
            }
            let length = (out.len() - start) as u16;
            out[start..start + 2].copy_from_slice(&length.to_le_bytes());
        }
        let mut string_tables = Vec::new();
        for (code_page, strings) in tables {
            let mut children = Vec::new();
            for (key, value) in strings.iter() {
                let mut child = Vec::new();
                let bytes: Vec<u8> = value.encode_utf16().chain(std::iter::once(0)).flat_map(|unit| unit.to_le_bytes()).collect();
                node(&mut child, key, &bytes, (value.encode_utf16().count() + 1) as u16, 1, &[]);
                children.push(child);
            }
            let mut table = Vec::new();
            node(&mut table, code_page, &[], 0, 1, &children);
            string_tables.push(table);
        }
        let mut string_file_info = Vec::new();
        node(&mut string_file_info, "StringFileInfo", &[], 0, 1, &string_tables);
        let mut sections = vec![string_file_info];
        if let Some((language, code_page)) = translation {
            let mut var = Vec::new();
            let value: Vec<u8> = language.to_le_bytes().into_iter().chain(code_page.to_le_bytes()).collect();
            node(&mut var, "Translation", &value, 4, 0, &[]);
            let mut var_file_info = Vec::new();
            node(&mut var_file_info, "VarFileInfo", &[], 0, 1, &[var]);
            sections.push(var_file_info);
        }
        let mut fixed = vec![0u8; 52];
        fixed[0..4].copy_from_slice(&0xFEEF04BDu32.to_le_bytes());
        let mut root = Vec::new();
        node(&mut root, "VS_VERSION_INFO", &fixed, 52, 0, &sections);
        // GetFileVersionInfoW 返回的缓冲区后面还有一段 VerQueryValueW 用的工作区
        root.resize(root.len() * 3, 0);
        root
    }

    #[test]
    fn translation_table_wins_when_it_has_a_file_version() {
        let data = block(
            &[
                ("080404B0", &[("FileDescription", "中文名"), ("FileVersion", "1.0")]),
                ("040904B0", &[("FileDescription", "English"), ("FileVersion", "1.0")]),
            ],
            Some((0x0804, 0x04B0)),
        );
        assert_eq!(description_from_block(&data), "中文名");
    }

    #[test]
    fn success_is_judged_by_file_version_not_description() {
        // 翻译表指向的组没有 FileVersion → 继续试 040904B0（有 FileVersion）→ 用它的描述
        let data = block(
            &[("080404B0", &[("FileDescription", "中文名")]), ("040904B0", &[("FileDescription", "English"), ("FileVersion", "1.0")])],
            Some((0x0804, 0x04B0)),
        );
        assert_eq!(description_from_block(&data), "English");
    }

    #[test]
    fn last_attempt_wins_when_nothing_has_a_file_version() {
        // 都没有 FileVersion：描述取最后一次试的 04090000（不存在 → 空），哪怕 080404B0 有描述
        let data = block(&[("080404B0", &[("FileDescription", "中文名")])], Some((0x0804, 0x04B0)));
        assert_eq!(description_from_block(&data), "");
        // 04090000 有描述但没有 FileVersion：最后一次就是它
        let data = block(&[("04090000", &[("FileDescription", "Last")])], None);
        assert_eq!(description_from_block(&data), "Last");
    }

    #[test]
    fn missing_translation_defaults_to_040904e4() {
        let data = block(&[("040904E4", &[("FileDescription", "Latin"), ("FileVersion", "2")])], None);
        assert_eq!(var_entry(&data), 0x040904E4);
        assert_eq!(description_from_block(&data), "Latin");
    }

    #[test]
    fn signed_code_page_arithmetic() {
        // 代码页 65001（0xFDE9）读成有符号 short 是负数：(0x0409 << 16) + (-535) = 0x0408FDE9
        let data = block(&[("0408FDE9", &[("FileDescription", "Odd"), ("FileVersion", "1")])], Some((0x0409, 0xFDE9)));
        assert_eq!(var_entry(&data), 0x0408FDE9);
        assert_eq!(description_from_block(&data), "Odd");
    }
}
