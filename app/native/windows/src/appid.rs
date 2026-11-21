//! 进程 → appId。归属 M-capture；frontmost 和 apps（运行中进程那一路）都用它，apps 只读调用。
//!
//! C# 的规则（ScreenMemoNative.cs ProcessPath / ProcessAppId）：
//! - 路径：`process.MainModule.FileName`；抛 Win32Exception / InvalidOperationException 时是 null。
//! - appId：`(path == null ? process.ProcessName + ".exe" : Path.GetFileName(path)).ToLowerInvariant()`。
//! - UWP 应用的前台窗口属于 ApplicationFrameHost，照样报 applicationframehost.exe —— 不要特殊处理（appId 是持久键）。
//!
//! 这里逐步复刻 .NET Framework 4.x 的实现（System.Diagnostics.Process / NtProcessManager），不用 QueryFullProcessImageNameW：
//! - `MainModule`：OpenProcess(QUERY_INFORMATION | VM_READ) → EnumProcessModules → 第一个模块的
//!   GetModuleInformation / GetModuleBaseName / GetModuleFileNameEx。取的是目标进程加载器里记的路径（启动时给的写法，
//!   可能是 8.3 短名），不是内核里规范化过的映像路径。提权进程（任务管理器等）打不开 → 退回进程名。
//!   C# 是 64 位进程（csc 默认 anycpu），32 位目标进程也能列模块，第一个模块就是 exe 本身；本助手同样是 64 位。
//! - `ProcessName`：系统进程快照（NtQuerySystemInformation，和 Toolhelp 快照同源）里的映像名，按 GetProcessShortName
//!   去掉 `.exe`（只认最后一个点之后正好是 .exe，大小写不敏感）。
//! - `Process.GetProcessById`：pid 不在 EnumProcesses 的列表里就抛 ArgumentException（frontmost 当作没有 appId）。
//!
//! .NET 里两个极少见的竞态会让 C# 的 frontmost 报错（NullReferenceException：主模块读到一半进程退出；
//! InvalidOperationException：取进程名时进程已退出），这里照样报错（[`process_app_id`] 返回 Err，文案是 .NET 的英文原文）；
//! listInstalledApps 遇到 [`MainModule::Missing`] 也照 C# 整个失败（见 apps.rs）。
//!
//! 继承自 .NET 的一个副作用也照抄：第一次用到 Process 类时打开 SeDebugPrivilege（[`ensure_debug_privilege`]）。
use crate::protocol::NULL_REFERENCE;
use crate::text;
use std::sync::Once;
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_HANDLE, ERROR_PARTIAL_COPY, HANDLE, HMODULE, LUID};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{
    EnumProcessModules, EnumProcesses, GetModuleBaseNameW, GetModuleFileNameExW, GetModuleInformation, MODULEINFO,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, IsWow64Process, OpenProcess, OpenProcessToken, Sleep, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
};

static DEBUG_PRIVILEGE: Once = Once::new();

/// .NET Framework 4.x 的 `System.Diagnostics.ProcessManager` 静态构造函数：第一次用到 Process 类（GetProcessById、
/// GetProcesses、MainModule……）时给本进程的令牌打开 SeDebugPrivilege——LookupPrivilegeValue → OpenProcessToken
/// (TOKEN_ADJUST_PRIVILEGES) → AdjustTokenPrivileges → CloseHandle，每一步失败都忽略。整个进程只做一次。
///
/// 令牌里只有提权运行（以管理员身份运行、兼容性里总是以管理员运行、关了 UAC、内置 Administrator）时才有这个特权；
/// 那时 C# 能打开别的账户（含 SYSTEM，受保护进程除外）的进程、读到 MainModule，不照抄的话这些窗口进程会退回进程名
/// （扩展名不是 .exe 的映像 appId 不同；listInstalledApps 的 name / path 不同）。普通运行时 AdjustTokenPrivileges 什么也不改。
/// 调用点照 C# 的触发时机放在 [`process_exists`]（GetProcessById）、[`main_module`]、`apps::processes::get_processes`。
pub fn ensure_debug_privilege() {
    DEBUG_PRIVILEGE.call_once(|| unsafe {
        let mut luid = LUID::default();
        if LookupPrivilegeValueW(None, w!("SeDebugPrivilege"), &mut luid).is_err() {
            return;
        }
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token).is_err() {
            return;
        }
        let privileges =
            TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }] };
        // 成功也可能只是 ERROR_NOT_ALL_ASSIGNED（令牌里没有这个特权）：.NET 不看，这里也不看
        let _ = AdjustTokenPrivileges(token, false, Some(&privileges), 0, None, None);
        let _ = CloseHandle(token);
    });
}

