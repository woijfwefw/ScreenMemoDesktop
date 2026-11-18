/**
 * M3 Process / D03：工具调用 → 界面上的一句话，以及过程区用的纯逻辑（无 React，单测在 turnProcess.test.ts / turnModel.conv4.test.ts）：
 * - presentTool：一次调用的一句话（完成 / 进行中两种说法）+ 命中数；带时间段的按 rangeName 写整句
 *   （「翻本周的动态」「列出 11/9–11/15 的截图」：和这一轮开始的时刻比认得出本周 / 上周 / 今天 / 昨天就用预设，否则写日期区间）
 * - buildTurnModel：一条 assistant 消息（可能是几条 UIMessage concat 起来的）的全部 part → 过程列表（D03 §3.3）：
 *   接上被切开的推理（id 去掉 #n 相同）；工具调用按「桶」合成一行（截图文字有搜索词的、细读、查看截图各整轮一行；
 *   搜索动态 / 画面内容 / 应用用时按参数签名，翻页自然合在一起；动态总结按段；动态样本只合相邻的；外部 MCP 同名连续 ≥3 次才合；
 *   update_todos 是一行「定了 N 步计划」）；失败并进之后第一个同名成功的那一行（「参数不对，已重试」），再没有同名的才自成一行；
 *   每行放在它第一次成功的位置，推理和说明原位不动、不打断合并。行上带范围条的时间段和帧刻度、翻页读数、关键词表、缩略图 id
 * - givenSummary / givenSummaryText：「看交给 AI 的内容」后面的摘要（AI 真正收到的条数）
 * - stepErrorText：步骤上的报错说法（参数没通过校验 →「参数不对，没有执行」，原句留给「看交给 AI 的内容」）
 * - summarizeTurn：同类计数的摘要「查了 6 段动态，细读 2 张截图」（完成后过程行只写用时，这句放在过程行的悬停提示里）
 * - autoExpanded：运行中要不要自动展开步骤列表（有时间带时不展开）
 * - compactionBoundary：压缩分隔线放在哪条消息前 / 后
 * - formatDuration / turnElapsed：计时（只读 startedAt / finishedAt）
 * - redactToolInput / displayToolOutput：工具参数的脱敏（MCP 请求头、URL 查询参数）和结果去内部字段（界面上已经不显示原始调用，目前只有单测在用）
 * - ToolStep.hasContext：这次调用在「看交给 AI 的内容」里有没有东西（内容在 toolContext.ts，和它的 stepContext 不为 null 一致）
 * - partSignature / layoutMessageParts：一条消息里哪些 part 进正文、哪些是卡片（AiAssistantMessage）
 *
 * 下面这几个是契约，签名不改：
 * - TOOL_LABELS / toolLabel(name)：工具的原始叫法（原来给调用日志用；调用日志已从界面上去掉，目前只有单测在用）
 * - toolSummary(part)：Ai.tsx 写 save_tool_call 留痕时用（存库的中文摘要）
 * - toolSummaryText(part)：一次调用的一句话摘要（报错按界面语言重说；原来给原始调用 / 调用日志用，目前只有单测在用）
 *
 * part 都是 AI SDK 的 UIMessage part：工具是 `type: "tool-<name>"`（或 `dynamic-tool` + toolName），
 * state 为 input-streaming / input-available / approval-requested / approval-responded / output-available / output-error / output-denied。
 */
import { currentLang, t, tf } from "../../i18n";
import { chatErrorText, toolResultForDisplay } from "../../ai/chatErrors";
import { PAGE_DEFAULT, parseLocal } from "../../ai/toolArgs";
import { modelVisibleOutput } from "../../ai/toolPayload";
import { dateRangeText, rangePreset, type RangePreset } from "./dateFormat";
// turnTimeline 也 import 这里（toolNameOf 等）：两边都只在函数里用对方，循环引用不影响模块初始化
import { frameTimesOf, RANGED_TOOLS, toolRangeOf, type TimeRange } from "./turnTimeline";

/* =====================================================================
   旧接口（契约）
   ===================================================================== */

export const TOOL_LABELS: Record<string, string> = {
  search_segments: "搜索动态",
  get_segment_result: "读取事件详情",
  get_segment_samples: "获取事件样本",
  search_screenshots_ocr: "搜索 OCR",
  search_ai_image_meta: "搜索图片描述",
  get_images: "查看图片",
  get_frame_text: "细读帧",
  generate_image: "生成图片",
  update_todos: "更新计划",
  delegate_subagents: "并行子代理",
  use_skill: "读取 Skill",
  list_mcp_servers: "查看 MCP 服务",
  preview_mcp_config_import: "预览 MCP 配置",
  configure_mcp_server: "配置 MCP 服务",
  sync_mcp_server: "同步 MCP 工具",
  set_mcp_tool_options: "更新 MCP 工具",
  current_time: "看了下时间",
};

export const toolLabel = (name: string) =>
  (TOOL_LABELS[name] ? t(TOOL_LABELS[name]) : undefined) ??
  (name.startsWith("mcp__") ? `MCP · ${name.split("__").slice(-1)[0] || name}` : name);

/** 工具卡片 / 留痕用的摘要（中文原句；part 是 AI SDK 的 tool UI part：type = "tool-<name>"） */
export function toolSummary(part: any): string {
  const input = part.input ?? {};
  const output = part.output ?? {};
  if (part.state === "output-error") return part.errorText || "执行失败";
  if (part.state === "output-denied") return "用户拒绝执行";
  if (output.error) return `错误：${output.error}`;
  const name = toolNameOf(part);
  switch (name) {
    case "search_screenshots_ocr":
    case "search_ai_image_meta":
    case "search_segments": {
      const shown = output.count;
      const total = output.total_count;
      const query = input.query?.trim();
      return `${query ? `「${query}」 · ` : ""}${shown != null ? `返回 ${shown} 条` : ""}${total != null && total !== shown ? `（共 ${total} 条）` : ""}`;
    }
    case "get_segment_result":
      return input.segment_id ? `事件 #${input.segment_id}` : "";
    case "get_segment_samples":
      return `事件 #${input.segment_id ?? "?"}${output.count != null ? ` · ${output.count} 帧` : ""}`;
    case "get_images":
      return output.count != null ? `已加载 ${output.count} 张` : `${input.ids?.length ?? 0} 张`;
    case "get_frame_text":
      return `${(input.ids ?? []).map((i: number) => `#${i}`).join(" ")}${output.count != null ? ` · ${output.count} 帧` : ""}`;
    case "generate_image":
      return output.count != null ? `已生成 ${output.count} 张` : `${input.count ?? 1} 张`;
    case "update_todos":
      return `${output.count ?? input.items?.length ?? 0} 项`;
    case "delegate_subagents":
      return output.count != null
        ? `${output.count} 个子代理${output.ok === false ? " · 部分失败" : ""}`
        : `${input.tasks?.length ?? 0} 个任务`;
    case "use_skill":
      return output.name || input.name || "";
    case "list_mcp_servers":
      return output.count != null ? `${output.count} 个服务` : "";
    case "configure_mcp_server":
      return `${input.action ?? "更新"}${output.tools_changed ? " · 下轮生效" : ""}`;
    case "sync_mcp_server":
      return output.count != null ? `同步 ${output.count} 个工具` : input.name || input.id || "";
    case "set_mcp_tool_options":
      return `${input.enabled ? "启用" : "停用"} ${input.dynamic_name ?? ""}`;
    case "current_time":
      return output.now_local ?? "";
    default:
      if (name.startsWith("mcp__")) return output.ok === false ? `MCP 错误：${output.error ?? "调用失败"}` : "外部 MCP 调用完成";
      return output.count != null ? `${output.count} 条` : "";
  }
}

/**
 * 数到 1 时用单数的那一句：中文两句一样，英文「1 Moment / 2 Moments」「1 screenshot / 3 screenshots」要分开
 * （tf 只做占位符替换，不管单复数）。many 里的占位符名是 key（默认 {count}）
 */
export const counted = (n: number, one: string, many: string, key = "count"): string => (n === 1 ? t(one) : tf(many, { [key]: n }));

/** 工具卡片上显示的摘要：报错走翻译（工具报错是写给模型的中文，英文界面也要看得懂；带编号的原句按 chatErrorText 认），其余沿用 toolSummary */
export function toolSummaryText(part: any): string {
  if (part.state === "output-error") return chatErrorText(part.errorText || t("执行失败"));
  if (part.state === "output-denied") return t("已拒绝");
  if (part.output?.error) return tf("错误：{e}", { e: chatErrorText(String(part.output.error)) });
  return localizedSummary(part);
}

