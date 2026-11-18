/**
 * token 估算的唯一口径（纯函数、没有依赖）：上下文预算（budget.ts：进度条、自动压缩）、模型上下文的抓取（contextRecorder.ts）
 * 和视图（pages/ai/contextView.ts）都从这里取，同一段文字在圆环、进度条、「模型上下文」里算出来是同一个数。
 *
 * 没有 tokenizer：一律 UTF-8 字节 ÷ 4 向上取整（安卓 PromptBudget / Codex 同款启发式）。中文会少估约 10–20%，
 * 所以界面上一律写「≈」；有效上限另外用 CJK_SAFETY 收紧。
 */

const encoder = new TextEncoder();

/** UTF-8 字节数 */
export const utf8Bytes = (text: string): number => encoder.encode(text).length;

/** 字节数 → 估算 tokens（÷ 4 向上取整） */
export const tokensOfBytes = (bytes: number): number => Math.ceil(Math.max(0, bytes) / 4);

/** UTF-8 字节数 / 4 —— 与安卓 PromptBudget 同一套启发式 */
export function estimateTokens(text: string): number {
  return tokensOfBytes(utf8Bytes(text));
}

/** 一张输入图片按这么多 tokens 预留（不按 base64 长度算；1280 像素的 JPEG 实际一般 1.5k 左右，看服务商） */
export const IMAGE_TOKENS = 1_000;
/** 非图片附件（文件 part）预留 */
export const FILE_TOKENS = 24;
/** 中文输入按字节/4 估算偏低，有效上限 = 模型窗口 ÷ 这个系数（安卓 CJK 默认值） */
export const CJK_SAFETY = 1.2;
/** 超过有效上限的这个比例就自动压缩（安卓 autoCompactTriggerTokens = cap × 0.9） */
export const COMPACT_RATIO = 0.9;
