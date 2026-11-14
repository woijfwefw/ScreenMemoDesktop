# ScreenMemo 浏览器伴侣（MV3）

可选扩展：把活动标签的网址和标题、标签切换和窗口焦点、导航来源、出声的标签，以及（用户在弹窗里授权、并在应用里打开「记录下载」之后的）下载记录，经 Native Messaging 交给本机的 ScreenMemo，写进 `browser_events`。不读网页内容、表单和输入，不发任何网络请求。设计见 [docs/浏览器扩展.md](../../docs/浏览器扩展.md)。

## 开发时安装（Chrome / Edge）

```bash
cd app
node scripts/register-browser-host.mjs
```

然后在 `chrome://extensions` 或 `edge://extensions` 打开「开发者模式」→「加载已解压的扩展程序」→ 选这个目录。点工具栏上的 ScreenMemo 图标能看到连接状态；展开「各类事件计数」能看到每类事件收到、发出、没发（以及原因）的次数，用来现场核对导航、网址变化有没有送到应用。

- 用独立的数据目录测试：`node scripts/register-browser-host.mjs --data-dir D:\sm-test`（和 `SCREENMEMO_DATA_DIR` 一致）。
- 查看注册情况：`--status`；删除注册：`--unregister`。
- 开发版的扩展 id 由 `manifest.json` 里的 `key` 固定为 `lpikklijgkhnmdkbjkepaochifccofef`。上架商店时去掉 `key`，商店分配的 id 用 `--extension-id` 加进宿主清单。
- 改了 `background.js` 要在扩展管理页点「重新加载」，Service Worker 才会换成新代码。

## 什么时候不记录

宿主（`app/desktop/browser/`）按 `config.json` 和录制状态决定，扩展只听它的 `policy`：

- 应用里关了「接收浏览器扩展的网页记录」（`reason: "disabled"`）；
- ScreenMemo 没有在录制（引擎心跳超过 max(30 秒, 3 × 采集间隔) 没更新，`reason: "paused"`）；
- 这个浏览器在「不记录的应用」里（`reason: "app_excluded"`）。

暂停期间扩展不发事件、也不排队；恢复录制时马上补发一次状态快照（checkpoint）。

## 文件

| 文件 | 作用 |
|---|---|
| `manifest.json` | 权限：`tabs`、`webNavigation`、`nativeMessaging`、`storage`；`downloads` 是可选权限（弹窗里点「允许记录下载」才申请）；没有网站访问权限 |
| `background.js` | Service Worker：监听事件、连接宿主、排队与重连（排队和计数放在只在内存里的 `storage.session`）、每 5 分钟发状态快照、各类事件计数 |
| `popup.html` / `popup.js` | 连接状态、暂停原因、按错误类型的提示、无痕窗口和下载的状态、各类事件计数 |
| `_locales/` | 英文（默认）、简体中文 |

## 协议（v2）

- 扩展 → 宿主：`hello`（实例 id、浏览器、版本、`incognitoAllowed`、`downloadsAllowed`）、`event` / `batch`、`state`（权限变化）、`ping`。
- 宿主 → 扩展：`welcome`（`sessionId`、`policy`）、`policy`（规则变了，几秒内推送）、`pong`、`error`（`fatal: true` 表示宿主启动失败、随后退出）。
- `policy`：`{ enabled, skipIncognito, recordDownloads, reason }`，`reason` 为 `"disabled" | "app_excluded" | "paused" | null`。排除的网站清单不发给扩展。
- 标签信息和导航事件带 `active`（是不是窗口里的前台标签）；checkpoint 带 `incognitoAllowed`。
