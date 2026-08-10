use std::path::PathBuf;

use serde::{Deserialize, Serialize};

mod cli_agent;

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
        let fm = NSFileManager::defaultManager();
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
                let raw = fm.displayNameAtPath(&NSString::from_str(path_str)).to_string();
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
        let ws = NSWorkspace::sharedWorkspace();
        let apps = ws.runningApplications();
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
            let path = app.bundleURL().and_then(|u| u.path().map(|p| p.to_string()));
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

// config.json 是壳与引擎的共享配置（引擎每个采集周期热重载）。
// 读写一律走 read-modify-write 合并，谁也不许整文件覆盖对方的字段。
fn read_config_map() -> serde_json::Map<String, serde_json::Value> {
    config_path()
        .ok()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_config_map(map: serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
    let path = config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // 现存文件损坏时先备份留证，而不是让 read_config_map 的空对象兜底静默覆盖用户数据
    if path.exists() {
        let parses = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .map(|v| v.is_object())
            .unwrap_or(false);
        if !parses {
            let _ = std::fs::rename(&path, path.with_extension("json.corrupt"));
        }
    }
    // 临时文件 + fsync + rename 原子替换：引擎每个采集周期热重载此文件，
    // 绝不能让它读到截断/半写状态（排除清单瞬时清空 = 隐私应用被误采集）
    let bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(map)).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(&bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

pub(crate) fn data_dir() -> Result<PathBuf, String> {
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
    let mut map = read_config_map();
    map.insert("excluded_apps".into(), serde_json::json!(excluded));
    write_config_map(map)
}

/// 读取当前采集规则。
#[tauri::command]
fn load_capture_rules() -> Vec<String> {
    read_config_map()
        .get("excluded_apps")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

// ---------------- 引擎设置（截屏间隔等，引擎热重载生效） ----------------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineSettings {
    capture_interval_ms: u64,
    phash_threshold: u32,
    auto_start: bool,
}

#[tauri::command]
fn engine_settings() -> EngineSettings {
    let m = read_config_map();
    EngineSettings {
        capture_interval_ms: m.get("capture_interval_ms").and_then(|v| v.as_u64()).unwrap_or(5000),
        phash_threshold: m.get("phash_threshold").and_then(|v| v.as_u64()).unwrap_or(12) as u32,
        auto_start: m.get("auto_start").and_then(|v| v.as_bool()).unwrap_or(true),
    }
}

#[tauri::command]
fn save_engine_settings(settings: EngineSettings) -> Result<(), String> {
    let mut m = read_config_map();
    m.insert("capture_interval_ms".into(), settings.capture_interval_ms.max(500).into());
    m.insert("phash_threshold".into(), settings.phash_threshold.into());
    m.insert("auto_start".into(), settings.auto_start.into());
    write_config_map(m)
}

#[tauri::command]
fn data_dir_path() -> Result<String, String> {
    data_dir().map(|d| d.to_string_lossy().into_owned())
}

/// 在访达/资源管理器中打开数据目录。
#[tauri::command]
fn open_data_dir() -> Result<(), String> {
    let dir = data_dir()?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&dir).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer").arg(&dir).spawn().map_err(|e| e.to_string())?;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = dir;
    Ok(())
}

// ---------------- 引擎进程控制（spawn/SIGINT，pidfile + 心跳判活） ----------------

/// 本进程 spawn 出的引擎子进程句柄（仅用于回收，不作为存活依据——
/// 引擎设计上脱离 UI 存活，跨应用重启后只有 pidfile 可信）。
struct EngineChild(std::sync::Mutex<Option<std::process::Child>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineStatus {
    running: bool,
    pid: Option<u32>,
    last_heartbeat_ms: Option<i64>,
}

/// pidfile 记录的进程存活且确实是 memo-engine 才算运行中。
fn engine_pid_alive() -> Option<u32> {
    let dir = data_dir().ok()?;
    let pid: u32 = std::fs::read_to_string(dir.join("engine.pid")).ok()?.trim().parse().ok()?;
    #[cfg(unix)]
    {
        let out = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()?;
        let comm = String::from_utf8_lossy(&out.stdout);
        (out.status.success() && comm.trim().ends_with("memo-engine")).then_some(pid)
    }
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .to_lowercase()
            .contains("memo-engine")
            .then_some(pid)
    }
    #[cfg(not(any(unix, windows)))]
    None
}

/// 引擎可执行文件。
///
/// **优先 release**：OCR 走 ONNX 推理，debug 构建比 release 慢一个数量级
/// （实测 debug 下引擎永久 99% CPU、追不上 5 秒一帧的采集节拍）。
/// 原来先找「与壳进程同目录的兄弟文件」，而开发时壳进程就在 target/debug/，
/// 于是永远选中 debug 版——这是「应用很卡」的根因。
/// 打包后没有 target/ 目录，兄弟文件分支自然接管。
fn engine_binary() -> Result<PathBuf, String> {
    let name = if cfg!(windows) { "memo-engine.exe" } else { "memo-engine" };
    let workspace = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");

    // 1) 开发：优先 workspace 的 release 产物
    let release = workspace.join("target/release").join(name);
    if release.exists() {
        return Ok(release);
    }
    // 2) 打包：与主程序同目录的 sidecar
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join(name);
            if p.exists() {
                return Ok(p);
            }
        }
    }
    // 3) 兜底：debug 产物（会明显更慢，仅用于没构建 release 时）
    let debug = workspace.join("target/debug").join(name);
    if debug.exists() {
        return Ok(debug);
    }
    Err("找不到 memo-engine 可执行文件，请先运行 cargo build --release -p memo-engine".into())
}

fn status_of(child_slot: &EngineChild) -> EngineStatus {
    // 回收本进程 spawn 且已退出的子进程：不 wait 会留僵尸，让 ps 误判存活
    if let Ok(mut guard) = child_slot.0.lock() {
        if let Some(child) = guard.as_mut() {
            if matches!(child.try_wait(), Ok(Some(_))) {
                *guard = None;
            }
        }
    }
    let pid = engine_pid_alive();
    let last_heartbeat_ms = data_dir()
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("engine.heartbeat")).ok())
        .and_then(|s| s.trim().parse::<i64>().ok());
    EngineStatus { running: pid.is_some(), pid, last_heartbeat_ms }
}

// 三个进程控制命令都是 async：内部有等待/子进程探测，同步版本会卡死主线程
// （Tauri 2 的同步命令在 macOS 主线程上执行）。

#[tauri::command]
async fn engine_status(state: tauri::State<'_, EngineChild>) -> Result<EngineStatus, String> {
    Ok(status_of(state.inner()))
}

