//! 文本规则：.NET 字符串 / 路径函数在 Win32 上的等价物。归属 M-capture；apps、promote 只读调用。
//!
//! appId 是数据库里的持久键（app_id、excluded_apps、按应用的设置），这里任何一处和 C# 不同，历史数据和排除规则就对不上。
//! 所以一律照 .NET Framework 4.x 的行为，不要「顺手修好」：
//! - `to_lower_invariant`：String.ToLowerInvariant ≈ LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE)（不能用 str::to_lowercase，
//!   ASCII 以外偶有差异，例如 'İ'）。
//! - `compare_current_culture_ignore_case`：StringComparer.CurrentCultureIgnoreCase（应用列表排序，中文区域按拼音）。
//! - `equals_ordinal_ignore_case`：StringComparison.OrdinalIgnoreCase。
//! - `file_name` / `extension` / `file_name_without_extension`：Path.GetFileName 等（.NET Framework 也按 ':' 切）。
//!
//! 现在是原型实现（S0 搬进来的），M-capture 负责逐项核对、补测试。
use std::cmp::Ordering;
use windows::core::PCWSTR;
use windows::Win32::Foundation::LPARAM;
use windows::Win32::Globalization::{
    CompareStringEx, CompareStringOrdinal, LCMapStringEx, CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN, LCMAP_LOWERCASE,
    LINGUISTIC_IGNORECASE, LOCALE_NAME_INVARIANT,
};

/// String.ToLowerInvariant。
pub fn to_lower_invariant(text: &str) -> String {
    let source: Vec<u16> = text.encode_utf16().collect();
    if source.is_empty() {
        return String::new();
    }
    unsafe {
        let length = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, &source, None, None, None, LPARAM(0));
        if length <= 0 {
            return text.to_lowercase();
        }
        let mut target = vec![0u16; length as usize];
        let written = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, &source, Some(&mut target), None, None, LPARAM(0));
        if written <= 0 {
            return text.to_lowercase();
        }
        String::from_utf16_lossy(&target[..written as usize])
    }
}

/// StringComparer.CurrentCultureIgnoreCase.Compare（用户默认区域）。
pub fn compare_current_culture_ignore_case(left: &str, right: &str) -> Ordering {
    let a: Vec<u16> = left.encode_utf16().collect();
    let b: Vec<u16> = right.encode_utf16().collect();
    let result = unsafe { CompareStringEx(PCWSTR::null(), LINGUISTIC_IGNORECASE, &a, &b, None, None, None) };
    match result {
        CSTR_LESS_THAN => Ordering::Less,
        CSTR_EQUAL => Ordering::Equal,
        CSTR_GREATER_THAN => Ordering::Greater,
        _ => left.cmp(right),
    }
}

/// String.Equals(a, b, StringComparison.OrdinalIgnoreCase)。
pub fn equals_ordinal_ignore_case(left: &str, right: &str) -> bool {
    let a: Vec<u16> = left.encode_utf16().collect();
    let b: Vec<u16> = right.encode_utf16().collect();
    unsafe { CompareStringOrdinal(&a, &b, true) == CSTR_EQUAL }
}

/// Path.GetFileName（.NET Framework：最后一个 '\\'、'/' 或 ':' 之后的部分）。
pub fn file_name(path: &str) -> &str {
    match path.rfind(['\\', '/', ':']) {
        Some(index) => &path[index + 1..],
        None => path,
    }
}

/// Path.GetExtension：含点；最后一个点在最后一个分隔符之后才算；点在末尾时是空串。
pub fn extension(path: &str) -> &str {
    let name = file_name(path);
    match name.rfind('.') {
        Some(index) if index + 1 < name.len() => &name[index..],
        _ => "",
    }
}

/// Path.GetFileNameWithoutExtension。
pub fn file_name_without_extension(path: &str) -> &str {
    let name = file_name(path);
    match name.rfind('.') {
        Some(index) => &name[..index],
        None => name,
    }
}

/// 以 NUL 结尾的 UTF-16（传给 Win32 的 PCWSTR）。
pub fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// UTF-16 → String（到第一个 NUL 为止；孤立代理项换成 U+FFFD，和 C# 写 stdout 时 UTF-8 编码器的替换一致）。
pub fn from_wide(units: &[u16]) -> String {
    let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lower_invariant_matches_dotnet_for_common_names() {
        assert_eq!(to_lower_invariant("Code.EXE"), "code.exe");
        assert_eq!(to_lower_invariant("微信.exe"), "微信.exe");
        assert_eq!(to_lower_invariant(""), "");
    }

    #[test]
    fn path_parts() {
        assert_eq!(file_name(r"C:\Program Files\App\App.exe"), "App.exe");
        assert_eq!(file_name("C:App.exe"), "App.exe");
        assert_eq!(extension(r"C:\a.b\c"), "");
        assert_eq!(extension(r"C:\a\c.EXE"), ".EXE");
        assert_eq!(extension(r"C:\a\c."), "");
        assert_eq!(file_name_without_extension(r"C:\a\My App.lnk"), "My App");
    }

    #[test]
    fn ordinal_ignore_case() {
        assert!(equals_ordinal_ignore_case("Code.exe", "code.EXE"));
        assert!(!equals_ordinal_ignore_case("code.exe", "code.ex"));
    }
}
