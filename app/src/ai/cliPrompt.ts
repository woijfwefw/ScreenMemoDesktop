/**
 * 本机 CLI 模型（Claude Code / Codex CLI）一轮交给 CLI 的文字是怎么拼的：系统提示单独一段、对话压成纯文字、本轮附图另加一句说明。
 * 纯函数（不 import platform / i18n）：cliModel.ts 发请求时用，「模型上下文」的抓取和「下一轮（预计）」（contextRecorder.ts、Ai.tsx）
 * 用同一份，量出来的就是真正交给 CLI 的那几段。
 */

/** 系统消息的文字（工具轮次单独交给 CLI：Claude 写进 system.md，Codex 走 developerInstructions） */
export function systemText(prompt: readonly any[]): string {
  return prompt
    .filter((m) => m.role === "system")
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n"),
    )
    .filter((text: string) => text.trim())
    .join("\n\n");
}

export const isImagePart = (p: any) => p?.type === "file" && String(p.mediaType ?? "").startsWith("image/");

/** 历史消息里的图片附件在文字里只留这一句（本轮的图片走 prepareRequest 落盘后单独附上） */
export const IMAGE_PLACEHOLDER = "（该消息带了一张图片附件）";

/**
 * 一条消息压成的那一段（flattenPrompt 用「\n\n」把各段接起来）：「用户：…」「助手：…」，系统消息原样；
 * 没有文字的（只有工具调用的回答、工具消息、空白）是 ""，不占一段
 */
export function flattenMessage(m: any): string {
  const text =
    typeof m?.content === "string"
      ? m.content
      : (m?.content ?? [])
          .map((p: any) => (p?.type === "text" ? p.text : isImagePart(p) ? IMAGE_PLACEHOLDER : ""))
          .filter(Boolean)
          .join("\n");
  if (!text.trim()) return "";
  if (m.role === "system") return text;
  if (m.role === "user" || m.role === "assistant") return `${m.role === "user" ? "用户" : "助手"}：${text}`;
  return "";
}

/** 段与段之间的分隔（字节数按它算） */
export const FLATTEN_SEPARATOR = "\n\n";

/** 把整段对话压成纯文本（CLI 每次调用都是无状态的，历史要自己带上）。
 *  只留文字：工具调用和结果、推理不带（每一轮的工具结果当轮重新查）；用户消息里的 <turn_time> / <query_context> 照常带上。
 *  历史消息里的图片附件只留占位说明——本轮的图片走 prepareRequest 落盘后单独附上。 */
export function flattenPrompt(prompt: readonly any[]): string {
  return prompt.map(flattenMessage).filter(Boolean).join(FLATTEN_SEPARATOR);
}

/** 把 file part 的 data（base64 字符串 / data URL / URL / 字节）转成 base64 字符串 */
export function fileDataToBase64(data: any): string {
  if (typeof data === "string") return data;
  if (data instanceof URL) return data.href;
  if (data instanceof Uint8Array) {
    let s = "";
    for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(s);
  }
  return "";
}

/** 最后一条用户消息里的图片附件（本轮要真正交给 CLI 看的） */
export function lastUserImages(prompt: readonly any[]): { data: string; mediaType: string }[] {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return [];
    return (m.content ?? [])
      .filter(isImagePart)
      .map((p: any) => ({ data: fileDataToBase64(p.data ?? p.url), mediaType: String(p.mediaType) }))
      .filter((p: any) => p.data);
  }
  return [];
}

/** 本轮最多交给 CLI 几张附图 */
export const CLI_MAX_IMAGES = 4;

/** 本轮附了图时加在对话文字后面的说明：Codex 的图随消息作附件；Claude 要先用 Read 逐个读取（带落盘后的路径） */
export function imageNote(kind: "claude" | "codex", paths: readonly string[]): string {
  if (paths.length === 0) return "";
  return kind === "codex"
    ? "用户在本轮消息里附了图片，已作为附件随消息提供，请结合图片内容回答。"
    : ["用户在本轮消息里附了图片（请先用 Read 工具逐个读取后再回答）：", ...paths.map((p, i) => `#${i + 1} ${p}`)].join("\n");
}

/** 交给 CLI 的 prompt：对话文字（base），有附图时空一行接上说明 */
export const withImageNote = (base: string, note: string) => (note ? `${base}${FLATTEN_SEPARATOR}${note}` : base);
