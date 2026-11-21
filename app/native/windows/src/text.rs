//! 文本规则：.NET Framework 4.x 字符串 / 路径函数在 Win32 上的等价物。归属 M-capture；apps、promote 只读调用。
//!
//! appId 是数据库里的持久键（app_id、excluded_apps、按应用的设置），这里任何一处和 C# 不同，历史数据和排除规则就对不上。
//! 所以一律照 .NET Framework 4.x 的行为，不要「顺手修好」：
//! - `to_lower_invariant`：String.ToLowerInvariant。.NET Framework 的 TextInfo.Invariant.ToLower 走
//!   LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE)（不加 LCMAP_LINGUISTIC_CASING）。不能用 str::to_lowercase：
//!   'İ'、'Ω'（U+2126）、'K'（U+212A）、增补平面字符等都和 .NET 不同（见测试）。
//! - `compare_current_culture_ignore_case`：StringComparer.CurrentCultureIgnoreCase。.NET 的 CompareInfo.Compare(IgnoreCase)
//!   传给 CompareStringEx 的是 NORM_LINGUISTIC_CASING | NORM_IGNORECASE（GetNativeCompareFlags），区域是进程第一次用到
//!   CurrentCulture 时的用户默认区域（之后缓存，不跟着系统设置变）——中文区域按拼音排。
//! - `equals_ordinal_ignore_case`：String.Equals(a, b, StringComparison.OrdinalIgnoreCase)：UTF-16 长度不同直接不等，
//!   否则逐个 UTF-16 单元按系统大写表比（CompareStringOrdinal(bIgnoreCase)）。
//! - `file_name` / `extension` / `file_name_without_extension`：Path.GetFileName 等（.NET Framework 也按 ':' 切）。
//!   .NET 遇到非法路径字符（'"' '<' '>' '|' 和 U+0000–U+001F）会抛 ArgumentException，这里由调用方先用
//!   `has_illegal_path_chars` 判断（frontmost / listInstalledApps 都把这种情况当成「没有 appId」）。
//!
//! 和 .NET 逐项对照的实测见本文件的测试（常规测试里是从 C# 基线取的固定样例；`parity_*` 是 #[ignore] 的全量对照，
//! 要先用 C# 生成数据，做法见各测试的注释）。
use std::cmp::Ordering;
use std::sync::OnceLock;
use windows::core::PCWSTR;
use windows::Win32::Foundation::LPARAM;
use windows::Win32::Globalization::{
    CompareStringEx, CompareStringOrdinal, GetUserDefaultLocaleName, LCMapStringEx, CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN,
    LCMAP_LOWERCASE, LOCALE_NAME_INVARIANT, NORM_IGNORECASE, NORM_LINGUISTIC_CASING,
};

/// String.ToLowerInvariant。
pub fn to_lower_invariant(text: &str) -> String {
    // .NET 的 ASCII 快路径和 LCMapStringEx 结果相同；这里也先走快路径，省一次系统调用
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let source: Vec<u16> = text.encode_utf16().collect();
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

/// .NET 的 CultureInfo.CurrentCulture 第一次用到时取用户默认区域并一直缓存；这里同样只取一次。
fn current_culture_name() -> &'static [u16] {
    static NAME: OnceLock<Vec<u16>> = OnceLock::new();
    NAME.get_or_init(|| {
        let mut buffer = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH
        let length = unsafe { GetUserDefaultLocaleName(&mut buffer) };
        if length <= 0 {
            // 取不到时 .NET 退回 Invariant（空名字）
            vec![0]
        } else {
            buffer[..length as usize].to_vec()
        }
    })
}

/// StringComparer.CurrentCultureIgnoreCase.Compare（listInstalledApps 的排序）。
pub fn compare_current_culture_ignore_case(left: &str, right: &str) -> Ordering {
    compare_ignore_case_with_locale(PCWSTR(current_culture_name().as_ptr()), left, right)
}

/// 同上，区域显式给定（测试用，结果不随运行测试的机器变化）。
pub fn compare_ignore_case_with_locale(locale: PCWSTR, left: &str, right: &str) -> Ordering {
    let a: Vec<u16> = left.encode_utf16().collect();
    let b: Vec<u16> = right.encode_utf16().collect();
    let result = unsafe { CompareStringEx(locale, NORM_LINGUISTIC_CASING | NORM_IGNORECASE, &a, &b, None, None, None) };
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
    if a.len() != b.len() {
        return false;
    }
    unsafe { CompareStringOrdinal(&a, &b, true) == CSTR_EQUAL }
}

