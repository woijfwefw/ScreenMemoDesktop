/**
 * M4 Answer 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A（A.4 证据 / 页脚 / 跟进建议、应用使用时长）和 D03 附录 C。不要 import 任何东西。
 * 已有的不在这里重写：「{n} 张」（核心「{n} images」）、「、」、「动态」等（同 key 核心赢）。
 */
export default {
  // 证据 chip（A.4 证据）
  "截图 {time} · {app}": "Screenshot {time} · {app}",
  "截图 {time}": "Screenshot {time}",
  "截图已删除": "Screenshot deleted",
  "截图不可用": "Screenshot unavailable",
  "这张截图来自排除的网站，或暂时无法确认，不显示": "This screenshot is from an excluded site or couldn't be checked, so it isn't shown",
  "这张截图已经删除": "This screenshot was deleted",
  "{n} 张截图已删除或不显示": "{n} screenshots deleted or not shown",
  "1 张截图已删除或不显示": "1 screenshot deleted or not shown",
  // 悬停预览卡：隐私模式 / NSFW 保护遮住的帧（屏幕文字、窗口标题不写出来）
  "这张截图可能含敏感内容，文字已按你的设置遮住": "This screenshot may be sensitive, so its text is hidden per your settings",
  "正在确认截图…": "Checking screenshot…",
  "截图预览": "Screenshot preview",
  "打开": "Open",
  "在时间线中定位": "Show in Timeline",
  "在动态里打开这一段": "Open this Moment",
  // 动态 chip、议程行的时段（D03）：没有标题时的提示
  "打开这段动态": "Open this Moment",
  "动态 {time}": "Moment {time}",
  "动态": "Moments",
  "网页 {domain}": "Web page {domain}",
  "停留 {n} 分钟": "Stayed {n} min",
  "用默认浏览器打开": "Open in your browser",
  // 应用使用时长图（A.4）
  "应用使用时长": "Time per app",
  "共 {d}": "Total {d}",
  "另外 {n} 个应用合计 {d}": "{n} more apps, {d} in total",
  "点一下：去时间线，只看 {app} 在这段时间": "Click to see only {app} in Timeline for this period",
  "正在生成图表…": "Drawing the chart…",
  "系列 {n}": "Series {n}",
  "{type} 图表": "{type} chart",
  // 页脚（A.4 页脚）
  "{n} 张截图": "{n} screenshots",
  "1 张截图": "1 screenshot",
  "{n} 段动态": "{n} Moments",
  "1 段动态": "1 Moment",
  "{n} 条网页": "{n} web pages",
  "1 条网页": "1 web page",
  "在右栏「来源」里看本轮": "See this turn in Sources",
  "在这里展开来源": "Show sources here",
  "收起来源": "Hide sources",
  "复制": "Copy",
  "已复制": "Copied",
  // 代码块（CodeBlock.tsx）的复制按钮
  "复制代码": "Copy code",
  "重新回答": "Regenerate",
  "更多": "More",
  "导出这条为 Markdown": "Export as Markdown",
  "存为快捷任务": "Save as quick task",
  "已存为快捷任务": "Saved as a quick task",
  "没能存为快捷任务": "Couldn't save the quick task",
  "本条详情": "Answer details",
  "模型": "Model",
  "用时": "Time",
  "用量": "Usage",
  "输入": "Input",
  "输出": "Output",
  "缓存": "Cached",
  "约 {cost}": "≈ {cost}",
  "{n} 秒": "{n}s",
  "这条回答没有记录用量": "No usage recorded for this answer",
  // 原地来源条（A.4 页脚）
  "动态 {n}": "Moments {n}",
  "网页记录 {n}": "Web pages {n}",
  "在右栏查看 ›": "Open in side panel ›",
  "逐张查看": "View one by one",
  "本回答的来源": "Sources for this answer",
  // 正文里引用的截图（AnswerFigures：焦点裁切、放大键、图注的当天位置刻度）
  "打开大图": "Open full size",
  "在当天的位置": "Time of day",
  "本段引用的截图": "Screenshots cited here",
  "还有 {n} 张 · 逐张查看": "{n} more · View one by one",
  "截图读不出来": "Couldn't load this screenshot",
  // 表格（超过 12 行时折叠）
  "显示全部 {n} 行": "Show all {n} rows",
  "只显示前 {n} 行": "Show first {n} rows",
  // 来源块
  "这段动态的标题不显示": "This Moment's title isn't shown",
  // 应用使用时长图：两段时间对比
  "{range}：{d}": "{range}: {d}",
  "细条 = {range}": "Thin bars = {range}",
  "新增": "New",
  "持平": "No change",
  "比 {range} 多 {d}": "{d} more than {range}",
  "比 {range} 少 {d}": "{d} less than {range}",
  "和 {range} 持平": "Same as {range}",
  "上一段时间": "the previous period",
  // 跟进建议（§5.8）
  "接着问": "Follow-up questions",
  "点击直接发送 · 按住 Alt 点击只填进输入框": "Click to send · Alt-click to just put it in the box",
  // 回答里 Markdown 脚注那一节的标题（只给读屏，界面上不显示）
  "脚注": "Footnotes",
} as Record<string, string>;
