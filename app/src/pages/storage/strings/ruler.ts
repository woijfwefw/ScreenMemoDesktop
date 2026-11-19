/** 存储页（ruler）的英文词典：中文原文 → English。i18n.ts 经 strings/index.ts 合并进 EN。不要 import 任何东西。 */
export default {
  /* 标题行 */
  "存储刻度": "Storage ruler",
  "每天一根柱子 · {first} 第一帧到现在 · {n} 帧": "One bar per day · from the first frame on {first} to now · Frames: {n}",
  "每周一根柱子 · {first} 第一帧到现在 · {n} 帧": "One bar per week · from the first frame on {first} to now · Frames: {n}",
  "刻度范围": "Range",
  "纵轴": "Measure",
  "{n} 个月": "{n} mo",
  "{n} 年": "{n} yr",

  /* 图例 */
  "原图": "Original",
  "已压缩": "Compressed",
  "压缩前": "Before compression",
  // 前面紧跟着数字，英文要空一格（中文全角括号不空）
  "（估算）": " (estimate)",
  "下次维护处理": "Handled at next maintenance",
  "收藏 {n} 帧（不压缩也不删除）": "Favorite frames: {n} (never compressed or deleted)",
  "收藏 {n} 帧": "Favorite frames: {n}",
  "还没有记录。开始录制后，这里每天会长出一根柱子。": "No records yet. Once recording starts, a new bar appears here every day.",

  /* 图区 */
  "存储刻度：每天一根柱子（← → 换一天，Home / End 到最早 / 今天，Enter 打开那天）":
    "Storage ruler: one bar per day (← → to change day, Home / End for the earliest day / today, Enter to open that day)",
  "存储刻度：每周一根柱子（← → 换一周，Home / End 到最早 / 今天，Enter 打开那周最后一天）":
    "Storage ruler: one bar per week (← → change week, Home / End earliest / today, Enter opens the last day of that week)",
  "压缩 · {n} 天前": "Compress · older than {n} days",
  "压缩 · 1 年前": "Compress · older than 1 year",
  "压缩 · {n} 年前": "Compress · older than {n} years",
  "过期 · {n} 天前": "Expire · older than {n} days",
  "过期 · 1 年前": "Expire · older than 1 year",
  "过期 · {n} 年前": "Expire · older than {n} years",
  "→ 下次省 ≈ {size}": "→ next run saves ≈ {size}",
  "已省 ≈ {size}": "saved so far ≈ {size}",
  "→ 下次释放 {size}": "→ next run frees {size}",
  "留 {n} 帧收藏": "favorite frames kept: {n}",
  "没有到期的记录": "Nothing has expired yet",
  "没有要压缩的截图": "Nothing to compress yet",
  "压缩线在最早的记录之前": "The compression line is before the earliest record",
  "过期线在最早的记录之前": "The expiry line is before the earliest record",
  "全部记录都会留着": "Every record is kept",
  "正在计算…": "Calculating…",
  "没法计算这次维护会处理什么": "Couldn't work out what the next maintenance would process",
  "记录满 14 天后显示完整的刻度和估算": "The full ruler and estimates appear after 14 days of records",
  /* 状态带：放不下时依次换短的 */
  "已压缩 · {n} 天 · {size}": "Compressed · days: {n} · {size}",
  "已压缩 · {n} 天": "Compressed · days: {n}",
  "原图 · {n} 天 · {size}": "Original · days: {n} · {size}",
  "原图 · {n} 天": "Original · days: {n}",
  "将压缩 · {n} 帧 · 省 ≈ {size}": "To compress · frames: {n} · saves ≈ {size}",
  "将压缩 · {n} 帧": "To compress · frames: {n}",
  "将压缩": "To compress",
  "将删除 · {n} 帧 · {size}": "To delete · frames: {n} · {size}",
  "将删除 · {n} 帧": "To delete · frames: {n}",
  "将删除": "To delete",

  /* 提示框 */
  "压缩前（估算）": "Before compression (estimate)",
  "下次维护：压缩 {n} 帧，省 ≈ {size}": "Next maintenance: compress frames: {n}, saves ≈ {size}",
  "下次维护：压缩 ≈ {n} 帧，省 ≈ {size}": "Next maintenance: compress frames: ≈ {n}, saves ≈ {size}",
  "下次维护：删除 {n} 帧": "Next maintenance: delete frames: {n}",
  "下次维护：删除 ≈ {n} 帧": "Next maintenance: delete frames: ≈ {n}",
  "每周一根：这一周合在一起": "One bar per week: this week combined",

  /* 维护区 */
  "当前：{a}，{b}；{c}。": "Now: {a}, {b}; {c}.",
  "{n} 天前的截图压缩到约 {kb} KB（文字照样能搜到）":
    "screenshots older than {n} days are compressed to about {kb} KB (text stays searchable)",
  "1 年前的截图压缩到约 {kb} KB（文字照样能搜到）":
    "screenshots older than 1 year are compressed to about {kb} KB (text stays searchable)",
  "{n} 年前的截图压缩到约 {kb} KB（文字照样能搜到）":
    "screenshots older than {n} years are compressed to about {kb} KB (text stays searchable)",
  "截图不压缩": "screenshots are not compressed",
  "{n} 天前的记录会被删除": "records older than {n} days are deleted",
  "1 年前的记录会被删除": "records older than 1 year are deleted",
  "{n} 年前的记录会被删除": "records older than {n} years are deleted",
  "记录永不过期": "records never expire",
  "收藏的截图不压缩也不删除": "favorite screenshots are never compressed or deleted",
  "收藏的截图也照常压缩和删除": "favorite screenshots are compressed and deleted like the rest",
  "撤销更改": "Undo change",
  "下次维护：{what}": "Next maintenance: {what}",
  "压缩 {n} 帧（{size} → ≈ {after}）": "compress frames: {n} ({size} → ≈ {after})",
  "删除 {m} 帧和 {w} 条网页记录（{size}）": "delete frames: {m} and web records: {w} ({size})",
  "删除 {m} 帧（{size}）": "delete frames: {m} ({size})",
  "收藏的 {k} 帧保留": "favorite frames kept: {k}",
  "没有需要处理的记录": "Nothing to process",
  "还没维护过": "Never maintained yet",
  "上次维护 {time}": "Last maintenance {time}",
  "压缩了 {n} 帧": "frames compressed: {n}",
  "删除了 {n} 帧": "frames deleted: {n}",
  "，腾出 {size}": ", freed {size}",
  "将永久删除 {from}–{to} 的 {n} 帧截图和它们的文字记录，以及这段时间的 {w} 条网页记录，腾出 {size}。":
    "This permanently deletes the screenshots from {from}–{to} (frames: {n}) with their text, plus the web records from that period ({w}), freeing {size}. ",
  "将永久删除 {from}–{to} 的 {n} 帧截图和它们的文字记录，腾出 {size}。":
    "This permanently deletes the screenshots from {from}–{to} (frames: {n}) with their text, freeing {size}. ",
  "收藏的 {k} 帧保留。": "Favorite frames are kept ({k}). ",
  "删除后无法恢复。": "This can't be undone.",
  "没有到期的记录要删除。": "No expired records to delete.",
  "删除 {n} 帧并维护": "Delete frames: {n} and run",
} as Record<string, string>;
