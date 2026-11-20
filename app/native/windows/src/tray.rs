//! 录制图标（通知区域）：showIndicator / hideIndicator / 退出时收掉。归属 M-tray（连同 icon.rs、notice.rs）。
//!
//! 接口（main.rs 调用）：
//! - [`show`]：同步——图标真的应用（NIM_ADD / NIM_MODIFY）之后才返回，main 才回响应（C# 用 Control.Invoke）。
//! - [`hide`]：只收掉图标（NIM_DELETE），线程和隐藏窗口留着；还没 show 过时什么也不做。
//! - [`shutdown`]：stdin EOF 时调用，收掉图标、结束线程，最多等 2 秒（C# 的 Shutdown + Join(2000)）。
//!
//! 事件经 `crate::out::emit_event` 发：菜单「打开」/点通知 → "open"（之前 AllowSetForegroundWindow(ASFW_ANY)），「停止」→ "stop"。
//! 每个进程最多一次：notice（notice_text 非空）→ 开机通知（notice.rs 的节奏，事件 notice-shown / notice-unavailable），
//! promote 为 true → `crate::promote::start()`。
//!
//! 身份（最高风险）：Windows 11 的 NotifyIconSettings 按 (exe 路径, uID) 区分图标条目。uID 固定为 1（WinForms 第一个
//! NotifyIcon 的 uID），不用 GUID（NIF_GUID）——否则升级后变成新条目、掉回「^」且不会再被提出来。
//! 托盘窗口必须是隐藏的顶层窗口（HWND_MESSAGE 收不到 TaskbarCreated 广播），收到 TaskbarCreated 时重新 NIM_ADD。
//! 托盘线程 panic → `crate::spawn_critical` 让整个进程退出（window_proc 里的 panic 本来就会 abort）。
//!
//! 现在是原型实现（S0 搬进来：显示 / 改文案 / 隐藏 / 菜单 / TaskbarCreated / 点通知）；开机通知的弹出和重试、
//! 菜单焦点的边角、和 WinForms 行为的逐项对齐由 M-tray 完成。
use crate::{icon, out, promote};
use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::Duration;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY, NIN_BALLOONUSERCLICK, NOTIFYICONDATAW,
    NOTIFY_ICON_MESSAGE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu, DestroyWindow,
    DispatchMessageW, GetCursorPos, GetMessageW, PostMessageW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
    SetForegroundWindow, TrackPopupMenu, TranslateMessage, ASFW_ANY, HICON, HMENU, MF_STRING, MSG, TPM_RIGHTBUTTON, WINDOW_EX_STYLE,
    WM_APP, WM_COMMAND, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WNDCLASSW, WS_OVERLAPPED,
};

/// showIndicator 的参数（main.rs 照 C# 的 Handle 取好）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShowRequest {
    /// tooltip，缺省 "ScreenMemo"；显示时截到 63 个 UTF-16 单元
    pub tooltip: String,
    /// 「打开」菜单项；None 或空串时没有这一项（点通知也什么都不做）
    pub open_label: Option<String>,
    /// 「停止」菜单项（非空，main 已检查）
    pub stop_label: String,
    /// 是否提到可见区（每个进程最多一次）
    pub promote: bool,
    /// 开机通知（notice.title / notice.text；text 非空才弹，每个进程最多一次）
    pub notice_title: Option<String>,
    pub notice_text: Option<String>,
}

const WM_TRAY: u32 = WM_APP + 1;
const WM_REQUEST: u32 = WM_APP + 2;
const ID_OPEN: usize = 1;
const ID_STOP: usize = 2;
/// 托盘图标的 uID：固定 1（见模块说明）
const ICON_ID: u32 = 1;
const GONE: &str = "The recording indicator thread has exited.";
const START_FAILED: &str = "The recording indicator could not start.";

enum Request {
    Show(ShowRequest),
    Hide,
    Quit,
}
type Envelope = (Request, Sender<Result<(), String>>);

struct Worker {
    window: isize,
    requests: Sender<Envelope>,
}

static WORKER: Mutex<Option<Worker>> = Mutex::new(None);
/// Explorer 重启（任务栏重建）时广播的消息号：收到就重新添加图标。
static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);

pub fn show(request: ShowRequest) -> Result<(), String> {
    let mut worker = WORKER.lock().map_err(|_| GONE.to_string())?;
    if worker.is_none() {
        *worker = Some(start()?);
    }
    send(worker.as_ref().expect("started above"), Request::Show(request))
}

