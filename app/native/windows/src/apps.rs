//! listInstalledApps / appIcon。归属 M-apps；appId 规则只读调用 appid.rs / text.rs（归 M-capture），不在这里另写一套。
//!
//! 逐项照搬 C#（ScreenMemoNative.cs 的 ListInstalledApps / AppIcon）。id 是数据库里的持久键（app_id、excluded_apps），
//! 名字和顺序是用户看得到的列表，所以连 .NET 的怪癖一起照搬，不「顺手修好」：
//!
//! # listInstalledApps → `[{id, name, path}]`
//! 1. 开始菜单：`Environment.GetFolderPath(Programs)`、`CommonPrograms` 依次（用户自己的优先），目录存在才扫；
//!    `Directory.GetFiles(root, "*.lnk", AllDirectories)` 的顺序和报错见 [`dotnet::get_files`]——
//!    **没权限的子目录让整个操作报错（现有缺陷，照搬）**。
//!    每个 .lnk 用 WScript.Shell 的 `CreateShortcut(file).TargetPath` 解析（同一个 COM 组件，见 start_menu.rs）；
//!    只要目标非空、File.Exists、扩展名是 .exe（OrdinalIgnoreCase）的。id = 目标文件名 ToLowerInvariant，
//!    name = .lnk 文件名去扩展名（不读 desktop.ini 的本地化名），path = 目标。字典按 OrdinalIgnoreCase，先到先得。
//! 2. 运行中、有主窗口的进程（`Process.GetProcesses()` 的顺序，见 processes.rs）：id 同 frontmost（MainModule 路径的文件名，
//!    取不到用 ProcessName + ".exe"，再 ToLowerInvariant）；已有的跳过；name = FileDescription（空就用 ProcessName），
//!    path = MainModule 路径（取不到是 null）。FileVersionInfo 对不存在的路径抛 FileNotFoundException，C# 没接住 →
//!    整个操作报错，消息就是那个路径（见 version_info.rs）。UWP 应用照样是 applicationframehost.exe。
//! 3. `List.Sort(CurrentCultureIgnoreCase(name))`：4.0 的不稳定快排（相等名字的先后照它），比较器是
//!    CompareStringEx(用户区域, NORM_IGNORECASE | NORM_LINGUISTIC_CASING)（见 dotnet.rs）。
//!
//! # appIcon(id, path) → base64 PNG 或 null
//! path 为空或 File.Exists 不成立时，完整跑一遍 listInstalledApps，按 id（OrdinalIgnoreCase）找第一项的 path；
//! 仍不存在就是 null。图标见 associated_icon.rs（GDI+ 逐个调用照 System.Drawing，像素逐位一致）。
//!
//! # COM
//! C# 的 Main 是 [STAThread]：主线程一开始就是 STA。这里第一次用到时在当前线程（分发在主线程）CoInitializeEx(STA) 一次，
//! 不反初始化（和 C# 一样活到进程结束）。
mod associated_icon;
mod dotnet;
mod processes;
mod start_menu;
mod version_info;

use serde_json::{json, Value};
use std::cell::Cell;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};

use crate::{appid, text};
use version_info::Failure;

/// 一项应用（C# 的 AppInfo；JSON 的键顺序 id、name、path 和它的属性顺序一致）。
struct AppInfo {
    id: String,
    name: String,
    path: Option<String>,
}

/// 当前线程第一次用到 COM 时进 STA（C# 主线程的 [STAThread]）。已经是别的套间（RPC_E_CHANGED_MODE）也照常往下走。
pub(crate) fn ensure_sta() {
    thread_local! {
        static INITIALIZED: Cell<bool> = const { Cell::new(false) };
    }
    INITIALIZED.with(|initialized| {
        if !initialized.get() {
            let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            initialized.set(true);
        }
    });
}

/// listInstalledApps：`[{id, name, path}]`。
pub fn list_installed_apps() -> Result<Value, String> {
    let apps = installed_apps()?;
    Ok(Value::Array(apps.into_iter().map(|app| json!({ "id": app.id, "name": app.name, "path": app.path })).collect()))
}

/// appIcon：64×64 PNG 的 base64 字符串，或 null。`id` / `path` 是 C# 的 StringArg（不是字符串就是 None）。
pub fn app_icon(id: Option<&str>, path: Option<&str>) -> Result<Value, String> {
    ensure_sta();
    let usable = |path: &Option<String>| path.as_deref().is_some_and(|path| !path.is_empty() && dotnet::file_exists(path));
    let mut path = path.map(str::to_string);
    if !usable(&path) {
        for app in installed_apps()? {
            // String.Equals(app.id, id, OrdinalIgnoreCase)：id 为 null 时谁都不等
            if id.is_some_and(|id| text::equals_ordinal_ignore_case(&app.id, id)) {
                path = app.path;
                break;
            }
        }
    }
    if !usable(&path) {
        return Ok(Value::Null);
    }
    let path = path.unwrap_or_default();
    Ok(associated_icon::png_base64(&path)?.map_or(Value::Null, Value::String))
}

