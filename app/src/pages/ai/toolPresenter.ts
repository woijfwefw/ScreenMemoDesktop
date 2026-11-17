/**
 * M3 Process：工具调用 → 界面上的一句话（规格 §5.3「工具 → 一句话」表），以及过程行用的纯逻辑（无 React，单测在 turnProcess.test.ts）：
 * - presentTool：一次调用的一句话（完成 / 进行中两种说法）+ 命中数
 * - buildTurnModel：一条 assistant 消息（可能是几条 UIMessage concat 起来的）的全部 part → 过程步骤
 *   （工具步骤、推理步骤、工具之间的说明文字、计划里还没做的 ○ 步骤、正文是否已开始）。依次整理：
 *   接上被切开的推理（id 去掉 #n 相同）→ 失败后同名重试成功的折进成功那一行（retries）→ 同一次查询翻的多页合成一行（pages）
 *   → 同类连续 ≥3 次合并成一组（推理 / 说明会打断合并）
 * - stepErrorText：步骤上的报错说法（参数没通过校验 →「参数不对，没有执行」，原句留给「交给 AI 的内容」）
 * - summarizeTurn：同类计数的摘要「查了 6 段动态，细读 2 张截图」（完成后过程行只写用时，这句放在过程行的悬停提示里）
 * - compactionBoundary：压缩分隔线放在哪条消息前 / 后
 * - formatDuration / turnElapsed：计时（只读 startedAt / finishedAt）
 * - redactToolInput / displayToolOutput：工具参数的脱敏（MCP 请求头、URL 查询参数）和结果去内部字段（界面上已经不显示原始调用，目前只有单测在用）
 * - ToolStep.hasContext：步骤标签能不能展开「交给 AI 的内容」（内容在 toolContext.ts，和它的 stepContext 不为 null 一致）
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
import { PAGE_DEFAULT } from "../../ai/toolArgs";
import { modelVisibleOutput } from "../../ai/toolPayload";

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
   工具 → 一句话（§5.3 表 + 附录 A.4）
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

/** 「2026-11-09 08:00」→「11/09」；同一天的起止只写一次 */
function shortDay(local: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(local);
  return m ? `${m[2]}/${m[3]}` : local;
}
function rangeText(startLocal: unknown, endLocal: unknown): string {
  const a = str(startLocal);
  const b = str(endLocal);
  if (!a && !b) return "";
  if (a && b) {
    const da = shortDay(a);
    const db = shortDay(b);
    return da === db ? da : `${da}–${db}`;
  }
  return shortDay(a || b);
}

/** 动态 v2 的标题（get_segment_result 的 structured_json 可能被截断，不整段解析，只找 title 字段） */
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
  /** 命中数 / 补充（「6 段」「3 张截图」），没有为 undefined */
  detail?: string;
  /** 进行中的说法（第一层「正在…」和运行中的步骤用） */
  running: string;
  /** 合并组里子步骤的短说法：有搜索词写「{q}」，没有写时间段；都没有为 undefined（子步骤退回 label） */
  short?: string;
  /** 合并组里子步骤的范围：时间段 · 应用（short 已经是时间段时只写应用）；都没有为 undefined */
  scope?: string;
};

/** 一次工具调用 → 一句话。count 类数字只在有结果时给（筛查后的条数：AI 实际看到的） */
export function presentTool(name: string, input: any, output: any, opts: { mcpName?: McpNameResolver } = {}): ToolPresentation {
  const i = input && typeof input === "object" ? input : {};
  const q = str(i.query);
  const range = rangeText(i.start_local, i.end_local);
  const app = str(i.app);
  const base = presentBase(name, i, output, opts);
  const short = q ? tf("「{q}」", { q }) : range || undefined;
  const scope = (q ? [range, app] : [app]).filter(Boolean).join(" · ") || undefined;
  return { ...base, ...(short ? { short } : {}), ...(scope ? { scope } : {}) };
}

