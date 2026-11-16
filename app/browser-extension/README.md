# ScreenMemo 浏览器伴侣（MV3）

可选扩展：把活动标签的网址和标题、标签切换和窗口焦点、导航来源、出声的标签，以及（用户在弹窗里授权、并在应用里打开「记录下载」之后的）下载记录，经 Native Messaging 交给本机的 ScreenMemo，写进 `browser_events`。不读网页内容、表单和输入，不发任何网络请求。设计见 [docs/浏览器扩展.md](../../docs/浏览器扩展.md)。

## 安装（Chrome / Edge / Brave / Chromium）

1. 在 ScreenMemo 里打开「设置 › 浏览器 › 连接浏览器」。应用把 Native Messaging 宿主注册到当前用户（Windows 写 HKCU，不需要管理员权限，不联网），一次注册所有支持的浏览器；以后应用换了位置或更新，启动时会静默修好注册。
2. 装扩展。上架商店之前用「加载已解压的扩展」：在 `chrome://extensions` 或 `edge://extensions` 打开「开发者模式」→「加载已解压的扩展程序」→ 选这个目录。Edge 每次启动都会提示「关闭开发人员模式下的扩展」，点「关闭」会把它停用，要回扩展页重新打开。
3. 回到设置页等它打勾（每 5 秒检查一次）。之后在每个浏览器一行里看状态、修复或断开。断开立刻生效：正在运行的宿主几秒内（多半立刻）退出，工具栏图标显示红色「!」；Windows 上 Opera、Vivaldi 等借用 Google Chrome 的连接信息，断开 Chrome 时会一起断开（确认里会列出来）。

安装时浏览器只提示两项权限：读取浏览历史、与协作的本机应用通信。要记下载：先在「设置 › 浏览器」打开「记录下载」，再点工具栏上的 ScreenMemo 图标，在弹窗里点「允许记录下载」，浏览器这时才申请下载权限。想让无痕 / InPrivate 窗口在前台时也不截图：在扩展的「详细信息」里允许它在无痕模式下运行（它在那里什么都不记），设置页会显示「无痕窗口：已保护」。

点工具栏图标能看到连接状态、暂停原因和按错误类型的提示；展开「各类事件计数」能看到每类事件收到、发出、没发（以及原因）的次数，用来现场核对导航、网址变化有没有送到应用。

## 开发

- 可以照样在开发版应用的设置页连接：开发版会在数据目录的 `browser-host/` 里写一个绝对路径的启动器，需要 PATH 上有 Node 24+（宿主用 `node:sqlite`），或用 `SCREENMEMO_NODE` 指定。
- 也可以用脚本，它复用应用的同一份注册逻辑（`desktop/browser-integration.ts`；用编译好的 `dist-desktop`，没有时自动编译，`--build` 强制重新编译）：

  ```bash
  cd app
  node scripts/register-browser-host.mjs                     # 注册
  node scripts/register-browser-host.mjs --data-dir D:\sm-test  # 用独立的数据目录（和 SCREENMEMO_DATA_DIR 一致）
  node scripts/register-browser-host.mjs --browsers chrome,edge # 只注册 / 注销这几个
  node scripts/register-browser-host.mjs --status            # 同设置页的「复制诊断信息」
  node scripts/register-browser-host.mjs --unregister
  ```

- 要在普通终端里运行：从 MSIX 打包的程序（例如某些桌面版开发工具）里写 HKCU 会被虚拟化，浏览器看不到。
- 开发版的扩展 id 由 `manifest.json` 里的 `key` 固定为 `lpikklijgkhnmdkbjkepaochifccofef`，和 `desktop/browser-integration.ts` 的 `DEV_EXTENSION_ID` 一致（测试会检查，改 `key` 要一起改）。上架商店时去掉 `key`，商店分配的 id 填进 `STORE_EXTENSION_IDS`（临时测试可用脚本的 `--extension-id`）。
- 提高 `manifest.json` 的版本、且新协议字段或新行为是必需的时候，同步提高 `browser-integration.ts` 的 `MIN_EXTENSION_VERSION`，设置页才会提示「扩展需要更新」。现在是 0.2.1：0.2.0 不截短超长网址、断线重连后整批补发，宿主会跳过超过 4 MiB 的整批。0.2.2 只多了弹窗对 `guard_only` 的说明，0.2.3 只多了弹窗对「在设置里断开」（`reason: "revoked"`）的说明，都不是必需的，所以最低版本仍是 0.2.1。
- 改了 `background.js` 要在扩展管理页点「重新加载」，Service Worker 才会换成新代码。

