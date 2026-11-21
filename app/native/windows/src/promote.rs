//! 把自己的托盘图标提到通知区域的可见部分（Windows 11 的 NotifyIconSettings）。归属 M-promote。
//!
//! 接口：[`start`]——由 tray 线程在 show 里、promote 为 true 且本进程还没启动过时调用一次（C# 的 StartPromotion）。
//! 它自己起后台线程，不阻塞调用方；结果用 `crate::out::emit_event("promoted" | "promote-unavailable")` 发出，
//! 线程里的任何失败（含 panic）都只能变成 promote-unavailable，不能让进程退出（C# 在线程里 catch 所有异常）。
//!
//! Windows 11 的通知区域设置：HKCU\Control Panel\NotifyIconSettings 下每个托盘图标一个子键（Explorer 第一次见到图标时异步建好），
//! ExecutablePath 是图标所属的 exe，IsPromoted=1 表示显示在任务栏上、不收进「^」，0 表示收进「^」；Explorer 新建条目时不写
//! IsPromoted（默认收进「^」），用户在系统设置里切过开关才有值。Windows 10 没有这个键。
//!
//! 逐项照搬 ScreenMemoNative.cs 的 StartPromotion 和 NotifyIconSettings 静态类：
//! - 后台线程每 500 ms 查一次任务栏（`notice::tray_ready`），最多 `notice::GIVE_UP_SECONDS` 秒；不管等没等到，之后每 500 ms
//!   扫一遍设置键，最多 15 秒，直到找到至少一个属于自己 exe 的条目。
//! - 条目的 ExecutablePath 以 {KNOWNFOLDERID} 开头时用 SHGetKnownFolderPath(KF_FLAG_DONT_VERIFY) 展开（[`expand_executable_path`]），
//!   再和本进程 exe 的路径比（[`same_path`]：.NET 的 GetFullPath 规范化、TrimEnd('\\','/')、OrdinalIgnoreCase）。
//!   C# 助手跑的是 .NET 的 legacy 路径处理（MAX_PATH 260、\\?\ 和 \\.\C:\ 路径不合法），netpath.rs 照它移植。
//! - 本进程 exe 的路径在后台线程里取（C# 在调用线程上取；exe 路径不会变，结果一样，这样 tray 线程上不会有任何失败）。
//! - 自己的条目没有 IsPromoted：以可写方式重新打开、再读一次，仍没有才写 DWORD 1；已有值（包括用户选的 0）不动，但算处理过。
//!   所有指向本 exe 的条目都处理（同一个 exe 可能有几个条目，例如 uID 不同）；别的子键只读不改。
//! - 异常的去向也照搬（见 netpath::Thrown）：单个条目的 IOException / UnauthorizedAccessException / SecurityException 跳过这一条；
//!   别的异常（例如某个条目的 ExecutablePath 含 " < > | 等非法字符时 Path.IsPathRooted 抛的 ArgumentException）冲出整次扫描，
//!   结果是 promote-unavailable——这是 C# 的行为，不顺手修。
//!
//! 托盘图标的身份：Windows 11 按 (exe 路径, uID) 区分条目；tray.rs 固定 uID = 1（WinForms 第一个 NotifyIcon 的 uID），
//! 所以老用户 C# 版留下的条目和 IsPromoted 原样沿用。
mod netpath;
mod registry;

use crate::{notice, out};
use netpath::Thrown;
use registry::{CurrentUser, RegValue, Registry};
use std::time::{Duration, Instant};
use windows::core::GUID;
use windows::Win32::Globalization::{CompareStringOrdinal, CSTR_EQUAL};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::LibraryLoader::GetModuleFileNameW;
use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DONT_VERIFY};

/// Explorer 在后台给新图标建设置条目，最多等这么久（从任务栏就绪算起；C# 的 PromoteTimeout）。
const PROMOTE_TIMEOUT: Duration = Duration::from_secs(15);
/// 等任务栏、扫设置键的间隔（C# 的 Thread.Sleep(500)）。
const POLL_INTERVAL: Duration = Duration::from_millis(500);
/// 后台线程的名字（C# 的 worker.Name）。
const THREAD_NAME: &str = "ScreenMemo tray promotion";

const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;

/// 启动一次「提到可见区」（后台线程，C# 的 StartPromotion）。
pub fn start() {
    let spawned = std::thread::Builder::new().name(THREAD_NAME.to_string()).spawn(|| {
        // 后台线程里的任何失败（含 panic）都只能是 promote-unavailable：C# 在这里 catch (Exception)
        let promoted = std::panic::catch_unwind(|| {
            let own = own_executable_paths();
            promote_after_tray(&CurrentUser, &own, &known_folder_path, &notice::tray_ready, Stopwatch::start).unwrap_or(false)
        })
        .unwrap_or(false);
        out::emit_event(if promoted { "promoted" } else { "promote-unavailable" });
    });
    // 起不了线程（C# 的 Thread.Start 抛 OutOfMemoryException，会变成这次 showIndicator 的错误响应）：
    // start() 没有返回值可带，退一步直接报 promote-unavailable，引擎照常收尾
    if spawned.is_err() {
        out::emit_event("promote-unavailable");
    }
}

/// 计时和等待（单元测试换成虚拟时钟）。
pub trait Clock {
    fn elapsed(&self) -> Duration;
    fn sleep(&mut self, duration: Duration);
}

/// 真实时钟（C# 的 Stopwatch.StartNew + Thread.Sleep）。
struct Stopwatch(Instant);

impl Stopwatch {
    fn start() -> Self {
        Stopwatch(Instant::now())
    }
}

