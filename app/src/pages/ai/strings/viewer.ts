/**
 * M7 Viewer 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A。不要 import 任何东西。
 * 范围：查看器（timeline/Viewer.tsx）、只读活动条（timeline/Scrubber.tsx）、时间线 / 今日动态 / 动态卡片和抽屉上的「问 AI」。
 */
export default {
  // 「问 AI」入口（查看器、时间线小时段、搜索结果条、今日动态、动态卡片和抽屉）
  "问 AI": "Ask AI",
  "开一个新对话，带上这张截图": "Start a new chat with this screenshot",
  "显示原图后才能问 AI": "Reveal the original to ask AI about it",
  "就这段动态问 AI": "Ask AI about this Moment",
  "问 AI：{title}": "Ask AI: {title}",
  "就 {from}–{to} 这一段问 AI": "Ask AI about {from}–{to}",
  "开一个新对话，带上「{q}」和最前面的 {n} 条结果": "Start a new chat with \"{q}\" and the top {n} results",

  // 查看器：去别处看这一刻（附录 A.4「在时间线中定位 · 打开那一段动态」）
  "在时间线中定位": "Show in Timeline",
  "打开那一段动态": "Open this Moment",
  "关掉查看器，在时间线里找到这一刻": "Close the viewer and find this moment in Timeline",

  // 查看器：原有界面文案
  "帧详情 · {app} {time}": "Frame details · {app} {time}",
  "无法加载这张截图（文件可能已被清理）": "Couldn't load this screenshot (the file may have been cleaned up)",
  "隐私与 NSFW 保护": "Privacy & NSFW protection",
  "NSFW 保护": "NSFW protection",
  "{label}已模糊": "{label}: blurred",
  "{label}已显示": "{label}: shown",
  "显示原图": "Reveal original",
  "重新模糊": "Blur again",
  "上一帧": "Previous frame",
  "下一帧": "Next frame",
  "图片缩放": "Image zoom",
  "缩小": "Zoom out",
  "放大": "Zoom in",
  "恢复 100%": "Reset to 100%",
  "适应窗口": "Fit to window",
  "适应": "Fit",
  "切换": "Switch",
  "已收藏": "In Favorites",
  "这一帧没有识别到文字": "No text was recognized in this frame",
  "显示原图后才能复制识别文字": "Reveal the original to copy its text",
  "复制识别出的文字": "Copy the recognized text",
  "复制文字": "Copy text",
  "在文件管理器中显示这张截图": "Show this screenshot in the file manager",
  "无法打开": "Couldn't open",
  "打开所在文件夹": "Show in folder",
  "帧信息": "Frame info",
  "OCR 文本": "OCR text",
  "备注": "Note",
  "会进入全文检索": "Included in full-text search",
  "给这一帧写点什么，方便以后搜到它…": "Write something about this frame so you can find it later…",
  "信息": "Info",
  "帧 ID": "Frame ID",
  "识别文本": "Recognized text",
  "复制": "Copy",
  "显示原图后可查看识别文字": "Reveal the original to see the recognized text",
  "{n} 行 · 已建立全文索引": "{n} lines · indexed for full-text search",
  "命中「{q}」{n} 处": "{n} matches for \"{q}\"",
  "命中 {n} 处": "{n} matches",

  // 只读活动条（AI 页 S1 数据卡）
  "当日活动 · 点一段用它当提问范围（← → 切换小时，Enter 选这一小时）":
    "Day activity · click a stretch to ask about it (← → change hour, Enter picks that hour)",
  "当日活动 · 每 10 分钟帧数，按应用着色（← → 切换小时）": "Day activity · frames per 10 minutes, colored by app (← → change hour)",
  "点一下用这一段提问": "Click to ask about this stretch",
  "松开用这一段提问": "Release to ask about this stretch",
  "按 Enter 用这一小时提问": "Press Enter to ask about this hour",
} as Record<string, string>;
