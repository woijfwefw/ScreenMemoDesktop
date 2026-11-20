//! listInstalledApps / appIcon。归属 M-apps（需要的 shell_link 等子模块也归 M-apps，在 main.rs 里加 mod 声明）。
//! appId 和文本规则只读调用 appid.rs / text.rs（归 M-capture），不要在这里另写一套。
//!
//! C#（ScreenMemoNative.cs ListInstalledApps / AppIcon）要点：
//! - 来源一：SpecialFolder.Programs、CommonPrograms 下递归的 *.lnk（Directory.GetFiles AllDirectories——遇到没权限的子目录整个抛
//!   UnauthorizedAccessException，结果是 error 响应：现有缺陷，照搬与否由 M-apps 决定并写明），用 WScript.Shell 的
//!   CreateShortcut(...).TargetPath 解析；只要目标存在、扩展名 .exe（OrdinalIgnoreCase）的；id = 目标文件名 ToLowerInvariant，
//!   name = .lnk 文件名去扩展名，path = 目标；先到先得（字典 OrdinalIgnoreCase）。主线程是 STA（C# 的 [STAThread]）。
//! - 来源二：Process.GetProcesses() 里 MainWindowHandle != 0 的；id 同 frontmost；已有的跳过；
//!   name = FileVersionInfo.FileDescription，空就用 ProcessName；path = MainModule 路径（拿不到是 null）。
//! - 排序：StringComparer.CurrentCultureIgnoreCase 比 name。输出 `[{id, name, path|null}]`（键的顺序照此）。
//! - appIcon(id, path)：path 为空或文件不存在时跑一遍 ListInstalledApps 按 id（OrdinalIgnoreCase）找 path；
//!   找不到返回 null；Icon.ExtractAssociatedIcon → ToBitmap → HighQualityBicubic 画到 64×64 → PNG → base64 字符串。
//!   像素要和 C# 一致可以用 GDI+ flat API（Cargo.toml 已开 Win32_Graphics_GdiPlus）。
use serde_json::Value;

/// listInstalledApps：`[{id, name, path}]`。
pub fn list_installed_apps() -> Result<Value, String> {
    Err("listInstalledApps is not available in this build of the native helper.".into())
}

/// appIcon：64×64 PNG 的 base64 字符串，或 null。`id` / `path` 是 C# 的 StringArg（不是字符串就是 None）。
pub fn app_icon(_id: Option<&str>, _path: Option<&str>) -> Result<Value, String> {
    Err("appIcon is not available in this build of the native helper.".into())
}