/// C# 的 `apps.ContainsKey(id)`（Dictionary<string, AppInfo>(StringComparer.OrdinalIgnoreCase)）。
fn contains(apps: &[AppInfo], id: &str) -> bool {
    apps.iter().any(|app| app.id == id || text::equals_ordinal_ignore_case(&app.id, id))
}

/// ListInstalledApps：字典的插入顺序（= Values 的枚举顺序）收集，再按 .NET 的方式排序。
fn installed_apps() -> Result<Vec<AppInfo>, String> {
    ensure_sta();
    let mut apps: Vec<AppInfo> = Vec::new();

    // 来源一：开始菜单快捷方式
    if let Some(shell) = start_menu::WshShell::create()? {
        for root in start_menu::program_folders() {
            if !dotnet::directory_exists(&root) {
                continue;
            }
            for file in dotnet::get_files(&root, "*.lnk")? {
                let Some(target) = shell.target_path(&file) else { continue };
                if target.is_empty() || !dotnet::file_exists(&target) || !text::equals_ordinal_ignore_case(text::extension(&target), ".exe")
                {
                    continue;
                }
                let id = appid::app_id_from_path(&target);
                if !contains(&apps, &id) {
                    apps.push(AppInfo { id, name: text::file_name_without_extension(&file).to_string(), path: Some(target) });
                }
            }
        }
    }

    // 来源二：有主窗口的进程（C# 先 GetProcesses 快照、之后才逐个看窗口，这里同样先快照再枚举窗口）
    let processes = processes::get_processes();
    let windowed = processes::main_window_pids();
    for process in processes {
        if !windowed.contains(&process.pid) {
            continue;
        }
        // ProcessAppId：MainModule 路径的文件名；取不到用 ProcessName（同一次快照里的名字）+ ".exe"。ToLowerInvariant。
        // 路径里有非法字符：Path.GetFileName 抛 ArgumentException，被 catch 接住、跳过这个进程；
        // MainModule 是 null（模块读到一半进程退出）：.FileName 抛 NullReferenceException，C# 没接住，整个操作报错
        let (id, path) = match appid::main_module(process.pid) {
            appid::MainModule::Path(path) => match appid::try_app_id_from_path(&path) {
                Some(id) => (id, Some(path)),
                None => continue,
            },
            appid::MainModule::Unavailable => (appid::fallback_app_id(&process.name), None),
            appid::MainModule::Missing => return Err(crate::protocol::NULL_REFERENCE.to_string()),
        };
        if contains(&apps, &id) {
            continue;
        }
        // C# 在这里又取了一次 MainModule（ProcessPath）；两次之间进程没变就是同一个值，复用第一次的
        let name = match &path {
            None => Some(process.name.clone()),
            Some(path) => match version_info::file_description(path) {
                Ok(description) => description,
                Err(Failure::Skip) => continue,
                Err(Failure::Error(message)) => return Err(message),
            },
        };
        let name = name.filter(|name| !name.is_empty()).unwrap_or_else(|| process.name.clone());
        apps.push(AppInfo { id, name, path });
    }

    dotnet::sort_like_dotnet(&mut apps, |a, b| text::compare_current_culture_ignore_case(&a.name, &b.name));
    Ok(apps)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_has_the_csharp_shape() {
        let apps = list_installed_apps().unwrap();
        let apps = apps.as_array().unwrap();
        assert!(!apps.is_empty());
        for app in apps {
            let keys: Vec<&str> = app.as_object().unwrap().keys().map(String::as_str).collect();
            assert_eq!(keys, ["id", "name", "path"]);
            let id = app["id"].as_str().unwrap();
            assert_eq!(id, text::to_lower_invariant(id));
        }
        // 排好序（按 .NET 的比较器不降序）
        for pair in apps.windows(2) {
            let order = text::compare_current_culture_ignore_case(pair[0]["name"].as_str().unwrap(), pair[1]["name"].as_str().unwrap());
            assert_ne!(order, std::cmp::Ordering::Greater);
        }
    }

    #[test]
    fn app_icon_null_cases() {
        assert_eq!(app_icon(Some("zz-not-an-app.exe"), Some(r"C:\nope\nope.exe")).unwrap(), Value::Null);
        assert_eq!(app_icon(None, None).unwrap(), Value::Null);
    }

    #[test]
    fn app_icon_by_path() {
        let windows = std::env::var("SystemRoot").unwrap();
        let icon = app_icon(Some("explorer.exe"), Some(&format!(r"{windows}\explorer.exe"))).unwrap();
        assert!(icon.as_str().is_some_and(|text| text.starts_with("iVBORw0KGgo")));
    }

    #[test]
    fn contains_is_ordinal_ignore_case() {
        let apps = vec![AppInfo { id: "code.exe".into(), name: "Code".into(), path: None }];
        assert!(contains(&apps, "CODE.EXE"));
        assert!(!contains(&apps, "code.ex"));
    }
}
