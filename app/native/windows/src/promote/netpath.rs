//! .NET Framework 4.8 的 Path.IsPathRooted、Path.GetFullPath 和 Guid.TryParse 里，NotifyIconSettings 用得到的那部分，
//! 逐项照搬。归属 M-promote，只给 promote.rs 用。
//!
//! 为什么要自己写一遍：C# 的 SamePath = NormalizePath(GetFullPath + TrimEnd) 后 OrdinalIgnoreCase；IsPathRooted 在 try 之外，
//! 非法字符抛出的 ArgumentException 会冲出 PromoteOwnEntries 的单条目 catch，让整次提升变成 promote-unavailable——
//! 这些边角要和 C# 完全一样，就得知道 .NET 在哪一步、抛什么。
//!
//! **C# 助手走的是 legacy 路径处理**：csc 编出来的 exe 没有 TargetFrameworkAttribute，AppContext 按 4.0 的兼容行为，
//! UseLegacyPathHandling、BlockLongPaths 都是 true（和 C# 基线逐条实测确认：\\?\ 和 \\.\C:\ 开头的路径一律不算合法路径、
//! 规范化后 ≥ 260 个字符的路径也不算、设备路径里的非法字符照样抛）。所以这里移植的是 Path.LegacyNormalizePath 和老的
//! PathHelper（MAX_PATH 缓冲区、边扫边展开 8.3 短名、Fixup），不是 4.6.2 以后的新实现。
//!
//! 全部按 UTF-16 码元处理：.NET 的字符串就是 UTF-16，下标语义（path[1] == ':' 之类）要一致，孤立代理项也原样保留。
use windows::core::{GUID, PCWSTR};
use windows::Win32::Foundation::{
    GetLastError, ERROR_ACCESS_DENIED, ERROR_FILENAME_EXCED_RANGE, ERROR_FILE_NOT_FOUND, ERROR_OPERATION_ABORTED, ERROR_PATH_NOT_FOUND,
};
use windows::Win32::Storage::FileSystem::{GetFullPathNameW, GetLongPathNameW};

/// C# 代码里抛出的 .NET 异常的种类。各层 catch 的类型不同，调用方据此决定接不接住：
/// NormalizePath 接住 Argument / NotSupported / PathTooLong / Security；PromoteOwnEntries 的单条目 catch 接住
/// Io / UnauthorizedAccess / Security；其余一路冲到后台线程的 catch (Exception)，结果是 promote-unavailable。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Thrown {
    /// ArgumentException（含 ArgumentOutOfRangeException）
    Argument,
    /// NotSupportedException
    NotSupported,
    /// PathTooLongException（是 IOException 的子类，但 NormalizePath 先接住了）
    PathTooLong,
    /// System.Security.SecurityException
    Security,
    /// UnauthorizedAccessException
    UnauthorizedAccess,
    /// IOException 及其子类（FileNotFound、DirectoryNotFound、DriveNotFound…）
    Io,
    /// 其他（OperationCanceledException、COMException、OutOfMemoryException…）
    Other,
}

const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
const COLON: u16 = b':' as u16;
const DOT: u16 = b'.' as u16;
const SPACE: u16 = b' ' as u16;
const TILDE: u16 = b'~' as u16;

/// Path.MaxPath（legacy、BlockLongPaths 时的上限，也是 PathHelper 栈缓冲区的大小）。
const MAX_PATH: usize = 260;
/// Path.MaxDirectoryLength。
const MAX_DIRECTORY_LENGTH: isize = 255;
/// Path.TrimEndChars（LegacyNormalizePath 先从末尾去掉这些）。
const TRIM_END_CHARS: [u16; 8] = [0x9, 0xA, 0xB, 0xC, 0xD, 0x20, 0x85, 0xA0];

fn is_separator(c: u16) -> bool {
    c == BACKSLASH || c == SLASH
}

/// PathInternal.InvalidPathChars：" < > | 和 U+0000–U+001F。
fn is_invalid_path_char(c: u16) -> bool {
    c < 32 || c == b'"' as u16 || c == b'<' as u16 || c == b'>' as u16 || c == b'|' as u16
}

/// PathInternal.IsValidDriveChar：只认 ASCII 字母。
fn is_valid_drive_char(c: u16) -> bool {
    (b'A' as u16..=b'Z' as u16).contains(&c) || (b'a' as u16..=b'z' as u16).contains(&c)
}

