//! 开机通知的重试节奏（C# 的 TrayNotice，纯函数）和任务栏就绪判断。归属 M-tray。
//! promote.rs 只读调用 [`tray_ready`] 和 [`GIVE_UP_SECONDS`]（等任务栏也最多等这么久）。
//!
//! C#：图标线程先试一次，没成就每秒（1 秒定时器）再试，每次试完问 after_attempt 下一步。
//! 弹通知本身（NIM_MODIFY + NIF_INFO、标题 ≤63、正文 ≤255、超时 10000、NIIF_NONE，以 Shell_NotifyIcon 返回值为准）
//! 和 notice-shown / notice-unavailable 事件由 tray.rs 做。
use windows::core::{w, PCWSTR};
use windows::Win32::UI::WindowsAndMessaging::FindWindowW;

/// 最多等这么多秒（任务栏还没建好、图标还没进通知区域）；提到可见区的线程等任务栏也用它。
pub const GIVE_UP_SECONDS: u32 = 120;
/// 任务栏在、通知却连续这么多次没被收下（图标不在通知区域）：重新添加一次图标。
pub const READD_AFTER_FAILURES: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// 系统收下了：结束
    Done,
    /// 下一秒再试
    Wait,
    /// 重新添加图标（NIM_DELETE + NIM_ADD），下一秒再试
    Readd,
    /// 等满了：不弹了
    GiveUp,
}

/// TrayNotice.AfterAttempt。
pub fn after_attempt(shown: bool, tray_ready: bool, failures_while_ready: u32, waited_seconds: u32) -> Step {
    if shown {
        return Step::Done;
    }
    if waited_seconds >= GIVE_UP_SECONDS {
        return Step::GiveUp;
    }
    if tray_ready && failures_while_ready > 0 && failures_while_ready.is_multiple_of(READD_AFTER_FAILURES) {
        return Step::Readd;
    }
    Step::Wait
}

/// 任务栏（Shell_TrayWnd）在，通知区域才能接收图标和通知。
pub fn tray_ready() -> bool {
    unsafe { FindWindowW(w!("Shell_TrayWnd"), PCWSTR::null()).is_ok_and(|window| !window.is_invalid()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn after_attempt_matches_tray_notice() {
        assert_eq!(after_attempt(true, true, 5, 200), Step::Done);
        assert_eq!(after_attempt(false, true, 1, 120), Step::GiveUp);
        assert_eq!(after_attempt(false, true, 3, 3), Step::Readd);
        assert_eq!(after_attempt(false, true, 6, 6), Step::Readd);
        assert_eq!(after_attempt(false, true, 2, 2), Step::Wait);
        assert_eq!(after_attempt(false, false, 0, 10), Step::Wait);
        assert_eq!(after_attempt(false, true, 0, 0), Step::Wait);
    }
}
