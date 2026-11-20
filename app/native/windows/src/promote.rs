//! 把自己的托盘图标提到通知区域的可见部分（Windows 11 的 NotifyIconSettings）。归属 M-promote。
//!
//! 接口：[`start`]——由 tray 线程在 show 里、promote 为 true 且本进程还没启动过时调用一次（C# 的 StartPromotion）。
//! 它自己起后台线程，不阻塞调用方；结果用 `crate::out::emit_event("promoted" | "promote-unavailable")` 发出，
//! 线程里的任何失败（含 panic）都只能变成 promote-unavailable，不能让进程退出（C# 在线程里 catch 所有异常）。
//!
//! C# 要点（ScreenMemoNative.cs StartPromotion / NotifyIconSettings）：
//! - 自己的路径在调用线程上取：Application.ExecutablePath 和 MainModule.FileName 两种，按 SamePath 去重。
//! - 后台线程：每 500ms 查 `crate::notice::tray_ready()`，最多 `crate::notice::GIVE_UP_SECONDS` 秒；之后每 500ms 扫一遍
//!   HKCU\Control Panel\NotifyIconSettings，最多 15 秒，直到找到至少一个自己的条目。
//! - 条目：读 ExecutablePath（`{KNOWNFOLDERID}` 开头的用 SHGetKnownFolderPath(KF_FLAG_DONT_VERIFY) 展开，Guid.TryParse 的边角照搬）
//!   和 IsPromoted；SamePath = GetFullPath 规范化后 TrimEnd('\\','/')，再 OrdinalIgnoreCase；没有 IsPromoted 的重新以可写方式
//!   打开、再查一次，仍没有才写 DWORD 1；已有值（包括用户选的 0）不动但算处理过；单个条目的 IO / 权限异常跳过。
//! - 单元测试一律用注入的假注册表；真机测试只允许写自己测试 exe 对应的条目并在结束前删掉。
//!
//! 托盘图标的身份：Windows 11 按 (exe 路径, uID) 区分条目；tray.rs 固定 uID = 1（WinForms 第一个 NotifyIcon 的 uID），
//! 所以老用户 C# 版留下的条目和 IsPromoted 原样沿用。

/// 启动一次「提到可见区」（后台线程）。S0 的占位：什么也不做、不发事件（M-promote 实现）。
pub fn start() {}
