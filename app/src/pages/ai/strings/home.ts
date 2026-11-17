/**
 * M6 Home 的英文词典：中文原文 → English（i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自规格附录 A.3（P0 里不成立的能力已按模块注释改写）。不要 import 任何东西。
 * 核心词典里已有、这里不重复的：删除。
 * 原来右栏「AI 能看到」的数据三行、能力清单、隐私弹层的文案随模块一起删了；还在用的「今天还没录到内容」挪到了 composer.ts。
 */
export default {
  // 问候 + 能力说明
  "早上好，想从屏幕记忆里找点什么？": "Good morning. What can I find for you?",
  "上午好，想从屏幕记忆里找点什么？": "Good morning. What can I find for you?",
  "下午好，想从屏幕记忆里找点什么？": "Good afternoon. What can I find for you?",
  "晚上好，想从屏幕记忆里找点什么？": "Good evening. What can I find for you?",
  "我能查你的截图、屏幕上的文字和动态，回答都附出处，也能把结果画成图表。":
    "I search your screenshots, on-screen text and Moments, show where every answer comes from, and can turn results into charts.",

  // 快捷任务
  "快捷任务": "Quick tasks",
  "我的模板": "My templates",
  "存为我的模板": "Save as template",
  "把常问的问题存起来，用 / 调出": "Keep a question you ask often; use / to bring it back",
  "点击填进输入框，补上内容再发送": "Click to put it in the box, add the details, then send",
  "先在输入框里写好要存的问题": "Type the question you want to save in the box first",
  "已存为模板「{title}」": "Saved as template \"{title}\"",
  "存模板失败": "Couldn't save the template",
  "还没有存过模板": "No templates yet",
  "在输入框里写好问题，再点「存为我的模板」": "Type a question in the box, then click Save as template",
  "删除模板「{title}」": "Delete template \"{title}\"",
} as Record<string, string>;
