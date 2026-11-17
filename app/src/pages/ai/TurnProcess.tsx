/**
 * M3 Process：过程行（规格 §5.3）——一条 assistant 消息里的全部工具调用和推理收进一个 TurnProcess，放在正文前。
 *
 * 三层：
 * 1. 一句话（role=status、aria-live=polite）：完成只写用时「✓ 用时 3 分 11 秒 ⌄」（老消息没有计时写「已完成」；
 *    同类计数的摘要「查了 6 段动态，细读 2 张截图」放在悬停提示里）/ 运行中「◌ 正在查看截图 3 张 · 12 秒 ⌃」/
 *    连接中「◌ 正在连接…」/ 出错「⚠ 查到一半出错了」/ 停止「已停止 · 用时 12 秒」（运行时不报 cancelled：按元数据认，见 stoppedOf）。
 *    本机 CLI 模型（Claude Code / Codex CLI）经本机工具桥调用同一套工具，过程行和 API 模型一样；只有两种例外：
 *    工具没能启动的那一轮「⚠ 工具没能启动，这一轮没有回答 ⌄ · 重试 ›」，展开后一行写原因（哪一环出了问题、怎么修，不说模型不行）；
 *    工具桥之前存下的旧 CLI 消息（那时按关键词预先找截图文字）「只用了按关键词找到的截图文字」，不给按钮。
 *    计时是全页唯一的计时：只读消息 metadata 的 startedAt / finishedAt（context.tsx 的 turnTiming），切会话、重挂载不归零。
 * 2. 步骤：贴边的活动列表（不画边框卡片、不画竖线），一行一个动作，图标按工具种类区分（状态图标替换种类图标）：
 *    工具步骤（一句话 · 命中数 · 重试几次，用时 ≥1 秒才写）、旁白（推理和工具之间的说明，13px 次要色，
 *    超过 4 行先折起）、子代理进度、生成图（在这一步的位置）→ 计划里还没做的 ○。
 *    不列「理解问题」（范围已经在用户消息下面的范围 chip 上），current_time 也不成步。
 *    失败后同名重试成功的折进成功那一行（「重试 1 次」）；同一次查询翻的多页合成一行（「共 8 页 · 379 段」）；
 *    同类连续 ≥3 次合并成一组（推理 / 说明打断合并）。都在 toolPresenter.ts 的 buildTurnModel 里整理。
 *    完成或失败的工具步骤（合并组里的每一步也是）整行可以点开「交给 AI 的内容」（StepContext.tsx）：这次调用放进模型上下文的那一份，
 *    按工具写成好读的条目，加上筛掉了什么的说明；重试 / 失败的先列「AI 收到的报错」原句。没恢复的失败在行下面写一句人话。
 *    步骤行里不放缩略图（正文里有大图，来源块里有图库，「交给 AI 的内容」里也有图）。
 *    运行中默认展开；正文一开始就自动收起（之后不再自动展开）；用户手动开合过的以用户为准。
 * 3. 推理：有文字就直接摊在那一步里（不再套一层「想了想 ⌄」）。不给原始调用、调用日志这类调试入口。
 *
 * 导出：TurnProcess（无 props，读当前消息）、GeneratedImagesFromParts（契约）、ProcessControlContext（AiAssistantMessage 用它在
 * 焦点在回答上时按 Space 开合过程）。纯逻辑在 toolPresenter.ts（有单测）。
 */
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { getExternalStoreMessages, useAui, useAuiState } from "@assistant-ui/react";
import {
  Activity,
  BookOpenText,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleStop,
  CircleX,
  Clock,
  Eye,
  Info,
  LoaderCircle,
  Plug,
  Puzzle,
  ScanSearch,
  ScanText,
  Settings2,
  TextSearch,
  Timer,
  TriangleAlert,
  Users,
  WandSparkles,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type { McpServerConfig } from "../../ai/integrations";
import { bridgeFailureCopy } from "../../ai/cliTools";
import { cliBrand } from "../../ai/cliInfo";
import { convertFileSrc } from "../../platform";
import { Spinner } from "../../ui/Spinner";
import { currentLang, t, tf, useT } from "../../i18n";
import { turnTiming, useAiPageOptional, useStoreSelector, type AiPageValue } from "./context";
import type { ChatMessageMeta } from "./types";
import { processStore } from "./MessageCards";
import { StepContextPanel } from "./StepContext";
import { AnswerMarkdown } from "./AnswerMarkdown";
import {
  autoExpanded,
  buildTurnModel,
  counted,
  isToolPart,
  formatDuration,
  summarizeTurn,
  turnElapsed,
  type GroupStep,
  type McpNameResolver,
  type NoteItem,
  type PlanStep,
  type ProcessItem,
  type ReasoningStep,
  type StepStatus,
  type SubagentRow,
  type ToolKind,
  type ToolStep,
  type TurnModel,
} from "./toolPresenter";
import "./process.css";

/* =====================================================================
   生成图（契约：GeneratedImagesFromParts({ parts, active, onPreview })）
   ===================================================================== */

/** 生成图：成图是可点的正方形缩略图（点开看大图）；还在生成时是同尺寸的图框 + 转圈 + 状态文字。active = 这一步还在跑 */
export function GeneratedImagesFromParts({ parts, active, onPreview }: { parts: any[]; active: boolean; onPreview: (path: string) => void }) {
  useT();
  const images = parts
    .filter((part) => part?.type === "tool-generate_image")
    .flatMap((part) => (Array.isArray(part.output?.images) ? part.output.images : []))
    .filter((image: any) => typeof image?.path === "string");
  const generating = active && parts.some((part) => part?.type === "tool-generate_image" && part.state !== "output-available" && part.state !== "output-error");
  if (images.length === 0 && !generating) return null;
  return (
    <div className="aip-gen">
      {images.map((image: any, i: number) => (
        <button key={image.path ?? i} type="button" className="aip-gen-item" aria-haspopup="dialog" onClick={() => onPreview(image.path)}>
          <span className="aip-gen-frame">
            <img src={convertFileSrc(image.path)} alt={tf("AI 生成图片 {n}", { n: i + 1 })} loading="lazy" draggable={false} />
          </span>
        </button>
      ))}
      {generating && images.length === 0 && (
        <div className="aip-gen-item is-pending" role="status">
          <span className="aip-gen-frame">
            <Spinner size={16} />
            <span className="aip-gen-status">{t("正在生成图片…")}</span>
          </span>
        </div>
      )}
    </div>
  );
}

/* =====================================================================
   计时
   ===================================================================== */

/** 运行中每秒刷新一次的「现在」；不在运行时不起定时器 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/**
 * 这次会话里第一次看到运行中工具的时刻和它结束的时刻（运行中的步骤行尾走秒；工具结束后用它自己量的 duration_ms）。
 * 只是显示用的缓存：写入是幂等的（只补空着的字段）。旁白（推理）行不写用时
 */
const seenAt = new Map<string, { start: number; end?: number }>();
const SEEN_MAX = 4000;
function observe(key: string, active: boolean, now: number): { start: number; end?: number } | undefined {
  let record = seenAt.get(key);
  if (!record) {
    if (!active) return undefined;
    record = { start: now };
    seenAt.set(key, record);
    if (seenAt.size > SEEN_MAX) seenAt.delete(seenAt.keys().next().value as string);
  } else if (!active && record.end == null) {
    record.end = now;
  }
  return record;
}
const seenElapsed = (key: string, now: number, running: boolean): number | null => {
  const record = seenAt.get(key);
  if (!record) return null;
  if (record.end != null) return record.end - record.start;
  return running ? now - record.start : null;
};

/* =====================================================================
   焦点在回答上时 Space 开合过程（AiAssistantMessage 给 ref，TurnProcess 把开合函数放进去）
   ===================================================================== */

export type ProcessControl = MutableRefObject<(() => void) | null>;
export const ProcessControlContext = createContext<ProcessControl | null>(null);

/* =====================================================================
   小部件
   ===================================================================== */

/** 每类工具一个图标（完成的步骤用它；状态图标会替换掉它）。「动态」和侧栏同一个 Activity */
const KIND_ICON: Record<ToolKind, LucideIcon> = {
  segSearch: Activity,
  segOpen: BookOpenText,
  ocr: TextSearch,
  meta: ScanSearch,
  images: Eye,
  frameText: ScanText,
  generate: WandSparkles,
  skill: Puzzle,
  mcp: Plug,
  mcpAdmin: Plug,
  mcpConfig: Settings2,
  subagents: Users,
  usage: Timer,
  todos: Wrench,
  // current_time 不成步（只为类型完整）
  time: Clock,
  other: Wrench,
};

/** 状态图标：运行中转圈、没恢复的失败三角、拒绝、停止、等确认的小点、计划里的 ○；完成的给 kind 时用种类图标，否则用勾 */
const StatusIcon: FC<{ status: StepStatus | "todo"; kind?: ToolKind; size?: number }> = ({ status, kind, size = 16 }) => {
  switch (status) {
    case "running":
      return <LoaderCircle size={size} className="aip-spin" aria-hidden />;
    case "error":
      return <TriangleAlert size={size} className="aip-ic-warn" aria-hidden />;
    case "waiting":
      return <span className="aip-dot" aria-hidden />;
    case "denied":
      return <CircleX size={size} aria-hidden />;
    case "stopped":
      return <CircleStop size={size} aria-hidden />;
    case "todo":
      return <span className="aip-todo-dot" aria-hidden />;
    default: {
      const Icon = kind ? KIND_ICON[kind] : CircleCheck;
      return <Icon size={size} aria-hidden />;
    }
  }
};

/** 合并组的子步骤：完成的只是一个小圆点，运行中 / 失败 / 停止用 12px 的图标 */
const SubIcon: FC<{ status: StepStatus }> = ({ status }) =>
  status === "done" ? <span className="aip-sub-dot" aria-hidden /> : <StatusIcon status={status} size={12} />;

/** 「a · b · c」：分隔点不念 */
function dotted(parts: ReactNode[]): ReactNode {
  const list = parts.filter((part) => part != null && part !== false && part !== "");
  return list.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && (
        <span className="aip-d" aria-hidden>
          {" · "}
        </span>
      )}
      {part}
    </Fragment>
  ));
}

