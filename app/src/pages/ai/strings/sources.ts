/**
 * D03 来源（SourcesSection / TurnAnchor / 页内动态抽屉 / 页脚「来源 ›」）的英文词典：中文原文 → English
 * （i18n.ts 合并进 EN；核心词典里已有的 key 以核心为准）。
 * 只放这个模块自己的界面文案；文案来自 D03 规格附录 C（D 组）。不要 import 任何东西。
 * 已有、直接复用、不在这里重写的：来源、收起来源、本回答的来源、在这里展开来源、在右栏「来源」里看本轮、{n} 帧、
 * {h} 小时 {m} 分、{h} 小时、{m} 分钟、用时 {d}、动态、截图、网页记录、这段动态的标题不显示、正在确认截图…、
 * {n} 张截图已删除或不显示、截图 {time} · {app}、截图 {time}、停留 {n} 分钟、用默认浏览器打开、正在加载…
 * （同 key 核心赢，在这里重写也不生效；sourcesCopy.test 断言它们都有英文）。
 */
export default {
  /* ---------- 来源头 ---------- */
  "滚轮缩放 · 拖动平移": "Scroll to zoom · Drag to pan",
  /* ---------- 说明行：{link} 是打开过程列表的按钮（「用时 3 分 11 秒」） ---------- */
  "这里只列回答里引用的；查过的全部内容在 {link} 里。": "Only what the answer cites is listed here. Everything that was checked is under {link}.",
  "回答没有直接引用；这里列的是查过的内容。": "The answer doesn't cite anything directly; this lists what was checked.",
  /* 用时不知道时（老消息没记计时）链接写这个 */
  "处理过程": "Steps",
} as Record<string, string>;
