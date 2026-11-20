//! 进程 → appId。归属 M-capture；frontmost 和 apps（运行中进程那一路）都用它，apps 只读调用。
//!
//! C# 的规则（ScreenMemoNative.cs ProcessPath / ProcessAppId）：
//! - 路径：`process.MainModule.FileName`（要 QUERY_INFORMATION | VM_READ，提权进程拿不到时抛 Win32Exception → null）。
//! - appId：`(path == null ? process.ProcessName + ".exe" : Path.GetFileName(path)).ToLowerInvariant()`。
//! - UWP 应用的前台窗口属于 ApplicationFrameHost，照样报 applicationframehost.exe —— 不要特殊处理（appId 是持久键）。
//!
//! 现在是原型实现：路径用 QueryFullProcessImageNameW（LIMITED 权限，提权进程也拿得到 → 和 C# 的回退结果可能不同，
//! 文件名大小写之外一般一致），进程名用 Toolhelp 快照。M-capture 负责核对 MainModule 的语义并决定取法。
use crate::text;
use windows::core::PWSTR;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

/// C# ProcessPath：进程 exe 的完整路径；取不到返回 None。
pub fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size);
        let _ = CloseHandle(process);
        result.ok()?;
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }
}

/// C# Process.ProcessName：映像名去掉 .exe；进程不存在返回 None。
pub fn process_name(pid: u32) -> Option<String> {
    let image = snapshot_image_name(pid)?;
    Some(match image.len().checked_sub(4) {
        Some(cut) if image.is_char_boundary(cut) && image[cut..].eq_ignore_ascii_case(".exe") => image[..cut].to_string(),
        _ => image,
    })
}

/// C# ProcessAppId；进程不存在（GetProcessById 抛 ArgumentException）返回 None。
pub fn process_app_id(pid: u32) -> Option<String> {
    match process_path(pid) {
        Some(path) => Some(app_id_from_path(&path)),
        None => process_name(pid).map(|name| text::to_lower_invariant(&format!("{name}.exe"))),
    }
}

/// `Path.GetFileName(path).ToLowerInvariant()`（开始菜单快捷方式的目标、进程路径共用）。
pub fn app_id_from_path(path: &str) -> String {
    text::to_lower_invariant(text::file_name(path))
}

fn snapshot_image_name(pid: u32) -> Option<String> {
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut found = None;
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            if entry.th32ProcessID == pid {
                found = Some(text::from_wide(&entry.szExeFile));
                break;
            }
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        found
    }
}