/** 步骤用时：只写 ≥ 1 秒的（不到 1 秒的不写，也不写「<1 秒」） */
const stepTime = (ms: number | null | undefined) => (ms != null && ms >= 1000 ? formatDuration(ms) : "");

const retryText = (n: number) => (n > 0 ? counted(n, "重试 1 次", "重试 {count} 次") : "");

const SubagentList: FC<{ rows: SubagentRow[] }> = ({ rows }) => (
  <ul className="aip-sub">
    {rows.map((row) => (
      <li key={row.key} className="aip-sub-row" data-status={row.status}>
        <span className="aip-sub-ic">
          <StatusIcon status={row.status} size={14} />
        </span>
        <span className="aip-sub-name">{row.name}</span>
        {stepTime(row.durationMs) && <span className="aip-step-mt">{stepTime(row.durationMs)}</span>}
        {row.error && <span className="aip-sub-err">{tf("没完成：{e}", { e: row.error })}</span>}
      </li>
    ))}
  </ul>
);

export type RowEnv = {
  page: AiPageValue | null;
  now: number;
  running: boolean;
  messageId: string;
  expanded: ReadonlySet<string>;
  toggleExpanded(key: string): void;
  onPreview(path: string): void;
};

/** 展开 / 收起的箭头（只在悬停、键盘聚焦、已经展开时露出来；合并组一直露） */
const Chevron: FC<{ open: boolean }> = ({ open }) =>
  open ? <ChevronUp size={14} className="aip-chev" aria-hidden /> : <ChevronDown size={14} className="aip-chev" aria-hidden />;

