/**
 * AI 助手页的页面上下文（设计 R · P0）。F 定义并在 Ai.tsx 的 ChatView 里提供，各模块只通过这里拿状态和动作，不互相传 props。
 *
 * 两个 React context：
 * - AiPageContext：会话、布局、导航、输入框、范围、toast、证据缓存……（流式输出时不变，切会话 / 改布局时才变）
 * - AiChatContext：消息、运行状态、用量（流式时约 25 FPS 变一次；只有真要看消息的组件才订阅）
 * 外加两个不进 context 的小 store：证据联动的 hover key（避免整页跟着悬停重渲染）、标题栏插槽元素。
 *
 * 改这里的形状 = 改契约。builder 只读不改；需要新东西时在自己文件里写 `// INTEGRATE(<模块>): …`。
 */
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { FrameRow } from "../../types";
import type { AiSettings, ResolvedContext } from "../../ai/provider";
import type { AiIntegrations } from "../../ai/integrations";
import type { AiUsage } from "../../ai/usage";
import type { ModelContextApi } from "../../ai/contextManifest";
import type {
  AskAiContext,
  AsideMode,
  AsideTab,
  AsideView,
  AttachedContext,
  CenterView,
  ChatMessageMeta,
  ConversationSummary,
  EvidenceKey,
  RailMode,
  ResolvedScope,
  ScopeChip,
  ScopeChipInput,
  ToastItem,
  ToastSpec,
  TurnTiming,
} from "./types";
import type { UserEditStore } from "./userEdit";
import { anchorsMatch, parseAnchor, type Anchor } from "./anchors";

/* =====================================================================
   小 store（useSyncExternalStore）
   ===================================================================== */

export type Store<T> = {
  get(): T;
  set(next: T | ((prev: T) => T)): void;
  subscribe(fn: () => void): () => void;
};

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      listeners.forEach((fn) => fn());
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** 只在 selector 结果变化时重渲染（selector 返回原始值或稳定引用） */
export function useStoreSelector<T, R>(store: Store<T>, selector: (value: T) => R): R {
  const get = () => selector(store.get());
  return useSyncExternalStore(store.subscribe, get, get);
}

/* =====================================================================
   标题栏插槽：App 在 AI 页给 Titlebar 传 <AiTitlebarSlot />，ChatView 用 portal 把 TitlebarControls（M1）渲染进去
   （portal 保留 React context，所以 TitlebarControls 能直接用 useAiPage()）
   ===================================================================== */

export const titlebarSlotStore = createStore<HTMLElement | null>(null);

export function AiTitlebarSlot() {
  return (
    <div
      className="sh-page-controls"
      ref={(el) => {
        if (el) titlebarSlotStore.set(el);
        return () => {
          if (titlebarSlotStore.get() === el) titlebarSlotStore.set(null);
        };
      }}
    />
  );
}

/* =====================================================================
   页面上下文的形状
   ===================================================================== */

/** 去别的页面（App 提供，经 Ai 的 props 进来） */
export type AiNav = {
  /** 查看器：list = 本回答引用的全部截图（按时间排序），← → 在其中切换；highlight = OCR 高亮词 */
  openViewer(frame: FrameRow, list?: FrameRow[], opts?: { highlight?: string }): void;
  /** 去动态页并定位到这一段 */
  openSegment(day: string, segmentId: number): void;
  /** 去时间线：切到 time 那天、滚到那个时刻；appId 给了就按应用筛选（不给会清掉现有筛选） */
  locateInTimeline(time: number, appId?: string | null): void;
  /** 去设置的某个锚点（例如 "set-b-ai-services"） */
  openSettings(anchor?: string): void;
  /** 「管理模型服务」 */
  manageModels(): void;
  /** 「去修复」某个模型服务 */
  fixService(id: string): void;
};

export type ExportOutcome =
  | { status: "saved"; path?: string }
  | { status: "canceled" }
  | { status: "failed"; error: string };

