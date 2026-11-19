/**
 * M3 Process / D03：过程区——一条 assistant 消息里的全部工具调用和推理收进一个 TurnProcess，放在正文前。
 *
 * 三层：
 * 1. 一句话：
 *    - 完成：只有「用时 3 分 11 秒 ›」（13px 弱化色，没有图标、没有计数；老消息没有计时写「已完成」；同类计数的摘要
 *      「查了 6 段动态，细读 2 张截图」放在悬停提示里）。停止「已停止 · 12 秒」，出错「未完成」，都不带图标。
 *      等你确认：小圆点 +「等你确认 · 标签」，自动展开。
 *    - 运行中：活标题（LiveTitle.tsx）：扫描字形 +「正在翻上周的动态」+ 进度「200 / 379 段」，右侧用时和「□ 停止 Esc」。
 *      停止 = 和输入框停止键同一条路（aui.thread().cancelRun()），停下后焦点回输入框；Esc 也停（useEscToStop，只在最后一条回答上）。
 *    本机 CLI 模型（Claude Code / Codex CLI）经本机工具桥调用同一套工具，过程区和 API 模型一样；只有两种例外：
 *    工具没能启动的那一轮「⚠ 工具没能启动，这一轮没有回答 › · 重试 ›」，展开后一行写原因（哪一环出了问题、怎么修，不说模型不行）；
 *    工具桥之前存下的旧 CLI 消息（那时按关键词预先找截图文字）「只用了按关键词找到的截图文字」，不给按钮。
 *    计时是全页唯一的计时：只读消息 metadata 的 startedAt / finishedAt（context.tsx 的 turnTiming），切会话、重挂载不归零。
 * 2. 步骤（展开后）：左边一条 1px 中性竖线，15px 线性图标垫着页面底色把线截开；一行一个动作：
 *    一句话 · 命中数，右侧 120×10 范围条 + 用时（≥1 秒才写）。范围条只在这条回答画了时间带（AI 写的 timeline-v1 块）时出现，
 *    和时间带共用一条压缩轴（这一步查的时间段、看过的帧，被正文引用的帧用珊瑚色），而且这一行至少有一段落在带的范围里（fix2 R28）。
 *    分组规则在 toolPresenter.ts 的 buildTurnModel：截图文字整轮一行（下面三列关键词表），细读整轮一行（下面 64×36 缩略图，
 *    引用的带珊瑚钉），翻页合成一行，update_todos 一行「定了 N 步计划」+ 编号列表，失败并进后面同名成功的那一行
 *    （琥珀色重试图标 +「参数不对，已重试」），推理和说明直接摊开（空心圆点，13px 次级色），不打断合并。
 *    有东西可看的工具行（完成的、失败的调用：rowHasContext）整条头部是一个开关（aria-expanded、旋转箭头）：点开就在这一行下面
 *    就地展开「这一步交给 AI 的内容」——S05 的三线表（RowTable.tsx 按工具选列，StepTable.tsx 画表：排序、视图、10 行上限、
 *    点开一行看重点步骤 / 命中裁切 / 截图）；没有灰底板，首列和步骤文字对齐；S05 没设计的工具（生成图、技能、子代理、外部 MCP）
 *    RowTable 里退回旧的 RowContext 面板。表的排序、视图、显示全部、展开的行按行记在 ToolRow 里，收起再展开还在。
 *    这一行展开后，头部下面的关键词表、64×36 缩略图条、「已重试」小注、没恢复的失败那句不再画（表里都有，失败说明进 caption）。
 *    再点收起；可以同时开几行，流式中不会被收起。
 *    计划、改 MCP 设置、还在跑 / 等确认的调用不是开关。不列「理解问题」，current_time 也不成步。
 *    右栏「模型上下文」里的「在过程里看 ›」（processReveal.ts，按 toolCallId 定位）：展开列表、展开包含这次调用的那一行，
 *    滚进视口，那一行闪 600ms（中性底）；焦点要是跟着关掉的覆盖式右栏丢了，放到那一行的开关上。
 *    默认收起、用户点开才开（fix2 §4：运行中不替用户展开，最新一整句推理在活标题下 TurnLiveReason）；
 *    例外只有等你确认（要用户动作）和本机 CLI「工具没能启动」（那一行是这一轮唯一的内容）。用户手动开合过的以用户为准，正文开始也不收。
 * 3. 推理：有文字就直接摊在那一步里，超过 4 行先折起。不给原始调用、调用日志这类调试入口。
 *
 * 导出：TurnProcess（无 props，读当前消息）、GeneratedImagesFromParts（契约）、ProcessControl / ProcessControlContext
 * （AiAssistantMessage 给 ref：toggle = 焦点在回答上时按 Space 开合过程；open = 来源说明行打开步骤列表）。纯逻辑在 toolPresenter.ts / liveText.ts（有单测）。
 */
