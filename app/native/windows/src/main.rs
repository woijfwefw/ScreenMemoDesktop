//! ScreenMemo 的 Windows 原生助手（screenmemo-native.exe）。替换以前的 C# 版（ScreenMemoNative.cs），行为逐项相同。
//!
//! # 协议（app/desktop/shared/native.ts 是另一端）
//! stdin 每行一个请求 `{"id":任意,"operation":字符串,"args"?:对象}`，主线程一条一条串行处理；
//! stdout 每行一个响应 `{"id":原样,"result":…}` 或 `{"id":原样或 null,"error":消息}`，
//! 另有不带 id 的事件行 `{"event":"indicator","action":…}`（托盘线程 / 提到可见区线程发出）。
//! 解析、错误文案、序列化的细节见 protocol.rs。stdin 读到 EOF：先收掉托盘图标（NIM_DELETE），再以退出码 0 退出。
//!
//! # 进程
//! - GUI 子系统（没有控制台，不会再配一个 conhost.exe）。
//! - 启动时 SetProcessDPIAware（system-aware，截图拿物理像素，和 C# 一样；不要改成 Per-Monitor，那会改变截图像素）。
//! - 启动时 PeekMessage 空取一次：GUI 程序被拉起时指针是「后台工作中」，第一次取消息后才恢复。
//! - panic：hook 写 stderr（引擎拉起时就是 engine.log）。请求里的 panic 被 catch_unwind 变成 error 响应；
//!   托盘线程等关键线程的 panic 用 [`fatal`] 让整个进程退出（Node 侧按崩溃重启）。
//!
//! # 模块与归属（并行任务各管各的文件；跨模块只用这里列出的接口）
//! | 模块 | 归属 | 对外接口 |
//! |---|---|---|
//! | main.rs / protocol.rs / out.rs | S0 | `out::write_line`、`out::emit_event`、`protocol::{Args, Reply, string_arg, bool_arg, object_arg, write_string, write_json}`、`fatal`、`spawn_critical` |
//! | capture.rs | M-capture | `screen_permission_granted() -> bool`、`capture(args) -> Result<Reply, String>`（args.raw 见 capture.rs 顶部） |
//! | frontmost.rs | M-capture | `frontmost() -> Result<serde_json::Value, String>`（只在进程恰好退出的竞态里报错，同 C#） |
//! | appid.rs | M-capture | `main_module(pid)`、`process_name(pid)`、`process_app_id(pid)`、`app_id_from_path(path)`、`try_app_id_from_path(path)`、`fallback_app_id(name)` |
//! | text.rs | M-capture | `to_lower_invariant`、`compare_current_culture_ignore_case`、`equals_ordinal_ignore_case`、`file_name`、`extension`、`file_name_without_extension`、`to_wide`、`from_wide` |
//! | gdiplus.rs | 公共 | GDI+ flat API 的封装；状态码 → System.Drawing 异常消息的对照表（appIcon 和录制图标共用） |
//! | apps.rs（及 start_menu 等子模块） | M-apps | `list_installed_apps() -> Result<Value, String>`、`app_icon(id, path) -> Result<Value, String>`；只读调用 appid / text |
//! | tray.rs / icon.rs / notice.rs | M-tray | `tray::{ShowRequest, show, hide, shutdown}`；`notice::{tray_ready, GIVE_UP_SECONDS}` 供 promote 用 |
//! | promote.rs | M-promote | `promote::start()`（tray 线程在 show 里、promote 为 true 且本进程第一次时调用；结果用 `out::emit_event` 发 promoted / promote-unavailable） |
//!
//! 分发（下面的 [`dispatch`]）照 C# 的 Handle 逐项取参数，模块拿到的是已经按 C# 规则取好的值。
#![cfg_attr(not(test), windows_subsystem = "windows")]

mod appid;
mod apps;
mod capture;
mod frontmost;
mod gdiplus;
mod icon;
mod notice;
mod out;
mod promote;
mod protocol;
mod text;
mod tray;

use protocol::{bool_arg, object_arg, string_arg, Args, LineReader, Reply};
use serde_json::Value;
use std::any::Any;
use std::io::Write;
use std::panic::{catch_unwind, AssertUnwindSafe};
use windows::Win32::UI::WindowsAndMessaging::{PeekMessageW, SetProcessDPIAware, MSG, PM_NOREMOVE};

/// stderr 里每条诊断的前缀（和 C# 版一样，engine.log 里按它找）。
const LOG_PREFIX: &str = "[screenmemo-native]";

fn main() {
    install_panic_hook();
    unsafe {
        let _ = SetProcessDPIAware();
    }
    end_launch_feedback();
    let stdin = std::io::stdin();
    for line in LineReader::new(stdin.lock()) {
        let response = protocol::respond(&line, &mut |operation, args| {
            catch_unwind(AssertUnwindSafe(|| dispatch(operation, args))).unwrap_or_else(|payload| Err(panic_message(payload.as_ref())))
        });
        out::write_line(&response);
    }
    // stdin 关了：正常退出前收掉托盘图标，免得通知区域留下残影
    tray::shutdown();
}

