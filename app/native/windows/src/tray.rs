//! 录制图标（通知区域）：showIndicator / hideIndicator / 退出时收掉。归属 M-tray（连同 icon.rs、notice.rs）。
//! 逐项复刻 C# 的 RecordingIndicator（ScreenMemoNative.cs）和它用到的 WinForms NotifyIcon / ContextMenu 的行为。
//!
//! # 接口（main.rs 调用）
//! - [`show`]：同步——图标真的应用（NIM_ADD / NIM_MODIFY）之后才返回，main 才回响应（C# 用 Control.Invoke）。
//!   开机通知的第一次尝试也在返回前做完（C# 在同一个 Invoke 里），所以 notice-shown 可能比 showIndicator 的响应行先到。
//! - [`hide`]：收掉图标（NIM_DELETE）、停掉开机通知的重试，线程和隐藏窗口留着；还没 show 过时什么也不做。
//! - [`shutdown`]：stdin EOF 时调用，收掉图标、结束线程，最多等 2 秒（C# 的 Shutdown + Join(2000)）。
//!
//! # 和 WinForms NotifyIcon 一致的细节
//! - 第一次 show 画图标、NIM_ADD；同一个图标再 show：tooltip 变了才 NIM_MODIFY（NotifyIcon.Text 的 setter），文案相同不发任何消息。
//! - NOTIFYICONDATA 用 V2 长度（cbSize = 到 dwInfoFlags 为止，WinForms 和 C# 都是这样）；不调 NIM_SETVERSION，回调消息
//!   WM_USER + 1024，lParam 就是鼠标消息。NIM_ADD 失败也记成已添加，等 TaskbarCreated 再补（WmTaskbarCreated）。
//! - tooltip 截到 63 个 UTF-16 单元（C# 的 Clip，可能截断代理对，和 C# 一样）。
//! - 菜单：左键抬起、右键抬起都弹（WinForms 右键自己弹，C# 给左键补了同一个）；弹之前 SetForegroundWindow，
//!   TrackPopupMenuEx(TPM_VERTICAL | TPM_RIGHTALIGN)，之后 PostMessage(WM_NULL)。菜单项 openLabel（空或 null 不显示）/ stopLabel，
//!   文案里的 & 写成 &&；文案正好是 "-" 时 WinForms 画成分隔线，这里也是。菜单像 WinForms 一样在弹出时才建，每次 show 换一批命令 id，
//!   旧菜单的点击（show 换了文案之后才到的 WM_COMMAND）不算数。WM_COMMAND 只认 lParam 为 0 的（菜单发的）。
//! - 「打开」/点开机通知：先 AllowSetForegroundWindow(ASFW_ANY) 再发 open；菜单里没有「打开」时点通知什么也不做。
//! - Explorer 重启（TaskbarCreated 广播）：图标在就重新 NIM_ADD。
//! - WM_DESTROY：图标还在就 NIM_DELETE（NotifyIcon.WndProc 的 UpdateIcon(false)），不留残影。
//!
//! # 和 C# 不同的一处：WM_CLOSE
//! 外面发来的 WM_CLOSE（不带 /F 的 `taskkill`，Alt+F4 走到的 SC_CLOSE）不理：隐藏窗口只由 stdin EOF（[`shutdown`]）销毁。
//! C# 的 NotifyIcon 窗口这时会被 DefWindowProc 销毁、图标消失，之后的 show 照样回 true 却不再显示图标（Visible 已经是 true），
//! 直到 hide 再 show；这里图标一直在。万一窗口还是没了（线程随之结束），下一次 show 会换一个新的图标线程再送一次（[`show`]），
//! 仍是本 exe + uID 1，同一个 NotifyIconSettings 条目。
//!
//! # 身份（最高风险）
//! Windows 11 的 NotifyIconSettings 按 (exe 路径, uID) 区分图标条目。uID 固定为 1（WinForms 第一个 NotifyIcon 的 uID），
//! 不用 GUID（NIF_GUID）——否则升级后变成新条目、掉回「^」且不会再被提出来。C# 在同一进程里 hide 再 show 会换成 uID 2、3…
//! （新的 NotifyIcon），这里有意保持 1。托盘窗口必须是隐藏的顶层窗口（HWND_MESSAGE 收不到 TaskbarCreated 广播）。
//!
//! # 每个进程最多一次（换了图标线程也不重来，见 [`NOTICE_STARTED`] / [`PROMOTION_STARTED`]）
//! - 开机通知（notice_text 非空）：图标在之后 NIM_MODIFY + NIF_INFO（标题 ≤63、正文 ≤255、超时 10000、NIIF_NONE），
//!   以返回值为准；没成就每秒再试，节奏和「任务栏在却连续失败 3 次就重新添加图标」见 notice.rs；结果发 notice-shown / notice-unavailable。
//!   hide 会停掉重试（之后不再弹，也不发事件）。
//! - promote 为 true：图标添加之后调用 `crate::promote::start()`。
//!
//! # 线程
//! 图标线程由 `crate::spawn_critical` 起，panic 让整个进程退出（window_proc 里的 panic 本来就会 abort）。
//! 处理 show / hide 请求时 panic：趁回复通道还活着就 [`crate::fatal`]（见 [`answer`]），Node 只看到进程崩溃，不会先收到一行错误。
//! Shell_NotifyIconW 内部向 Explorer 发 SendMessage，等回复期间别的线程 / 进程发来的消息会重入 window_proc：
//! 重入时状态正被外层借用，这条消息先排队，外层处理完马上补（见 [`window_proc`]），不会 RefCell 二次借用而 abort。
use crate::{icon, notice, out, promote};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::mem::offset_of;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::Duration;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_NONE, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
    NOTIFYICONDATAW_0, NOTIFY_ICON_DATA_FLAGS, NOTIFY_ICON_MESSAGE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, AppendMenuW, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu, DestroyWindow,
    DispatchMessageW, GetCursorPos, GetMessageW, KillTimer, PostMessageW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
    SetForegroundWindow, SetTimer, TrackPopupMenuEx, TranslateMessage, ASFW_ANY, HICON, HMENU, MF_SEPARATOR, MF_STRING, MSG,
    TPM_RIGHTALIGN, TPM_VERTICAL, WINDOW_EX_STYLE, WM_APP, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WM_TIMER,
    WM_USER, WNDCLASSW, WS_OVERLAPPED,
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

