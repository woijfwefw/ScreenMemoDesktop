# screenmemo-native.exe（Windows 原生助手，Rust）

录制引擎和 Electron 主进程通过它截屏、取前台应用、列已装应用和图标、显示录制图标（托盘）。
协议、进程模型和模块归属见 `src/main.rs` 顶部；请求解析与错误文案见 `src/protocol.rs`。
它替换了以前的 C# 版（ScreenMemoNative.cs，.NET Framework + WinForms），行为逐项相同：协议、错误文案（.NET 的英文原文）、
截图像素、appId、图标、托盘身份（exe 名、版本资源、托盘图标 uID 1）。不要「顺手修好」C# 的怪癖：appId 是数据库里的持久键，
托盘图标在系统里按 (exe 路径, uID) 认条目。源码注释里引用的 `ScreenMemoNative.cs`（以及其中的方法名）指 C# 版，
在 git 历史里（提交 d1efc52 及之前的 `app/native/windows/ScreenMemoNative.cs`）。

## capture 的 raw 模式

录制引擎截图时带 `args.raw = {"path": <数据目录>\tmp\capture\frame.raw}`：助手不编 PNG，把像素（RGBA、自顶向下、alpha 255、
行间无填充）写进这个文件（新建或覆盖），只回 `{"format":"rgba","path","width","height","stride","ppmX","ppmY"}`。不带 raw 时行为与
C# 完全相同（PNG base64）。引擎读完立即删掉文件：文件一直留着每帧覆盖的话，延迟写回会把几乎每一帧写到物理盘上
（FILE_ATTRIBUTE_TEMPORARY 挡不住）。路径校验、写文件的方式（FILE_ATTRIBUTE_TEMPORARY、不跟随重解析点）和临时文件 vs 共享内存的
取舍见 `src/capture.rs` 顶部；引擎这边见 `app/desktop/engine/raw-capture.ts`、`frame.ts`。

## 构建

平时不用手动跑：`npm run dev` / `npm run build` 经 `app/scripts/build-native.mjs` 调
`cargo build --release --locked --target x86_64-pc-windows-msvc`（工作目录是本目录，`CARGO_TARGET_DIR` 指到 `app/native/target`），
产物有变化才放到 `app/native/bin/screenmemo-native.exe`（先写临时名再换上去；正被后台录制占用时把旧文件改名挪开）。
没有改动时 cargo 只做一次新鲜度检查，不到一秒。

手动：

```
cd app/native/windows
cargo build --release --locked --target x86_64-pc-windows-msvc
cargo test --release --locked --target x86_64-pc-windows-msvc
```

- 必须以本目录为工作目录：`rust-toolchain.toml`（工具链）和 `.cargo/config.toml`（crt-static、target 目录）都按工作目录查找。
  从别处用 `--manifest-path` 跑时两者都不生效：用的是机器的默认工具链，产物落到本目录的 `target/`（已在 `.gitignore` 里），
  而且没有 crt-static（MSVC 目标下 `build.rs` 会报错拦下）。`cargo -C <目录>` 目前还要 nightly，也不能让 rustup 换工具链，别用。
- 环境里有 `RUSTFLAGS` / `CARGO_ENCODED_RUSTFLAGS` 时 cargo 整个不用 `.cargo/config.toml` 的 rustflags（crt-static 就没了），
  `build.rs` 同样报错拦下；`build-native.mjs` 调 cargo 时不传这两个变量（会打一行提示）。
- 产物：`app/native/target/x86_64-pc-windows-msvc/release/screenmemo-native.exe`。target 目录在 `native/windows` 之外，
  因为 `build-desktop.mjs` 的引擎构建标识会哈希 `native/windows` 下决定产物的文件（Cargo.toml / Cargo.lock / build.rs /
  .rc / .manifest / rust-toolchain.toml / .cargo/config.toml / src/**）。
- 产物只依赖系统 DLL（kernel32、user32、gdi32、shell32、oleaut32、gdiplus 等；C 运行时静态链接，不需要 VCRUNTIME140.dll）。
- 版本资源（FileDescription / ProductName = ScreenMemo，OriginalFilename / InternalName = screenmemo-native.exe）、exe 图标
  （`app/build/icon.ico`，录制图标的底图也是它，`src/icon.rs` 用 `include_bytes!` 引用）和清单由 `build.rs` 用 `screenmemo-native.rc` 编进 exe。
- 提交前运行 `cargo fmt`；`Cargo.lock` 要提交。

## 测试

- `cargo test`：纯函数（协议解析与错误文案、appId / 小写 / 排序规则、NotifyIconSettings 的路径展开与认条目、IsPromoted 的写入规则、
  开机通知的重试节奏……）和产物的集成测试（`tests/identity.rs` 版本资源与 GUI 子系统、`tests/stdio.rs` 管道收发）。
  `app/scripts/build-native.test.ts`（vitest）会跑一遍 `cargo test --release`，没装 cargo 时那条测试失败并说明要装什么。
- `tests/tray.rs` 是默认忽略的真机测试，会在通知区域真的显示录制图标约 1 秒：
  `cargo test --release --locked --target x86_64-pc-windows-msvc --test tray -- --ignored`。
  Explorer 会给测试 exe 的路径记一条 NotifyIconSettings 条目（UID 1），不影响正式安装的条目。
- 各模块里 `#[ignore]` 的 `parity_*` 测试是和 C# 基线的全量对照，要先用 C# 生成数据（做法见各测试的注释）。

## 开发者要装什么

- Rust：[rustup](https://rustup.rs)，然后 `rustup toolchain install 1.95.0-x86_64-pc-windows-msvc`（`rust-toolchain.toml` 钉住这个版本，含主机三元组）。
- Visual Studio 2022 Build Tools（或 Community）的「使用 C++ 的桌面开发」：MSVC 链接器 `link.exe` 和 Windows 10/11 SDK（`rc.exe`）。
  `rc.exe` 不需要在 PATH 里，embed-resource 按注册表找。
- 首次构建要能访问 crates.io（或事先 `cargo fetch`）；之后可以 `--offline`。
- cargo 不在 PATH 里时，`build-native.mjs` 也会找 `%CARGO_HOME%\bin` / `%USERPROFILE%\.cargo\bin`，或者用环境变量 `CARGO` 指定。

## 为什么是 MSVC 而不是 GNU 目标

- MSVC 是 Windows 上 Rust 的标准目标，版本资源走 Windows SDK 的 `rc.exe`，不需要另装 MinGW 的 `windres`（rustup 的 gnu 工具链不带它）。
- `+crt-static` 后产物和 gnu 版一样只依赖系统 DLL；原型实测两者性能相同。