/** toolSummary 的界面版：同样的内容按界面语言写（toolSummary 本身是落库留痕用的中文原句，签名和输出不变） */
function localizedSummary(part: any): string {
  const input = part.input ?? {};
  const output = part.output ?? {};
  const name = toolNameOf(part);
  const n = (value: unknown) => Number(value);
  switch (name) {
    case "search_screenshots_ocr":
    case "search_ai_image_meta":
    case "search_segments": {
      const shown = output.count;
      const total = output.total_count;
      const query = input.query?.trim();
      const head = [query ? tf("「{q}」", { q: query }) : "", shown != null ? tf("返回 {n} 条", { n: n(shown) }) : ""].filter(Boolean).join(" · ");
      return `${head}${total != null && total !== shown ? tf("（共 {n} 条）", { n: n(total) }) : ""}`;
    }
    case "get_segment_result":
      return input.segment_id ? tf("事件 #{id}", { id: input.segment_id }) : "";
    case "get_segment_samples":
      return [tf("事件 #{id}", { id: input.segment_id ?? "?" }), output.count != null ? counted(n(output.count), "1 帧", "{n} 帧", "n") : ""].filter(Boolean).join(" · ");
    case "get_images":
      return output.count != null ? tf("已加载 {n} 张", { n: n(output.count) }) : tf("{n} 张", { n: input.ids?.length ?? 0 });
    case "get_frame_text":
      return [(input.ids ?? []).map((i: number) => `#${i}`).join(" "), output.count != null ? counted(n(output.count), "1 帧", "{n} 帧", "n") : ""].filter(Boolean).join(" · ");
    case "generate_image":
      return output.count != null ? tf("已生成 {n} 张", { n: n(output.count) }) : tf("{n} 张", { n: input.count ?? 1 });
    case "update_todos":
      return counted(n(output.count ?? input.items?.length ?? 0), "1 项", "{n} 项", "n");
    case "delegate_subagents":
      return output.count != null
        ? `${counted(n(output.count), "1 个子代理", "{n} 个子代理", "n")}${output.ok === false ? t(" · 部分失败") : ""}`
        : counted(n(input.tasks?.length ?? 0), "1 个任务", "{n} 个任务", "n");
    case "use_skill":
      return output.name || input.name || "";
    case "list_mcp_servers":
      return output.count != null ? counted(n(output.count), "1 个服务", "{n} 个服务", "n") : "";
    case "configure_mcp_server":
      return `${input.action ?? t("更新")}${output.tools_changed ? t(" · 下轮生效") : ""}`;
    case "sync_mcp_server":
      return output.count != null ? counted(n(output.count), "同步 1 个工具", "同步 {n} 个工具", "n") : input.name || input.id || "";
    case "set_mcp_tool_options":
      return `${input.enabled ? t("启用") : t("停用")} ${input.dynamic_name ?? ""}`;
    case "current_time":
      return output.now_local ?? "";
    default:
      if (name.startsWith("mcp__")) return output.ok === false ? tf("MCP 错误：{e}", { e: output.error ?? t("调用失败") }) : t("外部 MCP 调用完成");
      return output.count != null ? tf("{n} 条", { n: n(output.count) }) : "";
  }
}

/* =====================================================================
   part 工具函数
   ===================================================================== */

export type RawPart = { type: string; [key: string]: any };

export const isToolPart = (part: any): boolean =>
  typeof part?.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool");

/** 工具名（`tool-search_segments` → `search_segments`；dynamic-tool 读 toolName） */
export function toolNameOf(part: any): string {
  if (!part || typeof part.type !== "string") return "";
  if (part.type === "dynamic-tool") return String(part.toolName ?? "");
  return part.type.startsWith("tool-") ? part.type.slice(5) : "";
}

/** 工具结果里写给模型看的报错（工具不抛异常，出错时返回 { error }；外部 MCP 是 ok:false） */
export function toolErrorOf(part: any): string | null {
  if (part?.state === "output-error") return String(part.errorText || "执行失败");
  if (part?.state !== "output-available") return null;
  const output = part.output;
  if (output && typeof output === "object") {
    if (typeof output.error === "string" && output.error) return output.error;
    if (toolNameOf(part).startsWith("mcp__") && output.ok === false) return String(output.error ?? "调用失败");
  }
  return null;
}

/* =====================================================================
   工具 → 一句话（D03 §3.3 文案表）
   ===================================================================== */

export type ToolKind =
  | "segSearch"
  | "segOpen"
  | "ocr"
  | "meta"
  | "images"
  | "frameText"
  | "generate"
  | "skill"
  | "mcp"
  | "mcpAdmin"
  | "mcpConfig"
  | "subagents"
  | "todos"
  | "time"
  | "usage"
  | "other";

export function toolKind(name: string): ToolKind {
  switch (name) {
    case "search_segments":
      return "segSearch";
    case "get_segment_result":
    case "get_segment_samples":
      return "segOpen";
    case "search_screenshots_ocr":
      return "ocr";
    case "search_ai_image_meta":
      return "meta";
    case "get_images":
      return "images";
    case "get_frame_text":
      return "frameText";
    case "generate_image":
      return "generate";
    case "use_skill":
      return "skill";
    case "configure_mcp_server":
      return "mcpConfig";
    case "list_mcp_servers":
    case "preview_mcp_config_import":
    case "sync_mcp_server":
    case "set_mcp_tool_options":
      return "mcpAdmin";
    case "delegate_subagents":
      return "subagents";
    case "update_todos":
      return "todos";
    case "current_time":
      return "time";
    case "get_app_usage":
      return "usage";
    default:
      return name.startsWith("mcp__") ? "mcp" : "other";
  }
}

/** 外部 MCP 工具名 → 「{server}」的 {tool}（给了 resolver 就用设置里的服务名 / 工具名） */
export type McpNameResolver = (dynamicName: string) => { server: string; tool: string } | null;

export function mcpNames(name: string, resolve?: McpNameResolver): { server: string; tool: string } {
  const found = resolve?.(name);
  if (found) return found;
  const pieces = name.split("__").filter(Boolean);
  return { server: pieces[1] ?? "MCP", tool: pieces.slice(2).join("__") || pieces[pieces.length - 1] || name };
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const objectOf = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;

/** 数字按界面语言分组「1,317」（同 SourcesPanel.fmtInt；这里是纯逻辑模块，不 import 组件文件） */
export const fmtCount = (n: number): string => new Intl.NumberFormat(currentLang() === "zh" ? "zh-CN" : "en-US").format(Math.round(n));

/** 数到 1 用单数那一句（同 counted），其余数字按 fmtCount 分组；vars 是其余占位符 */
function plural(n: number, one: string, many: string, vars: Record<string, string | number> = {}, key = "count"): string {
  return n === 1 ? tf(one, vars) : tf(many, { ...vars, [key]: fmtCount(n) });
}

/* ---------- 时间段的叫法（rangeName） ---------- */

/**
 * 一次调用查的时间段（行文案用）：和 turnTimeline.toolRangeOf 同一个口径（parseLocal，纯日期的结束取次日零点；
 * 没写结束 = 这一轮开始的时刻；get_app_usage 优先用结果里规范化后的起止），但失败的调用也按它的参数算（没恢复的失败那一行照样说「列出 … 的截图」）。
 * 没写起点 / 读不懂 / 结束不晚于起点 → null（文案用不带范围的整句）
 */
export function callRange(name: string, input: Record<string, any>, output: unknown, startedAt: number | null): TimeRange | null {
  let startRaw = str(input.start_local);
  let endRaw = str(input.end_local);
  const o = objectOf(output);
  if (name === "get_app_usage" && o) {
    startRaw = str(o.start_local) || startRaw;
    endRaw = str(o.end_local) || endRaw;
  }
  const start = startRaw ? parseLocal(startRaw) : null;
  if (start == null) return null;
  const end = endRaw ? parseLocal(endRaw, true) : startedAt;
  if (end == null || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

/**
 * 时间段 → 叫法：和这一轮开始时刻（startedAt）比认得出「今天 / 昨天 / 本周 / 上周」就给预设（dateFormat.rangePreset，周起始跟随区域），
 * 否则只有日期区间（dateRangeText：zh「11/9–11/15」、en「Nov 9 – 15」）。startedAt 不给时不认预设（重开历史时「本周」不能变成「上周」，
 * 所以绝不拿 Date.now() 当「现在」）
 */
export function rangeName(range: TimeRange | null, startedAt?: number | null): { preset: RangePreset | null; text: string } | null {
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  const preset = startedAt != null ? rangePreset(range, startedAt) : null;
  return { preset, text: dateRangeText(range.start, range.end, startedAt ?? undefined) };
}

type Phrase = { done: string; running: string };
/** 带时间段的整句：每个预设一条整句词条（英文不把「This week」拼进句子），区间一条，没有范围一条 */
type RangePhrases = Record<RangePreset | "range" | "none", Phrase>;

const SEG_SCAN: RangePhrases = {
  thisWeek: { done: "翻本周的动态", running: "正在翻本周的动态" },
  lastWeek: { done: "翻上周的动态", running: "正在翻上周的动态" },
  today: { done: "翻今天的动态", running: "正在翻今天的动态" },
  yesterday: { done: "翻昨天的动态", running: "正在翻昨天的动态" },
  range: { done: "翻 {range} 的动态", running: "正在翻 {range} 的动态" },
  none: { done: "翻动态", running: "正在翻动态" },
};
const SHOT_LIST: RangePhrases = {
  thisWeek: { done: "列出本周的截图", running: "正在列出本周的截图" },
  lastWeek: { done: "列出上周的截图", running: "正在列出上周的截图" },
  today: { done: "列出今天的截图", running: "正在列出今天的截图" },
  yesterday: { done: "列出昨天的截图", running: "正在列出昨天的截图" },
  range: { done: "列出 {range} 的截图", running: "正在列出 {range} 的截图" },
  none: { done: "列出截图", running: "正在列出截图" },
};
const META_SCAN: RangePhrases = {
  thisWeek: { done: "按画面内容找本周的截图", running: "正在按画面内容找本周的截图" },
  lastWeek: { done: "按画面内容找上周的截图", running: "正在按画面内容找上周的截图" },
  today: { done: "按画面内容找今天的截图", running: "正在按画面内容找今天的截图" },
  yesterday: { done: "按画面内容找昨天的截图", running: "正在按画面内容找昨天的截图" },
  range: { done: "按画面内容找 {range} 的截图", running: "正在按画面内容找 {range} 的截图" },
  none: { done: "按画面内容找截图", running: "正在按画面内容找截图" },
};
const USAGE_SUM: RangePhrases = {
  thisWeek: { done: "统计了本周的应用用时", running: "正在统计本周的应用用时" },
  lastWeek: { done: "统计了上周的应用用时", running: "正在统计上周的应用用时" },
  today: { done: "统计了今天的应用用时", running: "正在统计今天的应用用时" },
  yesterday: { done: "统计了昨天的应用用时", running: "正在统计昨天的应用用时" },
  range: { done: "统计了 {range} 的应用用时", running: "正在统计 {range} 的应用用时" },
  none: { done: "统计了应用用时", running: "正在统计应用用时" },
};

function rangePhrase(table: RangePhrases, words: ReturnType<typeof rangeName>): { label: string; running: string } {
  const phrase = words == null ? table.none : words.preset ? table[words.preset] : table.range;
  const vars = { range: words?.text ?? "" };
  return { label: tf(phrase.done, vars), running: tf(phrase.running, vars) };
}

/** 动态 v2 的标题（get_segment_result 的 structured_json 可能被截断，不整段解析，只找 title 字段）；摘要被守卫拦下时不写 */
function segmentTitle(output: any): string {
  if (!output || output.summary_withheld) return "";
  const raw = typeof output.structured_json === "string" ? output.structured_json : "";
  const m = /"title"\s*:\s*"((?:[^"\\]|\\.){1,120})"/.exec(raw);
  if (!m) return "";
  try {
    return String(JSON.parse(`"${m[1]}"`)).trim();
  } catch {
    return m[1].trim();
  }
}

