/** 存储页（footprint）的英文词典：中文原文 → English。i18n.ts 经 strings/index.ts 合并进 EN。不要 import 任何东西。 */
export default {
  "每一个字节": "Every byte",
  "ScreenMemo 一共 {total} · 条长按占比，从 0 开始": "ScreenMemo uses {total} in all · bar length is the share of the total, from 0",
  "每一项占用（←/→ 切换，Home / End 到第一项 / 最后一项）": "Space used by each item (← → to move, Home / End for the first / last item)",

  "截图 · 原图": "Screenshots · original",
  "截图 · 已压缩": "Screenshots · compressed",
  "数据库": "Database",
  "数据库日志": "Database log",
  "缩略图缓存": "Thumbnail cache",
  "旧数据库备份": "Old database backups",
  "应用缓存": "App cache",
  "OCR 模型": "OCR models",

  "{n} 帧，原画质": "Frames: {n} · original quality",
  "{n} 帧，平均每帧 {size}": "Frames: {n} · {size} each on average",
  "OCR 文字、全文索引、应用和窗口信息": "OCR text, the full-text index, app and window info",
  "WAL，会自动写回数据库": "WAL; written back into the database automatically",
  "列表里的小图，清空后按需重建": "Small images in lists; rebuilt as needed after clearing",
  "界面和网页内核的缓存": "Caches for the interface and web engine",
  "在本机识别文字用": "Used to recognise text on this device",
  "日志、设置等": "Logs, settings and so on",
  "没有旧备份": "No old backups",
  "升级前自动留的副本": "Copies kept automatically before upgrades",
  "升级前自动留的副本，{n} 个，最早 {date}": "Copies kept automatically before upgrades · Files: {n} · oldest {date}",

  "清空": "Clear",
  "删除…": "Delete…",
  "正在清空…": "Clearing…",
  "正在删除…": "Deleting…",
  "已腾出 {size}": "Freed {size}",
  "已清空": "Cleared",
  "{n} 个文件正在使用，先跳过了": "Files in use, skipped: {n}",
  "{n} 个备份正在使用，没能删除": "Backups in use, not deleted: {n}",
  "没能清空缩略图缓存：": "Couldn't clear the thumbnail cache: ",
  "没能清空应用缓存：": "Couldn't clear the app cache: ",
  "没能删除旧数据库备份：": "Couldn't delete the old database backups: ",

  "删除旧数据库备份": "delete old database backups",
  "确认删除旧数据库备份": "Confirm deleting old database backups",
  "删除 {n} 个升级前的数据库备份（{size}）？当前数据库不受影响，删除后无法恢复。":
    "Delete the database backups made before upgrades (files: {n}, {size})? Your current database isn't affected. This can't be undone.",

  "共 {n} 字节": "Bytes: {n}",

  "可以马上腾出 {x}：{what}。不影响任何截图和文字记录。": "You can free up {x} right now: {what}. No screenshots or text records are affected.",
  "清空缩略图缓存和应用缓存": "clear the thumbnail and app caches",
  "清空缩略图缓存": "clear the thumbnail cache",
  "清空应用缓存": "clear the app cache",
  "{a}、{b}": "{a}, and {b}",
} as Record<string, string>;