export type ConversationsApi = {
  activeId: number | null;
  /** 当前对话的那一行（新对话还没落库时为 null） */
  active: ConversationSummary | null;
  /** 已加载的列表（第一页 + loadMore 追加；含置顶的，按 id 去重；软删除中的已经去掉）。分组 / 排序归 M1 */
  list: ConversationSummary[];
  loading: boolean;
  hasMore: boolean;
  /** 会话栏搜索词（按标题和消息内容搜，api.searchConversations） */
  query: string;
  setQuery(query: string): void;
  loadMore(): void;
  reload(): Promise<void>;
  /** 开新对话（先停止并保存当前对话，草稿按对话存） */
  newChat(): Promise<void>;
  /** 切到某个对话（同上）。keepScope = 不清输入框的范围 chip / 上下文卡（「改为加到当前对话」用） */
  select(id: number, opts?: { keepScope?: boolean }): Promise<void>;
  rename(id: number, title: string): Promise<void>;
  /** 乐观更新；后端不支持时回滚 */
  setPinned(id: number, pinned: boolean): Promise<void>;
  /** 软删除：立即从列表消失，F 弹「已删除「…」· 撤销」toast，10 秒内可撤销，之后真正删除 */
  remove(id: number): Promise<void>;
  /** 整段导出成 Markdown（后端不支持时用前端拼的 Markdown 走下载） */
  exportConversation(id: number): Promise<ExportOutcome>;
  /** 正在载入某个对话的消息 */
  loadingConversation: boolean;
};

export type LayoutApi = {
  /** 内容区宽 C（AI 页根元素宽，不含应用侧栏） */
  contentWidth: number;
  /** 视口宽 W */
  viewportWidth: number;
  /** 会话栏宽 R / 右栏宽 A（§11 公式算出的 px，和 CSS 的 --ai-rail-w / --ai-aside-w 一致） */
  railWidth: number;
  asideWidth: number;

  /** 用户偏好「会话栏开」（记在 localStorage） */
  railPref: boolean;
  /** 空间够不够停靠会话栏（C − R ≥ 480；右栏停靠着时还要 C − R − A ≥ 560，放不下就给右栏让位） */
  railCanDock: boolean;
  railMode: RailMode;
  /** 空间够 → 切换停靠偏好；不够（包括给右栏让位）→ 开 / 关浮层（浮层打开时搜索框自动聚焦） */
  toggleRail(): void;
  openRailOverlay(): void;
  closeRailOverlay(): void;
  /** Ctrl J / 浮层打开时 +1：M1 的搜索框在它变化时 focus() */
  railSearchFocusSeq: number;
  /**
   * Ctrl J（和会话栏收起时中间区左上角的「对话列表」按钮）：会话栏没露出来 → 放得下就停靠回来、放不下就盖出浮层，并聚焦搜索；
   * 露着但焦点不在会话栏里 → 聚焦搜索；焦点已经在会话栏里（连按）→ 收起，焦点回输入框
   */
  focusRailSearch(): void;

  /** 右栏开着（按「AI 页 × 宽 / 窄」记的偏好，App 持有） */
  asideOpen: boolean;
  asideMode: AsideMode;
  openAside(tab?: AsideTab): void;
  closeAside(): void;
  toggleAside(): void;
  /** null = 来源（P0 只有这一个页签） */
  asideTab: AsideTab | null;
  setAsideTab(tab: AsideTab): void;
  asideView: AsideView;
  /** 打开「本对话详情」（会先打开右栏）；清掉 detailsFocus（标题栏进来的，「模型上下文」按默认选轮次） */
  showDetails(): void;
  /**
   * 回答页脚 ⋯「查看这一轮的模型上下文」：打开「本对话详情」并选中这一轮的「模型上下文」（会先打开右栏）。
   * turnId = 页脚那条消息的 id（assistant-ui 的 thread message id，可能是这一轮里任意一条 assistant UIMessage 的 id）；
   * index = turn.index（保存之后消息 id 会从 nanoid 变成 db_，按 id 找不到时按它回落，spec F19）；
   * focus = 键盘触发（event.detail === 0）：焦点移到这一节的标题（#aia-cx-h），鼠标点不移焦点
   */
  showContext(turnId: string, opts?: { focus?: boolean; index?: number }): void;
  /** showContext 的请求（「模型上下文」一节读 seq 变大时消费）；showDetails 会把它清成 null。seq 全页单调递增，清空也不回退 */
  detailsFocus: { turnId: string; index: number | null; focus: boolean; seq: number } | null;
  /** 「‹ 返回」 */
  backToTabs(): void;
  /** 回答页脚「N 张截图…」在右栏开着时：切到来源页、滚到这一轮并闪一下。M2 读 focusSources 消费 */
  requestFocusSources(messageId: string): void;
  focusSources: { messageId: string; seq: number } | null;

  centerView: CenterView;
};

