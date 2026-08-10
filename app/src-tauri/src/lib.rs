use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
}

/// 屏幕录制权限是否已生效（macOS；其他平台恒为 true）。
/// 注意：TCC 把权限记在「负责进程」名下——开发模式下是启动引擎的宿主应用，
/// 打包成 .app 后才归属 ScreenMemo 自身。
#[tauri::command]
fn screen_permission_granted() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        CGPreflightScreenCaptureAccess()
    }
    #[cfg(not(target_os = "macos"))]
    true
}

/// 打开系统的「屏幕录制」权限设置页（macOS）。
/// 走 `open` 命令而非 opener 插件：系统设置的自定义 scheme 不受插件 URL 白名单限制。
#[tauri::command]
fn open_screen_permission() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
struct AppInfo {
    id: String,
    name: String,
    path: Option<String>,
}

/// 列出本机已安装的应用（macOS：扫描应用目录 + 解析 Info.plist 的 bundle id，
/// 名称用 NSFileManager 的访达同款本地化显示名），并合并当前运行中的应用兜底。
#[tauri::command]
fn list_installed_apps() -> Vec<AppInfo> {
    #[cfg(target_os = "macos")]
    {
        use std::collections::HashSet;
        use objc2_foundation::{NSFileManager, NSString};

        let home = std::env::var("HOME").unwrap_or_default();
        let dirs = [
            "/Applications".to_string(),
            "/Applications/Utilities".to_string(),
            "/System/Applications".to_string(),
            format!("{home}/Applications"),
        ];
        let fm = unsafe { NSFileManager::defaultManager() };
        let mut seen: HashSet<String> = HashSet::new();
        let mut out: Vec<AppInfo> = Vec::new();

        for dir in &dirs {
            let Ok(entries) = std::fs::read_dir(dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("app") {
                    continue;
                }
                let Some(id) = plist::Value::from_file(path.join("Contents/Info.plist"))
                    .ok()
                    .and_then(|v| {
                        v.as_dictionary()?
                            .get("CFBundleIdentifier")?
                            .as_string()
                            .map(String::from)
                    })
                else {
                    continue;
                };
                if !seen.insert(id.clone()) {
                    continue;
                }
                let Some(path_str) = path.to_str() else { continue };
                // 本地化显示名；个别环境会返回带 .app 的原始文件名，统一剥掉后缀
                let raw = unsafe { fm.displayNameAtPath(&NSString::from_str(path_str)) }.to_string();
                let name = raw.strip_suffix(".app").unwrap_or(&raw).to_string();
                out.push(AppInfo { id, name, path: Some(path_str.to_string()) });
            }
        }
        // 合并运行中的应用（覆盖装在非标准目录的情况）
        for app in list_running_apps() {
            if seen.insert(app.id.clone()) {
                out.push(app);
            }
        }
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        out
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

/// 当前运行中的普通应用（macOS：NSWorkspace，无需额外权限）。
fn list_running_apps() -> Vec<AppInfo> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSApplicationActivationPolicy, NSWorkspace};
        let ws = unsafe { NSWorkspace::sharedWorkspace() };
        let apps = unsafe { ws.runningApplications() };
        let mut out = Vec::new();
        for app in apps.iter() {
            if app.activationPolicy() != NSApplicationActivationPolicy::Regular {
                continue;
            }
            let Some(id) = app.bundleIdentifier().map(|s| s.to_string()) else {
                continue;
            };
            let name = app
                .localizedName()
                .map(|s| s.to_string())
                .unwrap_or_else(|| id.clone());
            let path = unsafe { app.bundleURL() }
                .and_then(|u| unsafe { u.path() }.map(|p| p.to_string()));
            out.push(AppInfo { id, name, path });
        }
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        out.dedup_by(|a, b| a.id == b.id);
        out
    }
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

/// 提取应用图标：找到 bundle 里的 .icns，用系统 sips 转成 64px PNG 并缓存，
/// 返回 base64（无图标或失败返回 None，前端用首字母色块兜底）。
#[tauri::command]
fn app_icon(id: String, path: String) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use base64::Engine;

        let cache_dir = data_dir().ok()?.join("icon-cache");
        std::fs::create_dir_all(&cache_dir).ok()?;
        let safe: String = id.chars().map(|c| if c.is_alphanumeric() || c == '.' { c } else { '_' }).collect();
        let cached = cache_dir.join(format!("{safe}.png"));

        if !cached.exists() {
            let res_dir = PathBuf::from(&path).join("Contents/Resources");
            // Info.plist 指定的图标名（可能不带扩展名）
            let mut icns = plist::Value::from_file(PathBuf::from(&path).join("Contents/Info.plist"))
                .ok()
                .and_then(|v| {
                    v.as_dictionary()?
                        .get("CFBundleIconFile")?
                        .as_string()
                        .map(String::from)
                })
                .map(|n| {
                    let n = if n.ends_with(".icns") { n } else { format!("{n}.icns") };
                    res_dir.join(n)
                })
                .filter(|p| p.exists());
            // 兜底：Resources 里的第一个 .icns
            if icns.is_none() {
                icns = std::fs::read_dir(&res_dir).ok().and_then(|entries| {
                    entries
                        .flatten()
                        .map(|e| e.path())
                        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("icns"))
                });
            }
            let icns = icns?;
            let ok = std::process::Command::new("sips")
                .args(["-s", "format", "png", "-Z", "64"])
                .arg(&icns)
                .arg("--out")
                .arg(&cached)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !ok {
                return None;
            }
        }
        let bytes = std::fs::read(&cached).ok()?;
        Some(base64::engine::general_purpose::STANDARD.encode(bytes))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (id, path);
        None
    }
}

#[derive(Serialize, Deserialize, Default)]
struct CaptureConfig {
    #[serde(default)]
    excluded_apps: Vec<String>,
}

fn data_dir() -> Result<PathBuf, String> {
    // 与 memo-engine 保持一致（crates/memo-engine/src/main.rs）
    #[cfg(target_os = "macos")]
    let base = std::env::var("HOME")
        .map(|h| PathBuf::from(h).join("Library").join("Application Support"))
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let base = std::env::var("APPDATA").map(PathBuf::from).map_err(|e| e.to_string())?;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let base = std::env::var("HOME")
        .map(|h| PathBuf::from(h).join(".local/share"))
        .map_err(|e| e.to_string())?;
    Ok(base.join("ScreenMemoDesktop"))
}

fn config_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("config.json"))
}

/// 保存采集规则（被排除的应用在前台时，引擎直接跳过、不截屏）。
#[tauri::command]
fn save_capture_rules(excluded: Vec<String>) -> Result<(), String> {
    let path = config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let cfg = CaptureConfig { excluded_apps: excluded };
    std::fs::write(&path, serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// 读取当前采集规则。
#[tauri::command]
fn load_capture_rules() -> Vec<String> {
    config_path()
        .ok()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<CaptureConfig>(&b).ok())
        .map(|c| c.excluded_apps)
        .unwrap_or_default()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            open_screen_permission,
            screen_permission_granted,
            list_installed_apps,
            app_icon,
            save_capture_rules,
            load_capture_rules
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
