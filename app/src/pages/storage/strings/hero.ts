/** 存储页（hero）的英文词典：中文原文 → English。i18n.ts 经 strings/index.ts 合并进 EN。不要 import 任何东西。 */
export default {
  // 头条第一行：时长写成「N-day / N-month / N-year」形容词，英文不用分单复数
  "{n} 天的屏幕记忆，共占 {size}": "Your {n}-day screen memory takes up {size}",
  "{n} 个月的屏幕记忆，共占 {size}": "Your {n}-month screen memory takes up {size}",
  "{n} 年的屏幕记忆，共占 {size}": "Your {n}-year screen memory takes up {size}",
  "屏幕记忆共占 {size}": "Screen memory takes up {size}",

  // 右上角：维护状态
  "自动维护已关闭": "Automatic maintenance off",
  // {time}：今天 / 昨天用核心词典的「今天 {time}」「昨天 {time}」（句中首字母小写）
  "上次 {time}": "Last run {time}",
  // 和刻度卡（strings/ruler.ts）同一条、同一个译法
  "还没维护过": "Never maintained yet",

  // 第二行：还能记多久
  "记录满 {need} 天后开始估算还能记多久（已记录 {n} 天）":
    "How long you can keep recording is estimated once there are {need} days of records (days recorded: {n})",
  "最近 {n} 天没有新的记录，占用不会再涨。": "No new records in the last {n} days, so usage won't grow.",
  "按现在的设置，占用会稳定在约 {size}，不会写满磁盘。":
    "With the current settings, usage will level off at about {size} and won't fill the disk.",
  // 天数可能是 1：英文写成「名词: 数字」
  "可用的 {free} 大约还能记 {n} 天，到 {date}左右。": "The {free} available will last until around {date} (days left: about {n}).",
  "可用的 {free} 大约还能记 {n} 个月，到 {date}左右。": "The {free} available will last about {n} months, until around {date}.",
  "可用的 {free} 大约还能记 {n} 年，到 {date}左右。": "The {free} available will last about {n} years, until around {date}.",
  "可用的 {free} 够记 5 年以上。": "The {free} available will last more than 5 years.",
  "磁盘快满了": "Disk almost full",
  "读不到数据所在磁盘的可用空间，暂时没法估算还能记多久。":
    "Can't read the free space on the data disk, so there's no estimate of how long you can keep recording.",

  // 第三行：依据
  "按近 {w} 天的节奏估算：平均每天 {frames} 帧、{bytes}；{policy}。只算 ScreenMemo 自己的增长。":
    "Estimated from the last {w}-day window: {bytes} a day on average (frames: {frames}); {policy}. Only ScreenMemo's own growth is counted.",
  "近 {w} 天平均每天 {frames} 帧、{bytes}；{policy}。":
    "Last {w}-day window: {bytes} a day on average (frames: {frames}); {policy}.",
  "{n} 天后压缩": "compress after {n} days",
  "1 年后压缩": "compress after 1 year",
  "{compress}、{expire}": "{compress}, {expire}",
  "不压缩、{expire}": "no compression, {expire}",
  "（自动维护关着，要手动维护才会这样）": " (automatic maintenance is off, so this only happens when you run maintenance yourself)",

  // 整盘分段条
  "其他文件": "Other files",
  "可用": "Free",
  "（截图 {size}）": " (screenshots {size})",
  "90 天后约 +{size}": "In 90 days: about +{size}",
  "90 天后约 −{size}": "In 90 days: about −{size}",
  "90 天内会用完可用空间": "Free space runs out within 90 days",
  "数据所在磁盘 · 共 {size}": "Data disk · {size} total",
  "数据所在磁盘的占用（← → 切换分段）": "Data disk usage (← → to move between segments)",
  "数据库、缓存和其他": "Database, caches and other",
  "{bytes} 字节 · 占整盘 {pct}": "Bytes: {bytes} · {pct} of the disk",
  "这块磁盘上 ScreenMemo 以外的文件": "Files on this disk other than ScreenMemo's",
  "90 天后约": "In 90 days, about",
  "估算：按近 {w} 天的节奏和现在的维护设置": "Estimate from the last {w}-day window and the current maintenance settings",
  "超过了现在的可用空间": "More than the free space left",
  "90 天后约剩 {size}": "About {size} left in 90 days",
} as Record<string, string>;