impl Clock for Stopwatch {
    fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }
    fn sleep(&mut self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

/// 已知文件夹的解析：GUID → 文件夹路径（UTF-16）；不认识返回 None。
type KnownFolder<'a> = &'a dyn Fn(&GUID) -> Option<Vec<u16>>;

/// 后台线程的主体：先等任务栏（最多 GIVE_UP_SECONDS 秒），然后不管等没等到都扫（PromoteWithin）。
fn promote_after_tray<R: Registry, C: Clock>(
    registry: &R,
    own: &[Vec<u16>],
    known: KnownFolder,
    tray_ready: &dyn Fn() -> bool,
    mut new_clock: impl FnMut() -> C,
) -> Result<bool, Thrown> {
    let mut wait = new_clock();
    while !tray_ready() && wait.elapsed() < Duration::from_secs(u64::from(notice::GIVE_UP_SECONDS)) {
        wait.sleep(POLL_INTERVAL);
    }
    promote_within(registry, own, known, PROMOTE_TIMEOUT, new_clock())
}

/// NotifyIconSettings.PromoteWithin：每 500 ms 扫一次，直到找到自己的条目（true）或超时（false）。
fn promote_within<R: Registry, C: Clock>(
    registry: &R,
    own: &[Vec<u16>],
    known: KnownFolder,
    timeout: Duration,
    mut clock: C,
) -> Result<bool, Thrown> {
    loop {
        if promote_own_entries(registry, own, known)? > 0 {
            return Ok(true);
        }
        if clock.elapsed() >= timeout {
            return Ok(false);
        }
        clock.sleep(POLL_INTERVAL);
    }
}

/// NotifyIconSettings.PromoteOwnEntries：扫一遍设置条目，返回属于自己 exe 的条目有几个（见 [`decide`]）。
/// 设置键不存在返回 0；打开设置键、枚举子键时的异常，以及单个条目里 IO / 权限以外的异常，都冲出去（Err）。
fn promote_own_entries<R: Registry>(registry: &R, own: &[Vec<u16>], known: KnownFolder) -> Result<usize, Thrown> {
    let Some(root) = registry.open_root()? else {
        return Ok(0);
    };
    let mut handled = 0;
    for name in registry.subkey_names(&root)? {
        match promote_entry(registry, &root, &name, own, known) {
            Ok(true) => handled += 1,
            Ok(false) => {}
            // 条目正被 Explorer 删掉、没有权限：跳过这一个
            Err(Thrown::Io | Thrown::UnauthorizedAccess | Thrown::Security) => {}
            Err(thrown) => return Err(thrown),
        }
    }
    Ok(handled)
}

/// 一个条目：true = 算处理过（handled += 1）；false = continue（不是自己的、或者打不开）。
fn promote_entry<R: Registry>(registry: &R, root: &R::Key, name: &[u16], own: &[Vec<u16>], known: KnownFolder) -> Result<bool, Thrown> {
    let (executable, existing) = {
        let Some(entry) = registry.open_subkey(root, name, false)? else {
            return Ok(false);
        };
        // `GetValue("ExecutablePath") as string`：不是字符串类型的值当成 null
        let executable = match registry.get_value(&entry, "ExecutablePath")? {
            RegValue::Text(text) => Some(text),
            _ => None,
        };
        (executable, registry.get_value(&entry, "IsPromoted")?)
    };
    match decide(executable.as_deref(), &existing, own, known)? {
        EntryDecision::NotOwn => return Ok(false),
        EntryDecision::Promote => {
            let Some(entry) = registry.open_subkey(root, name, true)? else {
                return Ok(false);
            };
            // 两次打开之间用户可能刚在系统设置里选过：写之前再看一眼
            if should_write_promoted(&registry.get_value(&entry, "IsPromoted")?) {
                registry.set_dword(&entry, "IsPromoted", 1)?;
            }
        }
        EntryDecision::KeepExisting => {}
    }
    Ok(true)
}

/// 一个设置条目怎么处理（NotifyIconSettings.EntryDecision）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryDecision {
    /// 不是自己 exe 的条目：一概不动
    NotOwn,
    /// 自己的条目、还没有 IsPromoted：写 1
    Promote,
    /// 自己的条目、已经有 IsPromoted：不写，但算处理过
    KeepExisting,
}

/// NotifyIconSettings.Decide（纯函数，已知文件夹的解析由调用方传入）：ExecutablePath 展开后是不是自己 exe，再看现有的 IsPromoted。
pub fn decide(executable: Option<&[u16]>, is_promoted: &RegValue, own: &[Vec<u16>], known: KnownFolder) -> Result<EntryDecision, Thrown> {
    if !is_own_entry(executable, own, known)? {
        return Ok(EntryDecision::NotOwn);
    }
    Ok(if should_write_promoted(is_promoted) { EntryDecision::Promote } else { EntryDecision::KeepExisting })
}

/// NotifyIconSettings.ShouldWritePromoted：只有还没有这个值（GetValue 是 null）才写。0 是用户在系统设置里选了隐藏
/// （或把图标拖回了「^」），1 是已经显示；不管引擎记的状态丢没丢，都不能覆盖用户的选择。
pub fn should_write_promoted(existing: &RegValue) -> bool {
    *existing == RegValue::Missing
}