/// Char.IsWhiteSpace（Zs / Zl / Zp 加 \t\n\v\f\r、U+0085、U+00A0；和 Unicode White_Space 属性同一组）。
fn is_white_space(c: u16) -> bool {
    char::from_u32(u32::from(c)).is_some_and(char::is_whitespace)
}

/// Path.IsPathRooted，含它开头的 CheckInvalidPathChars：legacy 下设备路径也查，有非法字符就抛 ArgumentException
/// （NotifyIconSettings.NormalizePath 在 try 之外调用它，这个异常会一路冲出去）。
pub fn is_path_rooted(path: &[u16]) -> Result<bool, Thrown> {
    if path.iter().any(|&c| is_invalid_path_char(c)) {
        return Err(Thrown::Argument);
    }
    Ok((!path.is_empty() && is_separator(path[0])) || (path.len() >= 2 && path[1] == COLON))
}

/// Path.GetFullPath（.NET Framework 4.8、legacy 路径处理、BlockLongPaths）：LegacyNormalizePath(path, fullCheck: true, 260)，
/// 再 FileIOPermission.QuickDemand → EmulateFileIOPermissionChecks（legacy 下所有路径都查通配符和冒号）。
pub fn get_full_path(path: &[u16]) -> Result<Vec<u16>, Thrown> {
    let full = legacy_normalize_path(path, MAX_PATH)?;
    if has_wild_card_characters(&full) {
        return Err(Thrown::Argument);
    }
    if has_invalid_volume_separator(&full) {
        return Err(Thrown::NotSupported);
    }
    Ok(full)
}

/// PathInternal.HasWildCardCharacters（legacy：从头查起，所以 \\?\ 的 '?' 也算）。
fn has_wild_card_characters(path: &[u16]) -> bool {
    path.iter().any(|&c| c == b'*' as u16 || c == b'?' as u16)
}

/// PathInternal.PathStartSkip：只有空格后面是分隔符或「盘符:」时才跳过开头的空格。
fn path_start_skip(path: &[u16]) -> usize {
    let mut start = 0;
    while start < path.len() && path[start] == SPACE {
        start += 1;
    }
    // C# 原文是 `a && b || c`，按优先级就是 (a && b) || c
    if (start > 0 && start < path.len() && is_separator(path[start]))
        || (start + 1 < path.len() && path[start + 1] == COLON && is_valid_drive_char(path[start]))
    {
        return start;
    }
    0
}

/// PathInternal.HasInvalidVolumeSeparator（legacy：不认扩展前缀）：冒号开头、盘符不是字母、或者盘符之后还有冒号。
fn has_invalid_volume_separator(path: &[u16]) -> bool {
    let start = path_start_skip(path);
    (path.len() > start && path[start] == COLON)
        || (path.len() >= start + 2 && path[start + 1] == COLON && !is_valid_drive_char(path[start]))
        || (path.len() > start + 2 && path[start + 2..].contains(&COLON))
}

/// 老的 System.IO.PathHelper：路径不到 MAX_PATH 时用 260 个字符的栈缓冲区，否则用 path.Length + 260 的 StringBuilder；
/// Append 超出容量抛 PathTooLongException；GetFullPathName / TryExpandShortFileName / Fixup 照搬。
struct PathBuffer {
    chars: Vec<u16>,
    /// useStackAlloc
    stack: bool,
    /// m_capacity
    capacity: usize,
    /// m_maxPath
    max_path: usize,
    /// doNotTryExpandShortFileName：展开时报过「找不到」，之后不再试（GetFullPathName 和 Fixup 会清掉）
    no_expand: bool,
}

impl PathBuffer {
    fn new(path_length: usize, max_path_length: usize) -> Self {
        // C#：path.Length + 1 <= MaxPath
        let stack = path_length < MAX_PATH;
        PathBuffer {
            chars: Vec::with_capacity(MAX_PATH),
            stack,
            capacity: if stack { MAX_PATH } else { path_length + MAX_PATH },
            max_path: if stack { MAX_PATH } else { max_path_length },
            no_expand: false,
        }
    }

    fn len(&self) -> usize {
        self.chars.len()
    }

    fn append(&mut self, c: u16) -> Result<(), Thrown> {
        if self.chars.len() + 1 >= self.capacity {
            return Err(Thrown::PathTooLong);
        }
        self.chars.push(c);
        Ok(())
    }