/// `process.MainModule.FileName` 的三种结局。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MainModule {
    /// 拿到了路径。
    Path(String),
    /// Win32Exception / InvalidOperationException（打不开进程、列不出模块……）：C# 的 ProcessPath 返回 null。
    Unavailable,
    /// MainModule 本身是 null（第一个模块读到一半被卸载 / 进程正在退出）：C# 在 `.FileName` 上抛 NullReferenceException，
    /// ProcessPath 不接，异常一路冒出去（frontmost 报错、listInstalledApps 整个失败）。由调用方决定怎么处理。
    Missing,
}

/// .NET 的 SR.NoProcessInfo：GetProcessById 得到的 Process 取 ProcessName 时进程已经不在快照里（InvalidOperationException）。
pub const PROCESS_EXITED: &str = "Process has exited, so the requested information is not available.";

/// C# Process.ProcessName：快照里的映像名按 GetProcessShortName 处理；进程不在快照里返回 None
/// （C# 抛 InvalidOperationException，消息 [`PROCESS_EXITED`]）。
pub fn process_name(pid: u32) -> Option<String> {
    snapshot_image_name(pid).map(|image| short_process_name(pid, image.as_deref()))
}

/// C# Frontmost 里 `ProcessAppId(Process.GetProcessById(pid))` 连同它外面的 catch（只接 ArgumentException / Win32Exception）：
/// - pid 不在 EnumProcesses 里（GetProcessById 抛 ArgumentException）→ Ok(None)；
/// - 有主模块路径 → 文件名小写；路径里有非法字符（Path.GetFileName 抛 ArgumentException）→ Ok(None)；
/// - 拿不到路径 → 进程名 + ".exe" 小写；
/// - 竞态：MainModule 是 null（NullReferenceException）、取进程名时进程已退出（InvalidOperationException）→ Err（C# 没接住，
///   frontmost 整个报错）。
pub fn process_app_id(pid: u32) -> Result<Option<String>, String> {
    if !process_exists(pid) {
        return Ok(None);
    }
    match main_module(pid) {
        MainModule::Path(path) => Ok(try_app_id_from_path(&path)),
        MainModule::Missing => Err(NULL_REFERENCE.to_string()),
        MainModule::Unavailable => match process_name(pid) {
            Some(name) => Ok(Some(fallback_app_id(&name))),
            None => Err(PROCESS_EXITED.to_string()),
        },
    }
}

/// `Path.GetFileName(path).ToLowerInvariant()`（开始菜单快捷方式的目标、进程路径共用）。调用方保证路径里没有非法字符
/// （否则用 [`try_app_id_from_path`]）。
pub fn app_id_from_path(path: &str) -> String {
    text::to_lower_invariant(text::file_name(path))
}

/// 同 [`app_id_from_path`]，路径里有 .NET 的非法路径字符时（Path.GetFileName 抛 ArgumentException）返回 None。
pub fn try_app_id_from_path(path: &str) -> Option<String> {
    if text::has_illegal_path_chars(path) {
        None
    } else {
        Some(app_id_from_path(path))
    }
}

/// 拿不到路径时的 appId：`(process.ProcessName + ".exe").ToLowerInvariant()`。apps 已经有快照里的进程名时直接用这个。
pub fn fallback_app_id(process_name: &str) -> String {
    text::to_lower_invariant(&format!("{process_name}.exe"))
}

/// .NET 的 NtProcessInfoHelper：快照条目 → ProcessName。`image` 是快照里的映像名（None = 系统没给名字）。
/// 没有名字时 pid 4 是 "System"、pid 0 是 "Idle"，其余是 pid 的十进制；有名字时按 GetProcessShortName 处理。
pub fn short_process_name(pid: u32, image: Option<&str>) -> String {
    match image {
        Some(name) => process_short_name(name),
        None => match pid {
            4 => "System".to_string(),
            0 => "Idle".to_string(),
            _ => pid.to_string(),
        },
    }
}