export type ComposerApi = {
  getText(): string;
  setText(text: string): void;
  /** 在末尾追加（前面自动补空格） */
  insertText(text: string): void;
  focus(): void;
  /** 发送：给了 text 就发这句（跟进建议），否则发输入框里的内容。范围 chip / 上下文卡照常带上 */
  send(text?: string): void;
  /** 把模板和预设 chip 一起填进输入框，不发送 */
  insertTemplate(template: { text: string; chips?: ScopeChipInput[] }): void;
};

export type ScopeApi = {
  chips: ScopeChip[];
  attachments: AttachedContext[];
  setChips(next: ScopeChip[] | ((prev: ScopeChip[]) => ScopeChip[])): void;
  /** 加一个 chip：time 类只留一个（新的替换旧的），app 按 appId 去重，segment 按 segmentId 去重。没给 id 自动生成 */
  addChip(chip: ScopeChipInput): void;
  removeChip(id: string): void;
  addAttachment(context: AskAiContext, opts?: { fromConversationId?: number | null }): void;
  removeAttachment(id: string): void;
  clear(): void;
  /** 由 M5 的 resolveScope 从 chips + 上下文卡算出（不看输入框文字；冲突检测在 M5 的组件里按文字现算） */
  resolved: ResolvedScope;
};

export type ToastApi = {
  show(spec: ToastSpec): string;
  dismiss(id: string): void;
};

export type EvidenceApi = {
  /** 帧缓存（工具取到的 + 历史引用补水的）。framesVersion 变 = 缓存有新帧 */
  getFrame(id: number): FrameRow | undefined;
  framesVersion: number;
  collectFrames(rows: FrameRow[]): void;
  /** 联动高亮：当前悬停的证据 key（`msgId:kind:id`）。用 useEvidenceHover / useIsEvidenceHovered 读 */
  hover: Store<EvidenceKey | null>;
};

export type ModelInfo = {
  context: ResolvedContext | null;
  /** 对话模型能不能看图：false = 明确不能（「添加图片」禁用）；undefined = 说不准 */
  vision: boolean | undefined;
  /** 本机 CLI 模型（Claude Code / Codex CLI）：经本机工具桥调用同一套 ScreenMemo 工具；区别只在隐私（内容发给 CLI 的服务商） */
  isCli: boolean;
  /**
   * 当前模型在对话里能用的动作（cliTools.ts chatToolCapabilities）：generateImage = 能生成图片；
   * mcpSettings = 能在对话里改 MCP 设置（要你点「允许」；本机 CLI 模型不接审批工具）
   */
  capabilities: { generateImage: boolean; mcpSettings: boolean };
  /** 显示用的模型名 */
  label: string;
};