    /// PathHelper.GetFullPathName：结果 ≥ MAX_PATH 抛 PathTooLong；失败按 GetLastError 抛（StringBuilder 版先看长度）。
    fn get_full_path_name(&mut self) -> Result<usize, Thrown> {
        match full_path_name(&self.chars) {
            Ok(full) => {
                if full.len() >= self.max_path {
                    return Err(Thrown::PathTooLong);
                }
                self.no_expand = false;
                self.chars = full;
                Ok(self.chars.len())
            }
            Err(error) => {
                if !self.stack && self.chars.len() >= self.max_path {
                    return Err(Thrown::PathTooLong);
                }
                Err(win_io_error(error))
            }
        }
    }

    /// PathHelper.TryExpandShortFileName：GetLongPathNameW 展开整个缓冲区；找不到（FILE / PATH_NOT_FOUND）就记下以后不再试。
    fn try_expand_short_file_name(&mut self) -> Result<bool, Thrown> {
        if self.no_expand {
            return Ok(false);
        }
        if self.stack {
            // 输出缓冲区 MAX_PATH 个字符：放不下时返回的是所需大小（≥ 261），一样按 PathTooLong
            let (result, output) = match long_path_name(&self.chars, MAX_PATH) {
                Ok(found) => found,
                Err(error) => return Ok(self.not_expanded(error)),
            };
            if result >= MAX_PATH {
                return Err(Thrown::PathTooLong);
            }
            self.chars = output[..result].to_vec();
            return Ok(true);
        }
        // StringBuilder 版：超过 MAX_PATH 先加 \\?\ 前缀（UNC 是 \\?\UNC\），结果长度一律减 4（UNC 也只减 4，照搬）
        let original = self.chars.clone();
        let added_prefix = original.len() > MAX_PATH;
        let input = if added_prefix { add_long_path_prefix(&original) } else { original };
        let (mut result, output) = match long_path_name(&input, self.capacity) {
            Ok(found) => found,
            Err(error) => return Ok(self.not_expanded(error)),
        };
        if added_prefix {
            result = result.wrapping_sub(4);
        }
        if result >= self.max_path {
            return Err(Thrown::PathTooLong);
        }
        let end = output.iter().position(|&c| c == 0).unwrap_or(output.len());
        self.chars = remove_long_path_prefix(&output[..end]);
        Ok(true)
    }

    fn not_expanded(&mut self, error: u32) -> bool {
        if error == ERROR_FILE_NOT_FOUND.0 || error == ERROR_PATH_NOT_FOUND.0 {
            self.no_expand = true;
        }
        false
    }

    /// PathHelper.Fixup：去掉最后一段，展开前面的部分（只试这一次），再接回 '\' 和最后一段。
    fn fixup(&mut self, saved_length: usize, last_slash: usize) -> Result<(), Thrown> {
        let saved = self.chars[last_slash + 1..last_slash + 1 + saved_length].to_vec();
        self.chars.truncate(last_slash);
        self.no_expand = false;
        self.try_expand_short_file_name()?;
        self.append(BACKSLASH)?;
        if self.chars.len() + saved_length >= self.max_path {
            return Err(Thrown::PathTooLong);
        }
        self.chars.extend_from_slice(&saved);
        Ok(())
    }

    /// PathHelper.OrdinalStartsWith。
    fn starts_with(&self, prefix: &str, ignore_case: bool) -> bool {
        let prefix: Vec<u16> = prefix.encode_utf16().collect();
        if self.chars.len() < prefix.len() {
            return false;
        }
        let head = &self.chars[..prefix.len()];
        if ignore_case {
            head.iter().zip(&prefix).all(|(&a, &b)| ascii_upper(a) == ascii_upper(b))
        } else {
            head == prefix.as_slice()
        }
    }
}

/// 只用来比较 ASCII 前缀（"\\?\globalroot"）：非 ASCII 字符不会等于 ASCII 字母。
fn ascii_upper(c: u16) -> u16 {
    if (b'a' as u16..=b'z' as u16).contains(&c) {
        c - 32
    } else {
        c
    }
}

/// Path.AddLongPathPrefix。
fn add_long_path_prefix(path: &[u16]) -> Vec<u16> {
    let extended: Vec<u16> = r"\\?\".encode_utf16().collect();
    if path.starts_with(&extended) {
        return path.to_vec();
    }
    if path.starts_with(&[BACKSLASH, BACKSLASH]) {
        let mut prefixed: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
        prefixed.extend_from_slice(&path[2..]);
        return prefixed;
    }
    let mut prefixed = extended;
    prefixed.extend_from_slice(path);
    prefixed
}

