/**
 * 「本对话详情」里「模型上下文」一节（ModelContext.tsx / contextView.ts）和回答页脚 ⋯ 菜单那一项的英文词典：中文原文 → English
 * （i18n.ts 合并进 EN；核心词典、别的模块已有的 key 以已有的为准，这里不重复写）。不要 import 任何东西。
 * 直接复用、这里不写的：工具结果 / 第 {n} 轮 / 第 {n} 轮 · {time}（aside）、范围（shared）、，（process）、
 * 展开全文 / 收起 / 正在读取… / 1 步 / {n} 步（核心）、交给 AI 的内容（process）。
 * 「参数」核心里译成 "Input"，参数说明另起「参数：{list}」。
 */
export default {
  // 入口、选择器
  "模型上下文": "Model context",
  "查看这一轮的模型上下文": "View model context for this turn",
  "选择轮次": "Choose a turn",
  "第 {n} 轮 · {time} · 没有记录": "Turn {n} · {time} · not recorded",
  "第 {n} 轮 · 没有记录": "Turn {n} · not recorded",
  "下一轮（预计）": "Next turn (estimate)",

  // 总量
  "你问：{q}": "You asked: {q}",
  "≈ {n} tokens": "≈ {n} tokens",
  "占模型上下文窗口 {p}": "{p} of the model's context window",
  "服务商报告：第一次 {a} · 最后一次 {b} tokens": "Provider reported {a} tokens for the first request, {b} for the last",
  "服务商报告：{n} tokens": "Provider reported {n} tokens",
  "这一轮发给 AI {n} 次，每次都带着前面的内容；「用量」里的输入是这 {n} 次的总和":
    "This turn went to the AI {n} times, each carrying everything before it; Input under Usage adds all {n} together",
  "到这里会自动压缩": "Auto-condenses here",
  "合计没算「{name}」：那部分大小不知道": "The total leaves out \"{name}\" because its size is unknown",
  "token 数按字数估算，和服务商的计数会有出入": "Token counts are estimated from text length and may differ from the provider's",
  "不知道": "Unknown",
  "这里只算对话内容；下面的模型上下文还包括给 AI 的说明和工具":
    "This counts only the conversation; Model context below also includes the AI's instructions and tools",
  "这里按存下的全部对话估算；下面的模型上下文只算 AI 实际收到的部分":
    "This estimates everything saved in the chat; Model context below counts only what the AI actually receives",

  // 段名、计数
  "{cli} 自己加的": "Added by {cli}",
  "给 AI 的说明": "Instructions for the AI",
  "AI 可以用的工具": "Tools the AI can use",
  "1 个": "1 tool",
  "{n} 个": "{n} tools",
  "压缩摘要": "Condensed summary",
  "之前的对话": "Earlier messages",
  "1 轮": "1 turn",
  "{n} 轮": "{n} turns",
  "这一轮你发的": "What you sent this turn",
  "{cli} 报告": "reported by {cli}",

  // 原文
  "AI 收到的就是这段原文": "This is the exact text the AI received",
  "这段说明是中文写的；AI 会按你的界面语言回答": "These instructions are written in Chinese; the AI still answers in your language",
  "工具说明是中文写的，这里照发给 AI 的原文显示": "Tool descriptions are written in Chinese and shown exactly as sent to the AI",
  "原文没有留下": "The original text wasn't kept",
  "原文太长，只存下了前面一部分": "This text was too long, so only the beginning was kept",
  "没能读取原文": "Couldn't load the text",
  "这份摘要后来又压缩过一次，原文没有留下": "This summary was condensed again later, so its text wasn't kept",

  // 工具目录
  "参数：{list}": "Parameters: {list}",
  "没有参数": "No parameters",
  "{name}（{desc}）": "{name} ({desc})",
  "文字": "text",
  "数字": "number",
  "整数": "whole number",
  "是或否": "yes or no",
  "列表": "list",
  "对象": "object",
  "几种之一": "one of several types",
  "其他类型": "other",
  "必填": "required",
  "可选值：{list}": "one of: {list}",
  "你装的技能": "Your skill",
  "外接 MCP": "External MCP",
  "{cli} 没把这些工具说明放在开头；AI 用到时自己去读，读到的内容算在「工具结果」里":
    "{cli} doesn't put these tool descriptions up front; the AI reads them when it needs them, and what it reads counts under Tool results",

  // CLI 自己加的
  "{cli} 在 ScreenMemo 发的内容之外，还加了它自己的基础说明、工具说明和环境说明。读文件、跑命令这些能力 ScreenMemo 已经关掉，但这些说明仍会发给 AI。ScreenMemo 看不到这部分原文。":
    "{cli} adds its own base instructions, tool descriptions and environment notes on top of what ScreenMemo sends. ScreenMemo has turned off its file and command access, but these descriptions still go to the AI. ScreenMemo can't see that text.",
  "大小 = {cli} 报告的第一次请求，减去 ScreenMemo 估算的自己那部分，所以也含估算误差":
    "Size = the first request {cli} reported, minus ScreenMemo's own estimated share, so it also absorbs estimation error",
  "大小按上一轮实测": "Size measured on the previous turn",
  "大小不知道：这个版本的 {cli} 没有报告每次请求的用量": "Size unknown: this version of {cli} doesn't report per-request usage",
  "模型窗口 {n}（{cli} 报告）": "Model window {n} (reported by {cli})",

  // 之前的对话
  "之前查到的内容每一轮都会再发一遍": "Earlier tool results are sent again every turn",
  "本机 CLI 模型只收到之前对话的文字，不带之前的工具结果": "Local CLI models get only the text of earlier messages, not earlier tool results",
  "更早的 1 轮还没载入": "1 earlier turn not loaded yet",
  "更早的 {n} 轮还没载入": "{n} earlier turns not loaded yet",
  "更早的 1 轮": "1 earlier turn",
  "更早的 {n} 轮": "{n} earlier turns",
  "当时查到的内容 · 1 项": "What it looked up · 1 item",
  "当时查到的内容 · {n} 项": "What it looked up · {n} items",
  "带 1 张图片": "With 1 image",
  "带 {n} 张图片": "With {n} images",
  "你问": "You asked",
  "AI 答": "AI answered",
  "（只有回答）": "(answer only)",
  "在过程里看": "Show in steps",
  "之前没有对话": "No earlier messages",

  // 这一轮你发的
  "你写的话": "Your message",
  "发送时间（自动附上）": "Send time (added automatically)",
  "1 张图片": "1 image",
  "{n} 张图片": "{n} images",
  "附件": "Attachments",
  "你下一句话会加在这里": "Your next message goes here",

  // 工具结果
  "AI 每一步写下的思路和调用": "The AI's own notes and calls from earlier steps",
  "另外 1 次调用": "1 more call",
  "另外 {n} 次调用": "{n} more calls",
  "下面每一步的数字是交给 {cli} 的大小": "Each step below shows the size handed to {cli}",
  "很长的结果 {cli} 可能会截短": "{cli} may shorten very long results",
  "AI 在 {cli} 里写小脚本调用工具，只把需要的部分打印给自己看；很长的会截掉中间":
    "In {cli}, the AI calls tools from small scripts and prints only what it needs; very long output gets cut in the middle",
  "这一轮没有调用工具": "No tools were called this turn",

  // 状态
  "这一轮没有记录模型上下文": "This turn's model context wasn't recorded",
  "只有这次更新之后的新回答才会记录。想知道这段对话现在有多大，可以看下一轮会发什么。":
    "Only answers after this update are recorded. To see how big this chat is now, check what the next turn will send.",
  "看下一轮会发什么": "See what the next turn sends",
  "按现在的设置和对话估算：你再发一句时，AI 会收到这些": "Estimated from your current settings and this chat: what the AI gets when you send your next message",
  "正在估算…": "Estimating…",
  "还没有选模型，没法估算": "No model selected, so nothing to estimate",
  "没能估算": "Couldn't estimate",
  "等这一轮回答完再估算": "Estimates once the current answer finishes",
  "还在进行，数字会随着每一步更新": "Still running; numbers update with each step",
} as Record<string, string>;