export type AiPageValue = {
  settings: AiSettings;
  integrations: AiIntegrations;
  reloadIntegrations(): Promise<void>;
  model: ModelInfo;
  appName(id: string | null): string;
  icons: Record<string, string>;
  requestIcons?(ids: string[]): void;
  /** 正在录制（App 的引擎状态；不知道时为 undefined，按「在录」处理）：S1 活动条「现在」竖线暂停时变灰 */
  recording?: boolean;
  nav: AiNav;
  conversations: ConversationsApi;
  layout: LayoutApi;
  composer: ComposerApi;
  scope: ScopeApi;
  toast: ToastApi;
  evidence: EvidenceApi;
  /**
   * 发给模型之前改写消息（transport 在发送时读一个 ref）：例如注入本轮时间、`<query_context>`。
   * 只影响发给模型的副本，不影响存库和界面。返回注销函数。用 useModelTransform 在组件里注册更方便。
   */
  registerModelTransform(fn: ModelTransform): () => void;
  /** Esc 关闭层（浮层、预览、菜单）：最后注册的先关。用 useEscapeLayer 注册 */
  registerEscapeLayer(close: () => void): () => void;
  /**
   * 输入框 keydown 的前置处理（/ 和 @ 菜单、输入框开头 Backspace 删 chip、菜单里的 ↑↓ Enter）：后注册的先调；
   * 返回 true = 已处理（F 会 preventDefault + stopPropagation，assistant-ui 的 Enter 发送 / Esc 停止都不再执行）。
   * 用 useComposerKeyHandler 注册。
   */
  registerComposerKeyHandler(fn: ComposerKeyHandler): () => void;
  /** 原地编辑用户消息：截断此后对话并重发（同 AiChatValue.resendEdited；放在这里是为了用户气泡不必订阅流式变化） */
  resendEdited(uiMessageId: string, text: string): void;
  /**
   * 原地编辑的状态（userEdit.ts）：正在编辑哪条（按消息 id）、编辑框里的文字、从哪里进来的。
   * 不放在气泡组件自己的 state 里：assistant-ui 按下标复用消息组件，载入更早的历史后同一个实例会换成别的消息。切对话时清空
   */
  userEdit: UserEditStore;
};

export type ComposerKeyHandler = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;

export type ModelTransform = (messages: any[]) => any[];

export type ContextBreakdown = {
  user: number;
  assistant: number;
  reasoning: number;
  tools: number;
};

export type AiChatValue = {
  /** 模型上下文（useChat 的 messages；压缩后以摘要开头） */
  messages: any[];
  /** 界面上的消息（历史分页 + 进行中的） */
  visibleMessages: any[];
  status: "ready" | "submitted" | "streaming" | "error";
  busy: boolean;
  error: Error | undefined;
  clearError(): void;
  stop(): Promise<void>;
  /** 重新生成最后一条回答（错误卡「重试」） */
  retry(): void;
  /** 本轮发送时刻（busy 期间有值）：还没有 assistant 消息（「正在连接…」）时的计时起点 */
  pendingSince: number | null;
  compacting: boolean;
  /** 消息够多（≥4）、不在运行、不在压缩时才能压缩 */
  canCompact: boolean;
  compactNow(): void;
  usedTokens: number;
  capTokens: number;
  contextPercent: number;
  tokenParts: ContextBreakdown;
  conversationUsage: AiUsage;
  /** 老消息没有 metadata 时显示用的当前模型信息 */
  fallbackMeta: ChatMessageMeta;
  loadingHistory: boolean;
  /** 原地编辑用户消息：截断此后对话并重发 */
  resendEdited(uiMessageId: string, text: string): void;
  /** 生成图大图预览 */
  previewImage(src: string): void;
  /**
   * 「模型上下文」的数据接口（ai/contextManifest.ts 的 ModelContextApi）：读原文、算「下一轮（预计）」。
   * 引用只在对话、chat.messages、设置、integrations 变了时才换
   */
  modelContext: ModelContextApi;
};

/* =====================================================================
   React context + hooks
   ===================================================================== */

export const AiPageContext = createContext<AiPageValue | null>(null);
export const AiChatContext = createContext<AiChatValue | null>(null);

export function useAiPage(): AiPageValue {
  const value = useContext(AiPageContext);
  if (!value) throw new Error("AiPageContext 未提供");
  return value;
}
/** 不在 AI 页里时返回 null（给可能在别处复用的组件用） */
export function useAiPageOptional(): AiPageValue | null {
  return useContext(AiPageContext);
}
export function useAiChat(): AiChatValue {
  const value = useContext(AiChatContext);
  if (!value) throw new Error("AiChatContext 未提供");
  return value;
}

