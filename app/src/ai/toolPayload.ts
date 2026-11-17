/**
 * 工具结果「发给模型的那一份」：agent.ts 的 toModelOutput 和界面上的「交给 AI 的内容」（pages/ai/toolContext.ts）共用这里的纯函数，
 * 两边看到的是同一份，不各写一遍。
 *
 * - modelVisibleOutput：JSON 工具在调用的那一轮发给模型的 = 存下的 output 去掉只给历史重放用的字段（REPLAY_ONLY_FIELDS）。
 *   之后的轮次指纹变了（用户中途改了排除规则）会按新规则再筛一遍，那是 agent.ts 的事，这里不管。
 * - get_images 的图在 toModelOutput 里才读：真正发出去的是哪几张只有那一刻知道。recordImagesSent 把它记在本次会话的内存里
 *   （按 toolCallId，再带上这次调用结果的指纹：有的服务商、没带 _meta 的 CLI 会在别的轮次重复用同一个 id），
 *   界面据此写「这一轮把这几张截图发给了 AI」；重开应用后没有记录，界面换成「请求把这些截图发给 AI」的上限说法。
 *
 * 只 import browserExclusion（给模型的说明原句），不 import agent.ts。
 */
import { BROWSER_CHECK_FAILED, withheldNote } from "./browserExclusion";

/** 只给历史重放用、不发给模型的字段 */
export const REPLAY_ONLY_FIELDS = ["exclusion_key", "exclusion_check"] as const;

/** 调用当下发给模型的 JSON = 存下的 output 去掉 REPLAY_ONLY_FIELDS（非对象 / 数组原样返回） */
export function modelVisibleOutput<T>(output: T): T {
  if (!output || typeof output !== "object" || Array.isArray(output)) return output;
  const rest: Record<string, unknown> = { ...(output as Record<string, unknown>) };
  for (const field of REPLAY_ONLY_FIELDS) delete rest[field];
  return rest as T;
}

/** get_images 读图时有 n 帧的截图已经删除（或文件读不出来）、没有加载的说明（给模型看） */
export const imagesGoneNote = (n: number) =>
  `有 ${n} 帧的截图已经删除或读不出来，这次没有加载。回答时如实说明，不要猜测画面内容`;

/**
 * get_images / get_frame_text 一次只处理前 max 个 id：多给的这次没处理，告诉模型是哪几个、怎么拿（给模型看）。
 * 不判整次失败——Codex 这类 CLI 不把 maxItems 交给模型，模型看不到上限
 */
export const notLoadedNote = (tool: string, max: number, ids: readonly number[]) =>
  `${tool} 一次最多 ${max} 个：另外 ${ids.length} 个这次没有处理（frame id：${ids.join(", ")}），需要时再调用一次 ${tool}`;

/** get_images 读图前查不到截图还在不在：一张都不读（给模型看） */
export const IMAGES_UNCHECKED = "暂时无法确认这些截图是否还在，这次没有加载它们，请稍后重试";

/** get_images 这一轮真正发出去的（toModelOutput 里记下；只在本次会话的内存里） */
export type ImagesSent = {
  /** 按顺序真正发出去的帧 id */
  ids: number[];
  /** 属于排除的网站、没发的帧数（执行时跳过的 + 这次重筛跳过的） */
  skipped: number;
  /** 截图已经删除或读不出来、没发的帧数 */
  gone: number;
  /** 读图前查不到截图还在不在：一张都没读 */
  unchecked: boolean;
  /** 重筛时判断读不到（而且有帧因此没发） */
  unsure: boolean;
  /** 当前对话模型不能看图：没读图、没发 */
  noVision?: boolean;
};

/** get_images 发给模型的那段文字（行的顺序和原句都不能改：模型收到的就是它） */
export function imagesModelText(s: Omit<ImagesSent, "noVision">): string {
  const lines = [
    s.ids.length > 0 ? `已按顺序加载 frame id：${s.ids.join(", ")}。请只依据这些图片观察。` : "没有加载任何截图。",
    ...(s.skipped > 0 ? [withheldNote(s.skipped)] : []),
    ...(s.unsure ? [BROWSER_CHECK_FAILED] : []),
    ...(s.unchecked ? [IMAGES_UNCHECKED] : []),
    ...(s.gone > 0 ? [imagesGoneNote(s.gone)] : []),
  ];
  return lines.join("\n");
}

/** 最多记这么多次调用（超了先丢最旧的） */
const IMAGES_SENT_MAX = 500;
const imagesSent = new Map<string, { sent: ImagesSent; print: string }>();
const imagesListeners = new Set<() => void>();

/**
 * get_images 一次调用结果的指纹：同一个 toolCallId 对上的是不是同一次调用。
 * 读的都是存下的 output 里的字段（重开对话从库里读回来也一样）；耗时（duration_ms）几乎每次都不同
 */
function imagesPrint(output: unknown): string {
  const o = output && typeof output === "object" ? (output as Record<string, unknown>) : {};
  return JSON.stringify([o.frame_ids ?? null, o.requested ?? null, o.duration_ms ?? null, o.exclusion_key ?? null, o.skipped_excluded ?? null, o.skipped_deleted ?? null]);
}

/**
 * 记下一次 get_images 真正发出去的。同一次调用先写的为准：本机 CLI 模型的调用经工具桥执行时就跑过一次 toModelOutput
 * （发给 CLI 的那份），之后 SDK 再跑一次时结果丢弃；同一个 id 对上的是另一次调用（结果指纹不同）时换成新的。
 * toolCallId 为空不记。写入后通知订阅者
 */
export function recordImagesSent(toolCallId: string | undefined, sent: ImagesSent, output?: unknown): void {
  if (!toolCallId) return;
  const print = imagesPrint(output);
  if (imagesSent.get(toolCallId)?.print === print) return;
  imagesSent.delete(toolCallId);
  imagesSent.set(toolCallId, { sent, print });
  while (imagesSent.size > IMAGES_SENT_MAX) imagesSent.delete(imagesSent.keys().next().value as string);
  imagesListeners.forEach((fn) => fn());
}

/** 这次调用（toolCallId + 存下的 output）记下的；id 对上但结果指纹不同（别的轮次重复用了这个 id）不算 */
export function imagesSentFor(toolCallId: string, output?: unknown): ImagesSent | undefined {
  if (!toolCallId) return undefined;
  const hit = imagesSent.get(toolCallId);
  return hit && hit.print === imagesPrint(output) ? hit.sent : undefined;
}

export function subscribeImagesSent(fn: () => void): () => void {
  imagesListeners.add(fn);
  return () => {
    imagesListeners.delete(fn);
  };
}

/** 同 desktop/cli-bridge/protocol.ts MAX_RESULT_SIZE_CHARS（渲染进程不能 import desktop；改那边要同步改这里） */
export const CLI_RESULT_CHARS = 400_000;
