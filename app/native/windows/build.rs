// 把 screenmemo-native.rc（版本资源、exe 图标、清单）编进 exe。
// MSVC 目标用 Windows SDK 的 rc.exe（embed-resource 按注册表 / vswhom 自己找，不需要在 PATH 里）。
fn main() {
    println!("cargo:rerun-if-changed=screenmemo-native.rc");
    println!("cargo:rerun-if-changed=screenmemo-native.manifest");
    // .rc 引用的图标：embed-resource 只盯 .rc 本身
    println!("cargo:rerun-if-changed=../../build/icon.ico");
    embed_resource::compile("screenmemo-native.rc", embed_resource::NONE)
        .manifest_required()
        .expect("compiling the Win32 resources (screenmemo-native.rc) failed: is the Windows SDK (rc.exe) installed?");
}
