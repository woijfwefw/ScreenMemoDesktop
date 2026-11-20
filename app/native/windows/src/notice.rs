//! 开机通知的重试节奏（C# 的 TrayNotice + AttemptNotice 里的两个计数，纯逻辑）和任务栏就绪判断。归属 M-tray。
//! promote.rs 只读调用 [`tray_ready`] 和 [`GIVE_UP_SECONDS`]（等任务栏也最多等这么久）。
//!
//! C#（ScreenMemoNative.cs ShowNoticeWhenTrayReady / AttemptNotice / TrayNotice）：图标线程先试一次，没成就开 1 秒的定时器，
//! 每次 Tick 先把「等了几秒」加 1 再试；每次试完按 [`Attempts::record`] 更新计数、问 [`after_attempt`] 下一步。
//! 弹通知本身（NIM_MODIFY + NIF_INFO、标题 ≤63、正文 ≤255、超时 10000、NIIF_NONE，以 Shell_NotifyIcon 返回值为准）、
//! 重新添加图标和 notice-shown / notice-unavailable 事件由 tray.rs 做。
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
/// - `shown`：这次系统收下了通知
/// - `tray_ready`：任务栏（Shell_TrayWnd）在
/// - `failures_while_ready`：任务栏在的情况下连续失败了几次（任务栏不在时清零）
/// - `waited_seconds`：从第一次尝试算起等了几秒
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

/// 一次开机通知的两个计数（C# 的 noticeWaitedSeconds / noticeFailuresWhileTrayReady，每次 ShowNoticeWhenTrayReady 清零）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Attempts {
    waited_seconds: u32,
    failures_while_ready: u32,
}

impl Attempts {
    /// 定时器到点（1 秒）：先加等待秒数，再试（C# 的 timer.Tick）。
    pub fn tick(&mut self) {
        self.waited_seconds = self.waited_seconds.saturating_add(1);
    }

    /// 记下一次尝试的结果并给出下一步（C# AttemptNotice 的计数规则：任务栏不在清零，在而没收下加 1）。
    /// `shown` 只在 `tray_ready` 时才可能为真（C#：`ready && TryShowNotice(...)`）。
    pub fn record(&mut self, tray_ready: bool, shown: bool) -> Step {
        if !tray_ready {
            self.failures_while_ready = 0;
        } else if !shown {
            self.failures_while_ready = self.failures_while_ready.saturating_add(1);
        }
        after_attempt(shown, tray_ready, self.failures_while_ready, self.waited_seconds)
    }
}

/// 任务栏（Shell_TrayWnd）在，通知区域才能接收图标和通知（C# 的 TrayReady：FindWindow 不为 0）。
pub fn tray_ready() -> bool {
    unsafe { FindWindowW(w!("Shell_TrayWnd"), PCWSTR::null()).is_ok_and(|window| !window.is_invalid()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn after_attempt_matches_tray_notice() {
        assert_eq!(after_attempt(true, true, 5, 200), Step::Done);
        assert_eq!(after_attempt(true, false, 0, 0), Step::Done);
        assert_eq!(after_attempt(false, true, 1, 120), Step::GiveUp);
        assert_eq!(after_attempt(false, false, 0, 121), Step::GiveUp);
        assert_eq!(after_attempt(false, true, 3, 120), Step::GiveUp, "GiveUp 先于 Readd");
        assert_eq!(after_attempt(false, true, 3, 3), Step::Readd);
        assert_eq!(after_attempt(false, true, 6, 6), Step::Readd);
        assert_eq!(after_attempt(false, true, 2, 2), Step::Wait);
        assert_eq!(after_attempt(false, true, 4, 4), Step::Wait);
        assert_eq!(after_attempt(false, false, 0, 10), Step::Wait);
        assert_eq!(after_attempt(false, false, 3, 10), Step::Wait, "任务栏不在时不重新添加");
        assert_eq!(after_attempt(false, true, 0, 0), Step::Wait);
    }

    /// 照 C# 的节奏跑一遍：第一次立刻试（waited 0），之后每秒 Tick 一次。
    fn run(mut attempt: impl FnMut(u32) -> (bool, bool)) -> Vec<(u32, Step)> {
        let mut attempts = Attempts::default();
        let mut steps = Vec::new();
        for second in 0..=GIVE_UP_SECONDS + 5 {
            if second > 0 {
                attempts.tick();
            }
            let (ready, shown) = attempt(second);
            let step = attempts.record(ready, ready && shown);
            steps.push((second, step));
            if matches!(step, Step::Done | Step::GiveUp) {
                break;
            }
        }
        steps
    }

    #[test]
    fn shown_on_the_first_attempt() {
        assert_eq!(run(|_| (true, true)), [(0, Step::Done)]);
    }

    #[test]
    fn readds_every_third_failure_while_the_tray_is_up() {
        // 任务栏一直在、图标一直不在：第 3、6、9…次失败重新添加，第 10 秒收下
        let steps = run(|second| (true, second == 10));
        let readds: Vec<u32> = steps.iter().filter(|(_, step)| *step == Step::Readd).map(|(second, _)| *second).collect();
        assert_eq!(readds, [2, 5, 8]);
        assert_eq!(steps.last(), Some(&(10, Step::Done)));
    }

    #[test]
    fn failures_reset_while_the_tray_is_down() {
        // 0、1 秒任务栏在但没收下（2 次失败），2 秒任务栏没了（清零），之后在：再失败 3 次才重新添加
        let steps = run(|second| (second != 2, second == 9));
        let readds: Vec<u32> = steps.iter().filter(|(_, step)| *step == Step::Readd).map(|(second, _)| *second).collect();
        assert_eq!(readds, [5, 8]);
        assert_eq!(steps.last(), Some(&(9, Step::Done)));
    }

    #[test]
    fn gives_up_after_120_seconds() {
        let steps = run(|_| (false, false));
        assert_eq!(steps.len(), GIVE_UP_SECONDS as usize + 1);
        assert_eq!(steps.last(), Some(&(GIVE_UP_SECONDS, Step::GiveUp)));
        assert!(steps[..steps.len() - 1].iter().all(|(_, step)| *step == Step::Wait));
    }

    #[test]
    fn shown_at_the_last_second_still_counts() {
        assert_eq!(run(|second| (true, second == GIVE_UP_SECONDS)).last(), Some(&(GIVE_UP_SECONDS, Step::Done)));
    }

    #[test]
    fn tray_ready_does_not_panic() {
        let _ = tray_ready();
    }
}
