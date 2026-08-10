//! 前台应用信息（截屏的来源应用标注）。
//! macOS 经 NSWorkspace，无需额外权限；窗口标题需要辅助功能权限，留待后续。

#[cfg(target_os = "macos")]
pub fn frontmost_app() -> Option<String> {
    use objc2_app_kit::NSWorkspace;
    let ws = unsafe { NSWorkspace::sharedWorkspace() };
    let app = ws.frontmostApplication()?;
    let bundle_id = app.bundleIdentifier().map(|s| s.to_string());
    let name = app.localizedName().map(|s| s.to_string());
    bundle_id.or(name)
}

#[cfg(not(target_os = "macos"))]
pub fn frontmost_app() -> Option<String> {
    None
}