/// .NET 的 GetProcessShortName（照抄 perfsprc.c 的规则）：取最后一个 '\\' 之后、最后一个 '.' 之前的部分，
/// 但只有最后一个点之后正好是 ".exe"（大小写不敏感）才去掉扩展名。
fn process_short_name(name: &str) -> String {
    if name.is_empty() {
        return String::new();
    }
    let units: Vec<u16> = name.encode_utf16().collect();
    let mut slash: isize = -1;
    let mut period: isize = -1;
    for (index, &unit) in units.iter().enumerate() {
        if unit == u16::from(b'\\') {
            slash = index as isize;
        } else if unit == u16::from(b'.') {
            period = index as isize;
        }
    }
    let last = units.len() as isize - 1;
    let end = if period == -1 {
        last
    } else {
        let extension = String::from_utf16_lossy(&units[period as usize..]);
        if text::equals_ordinal_ignore_case(".exe", &extension) {
            period - 1
        } else {
            last
        }
    };
    let start = if slash == -1 { 0 } else { slash + 1 };
    if end < start {
        return String::new();
    }
    String::from_utf16_lossy(&units[start as usize..=end as usize])
}

/// `Process.GetProcessById` 的存在检查：EnumProcesses 的列表里有没有这个 pid（EnumProcesses 失败 = Win32Exception，也算没有）。
pub fn process_exists(pid: u32) -> bool {
    // GetProcessById 先调 ProcessManager.IsProcessRunning：pid 不存在时也已经触发了
    ensure_debug_privilege();
    let mut ids = vec![0u32; 256];
    loop {
        let mut size = 0u32;
        let bytes = (ids.len() * 4) as u32;
        if unsafe { EnumProcesses(ids.as_mut_ptr(), bytes, &mut size) }.is_err() {
            return false;
        }
        if size == bytes {
            let doubled = ids.len() * 2;
            ids = vec![0u32; doubled];
            continue;
        }
        return ids[..size as usize / 4].contains(&pid);
    }
}

/// 进程句柄，析构时关闭。
struct Process(HANDLE);

impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// `process.MainModule.FileName`：照 .NET Framework 的 NtProcessManager.GetModuleInfos(pid, firstModuleOnly: true)。
pub fn main_module(pid: u32) -> MainModule {
    ensure_debug_privilege();
    // System（4）和 Idle（0）没有模块：Win32Exception
    if pid == 4 || pid == 0 {
        return MainModule::Unavailable;
    }
    // 打不开（拒绝访问 / 进程已退出）：Win32Exception / InvalidOperationException
    let process = match unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid) } {
        Ok(handle) => Process(handle),
        Err(_) => return MainModule::Unavailable,
    };
    let mut modules: Vec<HMODULE> = vec![HMODULE::default(); 64];
    let count = loop {
        let mut needed = 0u32;
        let bytes = (modules.len() * size_of::<HMODULE>()) as u32;
        let mut listed = unsafe { EnumProcessModules(process.0, modules.as_mut_ptr(), bytes, &mut needed) }.is_ok();
        if !listed {
            // .NET：先查 WOW64（本进程是 64 位，只有 IsWow64Process 失败才会在这里抛），再重试 50 次、每次 Sleep(1)
            // （加载器正在改模块表时 EnumProcessModules 会偶发失败）
            let mut own = windows::core::BOOL(0);
            let mut target = windows::core::BOOL(0);
            unsafe {
                if IsWow64Process(GetCurrentProcess(), &mut own).is_err() || IsWow64Process(process.0, &mut target).is_err() {
                    return MainModule::Unavailable;
                }
            }
            if own.as_bool() && !target.as_bool() {
                return MainModule::Unavailable;
            }
            for _ in 0..50 {
                listed = unsafe { EnumProcessModules(process.0, modules.as_mut_ptr(), bytes, &mut needed) }.is_ok();
                if listed {
                    break;
                }
                unsafe { Sleep(1) };
            }
        }
        if !listed {
            return MainModule::Unavailable;
        }
        let count = needed as usize / size_of::<HMODULE>();
        if count <= modules.len() {
            break count;
        }
        let doubled = modules.len() * 2;
        modules = vec![HMODULE::default(); doubled];
    };
    if count == 0 {
        return MainModule::Missing;
    }
    match first_module_file_name(&process, modules[0]) {
        Ok(path) => MainModule::Path(path),
        // .NET 把 ERROR_INVALID_HANDLE / ERROR_PARTIAL_COPY 当作「模块刚被卸载」跳过 → 一个模块都没有 → MainModule 是 null
        Err(code) if code == ERROR_INVALID_HANDLE.0 || code == ERROR_PARTIAL_COPY.0 => MainModule::Missing,
        Err(_) => MainModule::Unavailable,
    }
}