/// C# 的 Handle：操作名区分大小写；不认识的（包括 null）报 "Unknown native operation: 名字"。
fn dispatch(operation: Option<&str>, args: &Args) -> Result<Reply, String> {
    match operation {
        Some("frontmost") => frontmost::frontmost().map(Reply::Value),
        Some("capture") => capture::capture(args),
        Some("screenPermissionGranted") | Some("requestPermission") => Ok(Reply::Value(Value::Bool(capture::screen_permission_granted()))),
        Some("listInstalledApps") => apps::list_installed_apps().map(Reply::Value),
        Some("appIcon") => apps::app_icon(string_arg(args, "id"), string_arg(args, "path")).map(Reply::Value),
        Some("visionRecognize") => Err("Vision OCR is only available on macOS.".into()),
        Some("showIndicator") => {
            let stop_label = string_arg(args, "stopLabel").filter(|label| !label.is_empty()).ok_or("A stop label is required.")?;
            let notice = object_arg(args, "notice");
            tray::show(tray::ShowRequest {
                tooltip: string_arg(args, "tooltip").unwrap_or("ScreenMemo").to_string(),
                open_label: string_arg(args, "openLabel").map(str::to_string),
                stop_label: stop_label.to_string(),
                promote: bool_arg(args, "promote"),
                notice_title: notice.and_then(|notice| string_arg(notice, "title")).map(str::to_string),
                notice_text: notice.and_then(|notice| string_arg(notice, "text")).map(str::to_string),
            })?;
            Ok(Reply::Value(Value::Bool(true)))
        }
        Some("hideIndicator") => {
            tray::hide()?;
            Ok(Reply::Value(Value::Bool(true)))
        }
        _ => Err(format!("Unknown native operation: {}", operation.unwrap_or(""))),
    }
}

/// panic 写 stderr（C# 是 AppDomain.UnhandledException）。请求里的 panic 之后会变成 error 响应，也照样记一笔，便于排查。
fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        let _ = writeln!(std::io::stderr(), "{LOG_PREFIX} 未处理的异常（线程 {name}）：{info}");
    }));
}

/// panic 的消息（变成 error 响应的文案）。
fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else {
        "The native helper failed unexpectedly.".to_string()
    }
}

/// 关键线程出了不可恢复的错：写 stderr 后立即结束整个进程（非 0 退出码），Node 侧按崩溃重启助手。
/// 托盘线程的 panic 就走这里——只结束那个线程的话，图标会悄悄消失而进程还活着。
pub(crate) fn fatal(context: &str) -> ! {
    let _ = writeln!(std::io::stderr(), "{LOG_PREFIX} 未处理的异常：{context}");
    std::process::abort()
}

/// 起一个关键线程：线程里 panic（hook 已经写过 stderr）就 [`fatal`]。
pub(crate) fn spawn_critical<F>(name: &str, body: F) -> std::io::Result<std::thread::JoinHandle<()>>
where
    F: FnOnce() + Send + 'static,
{
    let label = name.to_string();
    std::thread::Builder::new().name(name.to_string()).spawn(move || {
        if catch_unwind(AssertUnwindSafe(body)).is_err() {
            fatal(&format!("线程 {label} panic"));
        }
    })
}

/// GUI 子系统的进程被拉起时（父进程没加 STARTF_FORCEOFFFEEDBACK，libuv 不加），系统把指针换成「后台工作中」，
/// 等它第一次取消息、队列为空才换回来。主线程一直阻塞在读 stdin、从不取消息，所以一开始就空取一次。
fn end_launch_feedback() {
    unsafe {
        let mut message = MSG::default();
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(line: &str) -> String {
        protocol::respond(line, &mut |operation, args| dispatch(operation, args))
    }

    #[test]
    fn operations_without_side_effects() {
        assert_eq!(run(r#"{"id":"请求-1","operation":"nope"}"#), r#"{"id":"请求-1","error":"Unknown native operation: nope"}"#);
        assert_eq!(run(r#"{"id":8,"operation":"visionRecognize"}"#), r#"{"id":8,"error":"Vision OCR is only available on macOS."}"#);
        assert_eq!(run(r#"{"id":38,"operation":"Frontmost"}"#), r#"{"id":38,"error":"Unknown native operation: Frontmost"}"#);
        assert_eq!(run(r#"{"id":58,"operation":" frontmost"}"#), r#"{"id":58,"error":"Unknown native operation:  frontmost"}"#);
    }

    #[test]
    fn show_indicator_checks_the_stop_label_first() {
        for args in [r#"{}"#, r#"{"stopLabel":""}"#, r#"{"stopLabel":5}"#, r#"null"#, r#""x""#, r#"[1]"#] {
            let request = format!(r#"{{"id":3,"operation":"showIndicator","args":{args}}}"#);
            assert_eq!(run(&request), r#"{"id":3,"error":"A stop label is required."}"#, "args {args}");
        }
    }

    #[test]
    fn panics_become_error_responses() {
        let response = protocol::respond(r#"{"id":1,"operation":"boom"}"#, &mut |_, _| {
            catch_unwind(AssertUnwindSafe(|| -> Result<Reply, String> { panic!("boom happened") }))
                .unwrap_or_else(|payload| Err(panic_message(payload.as_ref())))
        });
        assert_eq!(response, r#"{"id":1,"error":"boom happened"}"#);
    }
}