export type ToolPresentation = {
  /** 完成后的一句话（不含命中数） */
  label: string;
  /** 命中数 / 补充（「6 段」「3 张」），没有为 undefined */
  detail?: string;
  /** 进行中的说法（活标题「正在…」用） */
  running: string;
};

export type PresentOptions = {
  mcpName?: McpNameResolver;
  /** 这一轮开始的时刻：rangeName 认「本周 / 上周 / 今天 / 昨天」的「现在」；不给时只写日期区间 */
  startedAt?: number | null;
  /** get_segment_samples：同一轮 get_segment_result 给过的这段动态的标题（守卫拦下的不给） */
  segTitle?: string;
};

/** 一次工具调用 → 一句话。count 类数字只在有结果时给（筛查后的条数：AI 实际看到的） */
export function presentTool(name: string, input: any, output: any, opts: PresentOptions = {}): ToolPresentation {
  const i = objectOf(input) ?? {};
  const o = objectOf(output);
  const q = str(i.query);
  const startedAt = opts.startedAt ?? null;
  const words = () => rangeName(callRange(name, i, o, startedAt), startedAt);
  /** one = 数到 1 时的单数说法（英文要分单复数的才给） */
  const count = (value: unknown, key: string, one?: string) => {
    const n = num(value);
    return n == null ? undefined : one ? plural(n, one, key) : tf(key, { count: fmtCount(n) });
  };
  const askedIds = Array.isArray(i.ids) ? i.ids.length : null;
  switch (toolKind(name)) {
    case "segSearch":
      if (q) return { label: tf("搜索动态「{q}」", { q }), detail: count(o?.count, "{count} 段"), running: tf("正在搜索动态「{q}」", { q }) };
      return { ...rangePhrase(SEG_SCAN, words()), detail: count(o?.count, "{count} 段") };
    case "segOpen": {
      if (name === "get_segment_samples") {
        const title = opts.segTitle ?? "";
        const n = num(o?.count);
        const label =
          n == null
            ? title
              ? tf("看了动态「{title}」的截图", { title })
              : t("看了一段动态的截图")
            : title
              ? plural(n, "看了动态「{title}」的 1 张截图", "看了动态「{title}」的 {count} 张截图", { title })
              : plural(n, "看了一段动态的 1 张截图", "看了一段动态的 {count} 张截图");
        return { label, running: title ? tf("正在看动态「{title}」的截图", { title }) : t("正在看一段动态的截图") };
      }
      const title = segmentTitle(o) || opts.segTitle || "";
      return {
        label: title ? tf("读了动态「{title}」的完整总结", { title }) : t("读了一段动态的完整总结"),
        running: title ? tf("正在读动态「{title}」的完整总结", { title }) : t("正在读一段动态的完整总结"),
      };
    }
    case "ocr": {
      const app = str(i.app);
      if (q) {
        return {
          label: app ? tf("在 {app} 的截图文字里找「{q}」", { app, q }) : tf("在截图文字里找「{q}」", { q }),
          detail: count(o?.count, "{count} 处"),
          running: app ? tf("正在 {app} 的截图文字里找「{q}」", { app, q }) : tf("正在截图文字里找「{q}」", { q }),
        };
      }
      // 没有搜索词 = 按时间列出那段时间的截图（结果是截图，不是「处」）
      return { ...rangePhrase(SHOT_LIST, words()), detail: count(o?.count, "{count} 张") };
    }
    case "usage":
      return rangePhrase(USAGE_SUM, words());
    case "meta":
      if (q) return { label: tf("按画面内容找「{q}」", { q }), detail: count(o?.count, "{count} 张"), running: tf("正在按画面内容找「{q}」", { q }) };
      return { ...rangePhrase(META_SCAN, words()), detail: count(o?.count, "{count} 张") };
    case "images": {
      const n = num(o?.count) ?? (Array.isArray(o?.frame_ids) ? o.frame_ids.length : null) ?? askedIds;
      return {
        label: n == null ? t("查看截图") : plural(n, "看了 1 张截图", "看了 {count} 张截图"),
        running: askedIds ? plural(askedIds, "正在看 1 张截图", "正在看 {count} 张截图") : t("正在查看截图"),
      };
    }
    case "frameText": {
      const n = num(o?.count) ?? askedIds;
      return {
        label: n == null ? t("细读截图里的文字") : plural(n, "细读了 1 张截图里的文字", "细读了 {count} 张截图里的文字"),
        running: askedIds ? plural(askedIds, "正在细读 1 张截图里的文字", "正在细读 {count} 张截图里的文字") : t("正在细读截图里的文字"),
      };
    }
    case "generate":
      return {
        label: t("生成了图片"),
        detail: count(o?.count ?? (Array.isArray(o?.images) ? o.images.length : null), "{count} 张"),
        running: t("正在生成图片"),
      };
    case "skill": {
      const skill = str(o?.name) || str(i.name);
      return {
        label: skill ? tf("用了技能「{name}」", { name: skill }) : t("用了技能"),
        running: skill ? tf("正在读取技能「{name}」", { name: skill }) : t("正在读取技能"),
      };
    }
    case "mcp": {
      const { server, tool } = mcpNames(name, opts.mcpName);
      return { label: tf("用了「{server}」的 {tool}", { server, tool }), running: tf("正在用「{server}」的 {tool}", { server, tool }) };
    }
    case "mcpConfig":
      return { label: t("修改外部 MCP 设置"), running: t("正在修改外部 MCP 设置") };
    case "mcpAdmin":
      switch (name) {
        case "list_mcp_servers":
          return { label: t("查看了 MCP 服务"), detail: count(o?.count, "{count} 个"), running: t("正在查看 MCP 服务") };
        case "preview_mcp_config_import":
          return { label: t("预览了 MCP 配置"), detail: count(o?.count, "{count} 个"), running: t("正在预览 MCP 配置") };
        case "sync_mcp_server":
          return { label: t("同步了 MCP 工具"), detail: count(o?.count, "{count} 个"), running: t("正在同步 MCP 工具") };
        default: {
          const tool = str(i.dynamic_name);
          return {
            label: i.enabled === false ? tf("停用了 MCP 工具 {name}", { name: tool }) : tf("启用了 MCP 工具 {name}", { name: tool }),
            running: t("正在更新 MCP 工具"),
          };
        }
      }
    case "subagents": {
      const n = num(o?.count) ?? (Array.isArray(i.tasks) ? i.tasks.length : 0);
      const label = counted(n, "1 个助手分头查找", "{count} 个助手分头查找");
      return { label, running: label };
    }
    case "todos": {
      const items = Array.isArray(o?.items) ? o.items : Array.isArray(i.items) ? i.items : [];
      const label = plural(items.length, "定了 1 步计划", "定了 {count} 步计划");
      return { label, running: label };
    }
    case "time":
      return { label: t("看了下时间"), running: t("正在看时间") };
    default:
      return { label: tf("用了工具 {name}", { name }), running: tf("正在用工具 {name}", { name }) };
  }
}

/** 一次调用里「看过的截图」id（缩略图条用；只给 get_images / get_frame_text，其余是检索结果不是「看过」） */
export function viewedFrameIds(name: string, input: any, output: any): number[] {
  const kind = toolKind(name);
  if (kind !== "images" && kind !== "frameText") return [];
  const ids: unknown[] =
    output && Array.isArray(output.frame_ids)
      ? output.frame_ids
      : output && Array.isArray(output.frames)
        ? output.frames.map((frame: any) => frame?.id)
        : // 还在跑：先按请求的 id（缩略图只放守卫放行、缓存里有的帧）
          output == null && Array.isArray(input?.ids)
          ? input.ids
          : [];
  return [...new Set(ids.filter((id): id is number => typeof id === "number" && Number.isFinite(id)))];
}

/* =====================================================================
   过程模型
   ===================================================================== */

export type StepStatus = "running" | "done" | "error" | "waiting" | "denied" | "stopped";

export type SubagentRow = { key: string; name: string; status: StepStatus; durationMs?: number; error?: string };

