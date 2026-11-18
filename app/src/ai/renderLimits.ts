/**
 * 回答渲染器的技术上限（纯常量，没有依赖）：渲染器（pages/ai 的 AnswerFigures / remarkFigures / AnswerFooter / timeAxis，ai/render 的 stats）
 * 和提示词（agent.ts buildInstructions 的组件目录）都从这里取，改一处两边一起变——提示词告诉模型的上限永远是界面真实的上限（fix2 复核 F4）。
 */

/** 单独一行的截图引用：一行最多并排几张大图（其余折成「还有 N 张」） */
export const FIGS_SHOWN = 2;
/** 整条回答最多画几张大图（按单独一行的引用在正文里的先后数；之后的只显示时刻 chip） */
export const FIG_MAX = 8;
/** chart-v1 的 stats：最多显示前几项 */
export const STATS_MAX = 4;
/** followups-v1：回答下方最多几个跟进按钮 */
export const MAX_FOLLOWUPS = 3;
/** timeline-v1：时间带的范围最长几天（覆盖查询的上限；写得更长时只留最后这么多天） */
export const STRIP_MAX_DAYS = 62;