/// Path.RemoveLongPathPrefix（StringBuilder 版）：\\?\UNC\（不分大小写）去掉下标 2 起的 6 个字符，\\?\ 去掉前 4 个。
fn remove_long_path_prefix(path: &[u16]) -> Vec<u16> {
    let extended: Vec<u16> = r"\\?\".encode_utf16().collect();
    if !path.starts_with(&extended) {
        return path.to_vec();
    }
    let unc: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
    if path.len() >= unc.len() && path[..unc.len()].iter().zip(&unc).all(|(&a, &b)| ascii_upper(a) == ascii_upper(b)) {
        let mut stripped = path[..2].to_vec();
        stripped.extend_from_slice(&path[8..]);
        return stripped;
    }
    path[4..].to_vec()
}

/// Path.LegacyNormalizePath(path, fullCheck: true, maxPathLength, expandShortPaths: true)。
fn legacy_normalize_path(path: &[u16], max_path_length: usize) -> Result<Vec<u16>, Thrown> {
    // fullCheck：先去掉末尾的空白，再查非法字符
    let mut end = path.len();
    while end > 0 && TRIM_END_CHARS.contains(&path[end - 1]) {
        end -= 1;
    }
    let path = &path[..end];
    if path.iter().any(|&c| is_invalid_path_char(c)) {
        return Err(Thrown::Argument);
    }

    let mut buffer = PathBuffer::new(path.len(), max_path_length);
    let mut index = 0usize;
    let mut num_spaces = 0usize;
    let mut num_dots = 0usize;
    let mut fixup_directory_separator = false;
    // 上一个目录或卷分隔符以来「有意义」的字符数（不算可能被去掉的点和空格）
    let mut num_sig_chars = 0usize;
    let mut last_sig_char: isize = -1;
    // 这一段以卷分隔符开头：拒绝 "c:..."
    let mut started_with_volume_separator = false;
    let mut first_segment = true;
    let mut last_directory_separator_pos: isize = 0;
    let mut might_be_short_file_name = false;

    // \\foo.cs\bar.cs 保持原样，不变成 \foo.cs\bar.cs
    if !path.is_empty() && is_separator(path[0]) {
        buffer.append(BACKSLASH)?;
        index += 1;
        last_sig_char = 0;
    }

    while index < path.len() {
        let current = path[index];
        if is_separator(current) {
            if num_sig_chars == 0 {
                if num_dots > 0 {
                    num_dots = normalize_dots(path, last_sig_char, num_dots, started_with_volume_separator)?;
                    if num_dots == 2 {
                        buffer.append(DOT)?;
                    }
                    buffer.append(DOT)?;
                    fixup_directory_separator = false;
                }
                // " \\server\share" 这种
                if num_spaces > 0 && first_segment && index + 1 < path.len() && is_separator(path[index + 1]) {
                    buffer.append(BACKSLASH)?;
                }
            }
            num_dots = 0;
            num_spaces = 0; // 去掉段尾的空格
            if !fixup_directory_separator {
                fixup_directory_separator = true;
                buffer.append(BACKSLASH)?;
            }
            num_sig_chars = 0;
            last_sig_char = index as isize;
            started_with_volume_separator = false;
            first_segment = false;
            // 8.3 短名要尽早展开（后面的部分可能还不存在）
            if might_be_short_file_name {
                buffer.try_expand_short_file_name()?;
                might_be_short_file_name = false;
            }
            let this_pos = buffer.len() as isize - 1;
            if this_pos - last_directory_separator_pos > MAX_DIRECTORY_LENGTH {
                return Err(Thrown::PathTooLong);
            }
            last_directory_separator_pos = this_pos;
        } else if current == DOT {
            // 只有分隔符后面的一串点才缩成两个（a...b 是合法的文件名）
            num_dots += 1;
        } else if current == SPACE {
            num_spaces += 1;
        } else {
            if current == TILDE {
                might_be_short_file_name = true;
            }
            fixup_directory_separator = false;
            // 拒绝 "C:...\foo" 和 "C  :\foo"
            if first_segment && current == COLON {
                let drive_letter = if index > 0 { path[index - 1] } else { SPACE };
                if !(num_dots == 0 && num_sig_chars >= 1 && drive_letter != SPACE) {
                    return Err(Thrown::Argument);
                }
                started_with_volume_separator = true;
                // " c:" 要能用（不能把 "  foo::$DATA" 也修了）
                if num_sig_chars > 1 {
                    let space_count = buffer.chars.iter().take_while(|&&c| c == SPACE).count();
                    if num_sig_chars - space_count == 1 {
                        buffer.chars.clear();
                        buffer.append(drive_letter)?;
                    }
                }
                num_sig_chars = 0;
            } else {
                num_sig_chars += 1 + num_dots + num_spaces;
            }
            // 把上一个有意义的字符以来攒着的点和空格原样补上
            if num_dots > 0 || num_spaces > 0 {
                let count = if last_sig_char >= 0 { index as isize - last_sig_char - 1 } else { index as isize };
                for offset in 0..count.max(0) {
                    buffer.append(path[(last_sig_char + 1 + offset) as usize])?;
                }
                num_dots = 0;
                num_spaces = 0;
            }
            buffer.append(current)?;
            last_sig_char = index as isize;
        }
        index += 1;
    }

    if buffer.len() as isize - 1 - last_directory_separator_pos > MAX_DIRECTORY_LENGTH {
        return Err(Thrown::PathTooLong);
    }

    // 去掉文件名、目录名末尾的点和空格，但 "C:\foo\.." 要正确处理，"C:\foo\." → "C:\foo"，"C:\." → "C:\"
    if num_sig_chars == 0 && num_dots > 0 {
        num_dots = normalize_dots(path, last_sig_char, num_dots, started_with_volume_separator)?;
        if num_dots == 2 {
            buffer.append(DOT)?;
        }
        buffer.append(DOT)?;
    }

    if buffer.len() == 0 {
        return Err(Thrown::Argument);
    }
    // 不接受 URL（区分大小写）
    if buffer.starts_with("http:", false) || buffer.starts_with("file:", false) {
        return Err(Thrown::Argument);
    }
    // 最后一段里有 '~' 也展开
    if might_be_short_file_name {
        buffer.try_expand_short_file_name()?;
    }

    let result = buffer.get_full_path_name()?;

    // GetFullPathName 可能拼进了短名形式的当前目录：整条路径里有 '~' 就再展开一次；展开不了就只展开父目录（Fixup）
    if buffer.chars.contains(&TILDE) && !buffer.try_expand_short_file_name()? {
        if let Some(last_slash) = buffer.chars.iter().rposition(|&c| c == BACKSLASH) {
            if buffer.len() >= max_path_length {
                return Err(Thrown::PathTooLong);
            }
            let saved_length = buffer.len() - last_slash - 1;
            buffer.fixup(saved_length, last_slash)?;
        }
    }

    // \\、\\server、\\server\ 这类不完整的 UNC 和 \\?\GLOBALROOT 一律拒绝（只能在规范化之后查）。
    // 扫描的上界是 GetFullPathName 的结果长度（之后的展开可能改了缓冲区长度，.NET 也是这样；越界的位置按 NUL 算）
    if result != 0 && buffer.len() > 1 && buffer.chars[0] == BACKSLASH && buffer.chars[1] == BACKSLASH {
        let mut start_index = 2;
        while start_index < result {
            let current = buffer.chars.get(start_index).copied().unwrap_or(0);
            start_index += 1;
            if current == BACKSLASH {
                break;
            }
        }
        if start_index == result {
            return Err(Thrown::Argument);
        }
        if buffer.starts_with(r"\\?\globalroot", true) {
            return Err(Thrown::Argument);
        }
    }

    if buffer.len() >= max_path_length {
        return Err(Thrown::PathTooLong);
    }
    Ok(buffer.chars)
}