/// 托盘回调消息：WinForms NotifyIcon 的 WM_TRAYMOUSEMESSAGE（WM_USER + 1024）。
const WM_TRAY: u32 = WM_USER + 1024;
/// 主线程投来的请求（show / hide / quit）。
const WM_REQUEST: u32 = WM_APP + 1;
/// NIN_BALLOONUSERCLICK（WM_USER + 5）：点了开机通知。
const NIN_BALLOONUSERCLICK: u32 = WM_USER + 5;
/// 开机通知重试的定时器 id（1 秒，C# 的 System.Windows.Forms.Timer）。
const NOTICE_TIMER: usize = 1;
const NOTICE_INTERVAL_MS: u32 = 1000;
/// 托盘图标的 uID：固定 1（见模块说明）。
const ICON_ID: u32 = 1;
/// NOTIFYICONDATAW_V2_SIZE：到 dwInfoFlags 为止（WinForms 的 NOTIFYICONDATA 和 C# 的 NotifyIconData 都是这个长度）。
const NOTIFY_ICON_DATA_V2_SIZE: u32 = offset_of!(NOTIFYICONDATAW, guidItem) as u32;
/// NotifyIcon.Text 最多 63 个字符；NOTIFYICONDATA 的通知标题最多 63、正文最多 255。
const TIP_LENGTH: usize = 63;
const NOTICE_TITLE_LENGTH: usize = 63;
const NOTICE_TEXT_LENGTH: usize = 255;
/// ShowBalloonTip / NIF_INFO 的超时（Windows 10/11 忽略，照 C# 填）。
const NOTICE_TIMEOUT_MS: u32 = 10000;
/// 菜单命令 id 的范围（WinForms 的 Command：0x100 起）。
const FIRST_COMMAND: u16 = 0x0100;

/// 图标窗口建不出来：C# 的 `created.Handle` 抛 Win32Exception("Error creating window handle.")，
/// Show 包一层 InvalidOperationException 后回的是 GetBaseException（内层）的消息。
const CREATE_WINDOW_FAILED: &str = "Error creating window handle.";
/// 线程起不来：.NET 的 Thread.Start 抛 OutOfMemoryException（默认消息）。
const THREAD_START_FAILED: &str = "Insufficient memory to continue the execution of the program.";
/// 图标线程收不到请求：它的窗口被销毁、线程随之结束了，而且 [`show`] 换的新线程也送不到（或者 WORKER 的锁中毒了）。
/// 图标线程处理请求时 panic 不会走到这里：那时进程直接结束（[`answer`]），Node 只看到崩溃。
const GONE: &str = "The recording indicator thread has exited.";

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

/// 请求没送到图标线程，或者没等到回复：线程已经结束（窗口被销毁之后，见 WM_DESTROY）。
struct Gone;

static WORKER: Mutex<Option<Worker>> = Mutex::new(None);
/// Explorer 重启（任务栏重建）时广播的消息号：收到就重新添加图标。
static TASKBAR_CREATED: AtomicU32 = AtomicU32::new(0);
/// 开机通知、提到可见区已经开始过（C# 里是 RecordingIndicator 的字段，整个进程一份）：图标线程换过也不重来。
static NOTICE_STARTED: AtomicBool = AtomicBool::new(false);
static PROMOTION_STARTED: AtomicBool = AtomicBool::new(false);