## 什么时候不记录

宿主（`app/desktop/browser/`）按 `config.json` 和录制状态决定，扩展只听它的 `policy`：

- 应用里关了「接收浏览器扩展的网页记录」（`reason: "disabled"`）；
- ScreenMemo 没有在录制（引擎心跳文件不在、是 0，或超过 max(30 秒, 3 × 采集间隔) 没更新，`reason: "paused"`；停止录制时引擎会删掉心跳文件，宿主最多 5 秒就暂停）；
- 这个浏览器在「设置 › 记录范围」里被排除（`reason: "app_excluded"`）；
- 这个浏览器在「设置 › 浏览器」里被断开（`reason: "revoked"`，宿主随后退出；弹窗 0.2.3 起说明怎么重新连接，没发的事件记成「已在 ScreenMemo 里断开」）。

暂停期间扩展不发事件、也不排队；恢复录制时马上补发一次状态快照（checkpoint）。

宿主会认出拉起自己的浏览器进程（Windows 的 exe 名、macOS 的 bundle id），直接和「记录范围」的排除清单比，所以扩展报的品牌认不出时也知道它是不是被排除的那个。认不出进程时才按品牌推断；这时说不准这个浏览器是不是「记录范围」里被排除的那个（扩展报 `chromium`、认不出品牌，或者同品牌的版本只排除了一部分），宿主不停记，而是只存截图保护要用的信息（哪个标签在前台、是不是排除的网站或无痕窗口），网址、标题、搜索词和下载都不存：`policy` 是 `enabled: true`、`reason: "guard_only"`、`recordDownloads: false`。弹窗（0.2.2 起）据此显示「已连接 · 不记网页」并说明原因；0.2.1 及更早的扩展在 `enabled` 为 true 时不看 `reason`，照常工作。

## 文件

| 文件 | 作用 |
|---|---|
| `manifest.json` | 权限：`tabs`、`webNavigation`、`nativeMessaging`、`storage`；`downloads` 是可选权限（弹窗里点「允许记录下载」才申请）；没有网站访问权限 |
| `background.js` | Service Worker：监听事件、连接宿主、排队与重连（排队和计数放在只在内存里的 `storage.session`）、每 5 分钟发状态快照、各类事件计数 |
| `popup.html` / `popup.js` | 连接状态、暂停原因、按错误类型的提示、无痕窗口和下载的状态、各类事件计数 |
| `_locales/` | 英文（默认）、简体中文 |

## 协议（v2）

- 扩展 → 宿主：`hello`（实例 id、浏览器、版本、`incognitoAllowed`、`downloadsAllowed`）、`event` / `batch`、`state`（权限变化）、`ping`。
- 宿主 → 扩展：`welcome`（`sessionId`、`policy`）、`policy`（规则变了，几秒内推送）、`pong`、`error`（`fatal: true` 表示宿主启动失败、随后退出；`code: "revoked"`（`fatal: false`）表示这个浏览器在 ScreenMemo 的设置里被断开了：宿主先发一条 `enabled: false` 的 `policy`，再发这条，然后退出）。
- `policy`：`{ enabled, skipIncognito, recordDownloads, reason }`，`reason` 为 `"disabled" | "app_excluded" | "paused" | "guard_only" | "revoked" | null`（`guard_only` 只和 `enabled: true` 一起出现；`revoked` 紧跟着 `code: "revoked"` 的 `error`，宿主随后退出）。排除的网站清单不发给扩展。
- 标签信息和导航事件带 `active`（是不是窗口里的前台标签）；checkpoint 带 `incognitoAllowed`、`downloadsAllowed`。后台标签的导航（`active` 不是 `true`）宿主只记域名，不记网址、搜索词和导航来源。
- 大小：扩展发之前把网址截到 8192 字、标题 2048 字、下载文件名留最后 1024 字，checkpoint 最多带 100 个窗口（超过时有焦点的排第一），补发的队列按 2 MiB 一批拆开。宿主收到超过 4 MiB 的单条消息（或坏掉的 JSON）时整条跳过、回一条 `error`（`code: "message_too_large"` / `"message_invalid"`，`fatal: false`），在状态文件里计数（`skippedMessages`、`skippedAt`，不算错误，设置页提示一小时），接着收后面的消息，不退出。
- 弹窗计数：每个收到的事件都落进「已发送」或某个「未发送」原因里；被之后的变化并掉的网址 / 标题变化记成 `merged`，太大没发的记成 `too_large`。