/** 一次工具调用（行里的成员；「看交给 AI 的内容」按它逐次列出） */
export type ToolStep = {
  type: "tool";
  key: string;
  name: string;
  kind: ToolKind;
  status: StepStatus;
  label: string;
  detail?: string;
  running: string;
  /** 界面上的报错说法（stepErrorText：参数没通过校验 →「参数不对，没有执行」，其余按界面语言重说） */
  error?: string;
  /** 工具自己量的执行时长（timed() 的 duration_ms，落库，重开也在） */
  durationMs?: number;
  frameIds: number[];
  subagents?: SubagentRow[];
  /**
   * 「看交给 AI 的内容」里有东西：完成的（和 toolContext.ts stepContext 不为 null 一致）或失败的（列 AI 收到的报错原句），
   * 改 MCP 设置（有自己的卡片）、计划、看时间除外
   */
  hasContext: boolean;
  part: RawPart;
  /** 报错原句（AI 收到的那句，只在「看交给 AI 的内容」里显示） */
  rawError?: string;
};

export type ReasoningStep = { type: "reasoning"; key: string; text: string; status: "running" | "done" };
export type NoteItem = { type: "note"; key: string; text: string };

/** 过程列表里的一行：一个桶（§3.3 分组规则）里的全部调用，含并进来的失败 */
export type ProcessRow = {
  type: "row";
  key: string;
  kind: ToolKind | "plan";
  name: string;
  status: StepStatus;
  label: string;
  running: string;
  detail?: string;
  /** 桶里每一次（含失败），按调用先后；「看交给 AI 的内容」逐次列出 */
  members: ToolStep[];
  /** 失败后同名重试成功的次数；invalid = 全是参数没通过校验 */
  retry?: { count: number; invalid: boolean };
  /** 没恢复的失败那一句（人话；原句在「看交给 AI 的内容」里） */
  error?: string;
  /** Σ duration_ms（≥1000 才显示） */
  durationMs?: number;
  /** 范围条：这一行查的时间段（没写起点的是 start: -Infinity，axis.x() 夹到 0） */
  ranges: TimeRange[];
  /** 范围条上的帧刻度；时刻是工具结果里的 time_local，查不到为 null（组件再查证据缓存，都没有就不画） */
  ticks: { id: number; at: number | null }[];
  /** 截图文字整轮聚合那一行的关键词表：calls = 成功次数（含翻页），hits = 各签名 total_count 之和，given = AI 收到的条数 */
  queries?: { q: string; calls: number; hits: number; given: number }[];
  /** 细读 / 查看截图那一行的缩略图（各次结果的帧 id 并集，按出现先后） */
  frameIds?: number[];
  /** 计划那一行的条目（最新一次 update_todos） */
  planItems?: string[];
  /** 翻页读数：pages 页数、read 各页 count 之和、total 最后一个成功页的 total_count、done 最后一页 has_more === false */
  paging?: { pages: number; read: number; total: number | null; done: boolean };
};

export type ProcessItem = ProcessRow | ReasoningStep | NoteItem;

/** 「看交给 AI 的内容」的摘要：全部是 AI 真正收到的条数（count），不是命中总数 */
export type GivenSummary = { segments: number; ocr: number; fullText: number; summaries: number; samples: number; descriptions: number };

export type TurnModel = {
  /** 过程列表：行（工具调用按桶合并）、推理、工具之间的说明，按位置排好 */
  items: ProcessItem[];
  /** 每一次工具调用（合并前；不含 update_todos / current_time）：摘要、计数用 */
  tools: ToolStep[];
  /** configure_mcp_server 的调用（消息里另有审批 / 结果卡） */
  approvals: RawPart[];
  /** generate_image 的调用（图跟着这一步） */
  generated: RawPart[];
  /** 最后一个步骤之后的正文 */
  answerText: string;
  /** 正文开始了：自动收起成第一层（§5.3） */
  answerStarted: boolean;
  /** 有工具或推理步骤 */
  hasProcess: boolean;
  /** 最后一个还在跑 / 等确认的行，或正在想的推理（活标题「正在…」） */
  current: ProcessRow | ReasoningStep | null;
  /** 「看交给 AI 的内容」的摘要 */
  given: GivenSummary;
};

export type BuildOptions = {
  /** 这条消息还在流式输出 */
  running: boolean;
  mcpName?: McpNameResolver;
  /** part 的稳定 key 前缀（消息 id） */
  keyPrefix?: string;
  /** 这一轮开始的时刻（turnStartOf）：认「本周 / 上周」、没写结束的区间算到这里。不给时只写日期区间 */
  startedAt?: number | null;
};

/** 正文开始的门槛：工具之间那种一句话的说明不算（「我先看看使用时长」），够长或换行了才算开始写回答 */
export const ANSWER_START_CHARS = 40;

/** 外部 MCP / 其它工具同名连续 ≥ 这么多次合并成一行 */
export const MERGE_MIN = 3;

/** 失败后不并进后面重试的：改 MCP 设置（有自己的卡片）、子代理和生成图片（每次各做各的） */
const NO_RETRY_FOLD: ReadonlySet<ToolKind> = new Set<ToolKind>(["mcpConfig", "subagents", "generate"]);

/** 参数没通过校验：本机 CLI（cliTools.ts「Invalid input for 工具: …」）和 AI SDK（「Invalid input for tool 工具: …」） */
const INVALID_INPUT = /^Invalid input for (?:tool )?[\w-]+:/;

/**
 * 步骤上的报错说法。参数没通过校验的不照搬校验器的英文原句（也不写工具名），只说「参数不对，没有执行」；
 * 原句留给「看交给 AI 的内容」（ToolStep.rawError）。其余按界面语言重说（chatErrorText）
 */
export function stepErrorText(raw: string): string {
  return INVALID_INPUT.test(raw) ? t("参数不对，没有执行") : chatErrorText(raw);
}

/** 工具参数：失败的调用（output-error）只有 rawInput */
function inputOf(part: RawPart): Record<string, any> {
  const input = part.input ?? part.rawInput;
  return input && typeof input === "object" && !Array.isArray(input) ? input : {};
}

/** 完成的调用的结果（失败 / 还在跑的没有） */
const outputOf = (step: ToolStep): Record<string, any> | null => (step.status === "done" ? objectOf(step.part.output) : null);

/** 这一页是第几页（从 1 开始）：offset / limit，没写 limit 时按工具的默认每页条数 */
export function pageNoOf(part: RawPart): number {
  const input = inputOf(part);
  const offset = num(input.offset) ?? 0;
  const limit = num(input.limit) ?? PAGE_DEFAULT;
  return limit > 0 ? Math.floor(offset / limit) + 1 : 1;
}

function toolStatus(part: RawPart, running: boolean): StepStatus {
  switch (part.state) {
    case "output-available":
      return toolErrorOf(part) ? "error" : "done";
    case "output-error":
      return "error";
    case "output-denied":
      return "denied";
    case "approval-requested":
      return "waiting";
    case "approval-responded":
      return part.approval?.approved === false ? "denied" : running ? "running" : "stopped";
    default:
      return running ? "running" : "stopped";
  }
}

function subagentRows(part: RawPart, status: StepStatus): SubagentRow[] {
  const results: any[] = Array.isArray(part.output?.results) ? part.output.results : [];
  if (results.length > 0) {
    return results.map((r, index) => ({
      key: String(r?.id ?? index),
      name: str(r?.name) || tf("助手 {n}", { n: index + 1 }),
      status: r?.ok === false ? "error" : "done",
      durationMs: num(r?.duration_ms) ?? undefined,
      error: r?.ok === false && r?.error ? chatErrorText(String(r.error)) : undefined,
    }));
  }
  const tasks: any[] = Array.isArray(part.input?.tasks) ? part.input.tasks : [];
  return tasks.map((task, index) => ({
    key: String(task?.id ?? index),
    name: str(task?.name) || tf("助手 {n}", { n: index + 1 }),
    status: status === "running" ? "running" : status === "error" ? "error" : "stopped",
  }));
}

/** 「看交给 AI 的内容」里没有东西的种类（计划、看时间：stepContext 是 null） */
const NO_CONTEXT: ReadonlySet<ToolKind> = new Set<ToolKind>(["mcpConfig", "todos", "time"]);

function toToolStep(part: RawPart, key: string, opts: BuildOptions, segTitle: string | undefined): ToolStep {
  const name = toolNameOf(part);
  const kind = toolKind(name);
  const status = toolStatus(part, opts.running);
  const output = part.state === "output-available" ? part.output : undefined;
  const p = presentTool(name, inputOf(part), output, { mcpName: opts.mcpName, startedAt: opts.startedAt, segTitle });
  const rawError = status === "error" ? (toolErrorOf(part) ?? "") : "";
  const error = rawError ? stepErrorText(rawError) : "";
  const step: ToolStep = {
    type: "tool",
    key,
    name,
    kind,
    status,
    label: p.label,
    detail: p.detail,
    running: p.running,
    error: error || undefined,
    durationMs: num(output?.duration_ms) ?? undefined,
    frameIds: viewedFrameIds(name, part.input, output),
    hasContext: (status === "done" && !NO_CONTEXT.has(kind)) || (status === "error" && kind !== "mcpConfig"),
    part,
  };
  if (rawError) step.rawError = rawError;
  if (kind === "subagents") step.subagents = subagentRows(part, status);
  if (kind === "mcpConfig") {
    if (status === "waiting") step.detail = t("需要你确认");
    else if (status === "denied") step.detail = t("已拒绝");
  }
  return step;
}

function sumOf(values: (number | null | undefined)[]): number | null {
  let total = 0;
  let any = false;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      total += v;
      any = true;
    }
  }
  return any ? total : null;
}