pub fn show(request: ShowRequest) -> Result<(), String> {
    let mut worker = WORKER.lock().map_err(|_| GONE.to_string())?;
    // 第二轮：图标线程已经结束（窗口没了）时换一个新的再送一次——仍是本 exe + uID 1，同一个托盘条目
    for _ in 0..2 {
        if worker.is_none() {
            *worker = Some(start()?);
        }
        match send(worker.as_ref().expect("started above"), Request::Show(request.clone())) {
            Ok(result) => return result,
            Err(Gone) => *worker = None,
        }
    }
    Err(GONE.into())
}

pub fn hide() -> Result<(), String> {
    let mut worker = WORKER.lock().map_err(|_| GONE.to_string())?;
    let Some(current) = worker.as_ref() else { return Ok(()) };
    match send(current, Request::Hide) {
        Ok(result) => result,
        // 线程已经结束：图标在它的 WM_DESTROY 里删掉了。下一次 show 换新线程
        Err(Gone) => {
            *worker = None;
            Ok(())
        }
    }
}

/// stdin 关了（正常退出）：收掉图标、结束图标线程，最多等 2 秒。
pub fn shutdown() {
    let Some(worker) = WORKER.lock().ok().and_then(|mut worker| worker.take()) else { return };
    let (reply, done) = channel();
    if worker.requests.send((Request::Quit, reply)).is_ok() && wake(worker.window) {
        let _ = done.recv_timeout(Duration::from_secs(2));
    }
}

fn send(worker: &Worker, request: Request) -> Result<Result<(), String>, Gone> {
    let (reply, done) = channel();
    worker.requests.send((request, reply)).map_err(|_| Gone)?;
    if !wake(worker.window) {
        return Err(Gone);
    }
    done.recv().map_err(|_| Gone)
}

fn wake(window: isize) -> bool {
    unsafe { PostMessageW(Some(HWND(window as _)), WM_REQUEST, WPARAM(0), LPARAM(0)).is_ok() }
}

/// C# 的 EnsureThread：起线程、建窗口，等窗口建好；失败时下一次 show 再试。
fn start() -> Result<Worker, String> {
    let (requests, inbox) = channel::<Envelope>();
    let (ready, started) = channel::<Result<isize, String>>();
    crate::spawn_critical("ScreenMemo recording indicator", move || run(inbox, ready)).map_err(|_| THREAD_START_FAILED.to_string())?;
    let window = started.recv().map_err(|_| GONE.to_string())??;
    Ok(Worker { window, requests })
}

// ───────────────────────────── 纯逻辑 ─────────────────────────────

/// C# 的 Clip：超过 `length` 个 UTF-16 单元就截掉后面的（按单元截，可能把代理对截成一半，和 C# 的 Substring 一样）。
fn clip(text: &str, length: usize) -> Vec<u16> {
    text.encode_utf16().take(length).collect()
}

/// C# 的 MenuText：& 是菜单的助记符前缀，写成 && 才显示成 &。
fn menu_text(label: &str) -> String {
    label.replace('&', "&&")
}

/// WinForms MenuItem：文案正好是 "-"（弹出菜单里）画成分隔线。
fn is_separator(text: &str) -> bool {
    text == "-"
}

/// 把 UTF-16 单元放进 NOTIFYICONDATA 的定长数组（调用方保证比数组短，末尾留 0）。
fn fill(buffer: &mut [u16], units: &[u16]) {
    let length = units.len().min(buffer.len() - 1);
    buffer[..length].copy_from_slice(&units[..length]);
}

/// 菜单命令 id：每次 show 换新的一批，在 [FIRST_COMMAND, 0xFFFF] 里循环。
fn next_command(current: u16) -> u16 {
    if current == u16::MAX {
        FIRST_COMMAND
    } else {
        current + 1
    }
}

// ───────────────────────────── 图标线程 ─────────────────────────────

/// 菜单上的一项：命令 id + 已经转义过 & 的文案。
#[derive(Clone, Debug, PartialEq, Eq)]
struct MenuItem {
    command: u16,
    text: String,
}

/// 当前图标的菜单（C# 的 icon.ContextMenu）。
#[derive(Clone, Debug, PartialEq, Eq)]
struct Menu {
    open: Option<MenuItem>,
    stop: MenuItem,
}

enum Command {
    Open,
    Stop,
}

/// 正在重试的开机通知。
struct PendingNotice {
    title: String,
    text: String,
    attempts: notice::Attempts,
}

