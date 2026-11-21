// 把 screenmemo-native.rc（版本资源、exe 图标、清单）编进 exe。
// MSVC 目标用 Windows SDK 的 rc.exe（embed-resource 按注册表 / vswhom 自己找，不需要在 PATH 里）。
fn main() {
    println!("cargo:rerun-if-changed=screenmemo-native.rc");
    println!("cargo:rerun-if-changed=screenmemo-native.manifest");
    // .rc 引用的图标：embed-resource 只盯 .rc 本身
    println!("cargo:rerun-if-changed=../../build/icon.ico");
    require_static_crt();
    embed_resource::compile("screenmemo-native.rc", embed_resource::NONE)
        .manifest_required()
        .expect("compiling the Win32 resources (screenmemo-native.rc) failed: is the Windows SDK (rc.exe) installed?");
}

/// 产物必须静态链接 C 运行时（.cargo/config.toml 的 `target.x86_64-pc-windows-msvc.rustflags`），否则会依赖 VCRUNTIME140.dll，
/// 没装 VC++ 运行库的用户机器上助手起不来（截屏、前台应用、录制图标全没了），而开发机装了 VS，看不出来。
/// 环境里有 RUSTFLAGS / CARGO_ENCODED_RUSTFLAGS 时 cargo 整个不用 config 里的 rustflags；不在本目录运行 cargo
/// （--manifest-path）时 config 根本不生效。两种情况都在这里拦下，而不是悄悄编出一个动态链接的 exe。
fn require_static_crt() {
    println!("cargo:rerun-if-env-changed=RUSTFLAGS");
    println!("cargo:rerun-if-env-changed=CARGO_ENCODED_RUSTFLAGS");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    let features = std::env::var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
    if !features.split(',').any(|feature| feature == "crt-static") {
        panic!(
            "screenmemo-native must link the C runtime statically (-C target-feature=+crt-static from .cargo/config.toml), \
             but it is off for this build. Either RUSTFLAGS / CARGO_ENCODED_RUSTFLAGS is set in the environment (it replaces \
             the config's rustflags: unset it, or add -C target-feature=+crt-static to it), or cargo is not running with \
             app/native/windows as its working directory (--manifest-path does not load .cargo/config.toml). \
             app/scripts/build-native.mjs takes care of both."
        );
    }
}