/** 行的状态：有在跑的就是在跑；其次等确认；全部失败才是失败；（不算并进来的失败）全部停止才是停止 */
function rowStatus(members: readonly ToolStep[]): StepStatus {
  const live = members.filter((s) => s.status !== "error");
  if (live.length === 0) return "error";
  if (live.some((s) => s.status === "running")) return "running";
  if (live.some((s) => s.status === "waiting")) return "waiting";
  if (live.every((s) => s.status === "stopped")) return "stopped";
  if (live.every((s) => s.status === "denied")) return "denied";
  return "done";
}

/** 参与比较的参数（翻页认同一次查询）：去掉 offset / limit，键排序后的 JSON */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
function querySignature(step: ToolStep): string {
  const { offset: _offset, limit: _limit, ...rest } = inputOf(step.part);
  return `${step.name}|${stableJson(rest)}`;
}

/** 合并若干时间段（重叠或首尾相接的并成一段），按起点排序 */
function unionRanges(ranges: readonly TimeRange[]): TimeRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else out.push({ ...range });
  }
  return out;
}

/**
 * 范围条用的时间段：toolRangeOf（失败的不算）；没写起点（不限）的调用画成开放起点 { start: -Infinity, end }（§2.4），
 * 结束没写时到这一轮开始的时刻。写了起点但读不懂的不画
 */
function barRangeOf(step: ToolStep, startedAt: number | null): TimeRange | null {
  const range = toolRangeOf(step.part, startedAt);
  if (range) return range;
  if (step.status === "error" || !RANGED_TOOLS.has(step.name)) return null;
  const input = inputOf(step.part);
  if (str(input.start_local)) return null;
  const output = objectOf(step.part.output);
  if (step.name === "get_app_usage" && str(output?.start_local)) return null;
  const end = str(input.end_local) ? parseLocal(str(input.end_local), true) : startedAt;
  return end != null && Number.isFinite(end) ? { start: -Infinity, end } : null;
}

/** 这一轮里动态的起止（search_segments 的 segments[]、get_segment_result 的结果）和标题（get_segment_result，守卫拦下的不取） */
type SegFacts = { spans: Map<number, TimeRange>; titles: Map<number, string> };

function segFactsOf(parts: readonly RawPart[]): SegFacts {
  const spans = new Map<number, TimeRange>();
  const titles = new Map<number, string>();
  const span = (id: unknown, startRaw: unknown, endRaw: unknown) => {
    const segId = Number(id);
    if (!Number.isInteger(segId) || spans.has(segId)) return;
    const start = str(startRaw) ? parseLocal(str(startRaw)) : null;
    if (start == null) return;
    const end = str(endRaw) ? parseLocal(str(endRaw), true) : null;
    spans.set(segId, { start, end: end != null && end > start ? end : start });
  };
  for (const part of parts) {
    if (!isToolPart(part) || part.state !== "output-available" || toolErrorOf(part)) continue;
    const output = objectOf(part.output);
    if (!output) continue;
    const name = toolNameOf(part);
    if (name === "search_segments" && Array.isArray(output.segments)) {
      for (const seg of output.segments) span(seg?.segment_id, seg?.start_local, seg?.end_local);
    } else if (name === "get_segment_result") {
      const id = Number(output.segment_id ?? inputOf(part).segment_id);
      span(id, output.start_local, output.end_local);
      const title = segmentTitle(output);
      if (Number.isInteger(id) && title && !titles.has(id)) titles.set(id, title);
    }
  }
  return { spans, titles };
}

const segIdOf = (step: ToolStep): number | null => {
  const id = Number(inputOf(step.part).segment_id ?? objectOf(step.part.output)?.segment_id);
  return Number.isInteger(id) ? id : null;
};

/** 一次调用结果里的帧 id（样本 / 细读 / 查看截图）；还在跑的细读 / 查看截图先用请求的 id */
function framesOfStep(step: ToolStep): number[] {
  if (step.kind === "images" || step.kind === "frameText") return step.frameIds;
  const frames = outputOf(step)?.frames;
  if (!Array.isArray(frames)) return [];
  return [...new Set(frames.map((f: any) => Number(f?.id)).filter((id) => Number.isInteger(id)))];
}

/** 翻页读数（同一个签名的几页；重复的 offset 只算一次） */
function pagingOf(members: readonly ToolStep[]): ProcessRow["paging"] {
  const pages = new Map<number, Record<string, any>>();
  let last: Record<string, any> | null = null;
  for (const step of members) {
    const output = outputOf(step);
    if (!output) continue;
    const offset = num(inputOf(step.part).offset) ?? 0;
    if (!pages.has(offset)) pages.set(offset, output);
    last = output;
  }
  if (!last || pages.size === 0) return undefined;
  const read = sumOf([...pages.values()].map((o) => num(o.count))) ?? 0;
  const done = last.has_more === false || (last.has_more == null && last.next_offset == null);
  return { pages: pages.size, read, total: num(last.total_count), done };
}

/** 翻页读数的说法：只有一页「30 段」；读完「8 页，共 379 段」；还没读完「4 页，200 / 379 段」 */
export function pagingText(paging: NonNullable<ProcessRow["paging"]>): string {
  if (paging.pages === 1) return tf("{count} 段", { count: fmtCount(paging.read) });
  if (paging.done) return tf("{n} 页，共 {total} 段", { n: paging.pages, total: fmtCount(paging.total ?? paging.read) });
  if (paging.total != null) return tf("{n} 页，{read} / {total} 段", { n: paging.pages, read: fmtCount(paging.read), total: fmtCount(paging.total) });
  return tf("{n} 页，{read} 段", { n: paging.pages, read: fmtCount(paging.read) });
}

/** 重试那一句：全是参数没通过校验「参数不对，已重试」/「2 次参数不对，已重试」；有别的错「出错 2 次，已重试」 */
export function retryText(retry: NonNullable<ProcessRow["retry"]>): string {
  return retry.invalid
    ? plural(retry.count, "参数不对，已重试", "{count} 次参数不对，已重试")
    : plural(retry.count, "出错 1 次，已重试", "出错 {count} 次，已重试");
}

type RowCtx = { opts: BuildOptions; startedAt: number | null; facts: SegFacts; frameTimes: ReadonlyMap<number, number> };

/** 截图文字整轮聚合：各签名的命中（同一串翻页只算一次 total_count）、关键词表、各签名区间的并集 */
function ocrAggregate(live: readonly ToolStep[], ctx: RowCtx) {
  const sigs = new Map<string, { q: string; total: number | null; count: number; calls: number }>();
  const ranges: TimeRange[] = [];
  for (const step of live) {
    const sig = querySignature(step);
    let entry = sigs.get(sig);
    if (!entry) {
      entry = { q: str(inputOf(step.part).query), total: null, count: 0, calls: 0 };
      sigs.set(sig, entry);
      const range = barRangeOf(step, ctx.startedAt);
      if (range) ranges.push(range);
    }
    const output = outputOf(step);
    if (!output) continue;
    entry.calls += 1;
    entry.count += num(output.count) ?? 0;
    entry.total = num(output.total_count) ?? entry.total;
  }
  const byQuery = new Map<string, { q: string; calls: number; hits: number; given: number }>();
  let hits = 0;
  for (const entry of sigs.values()) {
    if (entry.calls === 0) continue;
    const h = entry.total ?? entry.count;
    hits += h;
    const row = byQuery.get(entry.q) ?? { q: entry.q, calls: 0, hits: 0, given: 0 };
    row.calls += entry.calls;
    row.hits += h;
    row.given += entry.count;
    byQuery.set(entry.q, row);
  }
  // 命中多的在前；一样多时按先后（sort 是稳定的）
  const queries = [...byQuery.values()].sort((a, b) => b.hits - a.hits);
  return { hits, queries, ranges: unionRanges(ranges) };
}

