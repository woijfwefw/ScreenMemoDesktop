/**
 * AI 助手页（设计 R）给页面外面用的出口：App.tsx（标题栏插槽、问 AI）和 M7（时间线 / 动态 / 查看器的「问 AI」按钮）从这里拿。
 * 页面入口仍是 src/pages/Ai.tsx。
 * 注意：从外面引用要写 "…/pages/ai/index"（或具体文件，例如 "…/pages/ai/types"）——Windows / macOS 文件名不分大小写，
 * 写 "./pages/ai" 会被解析成 pages/Ai.tsx。
 */
export { AiTitlebarSlot } from "./context";
export type { AskAiContext, DraftOrigin } from "./types";
