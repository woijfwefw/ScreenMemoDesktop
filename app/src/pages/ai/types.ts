/**
 * AI 助手页（设计 R · P0）的共享类型。F（Foundation）定义，所有模块按这里的形状写代码。
 * 改这里的类型 = 改契约：builder 不要改，需要新字段时在自己的文件里留 `// INTEGRATE(<模块>): …`。
 */
import type { FrameRow } from "../../types";
import type { AiUsage } from "../../ai/usage";
import type { BridgeFailure } from "../../ai/cliTools";
import type { ContextManifest } from "../../ai/contextManifest";

/* ---------------- 会话 ---------------- */

/** list_conversations / search_conversations 的一行。pinned / source 由 M8 加；老后端不带时按 false / null 处理 */
export type ConversationSummary = {
  id: number;
  title: string;
  model: string | null;
  updatedAt: number;
  messageCount: number;
  pinned?: boolean;
  /** 对话从哪来：null / "chat" = 手动；"automation:<id>"（P2）；"ask:timeline" 等（问 AI 入口） */
  source?: string | null;
};

export type StoredMessage = { id: number; role: string; content: string; partsJson: string | null; createdAt: number };
export type MessagePage = { messages: StoredMessage[]; hasMore: boolean; nextBeforeId: number | null };
export type ConversationCursor = { updatedAt: number; id: number };
export type ConversationPage = {
  items: ConversationSummary[];
  hasMore: boolean;
  nextCursor: ConversationCursor | null;
  /** 第一页（没有 cursor、没有 query）时 M8 额外返回全部置顶对话；items 里可能也有它们，调用方按 id 去重 */
  pinned?: ConversationSummary[];
};

/** assistant 消息 metadata（transport 的 messageMetadata 写入；落库在 parts_json 的 data-sm-message-meta 里） */
export type ChatMessageMeta = {
  providerId?: string;
  providerName?: string;
  providerType?: string;
  model?: string;
  /** 本轮开始时间（首个流事件）。过程行的计时只读这个，切会话 / 重挂载都不归零 */
  startedAt?: number;
  finishedAt?: number;
  finishReason?: string;
  usage?: AiUsage;
  /**
   * 本机 CLI 模型的轮次：Ai.tsx 的 messageMetadata 在 start 就写 on（停止、出错时收不到 finish，也认得出是工具桥之后的轮次），
   * finish 再按 cliModel 写在 providerMetadata.screenmemo 里的改：
   * on = 经本机工具桥照常调用工具；off = 工具没能启动，这一轮没有回答（过程行写原因、给「重试」）。
   * 工具桥之前存下的旧 CLI 消息没有这个字段
   */
  cliTools?: "on" | "off";
  /** 工具没能启动的原因代码（cliTools = off 时） */
  cliToolsReason?: BridgeFailure;
  /** 主进程带来的原文（错误、状态），拼进原因那一行 */
  cliToolsMessage?: string;
  /**
   * 这一轮模型实际收到了什么（ai/contextManifest.ts）：transport 的 messageMetadata 在清单变了时写（每步一次、每个结果一次），
   * 客户端深合并，跟消息一起落库；大段原文按 hash 存在 ai_context_texts。开始记录之前的老消息没有。
   * 一轮取 turn.messages 里最后一条带它的（contextManifest.turnManifest）
   */
  context?: ContextManifest;
};

/** user 消息 metadata：F 在发送时写入 */
export type UserMessageMeta = {
  /** 用户按下发送的时刻（M4 用它给本轮注入「当前时间」） */
  sentAt?: number;
};

/* ---------------- 布局 ---------------- */

/** 会话栏：停靠 / 浮层（盖在中间区左侧）/ 隐藏 */
export type RailMode = "docked" | "overlay" | "hidden";
/** 右栏：停靠 / 覆盖（中间区不到 560 时盖在中间区右侧）/ 关 */
export type AsideMode = "docked" | "overlay" | "closed";
/** 右栏页签：P0 只有 sources；memory 是 P1（Alt 2 不做事） */
export type AsideTab = "sources" | "memory";
/** 右栏视图栈的一层。P0 只有 tabs 和 details（本对话详情，卡头「‹ 返回」） */
export type AsideView = "tabs" | "details";
/** 中间区页面。P0 只有 chat */
export type CenterView = "chat";

/* ---------------- 草稿 / 问 AI ---------------- */

export type DraftOrigin = "timeline" | "dynamics" | "search";

/**
 * 从别的页面点「问 AI」带过来的上下文（App.askAi → AI 页 → 输入框上下文卡）。
 * 只带 id 和显示用的字段；真正发给模型的内容由 M5 在发送时按守卫规则（aiFrames / segmentExclusion /
 * browserExclusion）现取，不能直接把这里的 OCR 文本塞给模型。
 */
export type AskAiContext = {
  source: DraftOrigin;
  /** frame = 单帧；span = 时间线一段；segment = 动态卡片 / 抽屉 */
  kind: "frame" | "span" | "segment";
  /** 单帧 / 一段里的帧（显示缩略图用；kind=frame 时第一张就是那一帧） */
  frames?: FrameRow[];
  /** 时间段（kind=span / segment），本地毫秒 */
  start?: number;
  end?: number;
  appId?: string | null;
  segment?: { day: string; id: number; title?: string };
  /** 卡片第二行（窗口标题 / 动态标题 / 搜索词） */
  title?: string;
  /** 卡片第一行的时刻（毫秒） */
  at?: number;
  /** 搜索词（kind 任意、source=search 时） */
  query?: string;
  /** 可选：预填进输入框的文字 */
  prompt?: string;
  /** 从「+」菜单「收藏的截图」加进来的卡（source 仍是 "timeline"；卡片第一行写「收藏的截图」） */
  via?: "favorites";
};