function presentBase(name: string, i: Record<string, any>, output: any, opts: { mcpName?: McpNameResolver }): ToolPresentation {
  const o = output && typeof output === "object" ? output : null;
  const q = str(i.query);
  /** one = 数到 1 时的单数说法（英文要分单复数的才给） */
  const count = (value: unknown, key: string, one?: string) => {
    const n = num(value);
    return n == null ? undefined : one ? counted(n, one, key) : tf(key, { count: n });
  };
  switch (toolKind(name)) {
    case "segSearch": {
      const range = rangeText(i.start_local, i.end_local);
      return {
        label: q ? tf("搜索动态「{q}」", { q }) : range ? tf("搜索了 {range} 的动态", { range }) : t("搜索了动态"),
        detail: count(o?.count, "{count} 段"),
        running: q ? tf("正在搜索动态「{q}」", { q }) : t("正在搜索动态"),
      };
    }
    case "segOpen": {
      const title = segmentTitle(o);
      const shots = name === "get_segment_samples" ? o?.count : o?.sample_count;
      return {
        label: title ? tf("打开动态「{title}」", { title }) : t("打开了一段动态"),
        detail: count(shots, "{count} 张截图", "1 张截图"),
        running: t("正在打开动态"),
      };
    }
    case "ocr": {
      const app = str(i.app);
      const range = rangeText(i.start_local, i.end_local);
      if (q) {
        return {
          label: app ? tf("在 {app} 的截图文字里找「{q}」", { app, q }) : tf("在截图文字里找「{q}」", { q }),
          detail: count(o?.count, "{count} 处"),
          running: app ? tf("正在 {app} 的截图文字里找「{q}」", { app, q }) : tf("正在截图文字里找「{q}」", { q }),
        };
      }
      // 没有搜索词 = 按时间列出那段时间的截图（结果是截图，不是「处」）
      if (range) return { label: tf("列出 {range} 的截图", { range }), detail: count(o?.count, "{count} 张"), running: tf("正在列出 {range} 的截图", { range }) };
      return { label: t("在截图文字里找了找"), detail: count(o?.count, "{count} 处"), running: t("正在截图文字里找") };
    }
    case "usage": {
      const range = rangeText(i.start_local, i.end_local);
      return {
        label: range ? tf("统计了 {range} 的应用用时", { range }) : t("统计了应用用时"),
        detail: count(o?.count, "{count} 个应用", "1 个应用"),
        running: t("正在统计应用用时"),
      };
    }
    case "meta":
      return {
        label: q ? tf("按画面内容找「{q}」", { q }) : t("按画面内容查找"),
        detail: count(o?.count, "{count} 张"),
        running: q ? tf("正在按画面内容找「{q}」", { q }) : t("正在按画面内容查找"),
      };
    case "images": {
      const asked = Array.isArray(i.ids) ? i.ids.length : null;
      return {
        label: t("查看截图"),
        detail: count(o?.count, "{count} 张"),
        running: asked ? counted(asked, "正在查看截图 1 张", "正在查看截图 {count} 张") : t("正在查看截图"),
      };
    }
    case "frameText":
      return { label: t("细读截图里的文字"), detail: count(o?.count, "{count} 张"), running: t("正在细读截图里的文字") };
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
    case "todos":
      return { label: t("列了计划"), running: t("正在列计划") };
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
        : // 还在跑：先按请求的 id 找缓存里有的（缓存只收守卫放行的帧）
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
  /** 工具自己量的执行时长（timed() 的 duration_ms，落库，重开也在）；翻页合成的一行是各页之和 */
  durationMs?: number;
  frameIds: number[];
  subagents?: SubagentRow[];
  /**
   * 能展开「交给 AI 的内容」：完成或失败（失败的展开后看 AI 收到的报错原句），而且不是有自己卡片的 configure_mcp_server。
   * 完成的和 toolContext.ts stepContext 不为 null 一致
   */
  hasContext: boolean;
  part: RawPart;
  /** 合并组里子步骤的短说法 / 范围（presentTool 的 short / scope） */
  short?: string;
  scope?: string;
  /** 报错原句（AI 收到的那句，「交给 AI 的内容」里显示） */
  rawError?: string;
  /** 这一行之前失败、随后同名重试的那几次（按先后） */
  retries?: ToolStep[];
  /** 同一次查询翻的多页合成这一行时的各页（按先后，含第一页自己） */
  pages?: ToolStep[];
};

export type ReasoningStep = { type: "reasoning"; key: string; text: string; status: "running" | "done" };
export type NoteItem = { type: "note"; key: string; text: string };
export type GroupStep = {
  type: "group";
  key: string;
  kind: ToolKind;
  name: string;
  status: StepStatus;
  label: string;
  detail?: string;
  durationMs?: number;
  /** 组里依次的工具步骤（推理和说明会打断合并，不再收进组里；类型沿用原来的联合） */
  items: (ToolStep | ReasoningStep | NoteItem)[];
  /** 组里各行的搜索词：去掉空的、去重，按出现顺序 */
  queries: string[];
  /** 组里各行的重试次数之和 */
  retryCount: number;
  /** 组里没恢复的失败有几行 */
  failedCount: number;
};
export type ProcessItem = ToolStep | ReasoningStep | NoteItem | GroupStep;

export type PlanStep = { key: string; text: string; status: "pending" | "in_progress" };

export type TurnModel = {
  /** 合并后的步骤（不含 update_todos / current_time） */
  items: ProcessItem[];
  /** 合并前的工具步骤（摘要、计数用） */
  tools: ToolStep[];
  /** 本轮最新 update_todos 里还没做完的项（○） */
  plan: PlanStep[];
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
  /** 最后一个还在跑 / 等确认的步骤（第一层「正在…」） */
  current: ToolStep | ReasoningStep | null;
};

export type BuildOptions = {
  /** 这条消息还在流式输出 */
  running: boolean;
  mcpName?: McpNameResolver;
  /** part 的稳定 key 前缀（消息 id） */
  keyPrefix?: string;
};

/** 正文开始的门槛：工具之间那种一句话的说明不算（「我先看看使用时长」），够长或换行了才算开始写回答 */
export const ANSWER_START_CHARS = 40;

/** 同一类工具连续 ≥ 这么多次合并成一行 */
export const MERGE_MIN = 3;

const MERGEABLE: ReadonlySet<ToolKind> = new Set<ToolKind>(["segSearch", "segOpen", "ocr", "meta", "images", "frameText", "usage", "mcp", "mcpAdmin", "skill", "other"]);

/** 失败后不当作「重试」折叠的：改 MCP 设置（有自己的卡片）、子代理和生成图片（每次各做各的） */
const NO_RETRY_FOLD: ReadonlySet<ToolKind> = new Set<ToolKind>(["mcpConfig", "subagents", "generate"]);

/** 参数没通过校验：本机 CLI（cliTools.ts「Invalid input for 工具: …」）和 AI SDK（「Invalid input for tool 工具: …」） */
const INVALID_INPUT = /^Invalid input for (?:tool )?[\w-]+:/;

/**
 * 步骤上的报错说法。参数没通过校验的不照搬校验器的英文原句（也不写工具名），只说「参数不对，没有执行」；
 * 原句留给「交给 AI 的内容」（ToolStep.rawError）。其余按界面语言重说（chatErrorText）
 */
export function stepErrorText(raw: string): string {
  return INVALID_INPUT.test(raw) ? t("参数不对，没有执行") : chatErrorText(raw);
}

/** 工具参数：失败的调用（output-error）只有 rawInput */
function inputOf(part: RawPart): Record<string, any> {
  const input = part.input ?? part.rawInput;
  return input && typeof input === "object" && !Array.isArray(input) ? input : {};
}

/** 这一次调用返回的条数（翻页合计、合并组合计用） */
function countOf(step: ToolStep): number | null {
  return (step.pages ?? [step]).reduce<number | null>((total, page) => {
    const n = num(page.part.state === "output-available" ? page.part.output?.count : null);
    return n == null ? total : (total ?? 0) + n;
  }, null);
}

/** 这一页是第几页（从 1 开始）：offset / limit，没写 limit 时按工具的默认每页条数 */
export function pageNoOf(part: RawPart): number {
  const input = inputOf(part);
  const offset = num(input.offset) ?? 0;
  const limit = num(input.limit) ?? PAGE_DEFAULT;
  return limit > 0 ? Math.floor(offset / limit) + 1 : 1;
}

function groupKey(step: ToolStep): string {
  // 外部 MCP / 其它工具按名字分；查截图 / 动态按类分（get_segment_result 和 get_segment_samples 算同一类）
  return step.kind === "mcp" || step.kind === "other" || step.kind === "mcpAdmin" ? `${step.kind}:${step.name}` : step.kind;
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

function toToolStep(part: RawPart, key: string, running: boolean, opts: BuildOptions): ToolStep {
  const name = toolNameOf(part);
  const kind = toolKind(name);
  const status = toolStatus(part, running);
  const output = part.state === "output-available" ? part.output : undefined;
  const p = presentTool(name, inputOf(part), output, { mcpName: opts.mcpName });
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
    hasContext: (status === "done" || status === "error") && kind !== "mcpConfig",
    part,
  };
  if (p.short) step.short = p.short;
  if (p.scope) step.scope = p.scope;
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

/** 组的状态：有在跑的就是在跑；组里全部失败才是失败（有一两次没成功不把整组变成警告） */
function groupStatus(steps: ToolStep[]): StepStatus {
  if (steps.some((s) => s.status === "running")) return "running";
  if (steps.some((s) => s.status === "waiting")) return "waiting";
  if (steps.every((s) => s.status === "error")) return "error";
  if (steps.every((s) => s.status === "stopped")) return "stopped";
  return "done";
}

/** ≥3 次的同类调用合并后的一句话（「细读 5 张截图的文字」）。次数 = 行数（翻页合成的一行算一次，重试不另算） */
export function presentGroup(steps: ToolStep[]): { label: string; detail?: string } {
  const first = steps[0];
  const times = steps.length;
  const total = () => sumOf(steps.map(countOf));
  const countText = (n: number | null, key: string) => (n == null ? undefined : tf(key, { count: n }));
  switch (first.kind) {
    case "segSearch":
      return { label: tf("搜索动态 {times} 次", { times }), detail: countText(total(), "{count} 段") };
    case "segOpen":
      return { label: tf("打开 {times} 段动态", { times }) };
    case "ocr":
      return { label: tf("在截图文字里找了 {times} 次", { times }), detail: countText(total(), "{count} 处") };
    case "meta":
      return { label: tf("按画面内容找了 {times} 次", { times }), detail: countText(total(), "{count} 张") };
    case "images":
      return { label: t("查看截图"), detail: countText(total(), "{count} 张") };
    case "frameText": {
      const n = total();
      return n == null ? { label: t("细读截图里的文字"), detail: tf("{times} 次", { times }) } : { label: counted(n, "细读 1 张截图的文字", "细读 {count} 张截图的文字") };
    }
    default:
      return { label: first.label, detail: tf("{times} 次", { times }) };
  }
}

type FlatItem = ToolStep | ReasoningStep | NoteItem;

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

/**
 * 重试折叠：失败的一步 E 后面的下一个工具步骤（中间只隔推理 / 说明）和它同名 → E 挂到那一步的 retries 上、从列表里去掉；
 * 那一步也失败就接着往后找（一串失败最后落在第一个成功、或者后面不再同名的那一步上：整串最后一次的状态就是这一行的状态）。
 * 下一个工具不同名：E 留在原位（没恢复的失败）。改 MCP 设置、子代理、生成图片不折。
 * 不改传进来的步骤（model.tools 里是折叠前的原样）：挂了 retries 的那一步换成新对象
 */
function foldRetries(list: readonly FlatItem[]): FlatItem[] {
  const out: FlatItem[] = [...list];
  const removed = new Set<number>();
  for (let i = 0; i < out.length; i += 1) {
    const failed = out[i];
    if (failed.type !== "tool" || failed.status !== "error" || NO_RETRY_FOLD.has(failed.kind)) continue;
    let j = i + 1;
    while (j < out.length && out[j].type !== "tool") j += 1;
    const next = out[j];
    if (!next || next.type !== "tool" || next.name !== failed.name) continue;
    const { retries: earlier, ...bare } = failed;
    out[j] = { ...next, retries: [...(earlier ?? []), bare, ...(next.retries ?? [])] };
    removed.add(i);
  }
  return out.filter((_, index) => !removed.has(index));
}

/** 翻页合成的一行：位置、key、标签用第一页的，状态用最后一页的，用时 / 条数相加，看过的截图取并集 */
function pagedStep(pages: ToolStep[], opts: BuildOptions): ToolStep {
  const head = pages[0];
  const tail = pages[pages.length - 1];
  const n = pages.length;
  const from = pageNoOf(head.part);
  const total = sumOf(pages.map(countOf));
  const tailOutput = tail.part.state === "output-available" && tail.part.output && typeof tail.part.output === "object" ? tail.part.output : {};
  const countText = total == null ? undefined : presentTool(head.name, inputOf(head.part), { ...tailOutput, count: total }, { mcpName: opts.mcpName }).detail;
  const pagesText = from === 1 ? tf("共 {count} 页", { count: n }) : tf("第 {from}–{to} 页", { from, to: from + n - 1 });
  const retries = pages.flatMap((page) => page.retries ?? []);
  const { error: _error, rawError: _rawError, retries: _retries, ...rest } = head;
  return {
    ...rest,
    status: tail.status,
    running: tail.running,
    detail: [pagesText, countText].filter(Boolean).join(" · "),
    durationMs: sumOf(pages.map((page) => page.durationMs)) ?? undefined,
    frameIds: [...new Set(pages.flatMap((page) => page.frameIds))],
    hasContext: tail.hasContext,
    pages,
    ...(tail.error ? { error: tail.error } : {}),
    ...(tail.rawError ? { rawError: tail.rawError } : {}),
    ...(retries.length > 0 ? { retries } : {}),
  };
}

/**
 * 翻页折叠：两次同名调用 A、B，去掉 offset / limit 后参数完全一样，B 的 offset 正好接在 A 这一串最后一页后面
 * （next_offset，没有时 offset + count），而且这一串最后一页和 B 之间没有推理或说明（隔着别的工具没关系）→ B 并进 A 那一行。
 * 参与的调用都要已完成，只有最后一页可以还在跑
 */
function foldPages(list: readonly FlatItem[], opts: BuildOptions): FlatItem[] {
  const out: FlatItem[] = [];
  /** 还能接下一页的串：在 out 里的位置、参数签名、已有的各页 */
  let open: { index: number; sig: string; pages: ToolStep[] }[] = [];
  for (const item of list) {
    if (item.type !== "tool") {
      open = [];
      out.push(item);
      continue;
    }
    const offset = num(inputOf(item.part).offset);
    const sig = querySignature(item);
    if (offset != null && offset > 0 && (item.status === "done" || item.status === "running")) {
      const chain = open.find((c) => {
        const last = c.pages[c.pages.length - 1];
        if (c.sig !== sig || last.status !== "done") return false;
        const lastOffset = num(inputOf(last.part).offset) ?? 0;
        const output = last.part.state === "output-available" ? last.part.output : null;
        const expected = num(output?.next_offset) ?? lastOffset + (num(output?.count) ?? 0);
        return expected > lastOffset && expected === offset;
      });
      if (chain) {
        chain.pages.push(item);
        out[chain.index] = pagedStep(chain.pages, opts);
        continue;
      }
    }
    if (item.status === "done") open.push({ index: out.length, sig, pages: [item] });
    out.push(item);
  }
  return out;
}

/**
 * 一条 assistant 消息的全部 part → 过程模型。
 * - 文字：最后一个工具 / 推理之后的是正文；之前的（非空）是步骤之间的灰色说明（不进正文）
 * - update_todos 不单独成步：最新一次里还没做完的项变成 ○ 计划步骤；current_time 不成步（过程里不列「理解问题」）
 * - 被切开的推理（id 去掉结尾的 #n 后相同）接成一段，放在第一段的位置
 * - 失败后同名重试的折进重试那一行（retries）；同一次查询翻的多页合成一行（pages）
 * - 同类工具连续 ≥3 次合并（推理 / 说明会打断合并）
 * - 同一个 toolCallId 出现多次（concat 合并的几条消息）时保留第一次的位置、最后一次的状态
 */
export function buildTurnModel(rawParts: readonly RawPart[], opts: BuildOptions): TurnModel {
  const prefix = opts.keyPrefix ? `${opts.keyPrefix}:` : "";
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

  const flat: FlatItem[] = [];
  const tools: ToolStep[] = [];
  const approvals: RawPart[] = [];
  const generated: RawPart[] = [];
  /** 被切开的推理：id 去掉结尾的 #n 后相同的接到第一段上（Codex 会把一段推理切成 X、X#2） */
  const reasoningById = new Map<string, ReasoningStep>();
  // 在回调里改：放进一个对象，免得 TS 把 let 收窄成初值
  const acc: { latestTodos: RawPart | null; sawTime: boolean; answerText: string; current: ToolStep | ReasoningStep | null } = {
    latestTodos: null,
    sawTime: false,
    answerText: "",
    current: null,
  };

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
    const key = `${prefix}t${typeof part.toolCallId === "string" ? part.toolCallId : index}`;
    if (kind === "todos") {
      acc.latestTodos = part;
      return;
    }
    if (kind === "time") {
      acc.sawTime = true;
      return;
    }
    const step = toToolStep(part, key, opts.running, opts);
    if (kind === "mcpConfig") approvals.push(part);
    if (kind === "generate") generated.push(part);
    tools.push(step);
    flat.push(step);
    if (step.status === "running" || step.status === "waiting") acc.current = step;
  });

  // 重试折叠 → 翻页折叠 → 同类工具连续 ≥ MERGE_MIN 次合并（推理 / 说明打断合并）
  const folded = foldPages(foldRetries(flat), opts);
  const items: ProcessItem[] = [];
  for (let i = 0; i < folded.length; ) {
    const item = folded[i];
    if (item.type !== "tool" || !MERGEABLE.has(item.kind)) {
      items.push(item);
      i += 1;
      continue;
    }
    const key = groupKey(item);
    const run: ToolStep[] = [item];
    for (let j = i + 1; j < folded.length; j += 1) {
      const next = folded[j];
      if (next.type !== "tool" || !MERGEABLE.has(next.kind) || groupKey(next) !== key) break;
      run.push(next);
    }
    if (run.length >= MERGE_MIN) {
      const presented = presentGroup(run);
      items.push({
        type: "group",
        key: `${item.key}:g`,
        kind: item.kind,
        name: item.name,
        status: groupStatus(run),
        label: presented.label,
        detail: presented.detail,
        durationMs: sumOf(run.map((s) => s.durationMs)) ?? undefined,
        items: run,
        queries: [...new Set(run.map((s) => str(inputOf(s.part).query)).filter(Boolean))],
        retryCount: run.reduce((total, s) => total + (s.retries?.length ?? 0), 0),
        failedCount: run.filter((s) => s.status === "error").length,
      });
      i += run.length;
    } else {
      items.push(item);
      i += 1;
    }
  }

  // 计划：最新一次 update_todos 里还没做完的（做完的已经由真实步骤表示）
  const plan: PlanStep[] = [];
  const todos = acc.latestTodos;
  if (todos) {
    const list: any[] = Array.isArray(todos.output?.items) ? todos.output.items : Array.isArray(todos.input?.items) ? todos.input.items : [];
    list.forEach((entry, index) => {
      const raw = String(entry?.status ?? "pending");
      const text = str(entry?.text) || str(entry?.title);
      if (!text) return;
      if (raw === "pending" || raw === "in_progress" || raw === "in-progress") {
        plan.push({ key: `${prefix}p${index}`, text, status: raw === "pending" ? "pending" : "in_progress" });
      }
    });
  }

  const answerText = acc.answerText;
  const trailing = answerText.trim();
  const hasProcess = flat.some((item) => item.type !== "note") || plan.length > 0 || acc.sawTime;
  const answerStarted = hasProcess
    ? trailing.length >= ANSWER_START_CHARS || trailing.includes("\n") || (!opts.running && trailing.length > 0)
    : trailing.length > 0;
  // 正文已经在写（最后一个步骤之后有字）：第一层不再说「正在想」
  const current = acc.current && trailing.length > 0 && acc.current.type === "reasoning" ? null : acc.current;

  return { items, tools, plan, approvals, generated, answerText, answerStarted, hasProcess, current };
}

/** 自动展开：运行中（或等确认）且正文还没开始；正文一开始就收起，之后不再自动展开（latched）；用户手动开合过的以用户为准 */
export function autoExpanded(state: { running: boolean; waiting: boolean; answerStartedOnce: boolean }): boolean {
  return (state.running || state.waiting) && !state.answerStartedOnce;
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
    const thought = model.items.some((item) => item.type === "reasoning" || (item.type === "group" && item.items.some((x) => x.type === "reasoning")));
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
