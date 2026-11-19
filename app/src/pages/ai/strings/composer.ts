/**
 * M5 Composer 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A（A.5 输入框、A.3 快捷任务）。不要 import 任何东西。
 * 和别的模块共用的 key（本周 / 上周 / 段动态 / 快捷任务…）值保持一致。
 */
export default {
  // 时间范围（ScopeResolver）：chip、菜单
  "本周": "This week",
  "上周": "Last week",
  "自定义": "Custom",
  "一段动态": "A Moment",
  "{date} 至今": "Since {date}",
  "{date}至今": "Since {date}",
  // 「将带上：…」的各段（英文每段大写开头，像一串标签）
  "今天（{date}）": "Today ({date})",
  "昨天（{date}）": "Yesterday ({date})",
  "本周（{since} 起）": "This week (since {since})",
  "上周（{range}）": "Last week ({range})",
  "这张截图和上面的文字": "This screenshot and its text",
  "{n} 张截图和上面的文字": "{n} screenshots and their text",
  "时间线上的一段（{span}）": "A stretch of the timeline ({span})",
  "时间线上的一段": "A stretch of the timeline",
  "这段动态": "This Moment",
  "1 段动态": "1 Moment",
  "{n} 段动态": "{n} Moments",
  "动态「{title}」": "Moment \"{title}\"",
  "只看 {apps}": "{apps} only",
  "将带上：": "Will include: ",
  // 冲突提示
  "你提到「{word}」，但范围只有{scope}（{since} 起）。": "You mentioned \"{word}\", but the range is {scope} only (since {since}).",
  "你提到「{word}」，但范围只有{scope}（{range}）。": "You mentioned \"{word}\", but the range is {scope} only ({range}).",
  "这段时间": "this range",
  "一并查今天": "Include today",
  "一并查昨天": "Include yesterday",
  "一并查前天": "Include the day before",
  "一并查本周": "Include this week",
  "一并查上周": "Include last week",
  "一并查本月": "Include this month",
  "一并查上个月": "Include last month",
  "只看今天": "Today only",
  "只看昨天": "Yesterday only",
  "只看本周": "This week only",
  "只看上周": "Last week only",
  "只看这段时间": "This range only",
  "今天是{weekday}，「本周」只有今天（{date}）。": "Today is {weekday}, so \"this week\" is just today ({date}).",
  "改查上周（{range}）": "Use last week ({range})",

  // 输入框里：上下文卡、chip
  "来自时间线 · {when}": "From Timeline · {when}",
  "来自动态 · {when}": "From Moments · {when}",
  "来自搜索结果 · {when}": "From search · {when}",
  "收藏的截图 · {when}": "Saved screenshot · {when}",
  "改为加到当前对话": "Add to current chat instead",
  "查看这张截图": "View this screenshot",
  "搜索「{q}」": "Search \"{q}\"",
  "{app} 里的一段": "A stretch in {app}",
  "移除「{label}」": "Remove \"{label}\"",
  "范围 · {n} 个": "Scope · {n}",

  // 「+」菜单
  "添加内容和范围": "Add content and scope",
  "添加图片…": "Add image…",
  "也可以直接粘贴或拖进来": "or paste / drop it",
  "当前模型看不了图片": "This model can't read images",
  "当前模型看不了图片，图片没有加进来": "This model can't read images, so the image wasn't added",
  "收藏的截图": "Saved screenshots",
  "动态片段": "Moments",
  "时间范围": "Time range",
  "自定义…": "Custom…",
  "选一段日期": "Pick dates",
  "应用 · 今天用得最多": "Apps · most used today",
  "应用 · 今天": "Apps · today",
  "今天还没录到内容": "Nothing recorded today yet",
  "全部 {n} 个": "All {n}",
  "还没有收藏的截图": "No saved screenshots yet",
  "最近两天还没有整理好的动态": "No Moments from the last two days yet",
  "自定义时间范围": "Custom range",
  "上个月": "Previous month",
  "下个月": "Next month",
  "先点开始日，再点结束日": "Pick a start date, then an end date",
  "再点一下结束日（同一天点两下 = 只看那一天）": "Now pick the end date (the same day twice = just that day)",

  // 快捷任务 / 我的模板（/ 菜单；附录 A.3 + concept.md 偏差 5）
  "快捷任务": "Quick tasks",
  "我的模板": "My templates",
  "没有匹配的快捷任务": "No matching quick tasks",
  "删除这个模板": "Delete this template",
  "把输入框里的话存为模板": "Save what you typed as a template",
  "已存为我的模板，输入 / 就能找到": "Saved to My templates — type / to find it",
  "今日回顾": "Today's recap",
  "按时间顺序回顾今天做了什么": "What you did today, in order",
  "按时间顺序回顾一下我今天做了什么，每段写出用的应用和主要内容。":
    "Walk me through what I did today, in order. For each part, name the app and what it was about.",
  "时间都去哪了": "Where did my time go",
  "各应用用了多久，和上周比": "Time per app, compared with last week",
  "这周我在各个应用上分别花了多少时间？和上周比有什么变化？":
    "How much time did I spend in each app this week, and how does that compare with last week?",
  "找回画面或文字": "Find a screen or text",
  "描述记得的画面、文字或网页": "Describe what you remember seeing",
  "帮我找一个画面：": "Help me find a screen: ",
  "关于某人或某项目": "About a person or project",
  "串起相关的聊天、文档和网页": "Pull together related chats, docs and pages",
  "把和这个人或项目有关的聊天、文档和网页按时间串起来：":
    "Pull together the chats, docs and pages about this person or project, in time order: ",
  "待办与截止日期": "To-dos and deadlines",
  "找出没做完的事和截止时间": "Find unfinished things and due dates",
  "最近有哪些没做完的事和截止日期？每条写出在哪看到的、什么时候看到的。":
    "What unfinished things and deadlines have come up lately? For each, say where and when I saw it.",

  // 上下文圆环（附录 A.5「对话快满了 · 压缩」）
  "对话快满了": "Chat is getting long",
  "对话快满了 · 上下文已用 {p}%": "Chat is getting long · {p}% of context used",
  "上下文已用 {p}%。压缩后，前面的内容会变成一份摘要，AI 之后只看摘要。":
    "{p}% of the context is used. Condensing turns earlier messages into a summary, and AI reads only the summary from then on.",
  "立即压缩": "Condense now",
  "正在压缩…": "Condensing…",
  "回复结束后才能压缩": "Available after the reply",
  // 输入框上一直显示的上下文用量（用户反馈 2026-11-19）
  "上下文已用 {p}%": "{p}% of context used",
  "{used} / {cap} tokens": "{used} / {cap} tokens",
  "压缩后，前面的内容会变成一份摘要，AI 之后只看摘要。": "Condensing turns earlier messages into a summary, and AI reads only the summary from then on.",
  "查看模型上下文": "View model context",

  // 用户气泡
  "截图已删除": "Screenshot deleted",
} as Record<string, string>;