/// 以下只在图标线程上用。
struct State {
    window: HWND,
    inbox: Receiver<Envelope>,
    /// 图标图像；Some 等于 C# 的 NotifyIcon 存在（第一次 show 之后、hide 之前）
    icon: Option<HICON>,
    /// NotifyIcon 的 added：发过 NIM_ADD（不论成败）、还没 NIM_DELETE
    added: bool,
    /// NotifyIcon.Text（已截到 63）
    tip: Vec<u16>,
    menu: Option<Menu>,
    last_command: u16,
    /// 菜单正弹着（TrackPopupMenuEx 的模态循环里）
    tracking: bool,
    notice: Option<PendingNotice>,
    notice_timer: bool,
    /// 收到过 WM_DESTROY：线程正在结束，不再处理请求。队列里剩下的请求随 inbox 一起扔掉，主线程等到的是「断开」（[`Gone`]），
    /// 由 [`show`] 换新线程重送——不能在一个马上就没了的窗口上回 true
    closing: bool,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
    /// 重入时（状态正被外层借用）来的消息，外层处理完再补。
    static DEFERRED: RefCell<VecDeque<(u32, WPARAM, LPARAM)>> = const { RefCell::new(VecDeque::new()) };
}

fn run(inbox: Receiver<Envelope>, ready: Sender<Result<isize, String>>) {
    // 建窗口时 panic：趁 ready 还活着就结束进程（让 panic 展开出去的话 ready 先被扔掉，主线程会先回一行 GONE）
    let window = match catch_unwind(create_window) {
        Ok(Ok(window)) => window,
        Ok(Err(error)) => {
            let _ = ready.send(Err(error));
            return;
        }
        Err(_) => crate::fatal("录制图标线程建窗口时 panic"),
    };
    STATE.with(|state| *state.borrow_mut() = Some(State::new(window, inbox)));
    let _ = ready.send(Ok(window.0 as isize));
    unsafe {
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        // 正常退出（Quit）时窗口已经销毁，这里什么也不做；因为一条伪造的 WM_DESTROY 退出时窗口还在，趁线程局部状态还在销毁它
        let _ = DestroyWindow(window);
    }
    STATE.with(|state| state.borrow_mut().take());
}

/// 隐藏的顶层窗口（WinForms 的 NotifyIconNativeWindow：`new CreateParams()`，样式 0、没有标题、0×0、不显示）。
fn create_window() -> Result<HWND, String> {
    unsafe {
        let instance = GetModuleHandleW(None).map_err(|_| CREATE_WINDOW_FAILED.to_string())?;
        let class = w!("ScreenMemoNativeIndicator");
        let class_info =
            WNDCLASSW { lpfnWndProc: Some(window_proc), hInstance: instance.into(), lpszClassName: class, ..Default::default() };
        RegisterClassW(&class_info);
        TASKBAR_CREATED.store(RegisterWindowMessageW(w!("TaskbarCreated")), Ordering::Relaxed);
        CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR::null(), WS_OVERLAPPED, 0, 0, 0, 0, None, None, Some(instance.into()), None)
            .map_err(|_| CREATE_WINDOW_FAILED.to_string())
    }
}

/// 这个窗口自己处理的消息（其余交给 DefWindowProc）。
fn is_ours(message: u32, wparam: WPARAM, lparam: LPARAM) -> bool {
    match message {
        WM_REQUEST | WM_TRAY | WM_CLOSE | WM_DESTROY => true,
        WM_TIMER => wparam.0 == NOTICE_TIMER,
        // NotifyIcon：只有 lParam 为 0（菜单、加速键）的 WM_COMMAND 按命令 id 分发，其余交给 DefWndProc
        WM_COMMAND => lparam.0 == 0,
        _ => message != 0 && message == TASKBAR_CREATED.load(Ordering::Relaxed),
    }
}

unsafe extern "system" fn window_proc(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if !is_ours(message, wparam, lparam) {
        return unsafe { DefWindowProcW(window, message, wparam, lparam) };
    }
    // 外层正借着状态（例如在 Shell_NotifyIconW 里等 Explorer 回复时被重入）：先排队
    if STATE.with(|state| state.try_borrow_mut().is_err()) {
        DEFERRED.with(|queue| queue.borrow_mut().push_back((message, wparam, lparam)));
        return LRESULT(0);
    }
    handle(window, message, wparam, lparam);
    while let Some((message, wparam, lparam)) = DEFERRED.with(|queue| queue.borrow_mut().pop_front()) {
        handle(window, message, wparam, lparam);
    }
    LRESULT(0)
}