export const useAiLayout = () => useAiPage().layout;
export const useAiConversations = () => useAiPage().conversations;
export const useAiComposer = () => useAiPage().composer;
export const useAiScope = () => useAiPage().scope;
export const useAiNav = () => useAiPage().nav;

/** 当前悬停的证据 key */
export function useEvidenceHover(): EvidenceKey | null {
  return useStore(useAiPage().evidence.hover);
}
/**
 * 某个 key 是否正被悬停（只在这个布尔值变化时重渲染）。按 anchors.ts 的规则配：相等，或同一轮同一类 id 有交集
 * （多帧 chip ↔ 单根钉子），time 与 time 区间相交
 */
export function useIsEvidenceHovered(key: EvidenceKey): boolean {
  return useStoreSelector(useAiPage().evidence.hover, (value) => anchorsMatch(value, key));
}

/** 这一轮当前悬停的锚点（时间带一次订阅，不必每颗钉子各订一次）；不是这一轮 → null。只在 key 变时重渲染 */
export function useHoveredAnchor(turnId: string): Anchor | null {
  const key = useStoreSelector(useAiPage().evidence.hover, (value) => (value != null && parseAnchor(value)?.turnId === turnId ? value : null));
  return useMemo(() => parseAnchor(key), [key]);
}

/** 打开时注册一个 Esc 关闭层（最后打开的先关）；关上 / 卸载时自动注销 */
export function useEscapeLayer(open: boolean, close: () => void): void {
  const page = useAiPageOptional();
  const closeRef = useRef(close);
  closeRef.current = close;
  const register = page?.registerEscapeLayer;
  useEffect(() => {
    if (!open || !register) return;
    return register(() => closeRef.current());
  }, [open, register]);
}

/** 注册输入框 keydown 前置处理（见 AiPageValue.registerComposerKeyHandler） */
export function useComposerKeyHandler(fn: ComposerKeyHandler): void {
  const page = useAiPageOptional();
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const register = page?.registerComposerKeyHandler;
  useEffect(() => {
    if (!register) return;
    return register((event) => fnRef.current(event));
  }, [register]);
}

/** 注册一个发给模型前的改写（见 AiPageValue.registerModelTransform） */
export function useModelTransform(fn: ModelTransform): void {
  const page = useAiPageOptional();
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const register = page?.registerModelTransform;
  useEffect(() => {
    if (!register) return;
    return register((messages) => fnRef.current(messages));
  }, [register]);
}

/* =====================================================================
   窄窗口规则（规格 §11）：纯函数，Ai.tsx 用它决定停靠 / 浮层 / 覆盖
   ===================================================================== */

export type AiLayoutInput = {
  /** 内容区宽 C（AI 页根元素宽） */
  contentWidth: number;
  /** 视口宽 W */
  viewportWidth: number;
  railPref: boolean;
  railOverlay: boolean;
  asideOpen: boolean;
};

export type AiLayoutGeometry = {
  railWidth: number;
  asideWidth: number;
  asideMode: AsideMode;
  railCanDock: boolean;
  railMode: RailMode;
};

const clampNumber = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 会话栏停靠时中间区至少留这么宽；右栏停靠时中间区至少留 ASIDE_MAIN_MIN */
export const RAIL_MAIN_MIN = 480;
export const ASIDE_MAIN_MIN = 560;

/**
 * 右栏优先（用户 2026-11-16 选的：窗口窄时右栏停靠、对话列表让位，而不是右栏盖在中间区上面）：
 * A = clamp(320, 0.235·W, 400)；右栏开着、C − A ≥ 560 就停靠，不看会话栏。
 * R = clamp(224, 0.156·W, 280)；会话栏要 C − R ≥ 480 才能停靠，右栏停靠着时还要 C − R − A ≥ 560。
 * 放不下时会话栏让位：偏好不变（右栏一关就停靠回来），中间区左上角有「对话列表」入口，Ctrl J 盖出浮层。
 * 右栏单独都放不下（C − A < 560）才变覆盖层，这时会话栏照常按 C − R ≥ 480 停靠。
 */
