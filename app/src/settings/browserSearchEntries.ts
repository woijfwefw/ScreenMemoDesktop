/**
 * 设置搜索里「浏览器」分类的条目。四组都在 BrowserSection 里（连接状态要轮询、排除列表要撤销），
 * 搜索结果里显示成跳转行（jump = 锚点 id）；Settings.tsx 的条目列表里展开即可。
 *
 * desc 是 BrowserSection 里对应行的摘要，会经 t() 显示，所以 i18n.ts 要有英文。
 * 涉及隐私的说法要和那一行一致：「记录搜索词」「记录下载」只在「设置 › AI」打开「包含搜索词和下载」时
 * 才发给服务商（见 ai/BrowserAiToggle.tsx 头注释），摘要里不能只写「只存在这台电脑上」（复审 settings#8）。
 */
import type { SearchDoc } from "./model";

export type BrowserSearchEntry = SearchDoc & { id: string; cat: "browser"; jump: string };

export const BROWSER_SEARCH_ENTRIES: readonly BrowserSearchEntry[] = [
  {
    id: "browserConnect",
    cat: "browser",
    group: "连接",
    title: "连接浏览器",
    desc: "连接 Chrome、Edge、Brave 等浏览器的扩展，查看每个浏览器的连接状态",
    keywords:
      "浏览器 扩展 插件 连接 安装 注册 断开 移除 诊断 状态 未连接 Chrome Edge Brave Chromium 谷歌 微软 " +
      "browser extension add-on addon plugin connect install register disconnect diagnostics native messaging",
    jump: "set-b-browser-connect",
  },
  {
    id: "browserEnabled",
    cat: "browser",
    group: "记录",
    title: "接收浏览器扩展的网页记录",
    desc: "关闭后不再记录新的网页，动态、查看器和 AI 也不再使用已有记录",
    keywords: "网页 网址 标题 浏览记录 总开关 开启 关闭 停止 web page url title browsing record receive enable disable",
    jump: "set-row-browserEnabled",
  },
  {
    id: "browserIncognito",
    cat: "browser",
    group: "记录",
    title: "跳过无痕 / InPrivate 窗口",
    desc: "不记网址和标题；扩展能看到的无痕窗口在前台时也不截图",
    keywords: "无痕 隐身 隐私窗口 私密 InPrivate incognito private window skip",
    jump: "set-row-browserIncognito",
  },
  {
    id: "browserSearch",
    cat: "browser",
    group: "记录",
    title: "记录搜索词",
    // 行内说明的第一句（后面列出的搜索引擎只靠 keywords 参与匹配）
    desc: "从搜索结果页的网址里取出搜索词，保存在这台电脑上；只有在「设置 › AI」打开「包含搜索词和下载」时，才会和截图一起发给动态归纳所选的服务商",
    keywords: "搜索 搜索词 关键词 查询 Google Bing 百度 search query keyword terms",
    jump: "set-row-browserSearch",
  },
  {
    id: "browserDownloads",
    cat: "browser",
    group: "记录",
    title: "记录下载",
    // 和行内说明同一句（同一个词条）
    desc: "记下文件名、来源网站和大小；不记本机文件夹。只有在「设置 › AI」打开「包含搜索词和下载」时，文件名才会发给动态归纳所选的服务商。",
    keywords: "下载 文件 下载记录 download downloads file",
    jump: "set-row-browserDownloads",
  },
  {
    id: "browserUrlDetail",
    cat: "browser",
    group: "记录",
    title: "网址精细度",
    desc: "记下完整网址，或者只记网站域名",
    keywords: "网址 完整网址 域名 路径 参数 只记域名 url domain path detail",
    jump: "set-row-browserUrlDetail",
  },
  {
    id: "browserWhat",
    cat: "browser",
    group: "记录",
    title: "记录哪些内容",
    desc: "浏览器扩展记下什么、从不读取什么",
    keywords: "隐私 采集 收集 数据 从不 页面内容 表单 输入 密码 cookie privacy collect collected data what never",
    jump: "set-row-browserWhat",
  },
  {
    id: "browserSites",
    cat: "browser",
    group: "排除的网站",
    title: "排除的网站",
    desc: "命中的网站不记网址和标题，在前台时也不截图",
    keywords: "排除 网站 域名 黑名单 屏蔽 不记录 不截图 银行 exclude excluded block blocklist site sites domain website",
    jump: "set-b-browser-sites",
  },
  {
    id: "browserData",
    cat: "browser",
    group: "浏览器记录",
    title: "浏览器记录",
    desc: "查看网页记录的数量，按时间范围清除",
    keywords: "清除 删除 清空 网页记录 浏览记录 历史 clear delete erase history browsing data records",
    jump: "set-b-browser-data",
  },
];