fn handle(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) {
    match message {
        WM_REQUEST => drain(window),
        WM_TRAY => match lparam.0 as u32 {
            // 右键：NotifyIcon 自己弹菜单；左键：C# 在 MouseUp 里调同一个 ShowContextMenu
            WM_LBUTTONUP | WM_RBUTTONUP => show_menu(window),
            // 点开机通知等同菜单里的「打开」（菜单里没有「打开」时什么也不做）
            NIN_BALLOONUSERCLICK => {
                if with_state(|state| state.menu.as_ref().is_some_and(|menu| menu.open.is_some())).unwrap_or(false) {
                    open_app();
                }
            }
            _ => {}
        },
        WM_COMMAND => match with_state(|state| state.command((wparam.0 & 0xFFFF) as u16)).flatten() {
            Some(Command::Open) => open_app(),
            Some(Command::Stop) => out::emit_event("stop"),
            None => {}
        },
        WM_TIMER => {
            with_state(State::notice_tick);
        }
        // 不交给 DefWindowProc：它会销毁窗口，图标留成残影；已经投给这个窗口、还在队列里的请求（WM_REQUEST）随窗口一起被丢掉，
        // 主线程就永远等在回复上（连 stdin EOF 都不再处理）。窗口只由 Quit 销毁，见模块说明
        WM_CLOSE => {}
        // NotifyIcon.WndProc：WM_DESTROY 时 UpdateIcon(false)。窗口没了，这个线程再也收不到请求，结束它（tray::show 会换新的）
        WM_DESTROY => {
            with_state(|state| {
                state.closing = true;
                state.set_visible(false);
            });
            unsafe { PostQuitMessage(0) };
        }
        _ => {
            // TaskbarCreated
            with_state(State::taskbar_created);
        }
    }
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
    while let Some((request, reply)) = with_state(|state| if state.closing { None } else { state.inbox.try_recv().ok() }).flatten() {
        match request {
            Request::Show(request) => {
                answer(reply, || with_state(|state| state.apply(&request)).unwrap_or_else(|| Err(GONE.into())));
            }
            Request::Hide => answer(reply, || {
                with_state(State::remove);
                Ok(())
            }),
            Request::Quit => {
                answer(reply, || {
                    with_state(State::remove);
                    unsafe {
                        let _ = DestroyWindow(window);
                        PostQuitMessage(0);
                    }
                    Ok(())
                });
                return;
            }
        }
    }
}

/// 处理一个请求并回复。处理时 panic：趁回复通道还活着就结束进程（[`crate::fatal`]）。让 panic 先展开出去的话，
/// 回复通道在展开途中被扔掉，主线程立刻回一行 GONE（Node 先当「显示失败」排一次重试），约 100 ms 后进程才在
/// window_proc 的边界 abort——Node 应该只看到崩溃。
fn answer(reply: Sender<Result<(), String>>, action: impl FnOnce() -> Result<(), String>) {
    answer_with(reply, action, || crate::fatal("录制图标线程处理请求时 panic"));
}

/// [`answer`] 的本体；`die` 在 action panic 时调用（产品里是不返回的 fatal，测试里换成能返回的）。
fn answer_with(reply: Sender<Result<(), String>>, action: impl FnOnce() -> Result<(), String>, die: impl FnOnce() -> Result<(), String>) {
    let result = catch_unwind(AssertUnwindSafe(action)).unwrap_or_else(|_| die());
    let _ = reply.send(result);
}

impl State {
    fn new(window: HWND, inbox: Receiver<Envelope>) -> State {
        State {
            window,
            inbox,
            icon: None,
            added: false,
            tip: Vec::new(),
            menu: None,
            last_command: FIRST_COMMAND - 1,
            tracking: false,
            notice: None,
            notice_timer: false,
            closing: false,
        }
    }

    /// C# 的 Show（Apply + 一次性的 notice / promote），在图标线程上。
    fn apply(&mut self, request: &ShowRequest) -> Result<(), String> {
        if self.icon.is_none() {
            // CreateRecordingIcon 失败时 C# 的 icon 还是 null，下一次 show 再画
            self.icon = Some(icon::recording_icon()?);
            self.added = false;
            self.tip.clear();
        }
        // icon.Text = Clip(tooltip, 63)：变了、并且已经添加过才 NIM_MODIFY
        let tip = clip(&request.tooltip, TIP_LENGTH);
        if tip != self.tip {
            self.tip = tip;
            if self.added {
                self.notify(NIM_MODIFY);
            }
        }
        // icon.ContextMenu = 新菜单（弹出时才建；旧菜单的命令作废）
        let open = request.open_label.as_deref().filter(|label| !label.is_empty()).map(|label| self.menu_item(label));
        let stop = self.menu_item(&request.stop_label);
        self.menu = Some(Menu { open, stop });
        // icon.Visible = true
        self.set_visible(true);
        // 每个助手进程只弹一次：语言切换后再 show 只是换文案
        if let Some(text) = request.notice_text.as_deref().filter(|text| !text.is_empty()) {
            if !NOTICE_STARTED.swap(true, Ordering::Relaxed) {
                self.start_notice(request.notice_title.as_deref().unwrap_or(""), text);
            }
        }
        if request.promote && !PROMOTION_STARTED.swap(true, Ordering::Relaxed) {
            promote::start();
        }
        Ok(())
    }

