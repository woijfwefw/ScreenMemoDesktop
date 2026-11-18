/**
 * 「本对话详情」里「模型上下文」一节的视图模型（纯函数，不读 React 状态；ModelContext.tsx 渲染，contextView.test.ts 有单测）。
 *
 * 输入：一轮（assistantTurns 的 AssistantTurn）+ 界面上的消息 + 这一轮的清单（contextManifest.ts 的 ContextManifest，turnManifest 取），
 * 或者「下一轮（预计）」的 ContextPreview。输出：按模型实际收到的先后排好的各段（CONTEXT_SECTIONS，去掉不存在的段：不是 CLI、没有摘要；
 * 预计里没有「工具结果」），每段的 tokens、占比、一行行说明（中文原句当键 + 变量，组件里 tf）和展开后要画的东西。
 *
 * 口径（spec F17 / F2）：
 * - 占比 = tokens ÷ windowTokens（模型上下文窗口）；条形图在 capTokens × COMPACT_RATIO 处画「到这里会自动压缩」的刻度。
 * - tools.deferred（Codex code mode）：工具说明不在开头，这一段按 0 算（展开照样列工具）。
 * - API 的「工具结果」= 查到的内容 + AI 前几步自己写的（own，每一步都会再发一遍）；CLI 有 reported（CLI 报告的增量）就用它。
 * - 合计：API = 各段之和；CLI 有 lastReported（CLI 报告的最后一次请求）就用它（这时各段之和从构造上就等于它）。
 * 界面上从不显示 JSON：工具参数由 JSON Schema 拼成人话（toolParams），读不懂的写「其他类型」，不回退成 JSON（spec F21）。
 */
import {
  CONTEXT_SECTIONS,
  groupByUserStart,
  textHash,
  turnManifest,
  type ContextManifest,
  type ContextPreview,
  type ContextSectionKind,
  type ContextWindowSource,
  type TextRef,
} from "../../ai/contextManifest";
import { COMPACT_RATIO } from "../../ai/tokenEstimate";
import type { CliKind } from "../../ai/cliTools";
import { currentLang, t, tf } from "../../i18n";
import { assistantTurns, type AssistantTurn } from "./context";
import type { QueryContextPayload } from "./queryContext";
import { attachmentSummaries, chipLabel, timeSummary } from "./scopeResolver";
import { buildTurnModel, isToolPart, rowHasContext, toolKind, toolNameOf, type McpNameResolver, type ProcessRow, type ToolStep } from "./toolPresenter";
import { turnStartOf } from "./turnTimeline";
import type { ScopeChip } from "./types";

type TimeChip = Extract<ScopeChip, { kind: "time" }>;

/* =====================================================================
   类型
   ===================================================================== */

export type ContextViewState = "recorded" | "running" | "not-recorded" | "preview";

/** 选择器里「下一轮（预计）」的值 */
export const NEXT_KEY = "next";

/** 一句文案：中文原句当键（t / tf），加上变量 */
export type Copy = { key: string; vars?: Record<string, string | number> };
/** 「11 个」「6 轮」「9 步」 */
export type CountCopy = { one: string; many: string; n: number };

export const SECTION_TITLE: Record<ContextSectionKind, string> = {
  cli: "{cli} 自己加的",
  system: "给 AI 的说明",
  tools: "AI 可以用的工具",
  summary: "压缩摘要",
  history: "之前的对话",
  user: "这一轮你发的",
  results: "工具结果",
};

/** 「之前的对话」里的一组（从一条你问到下一条你问之前），和清单的 groups 从尾部对齐 */
export type HistoryRowView = {
  key: string;
  /** 这一组是第几轮（assistantTurns 的 index，和选择器、来源页同一个轮号）；对不上就是 null */
  turnIndex: number | null;
  /** 那一轮的 id（「在过程里看 ›」打开那一轮的过程列表） */
  turnId: string | null;
  question: string;
  /** AI 回答的前 3 行（去掉跟进 / 时间带块和证据标记） */
  answer: string;
  tokens: number;
  userTokens: number;
  answerTokens: number;
  toolTokens: number;
  calls: number;
  images: number;
  /** 这一组第一次工具调用的 id（「在过程里看 ›」定位用） */
  toolCallId: string | null;
};

