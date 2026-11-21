//! 黑盒：录制图标真的进通知区域（会在屏幕右下角出现几秒，所以默认不跑）。
//! 手动跑：在 app/native/windows 下 `cargo test --locked --target x86_64-pc-windows-msvc --test tray -- --ignored`
//!
//! 守的是最高风险的几项：图标身份 (窗口, uID) 里 uID 固定为 1——hide 再 show 也是 1（C# 会变成 2，Explorer 当成新图标）；
//! 菜单命令 / 点通知的事件行；hideIndicator 和 stdin EOF 都把图标从通知区域删掉；外面发来的 WM_CLOSE 不销毁窗口
//! （以前会：图标留成残影，排在后面的请求随窗口丢掉、助手卡死），窗口没了时换新窗口、图标仍是 uID 1。
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Shell::{Shell_NotifyIconGetRect, NOTIFYICONIDENTIFIER};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetWindowThreadProcessId, IsWindow, PostMessageW, SC_CLOSE, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_SYSCOMMAND, WM_USER,
};

const EXE: &str = env!("CARGO_BIN_EXE_screenmemo-native");
/// 托盘回调消息（WinForms 的 WM_TRAYMOUSEMESSAGE）和点通知（NIN_BALLOONUSERCLICK）。
const WM_TRAY: u32 = WM_USER + 1024;
const NIN_BALLOONUSERCLICK: isize = (WM_USER + 5) as isize;

struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
}

