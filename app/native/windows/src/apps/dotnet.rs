//! listInstalledApps / appIcon 用到的 .NET Framework 4.x 行为的移植：File.Exists / Directory.Exists / Path.GetFullPath、
//! Directory.GetFiles(AllDirectories) 的遍历顺序与报错、IO 异常文案、List.Sort 的排序算法、CurrentCultureIgnoreCase。
//!
//! C# 助手是用 csc 直接编的，没有 TargetFrameworkAttribute，所以 .NET 按「面向 4.0 的程序」给兼容行为：
//! 传统路径处理（MAX_PATH 限制、不认 \\?\）、List.Sort 用 4.0 的 DepthLimitedQuickSort（不是 4.5 的 IntroSort，
//! 本机探针实测，见测试）。这些都会影响结果（存在与否、相等名字的先后），所以照搬。
use std::cmp::Ordering;
use windows::core::PCWSTR;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Globalization::{
    CompareStringEx, COMPARE_STRING_FLAGS, CSTR_EQUAL, CSTR_GREATER_THAN, CSTR_LESS_THAN, NORM_IGNORECASE, NORM_LINGUISTIC_CASING,
};
use windows::Win32::Storage::FileSystem::{
    FindClose, FindFirstFileW, FindNextFileW, GetFileAttributesExW, GetFileExInfoStandard, GetFullPathNameW, FILE_ATTRIBUTE_DIRECTORY,
    WIN32_FILE_ATTRIBUTE_DATA, WIN32_FIND_DATAW,
};
use windows::Win32::System::Diagnostics::Debug::{
    FormatMessageW, SetErrorMode, FORMAT_MESSAGE_ARGUMENT_ARRAY, FORMAT_MESSAGE_FROM_SYSTEM, FORMAT_MESSAGE_IGNORE_INSERTS,
    SEM_FAILCRITICALERRORS,
};

use crate::text;

const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_PATH_NOT_FOUND: u32 = 3;
const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_INVALID_DRIVE: u32 = 15;
const ERROR_NO_MORE_FILES: u32 = 18;
const ERROR_NOT_READY: u32 = 21;
const ERROR_SHARING_VIOLATION: u32 = 32;
const ERROR_FILE_EXISTS: u32 = 80;
const ERROR_FILENAME_EXCED_RANGE: u32 = 206;
const ERROR_ALREADY_EXISTS: u32 = 183;
const ERROR_OPERATION_ABORTED: u32 = 995;

/// 传统路径处理的上限（Path.MaxPath = 260，含结尾 NUL）。
const MAX_PATH: usize = 260;

const PATH_TOO_LONG: &str = "The specified path, file name, or both are too long. The fully qualified file name must be less than 260 characters, and the directory name must be less than 248 characters.";