/** 「工具结果」里的一行：过程列表的同一行（buildTurnModel 的桶），名字一字不差 */
export type ResultRowView = {
  rowKey: string;
  label: string;
  detail: string | null;
  /** Σ 清单 results.calls[成员的 toolCallId][0]；一个成员都没记到就是 null */
  tokens: number | null;
  images: number;
  running: boolean;
  members: ToolStep[];
  /** 点开有「交给 AI 的内容」可看（RowContext） */
  hasContext: boolean;
  /** 同一次查询翻的几页（RowContext 的 paged） */
  paged: boolean;
  /** 这一行第一次调用的 id（「在过程里看 ›」） */
  toolCallId: string | null;
};

export type SectionBody =
  | { type: "size-only"; basis: "measured" | "previous" | "unknown"; ref: TextRef | null }
  | { type: "text"; ref: TextRef | null; zhOnly: boolean }
  | { type: "tools"; ref: TextRef | null; deferred: boolean }
  /** text = 当前的摘要原文（hash 对得上才给）；stale = 清单里有 hash 但现在的摘要不是那一份（后来又压缩过） */
  | { type: "summary"; ref: TextRef | null; text: string | null; stale: boolean }
  | {
      type: "history";
      rows: HistoryRowView[];
      /** 没有一行行列出来的更早的组（清单里超过上限的 earlier + 界面还没载入的）合成一行 */
      earlier: { groups: number; tokens: number; notLoaded: boolean } | null;
      textOnly: boolean;
    }
  | { type: "user"; message: any | null; user: ContextManifest["user"]; preview: boolean }
  | {
      type: "results";
      rows: ResultRowView[];
      own: number;
      more: { calls: number; tokens: number } | null;
      cli: boolean;
      reported: number | null;
    };

export type ContextSectionView = {
  kind: ContextSectionKind;
  titleKey: string;
  titleVars?: Record<string, string | number>;
  count?: CountCopy;
  /** null = 不知道（cliExtra unknown） */
  tokens: number | null;
  /** tokens ÷ windowTokens */
  share: number | null;
  /** 数字前面带「≈」（CLI 自己加的） */
  approx: boolean;
  /** 数字的来源（「{cli} 报告」） */
  tag: Copy | null;
  /** 展开后最上面的几行说明 */
  notes: Copy[];
  /** 条形图 / 图例方块的颜色档（0–3，相邻的段不同档） */
  tier: number;
  body: SectionBody;
};

export type ContextView = {
  /** turnId 或 NEXT_KEY */
  key: string;
  state: ContextViewState;
  path: "api" | "cli" | null;
  cliKind: CliKind | null;
  /** 「Codex」「Claude Code」（品牌名，不翻译）；API 轮次 "" */
  cliName: string;
  capTokens: number;
  windowTokens: number;
  windowSource: ContextWindowSource | null;
  /** 自动压缩的位置（占窗口的比例，0–1）；不在窗口里就是 null */
  compactAt: number | null;
  total: number;
  share: number;
  requests: ContextManifest["requests"] | null;
  /** 这一轮你问的（「你问：…」）；预计里是 "" */
  question: string;
  sections: ContextSectionView[];
};

export type ContextViewInput =
  | { kind: "turn"; manifest: ContextManifest | null; running: boolean }
  | { kind: "preview"; preview: ContextPreview };

export type ContextViewOptions = {
  /** 现在模型上下文开头那条摘要消息的全部文字（sum_ 消息，含 SUMMARY_PREFIX 那一行）；没有就是 null */
  summaryText?: string | null;
  mcpName?: McpNameResolver;
};

/* =====================================================================
   小工具
   ===================================================================== */

const locale = () => (currentLang() === "zh" ? "zh-CN" : "en-US");

/** tokens：按界面语言的紧凑写法（中文「3.1万」，英文「31K」） */
export const fmtTokens = (n: number): string =>
  new Intl.NumberFormat(locale(), { notation: "compact", maximumFractionDigits: 1 }).format(Math.max(0, Math.round(n)));

/** 占比：「14%」；大于 0 但不到 1% 写「<1%」；null 写「不知道」 */
export function fmtShare(share: number | null): string {
  if (share == null || !Number.isFinite(share)) return t("不知道");
  if (share > 0 && share < 0.01) return "<1%";
  return new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 0 }).format(Math.max(0, share));
}

const fmtNum = (n: number) => new Intl.NumberFormat(locale()).format(n);

