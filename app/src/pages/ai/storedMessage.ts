/**
 * 对话消息落库 / 还原（Ai.tsx 用）。
 *
 * - content：全部文字 part 拼起来，用于搜索对话、导出、和旧数据兼容。
 * - parts_json：其余结构化片段（推理、工具调用和结果、data-sm-*）**连同文字一起按原顺序**存，
 *   外加 data-sm-message-meta（metadata）和 data-sm-context-id（压缩摘要的 id）。
 *
 * 为什么文字也要按顺序存进 parts_json：过程行把「最后一个步骤之前的文字」当成步骤之间的说明（toolPresenter 的
 * buildTurnModel / layoutMessageParts），只有最后一个步骤之后的文字才是正文。以前只存 content、还原时把它放在最前面，
 * 调用过工具的回答重新打开后整段正文都会被当成说明收进折叠的过程里，看起来像回答没了。
 *
 * 文字在 parts_json 里存成 data-sm-text（不是 text）：更早的版本（同一个库，master / 回退的版本也会打开）还原时
 * 把 content 当文字放最前面、parts_json 里的其余 part 原样带上——存成 text 它会把每段文字显示两遍，再一保存就把
 * 两遍的文字永久写进 content。data-sm-text 对它只是不认识的 data part：不显示、不发给模型、原样存回去。
 *
 * 旧数据（parts_json 里没有文字）：assistant 消息里有推理 / 工具步骤的，把 content 放在最后一个步骤之后（当正文）；
 * 其余（用户消息、没有步骤的回答）照旧放在最前面。
 */
import type { StoredMessage } from "./types";

const META = "data-sm-message-meta";
const CONTEXT_ID = "data-sm-context-id";
const TEXT = "data-sm-text";

const isStep = (part: any) =>
  !!part &&
  typeof part.type === "string" &&
  (part.type === "reasoning" || part.type === "dynamic-tool" || part.type.startsWith("tool-"));

/** parts_json 里的一段文字：data-sm-text，或这个分支早先直接存的 text（只在开发版里出现过，照样认） */
const storedText = (part: any): string | null =>
  part?.type === TEXT ? String(part.data ?? "") : part?.type === "text" ? String(part.text ?? "") : null;

/** 比较 / 去重用：同一条消息落库后的样子是否相同 */
export const messageFingerprint = (message: StoredMessage) =>
  JSON.stringify([message.role, message.content, message.partsJson]);

/** 落库：content = 全部文字；parts_json = 全部 part（文字存成 data-sm-text）按原顺序 + metadata / 摘要 id */
export function toStored(m: any, stored?: StoredMessage): StoredMessage {
  const parts: any[] = Array.isArray(m?.parts) ? m.parts : [];
  const text = parts
    .filter((p: any) => p?.type === "text")
    .map((p: any) => String(p.text ?? ""))
    .join("");
  const kept: any[] = [];
  for (const p of parts) {
    if (!p || typeof p.type !== "string") continue;
    if (p.type === "text") {
      // 只留文字：流式状态、服务商的条目 id 不落库（还原后按普通文字重放，和以前一样）
      if (String(p.text ?? "")) kept.push({ type: TEXT, data: String(p.text) });
      continue;
    }
    kept.push(p);
  }
  if (m?.metadata) kept.push({ type: META, data: m.metadata });
  if (String(m?.id).startsWith("sum_")) kept.push({ type: CONTEXT_ID, data: m.id });
  // 只有文字的消息不用 parts_json（content 足够还原，和以前存的一样）
  const onlyText = kept.every((p) => p.type === TEXT);
  return {
    id: stored?.id ?? Number(String(m?.id).match(/^db_(\d+)$/)?.[1] ?? 0),
    role: m?.role,
    content: text,
    partsJson: kept.length > 0 && !onlyText ? JSON.stringify(kept) : null,
    createdAt: stored?.createdAt ?? Date.now(),
  };
}

/** 从库里还原成 useChat 的消息结构 */
export function toUiMessage(r: StoredMessage): any {
  let extra: any[] = [];
  try {
    const parsed = r.partsJson ? JSON.parse(r.partsJson) : [];
    extra = Array.isArray(parsed) ? parsed : [];
  } catch {
    extra = [];
  }
  const metaPart = extra.find((p: any) => p?.type === META);
  const contextId = extra.find((p: any) => p?.type === CONTEXT_ID);
  extra = extra.filter((p: any) => p?.type !== META && p?.type !== CONTEXT_ID);
  const texts = extra.map(storedText).filter((text): text is string => text !== null);
  let parts: any[];
  if (texts.length > 0 && texts.join("") === (r.content ?? "")) {
    // 新格式：文字已经按原顺序在 parts 里
    parts = extra.map((p: any) => (storedText(p) === null ? p : { type: "text", text: storedText(p) }));
  } else {
    // 旧格式；或文字和 content 对不上（别的版本改过 content）：以 content 为准，按旧格式摆
    extra = extra.filter((p: any) => storedText(p) === null);
    if (!r.content) {
      parts = extra;
    } else if (r.role === "assistant" && extra.some(isStep)) {
      // 旧格式的回答：文字放在最后一个步骤之后当正文；紧跟着的 step-start 是最后一步（只有文字的那步）的开头，
      // 文字要排在它后面，不然重放给模型时正文会跟最后一次工具调用归成一步、排在工具结果前面
      let at = extra.reduce((found: number, p: any, i: number) => (isStep(p) ? i : found), -1) + 1;
      while (extra[at]?.type === "step-start") at++;
      parts = [...extra.slice(0, at), { type: "text", text: r.content }, ...extra.slice(at)];
    } else {
      parts = [{ type: "text", text: r.content }, ...extra];
    }
  }
  return {
    id: typeof contextId?.data === "string" ? contextId.data : `db_${r.id}`,
    role: r.role,
    parts,
    ...(metaPart?.data ? { metadata: metaPart.data } : {}),
  };
}

/**
 * 这条消息要不要写回库：库里那条先按当前格式规范化再比。旧格式的行内容没变就不算改动——
 * 不会因为存储格式升级，一打开旧对话、发一句话就把整段上下文里的旧行全部重写一遍。
 */
export function needsSave(message: any, stored?: StoredMessage): boolean {
  if (!stored) return true;
  return messageFingerprint(toStored(toUiMessage(stored), stored)) !== messageFingerprint(toStored(message, stored));
}

/**
 * save_messages 存好的行并回已显示的历史：已在历史里的原地替换；不在历史里的，只有新插入的（inserted）
 * 或比历史里最新一条还新的才接到末尾。比已载入的那一页更早的旧行不接——接上去会排在最新一条之后、乱序显示，
 * 而且往上滚加载更早的消息时会被当成已有的跳过；不接的话往上滚时它们按顺序出现。
 */
export function mergeSavedRows(
  current: any[],
  saved: StoredMessage[],
  inserted: ReadonlySet<number>,
  rowIdOf: (message: any) => number,
): any[] {
  const updates = new Map(saved.map((row) => [row.id, toUiMessage(row)]));
  let newest = 0;
  const next = current.map((message) => {
    const rowId = rowIdOf(message);
    if (rowId > newest) newest = rowId;
    const updated = updates.get(rowId);
    updates.delete(rowId);
    return updated ?? message;
  });
  const appended = [...updates].filter(([rowId]) => inserted.has(rowId) || rowId > newest).map(([, message]) => message);
  return [...next, ...appended];
}