/** 一个桶 → 一行（文案、读数、范围条、缩略图）。members 按调用先后，含并进来的失败 */
function buildRow(bucket: string, members: ToolStep[], ctx: RowCtx): ProcessRow {
  const live = members.filter((s) => s.status !== "error");
  const failures = members.filter((s) => s.status === "error");
  const head = live[0] ?? members[0];
  const status = rowStatus(members);
  const runningStep = [...live].reverse().find((s) => s.status === "running" || s.status === "waiting");
  const row: ProcessRow = {
    type: "row",
    key: members[0].key,
    kind: head.kind,
    name: head.name,
    status,
    label: head.label,
    running: (runningStep ?? head).running,
    detail: head.detail,
    members,
    durationMs: sumOf(members.map((s) => s.durationMs)) ?? undefined,
    ranges: [],
    ticks: [],
  };
  // 没恢复的失败（后面再没有同名成功的）：自成一行，一句人话
  if (live.length === 0) {
    row.error = head.error;
    return row;
  }
  if (failures.length > 0) row.retry = { count: failures.length, invalid: failures.every((s) => INVALID_INPUT.test(s.rawError ?? "")) };
  const tick = (id: number) => ({ id, at: ctx.frameTimes.get(id) ?? null });
  const countSum = () => sumOf(live.map((s) => num(outputOf(s)?.count)));

  if (bucket === "plan") {
    // 计划：最新一次 update_todos 的条目，编号列出，不标完成
    const latest = [...live].reverse().find((s) => Array.isArray(objectOf(s.part.output)?.items) || Array.isArray(inputOf(s.part).items));
    const list: any[] = latest ? (objectOf(latest.part.output)?.items ?? inputOf(latest.part).items ?? []) : [];
    const items = list.map((entry) => str(entry?.text) || str(entry?.title)).filter(Boolean);
    const label = plural(items.length, "定了 1 步计划", "定了 {count} 步计划");
    return { ...row, kind: "plan", label, running: label, detail: undefined, planItems: items };
  }

  switch (head.kind) {
    case "segSearch": {
      row.paging = pagingOf(live);
      row.detail = row.paging ? pagingText(row.paging) : undefined;
      const range = barRangeOf(head, ctx.startedAt);
      if (range) row.ranges = [range];
      break;
    }
    case "ocr": {
      if (bucket === "ocr" && live.length > 1) {
        const agg = ocrAggregate(live, ctx);
        row.label = tf("在截图文字里搜了 {times} 次", { times: members.length });
        row.detail = plural(agg.hits, "找到 1 处", "找到 {count} 处");
        row.queries = agg.queries;
        row.ranges = agg.ranges;
        break;
      }
      // 单次搜索、按时间列出截图（翻页的几页合计）
      const n = countSum();
      if (live.length > 1 && n != null) row.detail = tf(str(inputOf(head.part).query) ? "{count} 处" : "{count} 张", { count: fmtCount(n) });
      const range = barRangeOf(head, ctx.startedAt);
      if (range) row.ranges = [range];
      break;
    }
    case "meta": {
      const n = countSum();
      if (live.length > 1 && n != null) row.detail = tf("{count} 张", { count: fmtCount(n) });
      const range = barRangeOf(head, ctx.startedAt);
      if (range) row.ranges = [range];
      break;
    }
    case "usage": {
      row.detail = undefined;
      const range = barRangeOf(head, ctx.startedAt);
      if (range) row.ranges = [range];
      break;
    }
    case "segOpen": {
      const segIds = [...new Set(live.map(segIdOf).filter((id): id is number => id != null))];
      const frameIds = [...new Set(live.flatMap(framesOfStep))];
      if (head.name === "get_segment_samples") {
        if (segIds.length > 1) {
          row.label = tf("看了 {k} 段动态的截图", { k: segIds.length });
          const n = countSum();
          row.detail = n != null ? tf("{count} 张", { count: fmtCount(n) }) : undefined;
        } else if (live.length > 1) {
          // 同一段看了几次：按一次说，张数相加
          const n = countSum();
          const title = segIds[0] != null ? ctx.facts.titles.get(segIds[0]) : undefined;
          if (n != null) row.label = presentTool(head.name, inputOf(head.part), { count: n }, { segTitle: title }).label;
        }
        row.ticks = frameIds.map(tick);
      }
      for (const id of segIds) {
        const span = ctx.facts.spans.get(id);
        if (span) {
          row.ranges.push(span);
          continue;
        }
        // 这一轮没给过这段的起止：用样本帧时刻的最早..最晚
        const times = live
          .filter((s) => segIdOf(s) === id)
          .flatMap(framesOfStep)
          .map((frameId) => ctx.frameTimes.get(frameId))
          .filter((at): at is number => at != null);
        if (times.length > 0) row.ranges.push({ start: Math.min(...times), end: Math.max(...times) });
      }
      break;
    }
    case "frameText":
    case "images": {
      // 各次结果的帧 id 并集（运行中只有请求的 id 的也先放进来）；张数 = 各次结果的 count 之和
      const frameIds = [...new Set(live.flatMap(framesOfStep))];
      row.frameIds = frameIds;
      row.ticks = frameIds.map(tick);
      if (live.length > 1) {
        const n = countSum() ?? frameIds.length;
        row.label =
          head.kind === "frameText"
            ? plural(n, "细读了 1 张截图里的文字", "细读了 {count} 张截图里的文字")
            : plural(n, "看了 1 张截图", "看了 {count} 张截图");
      }
      break;
    }
    default:
      // 外部 MCP / 其它工具同名连续合并、同名技能用了几次：第一次的说法 + 次数
      if (live.length > 1) row.detail = tf("{times} 次", { times: members.length });
  }
  return row;
}

/**
 * 每次调用归哪个桶（§3.3 分组规则 1）：
 * - 截图文字有搜索词 → 整轮一个桶；没有（按时间列出截图）→ 按参数签名；细读、查看截图各整轮一个桶；
 * - 搜索动态、按画面内容找、应用用时 → 按参数签名（翻页、完全重复的调用自然合并）；
 * - get_segment_result 按 segment_id；get_segment_samples 只把相邻的几次合成一桶（中间隔了别的工具调用就断，推理 / 说明不算隔断）；
 * - 技能按名字；外部 MCP / 其它工具按名字、同名连续 ≥ MERGE_MIN 次才合；子代理、生成图片、改 MCP 设置每次一行；
 * - update_todos → 唯一的计划桶。
 * 失败的调用这里不定（null），之后按「并进后面第一个同名成功的」定
 */
function naturalBuckets(calls: readonly ToolStep[]): (string | null)[] {
  const keys: (string | null)[] = calls.map(() => null);
  let samplesRun: string | null = null;
  calls.forEach((step, index) => {
    if (step.name !== "get_segment_samples") samplesRun = null;
    else samplesRun ??= `samples:${step.key}`;
    const failed = step.status === "error" && !NO_RETRY_FOLD.has(step.kind);
    if (failed) return;
    switch (step.kind) {
      case "todos":
        keys[index] = "plan";
        return;
      case "segSearch":
      case "meta":
      case "usage":
        keys[index] = `sig:${querySignature(step)}`;
        return;
      case "ocr":
        keys[index] = str(inputOf(step.part).query) ? "ocr" : `sig:${querySignature(step)}`;
        return;
      case "frameText":
      case "images":
        keys[index] = step.kind;
        return;
      case "segOpen":
        keys[index] = step.name === "get_segment_samples" ? samplesRun : `result:${segIdOf(step) ?? step.key}`;
        return;
      case "skill":
        keys[index] = `skill:${str(inputOf(step.part).name) || str(objectOf(step.part.output)?.name) || step.key}`;
        return;
      default:
        keys[index] = `one:${step.key}`;
    }
  });
  // 外部 MCP / 其它工具：同名连续（按调用先后，不看状态）≥ MERGE_MIN 次合成一桶
  for (let i = 0; i < calls.length; ) {
    const step = calls[i];
    if (step.kind !== "mcp" && step.kind !== "mcpAdmin" && step.kind !== "other") {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < calls.length && calls[j].name === step.name) j += 1;
    if (j - i >= MERGE_MIN) for (let k = i; k < j; k += 1) if (keys[k] != null) keys[k] = `run:${step.key}`;
    i = j;
  }
  return keys;
}

/**
 * 一条 assistant 消息的全部 part → 过程模型（§3.3）。
 * - 文字：最后一个工具 / 推理之后的是正文；之前的（非空）是步骤之间的灰色说明（不进正文）
 * - 被切开的推理（id 去掉结尾的 #n 后相同）接成一段，放在第一段的位置；current_time 不成步
 * - 工具调用按桶合成行（naturalBuckets）；失败并进之后第一个同名、没失败的调用所在的行（不要求相邻，按工具名认、不按签名认），
 *   记进 retry；之后再没有同名的 → 自成一行没恢复的失败
 * - 每行放在它第一次没失败的调用的位置（都失败的放在第一次调用处）；推理和说明原位不动，不打断合并
 * - 同一个 toolCallId 出现多次（concat 合并的几条消息）时保留第一次的位置、最后一次的状态
 */
