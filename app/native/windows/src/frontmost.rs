//! frontmost：前台窗口的应用和标题。归属 M-capture。
//!
//! C#（ScreenMemoNative.cs Frontmost）：GetForegroundWindow → GetWindowThreadProcessId → ProcessAppId；
//! 标题 GetWindowTextLength / GetWindowText。输出 `{appId: 小写 exe 名或 null, windowTitle: 空则 null, pid: 没有前台窗口时 0}`，
//! 键的顺序 appId、windowTitle、pid。这个操作永远不报错。
//! 托盘菜单弹着时前台是助手自己的隐藏窗口，报 screenmemo-native.exe（native.ts 的 normalizeFrontmost、config.ts 的
//! BUILTIN_EXCLUDED 依赖这个名字）。
use crate::appid;
use serde_json::{json, Value};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId};

pub fn frontmost() -> Value {
    unsafe {
        let window = GetForegroundWindow();
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, Some(&mut pid));
        let app_id = if pid == 0 { None } else { appid::process_app_id(pid) };
        // C#：StringBuilder(GetWindowTextLength + 1)，GetWindowText 最多拷 capacity - 1 个字符
        let length = GetWindowTextLengthW(window).max(0) as usize;
        let mut buffer = vec![0u16; length + 1];
        let copied = GetWindowTextW(window, &mut buffer).max(0) as usize;
        let title = String::from_utf16_lossy(&buffer[..copied.min(length)]);
        json!({
            "appId": app_id,
            "windowTitle": if title.is_empty() { None } else { Some(title) },
            "pid": pid,
        })
    }
}