    fn menu_item(&mut self, label: &str) -> MenuItem {
        self.last_command = next_command(self.last_command);
        MenuItem { command: self.last_command, text: menu_text(label) }
    }

    /// WM_COMMAND 的命令 id → 当前菜单里的哪一项（不是当前菜单的 id 不算数，和 WinForms 释放掉的旧 MenuItem 一样）。
    fn command(&self, id: u16) -> Option<Command> {
        let menu = self.menu.as_ref()?;
        if menu.open.as_ref().is_some_and(|item| item.command == id && !is_separator(&item.text)) {
            Some(Command::Open)
        } else if menu.stop.command == id && !is_separator(&menu.stop.text) {
            Some(Command::Stop)
        } else {
            None
        }
    }

    /// NotifyIcon.Visible 的 setter（UpdateIcon）：显示时没添加过就 NIM_ADD（不论成败都记成已添加），隐藏时添加过就 NIM_DELETE。
    fn set_visible(&mut self, visible: bool) {
        if visible && self.icon.is_some() {
            if !self.added {
                self.notify(NIM_ADD);
                self.added = true;
            }
        } else if self.added {
            self.notify(NIM_DELETE);
            self.added = false;
        }
    }

    /// WmTaskbarCreated：added = false，再按 Visible 重新添加。
    fn taskbar_created(&mut self) {
        self.added = false;
        if self.icon.is_some() {
            self.set_visible(true);
        }
    }

    /// NIM_ADD / NIM_MODIFY / NIM_DELETE，带图标、tooltip 和回调消息（UpdateIcon 每次都发这三样）。
    fn notify(&self, message: NOTIFY_ICON_MESSAGE) -> bool {
        let mut data = self.identity();
        data.uFlags = NIF_MESSAGE | NIF_TIP;
        data.uCallbackMessage = WM_TRAY;
        if let Some(icon) = self.icon {
            data.uFlags |= NIF_ICON;
            data.hIcon = icon;
        }
        fill(&mut data.szTip, &self.tip);
        unsafe { Shell_NotifyIconW(message, &data).as_bool() }
    }

    fn identity(&self) -> NOTIFYICONDATAW {
        NOTIFYICONDATAW {
            cbSize: NOTIFY_ICON_DATA_V2_SIZE,
            hWnd: self.window,
            uID: ICON_ID,
            uFlags: NOTIFY_ICON_DATA_FLAGS(0),
            ..Default::default()
        }
    }

    /// C# 的 DisposeIcon：停掉通知重试、NIM_DELETE、扔掉菜单和图标。
    fn remove(&mut self) {
        self.stop_notice();
        if self.icon.is_some() {
            self.set_visible(false);
            self.menu = None;
            self.tip.clear();
        }
        if let Some(icon) = self.icon.take() {
            unsafe {
                let _ = DestroyIcon(icon);
            }
        }
    }

    // ── 开机通知（C# 的 ShowNoticeWhenTrayReady / AttemptNotice / TryShowNotice）──

    fn start_notice(&mut self, title: &str, text: &str) {
        self.stop_notice();
        let mut pending = PendingNotice { title: title.to_string(), text: text.to_string(), attempts: notice::Attempts::default() };
        if self.attempt_notice(&mut pending) {
            return;
        }
        self.notice = Some(pending);
        unsafe {
            SetTimer(Some(self.window), NOTICE_TIMER, NOTICE_INTERVAL_MS, None);
        }
        self.notice_timer = true;
    }

    fn notice_tick(&mut self) {
        let Some(mut pending) = self.notice.take() else { return };
        pending.attempts.tick();
        if self.attempt_notice(&mut pending) {
            self.stop_notice();
        } else {
            self.notice = Some(pending);
        }
    }

    fn stop_notice(&mut self) {
        self.notice = None;
        if self.notice_timer {
            self.notice_timer = false;
            unsafe {
                let _ = KillTimer(Some(self.window), NOTICE_TIMER);
            }
        }
    }

    /// 试弹一次；弹成了或者等满了（放弃）返回 true。
    fn attempt_notice(&mut self, pending: &mut PendingNotice) -> bool {
        let ready = notice::tray_ready();
        let shown = ready && self.try_show_notice(&pending.title, &pending.text);
        match pending.attempts.record(ready, shown) {
            notice::Step::Done => {
                out::emit_event("notice-shown");
                true
            }
            notice::Step::GiveUp => {
                out::emit_event("notice-unavailable");
                true
            }
            notice::Step::Readd => {
                // 任务栏早就在了、图标却一直不在（没等到 TaskbarCreated，例如广播被挡掉）：隐藏再显示，重新 NIM_ADD
                if self.icon.is_some() {
                    self.set_visible(false);
                    self.set_visible(true);
                }
                false
            }
            notice::Step::Wait => false,
        }
    }

