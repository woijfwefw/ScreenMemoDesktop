/**
 * M4 Answer：回答正文（规格 §5.4，替换旧的 TextWithEvidence）。
 * - 整段只跑一次 ReactMarkdown（remark-gfm / math / rehype-katex 照旧），引用协议由 remarkEvidence 变成行内节点，
 *   时间开头的列表由 remarkTimeList 变成时间槽 + 动态引用，列表、表格、引用块都不会被切断（规格 §15 #19、#21）。
 * - 裸 #123 不再当成截图（§15 #18）；代码块里的标记不解析。
 * - ```chart-v1：成品图表（含 app-share）；围栏还没闭合（流式中）显示同尺寸骨架，不露出原始 JSON（§15 #22）；
 *   闭合了但 JSON 不对时退回普通代码块。
 * - ```timeline-v1：AI 放的时间带（TimelineBlock；fix2 §2）——只在正文、这条回答第一个块上画，围栏没闭合时同尺寸骨架；
 *   来源展开时落在它那里。界面不再自己在回答上方摆时间带。
 * - ```followups-v1（跟进建议）不显示：交给 FollowUps。
 * - 流式中结尾那一行如果是还没写完的围栏开头（任何语言）先不显示，免得闪一下名字叫「time」「cha」的代码块。
 * - Markdown 结果按文字 memo：流式时只有这条回答重新解析；chip 等从 AnswerTurnContext 取这一轮的证据。
 * - GFM 脚注那一节的标题只给读屏、文字走 t()（markdownOptions.ts）。
 * - D03：[frame:…] 是时刻 chip、[seg:…] 是动态 chip（TimeChip.tsx）；时间开头的列表排成议程（remarkTimeList → rehypeAgenda →
 *   AgendaItem / AgendaTime）；裸时间（remarkBareTimes → <sm-when> → BareTime）只在这条回答画了时间带、落在带的范围里时
 *   点状下划线（linkWindow，fix2 R10）；含引用的句子可被高亮（remarkSentences → span.aim-sent）。
 * - 正文（figures）：只在 AI 单独写成一行的引用处出焦点裁切图（remarkFigures → <sm-figs data-anchors> → AnswerFigures；
 *   fix2 R1 / R2：不再在表格后自动出图、也不兜底）；推理、压缩摘要里只有 chip。
 * - 表格：rehypeTableCols 认出数字列 / 时间列 / 证据列并插 <colgroup> 稳定列宽；三线表；表格行把时间列的日期交给同行的 chip
 *   （TableRow），首列是纯日期时追加星期（TableCell）；只防极端输出：超过 100 行才折起（fix2 R7）。
 *
 * 导出契约：
 * - AnswerText：AiAssistantMessage 的正文（无 props，读当前 text part；figures 开）
 * - AnswerMarkdown({ text, messageId, running?, figures? })：推理正文、摘要等复用（figures 默认关）
 * - AI_MARKDOWN_COMPONENTS：代码块渲染（CodeBlock.tsx；围栏语言 → 着色语言见 codeHighlight.ts 的 toCodeLanguage）
 */