export function buildTurnModel(rawParts: readonly RawPart[], opts: BuildOptions): TurnModel {
  const prefix = opts.keyPrefix ? `${opts.keyPrefix}:` : "";
  const startedAt = opts.startedAt ?? null;
  // 去掉 step-start / data / file / source，工具按 toolCallId 去重
  const parts: RawPart[] = [];
  const toolIndex = new Map<string, number>();
  for (const part of rawParts) {
    if (!part || typeof part.type !== "string") continue;
    if (part.type === "text" || part.type === "reasoning") {
      parts.push(part);
    } else if (isToolPart(part)) {
      const id = typeof part.toolCallId === "string" ? part.toolCallId : null;
      if (id != null && toolIndex.has(id)) {
        parts[toolIndex.get(id)!] = part;
      } else {
        if (id != null) toolIndex.set(id, parts.length);
        parts.push(part);
      }
    }
  }

  let lastStep = -1;
  parts.forEach((part, index) => {
    if (part.type === "reasoning" || isToolPart(part)) lastStep = index;
  });

  const facts = segFactsOf(parts);
  const frameTimes = frameTimesOf(parts);
  /** 排好的条目：推理 / 说明原样，工具调用先占位（calls 里的下标） */
  const flat: (ReasoningStep | NoteItem | { type: "call"; index: number })[] = [];
  const calls: ToolStep[] = [];
  const tools: ToolStep[] = [];
  const approvals: RawPart[] = [];
  const generated: RawPart[] = [];
  /** 被切开的推理：id 去掉结尾的 #n 后相同的接到第一段上（Codex 会把一段推理切成 X、X#2） */
  const reasoningById = new Map<string, ReasoningStep>();
  // 在回调里改：放进一个对象，免得 TS 把 let 收窄成初值
  const acc: { sawTime: boolean; answerText: string; current: ReasoningStep | number | null } = { sawTime: false, answerText: "", current: null };

  parts.forEach((part, index) => {
    if (part.type === "text") {
      const text = String(part.text ?? "");
      if (index > lastStep) acc.answerText += text;
      else if (text.trim()) flat.push({ type: "note", key: `${prefix}n${index}`, text: text.trim() });
      return;
    }
    if (part.type === "reasoning") {
      const text = String(part.text ?? "");
      const streaming = part.state === "streaming" || (opts.running && index === parts.length - 1 && part.state !== "done");
      // 空的推理（有的服务只给加密推理）不成步，除非正在想
      if (!text.trim() && !streaming) return;
      const status = streaming && opts.running ? "running" : "done";
      const base = typeof part.id === "string" && part.id ? part.id.replace(/#\d+$/, "") : null;
      const earlier = base != null ? reasoningById.get(base) : undefined;
      if (earlier) {
        earlier.text += text;
        if (status === "running") earlier.status = "running";
        if (earlier.status === "running") acc.current = earlier;
        return;
      }
      const step: ReasoningStep = { type: "reasoning", key: `${prefix}r${index}`, text, status };
      flat.push(step);
      if (base != null) reasoningById.set(base, step);
      if (step.status === "running") acc.current = step;
      return;
    }
    const name = toolNameOf(part);
    const kind = toolKind(name);
    if (kind === "time") {
      acc.sawTime = true;
      return;
    }
    const key = `${prefix}t${typeof part.toolCallId === "string" ? part.toolCallId : index}`;
    const segId = Number(inputOf(part).segment_id);
    const step = toToolStep(part, key, opts, name === "get_segment_samples" && Number.isInteger(segId) ? facts.titles.get(segId) : undefined);
    if (kind === "mcpConfig") approvals.push(part);
    if (kind === "generate") generated.push(part);
    if (kind !== "todos") tools.push(step);
    flat.push({ type: "call", index: calls.length });
    calls.push(step);
    if (step.status === "running" || step.status === "waiting") acc.current = calls.length - 1;
  });

  // 分桶：先定没失败的，失败的并进之后第一个同名、没失败的调用所在的桶（retry）；之后再没有同名的自成一行
  const buckets = naturalBuckets(calls);
  calls.forEach((step, index) => {
    if (buckets[index] != null) return;
    let target = -1;
    for (let j = index + 1; j < calls.length; j += 1) {
      if (calls[j].name === step.name && calls[j].status !== "error") {
        target = j;
        break;
      }
    }
    buckets[index] = target >= 0 && buckets[target] != null ? buckets[target] : `fail:${step.key}`;
  });
  const members = new Map<string, number[]>();
  buckets.forEach((bucket, index) => {
    const list = members.get(bucket!) ?? [];
    list.push(index);
    members.set(bucket!, list);
  });
  // 每行放在它第一次没失败的调用的位置；都失败的放在第一次调用处
  const anchorOf = new Map<string, number>();
  for (const [bucket, list] of members) anchorOf.set(bucket, list.find((index) => calls[index].status !== "error") ?? list[0]);
  const ctx: RowCtx = { opts, startedAt, facts, frameTimes };
  const rowOf = new Map<string, ProcessRow>();
  const items: ProcessItem[] = [];
  for (const entry of flat) {
    if (entry.type !== "call") {
      items.push(entry);
      continue;
    }
    const bucket = buckets[entry.index]!;
    if (anchorOf.get(bucket) !== entry.index) continue;
    const row = buildRow(
      bucket,
      members.get(bucket)!.map((index) => calls[index]),
      ctx,
    );
    if (bucket === "plan") row.key = `${prefix}plan`;
    rowOf.set(bucket, row);
    items.push(row);
  }

  const answerText = acc.answerText;
  const trailing = answerText.trim();
  const hasProcess = items.some((item) => item.type !== "note") || acc.sawTime;
  const answerStarted = hasProcess
    ? trailing.length >= ANSWER_START_CHARS || trailing.includes("\n") || (!opts.running && trailing.length > 0)
    : trailing.length > 0;
  const currentRaw = typeof acc.current === "number" ? (rowOf.get(buckets[acc.current]!) ?? null) : acc.current;
  // 正文已经在写（最后一个步骤之后有字）：第一层不再说「正在想」
  const current = currentRaw && trailing.length > 0 && currentRaw.type === "reasoning" ? null : currentRaw;

  return { items, tools, approvals, generated, answerText, answerStarted, hasProcess, current, given: givenSummary(calls) };
}

/** 「看交给 AI 的内容」的摘要数字：AI 真正收到的条数（各次结果的 count 之和；动态总结按读了几次） */
export function givenSummary(calls: readonly ToolStep[]): GivenSummary {
  const given: GivenSummary = { segments: 0, ocr: 0, fullText: 0, summaries: 0, samples: 0, descriptions: 0 };
  for (const step of calls) {
    const output = outputOf(step);
    if (!output) continue;
    const n = num(output.count) ?? 0;
    switch (step.name) {
      case "search_segments":
        given.segments += n;
        break;
      case "search_screenshots_ocr":
        given.ocr += n;
        break;
      case "get_frame_text":
        given.fullText += n;
        break;
      case "get_segment_result":
        given.summaries += 1;
        break;
      case "get_segment_samples":
        given.samples += n;
        break;
      case "search_ai_image_meta":
        given.descriptions += n;
        break;
    }
  }
  return given;
}

/** 摘要那一行：非 0 的前 4 项，顺序 动态 · 截图文字 · 截图全文 · 动态总结 · 样本截图 · 画面描述（「动态 409 段 · 截图文字 357 处 · …」） */
export function givenSummaryText(given: GivenSummary): string {
  const parts = [
    given.segments > 0 ? plural(given.segments, "动态 1 段", "动态 {n} 段", {}, "n") : "",
    given.ocr > 0 ? plural(given.ocr, "截图文字 1 处", "截图文字 {n} 处", {}, "n") : "",
    given.fullText > 0 ? plural(given.fullText, "1 张截图全文", "{n} 张截图全文", {}, "n") : "",
    given.summaries > 0 ? plural(given.summaries, "1 段动态总结", "{n} 段动态总结", {}, "n") : "",
    given.samples > 0 ? plural(given.samples, "1 张样本截图", "{n} 张样本截图", {}, "n") : "",
    given.descriptions > 0 ? plural(given.descriptions, "1 条画面描述", "{n} 条画面描述", {}, "n") : "",
  ].filter(Boolean);
  return parts.slice(0, 4).join(" · ");
}

/** 列表里有工具行（计划行不算：对话 4 第 2 步就是计划，算了就会在第一次检索之前先展开） */
export const hasToolRow = (model: Pick<TurnModel, "items">): boolean => model.items.some((item) => item.type === "row" && item.kind !== "plan");

/**
 * 带时间段的调用、但区间还不知道：参数还在流（API 模型的 tool-input-start / delta 先到，part 是 input-streaming），
 * 或者失败了（参数不可信，toolRangeOf 不认）。这时时间带还没有窗口，不能据此判断「没有时间带」
 */
const unsettledRanged = (step: ToolStep): boolean => RANGED_TOOLS.has(step.name) && (step.part.state === "input-streaming" || step.status === "error");

/**
 * 运行中自动展开用的「有工具行」：比 hasToolRow 更严——只由带时间段的调用组成、区间还没定下来的行（参数在流 / 失败了）不算，
 * 免得在时间带出现之前那一刻就把列表展开、之后一直锁着开（§3.3：有时间带时不自动展开）。
 * 不带时间段的工具（任何状态）、带时间段且参数已经齐了的调用（哪怕没写起点、永远出不了时间带）照常算
 */
export const hasExpandingToolRow = (model: Pick<TurnModel, "items">): boolean =>
  model.items.some((item) => item.type === "row" && item.kind !== "plan" && item.members.some((step) => !unsettledRanged(step)));

/**
 * 运行中要不要自动展开步骤列表（§3.3）：等确认总是展开；运行中、正文还没开始时——这一轮已经自动展开过就保持，
 * 否则只有「有工具行、又没有时间带」才展开（有时间带时带子就是进度；只有计划 / 只有推理时也不展开，推理句在带下显示）。
 * 正文一开始就收起，之后不再自动展开（latched）；用户手动开合过的以用户为准（组件里）
 */
export function autoExpanded(state: {
  running: boolean;
  waiting: boolean;
  answerStartedOnce: boolean;
  autoOpenedOnce?: boolean;
  hasToolRow?: boolean;
  hasStrip?: boolean;
}): boolean {
  if (state.waiting) return true;
  if (!state.running || state.answerStartedOnce) return false;
  return !!state.autoOpenedOnce || (!!state.hasToolRow && !state.hasStrip);
}

/* =====================================================================
   第一层的一句话
   ===================================================================== */

const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const lowerFirst = (text: string) => (text && /^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);

/** 完成后的摘要：「查了 6 段动态，细读 2 张截图」。没有工具时：有推理 →「想了想」，否则「写回答」 */
export function summarizeTurn(model: Pick<TurnModel, "tools" | "items">): string {
  const order: string[] = [];
  const add = (key: string) => {
    if (!order.includes(key)) order.push(key);
  };
  const totals = new Map<string, number>();
  const bump = (key: string, by: number) => totals.set(key, (totals.get(key) ?? 0) + by);
  let skill = "";
  let configDenied = false;
  let configDone = false;
  for (const step of model.tools) {
    const output = step.part.state === "output-available" ? step.part.output : null;
    const count = num(output?.count) ?? 0;
    switch (step.kind) {
      case "segSearch":
        add("segSearch");
        bump("segSearch", count);
        break;
      case "segOpen":
        add("segOpen");
        bump("segOpen", 1);
        break;
      case "ocr":
        add("ocr");
        bump("ocr", count);
        break;
      case "meta":
        add("meta");
        bump("meta", count);
        break;
      case "images":
        add("images");
        bump("images", count);
        break;
      case "frameText":
        add("frameText");
        bump("frameText", count);
        break;
      case "generate":
        add("generate");
        bump("generate", num(output?.count) ?? (Array.isArray(output?.images) ? output.images.length : 0));
        break;
      case "skill":
        add("skill");
        skill ||= step.label;
        break;
      case "mcp":
        add("mcp");
        bump("mcp", 1);
        break;
      case "mcpConfig":
        add("mcpConfig");
        if (step.status === "denied") configDenied = true;
        if (step.status === "done") configDone = true;
        break;
      case "mcpAdmin":
        add("mcpAdmin");
        break;
      case "subagents":
        add("subagents");
        bump("subagents", step.subagents?.length ?? 0);
        break;
      case "usage":
        add("usage");
        break;
      default:
        add("other");
        bump("other", 1);
    }
  }
  const clauses = order
    .map((key) => {
      const n = totals.get(key) ?? 0;
      switch (key) {
        case "segSearch":
          return counted(n, "查了 1 段动态", "查了 {count} 段动态");
        case "segOpen":
          return counted(n, "打开了 1 段动态", "打开了 {count} 段动态");
        case "ocr":
          return counted(n, "在截图文字里找到 1 处", "在截图文字里找到 {count} 处");
        case "meta":
          return tf("按画面内容找到 {count} 张", { count: n });
        case "images":
          return counted(n, "看了 1 张截图", "看了 {count} 张截图");
        case "frameText":
          return counted(n, "细读 1 张截图", "细读 {count} 张截图");
        case "generate":
          return counted(n, "生成了 1 张图片", "生成了 {count} 张图片");
        case "skill":
          return skill;
        case "mcp":
          return counted(n, "用了 1 次外部工具", "用了 {count} 次外部工具");
        case "mcpConfig":
          return configDone ? t("修改了外部 MCP 设置") : configDenied ? t("没有修改 MCP 设置") : t("要修改外部 MCP 设置");
        case "mcpAdmin":
          return t("查看了 MCP 设置");
        case "subagents":
          return counted(n, "让 1 个助手分头查找", "让 {count} 个助手分头查找");
        case "usage":
          return t("统计了应用用时");
        default:
          return counted(n, "用了 1 个工具", "用了 {count} 个工具");
      }
    })
    .filter(Boolean);
  if (clauses.length === 0) {
    const thought = model.items.some((item) => item.type === "reasoning");
    return thought ? t("想了想") : t("写回答");
  }
  const en = currentLang() === "en";
  return clauses.map((clause, index) => (en ? (index === 0 ? capitalize(clause) : lowerFirst(clause)) : clause)).join(t("，"));
}

/* =====================================================================
   计时（只读 startedAt / finishedAt；运行中按「现在」算）
   ===================================================================== */

/** 时长：「14 秒」「1 分 5 秒」「1 小时 2 分」；不到 1 秒且 sub=true 时「<1 秒」 */
export function formatDuration(ms: number, opts: { sub?: boolean } = {}): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (opts.sub && ms < 1000) return t("<1 秒");
  const total = Math.floor(ms / 1000);
  if (total < 60) return tf("{sec} 秒", { sec: total });
  if (total < 3600) {
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return sec === 0 ? tf("{min} 分", { min }) : tf("{min} 分 {sec} 秒", { min, sec });
  }
  const hr = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  return tf("{hr} 小时 {min} 分", { hr, min });
}

