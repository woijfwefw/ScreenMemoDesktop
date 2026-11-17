/**
 * 套件（app/src/ui）自带文案的英文词典：中文原文即 key，和 i18n.ts 的约定一样。
 * i18n.ts 合并英文词典时把它铺在核心词典之前（同一个 key 以核心为准，全应用一句中文只有一种英文）。
 * 套件组件里出现的每一句文案都要在这里有英文。
 */
export const UI_EN: Record<string, string> = {
  "关闭": "Close",
  "图片预览": "Image preview",
};