    /// NIM_MODIFY + NIF_INFO，返回系统收没收下（图标还不在通知区域时返回 FALSE）。
    fn try_show_notice(&self, title: &str, text: &str) -> bool {
        if self.icon.is_none() {
            return false;
        }
        let mut data = self.identity();
        data.uFlags = NIF_INFO;
        fill(&mut data.szInfo, &clip(text, NOTICE_TEXT_LENGTH));
        fill(&mut data.szInfoTitle, &clip(title, NOTICE_TITLE_LENGTH));
        data.Anonymous = NOTIFYICONDATAW_0 { uTimeout: NOTICE_TIMEOUT_MS };
        data.dwInfoFlags = NIIF_NONE;
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &data).as_bool() }
    }
}

/// NotifyIcon.ShowContextMenu：SetForegroundWindow → TrackPopupMenuEx(TPM_VERTICAL | TPM_RIGHTALIGN) → PostMessage(WM_NULL)。
/// 菜单在这里建、弹完就销毁（模态循环里 show 换了文案也不影响正弹着的这一份）。不借着状态进模态循环。
fn show_menu(window: HWND) {
    let Some(Some(items)) = with_state(|state| {
        if state.tracking {
            return None;
        }
        let menu = state.menu.clone()?;
        state.tracking = true;
        Some(menu)
    }) else {
        return;
    };
    unsafe {
        if let Some(menu) = build_menu(&items) {
            let mut point = POINT::default();
            let _ = GetCursorPos(&mut point);
            // 不先把自己设成前台，点菜单外面时菜单不会消失（MSDN Q135788）
            let _ = SetForegroundWindow(window);
            let _ = TrackPopupMenuEx(menu, (TPM_VERTICAL | TPM_RIGHTALIGN).0, point.x, point.y, window, None);
            let _ = PostMessageW(Some(window), WM_NULL, WPARAM(0), LPARAM(0));
            let _ = DestroyMenu(menu);
        }
    }
    with_state(|state| state.tracking = false);
}