/// 第一个模块：GetModuleInformation、GetModuleBaseName 都要成功（.NET 会读，失败就抛），再取 GetModuleFileNameEx。
/// 失败时返回 GetLastError。
fn first_module_file_name(process: &Process, module: HMODULE) -> Result<String, u32> {
    unsafe {
        let mut info = MODULEINFO::default();
        if GetModuleInformation(process.0, module, &mut info, size_of::<MODULEINFO>() as u32).is_err() {
            return Err(GetLastError().0);
        }
        // .NET：StringBuilder(1024)，nSize 传的是 Capacity * 2（按字符算多给了一倍），读回来最多 1024 个字符
        let mut base = vec![0u16; 2048];
        if GetModuleBaseNameW(process.0, Some(module), &mut base) == 0 {
            return Err(GetLastError().0);
        }
        let mut name = vec![0u16; 2048];
        let length = GetModuleFileNameExW(Some(process.0), Some(module), &mut name);
        if length == 0 {
            return Err(GetLastError().0);
        }
        let mut path = text::from_wide(&name[..(length as usize).min(1024)]);
        // smss.exe 在 Win32 子系统之前启动，路径是 \SystemRoot\System32\smss.exe：.NET 换成系统目录下的 smss.exe
        if text::equals_ordinal_ignore_case(&path, r"\SystemRoot\System32\smss.exe") {
            path = system_directory_smss();
        }
        // .NET 去掉 \\?\ 前缀（区分大小写的前缀比较）
        if let Some(rest) = path.strip_prefix(r"\\?\") {
            path = rest.to_string();
        }
        Ok(path)
    }
}

/// `Path.Combine(Environment.SystemDirectory, "smss.exe")`。
fn system_directory_smss() -> String {
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buffer = vec![0u16; 260];
    let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
    let directory = text::from_wide(&buffer[..length.min(buffer.len())]);
    if directory.ends_with(['\\', '/', ':']) || directory.is_empty() {
        format!("{directory}smss.exe")
    } else {
        format!("{directory}\\smss.exe")
    }
}