import {
  createContext,
  useCallback,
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
  ChevronDown,
  ChevronRight,
  CircleStop,
  CircleX,
  Clock,
  FileText,
  Image as ImageIcon,
  Images,
  Info,
  Layers,
  List,
  PanelRight,
  Plug,
  Puzzle,
  RotateCw,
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
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { currentLang, t, tf, useT } from "../../i18n";
import { turnTimingOf, useAiPageOptional, useStoreSelector, type AiPageValue } from "./context";
import type { ChatMessageMeta } from "./types";
import { processStore } from "./MessageCards";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { fmtWhen } from "./SourcesPanel";
import { citedIds, useFrameStatuses } from "./useEvidence";
import { useStripMounted, useTurnStrip } from "./useTurnStrip";
import { RangeBar } from "./RangeBar";
import type { TimeAxis } from "./timeAxis";
import { turnStartOf, type TimeRange } from "./turnTimeline";
import { LiveTitleView, ScanGlyph, useEscToStop, useTurnLivePublisher } from "./LiveTitle";
import { lastSentence, liveLineOf } from "./liveText";
import { RowTable } from "./RowTable";
import { turnSegTitles, type TurnSegTitles } from "./stepModel";
import type { StepTableState } from "./stepTableTypes";
import { clearProcessReveal, rowForToolCall, useProcessRevealConsumer, useProcessRevealRequest } from "./processReveal";
import {
  autoExpanded,
  buildTurnModel,
  fmtCount,
  formatDuration,
  formatTook,
  isToolPart,
  retryText,
  rowHasContext,
  summarizeTurn,
  turnElapsed,
  type McpNameResolver,
  type NoteItem,
  type ProcessItem,
  type ProcessRow,
  type ReasoningStep,
  type StepStatus,
  type SubagentRow,
  type ToolKind,
  type TurnModel,
} from "./toolPresenter";
import "./process.css";

/* =====================================================================
   生成图（契约：GeneratedImagesFromParts({ parts, active, onPreview })）
   ===================================================================== */

/** 这几次 generate_image 的成图（有 path 的）和还在不在生成 */
function generatedOf(parts: any[], active: boolean): { images: any[]; generating: boolean } {
  const images = parts
    .filter((part) => part?.type === "tool-generate_image")
    .flatMap((part) => (Array.isArray(part.output?.images) ? part.output.images : []))
    .filter((image: any) => typeof image?.path === "string");
  const generating = active && parts.some((part) => part?.type === "tool-generate_image" && part.state !== "output-available" && part.state !== "output-error");
  return { images, generating };
}

/** 生成图：成图是可点的正方形缩略图（点开看大图）；还在生成时是同尺寸的图框 + 转圈 + 状态文字。active = 这一步还在跑 */
export function GeneratedImagesFromParts({ parts, active, onPreview }: { parts: any[]; active: boolean; onPreview: (path: string) => void }) {
  useT();
  const { images, generating } = generatedOf(parts, active);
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

const reducedMotion = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 「在过程里看 ›」那一行闪多久 */
export const REVEAL_FLASH_MS = 600;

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
 * 这次会话里第一次看到运行中工具的时刻和它结束的时刻（运行中的那一行行尾走秒；工具结束后用它自己量的 duration_ms）。
 * 只是显示用的缓存：写入是幂等的（只补空着的字段）。旁白（推理）行不写用时
 */
const seenAt = new Map<string, { start: number; end?: number }>();
const SEEN_MAX = 4000;
function observe(key: string, active: boolean, now: number): void {
  const record = seenAt.get(key);
  if (!record) {
    if (!active) return;
    seenAt.set(key, { start: now });
    if (seenAt.size > SEEN_MAX) seenAt.delete(seenAt.keys().next().value as string);
  } else if (!active && record.end == null) {
    record.end = now;
  }
}
const seenElapsed = (key: string, now: number): number | null => {
  const record = seenAt.get(key);
  if (!record) return null;
  return record.end != null ? record.end - record.start : now - record.start;
};

/* =====================================================================
   过程控制（AiAssistantMessage 给 ref，TurnProcess 把动作放进去）：
   toggle = 焦点在回答上时 Space 开合过程；open = 来源说明行的「用时 …」链接打开步骤列表（D03 §2.12）
   ===================================================================== */

export type ProcessControl = { toggle(): void; open(): void };
export const ProcessControlContext = createContext<MutableRefObject<ProcessControl | null> | null>(null);

/* =====================================================================
   小部件
   ===================================================================== */

/** 每类工具一个 15px 线性图标（完成的行用它；状态图标替换掉它） */
const KIND_ICON: Record<ToolKind | "plan", LucideIcon> = {
  segSearch: Layers,
  segOpen: PanelRight,
  ocr: TextSearch,
  meta: ImageIcon,
  images: Images,
  frameText: FileText,
  plan: List,
  generate: WandSparkles,
  skill: Puzzle,
  mcp: Plug,
  mcpAdmin: Plug,
  mcpConfig: Settings2,
  subagents: Users,
  usage: Timer,
  todos: List,
  // current_time 不成步（只为类型完整）
  time: Clock,
  other: Wrench,
};

const ICON = 15;

/** 没有打开的行 */
const NO_KEYS: ReadonlySet<string> = new Set();

/** 这一行开着：这一行的 key 或它里面哪次调用的 key 被打开过（桶在流式中重新合并后 row.key 会变；导出给单测） */
export const rowOpen = (row: ProcessRow, keys: ReadonlySet<string>): boolean =>
  keys.size > 0 && (keys.has(row.key) || row.members.some((step) => keys.has(step.key)));

/** 行首图标：运行中扫描字形、没恢复的失败三角、拒绝、停止、等确认的小点；完成的用种类图标 */
const RowIcon: FC<{ status: StepStatus; kind: ToolKind | "plan" }> = ({ status, kind }) => {
  switch (status) {
    case "running":
      return <ScanGlyph />;
    case "error":
      return <TriangleAlert size={ICON} className="aip-ic-warn" aria-hidden />;
    case "waiting":
      return <span className="aip-dot" aria-hidden />;
    case "denied":
      return <CircleX size={ICON} aria-hidden />;
    case "stopped":
      return <CircleStop size={ICON} aria-hidden />;
    default: {
      const Icon = KIND_ICON[kind];
      return <Icon size={ICON} aria-hidden />;
    }
  }
};

/** 步骤用时：只写 ≥ 1 秒的（不到 1 秒的不写，也不写「<1 秒」） */
const stepTime = (ms: number | null | undefined) => (ms != null && ms >= 1000 ? formatDuration(ms) : "");

const SubagentList: FC<{ rows: SubagentRow[] }> = ({ rows }) => (
  <ul className="aip-sub">
    {rows.map((row) => (
      <li key={row.key} className="aip-sub-row" data-status={row.status}>
        <span className="aip-sub-ic">
          <RowIcon status={row.status} kind="subagents" />
        </span>
        <span className="aip-sub-name">{row.name}</span>
        {stepTime(row.durationMs) && <span className="aip-dur">{stepTime(row.durationMs)}</span>}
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
  /** 正文引用的帧（范围条刻度、缩略图的珊瑚钉） */
  cited: ReadonlySet<number>;
  /** 时间带的轴（和 AI 放的时间带共用）；null = 这条回答没有时间带，不画范围条 */
  axis: TimeAxis | null;
  /** 工具结果里没有时刻的帧再查证据缓存 */
  timeOf(id: number): number | null;
  onPreview(path: string): void;
  /** 这一轮开始的时刻（labelNow）：表里「范围」没写结束的调用算到这里 */
  startedAt: number | null;
  /** 这一轮里每段动态的标题 / 起止（看动态截图、按画面内容找的「所属动态」用） */
  segTitles: TurnSegTitles;
};

/** 截图文字整轮聚合那一行的关键词表：关键词 | ×次数（只有多次才写）| 命中数（右对齐、等宽）；0 处的整格变淡 */
const QueryGrid: FC<{ queries: NonNullable<ProcessRow["queries"]> }> = ({ queries }) => (
  <div className="aip-qgrid">
    {queries.map((query, index) => (
      <span key={index} className={`aip-qi${query.hits === 0 ? " is-zero" : ""}`}>
        <span className="aip-q">{query.q}</span>
        {query.calls > 1 && <span className="aip-qx">{`×${query.calls}`}</span>}
        <span className="aip-qn">{fmtCount(query.hits)}</span>
      </span>
    ))}
  </div>
);

/**
 * 细读 / 查看截图那一行的 64×36 缩略图：只放守卫放行的帧（确认中放同尺寸的占位，排除 / 删掉的不放）；
 * 被正文引用的左上角一根珊瑚钉；点开查看器（这一行的帧）。读屏和悬停提示只写「截图 时刻 · 应用」
 */
const RowThumbs: FC<{ ids: readonly number[]; page: AiPageValue; cited: ReadonlySet<number> }> = ({ ids, page, cited }) => {
  useT();
  const statusOf = useFrameStatuses(ids, page.evidence);
  const gated = ids.flatMap((id) => {
    const status = statusOf(id);
    if (status === "hidden" || status === "deleted") return [];
    return [{ id, frame: status === "ok" ? page.evidence.getFrame(id) : undefined }];
  });
  if (gated.length === 0) return null;
  const list = gated.flatMap((entry) => (entry.frame ? [entry.frame] : []));
  return (
    <div className="aip-thumbs">
      {gated.map(({ id, frame }) => {
        if (!frame) return <span key={id} className="aip-thumb is-pending" aria-hidden />;
        const time = fmtWhen(frame.capturedAt);
        // 没有应用 id 的帧不写「未知」（F34）
        const label = frame.appId ? tf("截图 {time} · {app}", { time, app: page.appName(frame.appId) }) : tf("截图 {time}", { time });
        return (
          <button
            key={id}
            type="button"
            className={`aip-thumb${cited.has(id) ? " is-cited" : ""}`}
            aria-label={label}
            title={label}
            onClick={() => page.nav.openViewer(frame, list)}
          >
            <FrameThumbnail frame={frame} maxDim={256} className="ai-shot" />
          </button>
        );
      })}
    </div>
  );
};

/**
 * 范围条画不画（fix2 R28）：这一行查的时间段 / 帧刻度至少有一个落在时间带的范围里（和 RangeBar 里每段画不画同一个判断）；
 * 全在范围外时只剩一条空轨，没有信息量
 */
export function barVisible(window: TimeRange, ranges: readonly TimeRange[], ticks: readonly { at: number }[]): boolean {
  const { start: w0, end: w1 } = window;
  return (
    ranges.some((range) => range.end > w0 && range.start < w1 && range.end > range.start) ||
    ticks.some((tick) => Number.isFinite(tick.at) && tick.at >= w0 && tick.at <= w1)
  );
}

/**
 * 一行（一个桶）：头部 = 图标 | 一句话 · 命中数 | 范围条 + 用时；头部下面：重试句、没恢复的失败那句人话、计划、关键词表、缩略图、子代理、生成图。
 * 有东西可看的行（rowHasContext）整条头部是开关（按钮里不能套按钮：缩略图、生成图、关键词表在头部下面），
 * 点开在这一行下面就地展开这一行交给 AI 的内容（RowTable：S05 的三线表）；没有内容的行头部是静态的一条。
 * 展开时头部下面的重试句、失败那句、关键词表、缩略图条不画（表已经包含它们；计划、子代理、生成图照旧）。
 * 表的状态（视图、排序、显示全部、展开的行）记在这里：收起再展开还在；ToolRow 按 item.key 挂，流式中不换人。
 * open / onToggle 由 TurnProcess 给（开着的行按 row.key 记，流式中稳定）；不给 onToggle 时（单测）整行静态
 */
export const ToolRow: FC<{ row: ProcessRow; env: RowEnv; open?: boolean; onToggle?(): void; flash?: boolean }> = ({
  row,
  env,
  open = false,
  onToggle,
  flash = false,
}) => {
  useT();
  const ctxId = useId();
  const [tableState, setTableState] = useState<StepTableState | undefined>(undefined);
  const live = row.status === "running";
  const runningMember = live ? row.members.find((step) => step.status === "running") : undefined;
  const elapsed = live
    ? (row.members.reduce((total, step) => total + (step.status === "done" ? (step.durationMs ?? 0) : 0), 0) +
      (runningMember ? (seenElapsed(runningMember.key, env.now) ?? 0) : 0))
    : row.durationMs;
  const time = stepTime(elapsed);
  const ticks = row.ticks.flatMap((tick) => {
    const at = tick.at ?? env.timeOf(tick.id);
    return at != null && Number.isFinite(at) ? [{ at, cited: env.cited.has(tick.id) }] : [];
  });
  const bar = env.axis && barVisible(env.axis.window, row.ranges, ticks) ? <RangeBar axis={env.axis} ranges={row.ranges} ticks={ticks} /> : null;
  const subagents = row.kind === "subagents" ? (row.members[0]?.subagents ?? []) : [];
  const genParts = row.kind === "generate" ? row.members.map((step) => step.part) : [];
  const gen = row.kind === "generate" ? generatedOf(genParts, live) : null;
  const given = !!onToggle && env.page != null && rowHasContext(row);
  const expanded = given && open;

  const head = (
    <>
      <span className="aip-step-ic">
        <RowIcon status={row.status} kind={row.kind} />
      </span>
      <span className="aip-step-head">
        <span className="aip-step-label">{live ? row.running : row.label}</span>
        {row.detail && (
          <span className="aip-step-detail">
            <span className="aip-d" aria-hidden>
              ·
            </span>
            {row.detail}
          </span>
        )}
        {given && <ChevronRight size={14} className="aip-step-chev" aria-hidden />}
      </span>
      <span className="aip-step-end">
        {bar}
        <span className="aip-dur">{time}</span>
      </span>
    </>
  );
  // 展开后表里都有的（重试的原话在 caption 的「已重试」里、失败那句在「结果」格、关键词表 = 按词视图、缩略图 = 表里的行）不再画
  const sub: ReactNode[] = [
    !expanded && row.retry && (
      <div key="retry" className="aip-retry-note">
        <RotateCw size={12} aria-hidden />
        {retryText(row.retry)}
      </div>
    ),
    !expanded && row.status === "error" && row.error && (
      <div key="error" className="aip-step-ds is-error">
        {row.error}
      </div>
    ),
    row.planItems && row.planItems.length > 0 && (
      <ol key="plan" className="aip-plan">
        {row.planItems.map((text, index) => (
          <li key={index}>{text}</li>
        ))}
      </ol>
    ),
    !expanded && row.queries && row.queries.length > 0 && <QueryGrid key="queries" queries={row.queries} />,
    !expanded && row.frameIds && row.frameIds.length > 0 && env.page && <RowThumbs key="thumbs" ids={row.frameIds} page={env.page} cited={env.cited} />,
    subagents.length > 0 && <SubagentList key="subagents" rows={subagents} />,
    gen && (gen.images.length > 0 || gen.generating) && <GeneratedImagesFromParts key="gen" parts={genParts} active={live} onPreview={env.onPreview} />,
  ].filter(Boolean);

  return (
    <div className="aip-step aip-tool" data-kind={row.kind} data-status={row.status} data-open={expanded || undefined} data-flash={flash || undefined}>
      {given ? (
        <button
          type="button"
          className="aip-step-tog"
          aria-expanded={expanded}
          aria-controls={expanded ? ctxId : undefined}
          title={expanded ? undefined : t("查看这次交给 AI 的内容")}
          onClick={onToggle}
        >
          {head}
        </button>
      ) : (
        <div className="aip-step-tog is-static">{head}</div>
      )}
      {sub.length > 0 && <div className="aip-step-sub">{sub}</div>}
      {expanded && env.page && (
        <div className="aip-step-ctx" id={ctxId} role="group" aria-label={t("交给 AI 的内容")}>
          <RowTable
            row={row}
            page={env.page}
            turnId={env.messageId}
            startedAt={env.startedAt}
            segTitles={env.segTitles}
            state={tableState}
            onStateChange={setTableState}
          />
        </div>
      )}
    </div>
  );
};

/**
 * 旁白（推理、工具之间的说明）：13px 次要色，前面一个空心小圆点（推理还在流式输出时换扫描字形），不写用时。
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
        {running ? <ScanGlyph /> : <span className="aip-narr-dot" />}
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
      <span className="aip-step-ic" aria-hidden>
        <span className="aip-narr-dot" />
      </span>
      <div className="aip-note-text" ref={ref}>
        {note.text}
      </div>
      {toggle}
    </div>
  );
};

const ItemRow: FC<{ item: ProcessItem; env: RowEnv; open: boolean; flash: boolean; onToggleRow(row: ProcessRow): void }> = ({
  item,
  env,
  open,
  flash,
  onToggleRow,
}) => {
  switch (item.type) {
    case "row":
      return <ToolRow row={item} env={env} open={open} flash={flash} onToggle={() => onToggleRow(item)} />;
    case "reasoning":
      return <ReasoningRow step={item} env={env} />;
    default:
      return <NoteRow note={item} />;
  }
};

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
 * 第一层的一句话。完成只写用时（「用时 3 分 11 秒」；没有计时的老消息「已完成」），停止「已停止 · 12 秒」（没有计时「已停止」），
 * 出错「未完成」；运行中是活标题的那一句（liveLineOf）。timed = 文字里带了时间。用时至少按 1 秒写：不会出现「0 秒」「<1 秒」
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
  const took = state.elapsedMs != null ? formatTook(state.elapsedMs) : "";
  if (state.waiting) {
    return {
      kind: "waiting",
      text: current?.type === "row" && current.status === "waiting" ? `${t("等你确认")} · ${current.label}` : t("等你确认"),
      timed: false,
    };
  }
  if (state.running) return { kind: "running", text: liveLineOf(model, { hasParts: state.hasParts }).text, timed: false };
  if (state.errored) return { kind: "error", text: t("未完成"), timed: false };
  if (state.stopped) return took ? { kind: "stopped", text: tf("已停止 · {d}", { d: took }), timed: true } : { kind: "stopped", text: t("已停止"), timed: false };
  if (state.cliFallback === "off") return { kind: "off", text: t("工具没能启动，这一轮没有回答"), timed: false };
  if (state.cliFallback === "legacy") return { kind: "done", text: t("只用了按关键词找到的截图文字"), timed: false };
  return took ? { kind: "done", text: tf("用时 {d}", { d: took }), timed: true } : { kind: "done", text: t("已完成"), timed: false };
}

/**
 * 第一层（不在跑的时候）：「用时 3 分 11 秒 ›」「已停止 · 12 秒 ›」「未完成 ›」——没有图标，末尾 14px 箭头（展开时朝下）；
 * 等你确认：小圆点 +「等你确认 · 标签」（主色，隐私遮挡按 data-live 认）；工具没能启动：提醒图标 + 原因在列表里 +「重试 ›」。
 * 纯展示，导出给单测
 */
export const ProcessLineView: FC<{
  kind: LineKind;
  text: string;
  expanded: boolean;
  /** 有步骤可开合（没有时是静态的一行） */
  toggleable: boolean;
  title: string;
  controlsId?: string;
  onToggle(): void;
  onRetry?(): void;
}> = ({ kind, text, expanded, toggleable, title, controlsId, onToggle, onRetry }) => {
  useT();
  const waiting = kind === "waiting";
  const inner = (
    <>
      {waiting && (
        <span className="aip-line-ic">
          <span className="aip-dot" aria-hidden />
        </span>
      )}
      {kind === "off" && (
        // 工具没能启动：提醒图标（文字不变色：说的是工具这一环，不是出错的回答）
        <span className="aip-line-ic" data-kind="error">
          <TriangleAlert size={ICON} aria-hidden />
        </span>
      )}
      <span className="aip-line-text">{text}</span>
    </>
  );
  return (
    <div className="aip-line-wrap" role="status" aria-live="polite">
      {toggleable ? (
        <button
          type="button"
          className="aip-line"
          data-live={waiting || undefined}
          aria-expanded={expanded}
          aria-controls={expanded ? controlsId : undefined}
          title={title}
          onClick={onToggle}
        >
          {inner}
          {expanded ? <ChevronDown size={14} className="aip-line-chev" aria-hidden /> : <ChevronRight size={14} className="aip-line-chev" aria-hidden />}
        </button>
      ) : (
        <div className="aip-line is-static" data-live={waiting || undefined}>
          {inner}
        </div>
      )}
      {onRetry && (
        <button type="button" className="aip-textbtn" onClick={onRetry}>
          {t("重试 ›")}
        </button>
      )}
    </div>
  );
};

/** 工具没能启动的原因：一行，中性图标 */
const CliReasonRow: FC<{ text: string }> = ({ text }) => (
  <div className="aip-step aip-cli-reason" data-status="done">
    <span className="aip-step-ic">
      <Info size={ICON} aria-hidden />
    </span>
    <div className="aip-step-main">
      <div className="aip-step-label is-wrap">{text}</div>
    </div>
  </div>
);

export const TurnProcess: FC = () => {
  useT();
  const lang = currentLang();
  const page = useAiPageOptional();
  const control = useContext(ProcessControlContext);
  const strip = useTurnStrip();
  const message = useAuiState((s) => s.message);
  const messageId = String(message.id);
  const stripMounted = useStripMounted(messageId);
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

  /* ---------- 计时：只读 startedAt / finishedAt ----------
     审批之后接着跑的那一段续在同一条 assistant 消息上：Ai.tsx 的 transport 沿用那条消息原来的 startedAt，用时覆盖整轮。 */
  const pendingSince = useStoreSelector(processStore, (s) => s.pendingSince);
  const previewImage = useStoreSelector(processStore, (s) => s.previewImage);
  const first = originals[0];
  const last = originals[originals.length - 1];
  // 和来源说明行的「用时」同一个口径（turnTimingOf：第一条的 startedAt 和最后一条的计时取早的）
  const timing = turnTimingOf(originals, { running, pendingSince });
  // 行文案认「本周 / 上周」的「现在」：这一轮开始的时刻（和时间带同一个口径；重开历史时不变）
  const labelNow = turnStartOf(originals, running ? pendingSince : null);
  const model = useMemo(
    () => buildTurnModel(rawParts, { running, mcpName, keyPrefix: messageId, startedAt: labelNow }),
    // lang：一句话是按界面语言生成的
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawParts, running, mcpName, messageId, labelNow, lang],
  );
  const now = useNow(running);
  const elapsed = turnElapsed(timing, now);

  // 运行中工具第一次出现、结束的时刻（显示用的缓存，幂等；旁白行不写用时）
  const observedAt = Date.now();
  for (const item of model.items) if (item.type === "row") for (const step of item.members) observe(step.key, step.status === "running", observedAt);

  /* ---------- 本机 CLI 模型：CLI 模型和 API 模型走同一套工具；只有工具没能启动的那一轮（或桥接之前的旧消息）写兜底说明 ---------- */
  const meta = (last?.metadata ?? first?.metadata) as ChatMessageMeta | undefined;
  const stopped = stoppedOf(status, last?.metadata as ChatMessageMeta | undefined, { running, waiting, errored });
  const providerType = String(last?.metadata?.providerType ?? first?.metadata?.providerType ?? "");
  const cliFallback = cliFallbackOf(meta, { providerType, hasToolParts: rawParts.some(isToolPart), running: running || waiting });
  const cliReason = cliFallback === "off" ? cliReasonText(meta, providerType) : null;
  const aui = useAui();
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const isLast = !!message.isLast;
  const canRetry = canRetryCliTurn(cliFallback, { isLast, threadRunning });

  /* ---------- 停止：和输入框的停止键同一条路；停止键会被卸掉，焦点放回输入框（别掉到 body） ---------- */
  const canStop = running && isLast;
  const stop = useCallback(() => {
    aui.thread().cancelRun();
    page?.composer.focus();
  }, [aui, page]);
  useEscToStop(canStop, stop);

  /* ---------- 开合 ----------
     默认收起、用户点开才开（fix2 §4）：运行中出现工具行不展开，正文开始也不收（用户开过的以用户为准）。
     例外：等你确认（要用户动作）；工具没能启动的那一轮没有正文，原因那一行默认就露出来 */
  const hasList = model.items.length > 0 || cliReason != null;
  // 用户开合过的状态按这条回答记（和 openRows 一样）：组件按下标复用到另一条回答（载入更早的消息、重答）时当作没动过
  const [userOpenState, setUserOpenState] = useState<{ turnId: string; value: boolean | null }>(() => ({ turnId: messageId, value: null }));
  const userOpen = userOpenState.turnId === messageId ? userOpenState.value : null;
  const setUserOpen = (next: boolean | ((prev: boolean | null) => boolean | null)) =>
    setUserOpenState((prev) => {
      const current = prev.turnId === messageId ? prev.value : null;
      return { turnId: messageId, value: typeof next === "function" ? next(current) : next };
    });
  const open = hasList && (userOpen ?? (cliReason != null || autoExpanded({ waiting })));
  const toggle = () => {
    if (hasList) setUserOpen(!open);
  };
  const openList = () => {
    if (hasList) setUserOpen(true);
  };
  useLayoutEffect(() => {
    if (!control) return;
    const handle: ProcessControl = { toggle, open: openList };
    control.current = handle;
    return () => {
      if (control.current === handle) control.current = null;
    };
  });
  // 展开列表时范围条要用时间带的轴：让时间带模型去取覆盖数据（幂等；这条回答没有时间带时轴一直是 null）
  useEffect(() => {
    if (open) strip?.activate();
  }, [open, strip]);

  /* ---------- 每一行「交给 AI 的内容」的开合：按这一行里每次调用的 key 记，组件按下标复用到另一条回答时当作都收着 ----------
     流式中桶会重新合并（第 3 次同名调用把前两行并成一行、失败的调用并进后来成功的那一桶），合并后的 row.key 是第一次调用的 key：
     只要这一行里有哪次调用被打开过，这一行就开着，用户开着的不因为合并被收起来 */
  const [openRows, setOpenRows] = useState<{ turnId: string; keys: ReadonlySet<string> }>(() => ({ turnId: messageId, keys: NO_KEYS }));
  const openKeys = openRows.turnId === messageId ? openRows.keys : NO_KEYS;
  const toggleRow = (row: ProcessRow) => {
    setOpenRows((prev) => {
      const keys = new Set(prev.turnId === messageId ? prev.keys : NO_KEYS);
      const members = row.members.map((step) => step.key);
      if (rowOpen(row, keys)) for (const key of [row.key, ...members]) keys.delete(key);
      else for (const key of [row.key, ...members]) keys.add(key);
      return { turnId: messageId, keys };
    });
    // 打开某一行 = 用户在看列表：算作手动打开过，之后等确认结束也不收起
    setUserOpen((value) => value ?? true);
  };

  /* ---------- 「在过程里看 ›」（右栏「模型上下文」里点的，processReveal.ts）：按 toolCallId 找那一行 →
     展开列表、展开那一行（和用户点开同一个 openRows）→ 滚进视口 → 闪 600ms。找不到那一行也清掉请求，什么都不做 ---------- */
  useProcessRevealConsumer(messageId);
  const revealRequest = useProcessRevealRequest(messageId);
  const [flash, setFlash] = useState<{ toolCallId: string; seq: number } | null>(null);
  useEffect(() => {
    if (!revealRequest) return;
    const row = rowForToolCall(model.items, revealRequest.toolCallId);
    clearProcessReveal(revealRequest.seq);
    if (!row) return;
    setUserOpen(true);
    if (rowHasContext(row)) {
      setOpenRows((prev) => {
        const keys = new Set(prev.turnId === messageId ? prev.keys : NO_KEYS);
        for (const key of [row.key, ...row.members.map((step) => step.key)]) keys.add(key);
        return { turnId: messageId, keys };
      });
    }
    setFlash({ toolCallId: revealRequest.toolCallId, seq: revealRequest.seq });
    // 只在新请求来时处理（model 在流式中一直变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRequest]);
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = flash ? (rowForToolCall(model.items, flash.toolCallId)?.key ?? null) : null;
  // 滚动时（两帧之后）按最新的列表找那一行：.aip-steps 的子元素和 model.items 一一对应（前面可能多一行 CLI 的原因）
  const latestItems = useRef({ items: model.items, offset: 0 });
  latestItems.current = { items: model.items, offset: cliReason != null ? 1 : 0 };
  useEffect(() => {
    if (!flash) return;
    const find = (): HTMLElement | undefined => {
      const { items, offset } = latestItems.current;
      const row = rowForToolCall(items, flash.toolCallId);
      const steps = rootRef.current?.querySelector<HTMLElement>(".aip-steps");
      if (!row || !steps) return undefined;
      return steps.children[items.indexOf(row) + offset] as HTMLElement | undefined;
    };
    // 等两帧再滚：列表刚展开、内容变高时 assistant-ui 的视口会先「贴着底部」滚一次（同 TurnAnchor 的 revealLater）
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0);
    raf(() =>
      raf(() => {
        const el = find();
        // 展开后的行常常比半屏还高（一页页的动态、截图文字）：这时把那一行的开头（开关，正在闪的那一块）放到视口上方，
        // 内容接在下面；居中整行会把开头滚出视口，闪也看不见。矮的行照旧居中
        const vh = typeof window !== "undefined" ? window.innerHeight || 0 : 0;
        const tall = !!el && vh > 0 && el.getBoundingClientRect().height > vh * 0.5;
        const head = tall ? (el.querySelector<HTMLElement>("button.aip-step-tog") ?? el) : el;
        head?.scrollIntoView?.({ block: tall ? "start" : "center", behavior: reducedMotion() ? "instant" : "smooth" });
        // 覆盖式右栏关掉了、焦点掉到了 body 上：放到那一行的开关上（键盘用户接着从这里走）
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (el && (!active || active === document.body)) el.querySelector<HTMLElement>("button.aip-step-tog")?.focus({ preventScroll: true });
      }),
    );
    const timer = setTimeout(() => setFlash((current) => (current?.seq === flash.seq ? null : current)), REVEAL_FLASH_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flash]);

  /* ---------- 带下那一行（TurnLiveReason）：列表收起、运行中、正文还没开始时的最新一整句推理 ---------- */
  let latestReasoning: ReasoningStep | null = null;
  for (const item of model.items) if (item.type === "reasoning") latestReasoning = item;
  const reasoningText = running && !model.answerStarted ? (latestReasoning?.text ?? "") : "";
  const sentence = useMemo(() => (reasoningText ? lastSentence(reasoningText, lang) : null), [reasoningText, lang]);
  useTurnLivePublisher(messageId, { open, sentence });

  /* ---------- 行里要用的 ---------- */
  const listId = useId();
  // 这一轮里每段动态的标题（表里「所属动态」用；摘要没发的不取标题）
  const segTitles = useMemo(() => turnSegTitles(rawParts), [rawParts]);
  const onPreview = (path: string) => previewImage?.(path);
  const cited = useMemo(() => new Set(citedIds(model.answerText).frames), [model.answerText]);
  const timeOf = (id: number) => page?.evidence.getFrame(id)?.capturedAt ?? null;
  // 范围条和时间带共用一条轴：只在时间带真的画在正文里时画（stripMountStore），不画在看不见的轴上
  const env: RowEnv = {
    page,
    now,
    running,
    messageId,
    cited,
    axis: stripMounted ? (strip?.axis ?? null) : null,
    timeOf,
    onPreview,
    startedAt: labelNow,
    segTitles,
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

  let head: ReactNode;
  if (line.kind === "running") {
    const live = liveLineOf(model, { hasParts, timeOf });
    head = (
      <LiveTitleView
        text={live.text}
        meta={live.meta}
        elapsed={elapsed != null ? formatDuration(elapsed) : ""}
        onStop={canStop ? stop : undefined}
        expanded={open}
        onToggle={toggle}
        controlsId={listId}
        toggleable={hasList}
      />
    );
  } else {
    // 收起时的悬停提示带上同类计数的摘要（过程行本身只写用时）
    const lineTitle = open
      ? t("收起步骤")
      : line.kind === "done" && model.tools.length > 0
        ? tf("展开每一步（{summary}）", { summary: summarizeTurn(model) })
        : t("展开每一步");
    head = (
      <ProcessLineView
        kind={line.kind}
        text={line.text}
        expanded={open}
        toggleable={hasList}
        title={lineTitle}
        controlsId={listId}
        onToggle={toggle}
        onRetry={canRetry ? () => aui.message().reload() : undefined}
      />
    );
  }

  return (
    <div className="aip-process" data-kind={line.kind} ref={rootRef}>
      {head}

      {open && (
        <div className="aip-steps" id={listId}>
          {cliReason != null && <CliReasonRow text={cliReason} />}
          {model.items.map((item) => (
            <ItemRow
              key={item.key}
              item={item}
              env={env}
              open={item.type === "row" && rowOpen(item, openKeys)}
              flash={item.type === "row" && item.key === flashKey}
              onToggleRow={toggleRow}
            />
          ))}
        </div>
      )}

      {/* 收起时生成图不能跟着藏起来：放在一句话下面（展开时在 generate_image 那一行里） */}
      {!open && model.generated.length > 0 && <GeneratedImagesFromParts parts={model.generated} active={running} onPreview={onPreview} />}
    </div>
  );
};
