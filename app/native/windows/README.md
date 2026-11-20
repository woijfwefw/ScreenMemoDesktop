# screenmemo-native.exe（Windows 原生助手，Rust）

录制引擎和 Electron 主进程通过它截屏、取前台应用、列已装应用和图标、显示录制图标（托盘）。
协议、进程模型和模块归属见 `src/main.rs` 顶部；请求解析与错误文案见 `src/protocol.rs`。
它替换 `ScreenMemoNative.cs`（C# 版，接入构建脚本后删除），行为逐项相同：协议、错误文案、截图像素、appId、图标、托盘身份。

## 构建

```
cd app/native/windows
cargo build --release --locked --target x86_64-pc-windows-msvc
cargo test --locked --target x86_64-pc-windows-msvc
```

- 必须以本目录为工作目录：`rust-toolchain.toml`（工具链）和 `.cargo/config.toml`（crt-static、target 目录）都按工作目录查找。
- 产物：`app/native/target/x86_64-pc-windows-msvc/release/screenmemo-native.exe`。target 目录在 `native/windows` 之外，
  因为 `build-desktop.mjs` 的引擎构建标识会递归哈希 `native/windows` 下的所有文件。
- 产物只依赖系统 DLL（kernel32、user32、gdi32、shell32、oleaut32 等；C 运行时静态链接，不需要 VCRUNTIME140.dll）。
- 版本资源（FileDescription / ProductName = ScreenMemo，OriginalFilename / InternalName = screenmemo-native.exe）、exe 图标
  （`app/build/icon.ico`）和清单由 `build.rs` 用 `screenmemo-native.rc` 编进 exe。
- 提交前运行 `cargo fmt`；`Cargo.lock` 要提交。

## 开发者要装什么

- Rust：`rustup toolchain install 1.95.0-x86_64-pc-windows-msvc`（`rust-toolchain.toml` 钉住这个版本，含主机三元组）。
- Visual Studio 2022 Build Tools（或 Community）的「使用 C++ 的桌面开发」：MSVC 链接器 `link.exe` 和 Windows 10/11 SDK（`rc.exe`）。
  `rc.exe` 不需要在 PATH 里，embed-resource 按注册表找。
- 首次构建要能访问 crates.io（或事先 `cargo fetch`）；之后可以 `--offline`。

## 为什么是 MSVC 而不是 GNU 目标

- MSVC 是 Windows 上 Rust 的标准目标，版本资源走 Windows SDK 的 `rc.exe`，不需要另装 MinGW 的 `windres`（rustup 的 gnu 工具链不带它）。
- `+crt-static` 后产物和 gnu 版一样只依赖系统 DLL；原型实测两者性能相同。
