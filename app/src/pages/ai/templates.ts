/**
 * M5 Composer：快捷任务和「我的模板」（规格 §6.3「快捷任务 /」、§9.1 第 5 项、回答 ⋯「存为快捷任务」）。
 * 内置快捷任务（P0 不含「导出本周周报」，那是 P2 的动作）+ 用户存的模板（本机 localStorage，读写都 try/catch）。
 * S1 的 QuickTasks（M6）、/ 菜单（SlashMenu）、「+」菜单的「快捷任务」、M4 的「存为快捷任务」都从这里取 / 存。
 *
 * 文案约定：内置模板的 title / description / text 是中文原文，显示和填入时过 t()（英文在 strings/composer.ts）；
 * 用户模板是用户自己写的，原样显示、原样填入。用 templateTitle / templateDescription / templateText 取显示用的文字。
 */
import { useSyncExternalStore } from "react";
import { CalendarCheck, Clock, FileText, ListTodo, ScanSearch, Users, Zap, type LucideIcon } from "lucide-react";
import { t } from "../../i18n";
import type { ScopeChipInput } from "./types";

export type QuickTemplate = {
  id: string;
  /** 中文原文（显示时过 t()） */
  title: string;
  /** 一行说明（中文原文，显示时过 t()） */
  description?: string;
  /** 填进输入框的文字（中文原文，填入时过 t()；用户模板是用户自己写的，原样） */
  text: string;
  /** 预设范围 chip */
  chips?: ScopeChipInput[];
  /** lucide 图标名（可选；templateIcon(name) 取组件） */
  icon?: string;
  /** true = 用户自己存的 */
  custom?: boolean;
};

/**
 * 内置快捷任务（规格附录 A.3 + concept.md 偏差 5 的说明文字）。P0 五个；「导出本周周报」P2 才加。
 * 预设 chip 只给「今日回顾」：其余几个问题本身要跨范围（「和上周比」），带上范围反而会和输入里的词冲突。
 */
export const BUILTIN_TEMPLATES: readonly QuickTemplate[] = Object.freeze([
  {
    id: "builtin:today-recap",
    title: "今日回顾",
    description: "按时间顺序回顾今天做了什么",
    text: "按时间顺序回顾一下我今天做了什么，每段写出用的应用和主要内容。",
    chips: [{ kind: "time", preset: "today" }],
    icon: "calendar-check",
  },
  {
    id: "builtin:time-where",
    title: "时间都去哪了",
    description: "各应用用了多久，和上周比",
    text: "这周我在各个应用上分别花了多少时间？和上周比有什么变化？",
    icon: "clock",
  },
  {
    id: "builtin:find-screen",
    title: "找回画面或文字",
    description: "描述记得的画面、文字或网页",
    text: "帮我找一个画面：",
    icon: "scan-search",
  },
  {
    id: "builtin:about",
    title: "关于某人或某项目",
    description: "串起相关的聊天、文档和网页",
    text: "把和这个人或项目有关的聊天、文档和网页按时间串起来：",
    icon: "users",
  },
  {
    id: "builtin:todos",
    title: "待办与截止日期",
    description: "找出没做完的事和截止时间",
    text: "最近有哪些没做完的事和截止日期？每条写出在哪看到的、什么时候看到的。",
    icon: "list-todo",
  },
] satisfies QuickTemplate[]);

const ICONS: Record<string, LucideIcon> = {
  "calendar-check": CalendarCheck,
  clock: Clock,
  "scan-search": ScanSearch,
  users: Users,
  "list-todo": ListTodo,
  "file-text": FileText,
  zap: Zap,
};

/** 模板的图标组件（没有 / 认不出时用 ⚡） */
export const templateIcon = (name?: string): LucideIcon => (name && ICONS[name]) || Zap;

/** 显示用的标题 / 说明 / 填入的文字（内置的过 t()，用户的原样） */
export const templateTitle = (tpl: QuickTemplate): string => (tpl.custom ? tpl.title : t(tpl.title));
export const templateDescription = (tpl: QuickTemplate): string =>
  tpl.description ? (tpl.custom ? tpl.description : t(tpl.description)) : "";