export function computeAiLayout({ contentWidth: C, viewportWidth: W, railPref, railOverlay, asideOpen }: AiLayoutInput): AiLayoutGeometry {
  const asideWidth = Math.round(clampNumber(0.235 * W, 320, 400));
  const railWidth = Math.round(clampNumber(0.156 * W, 224, 280));
  const asideDocked = asideOpen && C - asideWidth >= ASIDE_MAIN_MIN;
  const railCanDock = asideDocked ? C - railWidth - asideWidth >= ASIDE_MAIN_MIN : C - railWidth >= RAIL_MAIN_MIN;
  const railDocked = railPref && railCanDock;
  const asideMode: AsideMode = !asideOpen ? "closed" : asideDocked ? "docked" : "overlay";
  const railMode: RailMode = railDocked ? "docked" : railOverlay ? "overlay" : "hidden";
  return { railWidth, asideWidth, asideMode, railCanDock, railMode };
}

/* =====================================================================
   计时（过程行唯一的计时，只读 startedAt）
   ===================================================================== */

/**
 * 一条 assistant 消息的计时：startedAt 来自 metadata（transport 在首个流事件写入，落库，切会话不归零）；
 * 还没有 startedAt（刚发出、正在连接）时退回 pendingSince（发送时刻）。
 * `message` 是原始 UIMessage（getExternalStoreMessages 拿到的最后一条）或 undefined（乐观占位消息）。
 */
export function turnTiming(message: { metadata?: unknown } | undefined, opts: { running: boolean; pendingSince: number | null }): TurnTiming {
  const meta = (message?.metadata ?? {}) as ChatMessageMeta;
  const startedAt = meta.startedAt ?? (opts.running ? opts.pendingSince : null);
  return { startedAt: startedAt ?? null, finishedAt: meta.finishedAt ?? null, running: opts.running && !meta.finishedAt };
}

/**
 * 一轮（assistant-ui 合并的一串 UIMessage）的计时：最后一条的计时（turnTiming），开始时刻取它和第一条的 startedAt 里早的那个。
 * 过程行（TurnProcess）和来源说明行（TurnAnchor / TimelineBlock 里的 AnchorBody）的「用时」都用它，不各算各的
 */
export function turnTimingOf(originals: readonly any[], opts: { running: boolean; pendingSince: number | null }): TurnTiming {
  const first = originals[0];
  const timing = turnTiming(originals[originals.length - 1], opts);
  const firstStarted = typeof first?.metadata?.startedAt === "number" ? (first.metadata.startedAt as number) : null;
  const startedAt = firstStarted != null && (timing.startedAt == null || firstStarted < timing.startedAt) ? firstStarted : timing.startedAt;
  return { ...timing, startedAt };
}

/**
 * 把界面消息按「轮」分组：每轮 = 一条用户消息 + 紧跟着的连续 assistant 消息。
 * 轮 id = 这一串 assistant 消息里第一条的 id —— 和 assistant-ui 合并后的 thread message id 一致
 * （joinStrategy "concat-content"），所以证据 key `${turnId}:frame:12` 在正文 chip（useAuiState(s => s.message.id)）
 * 和右栏来源（遍历 visibleMessages）两边对得上。没有 assistant 回复的用户消息不成轮。
 */
export type AssistantTurn = {
  id: string;
  /** 第几轮（从 1 开始，按时间正序） */
  index: number;
  user: any | null;
  /** 这一轮的 assistant UIMessage（通常 1 条） */
  messages: any[];
};

export function assistantTurns(visibleMessages: readonly any[]): AssistantTurn[] {
  const turns: AssistantTurn[] = [];
  let lastUser: any | null = null;
  let current: AssistantTurn | null = null;
  for (const message of visibleMessages) {
    if (message?.role === "assistant") {
      if (!current) {
        current = { id: String(message.id), index: turns.length + 1, user: lastUser, messages: [] };
        turns.push(current);
      }
      current.messages.push(message);
    } else {
      current = null;
      if (message?.role === "user") lastUser = message;
    }
  }
  return turns;
}

/** 本地 id（chip / 上下文卡 / toast） */
export const localId = (prefix = "id") => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export type { ToastItem };
