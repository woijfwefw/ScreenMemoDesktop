/**
 * M2 Aside 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A（A.6 右栏、A.4 证据 / 页脚）。不要 import 任何东西。
 * 核心词典里已经有、这里直接用的：今天 / 昨天 / 动态 / 截图 / 网页记录 / 返回 / 概况 / 模型 / 用量 /
 * 输入 / 输出 / 推理 / 费用 / 上下文 / 关闭 / 在动态页打开 /
 * 今天 {time} / 昨天 {time} / {s} 秒 / {h} 小时 {m} 分。
 */
export default {
  // 外壳（A.6）
  "右栏": "Side panel",
  "来源": "Sources",

  // 来源（A.6 / A.4）
  "第 {n} 轮 · {time}": "Turn {n} · {time}",
  "第 {n} 轮": "Turn {n}",
  "1 张截图": "1 screenshot",
  "{n} 张截图": "{n} screenshots",
  "1 段动态": "1 Moment",
  "{n} 段动态": "{n} Moments",
  "1 条网页": "1 web page",
  "{n} 条网页": "{n} web pages",
  "逐张查看": "View one by one",
  "在时间线中定位": "Show in Timeline",
  "导出来源清单": "Export source list",
  "已导出来源清单": "Source list exported",
  "来源清单 · {title}": "Source list · {title}",
  "回答用到的截图、动态和网页会列在这里": "Screenshots, Moments and pages used in answers will show up here",
  "还没有回答。提问后，回答用到的截图、动态和网页会列在这里":
    "No answers yet. Once you ask, the screenshots, Moments and pages an answer uses will show up here",
  "在动态里打开这一段": "Open this Moment",
  "一段动态": "A Moment",
  "截图 {time} · {app}": "Screenshot {time} · {app}",
  "1 张截图已删除": "1 screenshot deleted",
  "{n} 张截图已删除": "{n} screenshots deleted",
  "停留 {n} 分钟": "Stayed {n} min",
  "停留不到 1 分钟": "Stayed under 1 min",
  "还有 {n} 段": "{n} more",
  "还有 {n} 张": "{n} more",
  "还有 {n} 条": "{n} more",
  "{m} 分 {s} 秒": "{m} min {s} s",

  // 本对话详情（A.6）
  "本对话详情": "Chat details",
  "开始时间": "Started",
  "轮数": "Turns",
  "总用时": "Total time",
  "缓存": "Cached",
  "约 {cost}": "≈ {cost}",
  "{n} tokens": "{n} tokens",
  "工具结果": "Tool results",
  "立即压缩": "Condense now",
  "压缩中…": "Condensing…",
  // 「模型上下文」选「下一轮（预计）」时正在压缩
  "正在压缩，压缩完再估算": "Estimates once condensing finishes",
  "导出整段对话…": "Export whole chat…",
  "删除对话": "Delete chat",
  "已导出整段对话": "Chat exported",
  "已导出：{path}": "Exported: {path}",
} as Record<string, string>;
