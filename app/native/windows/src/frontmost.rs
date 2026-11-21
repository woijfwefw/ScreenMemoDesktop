//! frontmost：前台窗口的应用和标题。归属 M-capture。
//!
//! C#（ScreenMemoNative.cs Frontmost）：GetForegroundWindow → GetWindowThreadProcessId → ProcessAppId(GetProcessById(pid))；
//! 标题 `new StringBuilder(GetWindowTextLength + 1)` + GetWindowText（最多拷 capacity - 1 个字符，读到第一个 NUL）。
//! 输出 `{appId: 小写 exe 名或 null, windowTitle: 空则 null, pid: 没有前台窗口时 0}`，键的顺序 appId、windowTitle、pid。
//! - 没有前台窗口（锁屏、切桌面的瞬间）：pid 0、appId null，标题照样去取（GetWindowText(NULL) 是空串 → null）。
//! - UWP 应用（设置、计算器……）的前台窗口属于 ApplicationFrameHost.exe，照样报 applicationframehost.exe，不往里找 CoreWindow。
//! - 提权进程（任务管理器等）读不了模块：退回进程名 + ".exe"（规则在 appid.rs）。
//! - 托盘菜单弹着时前台是助手自己的窗口，报 screenmemo-native.exe（native.ts 的 normalizeFrontmost、config.ts 的
//!   BUILTIN_EXCLUDED 依赖这个名字）。
//!
//! 只在进程恰好退出的竞态里报错，和 C# 一样（NullReferenceException / InvalidOperationException 的原文，见 appid.rs）；
//! 平时永远不报错。
use crate::{appid, text};
use serde_json::{json, Value};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId};

pub fn frontmost() -> Result<Value, String> {
    unsafe {
        let window = GetForegroundWindow();
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, Some(&mut pid));
        let app_id = if pid == 0 { None } else { appid::process_app_id(pid)? };
        let title = window_title(window);
        Ok(json!({
            "appId": app_id,
            "windowTitle": if title.is_empty() { None } else { Some(title) },
            "pid": pid,
        }))
    }
}

/// C#：`var title = new StringBuilder(GetWindowTextLength(window) + 1); GetWindowText(window, title, title.Capacity);`
/// 长度变长了就截在原来的长度；孤立代理项写 stdout 时换成 U+FFFD（C# 的 UTF-8 编码器也是这样）。
unsafe fn window_title(window: windows::Win32::Foundation::HWND) -> String {
    let length = GetWindowTextLengthW(window).max(0) as usize;
    let mut buffer = vec![0u16; length + 1];
    let copied = GetWindowTextW(window, &mut buffer).max(0) as usize;
    text::from_wide(&buffer[..copied.min(length)])
}