/// Path.GetFullPath 失败时 .NET 抛的异常（类别决定调用方 catch 得住还是整个操作报错）。
#[derive(Debug, PartialEq)]
pub enum PathError {
    /// ArgumentException：非法字符 / 通配符 / 空路径。
    Argument(&'static str),
    /// NotSupportedException：盘符之外的位置出现冒号。
    NotSupported,
    /// PathTooLongException（IOException 的子类）。
    TooLong,
}

impl PathError {
    pub fn message(&self) -> String {
        match self {
            PathError::Argument(message) => (*message).to_string(),
            PathError::NotSupported => "The given path's format is not supported.".to_string(),
            PathError::TooLong => PATH_TOO_LONG.to_string(),
        }
    }
}

fn is_separator(unit: u16) -> bool {
    unit == u16::from(b'\\') || unit == u16::from(b'/')
}

/// String.TrimEnd(Path.TrimEndChars)：传统路径处理在规范化前先去掉结尾的这些空白。
fn trim_end_chars(text: &str) -> &str {
    text.trim_end_matches(['\u{9}', '\u{A}', '\u{B}', '\u{C}', '\u{D}', '\u{20}', '\u{85}', '\u{A0}'])
}

/// Path.GetFullPath（.NET Framework 4.x，传统路径处理 + 完全信任下 FileIOPermission 的路径检查）。
pub fn full_path(path: &str) -> Result<String, PathError> {
    let trimmed = trim_end_chars(path);
    if trimmed.chars().any(|c| (c as u32) < 32 || matches!(c, '"' | '<' | '>' | '|')) {
        return Err(PathError::Argument("Illegal characters in path."));
    }
    if trimmed.is_empty() {
        return Err(PathError::Argument("The path is not of a legal form."));
    }
    // 盘符之后再出现冒号（备用数据流语法等）：NotSupportedException
    if trimmed.encode_utf16().enumerate().any(|(index, unit)| unit == u16::from(b':') && index != 1) {
        return Err(PathError::NotSupported);
    }
    let wide = text::to_wide(trimmed);
    let mut buffer = vec![0u16; MAX_PATH + 1];
    let mut length = unsafe { GetFullPathNameW(PCWSTR(wide.as_ptr()), Some(&mut buffer), None) } as usize;
    if length > buffer.len() {
        buffer = vec![0u16; length + 1];
        length = unsafe { GetFullPathNameW(PCWSTR(wide.as_ptr()), Some(&mut buffer), None) } as usize;
    }
    if length == 0 || length > buffer.len() {
        return Err(PathError::Argument("The path is not of a legal form."));
    }
    if length >= MAX_PATH {
        return Err(PathError::TooLong);
    }
    let full = String::from_utf16_lossy(&buffer[..length]);
    // FileIOPermission（完全信任时的 EmulateFileIOPermissionChecks）：通配符
    if full.contains(['*', '?']) {
        return Err(PathError::Argument("Illegal characters in path."));
    }
    Ok(full)
}

/// File.FillAttributeInfo(path, tryagain: false, returnErrorOnNotFound: true)：返回属性，取不到返回 None。
/// GetFileAttributesEx 失败且不是「找不到」时，退回 FindFirstFile（文件被独占打开等情况）。
fn attributes(full: &str) -> Option<u32> {
    let wide = text::to_wide(full);
    let old_mode = unsafe { SetErrorMode(SEM_FAILCRITICALERRORS) };
    let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
    let result = unsafe { GetFileAttributesExW(PCWSTR(wide.as_ptr()), GetFileExInfoStandard, &mut data as *mut _ as *mut _) };
    unsafe { SetErrorMode(old_mode) };
    match result {
        Ok(()) => Some(data.dwFileAttributes),
        Err(error) => {
            let code = win32_code(&error);
            if code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND || code == ERROR_NOT_READY {
                return None;
            }
            let trimmed = full.trim_end_matches(['\\', '/']);
            let wide = text::to_wide(trimmed);
            let old_mode = unsafe { SetErrorMode(SEM_FAILCRITICALERRORS) };
            let mut find = WIN32_FIND_DATAW::default();
            let handle = unsafe { FindFirstFileW(PCWSTR(wide.as_ptr()), &mut find) };
            unsafe { SetErrorMode(old_mode) };
            let handle = handle.ok()?;
            unsafe {
                let _ = FindClose(handle);
            }
            Some(find.dwFileAttributes)
        }
    }
}

/// File.Exists：路径不合法、过长、是目录、取不到属性都是 false。
pub fn file_exists(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let Ok(full) = full_path(path) else { return false };
    if full.encode_utf16().last().is_some_and(is_separator) {
        return false;
    }
    attributes(&full).is_some_and(|attributes| attributes & FILE_ATTRIBUTE_DIRECTORY.0 == 0)
}

/// Directory.Exists。
pub fn directory_exists(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let Ok(full) = full_path(path) else { return false };
    attributes(&full).is_some_and(|attributes| attributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0)
}

/// windows-rs 的错误 → Win32 错误码（HRESULT_FROM_WIN32 的逆）。
pub fn win32_code(error: &windows::core::Error) -> u32 {
    let hresult = error.code().0 as u32;
    if hresult & 0xFFFF_0000 == 0x8007_0000 {
        hresult & 0xFFFF
    } else {
        hresult
    }
}

/// Win32Native.GetMessage：FormatMessage 的系统文案（随系统语言，不去掉结尾的换行，和 .NET 一样）。
fn system_message(code: u32) -> String {
    let mut buffer = [0u16; 512];
    let length = unsafe {
        FormatMessageW(
            FORMAT_MESSAGE_IGNORE_INSERTS | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_ARGUMENT_ARRAY,
            None,
            code,
            0,
            windows::core::PWSTR(buffer.as_mut_ptr()),
            buffer.len() as u32,
            None,
        )
    } as usize;
    if length == 0 {
        format!("Unknown error (0x{code:x})")
    } else {
        String::from_utf16_lossy(&buffer[..length.min(buffer.len())])
    }
}

/// __Error.WinIOError(errorCode, path) 的异常消息（Directory.GetFiles 遍历出错时整个操作就是这条 error 响应）。
pub fn win_io_error(code: u32, path: &str) -> String {
    match code {
        ERROR_FILE_NOT_FOUND => format!("Could not find file '{path}'."),
        ERROR_PATH_NOT_FOUND => format!("Could not find a part of the path '{path}'."),
        ERROR_ACCESS_DENIED => format!("Access to the path '{path}' is denied."),
        ERROR_ALREADY_EXISTS => format!("Cannot create \"{path}\" because a file or directory with the same name already exists."),
        ERROR_FILENAME_EXCED_RANGE => PATH_TOO_LONG.to_string(),
        ERROR_INVALID_DRIVE => format!("Could not find the drive '{path}'. The drive might not be mapped or might not exist."),
        ERROR_SHARING_VIOLATION => format!("The process cannot access the file '{path}' because it is being used by another process."),
        ERROR_FILE_EXISTS => format!("The file '{path}' already exists."),
        ERROR_OPERATION_ABORTED => "The operation was canceled.".to_string(),
        _ => system_message(code),
    }
}

/// Path.InternalCombine。
pub fn combine(directory: &str, name: &str) -> String {
    if directory.ends_with(['\\', '/', ':']) {
        format!("{directory}{name}")
    } else {
        format!("{directory}\\{name}")
    }
}

/// FindFirstFile / FindNextFile 的一项：长文件名 + 是不是目录。
struct FindEntry {
    name: String,
    directory: bool,
}

/// FindFirstFileW + FindNextFileW 收齐一个目录里匹配的项。Err 是 FindFirstFile 的错误码；
/// Ok 的第二项是 FindNextFile 结束时的 GetLastError（.NET 用它判断遍历是正常结束还是出错）。
fn find_all(pattern: &str) -> Result<(Vec<FindEntry>, u32), u32> {
    let wide = text::to_wide(pattern);
    let mut data = WIN32_FIND_DATAW::default();
    let handle: HANDLE = unsafe { FindFirstFileW(PCWSTR(wide.as_ptr()), &mut data) }.map_err(|error| win32_code(&error))?;
    let mut entries = Vec::new();
    let end = loop {
        entries
            .push(FindEntry { name: text::from_wide(&data.cFileName), directory: data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0 });
        if let Err(error) = unsafe { FindNextFileW(handle, &mut data) } {
            break win32_code(&error);
        }
    };
    unsafe {
        let _ = FindClose(handle);
    }
    Ok((entries, end))
}

fn not_found(code: u32) -> bool {
    code == ERROR_FILE_NOT_FOUND || code == ERROR_NO_MORE_FILES || code == ERROR_PATH_NOT_FOUND
}

/// `Directory.GetFiles(root, pattern, SearchOption.AllDirectories)`（.NET Framework 4.x 的 FileSystemEnumerableIterator）。
///
/// 顺序：先序深度优先——一个目录自己的匹配文件在前，然后按 FindFirstFile 的顺序逐个进子目录（子目录插到栈头）。
/// 匹配交给 FindFirstFile（所以 `*.lnk` 也会匹配 8.3 短名，例如 `x.lnk2`，和 .NET 一样）；只要文件，不要目录。
/// 报错：任何一个目录 FindFirstFile 失败（不是「找不到」）——典型的是没权限的子目录——整个调用抛异常，
/// C# 的 ListInstalledApps 没有接住，结果是 error 响应。**这是现有缺陷，照搬**（行为逐项一致；要修应单独改）。
pub fn get_files(root: &str, pattern: &str) -> Result<Vec<String>, String> {
    let full = full_path(root).map_err(|error| error.message())?;
    // 构造函数（CommonInit）：先对根目录查一次，除「没有匹配」之外的错误立刻抛
    if let Err(code) = find_all(&combine(&full, pattern)) {
        if code != ERROR_FILE_NOT_FOUND && code != ERROR_NO_MORE_FILES {
            return Err(win_io_error(code, &full));
        }
    }
    // (完整路径, 用户路径)：结果用用户路径拼（根是调用方传入的原样字符串）
    let mut stack: Vec<(String, String)> = vec![(full, root.to_string())];
    let mut files = Vec::new();
    while !stack.is_empty() {
        let (full, user) = stack.remove(0);
        // AddSearchableDirsToStack：子目录按出现顺序插到栈头（FindNextFile 的错误不管）
        match find_all(&combine(&full, "*")) {
            Ok((entries, _)) => {
                let subdirectories: Vec<(String, String)> = entries
                    .iter()
                    .filter(|entry| entry.directory && entry.name != "." && entry.name != "..")
                    .map(|entry| (combine(&full, &entry.name), combine(&user, &entry.name)))
                    .collect();
                stack.splice(0..0, subdirectories);
            }
            Err(code) if not_found(code) => {}
            Err(code) => return Err(win_io_error(code, &full)),
        }
        // 再查这个目录里匹配的文件
        match find_all(&combine(&full, pattern)) {
            Ok((entries, end)) => {
                files.extend(entries.iter().filter(|entry| !entry.directory).map(|entry| combine(&user, &entry.name)));
                if end != 0 && end != ERROR_NO_MORE_FILES && end != ERROR_FILE_NOT_FOUND {
                    return Err(win_io_error(end, &full));
                }
            }
            Err(code) if not_found(code) => {}
            Err(code) => return Err(win_io_error(code, &full)),
        }
    }
    Ok(files)
}

/// StringComparer.CurrentCultureIgnoreCase.Compare：.NET Framework 的 CompareInfo 把 IgnoreCase 映射成
/// NORM_IGNORECASE，并且总带 NORM_LINGUISTIC_CASING，区域是当前用户区域（LOCALE_NAME_USER_DEFAULT）。
/// 本机探针（zh-CN，65 个刁钻字符串的 4225 个有序对）：这组旗标和 .NET 0 处不同；
/// text.rs 现在用的 LINGUISTIC_IGNORECASE 有 8 处不同（全角字母 Ａ/ａ 与 a/A 被当成相等）。
pub fn compare_current_culture_ignore_case(left: &str, right: &str) -> Ordering {
    compare_with_locale(PCWSTR::null(), left, right)
}

/// 同上，区域显式给定（测试用，结果不随运行测试的机器变化）。
pub fn compare_with_locale(locale: PCWSTR, left: &str, right: &str) -> Ordering {
    let a: Vec<u16> = left.encode_utf16().collect();
    let b: Vec<u16> = right.encode_utf16().collect();
    let flags = COMPARE_STRING_FLAGS(NORM_IGNORECASE.0 | NORM_LINGUISTIC_CASING.0);
    match unsafe { CompareStringEx(locale, flags, &a, &b, None, None, None) } {
        CSTR_LESS_THAN => Ordering::Less,
        CSTR_EQUAL => Ordering::Equal,
        CSTR_GREATER_THAN => Ordering::Greater,
        _ => left.cmp(right),
    }
}

/// .NET 的 IntrospectiveSortUtilities.QuickSortDepthThreshold。
const QUICK_SORT_DEPTH_THRESHOLD: i32 = 32;

/// `List<T>.Sort(Comparison<T>)`：没有 TargetFrameworkAttribute 的程序走 4.0 的 ArraySortHelper.DepthLimitedQuickSort
/// （不稳定；相等名字的先后由它决定，所以逐行照搬，比较次数和交换位置都一样）。
pub fn sort_like_dotnet<T>(items: &mut [T], mut compare: impl FnMut(&T, &T) -> Ordering) {
    if items.len() > 1 {
        let right = items.len() as i32 - 1;
        depth_limited_quick_sort(items, 0, right, &mut compare, QUICK_SORT_DEPTH_THRESHOLD);
    }
}

fn swap_if_greater<T>(items: &mut [T], compare: &mut impl FnMut(&T, &T) -> Ordering, a: usize, b: usize) {
    if a != b && compare(&items[a], &items[b]) == Ordering::Greater {
        items.swap(a, b);
    }
}

fn depth_limited_quick_sort<T>(
    items: &mut [T],
    mut left: i32,
    mut right: i32,
    compare: &mut impl FnMut(&T, &T) -> Ordering,
    mut depth_limit: i32,
) {
    loop {
        if depth_limit == 0 {
            heapsort(items, left, right, compare);
            return;
        }
        let mut i = left;
        let mut j = right;
        let middle = i + ((j - i) >> 1);
        swap_if_greater(items, compare, i as usize, middle as usize);
        swap_if_greater(items, compare, i as usize, j as usize);
        swap_if_greater(items, compare, middle as usize, j as usize);
        // T x = keys[middle]：引用类型，x 指向这个对象本身，之后交换不影响它
        let pivot = middle as usize;
        let mut pivot_at = pivot;
        loop {
            while compare(&items[i as usize], &items[pivot_at]) == Ordering::Less {
                i += 1;
            }
            while compare(&items[pivot_at], &items[j as usize]) == Ordering::Less {
                j -= 1;
            }
            if i > j {
                break;
            }
            if i < j {
                items.swap(i as usize, j as usize);
                // 枢轴对象被换走了：跟着它（C# 的 x 是对象引用，不是下标）
                if pivot_at == i as usize {
                    pivot_at = j as usize;
                } else if pivot_at == j as usize {
                    pivot_at = i as usize;
                }
            }
            i += 1;
            j -= 1;
            if i > j {
                break;
            }
        }
        depth_limit -= 1;
        if j - left <= right - i {
            if left < j {
                depth_limited_quick_sort(items, left, j, compare, depth_limit);
            }
            left = i;
        } else {
            if i < right {
                depth_limited_quick_sort(items, i, right, compare, depth_limit);
            }
            right = j;
        }
        if left >= right {
            return;
        }
    }
}

fn heapsort<T>(items: &mut [T], lo: i32, hi: i32, compare: &mut impl FnMut(&T, &T) -> Ordering) {
    let n = hi - lo + 1;
    let mut i = n / 2;
    while i >= 1 {
        down_heap(items, i, n, lo, compare);
        i -= 1;
    }
    let mut i = n;
    while i > 1 {
        let (a, b) = (lo as usize, (lo + i - 1) as usize);
        if a != b {
            items.swap(a, b);
        }
        down_heap(items, 1, i - 1, lo, compare);
        i -= 1;
    }
}

/// DownHeap：C# 先把 d 拿出来、子节点往上挪、最后放回 d；这里用一串交换实现同样的最终排列。
fn down_heap<T>(items: &mut [T], mut i: i32, n: i32, lo: i32, compare: &mut impl FnMut(&T, &T) -> Ordering) {
    let at = |index: i32| (lo + index - 1) as usize;
    let d = at(i);
    // d 所在的位置随着「子节点上移」跟着下沉；用交换保持 d 始终在当前 i 的位置
    let mut d_at = d;
    while i <= n / 2 {
        let mut child = 2 * i;
        if child < n && compare(&items[at(child)], &items[at(child + 1)]) == Ordering::Less {
            child += 1;
        }
        if compare(&items[d_at], &items[at(child)]) != Ordering::Less {
            break;
        }
        items.swap(at(i), at(child));
        d_at = at(child);
        i = child;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;

    /// 探针（一个 C# 小程序：和助手同样的 csc 参数编，没有 TargetFrameworkAttribute，
    /// `items.Sort((x, y) => StringComparer.CurrentCultureIgnoreCase.Compare(x.Value, y.Value))`）在 zh-CN 下的输出：
    /// 第 i 项的名字是 KEYS[(i*7919+3) % 13]，List.Sort(CurrentCultureIgnoreCase) 之后的下标顺序。
    const KEYS: [&str; 13] = ["b", "A", "a", "B", "c", "Ä", "ä", "中", "Z", "z", "a-b", "ab", "1"];
    const EXPECTED: &[(usize, &str)] = &[
        (2, "1,0"),
        (3, "1,0,2"),
        (5, "1,4,0,3,2"),
        (16, "11,6,12,8,1,14,4,10,0,13,5,7,3,9,15,2"),
        (17, "11,6,12,8,1,14,4,10,13,0,5,7,16,3,9,2,15"),
        (40, "37,24,11,19,12,25,32,38,6,27,14,1,34,8,21,17,30,4,36,10,23,31,26,39,0,18,5,13,7,20,33,22,35,9,29,16,3,2,28,15"),
        (100, "76,11,89,37,63,50,24,25,64,84,38,97,77,19,58,71,90,6,51,12,32,45,66,34,53,47,99,1,60,40,86,14,79,21,92,8,27,73,56,4,30,43,95,69,17,82,62,75,88,49,23,36,10,31,91,83,5,65,13,78,18,70,26,44,52,96,57,0,39,98,85,20,46,7,59,33,72,87,94,9,48,3,16,29,61,68,35,42,55,81,74,22,2,41,54,80,15,28,93,67"),
        (333, include_str!("testdata/sort_333.txt")),
    ];

    #[test]
    fn sort_matches_dotnet_list_sort_permutation() {
        for &(n, expected) in EXPECTED {
            let mut items: Vec<(usize, &str)> = (0..n).map(|i| (i, KEYS[((i as u64 * 7919 + 3) % KEYS.len() as u64) as usize])).collect();
            sort_like_dotnet(&mut items, |a, b| compare_with_locale(w!("zh-CN"), a.1, b.1));
            let actual: Vec<String> = items.iter().map(|item| item.0.to_string()).collect();
            assert_eq!(actual.join(","), expected.trim(), "n = {n}");
        }
    }

    #[test]
    fn heapsort_fallback_sorts() {
        // 深度限制耗尽时走 Heapsort：结果必须有序（排列本身由上面的探针用例覆盖不到，这里只验证正确性）
        let mut items: Vec<i32> = (0..500).map(|i| (i * 7919 + 13) % 501).collect();
        let right = items.len() as i32 - 1;
        depth_limited_quick_sort(&mut items, 0, right, &mut |a: &i32, b: &i32| a.cmp(b), 1);
        assert!(items.windows(2).all(|pair| pair[0] <= pair[1]));
    }

    #[test]
    fn comparer_uses_norm_ignorecase_not_linguistic_ignorecase() {
        assert_eq!(compare_with_locale(w!("zh-CN"), "a", "Ａ"), Ordering::Less);
        assert_eq!(compare_with_locale(w!("zh-CN"), "ab", "AB"), Ordering::Equal);
        assert_eq!(compare_with_locale(w!("en-US"), "a-b", "ab"), compare_with_locale(w!("en-US"), "a-b", "ab"));
    }

    #[test]
    fn full_path_rules() {
        assert_eq!(full_path(r"C:\Windows\.\System32\..\notepad.exe").unwrap(), r"C:\Windows\notepad.exe");
        assert_eq!(full_path("C:\\a|b"), Err(PathError::Argument("Illegal characters in path.")));
        assert_eq!(full_path(r"C:\a*.exe"), Err(PathError::Argument("Illegal characters in path.")));
        assert_eq!(full_path(r"C:\a:b.exe"), Err(PathError::NotSupported));
        assert_eq!(full_path(&format!(r"C:\{}", "x".repeat(300))), Err(PathError::TooLong));
        assert_eq!(full_path("   "), Err(PathError::Argument("The path is not of a legal form.")));
    }

    #[test]
    fn exists_rules() {
        let windows = std::env::var("SystemRoot").unwrap();
        assert!(file_exists(&format!(r"{windows}\explorer.exe")));
        assert!(file_exists(&format!(r"{windows}\EXPLORER.EXE  ")), "结尾空白先去掉");
        assert!(!file_exists(&format!(r"{windows}\explorer.exe\")));
        assert!(!file_exists(&windows));
        assert!(!file_exists(""));
        assert!(directory_exists(&windows));
        assert!(directory_exists(&format!(r"{windows}\")));
        assert!(!directory_exists(&format!(r"{windows}\explorer.exe")));
    }

    #[test]
    fn combine_like_internal_combine() {
        assert_eq!(combine(r"C:\a", "b.lnk"), r"C:\a\b.lnk");
        assert_eq!(combine(r"C:\a\", "b.lnk"), r"C:\a\b.lnk");
        assert_eq!(combine("C:", "b.lnk"), "C:b.lnk");
    }

    #[test]
    fn io_error_messages() {
        assert_eq!(win_io_error(5, r"C:\x"), r"Access to the path 'C:\x' is denied.");
        assert_eq!(win_io_error(3, r"C:\x"), r"Could not find a part of the path 'C:\x'.");
    }

    #[test]
    fn get_files_is_preorder_with_files_before_subdirectories() {
        let root = std::env::temp_dir().join(format!("screenmemo-native-getfiles-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["b", "a", "a/z", "a/y"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        for file in ["r2.lnk", "r1.lnk", "a/a1.lnk", "a/z/z1.lnk", "a/y/y1.lnk", "b/b1.lnk", "b/skip.txt", "a/q.LNK"] {
            std::fs::write(root.join(file), b"").unwrap();
        }
        std::fs::create_dir_all(root.join("dir.lnk")).unwrap();
        let root_text = root.to_str().unwrap().to_string();
        let files = get_files(&root_text, "*.lnk").unwrap();
        let relative: Vec<String> = files.iter().map(|file| file[root_text.len() + 1..].to_string()).collect();
        assert_eq!(relative, [r"r1.lnk", r"r2.lnk", r"a\a1.lnk", r"a\q.LNK", r"a\y\y1.lnk", r"a\z\z1.lnk", r"b\b1.lnk"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn get_files_missing_root_is_an_error_like_dotnet() {
        let message = get_files(r"C:\screenmemo-definitely-missing-dir", "*.lnk").unwrap_err();
        assert_eq!(message, r"Could not find a part of the path 'C:\screenmemo-definitely-missing-dir'.");
    }
}