/// LegacyNormalizePath 里一段只有点（和空格）时的规则：只允许「点+ 空格*」，规范成 "." 或 ".."；返回规范后的点数。
fn normalize_dots(path: &[u16], last_sig_char: isize, num_dots: usize, started_with_volume_separator: bool) -> Result<usize, Thrown> {
    let start = (last_sig_char + 1) as usize;
    if path.get(start) != Some(&DOT) {
        return Err(Thrown::Argument);
    }
    if num_dots < 2 {
        return Ok(num_dots);
    }
    // 拒绝 "C:..."
    if started_with_volume_separator && num_dots > 2 {
        return Err(Thrown::Argument);
    }
    if path.get(start + 1) == Some(&DOT) {
        // 点中间夹了空格就不行
        if (start + 2..start + num_dots).any(|at| path.get(at) != Some(&DOT)) {
            return Err(Thrown::Argument);
        }
        return Ok(2);
    }
    Err(Thrown::Argument)
}

/// __Error.WinIOError 的异常种类：FileNotFound、DirectoryNotFound、DriveNotFound 和其余错误码都是 IOException 家族。
fn win_io_error(code: u32) -> Thrown {
    if code == ERROR_ACCESS_DENIED.0 {
        Thrown::UnauthorizedAccess
    } else if code == ERROR_FILENAME_EXCED_RANGE.0 {
        Thrown::PathTooLong
    } else if code == ERROR_OPERATION_ABORTED.0 {
        Thrown::Other
    } else {
        Thrown::Io
    }
}

