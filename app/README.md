# ScreenMemo 桌面应用（开发者说明）

Electron + TypeScript + React 桌面应用，包含独立 Node.js 采集引擎、本地 SQLite/FTS5 存储和 PP-OCRv6 识别。面向用户的介绍见仓库根目录的 [README](../README.md)；架构与依赖的取舍见 [技术选型](../docs/技术选型.md)，视觉规范见 [设计规范](../docs/设计规范.md)，浏览器扩展见 [浏览器扩展](../docs/浏览器扩展.md)。

> 项目处于开发阶段。功能说明以当前源码为准；安装、屏幕采集和 OCR 效果需在对应 Windows/macOS 设备上验证。

## 功能（源码实现）

- 首次启动引导、屏幕权限引导、登录时后台录制的选择、亮暗主题和应用品牌界面。
- 主屏定时采集、前台应用与窗口标题记录、应用排除规则、感知哈希去重。
- 全局与按应用设置采集间隔、截图格式和目标大小，支持 WebP、PNG、JPEG。
- PP-OCRv6 本地识别，提供 small、tiny、medium 档位；模型缓存、识别状态和历史帧增量重识别。macOS 在主模型就绪前使用 Vision 兜底。
- 时间线、全文检索、滚动加载、截图出处定位、收藏与备注、按应用浏览和管理。
- AI 动态归纳、时间窗与采样设置、事件合并、用量统计。
- AI 助手、多提供商模型、流式回答与取消、本地记忆检索、CLI、MCP 和技能配置；会话与消息滚动分页加载。
- 存储统计、历史截图压缩与清理、生成图片管理。
- 登录时后台录制（登录项只拉起录制引擎、不开窗口）与录制图标（Windows 通知区域 / macOS 菜单栏）。
- 可选浏览器扩展（MV3）：网页对齐、按网站排除、跳过无痕窗口。

截图、OCR 和索引保存在本机。AI 功能按用户配置的提供商发起请求，可能包含选中的截图与文字。

## 架构

```mermaid
flowchart LR
    UI[React + TypeScript] --> Preload[Electron preload]
    Preload --> Main[Electron main]
    Main --> Data[数据 Worker]
    Main --> Engine[独立 Node.js 采集引擎]
    Engine --> Native[Windows Rust / macOS Swift helper]
    Engine --> OCR[OCR 子进程 · ONNX Runtime]
    Data --> DB[(SQLite + FTS5)]
    Engine --> DB
```

Electron 负责窗口和桌面接口。数据库查询与维护放在数据 Worker 中，采集引擎由独立 Node.js 进程运行，OCR 在引擎拉起的单独子进程里执行（有待识别的帧才启动，空闲约 2 分钟后退出）。录制的开启与停止由设置页的录制开关控制，录制期间引擎通过原生 helper 显示录制图标，菜单里可以停止录制或打开 ScreenMemo。

「关闭 ScreenMemo 时停止录制」（`config.json` 的 `stop_on_quit`）缺省开启：退出时写入停止控制文件并等待引擎退出（最多约 8 秒，超时不阻塞退出）；关掉这项后，窗口关闭时引擎继续在后台录制。在引导或设置里打开「登录时后台录制」（`open_at_login`）会同时把这一项改成关闭。

登录项以 `--background` 启动应用时，`desktop/main.ts` 分流到 `desktop/login-launch.ts`：只按设置拉起录制引擎然后退出，不建窗口、不拿单实例锁；由登录拉起的引擎会把 OCR 推迟约 90 秒再启动。

## 环境