pub fn hide() -> Result<(), String> {
    let worker = WORKER.lock().map_err(|_| GONE.to_string())?;
    worker.as_ref().map_or(Ok(()), |worker| send(worker, Request::Hide))
}

/// stdin 关了（正常退出）：收掉图标，最多等 2 秒。
pub fn shutdown() {
    let Some(worker) = WORKER.lock().ok().and_then(|mut worker| worker.take()) else { return };
    let (reply, done) = channel();
    if worker.requests.send((Request::Quit, reply)).is_ok() && wake(worker.window) {
        let _ = done.recv_timeout(Duration::from_secs(2));
    }
}

fn send(worker: &Worker, request: Request) -> Result<(), String> {
    let (reply, done) = channel();
    worker.requests.send((request, reply)).map_err(|_| GONE.to_string())?;
    if !wake(worker.window) {
        return Err(GONE.into());
    }
    done.recv().map_err(|_| GONE.to_string())?
}

fn wake(window: isize) -> bool {
    unsafe { PostMessageW(Some(HWND(window as _)), WM_REQUEST, WPARAM(0), LPARAM(0)).is_ok() }
}

fn start() -> Result<Worker, String> {
    let (requests, inbox) = channel::<Envelope>();
    let (ready, started) = channel::<Result<isize, String>>();
    crate::spawn_critical("ScreenMemo recording indicator", move || run(inbox, ready)).map_err(|_| START_FAILED.to_string())?;
    let window = started.recv().map_err(|_| START_FAILED.to_string())??;
    Ok(Worker { window, requests })
}

/// 以下只在图标线程上用。
struct State {
    window: HWND,
    inbox: Receiver<Envelope>,
    icon: Option<HICON>,
    menu: Option<HMENU>,
    /// 菜单弹着的时候换下来的旧菜单，菜单关了再销毁
    retired: Vec<HMENU>,
    tip: [u16; 128],
    visible: bool,
    tracking: bool,
    open_available: bool,
    notice_shown: bool,
    promotion_started: bool,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
}

fn run(inbox: Receiver<Envelope>, ready: Sender<Result<isize, String>>) {
    unsafe {
        let instance = GetModuleHandleW(None).unwrap_or_default();
        let class = w!("ScreenMemoNativeIndicator");
        let class_info =
            WNDCLASSW { lpfnWndProc: Some(window_proc), hInstance: instance.into(), lpszClassName: class, ..Default::default() };
        RegisterClassW(&class_info);
        let window = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("ScreenMemo"),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance.into()),
            None,
        ) {
            Ok(window) => window,
            Err(error) => {
                // C# 报的是内层异常（GetBaseException）的消息
                let _ = ready.send(Err(error.message()));
                return;
            }
        };
        TASKBAR_CREATED.store(RegisterWindowMessageW(w!("TaskbarCreated")), Ordering::Relaxed);
        STATE.with(|state| {
            *state.borrow_mut() = Some(State {
                window,
                inbox,
                icon: None,
                menu: None,
                retired: Vec::new(),
                tip: [0; 128],
                visible: false,
                tracking: false,
                open_available: false,
                notice_shown: false,
                promotion_started: false,
            })
        });
        let _ = ready.send(Ok(window.0 as isize));
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

unsafe extern "system" fn window_proc(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_REQUEST => drain(window),
        WM_TRAY => {
            let event = (lparam.0 & 0xFFFF) as u32;
            if event == WM_RBUTTONUP || event == WM_LBUTTONUP {
                show_menu(window);
            } else if event == NIN_BALLOONUSERCLICK {
                // 点开机通知等同菜单里的「打开」（没有「打开」时什么也不做）
                if with_state(|state| state.open_available).unwrap_or(false) {
                    open_app();
                }
            }
        }
        WM_COMMAND => match wparam.0 & 0xFFFF {
            ID_OPEN => open_app(),
            ID_STOP => out::emit_event("stop"),
            _ => {}
        },
        _ if message != 0 && message == TASKBAR_CREATED.load(Ordering::Relaxed) => {
            with_state(|state| {
                if state.visible {
                    state.notify(NIM_ADD);
                }
            });
        }
        _ => return DefWindowProcW(window, message, wparam, lparam),
    }
    LRESULT(0)
}

/// 应用由引擎（后台的 node）拉起，按前台锁规则拿不到前台：点菜单 / 通知这一刻前台权限在助手这边，放给接下来的应用窗口。
fn open_app() {
    unsafe {
        let _ = AllowSetForegroundWindow(ASFW_ANY);
    }
    out::emit_event("open");
}

