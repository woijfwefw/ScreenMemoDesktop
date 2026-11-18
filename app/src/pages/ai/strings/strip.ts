/**
 * D03 时间带（TimeStrip / RangeBar）的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自 D03 规格附录 C（A 组）。不要 import 任何东西。
 * 已有、这里不再写的：{n} 天（核心「{n} d」）、没有记录（核心「Nothing recorded」）、其他（核心「Other」）、
 * 上周 / 本周（composer.ts「Last week / This week」）——核心词典最后铺、同 key 核心赢，在这里重写也不生效。
 */
export default {
  // 斜纹块里写的空白时长（< 72 小时）
  "{n} 小时": "{n} h",
  // 图例右侧三种标记
  "引用的截图": "Cited screenshots",
  "引用的动态": "Cited Moments",
  // 读屏：整条时间带（范围是 AI 在 timeline-v1 块里写的，或这一轮查过的时间段）
  "时间范围：{range}": "Time range: {range}",
  // 读屏：timeline-v1 块的围栏还没写完时的骨架
  "正在画时间带…": "Drawing the timeline…",
  // 6px 断口 / 斜纹块的悬停提示
  "{range} 没有记录（{dur}）": "No records {range} ({dur})",
} as Record<string, string>;