/// NotifyIconSettings.IsOwnEntry：条目的 ExecutablePath 展开后是不是 own 里的某一个（本进程 exe 的几种取法）。
pub fn is_own_entry(executable: Option<&[u16]>, own: &[Vec<u16>], known: KnownFolder) -> Result<bool, Thrown> {
    let Some(expanded) = expand_executable_path(executable, known) else {
        return Ok(false);
    };
    for path in own {
        if same_path(&expanded, path)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// NotifyIconSettings.ExpandExecutablePath：开头是 {KNOWNFOLDERID} 就换成 known 解析出的文件夹、后面的部分接上；
/// 不以 '{' 开头的原样返回；GUID 写坏了（Guid.TryParse 失败）、没有 '}'、解析不出来（或解析出空串）、值为空都返回 None。
pub fn expand_executable_path(value: Option<&[u16]>, known: KnownFolder) -> Option<Vec<u16>> {
    let value = value.filter(|value| !value.is_empty())?;
    if value[0] != b'{' as u16 {
        return Some(value.to_vec());
    }
    let close = value.iter().position(|&c| c == b'}' as u16)?;
    let id = netpath::try_parse_braced_guid(&value[..=close])?;
    let folder = known(&id).filter(|folder| !folder.is_empty())?;
    let rest = &value[close + 1..];
    let rest = &rest[rest.iter().position(|&c| c != BACKSLASH && c != SLASH).unwrap_or(rest.len())..];
    let folder = &folder[..folder.iter().rposition(|&c| c != BACKSLASH && c != SLASH).map_or(0, |at| at + 1)];
    let mut expanded = folder.to_vec();
    if !rest.is_empty() {
        expanded.push(BACKSLASH);
        expanded.extend_from_slice(rest);
    }
    Some(expanded)
}

/// NotifyIconSettings.SamePath：两边都规范化（[`normalize_path`]）后不区分大小写比较；任一边不是合法路径就算不同。
/// IsPathRooted 抛的 ArgumentException（非法字符）照样冲出去。
pub fn same_path(left: &[u16], right: &[u16]) -> Result<bool, Thrown> {
    let left = normalize_path(left)?;
    let right = normalize_path(right)?;
    Ok(match (left, right) {
        (Some(left), Some(right)) => equals_ordinal_ignore_case(&left, &right),
        _ => false,
    })
}

/// NotifyIconSettings.NormalizePath：空的、不是根路径的返回 None；Path.GetFullPath 后 TrimEnd('\\', '/')。
/// GetFullPath 的 ArgumentException / NotSupportedException / PathTooLongException / SecurityException 当成 None，
/// 别的异常（GetFullPathNameW 失败时的 IOException 等）和 IsPathRooted 的 ArgumentException（在 try 之外）往外抛。
fn normalize_path(path: &[u16]) -> Result<Option<Vec<u16>>, Thrown> {
    if path.is_empty() || !netpath::is_path_rooted(path)? {
        return Ok(None);
    }
    match netpath::get_full_path(path) {
        Ok(mut full) => {
            while full.last().is_some_and(|&c| c == BACKSLASH || c == SLASH) {
                full.pop();
            }
            Ok(Some(full))
        }
        Err(Thrown::Argument | Thrown::NotSupported | Thrown::PathTooLong | Thrown::Security) => Ok(None),
        Err(thrown) => Err(thrown),
    }
}

/// String.Equals(a, b, StringComparison.OrdinalIgnoreCase)：长度不同直接不等，否则按系统的大写表逐字比较。
fn equals_ordinal_ignore_case(left: &[u16], right: &[u16]) -> bool {
    left.len() == right.len() && unsafe { CompareStringOrdinal(left, right, true) } == CSTR_EQUAL
}

/// NotifyIconSettings.KnownFolderPath：SHGetKnownFolderPath(KF_FLAG_DONT_VERIFY)；不认识的 GUID（或这个系统上没有的文件夹）返回 None。
fn known_folder_path(id: &GUID) -> Option<Vec<u16>> {
    unsafe {
        let path = SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY, None).ok()?;
        if path.is_null() {
            return None;
        }
        let text = path.as_wide().to_vec();
        CoTaskMemFree(Some(path.0 as *const _));
        Some(text)
    }
}

/// NotifyIconSettings.OwnExecutablePaths：本进程 exe 的路径（两种取法，按 SamePath 去重）。
/// - Application.ExecutablePath：入口程序集的 CodeBase 转回本地路径，就是 exe 本身（GetModuleFileNameW）。
/// - Process.MainModule.FileName：GetModuleFileNameEx 的结果，.NET 会去掉开头的 \\?\。
fn own_executable_paths() -> Vec<Vec<u16>> {
    // Process.GetCurrentProcess().MainModule 同样会触发 ProcessManager 的静态构造函数（见 appid::ensure_debug_privilege）
    crate::appid::ensure_debug_privilege();
    let Some(module) = module_file_name() else {
        return Vec::new();
    };
    let main = match module.strip_prefix(&[BACKSLASH, BACKSLASH, b'?' as u16, BACKSLASH][..]) {
        Some(rest) => rest.to_vec(),
        None => module.clone(),
    };
    let mut paths = vec![module];
    if !paths.iter().any(|path| same_path(path, &main).unwrap_or(false)) {
        paths.push(main);
    }
    paths
}

/// GetModuleFileNameW(NULL)，缓冲区不够就加倍（长路径最多 32767 个字符）。
fn module_file_name() -> Option<Vec<u16>> {
    let mut capacity = 260usize;
    loop {
        let mut buffer = vec![0u16; capacity];
        let length = unsafe { GetModuleFileNameW(None, &mut buffer) } as usize;
        if length == 0 {
            return None;
        }
        if length < capacity {
            buffer.truncate(length);
            return Some(buffer);
        }
        if capacity > 32768 {
            return None;
        }
        capacity *= 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::rc::Rc;

    /// FOLDERID_ProgramFilesX64：C:\Program Files
    const PROGRAM_FILES: &str = "{6D809377-6AF0-444B-8957-A3773F02200E}";
    /// FOLDERID_UserProgramFiles：%LOCALAPPDATA%\Programs（按用户安装的 NSIS 安装包装在这里）
    const USER_PROGRAMS: &str = "{5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}";
    const UNKNOWN: &str = "{00000000-0000-0000-0000-0000000000A1}";

    fn w(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn guid_of(text: &str) -> GUID {
        netpath::try_parse_braced_guid(&w(text)).unwrap()
    }

    /// 假的已知文件夹：只认登记过的（和 build-native.test.ts 的 Fake 一样）。
    fn folders(entries: &[(&str, &str)]) -> impl Fn(&GUID) -> Option<Vec<u16>> {
        let map: HashMap<GUID, Vec<u16>> = entries.iter().map(|(id, path)| (guid_of(id), w(path))).collect();
        move |id| map.get(id).cloned()
    }

    fn expand(value: &str, known: KnownFolder) -> Option<String> {
        expand_executable_path(Some(&w(value)), known).map(|path| String::from_utf16_lossy(&path))
    }

    fn same(left: &str, right: &str) -> Result<bool, Thrown> {
        same_path(&w(left), &w(right))
    }

    fn own_of(paths: &[&str]) -> Vec<Vec<u16>> {
        paths.iter().map(|path| w(path)).collect()
    }

    #[test]
    fn expands_known_folder_prefixes_like_csharp() {
        // build-native.test.ts「ExecutablePath 以 {KNOWNFOLDERID} 开头就展开成完整路径」的同一组输入和期望
        let known = folders(&[(PROGRAM_FILES, r"C:\Program Files"), (USER_PROGRAMS, r"C:\Users\someone\AppData\Local\Programs\")]);
        let program = format!(r"{PROGRAM_FILES}\ScreenMemo\screenmemo-native.exe");
        assert_eq!(expand(&program, &known).as_deref(), Some(r"C:\Program Files\ScreenMemo\screenmemo-native.exe"));
        let lowercase = format!(r"{}\ScreenMemo\screenmemo-native.exe", PROGRAM_FILES.to_lowercase());
        assert_eq!(expand(&lowercase, &known).as_deref(), Some(r"C:\Program Files\ScreenMemo\screenmemo-native.exe"));
        assert_eq!(
            expand(&format!(r"{USER_PROGRAMS}\ScreenMemoDesktop\resources\native\screenmemo-native.exe"), &known).as_deref(),
            Some(r"C:\Users\someone\AppData\Local\Programs\ScreenMemoDesktop\resources\native\screenmemo-native.exe")
        );
        assert_eq!(expand(PROGRAM_FILES, &known).as_deref(), Some(r"C:\Program Files"));
        assert_eq!(expand(r"D:\Apps\screenmemo-native.exe", &known).as_deref(), Some(r"D:\Apps\screenmemo-native.exe"));
        assert_eq!(expand(&format!(r"{UNKNOWN}\x.exe"), &known), None);
        assert_eq!(expand(r"{not-a-guid}\x.exe", &known), None);
        assert_eq!(expand(r"{6D809377-6AF0-444B-8957-A3773F02200E\x.exe", &known), None);
        assert_eq!(expand_executable_path(Some(&[]), &known), None);
        assert_eq!(expand_executable_path(None, &known), None);
        // 分隔符：前面的全部去掉、文件夹末尾的全部去掉，中间补一个 '\'；'/' 也算
        assert_eq!(expand(&format!(r"{PROGRAM_FILES}//\x.exe"), &known).as_deref(), Some(r"C:\Program Files\x.exe"));
        assert_eq!(expand(&format!(r"{PROGRAM_FILES}x.exe"), &known).as_deref(), Some(r"C:\Program Files\x.exe"));
        assert_eq!(expand(&format!(r"{PROGRAM_FILES}\/"), &known).as_deref(), Some(r"C:\Program Files"));
        // 不以 '{' 开头的一概原样（包括相对路径、前面有空格的）
        assert_eq!(expand(&format!(" {PROGRAM_FILES}"), &known), Some(format!(" {PROGRAM_FILES}")));
        // 解析出空串和 null 一样
        let empty = folders(&[(PROGRAM_FILES, "")]);
        assert_eq!(expand(&format!(r"{PROGRAM_FILES}\x.exe"), &empty), None);
        // 文件夹只有分隔符：TrimEnd 后是空串，照样拼（C# 不再检查）
        let slashes = folders(&[(PROGRAM_FILES, r"\\")]);
        assert_eq!(expand(&format!(r"{PROGRAM_FILES}\x.exe"), &slashes).as_deref(), Some(r"\x.exe"));
        assert_eq!(expand(PROGRAM_FILES, &slashes).as_deref(), Some(""));
    }

    #[test]
    fn expands_with_dotnet_guid_quirks() {
        // 组首的 '+' / "0x" 被 .NET Framework 的 Guid.TryParse 接受：解析出的 GUID 交给已知文件夹
        let known = folders(&[("{0D809377-6AF0-444B-8957-A3773F02200E}", r"C:\Plus")]);
        assert_eq!(expand(r"{+D809377-6AF0-444B-8957-A3773F02200E}\x.exe", &known).as_deref(), Some(r"C:\Plus\x.exe"));
        assert_eq!(expand(r"{0xD809377-6AF0-444B-8957-A3773F02200E}\x.exe", &known), None);
        assert_eq!(expand(r"{0x809377-6AF0-444B-8957-A3773F02200E}\x.exe", &known), None);
    }

    #[test]
    fn compares_paths_like_csharp() {
        // build-native.test.ts「路径比较」
        assert_eq!(same(r"C:\Apps\ScreenMemo\screenmemo-native.exe", r"c:\apps\screenmemo\SCREENMEMO-NATIVE.EXE"), Ok(true));
        assert_eq!(same(r"C:\Apps\.\ScreenMemo\screenmemo-native.exe", "C:/Apps/ScreenMemo/screenmemo-native.exe"), Ok(true));
        assert_eq!(same(r"C:\Apps\x\..\screenmemo-native.exe", r"C:\Apps\screenmemo-native.exe"), Ok(true));
        assert_eq!(same(r"C:\Apps\screenmemo-native.exe", r"C:\Apps\other.exe"), Ok(false));
        assert_eq!(same("screenmemo-native.exe", r"C:\Apps\screenmemo-native.exe"), Ok(false));
        assert_eq!(same("", r"C:\Apps\screenmemo-native.exe"), Ok(false));
        // 末尾分隔符、非 ASCII 的大小写
        assert_eq!(same(r"C:\Apps\ScreenMemo\", r"C:\Apps\ScreenMemo"), Ok(true));
        assert_eq!(same(r"C:\Äpps\x.exe", r"c:\äpps\X.EXE"), Ok(true));
        // 非法字符：IsPathRooted 抛 ArgumentException（不是 false）
        assert_eq!(same(r"C:\Apps\a|b.exe", r"C:\Apps\x.exe"), Err(Thrown::Argument));
        assert_eq!(same(r"C:\Apps\x.exe", "C:\\Apps\\a\"b.exe"), Err(Thrown::Argument));
        // GetFullPath 失败的（通配符、多余的冒号、超长的段）只是不同
        assert_eq!(same(r"C:\Apps\*.exe", r"C:\Apps\*.exe"), Ok(false));
        assert_eq!(same(r"C:\Apps\a:b.exe", r"C:\Apps\a:b.exe"), Ok(false));
    }

    #[test]
    fn recognizes_own_entries_like_csharp() {
        // build-native.test.ts「认出自己的条目」
        let known = folders(&[(PROGRAM_FILES, r"C:\Program Files")]);
        let own = r"C:\PROGRAM FILES\screenmemo\Screenmemo-Native.exe";
        let entry = format!(r"{PROGRAM_FILES}\ScreenMemo\screenmemo-native.exe");
        let is_own = |executable: &str, paths: &[&str]| is_own_entry(Some(&w(executable)), &own_of(paths), &known);
        assert_eq!(is_own(&entry, &[own]), Ok(true));
        assert_eq!(is_own(&entry, &[r"D:\elsewhere\screenmemo-native.exe", own]), Ok(true));
        assert_eq!(is_own(&format!(r"{PROGRAM_FILES}\ScreenMemo\ScreenMemoDesktop.exe"), &[own]), Ok(false));
        assert_eq!(is_own(r"D:\dev\app\native\bin\screenmemo-native.exe", &[r"D:\Dev\App\native\bin\screenmemo-native.exe"]), Ok(true));
        assert_eq!(is_own(&format!(r"{UNKNOWN}\ScreenMemo\screenmemo-native.exe"), &[own]), Ok(false));
        assert_eq!(is_own("", &[own]), Ok(false));
        assert_eq!(is_own(&entry, &[]), Ok(false));
        assert_eq!(is_own_entry(None, &own_of(&[own]), &known), Ok(false));
        // 非法字符的路径：有自己的路径可比时抛，没有时不抛（SamePath 一次也没调用）
        assert_eq!(is_own(r"C:\a<b.exe", &[own]), Err(Thrown::Argument));
        assert_eq!(is_own(r"C:\a<b.exe", &[]), Ok(false));
    }

    #[test]
    fn writes_is_promoted_only_when_missing() {
        // build-native.test.ts「IsPromoted 只在没有这个值时写」
        assert!(should_write_promoted(&RegValue::Missing));
        assert!(!should_write_promoted(&RegValue::Other));
        assert!(!should_write_promoted(&RegValue::Text(vec![])));
        assert!(!should_write_promoted(&RegValue::Text(w("1"))));
    }

    #[test]
    fn decides_like_csharp() {
        // build-native.test.ts「条目怎么处理」
        let known = folders(&[(PROGRAM_FILES, r"C:\Program Files")]);
        let own = own_of(&[r"C:\Program Files\ScreenMemo\screenmemo-native.exe"]);
        let entry = format!(r"{PROGRAM_FILES}\ScreenMemo\screenmemo-native.exe");
        let other = format!(r"{PROGRAM_FILES}\Other\other.exe");
        let decision = |executable: &str, value: RegValue| decide(Some(&w(executable)), &value, &own, &known);
        assert_eq!(decision(&entry, RegValue::Missing), Ok(EntryDecision::Promote));
        assert_eq!(decision(&entry, RegValue::Other), Ok(EntryDecision::KeepExisting));
        assert_eq!(decision(&entry, RegValue::Text(w("1"))), Ok(EntryDecision::KeepExisting));
        assert_eq!(decision(&other, RegValue::Missing), Ok(EntryDecision::NotOwn));
        assert_eq!(decision(&other, RegValue::Other), Ok(EntryDecision::NotOwn));
        assert_eq!(decision("", RegValue::Missing), Ok(EntryDecision::NotOwn));
        assert_eq!(decide(None, &RegValue::Missing, &own, &known), Ok(EntryDecision::NotOwn));
        assert_eq!(decision(r"C:\x|y.exe", RegValue::Missing), Err(Thrown::Argument));
    }

    // ---- 假注册表 ----

    #[derive(Clone)]
    struct FakeEntry {
        name: &'static str,
        executable: RegValue,
        promoted: RegValue,
        /// 以可写方式重新打开后读到的 IsPromoted（模拟两次打开之间用户刚在系统设置里选过）
        reread: Option<RegValue>,
        /// OpenSubKey(name, false)：Ok(false) 是 null
        open_read: Result<bool, Thrown>,
        /// OpenSubKey(name, true)
        open_write: Result<bool, Thrown>,
        read_error: Option<Thrown>,
        write_error: Option<Thrown>,
        /// 从第几次扫描起出现（Explorer 异步建条目）
        from_scan: usize,
    }

    fn entry(name: &'static str, executable: &str) -> FakeEntry {
        FakeEntry {
            name,
            executable: RegValue::Text(w(executable)),
            promoted: RegValue::Missing,
            reread: None,
            open_read: Ok(true),
            open_write: Ok(true),
            read_error: None,
            write_error: None,
            from_scan: 1,
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum FakeKey {
        Root,
        Entry(usize, bool),
    }

    struct FakeRegistry {
        root: Result<bool, Thrown>,
        names_error: Option<Thrown>,
        entries: Vec<FakeEntry>,
        scans: Cell<usize>,
        writes: RefCell<Vec<(&'static str, &'static str, u32)>>,
        writable_opens: RefCell<Vec<&'static str>>,
    }

    impl FakeRegistry {
        fn new(entries: Vec<FakeEntry>) -> Self {
            FakeRegistry {
                root: Ok(true),
                names_error: None,
                entries,
                scans: Cell::new(0),
                writes: RefCell::new(Vec::new()),
                writable_opens: RefCell::new(Vec::new()),
            }
        }

        fn written(&self) -> Vec<&'static str> {
            self.writes.borrow().iter().map(|(name, _, _)| *name).collect()
        }
    }

    impl Registry for FakeRegistry {
        type Key = FakeKey;

        fn open_root(&self) -> Result<Option<FakeKey>, Thrown> {
            self.scans.set(self.scans.get() + 1);
            Ok(self.root?.then_some(FakeKey::Root))
        }

        fn subkey_names(&self, key: &FakeKey) -> Result<Vec<Vec<u16>>, Thrown> {
            assert_eq!(*key, FakeKey::Root);
            if let Some(error) = self.names_error {
                return Err(error);
            }
            Ok(self.entries.iter().filter(|entry| entry.from_scan <= self.scans.get()).map(|entry| w(entry.name)).collect())
        }

        fn open_subkey(&self, parent: &FakeKey, name: &[u16], writable: bool) -> Result<Option<FakeKey>, Thrown> {
            assert_eq!(*parent, FakeKey::Root);
            let index = self.entries.iter().position(|entry| w(entry.name) == name).expect("只会打开枚举出来的子键");
            let entry = &self.entries[index];
            if writable {
                self.writable_opens.borrow_mut().push(entry.name);
            }
            let present = if writable { entry.open_write? } else { entry.open_read? };
            Ok(present.then_some(FakeKey::Entry(index, writable)))
        }

        fn get_value(&self, key: &FakeKey, name: &str) -> Result<RegValue, Thrown> {
            let FakeKey::Entry(index, writable) = *key else { panic!("根键上不读值") };
            let entry = &self.entries[index];
            if let Some(error) = entry.read_error {
                return Err(error);
            }
            Ok(match name {
                "ExecutablePath" => entry.executable.clone(),
                "IsPromoted" if writable && entry.reread.is_some() => entry.reread.clone().unwrap(),
                "IsPromoted" => entry.promoted.clone(),
                _ => panic!("不读别的值：{name}"),
            })
        }

        fn set_dword(&self, key: &FakeKey, name: &str, value: u32) -> Result<(), Thrown> {
            let FakeKey::Entry(index, writable) = *key else { panic!("根键上不写值") };
            // 只读打开的键上写：.NET 的 EnsureWriteable 抛 UnauthorizedAccessException（不该走到这里）
            assert!(writable, "只在可写打开的键上写");
            let entry = &self.entries[index];
            if let Some(error) = entry.write_error {
                return Err(error);
            }
            assert_eq!(name, "IsPromoted");
            self.writes.borrow_mut().push((entry.name, "IsPromoted", value));
            Ok(())
        }
    }

    const OWN: &str = r"C:\Program Files\ScreenMemo\screenmemo-native.exe";

    fn scan(registry: &FakeRegistry) -> Result<usize, Thrown> {
        let known = folders(&[(PROGRAM_FILES, r"C:\Program Files")]);
        promote_own_entries(registry, &own_of(&[OWN]), &known)
    }

    #[test]
    fn promotes_every_own_entry_and_leaves_others_alone() {
        let own_by_folder = format!(r"{PROGRAM_FILES}\ScreenMemo\screenmemo-native.exe");
        let mut chosen_hidden = entry("own-uid2-hidden", OWN);
        chosen_hidden.promoted = RegValue::Other; // 用户选了 0
        let mut shown = entry("own-text", r"c:\program files\screenmemo\SCREENMEMO-NATIVE.EXE");
        shown.promoted = RegValue::Text(w("1"));
        let mut other_missing = entry("other", r"C:\Program Files\Other\other.exe");
        other_missing.promoted = RegValue::Missing;
        let mut not_text = entry("binary-path", OWN);
        not_text.executable = RegValue::Other; // ExecutablePath 不是字符串：as string 是 null
        let registry = FakeRegistry::new(vec![entry("own-uid1", &own_by_folder), chosen_hidden, other_missing, shown, not_text]);
        assert_eq!(scan(&registry), Ok(3));
        // 只有没有 IsPromoted 的自己的条目被写成 1；可写打开也只发生在它身上
        assert_eq!(*registry.writes.borrow(), vec![("own-uid1", "IsPromoted", 1)]);
        assert_eq!(*registry.writable_opens.borrow(), vec!["own-uid1"]);
    }

    #[test]
    fn rechecks_before_writing_and_skips_failed_entries() {
        let mut chosen_meanwhile = entry("chosen-meanwhile", OWN);
        chosen_meanwhile.reread = Some(RegValue::Other); // 两次打开之间用户选过：不写，但算处理过
        let mut gone = entry("gone", OWN);
        gone.open_read = Ok(false); // 正被 Explorer 删掉：OpenSubKey 返回 null
        let mut gone_before_write = entry("gone-before-write", OWN);
        gone_before_write.open_write = Ok(false); // 可写打开时已经没了：continue，不算
        let mut denied = entry("denied", OWN);
        denied.open_read = Err(Thrown::Security);
        let mut denied_write = entry("denied-write", OWN);
        denied_write.open_write = Err(Thrown::Security);
        let mut write_fails = entry("write-fails", OWN);
        write_fails.write_error = Some(Thrown::UnauthorizedAccess); // 写失败：跳过，不算
        let mut io = entry("io", OWN);
        io.read_error = Some(Thrown::Io);
        let registry =
            FakeRegistry::new(vec![chosen_meanwhile, gone, gone_before_write, denied, denied_write, write_fails, io, entry("ok", OWN)]);
        assert_eq!(scan(&registry), Ok(2));
        assert_eq!(registry.written(), vec!["ok"]);
    }

    #[test]
    fn exceptions_outside_io_and_permissions_abort_the_scan() {
        // 某个条目的 ExecutablePath 含非法字符：ArgumentException 冲出单条目的 catch，整次扫描失败（前面的写已经发生）
        let registry = FakeRegistry::new(vec![entry("ok", OWN), entry("bad", r"C:\bad|path.exe"), entry("after", OWN)]);
        assert_eq!(scan(&registry), Err(Thrown::Argument));
        assert_eq!(registry.written(), vec!["ok"]);
        // 读值时的「其他」异常（例如 REG_EXPAND_SZ 展开失败的 COMException）也一样
        let mut other = entry("other-error", OWN);
        other.read_error = Some(Thrown::Other);
        assert_eq!(scan(&FakeRegistry::new(vec![other])), Err(Thrown::Other));
        // 设置键不存在（Windows 10）：0；打不开（没权限）、枚举失败：抛
        let mut missing = FakeRegistry::new(vec![entry("ok", OWN)]);
        missing.root = Ok(false);
        assert_eq!(scan(&missing), Ok(0));
        let mut denied = FakeRegistry::new(vec![]);
        denied.root = Err(Thrown::Security);
        assert_eq!(scan(&denied), Err(Thrown::Security));
        let mut enumeration = FakeRegistry::new(vec![entry("ok", OWN)]);
        enumeration.names_error = Some(Thrown::Io);
        assert_eq!(scan(&enumeration), Err(Thrown::Io));
        assert!(enumeration.written().is_empty());
    }

    /// 虚拟时钟：sleep 只是把共享的「现在」往前拨。
    struct FakeClock {
        now: Rc<Cell<Duration>>,
        started: Duration,
    }

    impl Clock for FakeClock {
        fn elapsed(&self) -> Duration {
            self.now.get() - self.started
        }
        fn sleep(&mut self, duration: Duration) {
            self.now.set(self.now.get() + duration);
        }
    }

    fn clock(now: &Rc<Cell<Duration>>) -> impl FnMut() -> FakeClock + '_ {
        move || FakeClock { now: now.clone(), started: now.get() }
    }

    fn run(registry: &FakeRegistry, tray_ready_after: Option<Duration>, now: &Rc<Cell<Duration>>) -> Result<bool, Thrown> {
        let known = folders(&[(PROGRAM_FILES, r"C:\Program Files")]);
        let ready = || tray_ready_after.is_some_and(|after| now.get() >= after);
        promote_after_tray(registry, &own_of(&[OWN]), &known, &ready, clock(now))
    }

    #[test]
    fn polls_until_explorer_creates_the_entry() {
        let now = Rc::new(Cell::new(Duration::ZERO));
        let mut late = entry("late", OWN);
        late.from_scan = 3; // 第 3 次扫描（任务栏就绪后 1 s）才出现
        let registry = FakeRegistry::new(vec![entry("other", r"C:\other.exe"), late]);
        assert_eq!(run(&registry, Some(Duration::from_secs(2)), &now), Ok(true));
        assert_eq!(registry.scans.get(), 3);
        assert_eq!(now.get(), Duration::from_secs(3)); // 等任务栏 2 s + 扫描间隔 2 × 500 ms
        assert_eq!(registry.written(), vec!["late"]);
    }

    #[test]
    fn gives_up_after_fifteen_seconds_of_scanning() {
        let now = Rc::new(Cell::new(Duration::ZERO));
        let registry = FakeRegistry::new(vec![entry("other", r"C:\other.exe")]);
        assert_eq!(run(&registry, Some(Duration::ZERO), &now), Ok(false));
        // t = 0, 0.5, …, 15.0 各扫一次：elapsed ≥ 15 s 那次扫完才放弃
        assert_eq!(registry.scans.get(), 31);
        assert_eq!(now.get(), Duration::from_secs(15));
    }

    #[test]
    fn scans_even_when_the_taskbar_never_appears() {
        // 等满 120 s 任务栏也没出现：C# 照样去扫（Windows 10 上会因为没有设置键而报 promote-unavailable）
        let now = Rc::new(Cell::new(Duration::ZERO));
        let registry = FakeRegistry::new(vec![entry("own", OWN)]);
        assert_eq!(run(&registry, None, &now), Ok(true));
        assert_eq!(now.get(), Duration::from_secs(120));
        assert_eq!(registry.scans.get(), 1);
        // 扫描本身失败：Err（start() 里变成 promote-unavailable）
        let now = Rc::new(Cell::new(Duration::ZERO));
        let mut denied = FakeRegistry::new(vec![]);
        denied.root = Err(Thrown::Security);
        assert_eq!(run(&denied, Some(Duration::ZERO), &now), Err(Thrown::Security));
    }

    #[test]
    fn own_paths_are_this_executable() {
        let own = own_executable_paths();
        let exe = std::env::current_exe().unwrap();
        let exe: Vec<u16> = exe.as_os_str().to_string_lossy().encode_utf16().collect();
        assert_eq!(own.len(), 1, "普通路径：两种取法相同，去重后只剩一个");
        assert_eq!(same_path(&own[0], &exe), Ok(true));
    }

    #[test]
    fn real_known_folders() {
        let local: Vec<u16> = format!(r"{}\Programs", std::env::var("LOCALAPPDATA").unwrap()).encode_utf16().collect();
        let user_programs = known_folder_path(&guid_of(USER_PROGRAMS)).unwrap();
        assert!(equals_ordinal_ignore_case(&user_programs, &local));
        assert_eq!(known_folder_path(&guid_of(UNKNOWN)), None);
        let installed =
            format!(r"{}\Programs\ScreenMemoDesktop\resources\native\screenmemo-native.exe", std::env::var("LOCALAPPDATA").unwrap());
        let entry = format!(r"{USER_PROGRAMS}\ScreenMemoDesktop\resources\native\screenmemo-native.exe");
        assert_eq!(is_own_entry(Some(&w(&entry)), &own_of(&[&installed]), &known_folder_path), Ok(true));
        let wrong = format!(r"{PROGRAM_FILES}\ScreenMemoDesktop\resources\native\screenmemo-native.exe");
        assert_eq!(is_own_entry(Some(&w(&wrong)), &own_of(&[&installed]), &known_folder_path), Ok(false));
    }

    // ---- 真机只读扫描 / 和 C# 基线的对比（#[ignore]，手动运行；C# 侧的对比程序引用基线 exe 调 NotifyIconSettings，不进仓库） ----

    /// 只读包装：可写打开一律换成只读打开，写入只记下不落盘——真机测试绝不写注册表。
    struct ReadOnly {
        would_write: RefCell<usize>,
    }

    impl Registry for ReadOnly {
        type Key = registry::Key;
        fn open_root(&self) -> Result<Option<Self::Key>, Thrown> {
            CurrentUser.open_root()
        }
        fn subkey_names(&self, key: &Self::Key) -> Result<Vec<Vec<u16>>, Thrown> {
            CurrentUser.subkey_names(key)
        }
        fn open_subkey(&self, parent: &Self::Key, name: &[u16], _writable: bool) -> Result<Option<Self::Key>, Thrown> {
            CurrentUser.open_subkey(parent, name, false)
        }
        fn get_value(&self, key: &Self::Key, name: &str) -> Result<RegValue, Thrown> {
            CurrentUser.get_value(key, name)
        }
        fn set_dword(&self, _key: &Self::Key, _name: &str, _value: u32) -> Result<(), Thrown> {
            *self.would_write.borrow_mut() += 1;
            Ok(())
        }
    }

    fn category(thrown: Thrown) -> &'static str {
        match thrown {
            Thrown::Io | Thrown::UnauthorizedAccess | Thrown::Security => "!skip",
            _ => "!abort",
        }
    }

    /// 真实的 HKCU\Control Panel\NotifyIconSettings 只读扫一遍：每个子键打印「名字\t决定」（和 C# 基线的同格式输出对比）。
    /// 自己的路径取环境变量 SCREENMEMO_PROMOTE_OWN（';' 分隔），没有就用测试程序自己。
    /// `cargo test --locked --target x86_64-pc-windows-msvc -- --ignored real_registry_scan_read_only --nocapture`
    #[test]
    #[ignore]
    fn real_registry_scan_read_only() {
        let own: Vec<Vec<u16>> = match std::env::var("SCREENMEMO_PROMOTE_OWN") {
            Ok(paths) => paths.split(';').filter(|path| !path.is_empty()).map(w).collect(),
            Err(_) => own_executable_paths(),
        };
        let reader = ReadOnly { would_write: RefCell::new(0) };
        let root = reader.open_root().expect("打开设置键").expect("Windows 11 才有 NotifyIconSettings");
        let names = reader.subkey_names(&root).expect("枚举子键");
        let mut lines = Vec::new();
        let mut own_entries = 0;
        for name in &names {
            let decision = (|| -> Result<String, Thrown> {
                let Some(entry) = reader.open_subkey(&root, name, false)? else {
                    return Ok("<null-key>".into());
                };
                let executable = match reader.get_value(&entry, "ExecutablePath")? {
                    RegValue::Text(text) => Some(text),
                    _ => None,
                };
                let existing = reader.get_value(&entry, "IsPromoted")?;
                Ok(format!("{:?}", decide(executable.as_deref(), &existing, &own, &known_folder_path)?))
            })()
            .unwrap_or_else(|thrown| category(thrown).to_string());
            if decision == "Promote" || decision == "KeepExisting" {
                own_entries += 1;
            }
            lines.push(format!("{}\t{decision}", String::from_utf16_lossy(name)));
        }
        let handled = promote_own_entries(&reader, &own, &known_folder_path);
        println!("{}", lines.join("\n"));
        println!("entries={} own={own_entries} handled={handled:?} would_write={}", names.len(), reader.would_write.borrow());
        assert_eq!(handled, Ok(own_entries));
    }

    /// 和 C# 基线逐条对比纯函数：SCREENMEMO_PROMOTE_PARITY 指向的目录里有 corpus.txt（每行「操作\t参数…」）和 C# 测试程序
    /// 对同一份输入的输出 expected.txt；这里算出 actual.txt 写回同一目录，逐行比较。
    /// 记法：«XXXX» 是一个 UTF-16 码元，<null> 是 null；输出里 0x20–0x7E 以外的码元同样写成 «XXXX»，异常写成 !skip / !abort。
    #[test]
    #[ignore]
    fn parity_with_csharp_corpus() {
        let dir = std::path::PathBuf::from(std::env::var("SCREENMEMO_PROMOTE_PARITY").expect("SCREENMEMO_PROMOTE_PARITY"));
        let corpus = std::fs::read_to_string(dir.join("corpus.txt")).unwrap();
        let expected = std::fs::read_to_string(dir.join("expected.txt")).unwrap();
        let expected: Vec<&str> = expected.split('\n').collect();
        let registered: RefCell<HashMap<GUID, Option<Vec<u16>>>> = RefCell::new(HashMap::new());
        let fake = |id: &GUID| -> Option<Vec<u16>> {
            if let Some(path) = registered.borrow().get(id) {
                return path.clone();
            }
            Some(w(&format!(r"X:\g\{}", format!("{id:?}").to_lowercase())))
        };
        let mut actual = Vec::new();
        let mut totals: HashMap<String, (usize, usize)> = HashMap::new();
        let mut mismatches = Vec::new();
        for (number, line) in corpus.lines().enumerate() {
            let parts: Vec<&str> = line.split('\t').collect();
            let arg = |index: usize| parse_arg(parts.get(index).copied().unwrap_or(""));
            let own_start = match parts[0] {
                "own" | "own-real" => 2,
                "decide" => 3,
                _ => parts.len(),
            };
            let own: Vec<Vec<u16>> = parts.iter().skip(own_start).map(|part| parse_arg(part).unwrap_or_default()).collect();
            let result = match parts[0] {
                "folder" => {
                    registered.borrow_mut().insert(guid_of(parts[1]), arg(2));
                    "ok".to_string()
                }
                "expand" => show(expand_executable_path(arg(1).as_deref(), &fake)),
                "same" => same_path(&arg(1).unwrap_or_default(), &arg(2).unwrap_or_default())
                    .map_or_else(|t| category(t).into(), |b| b.to_string()),
                "norm" => normalize_path(&arg(1).unwrap_or_default()).map_or_else(|t| category(t).into(), show),
                "own" => is_own_entry(arg(1).as_deref(), &own, &fake).map_or_else(|t| category(t).into(), |b| b.to_string()),
                "own-real" => {
                    is_own_entry(arg(1).as_deref(), &own, &known_folder_path).map_or_else(|t| category(t).into(), |b| b.to_string())
                }
                "decide" => {
                    let value = parse_value(parts[2]);
                    decide(arg(1).as_deref(), &value, &own, &fake).map_or_else(|t| category(t).into(), |d| format!("{d:?}"))
                }
                "write" => should_write_promoted(&parse_value(parts[1])).to_string(),
                "known" => show(netpath::try_parse_braced_guid(&w(parts[1])).and_then(|id| known_folder_path(&id))),
                other => format!("unknown operation {other}"),
            };
            let want = expected.get(number).copied().unwrap_or("<missing>");
            let total = totals.entry(parts[0].to_string()).or_default();
            total.0 += 1;
            if result == want {
                total.1 += 1;
            } else {
                mismatches.push(format!("#{number} {line}\n    C#:   {want}\n    Rust: {result}"));
            }
            actual.push(result);
        }
        std::fs::write(dir.join("actual.txt"), actual.join("\n") + "\n").unwrap();
        let mut summary: Vec<_> = totals.into_iter().collect();
        summary.sort();
        for (op, (count, same)) in &summary {
            println!("{op}: {same}/{count}");
        }
        for mismatch in &mismatches {
            println!("{mismatch}");
        }
        assert!(mismatches.is_empty(), "{} 条和 C# 不一致", mismatches.len());
    }

    fn parse_arg(text: &str) -> Option<Vec<u16>> {
        if text == "<null>" {
            return None;
        }
        let mut units = Vec::new();
        let mut rest = text;
        while let Some(at) = rest.find('«') {
            units.extend(rest[..at].encode_utf16());
            let end = rest[at..].find('»').unwrap() + at;
            units.push(u16::from_str_radix(&rest[at + '«'.len_utf8()..end], 16).unwrap());
            rest = &rest[end + '»'.len_utf8()..];
        }
        units.extend(rest.encode_utf16());
        Some(units)
    }

    fn parse_value(text: &str) -> RegValue {
        match text {
            "<null>" => RegValue::Missing,
            text if text.starts_with("s:") => RegValue::Text(parse_arg(&text[2..]).unwrap()),
            _ => RegValue::Other,
        }
    }

    fn show(value: Option<Vec<u16>>) -> String {
        let Some(units) = value else {
            return "<null>".into();
        };
        units
            .iter()
            .map(|&unit| if (0x20..=0x7E).contains(&unit) { char::from(unit as u8).to_string() } else { format!("«{unit:04X}»") })
            .collect()
    }
}