/** 「用时 …」里的时长：至少写 1 秒（过程行、来源说明行同一个写法，不出「用时 0 秒」） */
export const formatTook = (ms: number): string => formatDuration(Math.max(1000, ms));

/** 本轮用时：运行中 = 现在 − startedAt；完成 = finishedAt − startedAt；没有 startedAt / finishedAt 为 null */
export function turnElapsed(timing: { startedAt: number | null; finishedAt: number | null; running: boolean }, now: number): number | null {
  if (timing.startedAt == null) return null;
  if (timing.running) return Math.max(0, now - timing.startedAt);
  if (timing.finishedAt == null) return null;
  return Math.max(0, timing.finishedAt - timing.startedAt);
}

/** 「15:41」（本地时间） */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/* =====================================================================
   工具参数脱敏、结果去掉内部字段
   ===================================================================== */

const MASK = "***";

function maskHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return headers;
  return Object.fromEntries(Object.keys(headers as Record<string, unknown>).map((key) => [key, MASK]));
}

/** URL 里的查询参数值可能是密钥：只留参数名 */
export function maskUrl(url: string): string {
  return url.replace(/([?&][^=&#]+)=([^&#]*)/g, (_m, key: string) => `${key}=${MASK}`);
}

/** 参数里的密钥（MCP 请求头、导入配置里的请求头、URL 查询参数）一律打码后再显示 */
export function redactToolInput(name: string, input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  if (name !== "configure_mcp_server" && name !== "preview_mcp_config_import") return input;
  const value = { ...(input as Record<string, any>) };
  if (value.headers) value.headers = maskHeaders(value.headers);
  if (typeof value.url === "string") value.url = maskUrl(value.url);
  if (typeof value.config_json === "string") {
    try {
      const parsed = JSON.parse(value.config_json);
      const servers = parsed?.mcpServers ?? parsed;
      if (servers && typeof servers === "object") {
        for (const entry of Object.values(servers as Record<string, any>)) {
          if (entry && typeof entry === "object") {
            if (entry.headers) entry.headers = maskHeaders(entry.headers);
            if (typeof entry.url === "string") entry.url = maskUrl(entry.url);
            if (entry.env && typeof entry.env === "object") entry.env = maskHeaders(entry.env);
          }
        }
      }
      value.config_json = JSON.stringify(parsed, null, 2);
    } catch {
      value.config_json = MASK;
    }
  }
  return value;
}

/** 结果里给界面看的部分：去掉重放用的内部字段（和发给模型的同一个函数 modelVisibleOutput），报错按界面语言重说 */
export function displayToolOutput(output: unknown): unknown {
  if (!output || typeof output !== "object" || Array.isArray(output)) return output;
  return toolResultForDisplay(modelVisibleOutput(output));
}

/* =====================================================================
   压缩分隔线放哪（§5.7）
   ===================================================================== */

export type CompactionPlacement = {
  /** 线程消息 id（assistant-ui 合并后 = 这一串 assistant 里第一条的 id） */
  messageId: string;
  /** after：画在这条回答的末尾（「以上内容」= 它和它之前的）；before：画在这条回答的开头（前一条是用户消息） */
  position: "before" | "after";
  /** 摘要正文（去掉「【此前对话摘要】」前缀） */
  summary: string;
};

const SUMMARY_PREFIX = /^【此前对话摘要】\s*/;

/**
 * 压缩后模型上下文 = [摘要(sum_…), 保留的尾部…]。分隔线画在「最后一条被压缩的消息」之后：
 * 那条是回答 → 画在它的末尾；是用户消息 → 画在紧跟着的回答的开头。保留的第一条在界面上找不到（历史还没翻到）就不画。
 */
export function compactionBoundary(modelMessages: readonly any[], visibleMessages: readonly any[]): CompactionPlacement | null {
  const head = modelMessages[0];
  if (!head || !String(head.id ?? "").startsWith("sum_")) return null;
  const summary = (Array.isArray(head.parts) ? head.parts : [])
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("")
    .replace(SUMMARY_PREFIX, "")
    .trim();
  const kept = modelMessages[1];
  if (!kept) return null;
  const k = visibleMessages.findIndex((message) => String(message?.id) === String(kept.id));
  if (k <= 0) return null;
  // 一串连续的 assistant 在界面上是一条消息，id 取这一串的第一条
  const groupStart = (index: number) => {
    let i = index;
    while (i > 0 && visibleMessages[i - 1]?.role === "assistant") i -= 1;
    return String(visibleMessages[i]?.id);
  };
  const prev = visibleMessages[k - 1];
  if (prev?.role === "assistant") return { messageId: groupStart(k - 1), position: "after", summary };
  if (visibleMessages[k]?.role === "assistant") return { messageId: String(visibleMessages[k].id), position: "before", summary };
  return null;
}

/* =====================================================================
   一条消息里哪些 part 进正文、哪些是卡片（AiAssistantMessage 用；工具和推理归 TurnProcess）
   ===================================================================== */

/** 有卡片的工具（P0 只有改 MCP 配置；P2 起导出 / 定时任务 / 收藏也走这里） */
export const CARD_TOOLS: ReadonlySet<string> = new Set(["configure_mcp_server"]);

/** assistant-ui 线程消息 part 的类型签名（只在类型 / 工具名变化时变，流式时不跟着每个 token 变） */
export const partSignature = (parts: readonly any[]) =>
  parts.map((part) => (part?.type === "tool-call" ? `c:${part.toolName}` : String(part?.type ?? "x"))).join("|");

/** 签名 → 正文 / 卡片各渲染哪些 part（下标）。最后一个步骤之前的文字是步骤之间的说明（在 TurnProcess 里显示），不进正文 */
export function layoutMessageParts(signature: string): { body: number[]; cards: number[] } {
  if (!signature) return { body: [], cards: [] };
  const tokens = signature.split("|");
  let lastStep = -1;
  tokens.forEach((token, index) => {
    if (token === "reasoning" || token.startsWith("c:")) lastStep = index;
  });
  const body: number[] = [];
  const cards: number[] = [];
  tokens.forEach((token, index) => {
    if (token.startsWith("c:")) {
      if (CARD_TOOLS.has(token.slice(2))) cards.push(index);
    } else if (token === "text") {
      if (index > lastStep) body.push(index);
    } else if (token === "image" || token === "file" || token === "data") {
      body.push(index);
    }
  });
  return { body, cards };
}
