<div align="center">

<img src="logo.png" alt="ScreenMemo Logo" width="120"/>

# ScreenMemoDesktop

ScreenMemo 的独立桌面端（Windows / macOS）：本地运行的屏幕记忆工具——自动截取桌面屏幕，本地 OCR 建立可检索索引；同时可导入 [ScreenMemo Android](https://github.com/woijfwefw/ScreenMemo) 的数据，在大屏上统一管理与回顾两端记录。

「屏幕无痕，记忆有痕」

[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?logo=rust)](https://www.rust-lang.org) [![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri)](https://v2.tauri.app) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react)](https://react.dev) [![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

</div>

> ⚠️ 早期开发中：引导页、主题系统与工程骨架已完成，常驻采集引擎与手机数据导入正在开发。

## 架构

```
┌─────────────────────┐     localhost HTTP/IPC      ┌──────────────────────┐
│ memo-engine（纯 Rust）│ ◄─────────────────────────► │ app（Tauri 2 壳）      │
│ · 定时截屏            │                             │ · Web 前端(React+TS)  │
│ · 帧去重 (pHash)      │                             │ · 时间线 / 搜索 / 回顾  │
│ · OCR → FTS5 索引    │                             │ · 手机数据导入         │
│ · SQLite 单库         │                             │ （关闭不影响录制）      │
│ · 托盘 / 自启 / 看门狗 │                             └──────────────────────┘
└─────────────────────┘
```

引擎与 UI 进程分离（screenpipe 模式）：7×24 常驻的只有无 GUI 的 Rust 引擎，UI 崩溃或退出不丢录制。

## 目录

| 路径 | 说明 |
|---|---|
| `crates/memo-core` | 共享核心库：数据模型、SQLite/FTS5 存储层、采集与 OCR 抽象 |
| `crates/memo-engine` | 常驻采集引擎（无 GUI 二进制） |
| `app` | Tauri 2 壳 + React/TypeScript 前端（含首次启动引导） |
| `docs` | 技术选型、设计规范与架构决策记录 |

## 开发

```bash
# Rust workspace 检查/测试
cargo check --workspace
cargo test --workspace

# 桌面壳开发（前端热重载）
cd app && npm install && npm run tauri dev

# 引擎单独运行
cargo run -p memo-engine
```

## 关键技术决策

选型调研全文见 [docs/技术选型.md](docs/技术选型.md)，视觉规范见 [docs/设计规范.md](docs/设计规范.md)。要点：

- **框架**：Tauri 2 + Rust 引擎进程分离；同类产品 screenpipe、Cap 的已验证路线
- **采集**：macOS ScreenCaptureKit / Windows Graphics Capture
- **OCR**：RapidOCR（PP-OCRv5, ONNX）为主，中文最优且双平台一致；系统引擎（Vision / Windows.Media.Ocr）作低功耗备选
- **存储**：单库 SQLite + FTS5（external-content），截图走文件系统，库中只存路径与哈希
- **配色**：与 Android 端一致的 Claude 系（珊瑚橙 `#D97757` + 奶油底），亮暗双模式，token 与 `app_theme.dart` 逐值对齐
- **手机互通**：阶段一导入 Android 端备份包（按 `device_id` 分区合并，无冲突）；阶段二局域网增量同步（LocalSend 式传输层，缩略图优先）

## 路线图

- [x] 技术选型调研（32 套配色比选、7 个同类项目拆解存档于 docs/）
- [x] Rust workspace 骨架（SQLite + FTS5 中文检索已带测试）
- [x] 首次启动引导（胶片时间线贯穿五步：隐私 / 搜索演示 / 权限 / 起点）
- [x] 应用图标与品牌视觉（logo 母题：内容条 / 像素星 / 时间刻度尺）
- [x] macOS 采集链路：定时截屏 → pHash 去重 → PP-OCRv5 OCR → 入库（引擎独立进程，UI 可启停）
- [x] OCR 换代：PP-OCRv6 small ONNX 进程内推理（oar-ocr/ort；矩阵实验证明 v6 修复 v5 全系的 UI 小字掉字，单帧 6.5s，轻量档 v6 tiny 1.6s；Vision 降级为就绪前兜底，旧帧自动增量重识别）
- [x] 截图默认 WebP（未开目标大小=无损原图，体积约 PNG 一半；目标大小=WebP 质量二分）
- [x] 前台应用检测修复（activeApplication 实时字典替代 frontmostApplication 的启动时快照）
- [x] 动态设置（时间窗长度/采样间隔可调 + 自动归纳开关，应用开着即自动补全当天事件卡片）
- [x] 时间线与搜索主界面（侧边栏网格档案、⌘K 全文检索、滚动增量加载）
- [x] 收藏（星标 + 备注，备注纳入全文检索）
- [x] 动态（AI 看图归纳事件卡片：5 分钟窗口 / 20 秒采样 / 三小节总结，对齐安卓端约定）
- [x] AI 助手（Vercel AI SDK 多提供商，工具循环检索本地记忆，回答带截图出处；填 key 自动拉取模型列表）
- [x] 截图质量（全局目标大小/格式/质量，质量二分压缩对齐安卓端算法）
- [x] 按应用自定义（use_custom 总闸 + 逐字段回退：间隔/目标大小/格式，对齐安卓端语义）
- [x] 应用页（按应用统计列表 → 单应用图库按天分组，含按应用设置与删除）
- [ ] 手机端 ZIP 备份导入
- [ ] 系统托盘常驻 / 开机自启 / 看门狗
- [ ] Windows 采集链路（Windows Graphics Capture + Windows OCR）
- [ ] 局域网增量同步

## 与 Android 端的关系

桌面端是**独立产品**：不依赖手机端也完整可用；两端数据模型对齐（`device_id` 分区、追加写入），互通时按设备取并集合并、无冲突。

## 字体声明

本应用界面标题使用小米公司 [MiSans](https://hyperos.mi.com/font/) 字体（通过官方 npm 包 `misans` 集成）。MiSans 由小米公司提供并保留所有权利，允许免费商用；本项目遵照其许可协议在此进行显著声明，未对字体文件做任何修改。

## License

[AGPL-3.0](LICENSE)（与 ScreenMemo Android 端一致）。字体文件的授权以其各自许可协议为准，不适用 AGPL。