/// .NET Framework 的 Path.CheckInvalidPathChars：路径里有这些字符时 Path.GetFileName / GetExtension 等抛 ArgumentException，
/// File.Exists 返回 false。
pub fn has_illegal_path_chars(path: &str) -> bool {
    path.chars().any(|c| matches!(c, '"' | '<' | '>' | '|') || (c as u32) < 32)
}

/// Path.GetFileName（.NET Framework：最后一个 '\\'、'/' 或 ':' 之后的部分）。调用方负责先排除非法路径字符。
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
        assert_eq!(to_lower_invariant("ÀÉÎÕÜ.EXE"), "àéîõü.exe");
        assert_eq!(to_lower_invariant(""), "");
    }

    /// 和 str::to_lowercase 不同、取自 C# 基线（.NET Framework 4.8 ToLowerInvariant，Windows 11 26340）的样例。
    #[test]
    fn lower_invariant_differs_from_rust_where_dotnet_does() {
        // 'İ'（U+0130）：Rust 变成 "i̇"（两个码点），.NET Invariant 不转
        assert_eq!(to_lower_invariant("İ"), "İ");
        // 开尔文符号、欧姆符号、埃符号、大写 ẞ、ǅ（首字母大写形）：.NET 不转（Rust 转成 k / ω / å / ß / ǆ）
        assert_eq!(to_lower_invariant("\u{212A}\u{2126}\u{212B}\u{1E9E}\u{1C5}"), "\u{212A}\u{2126}\u{212B}\u{1E9E}\u{1C5}");
        // 切罗基文、格鲁吉亚 Mtavruli、Adlam：.NET 不转
        assert_eq!(to_lower_invariant("\u{13A0}\u{1C90}\u{1E900}"), "\u{13A0}\u{1C90}\u{1E900}");
        // 末尾的 Σ：Rust 按上下文变成 ς，.NET 一律 σ
        assert_eq!(to_lower_invariant("ΟΔΟΣ"), "οδοσ");
        // 这些两边一样：德瑟雷特字母（增补平面）、罗马数字、带圈字母、全角
        assert_eq!(to_lower_invariant("\u{10400}\u{2160}\u{24B6}\u{FF21}Ǆ"), "\u{10428}\u{2170}\u{24D0}\u{FF41}ǆ");
    }

    #[test]
    fn path_parts() {
        assert_eq!(file_name(r"C:\Program Files\App\App.exe"), "App.exe");
        assert_eq!(file_name("C:App.exe"), "App.exe");
        assert_eq!(file_name("App.exe"), "App.exe");
        assert_eq!(file_name(r"C:\dir\"), "");
        assert_eq!(file_name("/a/b.exe"), "b.exe");
        assert_eq!(extension(r"C:\a.b\c"), "");
        assert_eq!(extension(r"C:\a\c.EXE"), ".EXE");
        assert_eq!(extension(r"C:\a\c."), "");
        assert_eq!(extension(r"C:\a\.exe"), ".exe");
        assert_eq!(extension("a.tar.gz"), ".gz");
        assert_eq!(file_name_without_extension(r"C:\a\My App.lnk"), "My App");
        assert_eq!(file_name_without_extension(r"C:\a\My.App."), "My.App");
        assert_eq!(file_name_without_extension(r"C:\a\NoExt"), "NoExt");
    }

    #[test]
    fn illegal_path_chars_follow_dotnet_framework() {
        assert!(!has_illegal_path_chars(r"C:\Program Files (x86)\a b\c.exe"));
        assert!(!has_illegal_path_chars(r"\\?\C:\a*?.exe")); // '*' '?' 不在 GetFileName 的检查范围内
        for bad in ["a\"b", "a<b", "a>b", "a|b", "a\tb", "a\u{0}b", "a\u{1f}b"] {
            assert!(has_illegal_path_chars(bad), "{bad:?}");
        }
        assert!(!has_illegal_path_chars("a\u{7f}b"));
    }

    #[test]
    fn ordinal_ignore_case() {
        assert!(equals_ordinal_ignore_case("Code.exe", "code.EXE"));
        assert!(!equals_ordinal_ignore_case("code.exe", "code.ex"));
        assert!(equals_ordinal_ignore_case("ÄPFEL", "äpfel"));
        // 'ß' 的大写不是 "SS"（序数比较逐个单元，长度不同就不等）
        assert!(!equals_ordinal_ignore_case("STRASSE", "straße"));
        assert!(equals_ordinal_ignore_case("", ""));
    }

    #[test]
    fn current_culture_compare_is_case_insensitive_and_linguistic() {
        assert_eq!(compare_current_culture_ignore_case("apple", "APPLE"), Ordering::Equal);
        assert_eq!(compare_current_culture_ignore_case("apple", "Banana"), Ordering::Less);
        assert_eq!(compare_current_culture_ignore_case("Zoom", "alpha"), Ordering::Greater);
        assert_eq!(compare_current_culture_ignore_case("", "a"), Ordering::Less);
        // 语言学比较，不是按码点：'É' 排在 'F' 前面（码点 0xC9 > 'F'）
        assert_eq!(compare_current_culture_ignore_case("Éclair", "Fig"), Ordering::Less);
        // 全角和半角不相等（只忽略大小写，不忽略宽度）。C# 基线如此；S0 原来用的 LINGUISTIC_IGNORECASE 会判成相等
        assert_eq!(compare_current_culture_ignore_case("a", "ａ"), Ordering::Less);
        assert_eq!(compare_current_culture_ignore_case("Ｆｕｌｌ", "Full"), Ordering::Greater);
    }

    /// 全量对照：C# 基线逐个 UTF-16 单元输出 ToLowerInvariant / ToUpperInvariant / OrdinalIgnoreCase 的结果，这里逐项比。
    /// 数据由 scratchpad 里的 text-parity.cs 生成，路径放环境变量 SCREENMEMO_TEXT_PARITY（见该文件的说明）。
    #[test]
    #[ignore]
    fn parity_with_dotnet_dump() {
        let path = std::env::var("SCREENMEMO_TEXT_PARITY").expect("SCREENMEMO_TEXT_PARITY");
        let data = std::fs::read_to_string(path).expect("read dump");
        let mut checked = 0usize;
        let mut failures = Vec::new();
        for line in data.lines() {
            let fields: Vec<&str> = line.split('\t').collect();
            match fields[0] {
                // L <输入 hex> <输出 hex>：ToLowerInvariant（输入是合法 UTF-16 的字符串）
                "L" => {
                    let input = decode_hex(fields[1]);
                    let expected = decode_hex(fields[2]);
                    let actual = to_lower_invariant(&input);
                    if actual != expected {
                        failures.push(format!("lower {:?}: dotnet {:?} rust {:?}", input, expected, actual));
                    }
                }
                // E <a hex> <b hex> <0|1>：String.Equals(a, b, OrdinalIgnoreCase)
                "E" => {
                    let a = decode_hex(fields[1]);
                    let b = decode_hex(fields[2]);
                    let expected = fields[3] == "1";
                    if equals_ordinal_ignore_case(&a, &b) != expected {
                        failures.push(format!("equals {:?} {:?}: dotnet {}", a, b, expected));
                    }
                }
                // C <a hex> <b hex> <-1|0|1>：StringComparer.CurrentCultureIgnoreCase.Compare 的符号
                "C" => {
                    let a = decode_hex(fields[1]);
                    let b = decode_hex(fields[2]);
                    let expected = match fields[3] {
                        "-1" => Ordering::Less,
                        "0" => Ordering::Equal,
                        _ => Ordering::Greater,
                    };
                    let actual = compare_current_culture_ignore_case(&a, &b);
                    if actual != expected {
                        failures.push(format!("compare {:?} {:?}: dotnet {:?} rust {:?}", a, b, expected, actual));
                    }
                }
                _ => continue,
            }
            checked += 1;
        }
        eprintln!("checked {checked}, failures {}", failures.len());
        for failure in failures.iter().take(50) {
            eprintln!("{failure}");
        }
        assert!(failures.is_empty());
        assert!(checked > 0);
    }

    fn decode_hex(text: &str) -> String {
        let units: Vec<u16> = text.split(',').filter(|part| !part.is_empty()).map(|part| u16::from_str_radix(part, 16).unwrap()).collect();
        String::from_utf16(&units).expect("valid UTF-16")
    }
}