- Node.js 24.14.0 或更新版本，以及 npm。
- Windows：Rust 工具链 `1.95.0-x86_64-pc-windows-msvc`（[rustup](https://rustup.rs) 安装后执行 `rustup toolchain install 1.95.0-x86_64-pc-windows-msvc`），以及 Visual Studio 2022 Build Tools（或 Community）的「使用 C++ 的桌面开发」工作负载（MSVC 链接器 `link.exe` 和 Windows 10/11 SDK 的 `rc.exe`）。首次构建需要访问 crates.io；详见 `native/windows/README.md`。
- macOS：Xcode Command Line Tools，提供 `xcrun`、`swiftc` 和 macOS SDK。Electron 44 应用要求 [macOS 13+](https://www.electronjs.org/blog/electron-44-0)（`electron-builder.json` 的 `mac.minimumSystemVersion` 为 `13.0`）。
- 发行准备需要可用的 `tar`，用于解压官方 Node.js 运行时。

在目标 Windows/macOS 及 CPU 架构环境安装依赖、编译和打包，确保原生 helper、sharp 与 ONNX Runtime 的平台一致。Windows helper 目前只按 `x86_64-pc-windows-msvc` 构建。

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
| `npm test` | 运行 vitest 单元与集成测试 |
| `npm run build` | 编译渲染层、桌面层和当前平台原生 helper |
| `npm run dist` | 构建应用、准备独立引擎运行时，并使用 electron-builder 生成安装包，输出到 `release/` |

桌面层或原生 helper 修改后，重新运行 `npm run dev`。

发行包携带 Node.js、sharp 和 ONNX Runtime，用户无需单独安装 Node.js。Windows 安装包是按当前用户安装的 NSIS 一键安装（`perMachine: false`，不需要管理员权限），macOS 为 dmg。

## 目录与产物

| 路径 | 内容 |
|---|---|
| `src/` | React 页面、AI 功能、`platform.ts` 桌面入口与流式 HTTP 适配 |
| `desktop/main.ts` | 薄入口：带 `--background`（登录项）时走 `desktop/login-launch.ts` 只拉起录制引擎，否则加载完整应用 |
| `desktop/app-main.ts` | Electron 主进程、窗口、IPC、HTTP 和本地媒体入口 |
| `desktop/preload.cts` | `contextBridge` 接口：渲染层与桌面层之间的接口 |
| `desktop/data-worker.ts`、`desktop/data/` | 数据查询、动态分段、图片与历史维护 |
| `desktop/shared/` | 共享配置、SQLite、原生桥接、路径和运行时 |
| `desktop/engine/` | 采集引擎（采集、去重、编码、入库）与 OCR 子进程 |
| `desktop/browser/`、`browser-extension/` | 可选浏览器扩展（MV3）与它的 Native Messaging 宿主，见 `docs/浏览器扩展.md` |
| `native/windows/`、`native/macos/` | 平台 helper 源码（Windows Rust、macOS Swift） |
| `scripts/` | 开发、编译、原生 helper 与发行运行时准备脚本 |
| `electron-builder.json`、`build/` | 安装包配置、图标与 NSIS 自定义脚本 |
| `dist/`、`dist-desktop/` | 渲染层和桌面层编译产物 |
| `native/bin/` | 当前平台的 `screenmemo-native[.exe]` |
| `native/target/` | Windows helper 的 cargo 编译目录（`native/windows` 的 `.cargo/config.toml` 指过来，不进 git） |
| `runtime-cache/` | 官方 Node.js 归档及校验文件缓存 |
| `runtime-stage/engine/` | 发行用 Node.js、引擎代码与原生 npm 依赖 |
| `release/` | 安装包输出 |
| `../docs/` | 技术选型、设计规范与浏览器扩展设计 |

发行包将 Node.js 24.14.0 和引擎放入 `resources/engine/`，将 helper 放入 `resources/native/`。Node.js 归档按官方下载的 SHA-256 清单校验；sharp、ONNX Runtime 及其生产依赖随包提供。Windows helper 是 Rust 编译的原生 exe（C 运行时静态链接，只依赖系统 DLL，不依赖 .NET 或 VC++ 运行库），macOS helper 调用系统框架。

## 数据与模型

默认数据目录：

| 平台 | 路径 |
|---|---|
| Windows | `%APPDATA%/ScreenMemoDesktop/` |
| macOS | `~/Library/Application Support/ScreenMemoDesktop/` |

目录包含 `screenmemo.db`、`config.json`、截图文件、`models/` 模型缓存，以及引擎日志和状态文件。开发时可用 `SCREENMEMO_DATA_DIR` 指定独立的数据目录。卸载程序不删除数据目录。

OCR 默认使用 PP-OCRv6 small。设置中的轻量档对应 tiny，medium 为可选档位。模型首次使用时从 ModelScope 下载，校验大小和 SHA-256 后写入缓存；已有有效缓存可继续用于本地识别。模型就绪前，macOS 使用系统 Vision OCR 兜底。

采集引擎为独立 Node.js 进程，以 detached 方式启动，界面崩溃不会中断采集。正常关闭窗口时是否停止采集由「关闭 ScreenMemo 时停止录制」决定（见上文「架构」）；随时可以在设置页或录制图标菜单里停止录制。

## Claude Code / Codex 命令行模型的工具桥

选 Claude Code CLI 或 Codex CLI 作为对话模型时，它们调用的是和 API 模型同一套 ScreenMemo 工具与守卫（`desktop/cli-bridge/`、`desktop/cli.ts`、`src/ai/cliTools.ts`）：

- 每一轮对话，ScreenMemo 会给 CLI 启动一个只在本机使用的 MCP（stdio）桥（`server.js`）；工具调用经这一轮专用的命名管道（Windows）/ Unix socket（POSIX）回到主进程，再转给渲染进程执行，带一次性令牌认证。
- 工具名前缀：Claude Code 为 `mcp__screenmemo__`；Codex 为 `mcp__screenmemo_local__`（用户的 Codex 配置里已有同名服务时会改用 `screenmemo_local_2` 等）。
- 每轮最多 40 次工具调用（`CLI_MAX_CALLS`）；修改 MCP 设置的工具和子代理不提供给 CLI（`CLI_NEVER_TOOLS`）。
- Claude Code 以 `--strict-mcp-config` 运行，只加载这一轮的 ScreenMemo 工具，内置工具关闭（附图时只保留 Read 用来读图）。
- 模型列表：Codex 读它自己的 `models_cache.json`，过期或缺失时问一次 app-server 的 `model/list`；Claude Code 用 stream-json 控制协议的 initialize。都不发用户消息、不调用模型。

## 功能状态

时间线、搜索、收藏与备注、应用规则、截图编码、OCR、动态归纳、AI 助手、CLI、MCP、技能、会话与消息分页、历史维护、登录时后台录制和录制图标已有源码实现。看门狗（引擎意外退出后自动恢复）、手机 ZIP 导入和局域网同步仍在计划中；浏览器扩展还没有上架商店。

目标平台的编译结果、安装与实机行为分别验证；类型检查通过不能替代屏幕采集、OCR 或 AI 请求的实际结果。