/// ContextMenu 的句柄：「打开」（有的话）、「停止」两项。
unsafe fn build_menu(items: &Menu) -> Option<HMENU> {
    let menu = unsafe { CreatePopupMenu() }.ok()?;
    for item in items.open.iter().chain(std::iter::once(&items.stop)) {
        let appended = if is_separator(&item.text) {
            unsafe { AppendMenuW(menu, MF_SEPARATOR, item.command as usize, PCWSTR::null()) }
        } else {
            let text: Vec<u16> = item.text.encode_utf16().chain(std::iter::once(0)).collect();
            unsafe { AppendMenuW(menu, MF_STRING, item.command as usize, PCWSTR(text.as_ptr())) }
        };
        if appended.is_err() {
            unsafe {
                let _ = DestroyMenu(menu);
            }
            return None;
        }
    }
    Some(menu)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_counts_utf16_units_like_csharp() {
        assert_eq!(clip("", 63), Vec::<u16>::new());
        assert_eq!(clip("ScreenMemo", 63), "ScreenMemo".encode_utf16().collect::<Vec<_>>());
        let long = "x".repeat(80);
        assert_eq!(clip(&long, 63).len(), 63);
        assert_eq!(clip(&"中".repeat(70), 63), "中".repeat(63).encode_utf16().collect::<Vec<_>>());
        // 代理对按两个单元算，正好截在中间时留下半个（C# 的 Substring 也是）
        let emoji = format!("{}😀", "a".repeat(62));
        let clipped = clip(&emoji, 63);
        assert_eq!(clipped.len(), 63);
        assert_eq!(clipped[62], 0xD83D);
        assert_eq!(clip(&"a".repeat(255 + 10), NOTICE_TEXT_LENGTH).len(), 255);
    }

    #[test]
    fn menu_text_escapes_ampersands() {
        assert_eq!(menu_text("打开 & 测试"), "打开 && 测试");
        assert_eq!(menu_text("&&"), "&&&&");
        assert_eq!(menu_text("Stop"), "Stop");
        assert!(is_separator(&menu_text("-")));
        assert!(!is_separator(&menu_text("--")));
    }

    #[test]
    fn fill_leaves_a_terminator() {
        let mut buffer = [0u16; 4];
        fill(&mut buffer, &[1, 2, 3, 4, 5]);
        assert_eq!(buffer, [1, 2, 3, 0]);
        let mut tip = [0u16; 128];
        fill(&mut tip, &clip(&"y".repeat(100), TIP_LENGTH));
        assert_eq!(tip.iter().position(|&unit| unit == 0), Some(63));
    }

    #[test]
    fn notify_icon_data_is_the_v2_layout() {
        // x64：cbSize 4 + 对齐 4 + hWnd 8 + uID/uFlags/uCallbackMessage 12 + 对齐 4 + hIcon 8 + szTip 256 + dwState/Mask 8
        // + szInfo 512 + uTimeout 4 + szInfoTitle 128 + dwInfoFlags 4 = 952（C# Marshal.SizeOf(NotifyIconData) 一样）
        assert_eq!(NOTIFY_ICON_DATA_V2_SIZE, 952);
    }

    /// 真的建一份菜单（不弹出），读回每一项的 id、文案、是否分隔线。
    fn read_menu(menu: &Menu) -> Vec<(u32, String, bool)> {
        use windows::Win32::UI::WindowsAndMessaging::{GetMenuItemCount, GetMenuItemID, GetMenuState, GetMenuStringW, MF_BYPOSITION};
        unsafe {
            let handle = build_menu(menu).expect("menu");
            let count = GetMenuItemCount(Some(handle));
            let items = (0..count as u32)
                .map(|position| {
                    let mut text = [0u16; 64];
                    let length = GetMenuStringW(handle, position, Some(&mut text), MF_BYPOSITION);
                    let separator = GetMenuState(handle, position, MF_BYPOSITION) & MF_SEPARATOR.0 != 0;
                    (GetMenuItemID(handle, position as i32), String::from_utf16_lossy(&text[..length.max(0) as usize]), separator)
                })
                .collect();
            let _ = DestroyMenu(handle);
            items
        }
    }

    #[test]
    fn builds_the_context_menu_like_winforms() {
        let item = |command: u16, label: &str| MenuItem { command, text: menu_text(label) };
        assert_eq!(
            read_menu(&Menu { open: Some(item(0x100, "打开 & 测试")), stop: item(0x101, "停止录制") }),
            [(0x100, "打开 && 测试".to_string(), false), (0x101, "停止录制".to_string(), false)]
        );
        assert_eq!(read_menu(&Menu { open: None, stop: item(0x102, "Stop") }), [(0x102, "Stop".to_string(), false)]);
        // 文案正好是 "-"：WinForms 的 MenuItem 画成分隔线
        let separator = read_menu(&Menu { open: Some(item(0x103, "-")), stop: item(0x104, "Stop") });
        assert!(separator[0].2, "{separator:?}");
        assert_eq!(separator[1], (0x104, "Stop".to_string(), false));
    }

    #[test]
    fn a_panicking_request_ends_the_process_while_its_reply_is_still_open() {
        use std::sync::mpsc::TryRecvError;
        let (reply, done) = channel::<Result<(), String>>();
        let mut seen = None;
        answer_with(
            reply,
            || panic!("injected"),
            || {
                // 结束进程的这一刻主线程还等在 recv 上（回复通道没断），不会先回一行 GONE
                seen = Some(done.try_recv());
                Err("died".into())
            },
        );
        assert_eq!(seen, Some(Err(TryRecvError::Empty)));
        assert_eq!(done.recv(), Ok(Err("died".to_string())));

        let (reply, done) = channel::<Result<(), String>>();
        answer_with(reply, || Ok(()), || unreachable!("没有 panic"));
        assert_eq!(done.recv(), Ok(Ok(())));
    }

    #[test]
    fn close_and_destroy_are_handled_here() {
        // WM_CLOSE 不交给 DefWindowProc（不销毁窗口），WM_DESTROY 删图标并结束线程
        assert!(is_ours(WM_CLOSE, WPARAM(0), LPARAM(0)));
        assert!(is_ours(WM_DESTROY, WPARAM(0), LPARAM(0)));
        assert!(!is_ours(WM_COMMAND, WPARAM(0x100), LPARAM(1)));
        assert!(!is_ours(WM_TIMER, WPARAM(2), LPARAM(0)));
    }

    #[test]
    fn command_ids_cycle_from_0x100() {
        assert_eq!(next_command(FIRST_COMMAND - 1), 0x100);
        assert_eq!(next_command(0x100), 0x101);
        assert_eq!(next_command(u16::MAX), FIRST_COMMAND);
    }

    #[test]
    fn only_the_current_menu_commands_count() {
        let (_sender, inbox) = channel();
        let mut state = State::new(HWND::default(), inbox);
        assert!(state.command(0x100).is_none(), "还没有菜单");
        let open = Some(state.menu_item("打开"));
        let stop = state.menu_item("停止");
        state.menu = Some(Menu { open, stop });
        assert!(matches!(state.command(0x100), Some(Command::Open)));
        assert!(matches!(state.command(0x101), Some(Command::Stop)));
        // 换了文案（没有「打开」）：旧 id 作废
        let stop = state.menu_item("Stop");
        state.menu = Some(Menu { open: None, stop });
        assert!(state.command(0x100).is_none());
        assert!(state.command(0x101).is_none());
        assert!(matches!(state.command(0x102), Some(Command::Stop)));
        // 分隔线点不了
        let stop = state.menu_item("-");
        state.menu = Some(Menu { open: None, stop });
        assert!(state.command(0x103).is_none());
    }
}