fn with_state<T>(action: impl FnOnce(&mut State) -> T) -> Option<T> {
    STATE.with(|state| state.borrow_mut().as_mut().map(action))
}

fn drain(window: HWND) {
    while let Some((request, reply)) = with_state(|state| state.inbox.try_recv().ok()).flatten() {
        let quit = matches!(request, Request::Quit);
        let result = with_state(|state| match request {
            Request::Show(request) => state.apply(&request),
            Request::Hide | Request::Quit => {
                state.remove();
                Ok(())
            }
        })
        .unwrap_or_else(|| Err(GONE.into()));
        if quit {
            unsafe {
                let _ = DestroyWindow(window);
                PostQuitMessage(0);
            }
        }
        let _ = reply.send(result);
    }
}

impl State {
    fn apply(&mut self, request: &ShowRequest) -> Result<(), String> {
        unsafe {
            if self.icon.is_none() {
                self.icon = Some(icon::recording_icon().ok_or("The recording icon could not be created.")?);
            }
            // NotifyIcon.Text 最多 63 个字符（UTF-16 单元）
            self.tip = [0; 128];
            for (slot, unit) in self.tip.iter_mut().zip(request.tooltip.encode_utf16().take(63)) {
                *slot = unit;
            }
            let menu = CreatePopupMenu().map_err(|error| error.message())?;
            let open = request.open_label.as_deref().filter(|label| !label.is_empty());
            self.open_available = open.is_some();
            if let Some(open) = open {
                AppendMenuW(menu, MF_STRING, ID_OPEN, PCWSTR(wide(&open.replace('&', "&&")).as_ptr())).map_err(|error| error.message())?;
            }
            AppendMenuW(menu, MF_STRING, ID_STOP, PCWSTR(wide(&request.stop_label.replace('&', "&&")).as_ptr()))
                .map_err(|error| error.message())?;
            if let Some(previous) = self.menu.replace(menu) {
                self.retire(previous);
            }
            // 任务栏还没好时 NIM_ADD 会失败：仍记成显示，等 TaskbarCreated 再补（WinForms 也是这样）
            if !self.visible || !self.notify(NIM_MODIFY) {
                self.notify(NIM_ADD);
            }
            self.visible = true;
        }
        if request.notice_text.as_deref().is_some_and(|text| !text.is_empty()) && !self.notice_shown {
            self.notice_shown = true;
            // M-tray：任务栏就绪后弹一次通知（NIF_INFO），每秒重试，节奏见 notice::after_attempt
        }
        if request.promote && !self.promotion_started {
            self.promotion_started = true;
            promote::start();
        }
        Ok(())
    }

    fn notify(&self, message: NOTIFY_ICON_MESSAGE) -> bool {
        let data = NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: self.window,
            uID: ICON_ID,
            uFlags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
            uCallbackMessage: WM_TRAY,
            hIcon: self.icon.unwrap_or_default(),
            szTip: self.tip,
            ..Default::default()
        };
        unsafe { Shell_NotifyIconW(message, &data).as_bool() }
    }

    fn remove(&mut self) {
        if self.visible {
            self.notify(NIM_DELETE);
            self.visible = false;
        }
        if let Some(icon) = self.icon.take() {
            unsafe {
                let _ = DestroyIcon(icon);
            }
        }
        if let Some(menu) = self.menu.take() {
            self.retire(menu);
        }
    }

    fn retire(&mut self, menu: HMENU) {
        if self.tracking {
            self.retired.push(menu);
        } else {
            unsafe {
                let _ = DestroyMenu(menu);
            }
        }
    }
}

fn show_menu(window: HWND) {
    let Some(Some(menu)) = with_state(|state| {
        if state.tracking || state.menu.is_none() {
            return None;
        }
        state.tracking = true;
        state.menu
    }) else {
        return;
    };
    unsafe {
        let mut point = POINT::default();
        let _ = GetCursorPos(&mut point);
        // 不先把自己设成前台，点菜单外面时菜单不会消失
        let _ = SetForegroundWindow(window);
        let _ = TrackPopupMenu(menu, TPM_RIGHTBUTTON, point.x, point.y, None, window, None);
        let _ = PostMessageW(Some(window), WM_NULL, WPARAM(0), LPARAM(0));
    }
    with_state(|state| {
        state.tracking = false;
        for menu in state.retired.drain(..) {
            unsafe {
                let _ = DestroyMenu(menu);
            }
        }
    });
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}
