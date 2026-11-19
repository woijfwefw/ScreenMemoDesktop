/** 存储页（apps）的英文词典：中文原文 → English。i18n.ts 经 strings/index.ts 合并进 EN。不要 import 任何东西。 */
// 复用 CORE_EN 里已有的：应用 · 占用 · 占比 · 帧数 · 近 30 天 · 最近 · 今天 · 收起 · 没有记录 · 还没有任何记录 ·
// 今天 {time} · 昨天 {time} · {m}月{d}日 · 近 30 天 {d} 天有记录，共 {n} 帧
export default {
  "按应用": "By app",
  "{n} 个应用 · 截图共 {size} · 颜色同时间线": "Apps: {n} · Screenshots: {size} · Same colours as the timeline",
  "在应用页查看 →": "View in Apps →",
  "按应用：↑↓ 换应用，←→ 换日期": "By app: ↑↓ change app, ←→ change day",
  "其余 {n} 个应用": "Other apps: {n}",
  "其余 {n} 个应用 · {size}": "Other apps: {n} · {size}",
  "{n} 帧 · {size}": "Frames: {n} · {size}",
  "还没开始记录": "Not recording yet",
} as Record<string, string>;