export const templateText = (tpl: QuickTemplate): string => (tpl.custom ? tpl.text : t(tpl.text));

/**
 * 填空式模板：文字以冒号 / 省略号收尾（内置的「帮我找一个画面：」「……按时间串起来：」，或者用户存的同类问题），
 * 要用户补上找什么、关于谁才发得出去 —— 首页点它只填进输入框，不直接发。看原文（内置的是中文原文），不受界面语言影响。
 */
export const needsInput = (tpl: QuickTemplate): boolean => /(?:[:：…]|\.\.\.)\s*$/.test(tpl.text);

/* ---------------- 我的模板（本机存储） ---------------- */

const KEY = "sm_ai_templates";
const MAX_TEMPLATES = 50;
const TITLE_MAX = 40;
const EMPTY: QuickTemplate[] = [];
const listeners = new Set<() => void>();

/** 存模板时只留不会过期的 chip：时间预设（不是固定日期的自定义区间）、应用。具体的动态段不留 */
function durableChips(chips: readonly ScopeChipInput[] | undefined): ScopeChipInput[] | undefined {
  const out = (chips ?? [])
    .filter((c) => (c.kind === "time" ? c.preset !== "custom" && c.start == null : c.kind === "app" ? !!c.appId : false))
    .map((c) => (c.kind === "time" ? { kind: "time" as const, preset: c.preset } : { kind: "app" as const, appId: (c as { appId: string }).appId }));
  return out.length ? out : undefined;
}

function sanitize(raw: unknown): QuickTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<QuickTemplate>;
  if (typeof r.id !== "string" || typeof r.text !== "string" || !r.text.trim()) return null;
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : r.text.trim();
  return {
    id: r.id,
    title: title.slice(0, TITLE_MAX),
    ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}),
    text: r.text,
    ...(Array.isArray(r.chips) ? { chips: durableChips(r.chips as ScopeChipInput[]) } : {}),
    ...(typeof r.icon === "string" ? { icon: r.icon } : {}),
    custom: true,
  };
}

function load(): QuickTemplate[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return EMPTY;
    return parsed.map(sanitize).filter((x): x is QuickTemplate => x !== null);
  } catch {
    return EMPTY;
  }
}

let mine: QuickTemplate[] = load();

function commit(next: QuickTemplate[]) {
  mine = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 存不进去就只在这次运行里有效 */
  }
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => mine;

/** 用户存的模板（最新的在前），变化时重渲染 */
export function useMyTemplates(): QuickTemplate[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** 不在组件里时读一次 */
export const getMyTemplates = (): QuickTemplate[] => mine;

/**
 * 存为快捷任务。title 省略或空 = 取文字的开头。同样文字的模板已经有了就更新它（挪到最前）。
 * 返回存好的模板；文字为空返回 null。
 */
export function saveTemplate(template: Omit<QuickTemplate, "id" | "custom">): QuickTemplate | null {
  const text = template.text?.trim();
  if (!text) return null;
  const firstLine = text.split(/\r?\n/)[0].trim();
  const title = (template.title?.trim() || firstLine).slice(0, TITLE_MAX);
  const existing = mine.find((m) => m.text.trim() === text);
  const saved: QuickTemplate = {
    id: existing?.id ?? `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    title,
    ...(template.description?.trim() ? { description: template.description.trim() } : {}),
    text,
    ...(durableChips(template.chips) ? { chips: durableChips(template.chips) } : {}),
    ...(template.icon ? { icon: template.icon } : {}),
    custom: true,
  };
  commit([saved, ...mine.filter((m) => m.id !== saved.id)].slice(0, MAX_TEMPLATES));
  return saved;
}

/** 删除一个用户模板 */
export function deleteTemplate(id: string): void {
  if (!mine.some((m) => m.id === id)) return;
  commit(mine.filter((m) => m.id !== id));
}

/** 按输入过滤（标题、说明、文字；内置的按当前语言和中文原文都认） */
export function filterTemplates(list: readonly QuickTemplate[], query: string): QuickTemplate[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  return list.filter((tpl) =>
    [templateTitle(tpl), templateDescription(tpl), tpl.title, tpl.custom ? tpl.text : ""].some((s) => s && s.toLowerCase().includes(q)),
  );
}
