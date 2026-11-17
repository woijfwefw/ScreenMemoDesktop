/**
 * 原地编辑用户消息（Ai.tsx 的 SmUserMessage）的状态：整页同时只编辑一条，按消息 id 记，不按它在列表里的位置。
 *
 * 为什么不放在气泡组件自己的 useState 里：assistant-ui 的消息列表按下标给消息组件做 key。往上翻到顶、
 * 自动载入更早的历史时，前面插进来一批消息，同一个组件实例就换成了另一条（更早的）消息。编辑状态跟着实例走的话，
 * 开着的编辑框（连同已经打的字和焦点）就「跳」到那条更早的消息上，按 Enter / 「重新发送」会从它截断——
 * 把它之后的对话全删掉（存库里删，撤不回来）。
 * 按 id 记：哪个实例正在显示这条消息，编辑框就出现在哪里；重发截断的一定是开始编辑时的那一条。
 * 这份 store 在 AiPageContext 里（userEdit），切对话时清空。
 */
import { createStore, type Store } from "./context";

export type UserEditDraft = {
  /** 正在编辑的那条用户消息的 id（UI 消息 id，和 resendEdited 用的是同一个） */
  id: string;
  /** 编辑框里的文字 */
  text: string;
  /** 从哪里进来的：取消时焦点还给它（气泡上的铅笔按钮 / 输入框里按 ↑） */
  from: "button" | "composer";
};

export type UserEditStore = Store<UserEditDraft | null>;

export const createUserEditStore = (): UserEditStore => createStore<UserEditDraft | null>(null);

/** 这条消息的编辑草稿：正在编辑的是它才返回（原样返回 store 里的对象，给 useStoreSelector 用不会多渲染） */
export function draftFor(draft: UserEditDraft | null, id: string | null | undefined): UserEditDraft | null {
  return draft && id != null && draft.id === id ? draft : null;
}

/** 开始编辑这条消息（别的消息上开着的编辑框随之收起） */
export function startEdit(store: UserEditStore, id: string, text: string, from: UserEditDraft["from"]): void {
  store.set({ id, text, from });
}

/** 改编辑框里的文字（正在编辑的已经不是这条了就不动） */
export function setEditText(store: UserEditStore, id: string, text: string): void {
  store.set((prev) => (prev && prev.id === id ? { ...prev, text } : prev));
}

/** 确认重发：收起编辑，返回要重发的那条消息的 id 和文字；文字是空的（或没在编辑这条）时返回 null、什么都不发 */
export function takeEdit(store: UserEditStore, id: string): { id: string; text: string } | null {
  const draft = draftFor(store.get(), id);
  if (!draft) return null;
  store.set(null);
  const text = draft.text.trim();
  return text ? { id: draft.id, text } : null;
}

/** 取消（Esc / 「取消」）：收起编辑，返回是从哪里进来的（焦点还给它）；没在编辑这条时返回 null */
export function cancelEdit(store: UserEditStore, id: string): UserEditDraft["from"] | null {
  const draft = draftFor(store.get(), id);
  if (!draft) return null;
  store.set(null);
  return draft.from;
}