impl Helper {
    fn start() -> Helper {
        let mut child = Command::new(EXE).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().expect("spawn helper");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("stdout");
        let (sender, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Helper { child, stdin, lines }
    }

    fn send(&mut self, line: &str) -> String {
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin.write_all(format!("{line}\n").as_bytes()).expect("write request");
        stdin.flush().expect("flush");
        self.next_line(Duration::from_secs(20)).expect("a response")
    }

    fn next_line(&self, timeout: Duration) -> Option<String> {
        self.lines.recv_timeout(timeout).ok()
    }

    /// 图标窗口：类名 ScreenMemoNativeIndicator、属于这个进程的顶层窗口。
    fn window(&self) -> HWND {
        let mut after = None;
        loop {
            let window = unsafe { FindWindowExW(None, after, w!("ScreenMemoNativeIndicator"), None) }.expect("indicator window");
            let mut pid = 0u32;
            unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
            if pid == self.child.id() {
                return window;
            }
            after = Some(window);
        }
    }

    fn post(&self, window: HWND, message: u32, wparam: usize, lparam: isize) {
        unsafe { PostMessageW(Some(window), message, WPARAM(wparam), LPARAM(lparam)) }.expect("post");
    }
}

impl Drop for Helper {
    /// 测试失败（断言 panic）时别留下助手进程：它可能正卡在某个请求上、不理 stdin EOF。
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 通知区域里有没有 (window, uid) 这个图标。
fn icon_exists(window: HWND, uid: u32) -> bool {
    let identifier =
        NOTIFYICONIDENTIFIER { cbSize: size_of::<NOTIFYICONIDENTIFIER>() as u32, hWnd: window, uID: uid, ..Default::default() };
    unsafe { Shell_NotifyIconGetRect(&identifier) }.is_ok()
}

const EVENT_OPEN: &str = r#"{"event":"indicator","action":"open"}"#;
const EVENT_STOP: &str = r#"{"event":"indicator","action":"stop"}"#;

#[test]
#[ignore = "会在通知区域真的显示图标；手动跑"]
fn indicator_keeps_uid_1_and_reports_menu_events() {
    let mut helper = Helper::start();
    let show = r#"{"id":1,"operation":"showIndicator","args":{"tooltip":"ScreenMemo 测试","openLabel":"打开 & 测试","stopLabel":"停止"}}"#;
    assert_eq!(helper.send(show), r#"{"id":1,"result":true}"#);
    let window = helper.window();
    assert!(icon_exists(window, 1), "图标用 uID 1 进了通知区域");
    assert!(!icon_exists(window, 2));

    // 第一次 show 的菜单命令 id：「打开」0x100、「停止」0x101
    let quiet = Duration::from_millis(500);
    helper.post(window, WM_COMMAND, 0x100, 0);
    assert_eq!(helper.next_line(Duration::from_secs(5)).as_deref(), Some(EVENT_OPEN));
    helper.post(window, WM_COMMAND, 0x101, 0);
    assert_eq!(helper.next_line(Duration::from_secs(5)).as_deref(), Some(EVENT_STOP));
    helper.post(window, WM_COMMAND, 0x101, 1);
    assert_eq!(helper.next_line(quiet), None, "lParam 不为 0 的 WM_COMMAND 不是菜单发的");
    helper.post(window, WM_TRAY, 1, NIN_BALLOONUSERCLICK);
    assert_eq!(helper.next_line(Duration::from_secs(5)).as_deref(), Some(EVENT_OPEN), "点通知 = 打开");

    // 换文案、没有「打开」：旧命令作废，点通知什么也不做
    assert_eq!(helper.send(r#"{"id":2,"operation":"showIndicator","args":{"stopLabel":"Stop"}}"#), r#"{"id":2,"result":true}"#);
    helper.post(window, WM_COMMAND, 0x101, 0);
    helper.post(window, WM_TRAY, 1, NIN_BALLOONUSERCLICK);
    assert_eq!(helper.next_line(quiet), None);
    helper.post(window, WM_COMMAND, 0x102, 0);
    assert_eq!(helper.next_line(Duration::from_secs(5)).as_deref(), Some(EVENT_STOP));

    // hide 删掉图标；再 show 仍然是 uID 1
    assert_eq!(helper.send(r#"{"id":3,"operation":"hideIndicator"}"#), r#"{"id":3,"result":true}"#);
    assert!(!icon_exists(window, 1), "hideIndicator 删掉了图标");
    assert_eq!(helper.send(r#"{"id":4,"operation":"showIndicator","args":{"stopLabel":"Stop"}}"#), r#"{"id":4,"result":true}"#);
    assert!(icon_exists(window, 1), "再 show 还是 uID 1");
    assert!(!icon_exists(window, 2));

    // stdin EOF：先删图标再以 0 退出
    drop(helper.stdin.take());
    let status = helper.child.wait().expect("wait");
    assert_eq!(status.code(), Some(0));
    assert!(!icon_exists(window, 1), "退出前删掉了图标");
}

#[test]
#[ignore = "会在通知区域真的显示图标；手动跑"]
fn close_messages_keep_the_icon_and_a_lost_window_is_replaced() {
    let mut helper = Helper::start();
    let show = |id: u32| format!(r#"{{"id":{id},"operation":"showIndicator","args":{{"stopLabel":"Stop"}}}}"#);
    assert_eq!(helper.send(&show(1)), r#"{"id":1,"result":true}"#);
    let window = helper.window();
    assert!(icon_exists(window, 1));

    // 不带 /F 的 taskkill 发 WM_CLOSE，Alt+F4 走到 SC_CLOSE：窗口和图标都留着，之后的请求照常
    helper.post(window, WM_CLOSE, 0, 0);
    helper.post(window, WM_SYSCOMMAND, SC_CLOSE as usize, 0);
    assert_eq!(helper.send(&show(2)), r#"{"id":2,"result":true}"#);
    assert!(unsafe { IsWindow(Some(window)) }.as_bool(), "WM_CLOSE 没有销毁窗口");
    assert!(icon_exists(window, 1), "WM_CLOSE 之后图标还在");

    // WM_DESTROY（NotifyIcon 的 UpdateIcon(false)）：图标删掉、线程结束；紧接着的 show（请求可能排在 WM_DESTROY 后面、
    // 落在正在结束的线程上）换一个新窗口，图标仍是 uID 1——不能在旧窗口上回 true、随后图标跟着窗口消失
    helper.post(window, WM_DESTROY, 0, 0);
    assert_eq!(helper.send(&show(3)), r#"{"id":3,"result":true}"#);
    assert!(!icon_exists(window, 1), "WM_DESTROY 删掉了旧窗口的图标");
    assert!(!unsafe { IsWindow(Some(window)) }.as_bool(), "线程结束时销毁了窗口");
    let replacement = helper.window();
    assert_ne!(replacement, window);
    assert!(icon_exists(replacement, 1), "换了窗口，图标还是 uID 1");
    assert!(!icon_exists(replacement, 2));
    assert_eq!(helper.send(r#"{"id":4,"operation":"hideIndicator"}"#), r#"{"id":4,"result":true}"#);
    assert!(!icon_exists(replacement, 1));
    assert_eq!(helper.send(&show(5)), r#"{"id":5,"result":true}"#);
    assert!(icon_exists(replacement, 1));

    drop(helper.stdin.take());
    let status = helper.child.wait().expect("wait");
    assert_eq!(status.code(), Some(0));
    assert!(!icon_exists(replacement, 1), "退出前删掉了图标");
}
