# ScreenMemo 桌面应用

Electron + TypeScript + React 桌面应用，包含独立 Node.js 采集引擎、本地 SQLite/FTS5 存储和 PP-OCRv6 识别。

## 环境

- Node.js 24.14.0 或更新版本，以及 npm。
- Windows：Rust 工具链 `1.95.0-x86_64-pc-windows-msvc`（[rustup](https://rustup.rs) 安装后执行 `rustup toolchain install 1.95.0-x86_64-pc-windows-msvc`），以及 Visual Studio 2022 Build Tools（或 Community）的「使用 C++ 的桌面开发」工作负载（MSVC 链接器 `link.exe` 和 Windows 10/11 SDK 的 `rc.exe`）。首次构建需要访问 crates.io；详见 `native/windows/README.md`。
- macOS：Xcode Command Line Tools，提供 `xcrun`、`swiftc` 和 macOS SDK。Electron 44 应用要求 [macOS 13+](https://www.electronjs.org/blog/electron-44-0)。
- 发行准备需要可用的 `tar`，用于解压官方 Node.js 运行时。

在目标 Windows/macOS 及 CPU 架构环境安装依赖、编译和打包，确保原生 helper、sharp 与 ONNX Runtime 的平台一致。

## 命令

在本目录执行：

```bash
npm ci
npm run dev
```

| 命令 | 用途 |
|---|---|
| `npm run dev` | 编译桌面 TypeScript 与原生 helper，启动 Vite 和 Electron；前端支持热更新 |
| `npm run typecheck` | 检查渲染层和桌面层的 TypeScript 类型 |
| `npm run build` | 编译渲染层、桌面层和当前平台原生 helper |
| `npm run dist` | 构建应用、准备独立引擎运行时，并使用 electron-builder 生成安装包 |

桌面层或原生 helper 修改后，重新运行 `npm run dev`。

## 目录与产物

| 路径 | 内容 |
|---|---|
| `src/` | React 页面、AI 功能、`platform.ts` 桌面入口与流式 HTTP 适配 |
| `desktop/main.ts` | 薄入口：带 `--background`（登录项）时走 `desktop/login-launch.ts` 只拉起录制引擎，否则加载完整应用 |
| `desktop/app-main.ts` | Electron 主进程、窗口和桌面命令 |
| `desktop/preload.cts` | `contextBridge` 接口 |
| `desktop/data-worker.ts`、`desktop/data/` | 数据查询、动态分段、图片与历史维护 |
| `desktop/shared/` | 共享配置、数据库、原生桥接、路径和运行时 |
| `desktop/engine/` | 采集引擎与 OCR Worker |
| `desktop/browser/`、`browser-extension/` | 可选浏览器扩展（MV3）与它的 Native Messaging 宿主，见 `docs/浏览器扩展.md` |
| `native/windows/`、`native/macos/` | 平台 helper 源码 |
| `scripts/` | 开发、编译与运行时准备脚本 |
| `electron-builder.json` | 安装包配置 |
| `dist/`、`dist-desktop/` | 渲染层和桌面层编译产物 |
| `native/bin/` | 当前平台的 `screenmemo-native[.exe]` |
| `native/target/` | Windows helper 的 cargo 编译目录（`native/windows` 的 `.cargo/config.toml` 指过来，不进 git） |
| `runtime-cache/` | 官方 Node.js 归档及校验文件缓存 |
| `runtime-stage/engine/` | 发行用 Node.js、引擎代码与原生 npm 依赖 |
| `release/` | 安装包输出 |

发行包将 Node.js 24.14.0 和引擎放入 `resources/engine/`，将 helper 放入 `resources/native/`。Node.js 归档按官方下载的 SHA-256 清单校验；sharp、ONNX Runtime 及其生产依赖随包提供。Windows helper 是 Rust 编译的原生 exe（C 运行时静态链接，只依赖系统 DLL），macOS helper 调用系统框架。

## 数据与模型

默认数据目录：

| 平台 | 路径 |
|---|---|
| Windows | `%APPDATA%/ScreenMemoDesktop/` |
| macOS | `~/Library/Application Support/ScreenMemoDesktop/` |

目录包含 `screenmemo.db`、`config.json`、截图文件、`models/` 模型缓存，以及引擎日志和状态文件。开发时可用 `SCREENMEMO_DATA_DIR` 指定独立的数据目录。

OCR 默认使用 PP-OCRv6 small。设置中的轻量档对应 tiny，medium 为可选档位。模型首次使用时从 ModelScope 下载，校验大小和 SHA-256 后写入缓存；已有有效缓存可继续用于本地识别。模型就绪前，macOS 使用系统 Vision OCR 兜底。

采集引擎为独立 Node.js 进程，关闭界面不会发送停止请求。需要停止采集时，在设置页关闭录制。

## 功能状态

时间线、搜索、收藏与备注、应用规则、截图编码、OCR、动态归纳、AI 助手、CLI、MCP、技能、会话与消息分页、历史维护已有源码实现。系统托盘、开机自启、看门狗、手机 ZIP 导入和局域网同步仍在计划中。

目标平台的编译结果、安装与实机行为分别验证；类型检查通过不能替代屏幕采集、OCR 或 AI 请求的实际结果。