/** 「1 个」/「{n} 个」这类：按 n 选单复数，n 按界面语言分组 */
export const countText = (count: CountCopy): string => (count.n === 1 ? t(count.one) : tf(count.many, { n: fmtNum(count.n) }));

export const isSummaryMessage = (message: any): boolean => String(message?.id ?? "").startsWith("sum_");

const cliNameOf = (kind: CliKind | null): string => (kind === "codex" ? "Codex" : kind === "claude" ? "Claude Code" : "");

const partsOf = (message: any): any[] => (Array.isArray(message?.parts) ? message.parts : []);

/** 一条消息的正文（text part 按 sep 拼） */
function textOf(message: any, sep = "\n"): string {
  return partsOf(message)
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join(sep);
}

/** 现在模型上下文开头那条摘要消息（sum_）的全部文字（含 SUMMARY_PREFIX 那一行，和发给模型的一样）；没有就是 null */
export function summaryTextOf(messages: readonly any[]): string | null {
  const summary = messages.find(isSummaryMessage);
  return summary ? textOf(summary, "") : null;
}

/** 一句话的问题：压掉多余空白 */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const FENCE = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*(?:followups-v1|timeline-v1)(?![\w-])[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/gi;
const MARK = /[ \t]*[[【]\s*(?:frame|seg|web)\s*[:：][^\]】\n]*[\]】]/gi;
const APP = /[[【]\s*app\s*[:：]\s*([^\]|｜】\n]+?)\s*(?:[|｜][^\]】\n]*)?[\]】]/gi;

/** 其余的代码块（图表、表格以外的 ```…```）整块不要：片段是给人认出「这是哪一轮」的，不是重放 */
const ANY_FENCE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/g;

