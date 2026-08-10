//! 前台应用信息（截屏的来源应用标注）。
//!
//! 关键坑（xcap 源码同样绕过它）：`NSWorkspace.frontmostApplication` 在无事件循环的
//! 后台进程里返回的是**进程启动那一刻**的前台应用——常驻引擎会把所有帧都归到
//! 启动时的应用（loginwindow / 壳进程）名下。已废弃的 `activeApplication()`
//! 反而是实时字典，这里以它为准，pid → NSRunningApplication 拿 bundle id。

#[cfg(target_os = "macos")]
pub fn frontmost_app() -> Option<String> {
    use objc2_app_kit::{NSRunningApplication, NSWorkspace};
    use objc2_foundation::{NSNumber, NSString};

    let ws = NSWorkspace::sharedWorkspace();

    // 实时前台应用（deprecated 但行为正确；见模块注释）
    #[allow(deprecated)]
    let active = ws.activeApplication();
    if let Some(dict) = active {
        let pid = dict
            .valueForKey(&NSString::from_str("NSApplicationProcessIdentifier"))
            .and_then(|v| v.downcast::<NSNumber>().ok())
            .map(|n| n.intValue());
        if let Some(pid) = pid {
            if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
                if let Some(id) = app.bundleIdentifier().map(|s| s.to_string()) {
                    return Some(id);
                }
                if let Some(name) = app.localizedName().map(|s| s.to_string()) {
                    return Some(name);
                }
            }
        }
        // pid 路径失败时退回字典自带的名称字段
        if let Some(name) = dict
            .valueForKey(&NSString::from_str("NSApplicationBundleIdentifier"))
            .and_then(|v| v.downcast::<NSString>().ok())
            .map(|s| s.to_string())
        {
            return Some(name);
        }
    }

    // 兜底：旧路径（至少不空着）
    let app = ws.frontmostApplication()?;
    app.bundleIdentifier()
        .map(|s| s.to_string())
        .or_else(|| app.localizedName().map(|s| s.to_string()))
}

#[cfg(not(target_os = "macos"))]
pub fn frontmost_app() -> Option<String> {
    None
}
