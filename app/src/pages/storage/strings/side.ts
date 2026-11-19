/** 存储页（side）的英文词典：中文原文 → English。i18n.ts 经 strings/index.ts 合并进 EN。不要 import 任何东西。 */
export default {
  // 设备与位置（「打开」「管理」「{n} 帧」沿用 CORE_EN）
  "设备与位置": "Devices and location",
  "未命名设备": "Unnamed device",
  "全部截图": "All screenshots",
  "网页记录 {n} 条": "Browsing records: {n}",
  "{date} 起": "since {date}",
  "数据位置": "Data location",

  // 一周里的记录时段（「没有记录」沿用 CORE_EN）
  "一周里的记录时段": "Recording times in a week",
  "最集中：{day} {from}–{to} 时": "Busiest: {day} {from}:00–{to}:00",
  "一周里的记录时段：每格一小时，按帧数分 5 档（← → ↑ ↓ 移动，Home / End 到一天的头尾）":
    "Recording times in a week: one cell per hour, 5 levels by frame count (← → ↑ ↓ to move, Home / End for the start or end of a day)",
  "一周七天合计": "Total across all seven weekdays",
  "全部历史里每个{day}的这一小时合计": "This hour summed over every {day} in your history",
  "少": "Fewer",
  "多": "More",
  "按帧数分 5 档": "5 levels by frame count",
  "空格 = 没有记录": "Empty = nothing recorded",
} as Record<string, string>;