/** 一行 Markdown → 纯文字：标题 / 引用的前缀去掉，列表符号写成「•」，粗体 / 斜体 / 行内代码 / 链接只留文字 */
function plainLine(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+/, "• ")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2")
    .replace(/`+([^`\n]*)`+/g, "$1")
    .trim();
}

/**
 * 回答的前几行：去掉跟进 / 时间带块、别的代码块、表格行和证据标记（[app:名称|id] 留名称），Markdown 记号去掉，跳过空行。
 * 界面再按行数折（.aia-cx-snip）
 */
export function answerSnippet(text: string, lines = 3): string {
  return text
    .replace(FENCE, "$1")
    .replace(ANY_FENCE, "$1")
    .replace(MARK, "")
    .replace(APP, "$1")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("|") && !/^(-{3,}|\*{3,}|_{3,})$/.test(line))
    .map(plainLine)
    .filter(Boolean)
    .slice(0, lines)
    .join("\n");
}

/**
 * 这几条消息里第一次「在过程列表里有一行」的工具调用的 id（「在过程里看 ›」按它找那一行）。
 * current_time 不成步（buildTurnModel 里 kind "time" 直接跳过），用它的 id 点了什么都找不到：跳过；一个都没有就是 null（链接不出现）
 */
function firstToolCallId(messages: readonly any[]): string | null {
  for (const message of messages) {
    for (const part of partsOf(message)) {
      if (!isToolPart(part) || typeof part.toolCallId !== "string" || !part.toolCallId) continue;
      if (toolKind(toolNameOf(part)) === "time") continue;
      return part.toolCallId;
    }
  }
  return null;
}

const stepCallId = (step: ToolStep): string | null => {
  const id = (step.part as { toolCallId?: unknown } | undefined)?.toolCallId;
  return typeof id === "string" && id ? id : null;
};

/* =====================================================================
   轮次：默认选哪一轮、页脚传来的那一轮
   ===================================================================== */

/**
 * 默认选中：最新一轮有清单（或正在跑）就选它；往前找最近一轮有清单的；一轮都没有清单就选「下一轮（预计）」
 */
export function defaultContextKey(turns: readonly AssistantTurn[], runningId: string | null = null): string {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.id === runningId || turnManifest(turn.messages)) return turn.id;
  }
  return NEXT_KEY;
}

/**
 * 页脚 ⋯ 传来的那一轮（spec F19）：id 是 assistant-ui 的消息 id，在 turn.messages 的任意一条里找；找不到（保存之后 id 从 nanoid 变成 db_）
 * 按 turn.index 回落；都不行 null（调用方回落到最后一轮）
 */
export function resolveTurnRef(turns: readonly AssistantTurn[], ref: { id: string; index: number | null }): AssistantTurn | null {
  const byId = turns.find((turn) => turn.id === ref.id || turn.messages.some((message) => String(message?.id) === ref.id));
  if (byId) return byId;
  if (ref.index != null) return turns.find((turn) => turn.index === ref.index) ?? null;
  return null;
}

/* =====================================================================
   工具参数：JSON Schema → 人话（spec F21：只列顶层，嵌套写「对象 / 列表」，anyOf / oneOf 写「几种之一」，读不懂的写「其他类型」）
   ===================================================================== */

const TYPE_KEY: Record<string, string> = {
  string: "文字",
  number: "数字",
  integer: "整数",
  boolean: "是或否",
  array: "列表",
  object: "对象",
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** 一个参数的类型键（中文原句）；只有可选值、没写类型时 null（可选值本身就说明了） */
function typeKeyOf(prop: Record<string, unknown>): string | null {
  const union = Array.isArray(prop.anyOf) ? prop.anyOf : Array.isArray(prop.oneOf) ? prop.oneOf : null;
  if (union) {
    // 可空的写法（[{ type: X }, { type: "null" }]）当成 X
    const branches = union.filter((branch) => !(isObj(branch) && branch.type === "null"));
    if (branches.length === 1 && isObj(branches[0])) return typeKeyOf(branches[0]);
    return "几种之一";
  }
  let type = prop.type;
  if (Array.isArray(type)) {
    const real = type.filter((x) => x !== "null");
    if (real.length > 1) return "几种之一";
    type = real[0];
  }
  if (typeof type === "string" && TYPE_KEY[type]) return TYPE_KEY[type];
  if (type == null && Array.isArray(prop.enum)) return null;
  return "其他类型";
}

const ENUM_SHOWN = 6;

/** 一个参数的说明片段（已按界面语言写好）：类型、必填、范围、可选值 */
function paramDesc(prop: Record<string, unknown>, required: boolean): string[] {
  const out: string[] = [];
  const type = typeKeyOf(prop);
  if (type) out.push(t(type));
  if (required) out.push(t("必填"));
  // zod 的 .int() 会写上 ±Number.MAX_SAFE_INTEGER 当边界：那不是真的限制，不写（「0–9,007,199,254,740,991」对人没有意义）
  const bound = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) < Number.MAX_SAFE_INTEGER ? v : null);
  const min = bound(prop.minimum) ?? bound(prop.exclusiveMinimum);
  const max = bound(prop.maximum) ?? bound(prop.exclusiveMaximum);
  if (min != null && max != null) out.push(`${fmtNum(min)}–${fmtNum(max)}`);
  else if (min != null) out.push(`≥ ${fmtNum(min)}`);
  else if (max != null) out.push(`≤ ${fmtNum(max)}`);
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const values = prop.enum.filter((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean").map(String);
    if (values.length > 0) {
      const list = values.slice(0, ENUM_SHOWN).join(" / ") + (values.length > ENUM_SHOWN ? " / …" : "");
      out.push(tf("可选值：{list}", { list }));
    }
  }
  return out;
}

/** 「query（文字，必填）」这样的一项一项（参数名原样，说明按界面语言） */
export function toolParams(schema: unknown): string[] {
  if (!isObj(schema) || !isObj(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);
  return Object.entries(schema.properties).map(([name, raw]) => {
    const desc = isObj(raw) ? paramDesc(raw, required.has(name)) : [t("其他类型"), ...(required.has(name) ? [t("必填")] : [])];
    return desc.length ? tf("{name}（{desc}）", { name, desc: desc.join(t("，")) }) : name;
  });
}

/** 「参数：query（文字，必填）· limit（数字，1–50）」；没有参数写「没有参数」 */
export function toolParamsText(schema: unknown): string {
  const list = toolParams(schema);
  return list.length ? tf("参数：{list}", { list: list.join(" · ") }) : t("没有参数");
}

/* =====================================================================
   「这一轮你发的」里的范围（和输入框「将带上：…」同一套写法；动态标题、上下文卡标题是个人内容，标 private）
   ===================================================================== */

export type ScopeLine = { text: string; private: boolean };

export function scopeLines(payload: QueryContextPayload | null): ScopeLine[] {
  if (!payload) return [];
  const opts = typeof payload.sentAt === "number" ? { now: payload.sentAt } : {};
  const out: ScopeLine[] = attachmentSummaries(payload.attachments, opts).map((text) => ({ text, private: false }));
  const time = payload.chips.find((chip): chip is TimeChip => chip.kind === "time");
  if (time) out.push({ text: timeSummary(time, opts), private: false });
  const apps = payload.chips.filter((chip) => chip.kind === "app").map((chip) => chipLabel(chip, opts));
  if (apps.length) out.push({ text: tf("只看 {apps}", { apps: apps.join(t("、")) }), private: false });
  for (const chip of payload.chips) {
    if (chip.kind !== "segment") continue;
    const title = chip.title?.trim();
    out.push(title ? { text: tf("动态「{title}」", { title }), private: true } : { text: t("1 段动态"), private: false });
  }
  for (const card of payload.attachments) {
    const title = typeof card.title === "string" ? card.title.trim() : "";
    if (title) out.push({ text: title, private: true });
  }
  if (out.length === 0 && payload.summary) out.push({ text: payload.summary, private: true });
  return out;
}

/** 附件：图片张数 + 非图片的文件名 */
export function userFiles(message: any): { images: number; files: string[] } {
  let images = 0;
  const files: string[] = [];
  for (const part of partsOf(message)) {
    if (part?.type !== "file") continue;
    const type = String(part.mediaType ?? "");
    if (type.startsWith("image/")) images += 1;
    else files.push(String(part.filename ?? part.name ?? type ?? "").trim() || t("附件"));
  }
  return { images, files };
}

/* =====================================================================
   各段
   ===================================================================== */

/** 「之前的对话」：这一轮之前的可见消息（去掉 sum_）按 groupByUserStart 分组，和清单的 groups 从尾部对齐 */
export function historyView(
  turn: AssistantTurn | null,
  visible: readonly any[],
  manifest: ContextManifest,
): { rows: HistoryRowView[]; earlier: { groups: number; tokens: number; notLoaded: boolean } | null } {
  const messages = visible.filter((message) => !isSummaryMessage(message) && (message?.role === "user" || message?.role === "assistant"));
  let end = messages.length;
  if (turn) {
    const anchorId = String((turn.user ?? turn.messages[0])?.id ?? "");
    const at = messages.findIndex((message) => String(message?.id) === anchorId);
    end = at >= 0 ? at : messages.length;
  }
  const groups = groupByUserStart(messages.slice(0, end));
  const turnByMessage = new Map<string, AssistantTurn>();
  for (const item of assistantTurns(messages)) for (const message of item.messages) turnByMessage.set(String(message?.id), item);

  const recorded = manifest.history.groups;
  const shown = Math.min(recorded.length, groups.length);
  const rows: HistoryRowView[] = [];
  for (let i = recorded.length - shown; i < recorded.length; i++) {
    const [userTokens, answerTokens, toolTokens, calls, images] = recorded[i];
    const group = groups[groups.length - (recorded.length - i)];
    const user = group[0]?.role === "user" ? group[0] : null;
    const answers = group.filter((message) => message?.role === "assistant");
    const owner = answers.length ? turnByMessage.get(String(answers[0]?.id)) ?? null : null;
    rows.push({
      key: String((user ?? answers[0])?.id ?? `g${i}`),
      turnIndex: owner?.index ?? null,
      turnId: owner?.id ?? null,
      question: user ? oneLine(textOf(user, " ")) : "",
      answer: answerSnippet(answers.map((message) => textOf(message)).join("\n")),
      tokens: userTokens + answerTokens + toolTokens,
      userTokens,
      answerTokens,
      toolTokens,
      calls,
      images,
      toolCallId: firstToolCallId(answers),
    });
  }
  const notLoaded = recorded.length - shown;
  let notLoadedTokens = 0;
  for (let i = 0; i < notLoaded; i++) notLoadedTokens += recorded[i][0] + recorded[i][1] + recorded[i][2];
  const extra = manifest.history.earlier;
  const earlierGroups = notLoaded + (extra?.groups ?? 0);
  const earlier =
    earlierGroups > 0
      ? {
          groups: earlierGroups,
          tokens: notLoadedTokens + (extra?.tokens ?? 0),
          // 界面上这一轮之前、没列出来的组比要合成的少：有的还没载入
          notLoaded: groups.length - shown < earlierGroups,
        }
      : null;
  return { rows, earlier };
}

/** 「工具结果」：这一轮的过程行（和过程列表同一个 buildTurnModel），每行的 tokens 按成员的 toolCallId 从清单里加 */
export function resultRows(turn: AssistantTurn, manifest: ContextManifest, running: boolean, mcpName?: McpNameResolver): ResultRowView[] {
  const parts = turn.messages.flatMap(partsOf);
  const model = buildTurnModel(parts, { running, mcpName, keyPrefix: turn.id, startedAt: turnStartOf(turn.messages) });
  const calls = manifest.results.calls;
  return model.items
    .filter((item): item is ProcessRow => item.type === "row")
    .map((row) => {
      let tokens = 0;
      let images = 0;
      let recorded = false;
      for (const step of row.members) {
        const id = stepCallId(step);
        const entry = id ? calls[id] : undefined;
        if (!entry) continue;
        recorded = true;
        tokens += Number(entry[0]) || 0;
        images += Number(entry[1]) || 0;
      }
      const live = row.status === "running";
      return {
        rowKey: row.key,
        label: live ? row.running : row.label,
        detail: row.detail ?? null,
        tokens: recorded ? tokens : null,
        images,
        running: live,
        members: row.members,
        hasContext: rowHasContext(row),
        paged: row.kind === "segSearch" && (row.paging?.pages ?? 0) > 1,
        toolCallId: row.members.map(stepCallId).find((id): id is string => !!id) ?? null,
      };
    });
}

/* =====================================================================
   整个视图
   ===================================================================== */

type SectionDraft = Omit<ContextSectionView, "share" | "tier">;

/**
 * 一轮（或「下一轮（预计）」）的视图。turn = null 只用于预计（这时「之前的对话」是全部可见消息）。
 * not-recorded：这一轮没有清单（开始记录之前的老轮次），sections 为空，界面写说明和「看下一轮会发什么」；
 * running：这一轮还在跑（清单还没抓到时 sections 为空）
 */
export function turnContextView(
  turn: AssistantTurn | null,
  visible: readonly any[],
  input: ContextViewInput,
  opts: ContextViewOptions = {},
): ContextView {
  const preview = input.kind === "preview";
  const manifest = preview ? input.preview.manifest : input.manifest;
  const running = !preview && input.running;
  const key = preview || !turn ? NEXT_KEY : turn.id;
  const question = !preview && turn?.user ? oneLine(textOf(turn.user, " ")) : "";
  const state: ContextViewState = preview ? "preview" : running ? "running" : manifest ? "recorded" : "not-recorded";
  if (!manifest) {
    return {
      key,
      state,
      path: null,
      cliKind: null,
      cliName: "",
      capTokens: 0,
      windowTokens: 0,
      windowSource: null,
      compactAt: null,
      total: 0,
      share: 0,
      requests: null,
      question,
      sections: [],
    };
  }

  const cli = manifest.path === "cli";
  const cliName = cliNameOf(manifest.cliKind);
  const windowTokens = manifest.windowTokens > 0 ? manifest.windowTokens : Math.max(1, manifest.capTokens);
  const drafts: Partial<Record<ContextSectionKind, SectionDraft>> = {};

  if (cli && manifest.cliExtra) {
    const extra = manifest.cliExtra;
    const basisNote: Copy =
      extra.basis === "measured"
        ? { key: "大小 = {cli} 报告的第一次请求，减去 ScreenMemo 估算的自己那部分，所以也含估算误差", vars: { cli: cliName } }
        : extra.basis === "previous"
          ? { key: "大小按上一轮实测" }
          : { key: "大小不知道：这个版本的 {cli} 没有报告每次请求的用量", vars: { cli: cliName } };
    drafts.cli = {
      kind: "cli",
      titleKey: SECTION_TITLE.cli,
      titleVars: { cli: cliName },
      tokens: extra.tokens,
      approx: true,
      tag: null,
      notes: [
        {
          key: "{cli} 在 ScreenMemo 发的内容之外，还加了它自己的基础说明、工具说明和环境说明。读文件、跑命令这些能力 ScreenMemo 已经关掉，但这些说明仍会发给 AI。ScreenMemo 看不到这部分原文。",
          vars: { cli: cliName },
        },
        basisNote,
        ...(manifest.windowSource === "cli" ? [{ key: "模型窗口 {n}（{cli} 报告）", vars: { n: fmtTokens(windowTokens), cli: cliName } }] : []),
      ],
      body: { type: "size-only", basis: extra.basis, ref: extra.text },
    };
  }

  drafts.system = {
    kind: "system",
    titleKey: SECTION_TITLE.system,
    tokens: manifest.system.tokens,
    approx: false,
    tag: null,
    notes: [{ key: "AI 收到的就是这段原文" }],
    body: { type: "text", ref: manifest.system.text, zhOnly: true },
  };

  const deferred = manifest.tools.deferred;
  drafts.tools = {
    kind: "tools",
    titleKey: SECTION_TITLE.tools,
    count: { one: "1 个", many: "{n} 个", n: manifest.tools.count },
    tokens: deferred ? 0 : manifest.tools.tokens,
    approx: false,
    tag: null,
    notes: deferred ? [{ key: "{cli} 没把这些工具说明放在开头；AI 用到时自己去读，读到的内容算在「工具结果」里", vars: { cli: cliName || "CLI" } }] : [],
    body: { type: "tools", ref: manifest.tools.text, deferred },
  };

  if (manifest.summary) {
    const ref = manifest.summary.text;
    const current = opts.summaryText ?? null;
    const matches = !!ref && current != null && textHash("summary", current) === ref.hash;
    drafts.summary = {
      kind: "summary",
      titleKey: SECTION_TITLE.summary,
      tokens: manifest.summary.tokens,
      approx: false,
      tag: null,
      notes: [],
      body: { type: "summary", ref, text: matches ? current : null, stale: !!ref && !matches },
    };
  }

  const history = historyView(turn, visible, manifest);
  const historyGroups = manifest.history.groups.length + (manifest.history.earlier?.groups ?? 0);
  drafts.history = {
    kind: "history",
    titleKey: SECTION_TITLE.history,
    ...(historyGroups > 0 ? { count: { one: "1 轮", many: "{n} 轮", n: historyGroups } } : {}),
    tokens: manifest.history.tokens,
    approx: false,
    tag: null,
    notes:
      historyGroups === 0
        ? []
        : manifest.history.textOnly
          ? [{ key: "本机 CLI 模型只收到之前对话的文字，不带之前的工具结果" }]
          : [{ key: "之前查到的内容每一轮都会再发一遍" }],
    body: { type: "history", rows: history.rows, earlier: history.earlier, textOnly: manifest.history.textOnly },
  };

  drafts.user = {
    kind: "user",
    titleKey: SECTION_TITLE.user,
    tokens: manifest.user.tokens,
    approx: false,
    tag: null,
    notes: [],
    body: { type: "user", message: preview ? null : (turn?.user ?? null), user: manifest.user, preview },
  };

  if (!preview && turn) {
    const rows = resultRows(turn, manifest, running, opts.mcpName);
    const results = manifest.results;
    const reported = cli ? results.reported : null;
    drafts.results = {
      kind: "results",
      titleKey: SECTION_TITLE.results,
      ...(rows.length > 0 ? { count: { one: "1 步", many: "{n} 步", n: rows.length } } : {}),
      tokens: reported != null ? reported : results.tokens + results.own,
      approx: false,
      tag: reported != null ? { key: "{cli} 报告", vars: { cli: cliName } } : null,
      notes: cli
        ? [
            deferred
              ? { key: "AI 在 {cli} 里写小脚本调用工具，只把需要的部分打印给自己看；很长的会截掉中间", vars: { cli: cliName } }
              : { key: "很长的结果 {cli} 可能会截短", vars: { cli: cliName } },
          ]
        : [],
      body: { type: "results", rows, own: results.own, more: results.more, cli, reported },
    };
  }

  const sections: ContextSectionView[] = [];
  for (const kind of CONTEXT_SECTIONS) {
    const draft = drafts[kind];
    if (!draft) continue;
    sections.push({ ...draft, tier: sections.length % 4, share: draft.tokens == null ? null : draft.tokens / windowTokens });
  }
  const sum = sections.reduce((total, section) => total + (section.tokens ?? 0), 0);
  const total = cli && !preview && manifest.requests.lastReported != null ? manifest.requests.lastReported : sum;
  const compact = (manifest.capTokens * COMPACT_RATIO) / windowTokens;

  return {
    key,
    state,
    path: manifest.path,
    cliKind: manifest.cliKind,
    cliName,
    capTokens: manifest.capTokens,
    windowTokens,
    windowSource: manifest.windowSource,
    compactAt: compact > 0 && compact < 1 ? compact : null,
    total,
    share: total / windowTokens,
    requests: manifest.requests,
    question,
    sections,
  };
}