import { useMemo, useState, type FC, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { useMessagePartText } from "@assistant-ui/react";
import { currentLang, tf, useT } from "../../i18n";
import { Chart, ChartSkeleton, parseChart, sniffChartType } from "../../ai/render";
import { useAiPage } from "./context";
import { APP_TAG, EVIDENCE_TAG, SEG_TAG, WEB_TAG, remarkEvidence, remarkFenceState } from "./remarkEvidence";
import { TIME_TAG, remarkTimeList } from "./remarkTimeList";
import { WHEN_TAG, remarkBareTimes } from "./remarkBareTimes";
import { remarkSentences } from "./remarkSentences";
import { FIGS_TAG, remarkFigures } from "./remarkFigures";
import { rehypeAgenda } from "./rehypeAgenda";
import { rehypeTableCols } from "./rehypeTableCols";
import { FigureGroup } from "./AnswerFigures";
import { AppMark, WebChip } from "./EvidenceChip";
import { TimelineBlock } from "./TimelineBlock";
import { useStripMounted, useTurnStrip } from "./useTurnStrip";
import { TIMELINE_LANG } from "./timelineFence";
import { prepareAnswerText } from "./answerText";
import { AgendaItem, AgendaTime, BareTime, SegChip, TableCell, TableRow, TimeChip } from "./TimeChip";
import { AnswerTurnContext, citedIds, useAnswerTurn, useFrameStatuses, useTurnEvidence } from "./useEvidence";
import { CodeBlock } from "./CodeBlock";
import { toCodeLanguage } from "./codeHighlight";
import { answerRehypeOptions } from "./markdownOptions";
import "./answer.css";

/* ---------------- 正文预处理（answerText.ts：时间带模型认块时用同一份） ---------------- */

export { prepareAnswerText };

/* ---------------- 渲染组件 ---------------- */

function ChartBlock({ code, open }: { code: string; open: boolean }) {
  const page = useAiPage();
  const spec = useMemo(() => parseChart(code), [code]);
  if (spec) {
    return (
      <div className="aim-chart">
        <Chart spec={spec} icons={page.icons} onPickApp={(appId, start) => page.nav.locateInTimeline(start, appId)} />
      </div>
    );
  }
  if (open) return <ChartSkeleton type={sniffChartType(code)} />;
  return <CodeBlock code={code} language="json" filename="chart-v1" maxHeight={320} wrap />;
}

function CodeView({ className, children, node: _node, ...props }: any) {
  const lang = /language-([\w-]+)/.exec(className || "")?.[1];
  const code = String(children ?? "").replace(/\n$/, "");
  if (lang?.toLowerCase() === "chart-v1") return <ChartBlock code={code} open={props["data-open"] === "true"} />;
  if (lang?.toLowerCase() === TIMELINE_LANG) return <TimelineBlock code={code} open={props["data-open"] === "true"} nth={Number(props["data-nth"] ?? 0) || 0} />;
  if (lang?.toLowerCase() === "followups-v1") return null;
  // 没写语言的围栏代码块（多行）照样按代码块画；行内代码原样
  if (!lang && !code.includes("\n")) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }
  return <CodeBlock code={code} language={toCodeLanguage(lang ?? "text")} filename={lang ?? undefined} maxHeight={320} wrap />;
}

const safeHref = (href: unknown): string | null => (typeof href === "string" && /^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : null);