/**
 * 一个工具步骤（sub = 合并组展开后的子步骤：标签用短说法，meta 带范围）。
 * 完成或失败的步骤整行是按钮，点开「交给 AI 的内容」（失败的在里面看 AI 收到的报错原句）；不能展开的整行是 div。
 * 没恢复的失败在行下面一直写一句人话（「参数不对，没有执行」）
 */
export const ToolRow: FC<{ step: ToolStep; env: RowEnv; sub?: boolean }> = ({ step, env, sub = false }) => {
  const ctxId = useId();
  const rowRef = useRef<HTMLButtonElement>(null);
  const ctxKey = `${step.key}:ctx`;
  const canCtx = step.hasContext && env.page != null;
  const ctxOpen = canCtx && env.expanded.has(ctxKey);
  const running = step.status === "running";
  const elapsed = step.durationMs != null ? step.durationMs : running ? seenElapsed(step.key, env.now, true) : null;
  const time = stepTime(elapsed);
  const full = running ? step.running : step.label;
  const label = sub ? (step.short ?? full) : full;
  const meta = dotted([
    sub && step.scope ? <span key="s">{step.scope}</span> : null,
    step.detail ? <span className="aip-n">{step.detail}</span> : null,
    step.retries?.length ? <span className="aip-retry">{retryText(step.retries.length)}</span> : null,
  ]);
  const inner = (
    <>
      <span className="aip-step-ic">{sub ? <SubIcon status={step.status} /> : <StatusIcon status={step.status} kind={step.kind} />}</span>
      <span className="aip-step-txt">
        <span className="aip-step-label">{label}</span>
        {step.detail || step.retries?.length || (sub && step.scope) ? <span className="aip-step-meta">{meta}</span> : null}
      </span>
      <span className="aip-step-end">
        {time && <span className="aip-step-mt">{time}</span>}
        {canCtx && <Chevron open={ctxOpen} />}
      </span>
    </>
  );
  const errorLine = step.status === "error" && step.error ? <div className="aip-step-ds is-error">{step.error}</div> : null;
  const generated = step.kind === "generate" ? <GeneratedImagesFromParts parts={[step.part]} active={running} onPreview={env.onPreview} /> : null;
  const hasBody = errorLine != null || ctxOpen || (step.subagents?.length ?? 0) > 0 || generated != null;
  return (
    <div className="aip-step aip-tool" data-kind={step.kind} data-status={step.status}>
      {canCtx ? (
        <button
          ref={rowRef}
          type="button"
          className="aip-step-row"
          aria-expanded={ctxOpen}
          aria-controls={ctxOpen ? ctxId : undefined}
          title={full}
          onClick={() => env.toggleExpanded(ctxKey)}
        >
          {inner}
        </button>
      ) : (
        <div className="aip-step-row" title={full}>
          {inner}
        </div>
      )}
      {hasBody && (
        <div className="aip-step-body">
          {errorLine}
          {ctxOpen && env.page && (
            <StepContextPanel
              id={ctxId}
              part={step.part}
              page={env.page}
              step={step}
              onClose={() => {
                env.toggleExpanded(ctxKey);
                // 「收起」按钮跟着面板一起没了：焦点回到这一行，不掉到 body
                rowRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {step.subagents && step.subagents.length > 0 && <SubagentList rows={step.subagents} />}
          {generated}
        </div>
      )}
    </div>
  );
};

/**
 * 旁白（推理、工具之间的说明）：13px 次要色，不加图标（推理还在流式输出时放转圈），不写用时。
 * 完成后超过 4 行先折起来（挂载时和宽度变化时量一次），给「展开全文 / 收起」
 */
function useNarrClamp(enabled: boolean, text: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    if (!enabled) {
      setOverflow(false);
      return;
    }
    if (full) return;
    const host = ref.current;
    if (!host) return;
    const target = host.querySelector<HTMLElement>(".aim-md") ?? host;
    const measure = () => setOverflow(target.scrollHeight > target.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [enabled, full, text]);
  const clamped = enabled && !full;
  const toggle = overflow ? (
    <button type="button" className="aip-textbtn aip-narr-more" aria-expanded={full} onClick={() => setFull((value) => !value)}>
      {full ? t("收起") : t("展开全文")}
    </button>
  ) : null;
  return { ref, clamped, toggle };
}

/**
 * 推理：有文字就把文字直接摊在这一步里（不再套一层「正在想… ⌄ / 想了想 ⌄」再点开）；没有文字的推理（加密推理）只在进行中成步，那时写「正在想…」。
 * 导出只给单测用。
 */
export const ReasoningRow: FC<{ step: ReasoningStep; env: Pick<RowEnv, "now" | "messageId"> }> = ({ step, env }) => {
  const running = step.status === "running";
  const hasText = step.text.trim().length > 0;
  const { ref, clamped, toggle } = useNarrClamp(!running && hasText, step.text);
  return (
    <div className={`aip-step aip-narr aip-think${clamped ? " is-clamped" : ""}`} data-status={running ? "running" : "done"}>
      <span className="aip-step-ic" aria-hidden>
        {running && <LoaderCircle size={14} className="aip-spin" />}
      </span>
      {hasText ? (
        <div className="aip-reasoning" ref={ref}>
          <AnswerMarkdown text={step.text} messageId={env.messageId} running={running} />
        </div>
      ) : (
        <span className="aip-narr-label">{t("正在想…")}</span>
      )}
      {toggle}
    </div>
  );
};

const NoteRow: FC<{ note: NoteItem }> = ({ note }) => {
  const { ref, clamped, toggle } = useNarrClamp(true, note.text);
  return (
    <div className={`aip-step aip-narr aip-note${clamped ? " is-clamped" : ""}`}>
      <span className="aip-step-ic" aria-hidden />
      <div className="aip-note-text" ref={ref}>
        {note.text}
      </div>
      {toggle}
    </div>
  );
};

/** 合并组：「在截图文字里找了 7 次 · 「a」「b」「c」 +1 · 189 处 · 重试 1 次」，展开后是各次的短说法 */
export const GroupRow: FC<{ group: GroupStep; env: RowEnv }> = ({ group, env }) => {
  const bodyId = useId();
  const open = env.expanded.has(group.key);
  const time = stepTime(group.durationMs);
  const shown = group.queries.slice(0, 3);
  const more = group.queries.length - shown.length;
  const querySep = currentLang() === "en" ? " " : "";
  const queries =
    shown.length > 0 ? (
      <span>
        {shown.map((q, index) => (
          <Fragment key={index}>
            {index > 0 && querySep}
            <span className="aip-q">{tf("「{q}」", { q })}</span>
          </Fragment>
        ))}
        {more > 0 && ` ${tf("+{n}", { n: more })}`}
      </span>
    ) : null;
  const steps = group.items.filter((item): item is ToolStep => item.type === "tool");
  return (
    <div className="aip-step aip-group" data-kind={group.kind} data-status={group.status}>
      <button type="button" className="aip-step-row" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => env.toggleExpanded(group.key)}>
        <span className="aip-step-ic">
          <StatusIcon status={group.status} kind={group.kind} />
        </span>
        <span className="aip-step-txt">
          <span className="aip-step-label">{group.label}</span>
          <span className="aip-step-meta">
            {dotted([
              queries,
              group.detail ? <span className="aip-n">{group.detail}</span> : null,
              group.retryCount > 0 ? <span className="aip-retry">{retryText(group.retryCount)}</span> : null,
              group.failedCount > 0 && group.status !== "error" ? (
                <span className="aip-failed">{counted(group.failedCount, "1 次没成功", "{count} 次没成功")}</span>
              ) : null,
            ])}
          </span>
        </span>
        <span className="aip-step-end">
          {time && <span className="aip-step-mt">{time}</span>}
          <Chevron open={open} />
        </span>
      </button>
      {open && (
        <div className="aip-step-body aip-substeps" id={bodyId}>
          {steps.map((step) => (
            <ToolRow key={step.key} step={step} env={env} sub />
          ))}
        </div>
      )}
    </div>
  );
};

const ItemRow: FC<{ item: ProcessItem; env: RowEnv }> = ({ item, env }) => {
  switch (item.type) {
    case "tool":
      return <ToolRow step={item} env={env} />;
    case "reasoning":
      return <ReasoningRow step={item} env={env} />;
    case "note":
      return <NoteRow note={item} />;
    default:
      return <GroupRow group={item} env={env} />;
  }
};

const PlanRow: FC<{ plan: PlanStep }> = ({ plan }) => (
  <div className="aip-step is-todo" data-status="todo">
    <div className="aip-step-row">
      <span className="aip-step-ic">
        <StatusIcon status="todo" />
      </span>
      <span className="aip-step-txt">
        <span className="aip-step-label">{plan.text}</span>
      </span>
      <span className="aip-step-end" />
    </div>
  </div>
);

/* =====================================================================
   TurnProcess
   ===================================================================== */

function mcpResolver(servers: readonly McpServerConfig[] | undefined): McpNameResolver | undefined {
  if (!servers || servers.length === 0) return undefined;
  const map = new Map<string, { server: string; tool: string }>();
  for (const server of servers) for (const tool of server.tools ?? []) if (tool.dynamicName) map.set(tool.dynamicName, { server: server.name, tool: tool.name });
  return (name) => map.get(name) ?? null;
}

/* ---------- 本机 CLI 模型的两种例外（纯函数，turnProcess.test.ts 有单测） ---------- */

/**
 * CLI 模型和 API 模型走同一套工具；只有工具没能启动的那一轮（或工具桥之前的旧消息）写兜底说明：
 * off = 这一轮工具没能启动、没有回答（cliModel 在 finish 的元数据里写 cliTools: "off"）；
 * legacy = 工具桥之前存下的 CLI 消息：没有 cliTools 元数据、没有工具步骤，而且正常写完了（有 finishedAt）——
 *   那时只按关键词预先找截图文字。现在的 CLI 轮次一开始（start）就带 cliTools: "on"（Ai.tsx messageMetadata），
 *   停止 / 出错时收不到 finish 也不会被当成旧消息；旧消息都是写完才存的，一定有 finishedAt；
 * null = 照常（API 模型、工具照常可用的 CLI 轮次、还在跑的、停止或出错的）
 */
export type CliFallback = "off" | "legacy" | null;

export function cliFallbackOf(
  meta: ChatMessageMeta | null | undefined,
  state: { providerType: string; hasToolParts: boolean; running: boolean },
): CliFallback {
  if (meta?.cliTools === "off") return "off";
  if (state.running || meta?.cliTools !== undefined || state.hasToolParts) return null;
  if (meta?.finishedAt == null) return null;
  return state.providerType.endsWith("-cli") ? "legacy" : null;
}

/**
 * 这一轮是不是被停下了。assistant-ui 的 AI SDK 运行时从不报 incomplete / cancelled（只有 running、requires-action、
 * complete 和最后一条出错时的 incomplete / error），所以按元数据认：开始过（startedAt）、没写完（没有 finishedAt）、
 * 现在既不在跑也不在等、也不是正显示着的出错——停止（以及出错后重开的对话）都是这样：收不到 finish，元数据只有 start 那一份
 */
export function stoppedOf(
  status: { type?: string; reason?: string } | null | undefined,
  meta: ChatMessageMeta | null | undefined,
  state: { running: boolean; waiting: boolean; errored: boolean },
): boolean {
  if (status?.type === "incomplete" && status.reason === "cancelled") return true;
  if (state.running || state.waiting || state.errored) return false;
  return typeof meta?.startedAt === "number" && meta.finishedAt == null;
}

/** 工具没能启动的原因（展开后那一行）：说清是哪一环、怎么修（cliTools.ts bridgeFailureCopy），{cli} 是这条消息用的 CLI */
export function cliReasonText(meta: Pick<ChatMessageMeta, "cliToolsReason" | "cliToolsMessage"> | null | undefined, providerType: string): string {
  const copy = bridgeFailureCopy(meta?.cliToolsReason, meta?.cliToolsMessage, cliBrand({ provider: providerType }));
  return tf(copy.key, copy.vars);
}

/** 「重试 ›」只给工具没能启动的那一轮，而且是最后一条回答、没有别的在跑（重试 = 重新生成这一条） */
export const canRetryCliTurn = (fallback: CliFallback, state: { isLast: boolean; threadRunning: boolean }) =>
  fallback === "off" && state.isLast && !state.threadRunning;

/** off = 工具没能启动、这一轮没有回答 */
export type LineKind = "running" | "done" | "error" | "waiting" | "stopped" | "off";

/**
 * 第一层的一句话。完成、停止只写用时（「用时 3 分 11 秒」「已停止 · 用时 12 秒」；没有计时的老消息「已完成」「已停止」），
 * timed = 文字里已经带了时间（组件就不再在后面另拼「· 时间」）。用时至少按 1 秒写：不会出现「0 秒」「<1 秒」
 */
export function lineText(
  model: TurnModel,
  state: {
    running: boolean;
    waiting: boolean;
    errored: boolean;
    stopped: boolean;
    cliFallback: CliFallback;
    hasParts: boolean;
    /** 本轮用时（turnElapsed）；没有计时为 null */
    elapsedMs: number | null;
  },
): { kind: LineKind; text: string; timed: boolean } {
  const current = model.current;
  const took = state.elapsedMs != null ? formatDuration(Math.max(1000, state.elapsedMs)) : "";
  if (state.waiting) {
    return {
      kind: "waiting",
      text: current?.type === "tool" && current.status === "waiting" ? `${t("等你确认")} · ${current.label}` : t("等你确认"),
      timed: false,
    };
  }
  if (state.running) {
    if (!state.hasParts) return { kind: "running", text: t("正在连接…"), timed: false };
    if (current?.type === "tool") return { kind: "running", text: current.running, timed: false };
    if (current?.type === "reasoning") return { kind: "running", text: t("正在想…"), timed: false };
    if (model.answerText.trim()) return { kind: "running", text: t("正在写回答"), timed: false };
    return { kind: "running", text: t("正在想…"), timed: false };
  }
  if (state.errored) return { kind: "error", text: t("查到一半出错了"), timed: false };
  if (state.stopped) return took ? { kind: "stopped", text: tf("已停止 · 用时 {d}", { d: took }), timed: true } : { kind: "stopped", text: t("已停止"), timed: false };
  if (state.cliFallback === "off") return { kind: "off", text: t("工具没能启动，这一轮没有回答"), timed: false };
  if (state.cliFallback === "legacy") return { kind: "done", text: t("只用了按关键词找到的截图文字"), timed: false };
  return took ? { kind: "done", text: tf("用时 {d}", { d: took }), timed: true } : { kind: "done", text: t("已完成"), timed: false };
}

/** 工具没能启动的原因：一行，中性图标 */
const CliReasonRow: FC<{ text: string }> = ({ text }) => (
  <div className="aip-step aip-cli-reason" data-status="done">
    <div className="aip-step-row">
      <span className="aip-step-ic">
        <Info size={16} aria-hidden />
      </span>
      <span className="aip-step-txt is-wrap">
        <span className="aip-step-label">{text}</span>
      </span>
      <span className="aip-step-end" />
    </div>
  </div>
);

export const TurnProcess: FC = () => {
  useT();
  const lang = currentLang();
  const page = useAiPageOptional();
  const control = useContext(ProcessControlContext);
  const message = useAuiState((s) => s.message);
  const messageId = String(message.id);
  const status = message.status;
  const running = status?.type === "running";
  const waiting = status?.type === "requires-action";
  const errored = status?.type === "incomplete" && status.reason === "error";

  const originals = useMemo(() => {
    const list = getExternalStoreMessages<any>(message as any);
    return Array.isArray(list) ? list.filter(Boolean) : [];
  }, [message]);
  const rawParts = useMemo(() => originals.flatMap((m: any) => (Array.isArray(m?.parts) ? m.parts : [])), [originals]);
  const mcpServers = page?.integrations.mcpServers;
  const mcpName = useMemo(() => mcpResolver(mcpServers), [mcpServers]);
  const model = useMemo(
    () => buildTurnModel(rawParts, { running, mcpName, keyPrefix: messageId }),
    // lang：一句话是按界面语言生成的
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawParts, running, mcpName, messageId, lang],
  );

  /* ---------- 计时：只读 startedAt / finishedAt ----------
     审批之后接着跑的那一段续在同一条 assistant 消息上：Ai.tsx 的 transport 沿用那条消息原来的 startedAt，用时覆盖整轮。 */
  const pendingSince = useStoreSelector(processStore, (s) => s.pendingSince);
  const previewImage = useStoreSelector(processStore, (s) => s.previewImage);
  const first = originals[0];
  const last = originals[originals.length - 1];
  const timing = turnTiming(last, { running, pendingSince });
  const firstStarted = typeof first?.metadata?.startedAt === "number" ? (first.metadata.startedAt as number) : null;
  const startedAt = firstStarted != null && (timing.startedAt == null || firstStarted < timing.startedAt) ? firstStarted : timing.startedAt;
  const now = useNow(running);
  const elapsed = turnElapsed({ startedAt, finishedAt: timing.finishedAt, running: timing.running }, now);

  // 运行中工具第一次出现、结束的时刻（显示用的缓存，幂等；旁白行不写用时）
  const observedAt = Date.now();
  const visit = (items: readonly ProcessItem[]) => {
    for (const item of items) {
      if (item.type === "tool") observe(item.key, item.status === "running", observedAt);
      else if (item.type === "group") visit(item.items);
    }
  };
  visit(model.items);

  /* ---------- 本机 CLI 模型：CLI 模型和 API 模型走同一套工具；只有工具没能启动的那一轮（或桥接之前的旧消息）写兜底说明 ---------- */
  const meta = (last?.metadata ?? first?.metadata) as ChatMessageMeta | undefined;
  const stopped = stoppedOf(status, last?.metadata as ChatMessageMeta | undefined, { running, waiting, errored });
  const providerType = String(last?.metadata?.providerType ?? first?.metadata?.providerType ?? "");
  const cliFallback = cliFallbackOf(meta, { providerType, hasToolParts: rawParts.some(isToolPart), running: running || waiting });
  const cliReason = cliFallback === "off" ? cliReasonText(meta, providerType) : null;
  const aui = useAui();
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const canRetry = canRetryCliTurn(cliFallback, { isLast: !!message.isLast, threadRunning });

  /* ---------- 开合 ---------- */
  const showPlan = running || waiting;
  const hasList = model.items.length > 0 || (showPlan && model.plan.length > 0) || cliReason != null;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const answerStartedOnce = useRef(false);
  if (model.answerStarted && running) answerStartedOnce.current = true;
  // 工具没能启动的那一轮没有正文：原因那一行默认就露出来（用户手动收起过的以用户为准）
  const open =
    hasList && (userOpen ?? (cliReason != null || autoExpanded({ running, waiting, answerStartedOnce: answerStartedOnce.current })));
  const toggle = () => {
    if (hasList) setUserOpen(!open);
  };
  useLayoutEffect(() => {
    if (!control) return;
    control.current = toggle;
    return () => {
      if (control.current === toggle) control.current = null;
    };
  });

  /* ---------- 步骤里的局部状态 ---------- */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const listId = useId();
  const flip = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };
  const onPreview = (path: string) => previewImage?.(path);
  /**
   * 在列表里展开了什么（交给 AI 的内容、合并的组）= 用户正在看：算作手动打开过列表，
   * 回答开始时不再自动收起（不然正在读的那块连同焦点所在的按钮一起被卸掉）
   */
  const pinOpen = (opening: boolean) => {
    if (opening) setUserOpen((value) => value ?? true);
  };
  const env: RowEnv = {
    page,
    now,
    running,
    messageId,
    expanded,
    toggleExpanded: (key) => {
      pinOpen(!expanded.has(key));
      setExpanded((prev) => flip(prev, key));
    },
    onPreview,
  };

  /* ---------- 要不要显示 ---------- */
  const hasParts = rawParts.length > 0;
  const visible =
    running ||
    waiting ||
    hasList ||
    (errored && model.hasProcess) ||
    (stopped && (hasParts || elapsed != null)) ||
    (!errored && !stopped && (cliFallback != null || (elapsed != null && hasParts)));
  if (!visible) return null;

  const line = lineText(model, { running, waiting, errored, stopped, cliFallback, hasParts, elapsedMs: elapsed });
  // 文字里已经写了用时（完成、停止）就不再另拼；还在跑的照旧在后面跟一个每秒走的「· 12 秒」
  const time = !line.timed && elapsed != null && line.kind !== "error" && line.kind !== "off" ? formatDuration(elapsed) : "";
  // 收起时的悬停提示带上同类计数的摘要（过程行本身只写用时）
  const lineTitle = open
    ? t("收起步骤")
    : line.kind === "done" && model.tools.length > 0
      ? tf("展开每一步（{summary}）", { summary: summarizeTurn(model) })
      : t("展开每一步");
  const lineInner = (
    <>
      <span className="aip-line-ic" data-kind={line.kind}>
        {line.kind === "waiting" ? (
          <span className="aip-dot" aria-hidden />
        ) : (
          // 工具没能启动：和「查到一半出错了」同一个提醒图标（文字不变色：说的是工具这一环，不是出错的回答）
          <StatusIcon status={line.kind === "running" ? "running" : line.kind === "off" ? "error" : line.kind} />
        )}
      </span>
      <span className="aip-line-text">{line.text}</span>
      {time && (
        <>
          <span className="aip-sep" aria-hidden>
            ·
          </span>
          {/* 运行中秒数每秒都变：不让读屏跟着念 */}
          <span className="aip-time" aria-hidden={running || undefined}>
            {time}
          </span>
        </>
      )}
    </>
  );

  return (
    <div className="aip-process" data-kind={line.kind}>
      <div className="aip-line-wrap" role="status" aria-live="polite">
        {hasList ? (
          <button
            type="button"
            className="aip-line"
            data-live={running || waiting || undefined}
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            title={lineTitle}
            onClick={toggle}
          >
            {lineInner}
            {open ? <ChevronUp size={14} className="aip-line-chev" aria-hidden /> : <ChevronDown size={14} className="aip-line-chev" aria-hidden />}
          </button>
        ) : (
          <div className="aip-line is-static" data-live={running || waiting || undefined}>
            {lineInner}
          </div>
        )}
        {canRetry && (
          <button type="button" className="aip-textbtn" onClick={() => aui.message().reload()}>
            {t("重试 ›")}
          </button>
        )}
      </div>

      {open && (
        <div className="aip-steps" id={listId}>
          {cliReason != null && <CliReasonRow text={cliReason} />}
          {model.items.map((item) => (
            <ItemRow key={item.key} item={item} env={env} />
          ))}
          {showPlan && model.plan.map((plan) => <PlanRow key={plan.key} plan={plan} />)}
        </div>
      )}

      {/* 收起时生成图不能跟着藏起来：放在一句话下面（展开时在 generate_image 那一步里） */}
      {!open && model.generated.length > 0 && (
        <GeneratedImagesFromParts parts={model.generated} active={running} onPreview={onPreview} />
      )}
    </div>
  );
};