/// GetFullPathNameW，缓冲区不够就按返回的大小扩；失败时返回 GetLastError。
fn full_path_name(path: &[u16]) -> Result<Vec<u16>, u32> {
    let mut input = path.to_vec();
    input.push(0);
    let mut buffer = vec![0u16; MAX_PATH + 1];
    loop {
        let result = unsafe { GetFullPathNameW(PCWSTR(input.as_ptr()), Some(&mut buffer), None) } as usize;
        if result == 0 {
            return Err(unsafe { GetLastError() }.0);
        }
        if result > buffer.len() {
            buffer = vec![0u16; result];
            continue;
        }
        buffer.truncate(result);
        return Ok(buffer);
    }
}

/// GetLongPathNameW，输出缓冲区 `capacity` 个字符（只调一次，和 PathHelper 一样）；返回 (返回值, 缓冲区)，失败时是错误码。
fn long_path_name(path: &[u16], capacity: usize) -> Result<(usize, Vec<u16>), u32> {
    let mut input = path.to_vec();
    input.push(0);
    let mut buffer = vec![0u16; capacity];
    let result = unsafe { GetLongPathNameW(PCWSTR(input.as_ptr()), Some(&mut buffer)) } as usize;
    if result == 0 {
        return Err(unsafe { GetLastError() }.0);
    }
    Ok((result, buffer))
}

/// Guid.TryParse（.NET Framework 4.8，GuidStyles.Any）用在「从 '{' 到第一个 '}'」的子串上。
/// 这样的子串里只有一个 '}'，X 格式（{0x…,{0x…}}）要两个，必然失败；没有 '-' 时走的正是 X 格式，所以只剩
/// 带花括号的 D 格式：总长 38、末位 '}'、'-' 在 9/14/19/24，各组按 ParseNumbers 的规则读十六进制——
/// 组首可以有 '+' 和 "0x"/"0X"（.NET Framework 的老毛病），'-' 不行，必须正好吃满该组的长度。
pub fn try_parse_braced_guid(text: &[u16]) -> Option<GUID> {
    // Guid.TryParse 先 Trim()：首尾是 '{' '}' 时什么也不去掉，照样写上
    let start = text.iter().position(|&c| !is_white_space(c))?;
    let end = text.iter().rposition(|&c| !is_white_space(c))? + 1;
    let guid = &text[start..end];
    if !guid.contains(&(b'-' as u16)) {
        return None; // 走 X 格式（或无格式），这样的子串里必然失败
    }
    if guid[0] != b'{' as u16 || guid.len() != 38 || guid[37] != b'}' as u16 {
        // '(' 开头的 P 格式和不带括号的 D 格式在这里到不了（子串以 '{' 开头）
        return None;
    }
    if [9, 14, 19, 24].iter().any(|&at| guid[at] != b'-' as u16) {
        return None;
    }
    let a = parse_hex_group(guid, 1, Some(8))?;
    let b = parse_hex_group(guid, 10, Some(4))?;
    let c = parse_hex_group(guid, 15, Some(4))?;
    let d = parse_hex_group(guid, 20, Some(4))?;
    let tail = parse_hex_group(guid, 25, None)?;
    if tail.1 != 12 {
        return None;
    }
    let (a, b, c, d, tail) = (a.0 as u32, b.0 as u16, c.0 as u16, d.0 as u16, tail.0);
    Some(GUID::from_values(
        a,
        b,
        c,
        [
            (d >> 8) as u8,
            d as u8,
            (tail >> 40) as u8,
            (tail >> 32) as u8,
            (tail >> 24) as u8,
            (tail >> 16) as u8,
            (tail >> 8) as u8,
            tail as u8,
        ],
    ))
}