function LinkView({ href, children, node: _node, ...props }: any) {
  const url = safeHref(href);
  if (!url) return <span className="aim-link-text">{children}</span>;
  return (
    <a {...props} href={url} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

const numberList = (value: unknown): number[] =>
  String(value ?? "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n > 0);

function EvidenceNodeView(props: any) {
  const turn = useAnswerTurn();
  return <TimeChip messageId={turn?.turnId ?? ""} frameIds={numberList(props["data-ids"])} />;
}
function SegNodeView(props: any) {
  const turn = useAnswerTurn();
  const id = Number(props["data-id"]);
  return Number.isSafeInteger(id) ? <SegChip messageId={turn?.turnId ?? ""} segmentId={id} /> : null;
}
function WebNodeView(props: any) {
  const turn = useAnswerTurn();
  const id = Number(props["data-id"]);
  return Number.isSafeInteger(id) ? <WebChip messageId={turn?.turnId ?? ""} webId={id} /> : null;
}
function AppNodeView(props: any) {
  const name = String(props["data-name"] ?? "");
  return name ? <AppMark name={name} appId={props["data-app"] ? String(props["data-app"]) : undefined} /> : null;
}
const optStr = (value: unknown): string | undefined => (value == null || value === "" ? undefined : String(value));
const optId = (value: unknown): number | undefined => {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
};

function TimeNodeView(props: any) {
  return (
    <AgendaTime
      start={String(props["data-start"] ?? "")}
      end={optStr(props["data-end"])}
      date={optStr(props["data-date"])}
      segmentId={optId(props["data-seg"])}
      prevDate={optStr(props["data-prev-date"])}
      prevSeg={optId(props["data-prev-seg"])}
    />
  );
}
function WhenNodeView(props: any) {
  return (
    <BareTime
      text={String(props["data-text"] ?? "")}
      date={optStr(props["data-date"])}
      start={String(props["data-start"] ?? "")}
      end={optStr(props["data-end"])}
      endDate={optStr(props["data-end-date"])}
      ctxDate={optStr(props["data-ctx-date"])}
    >
      {props.children}
    </BareTime>
  );
}
/** 列表项：议程行（li.aim-ag）把那一天交给行里的 chip；其它照常 */
function LiView({ node, ...props }: any) {
  if (/(?:^|\s)aim-ag(?:\s|$)/.test(String(props.className ?? ""))) return <AgendaItem node={node} {...props} />;
  return <li {...props} />;
}
function TrView(props: any) {
  return <TableRow {...props} />;
}
function TdView(props: any) {
  return <TableCell {...props} />;
}

/**
 * 表体超过 TABLE_GUARD 行时默认只显示前 TABLE_GUARD 行（「显示全部 {n} 行」）。只防极端输出（几百行的表一次铺开太重），
 * 不替 AI 决定表格该多长（fix2 R7；answer.css 的 nth-child(n + 101) 和它对应）
 */
export const TABLE_GUARD = 100;

/** hast 表格的表体行数 */
function bodyRows(node: any): number {
  let n = 0;
  for (const child of node?.children ?? []) {
    if (child?.type !== "element") continue;
    if (child.tagName === "tbody") n += (child.children ?? []).filter((r: any) => r?.type === "element" && r.tagName === "tr").length;
  }
  return n;
}

function TableView({ node, ...props }: any) {
  useT();
  const rows = bodyRows(node);
  const clampable = rows > TABLE_GUARD;
  const [all, setAll] = useState(false);
  return (
    <div className="aim-table" data-clamped={clampable && !all ? "" : undefined}>
      <div className="aim-table-scroll">
        <table {...props} />
      </div>
      {clampable && (
        <button type="button" className="aim-table-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? tf("只显示前 {n} 行", { n: TABLE_GUARD }) : tf("显示全部 {n} 行", { n: rows })}
        </button>
      )}
    </div>
  );
}

/** data-anchors：{ [id]: string[] }（remarkFigures 写的 JSON）；读不懂就当没有 */
function anchorsOf(value: unknown): Record<string, string[]> | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, string[]> = {};
    for (const [id, terms] of Object.entries(parsed)) if (Array.isArray(terms)) out[id] = terms.filter((x): x is string => typeof x === "string");
    return out;
  } catch {
    return undefined;
  }
}

/** data-before（「1,2;3」）→ 前面几组的 id */
const groupsOf = (value: unknown): number[][] =>
  typeof value === "string" && value ? value.split(";").map((group) => numberList(group)).filter((group) => group.length > 0) : [];

function FigsNodeView(props: any) {
  const standalone = props["data-standalone"];
  return (
    <FigureGroup
      ids={numberList(props["data-ids"])}
      standalone={standalone === "1" || standalone === 1 || standalone === true}
      anchors={anchorsOf(props["data-anchors"])}
      before={groupsOf(props["data-before"])}
    />
  );
}

export const AI_MARKDOWN_COMPONENTS = {
  // CodeBlock 自带 <pre>，这里把 Markdown 默认的那层 <pre> 拆掉，否则会套两层滚动容器
  pre: ({ children }: { children?: ReactNode }) => <>{children}</>,
  code: CodeView,
  a: LinkView,
  table: TableView,
  li: LiView,
  tr: TrView,
  td: TdView,
  [EVIDENCE_TAG]: EvidenceNodeView,
  [SEG_TAG]: SegNodeView,
  [WEB_TAG]: WebNodeView,
  [APP_TAG]: AppNodeView,
  [TIME_TAG]: TimeNodeView,
  [WHEN_TAG]: WhenNodeView,
  [FIGS_TAG]: FigsNodeView,
} as Record<string, any>;

// 三组静态插件数组（引用稳定）：普通（推理、摘要）、正文出图（完成）、正文出图（流式中：最后一块先不插图组）。
// 顺序：引用 → 时间列表 → 裸时间 →（出图：要在包句子之前认「单独一行的引用」）→ 句子 → 围栏状态
const BASE_PLUGINS = [remarkGfm, remarkMath, remarkEvidence, remarkTimeList, remarkBareTimes];
const REMARK_PLUGINS = [...BASE_PLUGINS, remarkSentences, remarkFenceState];
const REMARK_PLUGINS_FIGS = [...BASE_PLUGINS, [remarkFigures, { running: false }], remarkSentences, remarkFenceState];
const REMARK_PLUGINS_FIGS_RUNNING = [...BASE_PLUGINS, [remarkFigures, { running: true }], remarkSentences, remarkFenceState];
const REHYPE_PLUGINS = [rehypeKatex, rehypeAgenda, rehypeTableCols];

/** 插件组（单测按同一套插件渲染） */
export function answerPlugins(figures: boolean, running: boolean) {
  return { remarkPlugins: figures ? (running ? REMARK_PLUGINS_FIGS_RUNNING : REMARK_PLUGINS_FIGS) : REMARK_PLUGINS, rehypePlugins: REHYPE_PLUGINS };
}

/* ---------------- 导出 ---------------- */

export type AnswerMarkdownProps = {
  text: string;
  /** 所在轮的 id（证据 key 前缀）；在 assistant 消息里可省（取当前消息） */
  messageId?: string;
  /** 这段正文还在流式输出（不给就看当前消息的状态） */
  running?: boolean;
  /** 正文：单独一行的引用出焦点裁切图、画 timeline-v1 时间带（推理、摘要不开） */
  figures?: boolean;
};

/** 一段回答正文 */
export function AnswerMarkdown({ text, messageId, running, figures = false }: AnswerMarkdownProps) {
  const { evidence } = useAiPage();
  const turn = useTurnEvidence(messageId);
  const strip = useTurnStrip();
  const isRunning = running ?? turn.running;
  // 裸时间只在这条回答真的画了时间带时链接（落在带的范围里；fix2 R10）：按 TimelineBlock 挂上了没有，不链到看不见的带
  const stripMounted = useStripMounted(strip?.turnId);
  const linkWindow = stripMounted && (messageId == null || messageId === strip?.turnId) ? (strip?.window ?? null) : null;
  // 这段文字自己引用的帧（推理、摘要这类不在本轮正文里的也要确认能不能显示）
  const textFrames = useMemo(() => citedIds(text).frames, [text]);
  const textStatus = useFrameStatuses(textFrames, evidence);
  const value = useMemo(
    () => ({
      ...turn,
      // 两个回调读同一个 store；换成后一个是为了这几帧有结论时 chip 跟着重渲染
      status: (id: number) => turn.status(id) ?? textStatus(id),
      linkEnabled: !isRunning,
      numbered: figures,
      linkWindow,
    }),
    [turn, textStatus, isRunning, figures, linkWindow],
  );
  const display = useMemo(() => prepareAnswerText(text, isRunning), [text, isRunning]);
  // 脚注那一节的读屏标题跟着界面语言走（answerRehypeOptions）：语言变了也要重新渲染
  useT();
  const lang = currentLang();
  const { remarkPlugins } = answerPlugins(figures, isRunning);
  const body = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={remarkPlugins as any}
        rehypePlugins={REHYPE_PLUGINS}
        remarkRehypeOptions={answerRehypeOptions()}
        components={AI_MARKDOWN_COMPONENTS}
      >
        {display}
      </ReactMarkdown>
    ),
    [display, lang, remarkPlugins],
  );
  if (!display) return null;
  return (
    <AnswerTurnContext.Provider value={value}>
      <div className="aim-md">{body}</div>
    </AnswerTurnContext.Provider>
  );
}

/** thread 的 Text 插槽：外层是普通块级流（不要 flex-col，否则时间槽、chip 会各占一行） */
export const AnswerText: FC = () => {
  const { text } = useMessagePartText();
  return <AnswerMarkdown text={text} figures />;
};