/// 快照里 pid 对应的映像名：外层 None = 进程不在快照里；内层 None = 系统没给名字（szExeFile 是空串）。
fn snapshot_image_name(pid: u32) -> Option<Option<String>> {
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut found = None;
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            if entry.th32ProcessID == pid {
                let image = text::from_wide(&entry.szExeFile);
                // Toolhelp 给 pid 0 编了个 "[System Process]"，系统快照里它其实没有名字（.NET 叫它 Idle）
                found = Some(if image.is_empty() || pid == 0 { None } else { Some(image) });
                break;
            }
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// C# ProcessPath（只在测试里用：产品代码直接看 [`main_module`] 的三种结局）。
    fn process_path(pid: u32) -> Option<String> {
        match main_module(pid) {
            MainModule::Path(path) => Some(path),
            MainModule::Unavailable | MainModule::Missing => None,
        }
    }

    #[test]
    fn short_name_follows_get_process_short_name() {
        assert_eq!(process_short_name("notepad.exe"), "notepad");
        assert_eq!(process_short_name("Taskmgr.EXE"), "Taskmgr");
        assert_eq!(process_short_name("a.b.exe"), "a.b");
        assert_eq!(process_short_name("foo.exe.exe"), "foo.exe");
        assert_eq!(process_short_name("logon.scr"), "logon.scr");
        assert_eq!(process_short_name("Registry"), "Registry");
        assert_eq!(process_short_name("x.exe1"), "x.exe1");
        assert_eq!(process_short_name(".exe"), "");
        assert_eq!(process_short_name(r"C:\dir.v2\app"), "app");
        assert_eq!(process_short_name(""), "");
        assert_eq!(short_process_name(4, None), "System");
        assert_eq!(short_process_name(0, None), "Idle");
        assert_eq!(short_process_name(1234, None), "1234");
    }

    #[test]
    fn fallback_keeps_non_exe_extensions() {
        // 进程名对 .scr 不去扩展名，再加 .exe：C# 就是这么拼的
        assert_eq!(fallback_app_id(&process_short_name("Bubbles.scr")), "bubbles.scr.exe");
        assert_eq!(fallback_app_id(&process_short_name("Taskmgr.exe")), "taskmgr.exe");
    }

    #[test]
    fn app_id_from_path_is_lower_file_name() {
        assert_eq!(app_id_from_path(r"C:\Program Files\Microsoft VS Code\Code.exe"), "code.exe");
        assert_eq!(app_id_from_path(r"C:\Windows\System32\ApplicationFrameHost.exe"), "applicationframehost.exe");
        assert_eq!(try_app_id_from_path("C:\\a|b\\c.exe"), None);
    }

    #[test]
    fn own_process_resolves_like_main_module() {
        let pid = std::process::id();
        let path = process_path(pid).expect("own main module");
        let exe = std::env::current_exe().unwrap();
        assert!(text::equals_ordinal_ignore_case(text::file_name(&path), exe.file_name().unwrap().to_str().unwrap()), "{path}");
        assert!(process_exists(pid));
        assert_eq!(process_app_id(pid), Ok(Some(app_id_from_path(&path))));
        assert!(process_name(pid).is_some());
    }

    #[test]
    fn system_processes_have_no_main_module() {
        assert_eq!(main_module(4), MainModule::Unavailable);
        assert_eq!(main_module(0), MainModule::Unavailable);
        assert_eq!(process_name(4).as_deref(), Some("System"));
        assert_eq!(process_name(0).as_deref(), Some("Idle"));
        // C# 基线：GetProcessById(0) 存在、读不了模块 → "Idle" + ".exe"
        assert_eq!(process_app_id(0), Ok(Some("idle.exe".to_string())));
        assert!(!process_exists(u32::MAX - 2));
        assert_eq!(process_app_id(u32::MAX - 2), Ok(None));
    }

    /// 本进程令牌里的 SeDebugPrivilege：None = 令牌里没有（普通运行），Some(是否已打开)。
    fn debug_privilege_state() -> Option<bool> {
        use windows::Win32::Security::{GetTokenInformation, TokenPrivileges, TOKEN_QUERY};
        unsafe {
            let mut luid = LUID::default();
            LookupPrivilegeValueW(None, w!("SeDebugPrivilege"), &mut luid).unwrap();
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).unwrap();
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenPrivileges, None, 0, &mut needed);
            let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
            GetTokenInformation(token, TokenPrivileges, Some(buffer.as_mut_ptr().cast()), needed, &mut needed).unwrap();
            let _ = CloseHandle(token);
            let header = &*(buffer.as_ptr() as *const TOKEN_PRIVILEGES);
            let entries = std::slice::from_raw_parts(header.Privileges.as_ptr(), header.PrivilegeCount as usize);
            entries
                .iter()
                .find(|entry| entry.Luid.LowPart == luid.LowPart && entry.Luid.HighPart == luid.HighPart)
                .map(|entry| entry.Attributes.0 & SE_PRIVILEGE_ENABLED.0 != 0)
        }
    }

    #[test]
    fn process_lookups_enable_se_debug_like_dotnet() {
        // pid 不存在也要触发（.NET 的 GetProcessById 先进 ProcessManager）
        assert!(!process_exists(u32::MAX - 2));
        assert!(DEBUG_PRIVILEGE.is_completed(), "第一次用到进程查询时就调整了令牌");
        // 提权运行（令牌里有 SeDebugPrivilege）时它现在是打开的；普通运行时令牌里没有，什么也不变
        if let Some(enabled) = debug_privilege_state() {
            assert!(enabled, "提权运行时 SeDebugPrivilege 应已打开（C# 的 ProcessManager 静态构造函数）");
        }
    }

    /// 全量对照：对本机所有进程比 C# 的 ProcessAppId / ProcessPath（appid-parity.cs 生成，路径放 SCREENMEMO_APPID_PARITY）。
    /// 每行 `pid\tappId\tpath`（null 写成空串前加 '!'）。两边各取一次，期间新起 / 退出的进程会对不上，只比两边都在的 pid。
    #[test]
    #[ignore]
    fn parity_with_dotnet_dump() {
        let path = std::env::var("SCREENMEMO_APPID_PARITY").expect("SCREENMEMO_APPID_PARITY");
        let data = std::fs::read_to_string(&path).expect("read dump");
        let mut checked = 0;
        let mut failures = Vec::new();
        let mut out = String::new();
        for line in data.lines() {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() != 3 {
                continue;
            }
            let pid: u32 = fields[0].parse().unwrap();
            let expected_id = (fields[1] != "!").then(|| fields[1].to_string());
            let expected_path = (fields[2] != "!").then(|| fields[2].to_string());
            if !process_exists(pid) {
                continue;
            }
            let id = process_app_id(pid).ok().flatten();
            let main = process_path(pid);
            out.push_str(&format!("{pid}\t{}\t{}\n", id.as_deref().unwrap_or("!"), main.as_deref().unwrap_or("!")));
            checked += 1;
            if id != expected_id || main != expected_path {
                failures.push(format!("{pid}: dotnet {expected_id:?} {expected_path:?} rust {id:?} {main:?}"));
            }
        }
        let _ = std::fs::write(format!("{path}.rs.tsv"), out);
        eprintln!("checked {checked}, failures {}", failures.len());
        for failure in &failures {
            eprintln!("{failure}");
        }
        assert!(failures.is_empty());
    }
}