#[tauri::command]
async fn start_engine(state: tauri::State<'_, EngineChild>) -> Result<EngineStatus, String> {
    if engine_pid_alive().is_none() {
        let bin = engine_binary()?;
        let dir = data_dir()?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("engine.log"))
            .map_err(|e| e.to_string())?;
        let mut cmd = std::process::Command::new(&bin);
        cmd.stdin(std::process::Stdio::null())
            .stdout(log.try_clone().map_err(|e| e.to_string())?)
            .stderr(log);
        // 脱离壳进程的进程组：UI 退出或 Ctrl-C 不牵连录制（screenpipe 模式）
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let child = cmd.spawn().map_err(|e| format!("启动引擎失败: {e}"))?;
        *state.0.lock().map_err(|e| e.to_string())? = Some(child);
        // 引擎拿到 flock 后写 pidfile；轮询最多 2 秒，快启动早返回
        for _ in 0..20 {
            if engine_pid_alive().is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
    Ok(status_of(state.inner()))
}

#[tauri::command]
async fn stop_engine(state: tauri::State<'_, EngineChild>) -> Result<EngineStatus, String> {
    if let Some(pid) = engine_pid_alive() {
        #[cfg(unix)]
        {
            unsafe { libc::kill(pid as i32, libc::SIGINT) };
            // 引擎在 tick 间隙才响应信号，一次采集+OCR 可能耗时数秒——宽限 5 秒再强杀
            for _ in 0..50 {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if engine_pid_alive().is_none() {
                    break;
                }
            }
            if engine_pid_alive().is_some() {
                unsafe { libc::kill(pid as i32, libc::SIGKILL) };
                if let Ok(dir) = data_dir() {
                    let _ = std::fs::remove_file(dir.join("engine.pid"));
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = pid;
            if let Ok(mut guard) = state.0.lock() {
                if let Some(child) = guard.as_mut() {
                    let _ = child.kill();
                }
                *guard = None;
            }
        }
    }
    Ok(status_of(state.inner()))
}

// ---------------- 主界面数据读取（直连引擎的 SQLite，WAL 并发只读） ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HomeStats {
    total_count: i64,
    today_count: i64,
    last_captured_at: Option<i64>,
    devices: Vec<DeviceStat>,
    days: Vec<DayStat>,
    /// 使用天数/应用数/总占用（对齐安卓首页统计条）
    day_count: i64,
    app_count: i64,
    total_size: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceStat {
    id: String,
    name: String,
    platform: String,
    count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DayStat {
    day: String,
    count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameRow {
    id: i64,
    captured_at: i64,
    abs_path: String,
    app_id: Option<String>,
    ocr_text: Option<String>,
    device_id: String,
    starred: bool,
    note: Option<String>,
    ocr_regions: Option<String>,
    file_size: i64,
}

/// FrameRow 的统一列清单，所有查询共用，防止列序漂移。
const FRAME_COLS: &str =
    "id, captured_at, file_path, app_id, ocr_text, device_id, starred, note, ocr_regions, file_size";

fn open_db() -> Result<rusqlite::Connection, String> {
    let dir = data_dir()?;
    memo_core::db::open(&dir.join("screenmemo.db")).map_err(|e| e.to_string())
}

fn rows_to_frames(
    conn: &rusqlite::Connection,
    sql: &str,
    params: &[&dyn rusqlite::types::ToSql],
) -> Result<Vec<FrameRow>, String> {
    let dir = data_dir()?;
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params, |r| {
            Ok(FrameRow {
                id: r.get(0)?,
                captured_at: r.get(1)?,
                abs_path: dir.join(r.get::<_, String>(2)?).to_string_lossy().into_owned(),
                app_id: r.get(3)?,
                ocr_text: r.get(4)?,
                device_id: r.get(5)?,
                starred: r.get::<_, i64>(6)? != 0,
                note: r.get(7)?,
                ocr_regions: r.get(8)?,
                file_size: r.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn home_stats() -> Result<HomeStats, String> {
    use chrono::{Local, TimeZone};
    let conn = open_db()?;
    let total_count: i64 = conn
        .query_row("SELECT count(*) FROM screenshots", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let today = Local::now().date_naive();
    let start = Local
        .from_local_datetime(&today.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .ok_or("time")?
        .timestamp_millis();
    let today_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM screenshots WHERE captured_at >= ?1",
            rusqlite::params![start],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let last_captured_at: Option<i64> = conn
        .query_row("SELECT max(captured_at) FROM screenshots", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT d.id, d.name, d.platform, count(s.id)
             FROM devices d LEFT JOIN screenshots s ON s.device_id = d.id
             GROUP BY d.id ORDER BY count(s.id) DESC",
        )
        .map_err(|e| e.to_string())?;
    let devices = stmt
        .query_map([], |r| {
            Ok(DeviceStat { id: r.get(0)?, name: r.get(1)?, platform: r.get(2)?, count: r.get(3)? })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*)
             FROM screenshots GROUP BY day ORDER BY day DESC",
        )
        .map_err(|e| e.to_string())?;
    let days = stmt
        .query_map([], |r| Ok(DayStat { day: r.get(0)?, count: r.get(1)? }))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let (app_count, total_size): (i64, i64) = conn
        .query_row(
            "SELECT count(DISTINCT app_id), coalesce(sum(file_size),0) FROM screenshots",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let day_count = days.len() as i64;
    Ok(HomeStats { total_count, today_count, last_captured_at, devices, days, day_count, app_count, total_size })
}

/// 存储可视化数据：每日新增（数量+字节）走 home_stats 的 days 不够，这里带字节。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DaySize {
    day: String,
    count: i64,
    bytes: i64,
}

#[tauri::command]
fn storage_stats() -> Result<Vec<DaySize>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*), coalesce(sum(file_size),0)
             FROM screenshots GROUP BY day ORDER BY day DESC LIMIT 30",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok(DaySize { day: r.get(0)?, count: r.get(1)?, bytes: r.get(2)? }))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// 某个本地日期（YYYY-MM-DD）的全部帧，时间倒序。
#[tauri::command]
fn day_frames(day: String) -> Result<Vec<FrameRow>, String> {
    use chrono::{Local, NaiveDate, TimeZone};
    let date = NaiveDate::parse_from_str(&day, "%Y-%m-%d").map_err(|e| e.to_string())?;
    let start = Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .ok_or("time")?
        .timestamp_millis();
    let end = start + 24 * 3600 * 1000;
    let conn = open_db()?;
    rows_to_frames(
        &conn,
        &format!(
            "SELECT {FRAME_COLS} FROM screenshots
             WHERE captured_at >= ?1 AND captured_at < ?2
             ORDER BY captured_at DESC LIMIT 1000"
        ),
        &[&start, &end],
    )
}

/// 全文检索（trigram 索引 + 短查询 LIKE 回退，复用 memo-core 的混合策略）。
#[tauri::command]
fn search_frames(query: String) -> Result<Vec<FrameRow>, String> {
    let conn = open_db()?;
    let ids = memo_core::db::search_ids(&conn, &query, 200).map_err(|e| e.to_string())?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT {FRAME_COLS} FROM screenshots WHERE id IN ({placeholders}) ORDER BY captured_at DESC"
    );
    let params: Vec<&dyn rusqlite::types::ToSql> =
        ids.iter().map(|id| id as &dyn rusqlite::types::ToSql).collect();
    rows_to_frames(&conn, &sql, &params)
}

// ---------------- AI 设置（提供商/密钥/模型，存 ai.json；密钥只在本机） ----------------

/// 多提供商 + 按用途选模型（对齐安卓端 ai_providers / ai_contexts）：
/// providers 是命名的提供商配置列表；contexts 把「chat / segments」各自
/// 绑定到某个提供商与模型（便宜的视觉模型跑批量归纳、强模型跑对话）。
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct AiProviderEntry {
    id: String,
    name: String,
    provider: String,
    api_key: String,
    base_url: String,
    /// 本地 CLI 的推理档位（low/medium/high/xhigh/max；空 = 跟随 CLI 自身配置）
    #[serde(default)]
    effort: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct AiContextSel {
    provider_id: String,
    model: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct AiSettings {
    providers: Vec<AiProviderEntry>,
    contexts: std::collections::HashMap<String, AiContextSel>,
    // v1 扁平格式的兼容读取字段（迁移后清空）
    #[serde(skip_serializing_if = "String::is_empty")]
    provider: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    api_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    base_url: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    model: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    segments_model: String,
}

impl AiSettings {
    /// v1 扁平配置 → v2 多提供商结构（幂等；迁移后扁平字段清空）。
    fn migrate(mut self) -> Self {
        if self.providers.is_empty() && (!self.api_key.is_empty() || !self.model.is_empty()) {
            let entry = AiProviderEntry {
                id: "default".into(),
                name: "默认提供商".into(),
                provider: std::mem::take(&mut self.provider),
                api_key: std::mem::take(&mut self.api_key),
                base_url: std::mem::take(&mut self.base_url),
                effort: String::new(),
            };
            let chat_model = std::mem::take(&mut self.model);
            let seg_model = {
                let m = std::mem::take(&mut self.segments_model);
                if m.is_empty() { chat_model.clone() } else { m }
            };
            self.contexts.insert(
                "chat".into(),
                AiContextSel { provider_id: entry.id.clone(), model: chat_model },
            );
            self.contexts.insert(
                "segments".into(),
                AiContextSel { provider_id: entry.id.clone(), model: seg_model },
            );
            self.providers.push(entry);
        }
        self
    }
}

fn ai_settings_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("ai.json"))
}

#[tauri::command]
fn ai_settings() -> AiSettings {
    ai_settings_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<AiSettings>(&s).ok())
        .unwrap_or_default()
        .migrate()
}

#[tauri::command]
fn save_ai_settings(settings: AiSettings) -> Result<(), String> {
    let path = ai_settings_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    // 密钥文件收紧到仅本用户可读
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 任意本地时间范围的帧（AI 工具调用与动态归纳共用）。
#[tauri::command]
fn frames_in_range(
    start_ms: i64,
    end_ms: i64,
    app_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<FrameRow>, String> {
    let conn = open_db()?;
    let limit = limit.unwrap_or(2000).min(5000) as i64;
    match app_id {
        Some(app) => rows_to_frames(
            &conn,
            &format!(
                "SELECT {FRAME_COLS} FROM screenshots
                 WHERE captured_at >= ?1 AND captured_at < ?2 AND app_id = ?3
                 ORDER BY captured_at ASC LIMIT ?4"
            ),
            &[&start_ms, &end_ms, &app, &limit],
        ),
        None => rows_to_frames(
            &conn,
            &format!(
                "SELECT {FRAME_COLS} FROM screenshots
                 WHERE captured_at >= ?1 AND captured_at < ?2
                 ORDER BY captured_at ASC LIMIT ?3"
            ),
            &[&start_ms, &end_ms, &limit],
        ),
    }
}

/// 按 id 批量取帧（AI 证据引用回查）。
#[tauri::command]
fn frames_by_ids(ids: Vec<i64>) -> Result<Vec<FrameRow>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let conn = open_db()?;
    let ids: Vec<i64> = ids.into_iter().take(200).collect();
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT {FRAME_COLS} FROM screenshots WHERE id IN ({placeholders}) ORDER BY captured_at ASC"
    );
    let params: Vec<&dyn rusqlite::types::ToSql> =
        ids.iter().map(|id| id as &dyn rusqlite::types::ToSql).collect();
    rows_to_frames(&conn, &sql, &params)
}

/// 帧图片的降采样 base64（送多模态模型；长边默认 1024、JPEG 质量 72，
/// 与安卓端"控制单事件 payload"策略一致）。
#[tauri::command]
fn frame_image_base64(id: i64, max_dim: Option<u32>) -> Result<String, String> {
    use base64::Engine;
    let max_dim = max_dim.unwrap_or(1024).clamp(256, 2048);

    // 缩略图落盘缓存：同一帧会被多次归纳（重建/重试），全尺寸无损 WebP 的
    // 解码很贵，缓存后第二次起直接读文件
    let cache_dir = data_dir()?.join("thumb-cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    let cached = cache_dir.join(format!("{id}_{max_dim}.jpg"));
    if let Ok(bytes) = std::fs::read(&cached) {
        return Ok(base64::engine::general_purpose::STANDARD.encode(&bytes));
    }

    let conn = open_db()?;
    let rel: String = conn
        .query_row("SELECT file_path FROM screenshots WHERE id = ?1", [id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let abs = data_dir()?.join(rel);
    let img = image::open(&abs).map_err(|e| e.to_string())?;
    let img = img.thumbnail(max_dim, max_dim);
    let mut buf = Vec::new();
    let rgb = image::DynamicImage::ImageRgb8(img.to_rgb8());
    let mut cursor = std::io::Cursor::new(&mut buf);
    rgb.write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 72))
        .map_err(|e| e.to_string())?;
    let _ = std::fs::write(&cached, &buf);
    Ok(base64::engine::general_purpose::STANDARD.encode(&buf))
}

// ---------------- OCR 引擎状态（引擎写 ocr.status，壳进程读来展示） ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OcrStatus {
    backend: String,
    ready: bool,
    pending_reocr: i64,
}

/// OCR 档位选择（写 config.json，重启引擎生效）。空 = 默认 small。
#[tauri::command]
fn save_ocr_model(model: Option<String>) -> Result<(), String> {
    let mut m = read_config_map();
    match model.as_deref() {
        Some("medium") | Some("mobile") => {
            m.insert("ocr_model".into(), model.unwrap().into());
        }
        _ => {
            m.remove("ocr_model");
        }
    }
    write_config_map(m)
}

#[tauri::command]
fn ocr_model() -> String {
    read_config_map()
        .get("ocr_model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

#[tauri::command]
fn ocr_status() -> Result<OcrStatus, String> {
    let dir = data_dir()?;
    let status = std::fs::read_to_string(dir.join("ocr.status"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let backend = status
        .as_ref()
        .and_then(|v| v["backend"].as_str())
        .unwrap_or("vision")
        .to_string();
    let ready = status.as_ref().and_then(|v| v["ready"].as_bool()).unwrap_or(false);
    // 待重识别数按引擎写入的目标档位统计（默认 server 档）
    let target = status
        .as_ref()
        .and_then(|v| v["target"].as_str())
        .unwrap_or("ppocr-v6-small")
        .to_string();
    let pending_reocr = open_db()?
        .query_row(
            "SELECT count(*) FROM screenshots
             WHERE ocr_engine IS NULL OR (ocr_engine != ?1 AND ocr_engine != 'failed')",
            [&target],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(OcrStatus { backend, ready, pending_reocr })
}

// ---------------- 动态（AI 事件归纳）：窗口规划 / 结果存取 ----------------

/// 动态归纳参数（config.json 可调，对齐安卓端 user_settings 的
/// segment_duration_sec=300 / segment_sample_interval_sec=20 默认值）。
fn segment_params() -> (i64, i64) {
    let m = read_config_map();
    let duration_s = m
        .get("segment_duration_sec")
        .and_then(|v| v.as_u64())
        .unwrap_or(300)
        .clamp(60, 3600);
    let interval_s = m
        .get("segment_sample_interval_sec")
        .and_then(|v| v.as_u64())
        .unwrap_or(20)
        .clamp(5, 120);
    (duration_s as i64 * 1000, interval_s as i64 * 1000)
}

/// 合并硬限制（对齐安卓 MERGE_DYNAMIC_MAX_SPAN_SEC / _GAP_SEC / _IMAGES 的默认值）。
/// 返回 (是否启用, 最大跨度秒, 最大间隔秒, 最大图片数)；三个上限取 0 表示不限制。
fn merge_params() -> (bool, i64, i64, i64) {
    let m = read_config_map();
    let enabled = m
        .get("merge_enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let span = m
        .get("merge_max_span_sec")
        .and_then(|v| v.as_i64())
        .unwrap_or(3 * 3600)
        .max(0);
    let gap = m
        .get("merge_max_gap_sec")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600)
        .max(0);
    let images = m
        .get("merge_max_images")
        .and_then(|v| v.as_i64())
        .unwrap_or(200)
        .max(0);
    (enabled, span, gap, images)
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct DynamicsSettings {
    segment_duration_sec: Option<u64>,
    segment_sample_interval_sec: Option<u64>,
    merge_enabled: Option<bool>,
    merge_max_span_sec: Option<i64>,
    merge_max_gap_sec: Option<i64>,
    merge_max_images: Option<i64>,
}

#[tauri::command]
fn dynamics_settings() -> DynamicsSettings {
    let m = read_config_map();
    let (enabled, span, gap, images) = merge_params();
    DynamicsSettings {
        segment_duration_sec: m.get("segment_duration_sec").and_then(|v| v.as_u64()),
        segment_sample_interval_sec: m.get("segment_sample_interval_sec").and_then(|v| v.as_u64()),
        // 合并上限总是回具体值（而不是 None）：前端要拿它做本地预检与提示文案，
        // 让「用了默认值」和「没配置」在前端看起来一样，省掉一处默认值重复定义
        merge_enabled: Some(enabled),
        merge_max_span_sec: Some(span),
        merge_max_gap_sec: Some(gap),
        merge_max_images: Some(images),
    }
}

#[tauri::command]
fn save_dynamics_settings(settings: DynamicsSettings) -> Result<(), String> {
    let mut m = read_config_map();
    match settings.segment_duration_sec {
        Some(v) => { m.insert("segment_duration_sec".into(), v.clamp(60, 3600).into()); }
        None => { m.remove("segment_duration_sec"); }
    }
    match settings.segment_sample_interval_sec {
        Some(v) => { m.insert("segment_sample_interval_sec".into(), v.clamp(5, 120).into()); }
        None => { m.remove("segment_sample_interval_sec"); }
    }
    match settings.merge_enabled {
        Some(v) => { m.insert("merge_enabled".into(), v.into()); }
        None => { m.remove("merge_enabled"); }
    }
    match settings.merge_max_span_sec {
        Some(v) => { m.insert("merge_max_span_sec".into(), v.clamp(0, 24 * 3600).into()); }
        None => { m.remove("merge_max_span_sec"); }
    }
    match settings.merge_max_gap_sec {
        Some(v) => { m.insert("merge_max_gap_sec".into(), v.clamp(0, 24 * 3600).into()); }
        None => { m.remove("merge_max_gap_sec"); }
    }
    match settings.merge_max_images {
        Some(v) => { m.insert("merge_max_images".into(), v.clamp(0, 5000).into()); }
        None => { m.remove("merge_max_images"); }
    }
    write_config_map(m)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SegmentResultRow {
    ai_provider: Option<String>,
    ai_model: Option<String>,
    output_text: Option<String>,
    structured_json: Option<String>,
    categories: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SegmentRow {
    id: i64,
    start_time: i64,
    end_time: i64,
    status: String,
    error: Option<String>,
    result: Option<SegmentResultRow>,
    /// 渲染用采样帧（可能被 UI 上限截断，见 fill_segment_samples）
    samples: Vec<FrameRow>,
    /// 采样帧真实总数（合并后可达数百，UI 据此显示「+N」）
    samples_total: i64,
    /// 本段是不是合并出来的（安卓 segments.merged_flag）
    merged: bool,
    /// 是否已经做过一次合并判定（做过就不再自动重试，避免反复烧额度）
    merge_attempted: bool,
    /// 判定时对比的上一段 id（该段合并成功后已被删除，仅作展示/排错用）
    merge_prev_id: Option<i64>,
    /// 展示用判定原因：模型给的 reason，或系统硬限制的说明
    merge_decision_reason: Option<String>,
    /// 是否用户强制合并（强制合并跳过硬限制与 same_event 判定）
    merge_forced: bool,
}

/// segments 表在 SegmentRow 里用到的列（顺序与 read_segment_row 一一对应）
const SEGMENT_COLS: &str = "s.id, s.start_time, s.end_time, s.status, s.error,
     r.ai_provider, r.ai_model, r.output_text, r.structured_json, r.categories,
     s.merged_flag, s.merge_attempted, s.merge_prev_id, s.merge_decision_reason, s.merge_forced";

fn read_segment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SegmentRow> {
    let output_text: Option<String> = r.get(7)?;
    let structured: Option<String> = r.get(8)?;
    let has_result = output_text.is_some() || structured.is_some();
    Ok(SegmentRow {
        id: r.get(0)?,
        start_time: r.get(1)?,
        end_time: r.get(2)?,
        status: r.get(3)?,
        error: r.get(4)?,
        result: has_result.then(|| SegmentResultRow {
            ai_provider: r.get(5).ok().flatten(),
            ai_model: r.get(6).ok().flatten(),
            output_text,
            structured_json: structured,
            categories: r.get(9).ok().flatten(),
        }),
        samples: Vec::new(),
        samples_total: 0,
        merged: r.get::<_, i64>(10).unwrap_or(0) != 0,
        merge_attempted: r.get::<_, i64>(11).unwrap_or(0) != 0,
        merge_prev_id: r.get(12).ok().flatten(),
        merge_decision_reason: r.get(13).ok().flatten(),
        merge_forced: r.get::<_, i64>(14).unwrap_or(0) != 0,
    })
}

/// 段落是否为「根段落」：没有被合并进别的段落里（对齐安卓 rootSegmentWhere）。
/// 指向已不存在的段落时也算根，避免历史脏数据把整条动态藏起来。
///
/// 注意：AI 语义合并走的是**物理删除** prev（见 apply_merge），不写 merged_into_id，
/// 所以这个谓词目前恒真。留着是给「结构性重叠归一」用的——安卓那边用它把
/// 重建产生的交错窗口收敛成一条，桌面端还没做那一步。
const ROOT_SEGMENT_WHERE: &str = "(s.merged_into_id IS NULL OR s.merged_into_id <= 0
     OR NOT EXISTS (SELECT 1 FROM segments root WHERE root.id = s.merged_into_id))";

/// 给一批段落补上采样帧。
///
/// `limit` 是**渲染用**的上限：合并后的段落可能横跨几小时、带几百帧采样，
/// 而每个 FrameRow 驮着 ocr_text + ocr_regions（实测平均 4 KB），
/// 整天全量返回就是几十 MB 的 IPC 与 React 状态。
/// 超限时按位置均匀抽（不是取前 N 张），否则几小时的合并事件只会显示
/// 开头几分钟的缩略图。samples_total 保留真实总数供 UI 显示「+N」。
fn fill_segment_samples(
    conn: &rusqlite::Connection,
    rows: &mut [SegmentRow],
    limit: Option<usize>,
) -> Result<(), String> {
    let frame_sql = format!(
        "SELECT s.{} FROM screenshots s
         JOIN segment_samples m ON m.screenshot_id = s.id
         WHERE m.segment_id = ?1 ORDER BY m.position_index ASC",
        FRAME_COLS.replace(", ", ", s.")
    );
    let mut ids_stmt = conn
        .prepare(
            "SELECT screenshot_id FROM segment_samples WHERE segment_id = ?1
             ORDER BY position_index ASC",
        )
        .map_err(|e| e.to_string())?;
    for row in rows.iter_mut() {
        let ids: Vec<i64> = ids_stmt
            .query_map([row.id], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?;
        row.samples_total = ids.len() as i64;
        match limit {
            Some(cap) if cap > 0 && ids.len() > cap => {
                let step = ids.len() as f64 / cap as f64;
                let picked: Vec<i64> = (0..cap)
                    .map(|i| ids[((i as f64 * step) as usize).min(ids.len() - 1)])
                    .collect();
                let placeholders = vec!["?"; picked.len()].join(",");
                let sql = format!(
                    "SELECT {} FROM screenshots WHERE id IN ({placeholders}) ORDER BY captured_at ASC",
                    FRAME_COLS
                );
                let params: Vec<&dyn rusqlite::ToSql> =
                    picked.iter().map(|i| i as &dyn rusqlite::ToSql).collect();
                row.samples = rows_to_frames(conn, &sql, &params)?;
            }
            _ => row.samples = rows_to_frames(conn, &frame_sql, &[&row.id])?,
        }
    }
    Ok(())
}

/// 动态页每张卡片实际渲染的缩略图数（卡片只显示 10 张，多给一点余量）
const UI_SAMPLE_LIMIT: usize = 24;

fn local_day_range(day: &str) -> Result<(i64, i64), String> {
    use chrono::{Local, NaiveDate, TimeZone};
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(|e| e.to_string())?;
    let start = Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .ok_or("time")?
        .timestamp_millis();
    Ok((start, start + 24 * 3600 * 1000))
}

/// 规划某天的动态窗口（贪心非重叠固定长度窗，窗口起点锚定真实截图时间，
/// 对齐安卓端 buildFullRebuildWorklist / planNonOverlappingWindows）。
///
/// 与安卓一致的三个要点：
/// 1. **帧查询范围向后延伸一个窗口时长**：窗口起点在当天但可以跨越午夜，
///    不延伸的话跨午夜那一窗会漏掉次日凌晨的帧；
/// 2. **窗口起点必须落在当天**（否则次日规划时会重复生成重叠窗口）；
/// 3. **不建尚未走完的尾窗**：桌面在规划时就把采样定死，若提前建出未来窗口，
///    之后落在该区间的帧会被判为已覆盖却补不进采样（没有给已有窗口补采样的
///    路径），数据反而丢失。尾窗留给下一轮规划（窗口走满后自然建出）。
///
/// 幂等：已被现有窗口覆盖的时间直接跳过。返回新建的窗口数。
#[tauri::command]
fn plan_segments(day: String) -> Result<u32, String> {
    let (day_start, day_end) = local_day_range(&day)?;
    let now_ms = chrono::Local::now().timestamp_millis();
    let (duration_ms, sample_interval_ms) = segment_params();
    let conn = open_db()?;

    // 帧查询延伸一个窗口时长（跨午夜窗口的采样来源），但不超过当前时间
    let frame_end = (day_end + duration_ms).min(now_ms.max(day_end));
    let mut stmt = conn
        .prepare(
            "SELECT id, captured_at, device_id FROM screenshots
             WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let frames: Vec<(i64, i64, String)> = stmt
        .query_map(rusqlite::params![day_start, frame_end], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    // 已有窗口同样按延伸范围查（起点在前一天的跨午夜窗口也要参与覆盖判定）
    let mut stmt = conn
        .prepare("SELECT start_time, end_time FROM segments WHERE end_time > ?1 AND start_time < ?2")
        .map_err(|e| e.to_string())?;
    let existing: Vec<(i64, i64)> = stmt
        .query_map(rusqlite::params![day_start - duration_ms, frame_end], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    // 安卓 planNonOverlappingWindows 的两条分支：
    // covering  = 起点落在已有窗口内 → 跳到那个窗口结束再重判（skippedCovered）
    // overlaps  = 起点没被覆盖但整窗与已有窗口相交 → 整窗丢弃（mergedShortGaps）
    let covering = |t: i64| existing.iter().find(|(s, e)| t >= *s && t < *e).copied();
    let overlaps = |ws: i64, we: i64| existing.iter().find(|(s, e)| *s < we && *e > ws).copied();
    // 把游标推进到第一帧 >= 边界（整段跳跃，不逐帧试探）
    fn advance(frames: &[(i64, i64, String)], cursor: &mut usize, boundary: i64) {
        while *cursor < frames.len() && frames[*cursor].1 < boundary {
            *cursor += 1;
        }
    }

    let mut created = 0u32;
    let mut cursor = 0usize;
    while cursor < frames.len() {
        let (_, anchor_at, ref device_id) = frames[cursor];
        // 起点必须落在当天：跨午夜窗口归前一天，次日不再重复生成
        if anchor_at >= day_end {
            break;
        }
        // 起点被已有窗口覆盖：跳到那个窗口之后重判
        if let Some((_, cov_end)) = covering(anchor_at) {
            advance(&frames, &mut cursor, cov_end);
            continue;
        }
        let win_start = anchor_at;
        let win_end = win_start + duration_ms;
        // 尚未走完的尾窗不建（见函数头注释）
        if win_end > now_ms {
            break;
        }
        // 整窗与已有窗口相交：丢弃这一窗，跳到相交窗口之后
        if let Some((_, ov_end)) = overlaps(win_start, win_end) {
            advance(&frames, &mut cursor, ov_end);
            continue;
        }
        let in_window: Vec<(i64, i64)> = frames
            .iter()
            .filter(|(_, t, _)| *t >= win_start && *t < win_end)
            .map(|(id, t, _)| (*id, *t))
            .collect();

        conn.execute(
            "INSERT OR IGNORE INTO segments (device_id, start_time, end_time, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'pending', ?4, ?4)",
            rusqlite::params![device_id, win_start, win_end, now_ms],
        )
        .map_err(|e| e.to_string())?;
        let seg_id: i64 = conn
            .query_row(
                "SELECT id FROM segments WHERE device_id = ?1 AND start_time = ?2 AND end_time = ?3",
                rusqlite::params![device_id, win_start, win_end],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;

        // 采样：每个 slot 取距目标时刻最近的一帧（同一帧不重复）
        let slots = (duration_ms / sample_interval_ms).max(1);
        let mut picked: Vec<i64> = Vec::new();
        for i in 0..slots {
            let target = win_start + i * sample_interval_ms;
            if let Some((sid, _)) = in_window
                .iter()
                .min_by_key(|(_, t)| (t - target).abs())
                .copied()
            {
                if !picked.contains(&sid) {
                    picked.push(sid);
                    conn.execute(
                        "INSERT OR IGNORE INTO segment_samples (segment_id, screenshot_id, position_index)
                         VALUES (?1, ?2, ?3)",
                        rusqlite::params![seg_id, sid, i],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        // 采样为空（窗内帧都被去重/删除）：窗口没有意义，直接清掉
        if picked.is_empty() {
            let _ = conn.execute("DELETE FROM segments WHERE id = ?1", [seg_id]);
        } else {
            created += 1;
        }
        // 跳过本窗口覆盖的帧
        advance(&frames, &mut cursor, win_end);
    }
    Ok(created)
}

/// 某天的全部动态窗口（含结果与采样帧，供动态页渲染）。
///
/// 按「与当天有时间重叠」取而不是「起点落在当天」：合并会把窗口起点前移，
/// 一次跨午夜的合并会让卡片的 start_time 落到前一天，只看起点的话
/// 这张卡片就从今天的列表里凭空消失了。跨午夜的事件在两天都出现，
/// 与它横跨两天的事实一致。
#[tauri::command]
fn day_segments(day: String) -> Result<Vec<SegmentRow>, String> {
    let (day_start, day_end) = local_day_range(&day)?;
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {SEGMENT_COLS}
             FROM segments s LEFT JOIN segment_results r ON r.segment_id = s.id
             WHERE s.start_time >= ?3 AND s.start_time < ?2 AND s.end_time > ?1
               AND {ROOT_SEGMENT_WHERE}
             ORDER BY s.start_time DESC"
        ))
        .map_err(|e| e.to_string())?;
    let mut rows: Vec<SegmentRow> = stmt
        .query_map(
            // 下界 = 当天零点往前 7 天：只有跨午夜的段落起点会落在当天之前。
            // 没有下界的话 `start_time < 明天` 会退化成扫全部历史段落。
            // 取 7 天而不是跨度上限 24 小时，是因为把跨度限制配成 0（不限制）时
            // 合并可以横跨更久；真跨过 7 天的事件在后面的日子里不再显示。
            rusqlite::params![day_start, day_end, day_start - 7 * 24 * 3600 * 1000],
            read_segment_row,
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    fill_segment_samples(&conn, &mut rows, Some(UI_SAMPLE_LIMIT))?;
    Ok(rows)
}

/// 写入一次归纳结果并标记完成。
#[tauri::command]
fn save_segment_result(
    segment_id: i64,
    ai_provider: String,
    ai_model: String,
    output_text: String,
    structured_json: String,
    categories: String,
) -> Result<(), String> {
    let now_ms = chrono::Local::now().timestamp_millis();
    let conn = open_db()?;
    conn.execute(
        "INSERT INTO segment_results (segment_id, ai_provider, ai_model, output_text, structured_json, categories, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(segment_id) DO UPDATE SET
           ai_provider = excluded.ai_provider, ai_model = excluded.ai_model,
           output_text = excluded.output_text, structured_json = excluded.structured_json,
           categories = excluded.categories, created_at = excluded.created_at",
        rusqlite::params![segment_id, ai_provider, ai_model, output_text, structured_json, categories, now_ms],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE segments SET status = 'completed', error = NULL, updated_at = ?2 WHERE id = ?1",
        rusqlite::params![segment_id, now_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 重建某天：删除该天全部窗口/采样引用/归纳结果（随后由前端重新规划+归纳）。
/// 对齐安卓端 DynamicRebuildService 的按天重建语义。
///
/// 删除范围与 day_segments 的取数范围保持一致（按时间重叠而非起点），
/// 否则跨午夜的合并事件会出现在今天的列表里、却删不掉。
#[tauri::command]
fn reset_day_segments(day: String) -> Result<u32, String> {
    let (day_start, day_end) = local_day_range(&day)?;
    let conn = open_db()?;
    let ids: Vec<i64> = conn
        .prepare("SELECT id FROM segments WHERE start_time < ?2 AND end_time > ?1")
        .map_err(|e| e.to_string())?
        .query_map(rusqlite::params![day_start, day_end], |r| r.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    for id in &ids {
        conn.execute("DELETE FROM segment_samples WHERE segment_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM segment_results WHERE segment_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM segments WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
    }
    Ok(ids.len() as u32)
}

/// 删除单个动态窗口（连同采样引用与归纳结果）。
#[tauri::command]
fn delete_segment(segment_id: i64) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute("DELETE FROM segment_samples WHERE segment_id = ?1", [segment_id])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM segment_results WHERE segment_id = ?1", [segment_id])
        .map_err(|e| e.to_string())?;
    let n = conn
        .execute("DELETE FROM segments WHERE id = ?1", [segment_id])
        .map_err(|e| e.to_string())?;
    (n == 1).then_some(()).ok_or_else(|| "时间段不存在".into())
}

// ---------------- 动态合并（对齐安卓 SegmentSummaryManager 的向前合并链路） ----------------

/// 「有可用结果」的判定：output_text 或 structured_json 至少一个非空且不是字面量 null。
/// 与安卓 _hasUsableSegmentResult 同义，写成 SQL 以便直接参与候选查询。
const HAS_USABLE_RESULT: &str = "(
     (r.output_text IS NOT NULL AND LOWER(TRIM(r.output_text)) NOT IN ('', 'null'))
     OR (r.structured_json IS NOT NULL AND LOWER(TRIM(r.structured_json)) NOT IN ('', 'null'))
   )";

/// 一次合并判定需要的两段（都带**完整**采样，不受 UI 上限截断）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MergePair {
    prev: SegmentRow,
    cur: SegmentRow,
}

/// 找出可与本段合并的「上一事件」，连同本段一起返回。
///
/// 候选规则：先找与本段时间窗相交的根段落，没有再退回本段开始时间之前
/// 最近的一条已完成段落（对齐安卓 getOverlapOrPreviousCompletedSegmentWithResult
/// 的两级回退）。相交优先是有意的：重建/补全可能产生跨度重叠的窗口，
/// 先把重叠的收敛掉，否则同一段时间会在两条动态里各出现一次。
///
/// 两段都从库里现读：图片数量上限的判定与送模型的抽样都必须基于真实的
/// 全量采样，用 day_segments 那份被截断的列表会算错。
#[tauri::command]
fn merge_prev_candidate(segment_id: i64) -> Result<Option<MergePair>, String> {
    let conn = open_db()?;
    let (start, end): (i64, i64) = conn
        .query_row(
            "SELECT start_time, end_time FROM segments WHERE id = ?1",
            [segment_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| "时间段不存在".to_string())?;

    let overlap_sql = format!(
        "SELECT {SEGMENT_COLS}
         FROM segments s JOIN segment_results r ON r.segment_id = s.id
         WHERE {ROOT_SEGMENT_WHERE} AND s.id <> ?1 AND s.status = 'completed'
           AND s.start_time < ?3 AND s.end_time > ?2 AND {HAS_USABLE_RESULT}
         ORDER BY s.start_time ASC, s.end_time ASC, s.id ASC LIMIT 1"
    );
    let prev_sql = format!(
        "SELECT {SEGMENT_COLS}
         FROM segments s JOIN segment_results r ON r.segment_id = s.id
         WHERE {ROOT_SEGMENT_WHERE} AND s.id <> ?1 AND s.status = 'completed'
           AND s.end_time <= ?2 AND {HAS_USABLE_RESULT}
         ORDER BY s.end_time DESC LIMIT 1"
    );

    // 只把「没有匹配行」当成没有候选；SQL 出错必须冒泡，
    // 否则会被上层记成「未找到上一事件」并永久闩上 merge_attempted
    let no_rows = |e: rusqlite::Error| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other.to_string()),
    };
    let mut found = conn
        .query_row(&overlap_sql, rusqlite::params![segment_id, start, end], read_segment_row)
        .map(Some)
        .or_else(no_rows)?;
    if found.is_none() {
        found = conn
            .query_row(&prev_sql, rusqlite::params![segment_id, start], read_segment_row)
            .map(Some)
            .or_else(no_rows)?;
    }
    let Some(prev) = found else { return Ok(None) };
    let cur = conn
        .query_row(
            &format!(
                "SELECT {SEGMENT_COLS} FROM segments s
                 LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1"
            ),
            [segment_id],
            read_segment_row,
        )
        .map_err(|e| e.to_string())?;
    let mut rows = vec![prev, cur];
    fill_segment_samples(&conn, &mut rows, None)?;
    let cur = rows.pop().unwrap();
    let prev = rows.pop().unwrap();
    Ok(Some(MergePair { prev, cur }))
}

/// 记录一次合并判定的结果（无论是否真的合并）。
/// 判定过程本身要留痕：UI 上「为什么这两条没合并」全靠这几列回答。
///
/// decision_json 传 None 时**保留**原值而不是清空：一次判定会先写入模型的
/// 判定 JSON，再写一次收尾原因，无条件覆盖的话最需要复盘的那份原文
/// （模型判成不同事件时到底说了什么）恰好每次都被抹掉。
#[tauri::command]
fn update_merge_decision(
    segment_id: i64,
    prev_segment_id: Option<i64>,
    decision_json: Option<String>,
    reason: Option<String>,
    forced: bool,
) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "UPDATE segments SET merge_prev_id = ?2,
             merge_decision_json = COALESCE(?3, merge_decision_json),
             merge_decision_reason = ?4, merge_forced = ?5, merge_decision_at = ?6
         WHERE id = ?1",
        rusqlite::params![
            segment_id,
            prev_segment_id,
            decision_json,
            reason,
            i64::from(forced),
            chrono::Local::now().timestamp_millis(),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 标记本段已做过合并判定：已判过的不再自动重试，否则每轮自动归纳都要重判一次。
#[tauri::command]
fn set_merge_attempted(segment_id: i64, attempted: bool) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "UPDATE segments SET merge_attempted = ?2 WHERE id = ?1",
        rusqlite::params![segment_id, i64::from(attempted)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 落地一次合并：把窗口扩成两段的并集、重算采样、写入合并后的结果，然后删掉被合并的上一段。
///
/// 全程一个事务。中途失败若只做一半，会出现「上一段没了但当前段还是旧摘要」这种
/// 不可恢复的数据丢失——原摘要已经被物理删除，没有任何补救路径。
///
/// 采样重算 = 原两段样本的并集 ∪ 按采样规则重新覆盖合并窗口。
/// 并集保证被删段的图片不会丢；重扫是为了补上两段之间空隙里的帧
/// （对齐安卓 mergeSamples(mergedUniqueSamples, buildSamplesForSegment(curAfter))）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn apply_merge(
    segment_id: i64,
    prev_segment_id: i64,
    ai_provider: String,
    ai_model: String,
    output_text: String,
    structured_json: String,
    categories: String,
    forced: bool,
) -> Result<SegmentRow, String> {
    if segment_id == prev_segment_id {
        return Err("不能与自身合并".into());
    }
    let (duration_ms, sample_interval_ms) = segment_params();
    let mut conn = open_db()?;
    let now_ms = chrono::Local::now().timestamp_millis();
    // IMMEDIATE 而不是默认的 DEFERRED：这个事务先读后写，而引擎进程正在
    // 持续往 screenshots 写。WAL 下 DEFERRED 事务一旦在读之后才申请写锁，
    // 期间有别人提交过就会拿到 SQLITE_BUSY_SNAPSHOT，busy_timeout 对这个错不生效。
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("开始合并事务失败：{e}"))?;

    let win = |id: i64| -> Result<(i64, i64), String> {
        tx.query_row(
            "SELECT start_time, end_time FROM segments WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| format!("时间段 #{id} 不存在"))
    };
    let (cur_start, cur_end) = win(segment_id)?;
    let (prev_start, prev_end) = win(prev_segment_id)?;
    // 采样重扫必须限定在本段所属设备：手机导入的截图与桌面截图在同一张表里，
    // 不过滤会把别的设备的画面吸进这条动态
    let device_id: String = tx
        .query_row("SELECT device_id FROM segments WHERE id = ?1", [segment_id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let merged_start = cur_start.min(prev_start);
    let merged_end = cur_end.max(prev_end);

    // 1) 两段样本的并集（去重，按拍摄时间排序）
    let mut ids: Vec<(i64, i64)> = tx
        .prepare(
            "SELECT DISTINCT sh.id, sh.captured_at FROM screenshots sh
             JOIN segment_samples m ON m.screenshot_id = sh.id
             WHERE m.segment_id IN (?1, ?2)",
        )
        .map_err(|e| e.to_string())?
        .query_map(rusqlite::params![segment_id, prev_segment_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;

    // 2) 按采样规则重扫合并后的窗口，补上空隙里的帧
    let in_window: Vec<(i64, i64)> = tx
        .prepare(
            "SELECT id, captured_at FROM screenshots
             WHERE captured_at >= ?1 AND captured_at < ?2 AND device_id = ?3
             ORDER BY captured_at ASC",
        )
        .map_err(|e| e.to_string())?
        .query_map(rusqlite::params![merged_start, merged_end, device_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    if !in_window.is_empty() {
        let span = (merged_end - merged_start).max(duration_ms);
        let slots = (span / sample_interval_ms).max(1);
        let known: std::collections::HashSet<i64> = ids.iter().map(|(id, _)| *id).collect();
        let mut added: std::collections::HashSet<i64> = std::collections::HashSet::new();
        for i in 0..slots {
            let target = merged_start + i * sample_interval_ms;
            if let Some((sid, at)) = in_window
                .iter()
                .min_by_key(|(_, t)| (t - target).abs())
                .copied()
            {
                if !known.contains(&sid) && added.insert(sid) {
                    ids.push((sid, at));
                }
            }
        }
    }
    ids.sort_by_key(|(id, at)| (*at, *id));

    // 3) 删掉被合并段的全部痕迹（它的摘要已经并进当前段的正文里）
    for table in ["segment_samples", "segment_results"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE segment_id = ?1"),
            [prev_segment_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute("DELETE FROM segments WHERE id = ?1", [prev_segment_id])
        .map_err(|e| e.to_string())?;

    // 4) 扩展窗口 + 重写采样（先删后写：position_index 要连续，且窗口唯一索引
    //    要等被合并段删掉之后才不会撞）
    tx.execute(
        "UPDATE segments SET start_time = ?2, end_time = ?3, merged_flag = 1,
             merge_attempted = 1, merge_prev_id = ?4, merge_forced = ?5,
             status = 'completed', error = NULL, updated_at = ?6
         WHERE id = ?1",
        rusqlite::params![
            segment_id,
            merged_start,
            merged_end,
            prev_segment_id,
            i64::from(forced),
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM segment_samples WHERE segment_id = ?1", [segment_id])
        .map_err(|e| e.to_string())?;
    for (pos, (sid, _)) in ids.iter().enumerate() {
        tx.execute(
            "INSERT OR IGNORE INTO segment_samples (segment_id, screenshot_id, position_index)
             VALUES (?1, ?2, ?3)",
            rusqlite::params![segment_id, sid, pos as i64],
        )
        .map_err(|e| e.to_string())?;
    }

    // 5) 合并后的结果覆盖当前段
    tx.execute(
        "INSERT INTO segment_results (segment_id, ai_provider, ai_model, output_text, structured_json, categories, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(segment_id) DO UPDATE SET
           ai_provider = excluded.ai_provider, ai_model = excluded.ai_model,
           output_text = excluded.output_text, structured_json = excluded.structured_json,
           categories = excluded.categories, created_at = excluded.created_at",
        rusqlite::params![segment_id, ai_provider, ai_model, output_text, structured_json, categories, now_ms],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;

    let mut rows: Vec<SegmentRow> = vec![conn
        .query_row(
            &format!(
                "SELECT {SEGMENT_COLS} FROM segments s
                 LEFT JOIN segment_results r ON r.segment_id = s.id WHERE s.id = ?1"
            ),
            [segment_id],
            read_segment_row,
        )
        .map_err(|e| e.to_string())?];
    // 全量采样：调用方可能立刻用它做下一轮合并
    fill_segment_samples(&conn, &mut rows, None)?;
    Ok(rows.pop().unwrap())
}

/// 归纳失败标记（保留错误信息供重试展示）。
#[tauri::command]
fn mark_segment_failed(segment_id: i64, error: String) -> Result<(), String> {
    let now_ms = chrono::Local::now().timestamp_millis();
    let conn = open_db()?;
    conn.execute(
        "UPDATE segments SET status = 'failed', error = ?2, updated_at = ?3 WHERE id = ?1",
        rusqlite::params![segment_id, error, now_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------- 应用维度：统计 / 按应用设置 / 截图质量（对齐安卓端模型） ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppStat {
    app_id: String,
    count: i64,
    total_size: i64,
    last_captured_at: i64,
}

/// 各应用的聚合统计（帧数/占用/最近一帧），驱动应用列表页。
#[tauri::command]
fn app_stats() -> Result<Vec<AppStat>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT coalesce(app_id, ''), count(*), coalesce(sum(file_size),0), coalesce(max(captured_at),0)
             FROM screenshots GROUP BY app_id ORDER BY max(captured_at) DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(AppStat {
                app_id: r.get(0)?,
                count: r.get(1)?,
                total_size: r.get(2)?,
                last_captured_at: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// 某应用有记录的日期清单（本地时区）。
#[tauri::command]
fn app_days(app_id: String) -> Result<Vec<DayStat>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT date(captured_at/1000, 'unixepoch', 'localtime') AS day, count(*)
             FROM screenshots WHERE app_id = ?1 GROUP BY day ORDER BY day DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([app_id], |r| Ok(DayStat { day: r.get(0)?, count: r.get(1)? }))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// 删除某应用的全部截图（文件 + 记录 + 采样引用）。返回删除的帧数。
#[tauri::command]
fn delete_app_frames(app_id: String) -> Result<i64, String> {
    let dir = data_dir()?;
    let conn = open_db()?;
    let files: Vec<(i64, String)> = conn
        .prepare("SELECT id, file_path FROM screenshots WHERE app_id = ?1")
        .map_err(|e| e.to_string())?
        .query_map([&app_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    for (id, rel) in &files {
        let _ = std::fs::remove_file(dir.join(rel));
        conn.execute("DELETE FROM segment_samples WHERE screenshot_id = ?1", [id])
            .map_err(|e| e.to_string())?;
    }
    let n = conn
        .execute("DELETE FROM screenshots WHERE app_id = ?1", [&app_id])
        .map_err(|e| e.to_string())?;
    // 采样被清空的窗口成了空壳（每次补全都会因"没有采样帧"失败），一并清理
    conn.execute(
        "DELETE FROM segment_results WHERE segment_id IN
         (SELECT id FROM segments s WHERE NOT EXISTS
            (SELECT 1 FROM segment_samples m WHERE m.segment_id = s.id))",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM segments WHERE NOT EXISTS
         (SELECT 1 FROM segment_samples m WHERE m.segment_id = segments.id)",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(n as i64)
}

/// 全局截图质量设置（与引擎共享 config.json，热生效）。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
struct QualitySettings {
    image_format: Option<String>,
    image_quality: Option<u32>,
    use_target_size: Option<bool>,
    target_size_kb: Option<u32>,
}

#[tauri::command]
fn quality_settings() -> QualitySettings {
    let m = read_config_map();
    QualitySettings {
        image_format: m.get("image_format").and_then(|v| v.as_str()).map(String::from),
        image_quality: m.get("image_quality").and_then(|v| v.as_u64()).map(|v| v as u32),
        use_target_size: m.get("use_target_size").and_then(|v| v.as_bool()),
        target_size_kb: m.get("target_size_kb").and_then(|v| v.as_u64()).map(|v| v as u32),
    }
}

#[tauri::command]
fn save_quality_settings(settings: QualitySettings) -> Result<(), String> {
    let mut m = read_config_map();
    match settings.image_format {
        Some(f) => { m.insert("image_format".into(), f.into()); }
        None => { m.remove("image_format"); }
    }
    match settings.image_quality {
        Some(q) => { m.insert("image_quality".into(), q.clamp(1, 100).into()); }
        None => { m.remove("image_quality"); }
    }
    match settings.use_target_size {
        Some(t) => { m.insert("use_target_size".into(), t.into()); }
        None => { m.remove("use_target_size"); }
    }
    match settings.target_size_kb {
        Some(kb) => { m.insert("target_size_kb".into(), kb.max(50).into()); }
        None => { m.remove("target_size_kb"); }
    }
    write_config_map(m)
}

/// 单应用自定义（use_custom 总闸 + 逐字段回退，语义对齐安卓端）。
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct AppSettings {
    use_custom: bool,
    capture_interval_ms: Option<u64>,
    image_format: Option<String>,
    use_target_size: Option<bool>,
    target_size_kb: Option<u32>,
}

fn app_settings_from_json(v: &serde_json::Value) -> AppSettings {
    AppSettings {
        use_custom: v.get("use_custom").and_then(|x| x.as_bool()).unwrap_or(false),
        capture_interval_ms: v.get("capture_interval_ms").and_then(|x| x.as_u64()),
        image_format: v.get("image_format").and_then(|x| x.as_str()).map(String::from),
        use_target_size: v.get("use_target_size").and_then(|x| x.as_bool()),
        target_size_kb: v.get("target_size_kb").and_then(|x| x.as_u64()).map(|x| x as u32),
    }
}

/// 全部应用的自定义设置（应用列表页画「已自定义」徽章）。
#[tauri::command]
fn list_app_settings() -> std::collections::HashMap<String, AppSettings> {
    read_config_map()
        .get("apps")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .map(|(k, v)| (k.clone(), app_settings_from_json(v)))
                .collect()
        })
        .unwrap_or_default()
}

#[tauri::command]
fn save_app_settings(app_id: String, settings: AppSettings) -> Result<(), String> {
    let mut m = read_config_map();
    let apps = m
        .entry("apps")
        .or_insert_with(|| serde_json::json!({}));
    let obj = apps.as_object_mut().ok_or("config.json apps 字段损坏")?;
    // 存 snake_case（引擎 serde 的字段名），逐字段：None 即删除（回退全局）
    let mut entry = serde_json::Map::new();
    entry.insert("use_custom".into(), settings.use_custom.into());
    if let Some(v) = settings.capture_interval_ms {
        entry.insert("capture_interval_ms".into(), v.clamp(1000, 60_000).into());
    }
    if let Some(v) = settings.image_format {
        entry.insert("image_format".into(), v.into());
    }
    if let Some(v) = settings.use_target_size {
        entry.insert("use_target_size".into(), v.into());
    }
    if let Some(v) = settings.target_size_kb {
        entry.insert("target_size_kb".into(), v.max(50).into());
    }
    // 完全默认且未启用自定义 → 干脆移除该条目，保持配置文件干净
    if !settings.use_custom && entry.len() == 1 {
        obj.remove(&app_id);
    } else {
        obj.insert(app_id, serde_json::Value::Object(entry));
    }
    write_config_map(m)
}

// ---------------- AI 对话持久化（对齐安卓 ai_conversations / ai_messages） ----------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    id: i64,
    title: String,
    model: Option<String>,
    updated_at: i64,
    message_count: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatMessage {
    #[serde(default)]
    id: i64,
    role: String,
    content: String,
    /// 工具活动/证据引用等结构化片段（原样存回，UI 重放用）
    #[serde(default)]
    parts_json: Option<String>,
    #[serde(default)]
    created_at: i64,
}

#[tauri::command]
fn list_conversations() -> Result<Vec<Conversation>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT c.id, c.title, c.model, c.updated_at,
                    (SELECT count(*) FROM ai_messages m WHERE m.conversation_id = c.id)
             FROM ai_conversations c ORDER BY c.updated_at DESC LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Conversation {
                id: r.get(0)?,
                title: r.get(1)?,
                model: r.get(2)?,
                updated_at: r.get(3)?,
                message_count: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[tauri::command]
fn create_conversation(title: Option<String>, model: Option<String>) -> Result<i64, String> {
    let now = chrono::Local::now().timestamp_millis();
    let conn = open_db()?;
    conn.execute(
        "INSERT INTO ai_conversations (title, model, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?3)",
        rusqlite::params![title.unwrap_or_default(), model, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
fn load_messages(conversation_id: i64) -> Result<Vec<ChatMessage>, String> {
    let conn = open_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, role, content, parts_json, created_at FROM ai_messages
             WHERE conversation_id = ?1 ORDER BY id ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([conversation_id], |r| {
            Ok(ChatMessage {
                id: r.get(0)?,
                role: r.get(1)?,
                content: r.get(2)?,
                parts_json: r.get(3)?,
                created_at: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// 整会话覆盖写（对齐安卓 saveChatHistoryByCid：事务内 delete + 批量插入，
/// 避免流式过程中反复增量写导致的半截状态）。
#[tauri::command]
fn save_messages(conversation_id: i64, messages: Vec<ChatMessage>) -> Result<(), String> {
    let now = chrono::Local::now().timestamp_millis();
    let mut conn = open_db()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM ai_messages WHERE conversation_id = ?1", [conversation_id])
        .map_err(|e| e.to_string())?;
    for (i, m) in messages.iter().enumerate() {
        tx.execute(
            "INSERT INTO ai_messages (conversation_id, role, content, parts_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                conversation_id,
                m.role,
                m.content,
                m.parts_json,
                if m.created_at > 0 { m.created_at } else { now + i as i64 }
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    // 首条用户消息截断 30 字当标题（安卓同款；已有标题不覆盖）
    let title: String = tx
        .query_row(
            "SELECT title FROM ai_conversations WHERE id = ?1",
            [conversation_id],
            |r| r.get(0),
        )
        .unwrap_or_default();
    if title.trim().is_empty() {
        if let Some(first) = messages.iter().find(|m| m.role == "user") {
            let auto: String = first.content.chars().take(30).collect();
            tx.execute(
                "UPDATE ai_conversations SET title = ?2 WHERE id = ?1",
                rusqlite::params![conversation_id, auto],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "UPDATE ai_conversations SET updated_at = ?2 WHERE id = ?1",
        rusqlite::params![conversation_id, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// 保存上下文压缩产出的摘要（对齐安卓 compactNow 的落库部分）。
#[tauri::command]
fn save_conversation_summary(
    conversation_id: i64,
    summary: String,
    summary_tokens: i64,
) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "UPDATE ai_conversations
         SET summary = ?2, summary_tokens = ?3, compaction_count = compaction_count + 1,
             updated_at = ?4
         WHERE id = ?1",
        rusqlite::params![
            conversation_id,
            summary,
            summary_tokens,
            chrono::Local::now().timestamp_millis()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn load_conversation_summary(conversation_id: i64) -> Result<Option<String>, String> {
    let conn = open_db()?;
    Ok(conn
        .query_row(
            "SELECT summary FROM ai_conversations WHERE id = ?1",
            [conversation_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .unwrap_or(None))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolCallRow {
    tool_name: String,
    arguments_json: Option<String>,
    result_summary: Option<String>,
    duration_ms: Option<i64>,
}

/// 记录一次工具调用（对齐安卓 ai_tool_call_details）。
#[tauri::command]
fn save_tool_call(conversation_id: i64, call: ToolCallRow) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "INSERT INTO ai_tool_calls
           (conversation_id, tool_name, arguments_json, result_summary, duration_ms, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            conversation_id,
            call.tool_name,
            call.arguments_json,
            call.result_summary,
            call.duration_ms,
            chrono::Local::now().timestamp_millis()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn rename_conversation(conversation_id: i64, title: String) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "UPDATE ai_conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
        rusqlite::params![conversation_id, title, chrono::Local::now().timestamp_millis()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn delete_conversation(conversation_id: i64) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute("DELETE FROM ai_messages WHERE conversation_id = ?1", [conversation_id])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM ai_conversations WHERE id = ?1", [conversation_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------- 收藏（星标 + 备注，备注纳入全文检索） ----------------

#[tauri::command]
fn set_star(id: i64, starred: bool) -> Result<(), String> {
    let conn = open_db()?;
    let n = conn
        .execute(
            "UPDATE screenshots SET starred = ?1 WHERE id = ?2",
            rusqlite::params![starred as i64, id],
        )
        .map_err(|e| e.to_string())?;
    (n == 1).then_some(()).ok_or_else(|| "帧不存在".into())
}

#[tauri::command]
fn set_note(id: i64, note: String) -> Result<(), String> {
    let conn = open_db()?;
    let trimmed = note.trim();
    let value = (!trimmed.is_empty()).then_some(trimmed);
    let n = conn
        .execute(
            "UPDATE screenshots SET note = ?1 WHERE id = ?2",
            rusqlite::params![value, id],
        )
        .map_err(|e| e.to_string())?;
    (n == 1).then_some(()).ok_or_else(|| "帧不存在".into())
}

#[tauri::command]
fn favorite_frames() -> Result<Vec<FrameRow>, String> {
    let conn = open_db()?;
    rows_to_frames(
        &conn,
        &format!(
            "SELECT {FRAME_COLS} FROM screenshots
             WHERE starred = 1 ORDER BY captured_at DESC LIMIT 2000"
        ),
        &[],
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .manage(EngineChild(std::sync::Mutex::new(None)))
        .manage(cli_agent::CliChildren::default())
        .invoke_handler(tauri::generate_handler![
            open_screen_permission,
            screen_permission_granted,
            list_installed_apps,
            app_icon,
            save_capture_rules,
            load_capture_rules,
            engine_settings,
            save_engine_settings,
            data_dir_path,
            open_data_dir,
            engine_status,
            start_engine,
            stop_engine,
            home_stats,
            day_frames,
            search_frames,
            set_star,
            set_note,
            favorite_frames,
            ai_settings,
            save_ai_settings,
            frames_in_range,
            frames_by_ids,
            frame_image_base64,
            plan_segments,
            day_segments,
            save_segment_result,
            mark_segment_failed,
            merge_prev_candidate,
            update_merge_decision,
            set_merge_attempted,
            apply_merge,
            ocr_status,
            app_stats,
            app_days,
            delete_app_frames,
            quality_settings,
            save_quality_settings,
            list_app_settings,
            save_app_settings,
            dynamics_settings,
            save_dynamics_settings,
            storage_stats,
            save_ocr_model,
            ocr_model,
            reset_day_segments,
            delete_segment,
            list_conversations,
            create_conversation,
            load_messages,
            save_messages,
            rename_conversation,
            delete_conversation,
            save_conversation_summary,
            load_conversation_summary,
            save_tool_call,
            cli_agent::detect_cli_agents,
            cli_agent::verify_cli_agent,
            cli_agent::cli_run,
            cli_agent::cli_generate_json,
            cli_agent::cli_cancel
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod plan_tests {
    /// 规划算法的纯逻辑版本（与 plan_segments 主循环同构），
    /// 用于验证跨午夜、覆盖跳跃、整窗相交三种分支不会产出重叠窗口。
    fn plan(
        frames: &[i64],
        existing: &[(i64, i64)],
        duration: i64,
        now: i64,
        day_end: i64,
    ) -> Vec<(i64, i64)> {
        let covering = |t: i64| existing.iter().find(|(s, e)| t >= *s && t < *e).copied();
        let overlaps = |ws: i64, we: i64| existing.iter().find(|(s, e)| *s < we && *e > ws).copied();
        let advance = |cursor: &mut usize, boundary: i64| {
            while *cursor < frames.len() && frames[*cursor] < boundary {
                *cursor += 1;
            }
        };
        let mut out = Vec::new();
        let mut cursor = 0usize;
        while cursor < frames.len() {
            let anchor = frames[cursor];
            if anchor >= day_end {
                break;
            }
            if let Some((_, cov_end)) = covering(anchor) {
                advance(&mut cursor, cov_end);
                continue;
            }
            let (ws, we) = (anchor, anchor + duration);
            if we > now {
                break;
            }
            if let Some((_, ov_end)) = overlaps(ws, we) {
                advance(&mut cursor, ov_end);
                continue;
            }
            out.push((ws, we));
            advance(&mut cursor, we);
        }
        out
    }

    const D: i64 = 300_000; // 5 分钟

    #[test]
    fn windows_never_overlap_each_other_or_existing() {
        let frames: Vec<i64> = (0..40).map(|i| i * 30_000).collect(); // 每 30 秒一帧，共 20 分钟
        let existing = [(600_000, 900_000)]; // 已有窗口占住第 10-15 分钟
        let out = plan(&frames, &existing, D, 3_000_000, 3_000_000);

        // 与已有窗口不相交
        for (s, e) in &out {
            assert!(
                !existing.iter().any(|(es, ee)| es < e && ee > s),
                "新窗 {s}..{e} 与已有窗口相交"
            );
        }
        // 彼此不相交
        for i in 0..out.len() {
            for j in (i + 1)..out.len() {
                let (a, b) = (out[i], out[j]);
                assert!(a.1 <= b.0 || b.1 <= a.0, "窗口 {a:?} 与 {b:?} 相交");
            }
        }
    }

    #[test]
    fn skips_into_existing_window_then_resumes_after_it() {
        // 起点正好落在已有窗口内 → 跳到它结束之后再建
        let frames = [100_000, 650_000, 1_000_000];
        let existing = [(600_000, 900_000)];
        let out = plan(&frames, &existing, D, 5_000_000, 5_000_000);
        assert_eq!(out, vec![(100_000, 400_000), (1_000_000, 1_300_000)]);
    }

    #[test]
    fn drops_window_when_gap_too_short() {
        // 起点没被覆盖，但整窗会撞上已有窗口（空隙不足一个窗口时长）→ 整窗丢弃
        let frames = [500_000, 1_000_000];
        let existing = [(600_000, 900_000)];
        let out = plan(&frames, &existing, D, 5_000_000, 5_000_000);
        assert_eq!(out, vec![(1_000_000, 1_300_000)], "空隙不足时不应产出压住已有窗的窗口");
    }

    #[test]
    fn no_future_window_and_no_start_after_day_end() {
        let now = 1_000_000;
        // 尾窗未走完：不建
        assert!(plan(&[900_000], &[], D, now, 5_000_000).is_empty());
        // 起点超出当天：不建（跨午夜窗口归前一天）
        assert!(plan(&[2_000_000], &[], D, 9_000_000, 1_500_000).is_empty());
    }
}
