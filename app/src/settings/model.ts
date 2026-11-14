/**
 * 设置页的信息架构与搜索：分类定义、记住上次打开的分类、跨分类搜索的匹配规则。
 * 纯函数，不碰 React —— 方便单测（见 model.test.ts）。
 */

export type SettingsCategory = "general" | "recording" | "scope" | "browser" | "privacy" | "ocr" | "ai";

export type CategoryDef = { id: SettingsCategory; label: string; desc: string };

/** 左侧二级导航的顺序即这里的顺序 */
export const CATEGORIES: CategoryDef[] = [
  { id: "general", label: "通用", desc: "界面外观、显示语言与首次启动引导" },
  { id: "recording", label: "录制", desc: "录制引擎、屏幕权限、采集频率与截图质量" },
  { id: "scope", label: "记录范围", desc: "选择哪些应用在前台时会被记录" },
  { id: "browser", label: "浏览器", desc: "连接浏览器扩展、按网站排除截图、无痕窗口；网页记录只保存在本机" },
  { id: "privacy", label: "隐私", desc: "截图在界面里的显示方式；全部在本机处理，不修改原图" },
  { id: "ocr", label: "文字识别", desc: "本地 OCR 引擎把截图里的文字变成可搜索的文本" },
  { id: "ai", label: "AI", desc: "各功能用的模型、模型服务、动态合并与 AI 助手扩展；密钥只保存在本机" },
];

export const DEFAULT_CATEGORY: SettingsCategory = "general";

export const isCategory = (value: unknown): value is SettingsCategory =>
  typeof value === "string" && CATEGORIES.some((c) => c.id === value);

/** 记住上次打开的分类。存储被禁 / 隐私窗口里读写会抛，一律吞掉退回默认。 */
export const SECTION_KEY = "sm_settings_section";
/** 其他页面想直接打开某个分类（如时间线空状态的「去开始录制」）时发这个事件 */
export const SECTION_EVENT = "sm:settings-section";

/** 存储不可用时的会话内兜底（标题栏面包屑也靠它跟上当前分类） */
let sessionSection: SettingsCategory | null = null;

export function readSection(): SettingsCategory {
  try {
    const v = localStorage.getItem(SECTION_KEY);
    return isCategory(v) ? v : DEFAULT_CATEGORY;
  } catch {
    return sessionSection ?? DEFAULT_CATEGORY;
  }
}

export function writeSection(id: SettingsCategory): void {
  sessionSection = id;
  try {
    localStorage.setItem(SECTION_KEY, id);
  } catch {
    /* 只在本次会话生效 */
  }
  notify();
}

/* ---- 标题栏面包屑「设置 › 录制」订阅当前分类 / 是否在搜索 ---- */
const listeners = new Set<() => void>();
let searching = false;
function notify() {
  listeners.forEach((fn) => fn());
}
export function subscribeSection(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
/** 设置页搜索框有内容时为 true（面包屑显示「搜索结果」而不是上次的分类） */
export function setSettingsSearching(next: boolean): void {
  if (searching === next) return;
  searching = next;
  notify();
}
/** useSyncExternalStore 的快照：字符串，值相等即不重渲染 */
export const crumbSnapshot = (): SettingsCategory | "search" => (searching ? "search" : readSection());

/** 设置页还没挂载时要跳的锚点：挂载后取走一次 */
let pendingAnchor: string | null = null;
export function takePendingAnchor(): string | null {
  const a = pendingAnchor;
  pendingAnchor = null;
  return a;
}

/** 事件 detail：旧调用方发的是分类 id 字符串，新的是 { id, anchor } */
export function parseSectionDetail(detail: unknown): { id: SettingsCategory; anchor?: string } | null {
  if (isCategory(detail)) return { id: detail };
  if (detail && typeof detail === "object" && isCategory((detail as any).id)) {
    const anchor = (detail as any).anchor;
    return { id: (detail as any).id, anchor: typeof anchor === "string" && anchor ? anchor : undefined };
  }
  return null;
}

/**
 * 跳到设置页的某个分类（可带锚点）：先写偏好和待跳锚点（设置页还没挂载时，挂载后会读到），
 * 再广播事件（设置页已经开着时立刻切过去）。调用方自己负责把页面切到「设置」。
 */
export function openSettingsSection(id: SettingsCategory, anchor?: string): void {
  writeSection(id);
  pendingAnchor = anchor ?? null;
  try {
    window.dispatchEvent(new CustomEvent(SECTION_EVENT, { detail: { id, anchor } }));
  } catch {
    /* 非浏览器环境 */
  }
}

/** 可被搜索的一项设置（行或复合块）的文字部分 */
export type SearchDoc = {
  title: string;
  desc?: string;
  /** 额外的同义词 / 英文名 / 旧标题，只参与匹配不显示 */
  keywords?: string;
  group?: string;
};

export const normalizeQuery = (q: string): string[] =>
  q
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

/**
 * 多个词之间是「且」：每个词都要在标题 / 说明 / 关键词 / 分组名里出现（不区分大小写，中文按子串）。
 * extra 用来塞当前语言下的翻译文案，切到英文时也能按英文搜到。
 */
export function matchesDoc(doc: SearchDoc, terms: string[], extra: string[] = []): boolean {
  if (terms.length === 0) return false;
  const hay = [doc.title, doc.desc ?? "", doc.keywords ?? "", doc.group ?? "", ...extra].join("\n").toLowerCase();
  return terms.every((term) => hay.includes(term));
}
