# ScreenMemo 浏览器伴侣（MV3 原型）

可选扩展：把活动标签的网址和标题、标签切换和窗口焦点、导航来源、出声的标签、下载记录，经 Native Messaging 交给本机的 ScreenMemo，写进 `browser_events`。不读网页内容、表单和输入，不发任何网络请求。设计见 [docs/浏览器扩展.md](../../docs/浏览器扩展.md)。

## 开发时安装（Chrome / Edge）

```bash
cd app
node scripts/register-browser-host.mjs
```

然后在 `chrome://extensions` 或 `edge://extensions` 打开「开发者模式」→「加载已解压的扩展程序」→ 选这个目录。点工具栏上的 ScreenMemo 图标能看到连接状态。

- 用独立的数据目录测试：`node scripts/register-browser-host.mjs --data-dir D:\sm-test`（和 `SCREENMEMO_DATA_DIR` 一致）。
- 查看注册情况：`--status`；删除注册：`--unregister`。
- 开发版的扩展 id 由 `manifest.json` 里的 `key` 固定为 `lpikklijgkhnmdkbjkepaochifccofef`。上架商店时去掉 `key`，商店分配的 id 用 `--extension-id` 加进宿主清单。

## 文件

| 文件 | 作用 |
|---|---|
| `manifest.json` | 权限：`tabs`、`webNavigation`、`downloads`、`nativeMessaging`、`storage`；没有网站访问权限 |
| `background.js` | Service Worker：监听事件、连接宿主、排队与重连、每 5 分钟发状态快照 |
| `popup.html` / `popup.js` | 连接状态 |
| `_locales/` | 英文（默认）、简体中文 |
