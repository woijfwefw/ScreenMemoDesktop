<div align="center">

<img src="logo.png" alt="ScreenMemo Logo" width="120"/>

# ScreenMemoDesktop

本地运行的屏幕记忆工具：定时截取桌面屏幕，通过本地 OCR 建立全文索引，在时间线、搜索和 AI 助手中检索与回顾。

「屏幕无痕，记忆有痕」

[![Electron](https://img.shields.io/badge/Electron-44-47848F?logo=electron)](https://www.electronjs.org/) [![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react)](https://react.dev/) [![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

</div>

> 项目处于开发阶段。功能说明以当前源码为准；安装、屏幕采集和 OCR 效果需在对应 Windows/macOS 设备上验证。

## 功能

- 首次启动引导、屏幕权限引导、亮暗主题和应用品牌界面。
- 主屏定时采集、前台应用与窗口标题记录、应用排除规则、感知哈希去重。
- 全局与按应用设置采集间隔、截图格式和目标大小，支持 WebP、PNG、JPEG。
- PP-OCRv6 本地识别，提供 small、tiny、medium 档位；模型缓存、识别状态和历史帧增量重识别。macOS 在主模型就绪前使用 Vision 兜底。
- 时间线、全文检索、滚动加载、截图出处定位、收藏与备注、按应用浏览和管理。
- AI 动态归纳、时间窗与采样设置、事件合并、用量统计。
- AI 助手、多提供商模型、流式回答与取消、本地记忆检索、CLI、MCP 和技能配置；会话与消息滚动分页加载。
- 存储统计、历史截图压缩与清理、生成图片管理。

截图、OCR 和索引保存在本机。AI 功能按用户配置的提供商发起请求，可能包含选中的截图与文字。

## 架构

```mermaid
flowchart LR
    UI[React + TypeScript] --> Preload[Electron preload]
    Preload --> Main[Electron main]
    Main --> Data[数据 Worker]
    Main --> Engine[独立 Node.js 采集引擎]
    Engine --> Native[Windows Rust / macOS Swift helper]
    Engine --> OCR[OCR Worker · ONNX Runtime]
    Data --> DB[(SQLite + FTS5)]
    Engine --> DB
```

Electron 负责窗口和桌面接口。数据库查询与维护放在数据 Worker 中，采集引擎由独立 Node.js 进程运行，OCR 使用单独的 Worker。录制的开启与停止由设置页的录制开关控制。「关闭 ScreenMemo 时停止录制」默认开启：退出时写入停止控制文件并等待引擎退出（最多约 8 秒，超时不阻塞退出）；关掉这项后，窗口关闭时引擎继续在后台录制。

## 目录

| 路径 | 内容 |
|---|---|
| `app/src` | React 渲染层、页面、AI 调用与桌面接口 |
| `app/desktop/main.ts` | Electron 窗口、IPC、HTTP 和本地媒体入口 |
| `app/desktop/preload.cts` | 渲染层与桌面层之间的接口 |
| `app/desktop/data-worker.ts`、`app/desktop/data` | 数据查询、动态分段、媒体与存储维护 |
| `app/desktop/shared` | SQLite、配置、路径、运行时与原生接口 |
| `app/desktop/engine` | 独立采集、去重、编码、OCR 和入库 |
| `app/native` | Windows Rust 与 macOS Swift helper |
| `app/scripts` | 开发、编译、原生 helper 和发行运行时准备 |
| `docs` | 技术选型与设计规范 |

## 开发与构建

开发需要 Node.js 24.14.0 或更新版本、npm，以及目标平台的原生编译工具：Windows 使用 Rust 工具链（`1.95.0-x86_64-pc-windows-msvc`）和 Visual Studio 2022 Build Tools 的 MSVC 链接器与 Windows SDK；macOS 使用 Xcode Command Line Tools 的 `swiftc` 和 macOS SDK。请在目标操作系统及 CPU 架构上构建。

```bash
cd app
npm ci
npm run dev
```

```bash
npm run typecheck
npm run build
npm run dist
```

`dev` 编译桌面代码和原生 helper，再启动 Vite 与 Electron；`build` 生成前端、桌面代码和原生 helper；`dist` 准备独立 Node.js 运行时后生成安装包，输出到 `app/release/`。

发行包携带 Node.js、sharp 和 ONNX Runtime，用户无需单独安装 Node.js。Windows helper 是原生 exe，不依赖 .NET 或 VC++ 运行库；当前 Electron 44 的 macOS 应用要求 [macOS 13 或更新版本](https://www.electronjs.org/blog/electron-44-0)。首次使用 OCR 时会下载所选模型并校验 SHA-256，保存在数据目录的 `models/`。

开发目录、命令和数据位置详见 [app/README.md](app/README.md)，架构与依赖详见 [技术选型](docs/技术选型.md)，视觉规范见 [设计规范](docs/设计规范.md)。

## 计划

- [ ] 手机端 ZIP 备份导入
- [ ] 系统托盘、开机自启和看门狗
- [ ] 局域网增量同步

桌面端独立运行。[ScreenMemo Android](https://github.com/woijfwefw/ScreenMemo) 的备份导入和局域网同步尚未提供。

## 字体声明

本应用界面标题使用小米公司 [MiSans](https://hyperos.mi.com/font/) 字体（通过官方 npm 包 `misans` 集成）。MiSans 由小米公司提供并保留所有权利，允许免费商用；本项目遵照其许可协议在此进行显著声明，未对字体文件做任何修改。

## License

[AGPL-3.0](LICENSE)（与 ScreenMemo Android 端一致）。字体文件的授权以其各自许可协议为准，不适用 AGPL。