/// ParseNumbers.StringToInt / StringToLong（radix 16，NoSpace）从 start 读一组；返回 (值, 吃掉的字符数)。
/// required 给了就必须正好吃这么多（Guid 的 StringToInt / StringToShort）；None 时由调用方检查（最后一组要 12）。
fn parse_hex_group(text: &[u16], start: usize, required: Option<usize>) -> Option<(u64, usize)> {
    let length = text.len();
    let mut index = start;
    if index >= length {
        return None;
    }
    if text[index] == b'-' as u16 {
        return None; // radix 16 不许负号：ArgumentException，TryParse 返回 false
    }
    if text[index] == b'+' as u16 {
        index += 1;
    }
    if index + 1 < length && text[index] == b'0' as u16 && (text[index + 1] == b'x' as u16 || text[index + 1] == b'X' as u16) {
        index += 2;
    }
    let digits_start = index;
    let mut value: u64 = 0;
    while index < length {
        let Some(digit) = char::from_u32(u32::from(text[index])).filter(char::is_ascii).and_then(|c| c.to_digit(16)) else {
            break;
        };
        // 定长分组最多 12 位，到不了溢出；超长输入在这之前就被总长 38 挡住了
        value = value.wrapping_mul(16).wrapping_add(u64::from(digit));
        index += 1;
    }
    if index == digits_start {
        return None; // Format_NoParsibleDigits
    }
    let consumed = index - start;
    if required.is_some_and(|required| consumed != required) {
        return None;
    }
    Some((value, consumed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn guid(text: &str) -> Option<String> {
        try_parse_braced_guid(&w(text)).map(|id| format!("{id:?}"))
    }

    #[test]
    fn braced_guid_accepts_the_standard_form_in_any_case() {
        let expected = Some("6D809377-6AF0-444B-8957-A3773F02200E".to_string());
        assert_eq!(guid("{6D809377-6AF0-444B-8957-A3773F02200E}"), expected);
        assert_eq!(guid("{6d809377-6af0-444b-8957-a3773f02200e}"), expected);
    }

    #[test]
    fn braced_guid_keeps_dotnet_framework_quirks() {
        // 组首的 '+' 和 "0x" 在 .NET Framework 里是合法的（只要该组的总长对）
        assert_eq!(guid("{+D809377-6AF0-444B-8957-A3773F02200E}"), Some("0D809377-6AF0-444B-8957-A3773F02200E".into()));
        assert_eq!(guid("{0x809377-0X12-+44B-+0x7-0x00000000AB}"), Some("00809377-0012-044B-0007-0000000000AB".into()));
        assert_eq!(guid("{+0x09377-6AF0-444B-8957-A3773F02200E}"), Some("00009377-6AF0-444B-8957-A3773F02200E".into()));
        // '-' 开头、"0x" 后面跟 '+'、非 ASCII 数字、长度不对、没有 '-'、X 格式：都不行
        assert_eq!(guid("{-D809377-6AF0-444B-8957-A3773F02200E}"), None);
        assert_eq!(guid("{0x+09377-6AF0-444B-8957-A3773F02200E}"), None);
        assert_eq!(guid("{６D809377-6AF0-444B-8957-A3773F02200E}"), None);
        assert_eq!(guid("{6D809377-6AF0-444B-8957-A3773F02200EE}"), None);
        assert_eq!(guid("{ 6D809377-6AF0-444B-8957-A3773F02200E}"), None);
        assert_eq!(guid("{6D8093776AF0444B8957A3773F02200E}"), None);
        assert_eq!(guid("{0x6d809377,0x6af0,0x444b,{0x89,0x57,0xa3,0x77,0x3f,0x02,0x20,0x0e}"), None);
        assert_eq!(guid("{6D809377-6AF0-444B-8957-A3773F0220GE}"), None);
        assert_eq!(guid("{not-a-guid}"), None);
        assert_eq!(guid("{}"), None);
    }

    #[test]
    fn rooted_and_invalid_characters() {
        assert_eq!(is_path_rooted(&w(r"C:\a")), Ok(true));
        assert_eq!(is_path_rooted(&w("C:a")), Ok(true));
        assert_eq!(is_path_rooted(&w(r"\a")), Ok(true));
        assert_eq!(is_path_rooted(&w("/a")), Ok(true));
        assert_eq!(is_path_rooted(&w("a.exe")), Ok(false));
        assert_eq!(is_path_rooted(&w(r" C:\a")), Ok(false));
        assert_eq!(is_path_rooted(&w("")), Ok(false));
        // 非法字符：ArgumentException；legacy 下设备路径也一样
        assert_eq!(is_path_rooted(&w(r"C:\a|b")), Err(Thrown::Argument));
        assert_eq!(is_path_rooted(&w("C:\\a\u{1}b")), Err(Thrown::Argument));
        assert_eq!(is_path_rooted(&w("C:\\a\0b")), Err(Thrown::Argument));
        assert_eq!(is_path_rooted(&w("a\"b")), Err(Thrown::Argument));
        assert_eq!(is_path_rooted(&w(r"\\.\C:\a|b")), Err(Thrown::Argument));
        assert_eq!(is_path_rooted(&w(r"\\?\C:\a<b")), Err(Thrown::Argument));
    }

    #[test]
    fn full_path_follows_legacy_normalization() {
        let full = |text: &str| get_full_path(&w(text)).map(|path| String::from_utf16_lossy(&path));
        assert_eq!(full(r"C:\Apps\.\x\..\ScreenMemo\screenmemo-native.exe"), Ok(r"C:\Apps\ScreenMemo\screenmemo-native.exe".into()));
        assert_eq!(full("C:/Apps//ScreenMemo/"), Ok(r"C:\Apps\ScreenMemo\".into()));
        assert_eq!(full("C:\\Apps\\a.exe\u{A0}"), Ok(r"C:\Apps\a.exe".into()));
        assert_eq!(full(r"C:\Apps \a.exe. . ."), Ok(r"C:\Apps\a.exe".into()));
        // 一段四个点规范成 ".."（legacy 的怪处）；点中间夹空格、"C:..." 不行
        assert_eq!(full(r"C:\Apps\x\....\a.exe"), Ok(r"C:\Apps\a.exe".into()));
        assert_eq!(full(r"C:\Apps\. .\a.exe"), Err(Thrown::Argument));
        assert_eq!(full(r"C:...\a.exe"), Err(Thrown::Argument));
        // \\?\ 和 \\.\C: 开头的都不算合法路径（通配符 '?'、多余的冒号）；\\.\pipe 可以
        assert_eq!(full(r"\\?\C:\a.exe"), Err(Thrown::Argument));
        assert_eq!(full(r"\\.\C:\a.exe"), Err(Thrown::NotSupported));
        assert_eq!(full(r"\\.\pipe\x"), Ok(r"\\.\pipe\x".into()));
        // 通配符、多余的冒号、盘符不是字母、不完整的 UNC
        assert_eq!(full(r"C:\a\*.exe"), Err(Thrown::Argument));
        assert_eq!(full(r"C:\a\b:c.exe"), Err(Thrown::NotSupported));
        assert_eq!(full(r"1:\a.exe"), Err(Thrown::NotSupported));
        assert_eq!(full(r"\\server"), Err(Thrown::Argument));
        assert_eq!(full(r"\\server\"), Err(Thrown::Argument));
        assert_eq!(full(r"\\server\share\x.exe"), Ok(r"\\server\share\x.exe".into()));
        // MAX_PATH：规范化后 ≥ 260 个字符不行；一段 255 个字符也不行（.NET 的差一错误）
        let at_limit = format!(r"C:\{}\{}", "a".repeat(200), "b".repeat(55));
        assert_eq!(at_limit.len(), 259);
        assert_eq!(full(&at_limit), Ok(at_limit.clone()));
        assert_eq!(full(&format!("{at_limit}c")), Err(Thrown::PathTooLong));
        assert_eq!(full(&format!(r"C:\{}\x", "c".repeat(254))).map(|path| path.len()), Ok(259));
        assert_eq!(full(&format!(r"C:\{}\x", "c".repeat(255))), Err(Thrown::PathTooLong));
        // 原文超过 259 个字符、规范化后够短：可以
        assert_eq!(full(&format!(r"C:\{}x.exe", r"a\..\".repeat(60))), Ok(r"C:\x.exe".into()));
    }
}
