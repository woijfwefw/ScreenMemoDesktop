<div align="center">

<img src="logo.png" alt="ScreenMemo Logo" width="120"/>

# ScreenMemo 桌面版

本地运行的智能截屏备忘与检索工具：自动记录电脑屏幕，通过 OCR 与 AI 助手让内容可检索、可回顾。

「屏幕无痕，记忆有痕」

[![Electron](https://img.shields.io/badge/Electron-44-47848F?logo=electron&logoColor=white)](https://www.electronjs.org) [![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![Windows](https://img.shields.io/badge/Windows-x64-0078D4)](https://www.microsoft.com/windows) [![macOS](https://img.shields.io/badge/macOS-13+-000000?logo=apple)](https://www.apple.com/macos) [![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE) <!-- 仓库公开并发布第一个版本后恢复下载徽章：[<img src="https://gh-down-badges.linkof.link/woijfwefw/ScreenMemoDesktop" alt="Downloads" />](https://github.com/woijfwefw/ScreenMemoDesktop/releases) -->

</div>

<p align="center">
  <b>语言</b>:
  简体中文 |
  <a href="README.en.md">English</a>
</p>

---

## 项目概览

ScreenMemo 桌面版是一款在本地运行的智能截屏备忘与检索工具：自动记录你在 Windows 或 Mac 电脑上看到的屏幕画面，在本机识别其中的文字，帮助你在需要时迅速找回线索、还原上下文。它是 [ScreenMemo（Android）](https://github.com/woijfwefw/ScreenMemo) 的电脑版，可以单独使用，不需要手机。

### 从今天开始构建你的个人数字记忆

**为什么现在就要开始？**

- **不可逆的知识流失**：当越来越多人开始用日常数据喂养个人 AI，每一天的未曾记录，都在让你未来的 AI 助手少了一分“懂你”的底气。
- **悄然拉开的时间复利**：数据无法速成。今天就开始沉淀数字标本的人，在未来 AI 迎来质变时，将天然拥有一座别人难以追赶的专属记忆库。
- **打捞散落的数字自我**：你最宝贵的上下文往往碎落在电脑上不同的应用、网页和文档里；如果没有 ScreenMemo 去妥善收留，它们终将随流逝的时间消散，再难被完整唤醒。

## 应用截图

下面按功能展示截图：左边是完整界面，右边是对应的局部。

<table>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/timeline.jpg" alt="时间线：按小时回看任意一天" width="421" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/timeline-detail.jpg" alt="时间线：按小时回看任意一天" width="339" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>时间线：按小时回看任意一天</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/search.jpg" alt="全文搜索：搜一个词，回到看见它的那一刻" width="397" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/search-detail.jpg" alt="全文搜索：搜一个词，回到看见它的那一刻" width="363" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>全文搜索：搜一个词，回到看见它的那一刻</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/moments.jpg" alt="动态：AI 把屏幕活动整理成事件卡片" width="462" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/moments-detail.jpg" alt="动态：AI 把屏幕活动整理成事件卡片" width="298" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>动态：AI 把屏幕活动整理成事件卡片</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-answer.jpg" alt="AI 助手：用一句话提问，回答附带出处截图" width="407" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-answer-detail.jpg" alt="AI 助手：用一句话提问，回答附带出处截图" width="353" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>AI 助手：用一句话提问，回答附带出处截图</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-chart.jpg" alt="AI 图表、表格与来源" width="371" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-chart-detail.jpg" alt="AI 图表、表格与来源" width="389" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>AI 图表、表格与来源</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/apps.jpg" alt="应用：每个应用用了多久、看过什么" width="516" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/apps-detail.jpg" alt="应用：每个应用用了多久、看过什么" width="244" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>应用：每个应用用了多久、看过什么</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/favorites.jpg" alt="收藏与备注" width="514" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/favorites-detail.jpg" alt="收藏与备注" width="246" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>收藏与备注</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/storage.jpg" alt="存储：占用、可记录时长与旧图压缩" width="524" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/storage-detail.jpg" alt="存储：占用、可记录时长与旧图压缩" width="236" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>存储：占用、可记录时长与旧图压缩</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/capture-settings.jpg" alt="录制与文字识别设置" width="426" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/capture-settings-detail.jpg" alt="录制与文字识别设置" width="334" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>录制与文字识别设置</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/privacy.jpg" alt="隐私：一键遮挡与隐私模式" width="411" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/privacy-detail.jpg" alt="隐私：一键遮挡与隐私模式" width="349" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>隐私：一键遮挡与隐私模式</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-services.jpg" alt="AI 服务商与模型" width="393" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/ai-services-detail.jpg" alt="AI 服务商与模型" width="367" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>AI 服务商与模型</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/mcp-skills.jpg" alt="MCP 工具与 Skills" width="436" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/mcp-skills-detail.jpg" alt="MCP 工具与 Skills" width="324" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>MCP 工具与 Skills</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/onboarding.jpg" alt="首次启动引导" width="473" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/onboarding-detail.jpg" alt="首次启动引导" width="287" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>首次启动引导</sub></td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/themes.jpg" alt="浅色与深色主题" width="454" loading="lazy" /></td>
    <td align="center" valign="middle"><img src="docs/screenshots/zh/themes-detail.jpg" alt="浅色与深色主题" width="306" loading="lazy" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>浅色与深色主题</sub></td>
  </tr>
</table>

## 快速开始

### 普通用户

> 桌面版还没有发布正式版本，[GitHub Releases](https://github.com/woijfwefw/ScreenMemoDesktop/releases) 页面暂时没有安装包。下面是发布后的安装步骤。Windows 10 和 macOS 上的录制还没有在真机上完整测试过。

1. 打开 [GitHub Releases](https://github.com/woijfwefw/ScreenMemoDesktop/releases)，进入最新版本，在 **Assets** 中下载：
   - **Windows**（64 位）：`ScreenMemoDesktop-<版本号>-win-x64.exe`
   - **macOS 13 或更新版本**：`ScreenMemoDesktop-<版本号>-mac-<架构>.dmg`；如果有多个，选择与你的 Mac 处理器一致的那个（Apple 芯片对应 `arm64`，Intel 对应 `x64`）
2. 安装：
   - **Windows**：双击安装包即可。它装在当前用户下，不需要管理员权限，装完会自动打开。
   - **macOS**：打开 dmg，把应用拖进「应用程序」文件夹，再从「应用程序」里打开（直接在 dmg 里运行时，登录时自动录制可能注册不上）。
3. 第一次打开时，引导会带你走完 4 步：
   1. 欢迎页，点「开始设置」；
   2. 本地存储说明（会显示数据保存在哪里），点「继续」；
   3. 权限：macOS 需要在「系统设置 › 隐私与安全性 › 屏幕录制」里允许 ScreenMemo（点「前往授权」）；Windows 显示「无需额外权限」。这一步还有一个默认勾选的选项「登录电脑时在后台开始录制（不打开窗口，可随时在设置里关闭）」；
   4. 「哪些画面可以被记录」：取消勾选不想记录的应用，点「进入 ScreenMemo」。

   之后想再看一遍，可以在「设置 › 通用 › 其他 › 重新查看引导」里打开。
4. 打开 ScreenMemo 时会自动开始录制。第一次识别文字前，会自动下载识别模型（默认档约 31 MB）。
5. （可选）启用 AI：在「设置 › AI › 模型服务」里点「新增服务」，选一个服务商并填好 API 密钥，点「拉取模型」和「测试连接」；然后在「用途模型」里为「对话」「动态归纳」（需要能看图）和「图片生成」（可不选）各选一个模型。也可以用本机已安装并登录的 Claude Code、Codex 命令行工具，或在本机运行的 Ollama、LM Studio。

### 开发者

#### 环境要求

- **Node.js**：`24.14.0` 或更新版本，附带 npm（发行包内置的引擎运行时固定为 Node.js `24.14.0`）
- **Windows**：Rust 工具链 `1.95.0-x86_64-pc-windows-msvc`（由 `app/native/windows/rust-toolchain.toml` 固定），以及 Visual Studio 2022 Build Tools（或 Community）的「使用 C++ 的桌面开发」工作负载（MSVC `link.exe` 与 Windows 10/11 SDK 的 `rc.exe`）；首次构建需要访问 crates.io
- **macOS**：Xcode Command Line Tools（`xcrun swiftc`）；运行需要 macOS 13 或更新版本（Electron 44 的要求）
- **打包**：需要可用的 `tar`；首次打包会从 nodejs.org 下载 Node.js 运行时并校验 SHA-256
- **主要依赖**：Electron `44.9.1`、React `19`、TypeScript `5.8`、Vite `7.3`、electron-builder `26.15.3`
- **目标平台**：Windows 只构建 x64；macOS 产物跟随构建机的 CPU 架构。请在目标系统和架构上安装依赖、构建和打包

#### 安装与运行

1. **克隆项目**
   ```bash
   git clone https://github.com/woijfwefw/ScreenMemoDesktop.git
   cd ScreenMemoDesktop/app
   ```

2. **安装依赖**
   ```bash
   npm ci
   ```

3. **运行应用**
   ```bash
   npm run dev
   ```
   `dev` 会编译桌面代码和原生助手，再启动 Vite 与 Electron。前端支持热更新；改了桌面层或原生助手后要重新运行。

4. **（建议）使用独立的数据目录**，免得和日常使用的数据混在一起：

   **Windows（PowerShell）**
   ```powershell
   $env:SCREENMEMO_DATA_DIR = "D:\screenmemo-dev"
   npm run dev
   ```

   **macOS**
   ```bash
   SCREENMEMO_DATA_DIR="$HOME/screenmemo-dev" npm run dev
   ```

架构、目录结构、数据目录和打包产物见 [`app/README.md`](app/README.md)，Windows 原生助手见 [`app/native/windows/README.md`](app/native/windows/README.md)。

#### 开发与验证命令

```bash
# 类型检查（渲染层 + 桌面层）
npm run typecheck

# 单元与集成测试（vitest）
npm test

# 构建前端、桌面代码和当前平台的原生助手
npm run build

# 生成安装包，输出到 app/release/
npm run dist

# 只启动 Vite 开发服务器
npm run dev:web
```

#### 功能测试与回归保护

Windows 原生助手（Rust）的测试，必须在它自己的目录里运行：

**Windows**
```powershell
cd native\windows
cargo test --release --locked --target x86_64-pc-windows-msvc

# 真机托盘测试：会在通知区域真的显示录制图标约 1 秒
cargo test --release --locked --target x86_64-pc-windows-msvc --test tray -- --ignored
```

在 Windows 上，`npm test` 也会通过 `scripts/build-native.test.ts` 跑一遍上面的 cargo test；没装 cargo 时这条测试会失败并说明要装什么。

**macOS**
```bash
# 用 xcrun swiftc 编译 macOS 原生助手
npm run build

# Windows 原生助手的测试在 macOS 上会自动跳过
npm test
```

## MCP 客户端

ScreenMemo 桌面版可以作为 MCP **客户端**，把外部 MCP 服务提供的工具交给应用内的 AI 助手使用。桌面版目前**没有** MCP 服务端，也不提供局域网访问：其他 AI 客户端不能通过 MCP 读取桌面版的记录。

### 外部 MCP 服务

- 在「设置 › AI › 外部 MCP」里点「+ 添加 MCP 服务」，填写：
  - **名称**
  - **传输**：Streamable HTTP（默认）或「SSE（旧版）」
  - **URL**：只支持 `http` / `https`，例如 `http://127.0.0.1:PORT/mcp`
  - **请求头 JSON**：例如
    ```json
    {
      "Authorization": "Bearer YOUR_TOKEN"
    }
    ```
- 点「同步」会调用服务的 `tools/list`，缓存工具名、描述和输入 schema。新同步出的工具默认**不启用**，在「工具权限（已启用/总数）」里逐个打开；再次同步会保留已有的开关。
- 工具交给 AI 时命名为 `mcp__<服务名>__<工具名>`，每个服务最多同步 200 个工具。配置保存在数据目录的 `mcp.json`。
- 设置页里没有粘贴 JSON 导入。想一次导入多个服务，可以在 AI 助手里把配置贴给 AI：保存前会出现确认卡片，你点「允许」后才会写入（这需要使用 API 模型；Claude Code / Codex 命令行模型拿不到修改 MCP 设置的工具）。支持 Claude / RikkaHub 风格的 `mcpServers` JSON，桌面版读取每个服务的 `url`、`transport`（`streamable_http` 或 `sse`，不填为 `streamable_http`）和 `headers`：
  ```json
  {
    "mcpServers": {
      "demo": {
        "transport": "streamable_http",
        "url": "https://example.com/mcp",
        "headers": {
          "Authorization": "Bearer YOUR_TOKEN"
        }
      }
    }
  }
  ```
  - 注意：桌面版用的字段是 `transport`，不认 Android 版的 `type`。
- 外部 MCP 工具的输出应视为不可信数据。

### Claude Code / Codex 命令行模型

- 选 Claude Code CLI 或 Codex CLI 作为对话模型时，不需要另外配置：它们同样能调用 ScreenMemo 的工具（搜索截图文字、查动态、看截图、应用用时等，以及你启用的外部 MCP 工具），按和 API 模型相同的隐私规则执行。
- CLI 用它自己的登录；模型列表直接问 CLI 获取，不发消息、不消耗额度。工作原理见 [`app/README.md`](app/README.md)。

## Skills

ScreenMemo 支持本地 Skill 扩展：每个 Skill 是一个带 YAML frontmatter 的 `SKILL.md`，可以附带引用文件。启用后，AI 会在对话中按需读取。

- 在「设置 › AI › Skills」里点「+ 添加 Skill」，粘贴一份 `SKILL.md`（会预填一个示例）：
  ```markdown
  ---
  name: daily-review
  description: 归纳指定日期的活动并列出证据
  ---
  # 使用说明

  1. 先搜索指定日期的动态事件。
  2. 对关键结论附上截图证据。
  3. 用简体中文输出紧凑总结。
  ```
- Skill 名称只能用英文字母、数字、`.`、`_`、`-`，最长 80 个字符；`SKILL.md` 不超过 512 KB。
- 需要引用文件时，点「打开目录」，在数据目录的 `skills/<名称>/` 里放入文件。设置页不支持导入文件夹或 zip，「编辑」只编辑 `SKILL.md`。
- 列表里可以「启用 Skill」/「停用 Skill」和删除。只有启用的 Skill 会提供给 AI。
- 对话时 AI 通过 `use_skill` 工具读取：不带 `path` 时返回 `SKILL.md`，带相对路径时读取该 Skill 目录里的对应文件，不能读到目录之外；单次读取超过 2 万字符会被截断。
- Skill 内容仍应视为外部指令来源；不要把令牌、密钥或隐私数据放进 Skill 目录。

## 常见问题（FAQ）

<details>
<summary>每月大概占用多少存储空间？</summary>

- 估算公式：月占用（GB）≈ `每天使用小时数 × 3600 ÷ 截屏间隔秒 × 30 × 单张大小(KB) ÷ 1024 ÷ 1024`
- 示例：每天用电脑 8 小时、截屏间隔 5 秒（默认）、打开「目标大小」并用默认的 200 KB：每天最多 5,760 张，30 天最多约 172,800 张，约 33 GB / 月。这是上限：画面没有明显变化的帧不会保存，实际通常更少。
- 默认格式是 WebP 无损（体积约为 PNG 的一半），单张大小取决于屏幕分辨率和画面内容。记录满 14 天后，「存储」页会按你最近的节奏估算可用空间还能记多久。
- 降占用建议：
  - 把「截屏间隔」调长，或把「画面去重」调成「激进」；
  - 打开「目标大小」（最低 50 KB），给每张截图设上限；
  - 在「存储」页设置「历史压缩」（默认 30 天后压缩到约 240 KB 一张，压缩后文字照样能搜到）和「过期清理」（默认「永不过期」）。注意「每天自动维护」默认关闭，不打开的话，只有点「立即维护」时才会压缩和清理；
  - 「始终保留收藏」默认打开：收藏的截图不压缩也不删除；
  - 在「设置 › 记录范围」里取消不需要的应用，或在「应用」页删除某个应用的全部截图；
  - 在「存储」页清空缩略图缓存和应用缓存，不影响任何截图和文字记录。
</details>

<details>
<summary>数据会上传到云端吗？</summary>

- 默认不会。截图、识别出的文字、索引、动态、对话和设置都保存在本机的数据目录：
  - Windows：`%APPDATA%\ScreenMemoDesktop`
  - macOS：`~/Library/Application Support/ScreenMemoDesktop`
- ScreenMemo 没有账号，也没有更新检查、使用统计或崩溃上报。会联网的只有这几种情况：
  - 第一次识别文字或切换识别档位时，从 ModelScope 下载识别模型（默认档约 31 MB），下载时校验大小和 SHA-256；
  - 打开 AI 设置或 AI 助手时，读取公开的模型目录 models.dev（最多每 7 天一次），用来判断模型能否看图、上下文长度和价格（自动选模型、估算用量和花费时也会用到）；
  - 你配置的 AI 服务、Claude Code / Codex 命令行工具和外部 MCP 服务；
  - 你自己点开的链接。
- 只有在你配置了模型之后，AI 才会收到内容：
  - 「动态」：ScreenMemo 打开时每 3 分钟自动归纳一次。每个时间窗最多发送 16 张抽样截图（API 模型每张缩到不超过 1024 像素；用 Claude Code / Codex 命令行时直接读原图），以及对应的时间、应用名和窗口标题（连接了浏览器扩展时还有站点名和标签标题），不发送识别出的文字。保存卡片前会尽量把卡号、验证码、密钥等替换掉，但这只是兜底，不是保证；
  - 「AI 助手」：发送它的工具查到的文字、截图和动态，以及你附加的内容；
  - 来自排除网站的截图不会交给 AI。「隐私模式」只影响显示，不会阻止 AI 助手的工具读取截图。
- API 密钥保存在本机数据目录的 `ai.json`（普通 JSON 文件，不在系统钥匙串里）。希望内容完全不离开电脑，可以使用本机运行的 Ollama 或 LM Studio。
</details>

<details>
<summary>支持哪些 AI 提供商？</summary>

- 「设置 › AI › 模型服务 › 新增服务」里的预设：
  - **常用**：自定义 OpenAI 兼容、自定义 Anthropic 兼容、Claude Code CLI、Codex CLI
  - **国内模型**：DeepSeek、Kimi、通义千问、智谱 GLM、豆包（火山方舟）、MiniMax、阶跃星辰、百度千帆、腾讯云 TokenHub、小米 MiMo
  - **国际模型**：OpenAI、Claude（Anthropic）、Gemini（Google AI Studio）、xAI Grok、Mistral、Groq
  - **聚合平台**：硅基流动、OpenRouter、魔搭 ModelScope、Together AI、Fireworks、NVIDIA NIM、AiHubMix、302.AI
  - **本地运行**：Ollama、LM Studio（可以不填密钥）
- 模型列表直接从服务商拉取（「拉取模型」）；服务商不提供列表时，可以在模型列表右上角的输入框里填模型 ID，点「添加」。
- 对话、动态归纳和图片生成可以各用各的模型。「动态归纳」用的模型需要能看图，也可以选「跟随对话」。
</details>

<details>
<summary>如何备份 / 迁移数据？</summary>

- 桌面版目前没有导出 / 导入备份的功能，也不能导入 Android 版的备份，不支持同步。
- 所有数据都在上面的数据目录里；在「存储」页的「设备与位置」里可以看到并打开「数据位置」。
- 想自己留一份副本，可以先停止录制并退出 ScreenMemo，再复制整个数据目录。
</details>

<details>
<summary>对电脑性能的影响如何？</summary>

- 录制引擎和文字识别都以「低于正常」的优先级运行，电脑忙的时候会让路。
- 文字识别在单独的进程里按队列进行（最新的截图优先），没有待识别的截图时约 2 分钟后退出，把内存还给系统。
- 登录时后台启动只运行录制，不打开窗口，文字识别推迟约 90 秒再开始。
- 「设置 › 文字识别 › 识别档位」：「最高精度（v6 small，推荐）」单帧约 6.5 秒，「轻量（v6 tiny）」约 1.6 秒，「极限精度（v6 medium，慢 4 倍）」约 26 秒。切换档位后，停止再开始录制才会生效；生效后全部记录会自动重新识别一遍（第一次用新档位时会下载对应模型）。
- macOS 上，识别模型准备好之前先用系统自带的 Vision 文字识别。
- 实际占用取决于屏幕分辨率、截屏间隔和电脑配置。
</details>

<details>
<summary>开机会自动录制吗？怎么停止？</summary>

- 引导里默认勾选了「登录电脑时在后台开始录制」。勾选后，登录电脑时只在后台启动录制，不打开窗口；Windows 通知区域或 macOS 菜单栏会显示录制图标，Windows 上前几次还会弹出一条系统通知。打开这一项会同时关闭「关闭 ScreenMemo 时停止录制」，所以关掉窗口后录制会继续。
- 关掉开机录制：在「设置 › 录制」里关闭「登录系统时在后台开始录制」；也可以在 Windows 任务管理器的「启动应用」，或 macOS「系统设置 › 通用 › 登录项」里关掉。在 Windows 的「启动应用」里关掉后，ScreenMemo 不会再自己把它打开。
- 立即停止录制：点录制图标，选「停止录制」；或者在侧栏关掉录制开关。
- 「打开应用时自动开始录制」默认打开；「关闭 ScreenMemo 时停止录制」本身默认打开，但保留引导里「登录电脑时在后台开始录制」的勾选会把它关掉。两项都可以在「设置 › 录制」里修改。
- 录制引擎意外退出后目前不会自动恢复；在侧栏打开录制开关即可继续录制（窗口已关时，重新打开 ScreenMemo 也会自动开始）。
</details>

<details>
<summary>有多个显示器时录哪一个？</summary>

- 只录主显示器（macOS 上是带菜单栏的那块屏幕），截图里不包含鼠标指针。
</details>

<details>
<summary>怎么卸载？卸载后记录还在吗？</summary>

- Windows：在系统的应用列表里卸载 ScreenMemoDesktop。卸载程序会先停止录制，并删除开机启动项。
- macOS：先点菜单栏的录制图标「停止录制」，退出 ScreenMemo，再把它从「应用程序」移到废纸篓。
- 卸载不会删除数据目录，记录都还在。想彻底删除，卸载后手动删除上面列出的数据目录。
</details>

<details>
<summary>和 Android 版 ScreenMemo 是什么关系？</summary>

- 两者是同一个项目的手机版和电脑版，各自独立运行：桌面版目前不能导入手机端的备份，也不能和手机同步。
- Android 版见 [ScreenMemo（Android）](https://github.com/woijfwefw/ScreenMemo)。
</details>

## 浏览器扩展（可选）

ScreenMemo 浏览器扩展（Manifest V3，当前版本 0.2.3）让截图能对应到具体网页，支持 Chrome、Edge、Brave 等基于 Chromium 的浏览器（Chrome 116 及以上）。

- 记录活动标签的网址和标题，让「动态」和截图详情显示你看过的网页。搜索词默认会记录（可在「设置 › 浏览器 › 记录搜索词」关闭）；下载只在打开「记录下载」、并在扩展弹窗里点「允许记录下载」后才记录。
- 按网站排除：排除的网站在前台时不截图。
- 「跳过无痕 / InPrivate 窗口」默认打开（需要在浏览器里允许扩展在无痕模式下运行）。
- 扩展只通过 Native Messaging 和本机的 ScreenMemo 通信，自己不发任何网络请求；网页记录只保存在本机。
- 连接扩展后，「设置 › AI › 在归纳中使用浏览器扩展信息」默认打开：配置了动态归纳模型时，浏览器截图的站点名和标签标题会和截图一起发给动态归纳的服务商；搜索词和下载文件名只在打开「包含搜索词和下载」后才发送。

**当前状态**：扩展还没有上架任何浏览器的扩展商店，正式安装版暂时装不上；上架后，「设置 › 浏览器」里会出现安装按钮。开发版可以在浏览器扩展页打开「开发者模式」，用「加载已解压的扩展程序」加载 `app/browser-extension` 目录，步骤见 [`app/browser-extension/README.md`](app/browser-extension/README.md)。

没有扩展时：在 Windows 上，ScreenMemo 仍会按窗口标题认出 Edge 的 InPrivate 窗口并跳过；Chrome、Brave 的无痕窗口，以及 macOS 上的所有无痕窗口都认不出来，会照常截图。不想记录某个浏览器，可以在「设置 › 记录范围」里取消勾选它。

## 权限说明

**macOS**

| 权限 | 作用 | 建议 |
| --- | --- | --- |
| 屏幕录制 | 截取屏幕画面。在「系统设置 › 隐私与安全性 › 屏幕录制」里允许；macOS 会定期（约每月）要求重新确认，授权失效期间不会记下任何画面，可在「设置 › 录制 › 屏幕录制权限」查看状态 | 主功能必需 |
| 登录项 | 登录电脑时在后台开始录制；可能需要在「系统设置 › 通用 › 登录项」里批准 | 可选 |

不需要辅助功能权限。

**Windows**

截屏不需要额外授权，也不需要管理员权限。ScreenMemo 只在当前用户下写入以下几项：

| 写入项 | 作用 | 建议 |
| --- | --- | --- |
| 开机启动项 | 登录时在后台开始录制（写在 `HKCU\…\CurrentVersion\Run` 的 `ScreenMemoDesktop`）；在系统里关掉后不会被重新打开 | 可选 |
| 通知区域图标（Windows 11） | 第一次显示录制图标时，把它从「^」里移到任务栏上，让你看得见正在录制；只做一次，你自己设置过的不改 | 自动 |
| 浏览器 Native Messaging 注册 | 连接浏览器扩展时，让 Chrome / Edge / Brave / Chromium 能和本机 ScreenMemo 通信 | 只在连接扩展时写入 |

## 国际化

当前 README 与应用界面都维护以下两种语言：

- 简体中文
- English

界面语言默认跟随系统（系统语言是中文时显示中文，否则显示英文），可在「设置 › 通用 › 外观 › 语言 / Language」里切换。托盘菜单和新生成的「动态」也跟着界面语言。

界面文案以中文原文为键：组件里用 `t("中文")`，带占位符的用 `tf("…{name}…", { name })`。英文翻译维护在 `app/src/i18n.ts`，以及各模块的字典 `app/src/pages/ai/strings/*.ts`、`app/src/pages/storage/strings/*.ts`、`app/src/ui/strings.ts`；查不到英文时显示中文原文。新增界面文案时，请同时补上英文。目前还有少量文案只有中文（例如首次启动引导的几步和「收藏」页），英文界面下会直接显示中文。

常用命令（在 `app/` 目录）：

```bash
# 全部测试，包含下面的文案检查
npm test

# 只跑文案检查：字典键不冲突、占位符一致、指定页面的每条文案都有英文
npx vitest run src/pages/storage/strings/strings.test.ts src/pages/ai/answerCopy.test.ts src/pages/ai/contextCopy.test.ts src/pages/kitCallSites.test.ts src/settings/kitCallSites.test.ts
```

## 贡献指南

欢迎贡献代码、报告问题或提出建议。

1. Fork 本项目
2. 创建分支：`git checkout -b feature/your-change`
3. 提交修改：`git commit -m "feat: describe your change"`
4. 推送分支：`git push origin feature/your-change`
5. 提交 Pull Request

提交前建议至少在 `app/` 目录运行：

- `npm run typecheck`
- `npm test`
- 改了 Windows 原生助手时，在 `app/native/windows` 里运行 `cargo fmt` 和 `cargo test --release --locked --target x86_64-pc-windows-msvc`

界面约定：控件统一使用 `app/src/ui` 里的组件，不再引入第三方 UI 组件库或 Tailwind（AI 对话的运行时用 `@assistant-ui/react`；`src/noBeui.test.ts` 会检查已移除的组件库不再出现）；焦点框只在键盘操作时显示（`src/focusPolicy.test.ts`）；新增文案要有英文。

## 字体声明

本应用界面标题使用小米公司 [MiSans](https://hyperos.mi.com/font/) 字体（通过社区维护的 npm 包 `misans` 集成，该包是 MiSans 的子集化版本）。MiSans 由小米公司提供并保留所有权利，允许免费商用；本项目遵照其许可协议在此进行显著声明，未对该包中的字体文件做进一步修改。

## 开源许可

[AGPL-3.0](LICENSE)（与 ScreenMemo Android 端一致）。字体文件的授权以其各自许可协议为准，不适用 AGPL。