/** 输入框上下文卡（AskAiContext + 本地 id + 来自哪个对话） */
export type AttachedContext = AskAiContext & {
  id: string;
  /** askAi 打开新对话之前所在的对话：上下文卡「改为加到当前对话」用 */
  fromConversationId?: number | null;
};

/* ---------------- 范围（M5 的 ScopeResolver 解释） ---------------- */

export type TimePreset = "today" | "yesterday" | "thisWeek" | "lastWeek" | "custom";

export type ScopeChip =
  | { id: string; kind: "time"; preset: TimePreset; start?: number; end?: number; label?: string }
  | { id: string; kind: "app"; appId: string }
  | { id: string; kind: "segment"; day: string; segmentId: number; title?: string };

/** 对联合类型逐个 Omit（普通 Omit 会把 preset / appId 这些分支字段丢掉） */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** 新建 chip 时的输入：id 可省（自动生成） */
export type ScopeChipInput = DistributiveOmit<ScopeChip, "id"> & { id?: string };

/** ScopeResolver 的确定值（本地时区毫秒）+ 人话摘要 */
export type ResolvedScope = {
  start: number | null;
  end: number | null;
  apps: string[];
  segmentIds: number[];
  frameIds: number[];
  /** 「本周（11/16 起）· 只看 Figma」这类人话；没有范围时为 "" */
  summary: string;
  /** 输入里的相对时间词和 chip 冲突时的提示（M5 填） */
  conflicts: ScopeConflict[];
};

export type ScopeConflict = {
  id: string;
  /** 已翻译好的提示句 */
  text: string;
  /** 一键改：每个按钮给出改完后的完整 chip 列表 */
  fixes: { label: string; chips: ScopeChip[] }[];
};

/* ---------------- 证据 ---------------- */

/** time = 正文里的裸时间 / 时间段（D03：`${messageId}:time:${start}-${end}`，见 anchors.ts） */
export type EvidenceKind = "frame" | "seg" | "web" | "time";
/** 稳定 key：`${messageId}:${kind}:${id}`（联动高亮、右栏条目、chip 共用）；多 id / 时间段的写法和匹配规则在 anchors.ts */
export type EvidenceKey = string;
export const evidenceKey = (messageId: string, kind: EvidenceKind, id: number | string): EvidenceKey =>
  `${messageId}:${kind}:${id}`;

export type SegmentEvidence = {
  id: number;
  day: string;
  title: string;
  startTime: number;
  endTime: number;
  appIds: string[];
  /** 摘要第一句（D03 来源行用；useEvidence 填，和标题同一个守卫：标题不显示时也不给） */
  blurb?: string;
};

export type WebEvidence = {
  id: number;
  url: string;
  domain: string;
  title?: string;
  dwellMs?: number;
  visitedAt?: number;
};

/** 一条回答引用 / 用到的证据（M4 的 useEvidence 汇总；M2 的来源页按轮列出） */
export type MessageEvidence = {
  messageId: string;
  /** 按时间排序；查看器在这份列表里 ← → */
  frames: FrameRow[];
  /** 引用了但缓存和库里都没有（已删除 / 被守卫拦下）的帧 id：显示灰色「截图已删除」chip */
  missingFrameIds: number[];
  segments: SegmentEvidence[];
  web: WebEvidence[];
};

/* ---------------- 运行 ---------------- */

export type TurnTiming = {
  /** 本轮开始：assistant metadata.startedAt；还没有 assistant 消息时退回发送时刻 */
  startedAt: number | null;
  finishedAt: number | null;
  running: boolean;
};

/* ---------------- toast ---------------- */

export type ToastSpec = {
  id?: string;
  /** 已翻译好的文字 */
  text: string;
  action?: { label: string; run: () => void };
  /** 默认 5000；撤销类 10000 */
  durationMs?: number;
  kind?: "info" | "error";
};
export type ToastItem = ToastSpec & { id: string };

/* ---------------- 本地统计（M8 的 api.ts 返回） ---------------- */

export type AiLocalStats = {
  /** 最早一张截图的日期（YYYY-MM-DD），没有数据为 null */
  earliestDay: string | null;
  daysWithData: number;
  todayScreenshots: number;
  todaySegments: number;
  /** 动态最后整理到的时刻（毫秒），没有为 null */
  lastSummarizedAt: number | null;
  /** 自动整理是否开启（null = 不知道） */
  autoSummaries: boolean | null;
  browserExtension: { connected: boolean; todayRecords: number } | null;
  excludedApps: number | null;
  excludedSites: number | null;
  /** 最近一帧的时刻（毫秒）；老后端 / 不知道为 null 或不在 */
  lastCapturedAt?: number | null;
};

export type AiScopeStats = {
  start: number;
  end: number;
  screenshots: number;
  segments: number;
  perApp: { appId: string; screenshots: number; segments: number; durationMs?: number }[];
};
