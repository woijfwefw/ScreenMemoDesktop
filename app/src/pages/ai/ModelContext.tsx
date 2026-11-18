/**
 * 「本对话详情」里的「模型上下文」一节（spec §5；ChatDetails 在「用量」后面挂它）：每一轮 AI 真正收到了什么，按发送顺序分段，
 * 每段标估算的 tokens 和占模型上下文窗口的比例，点开读原文、工具清单、之前的对话、这一轮的工具结果。像产品界面一样好读：
 * 不显示 JSON、不列原始调用。视图模型在 contextView.ts（纯函数），数据（原文、「下一轮（预计）」）走 useAiChat().modelContext。
 *
 * - 顶部是轮次选择器（自有套件的 Select，选项只写「第 N 轮 · 时刻」，不写提问：列表传送到顶层，隐私遮挡按祖先写的规则管不到它），
 *   最后一项「下一轮（预计）」。默认选最新一轮有记录的；一轮都没有记录就选预计。
 * - 回答页脚 ⋯「查看这一轮的模型上下文」→ layout.showContext → detailsFocus：选中那一轮（按消息 id 在这一轮任意一条里找，找不到按轮号，
 *   再不行回落到最后一轮）、在 .aia-body 里把这一节滚到顶（只滚右栏自己），键盘触发的把焦点移到标题 #aia-cx-h。每个请求只消费一次。
 * - 老轮次（没有清单）：「这一轮没有记录模型上下文」+「看下一轮会发什么」，不拿现在的设置冒充当时的。
 * - 「工具结果」每一行和过程列表同名（buildTurnModel），点开是同一个 RowContext（守卫、遮挡都在里面）；「在过程里看 ›」打开中间区
 *   那条回答的过程列表里的那一行（processReveal.ts，过程列表挂着时才出现）。
 * - 隐私遮挡：提问 .aia-cx-q / .aia-cx-hq、原文 .aia-cx-text、工具行名字 .aia-cx-step-l、用户自己装的（技能、外接 MCP）和动态标题、
 *   附件名 .aia-cx-private（privacy.css）；段名、数字 .aia-cx-n、选择器不糊。
 * - 不加 aria-live（运行中数字一直在变，读屏会太吵）；展开不做动画；焦点环只写 :focus-visible（aside.css）。
 */
import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { currentLang, t, tf, useT } from "../../i18n";
import {
  parseToolCatalog,
  turnManifest,
  type ContextPreviewResult,
  type ContextSectionKind,
  type ContextText,
  type ModelContextApi,
  type TextRef,
  type ToolCatalogEntry,
} from "../../ai/contextManifest";
import { IMAGE_TOKENS } from "../../ai/tokenEstimate";
import type { McpServerConfig } from "../../ai/integrations";
import { Select, type SelectOpt } from "../../ui/Select";
import { assistantTurns, useAiChat, useAiPage, type AiPageValue, type AssistantTurn } from "./context";
import { fmtWhen, turnStartedAt } from "./SourcesPanel";
import { readQueryContext, type QueryContextPayload } from "./queryContext";
import { RowContext } from "./StepContext";
import { toolLabel, type McpNameResolver } from "./toolPresenter";
import { revealInProcess, useCanRevealInProcess } from "./processReveal";
import {
  NEXT_KEY,
  countText,
  defaultContextKey,
  fmtShare,
  fmtTokens,
  isSummaryMessage,
  resolveTurnRef,
  scopeLines,
  summaryTextOf,
  toolParamsText,
  turnContextView,
  userFiles,
  type ContextSectionView,
  type ContextView,
  type HistoryRowView,
  type ResultRowView,
  type SectionBody,
} from "./contextView";
import "./aside.css";

/* =====================================================================
   选择器
   ===================================================================== */

/** 选择器的选项：每一轮「第 N 轮 · 14:22」（没有清单的加「· 没有记录」；正在跑的不算没有记录），最后是「下一轮（预计）」 */
export function contextTurnOptions(turns: readonly AssistantTurn[], runningId: string | null, now = Date.now()): SelectOpt[] {
  return [
    ...turns.map((turn) => {
      const at = turnStartedAt(turn);
      const recorded = turn.id === runningId || !!turnManifest(turn.messages);
      const key = at != null ? (recorded ? "第 {n} 轮 · {time}" : "第 {n} 轮 · {time} · 没有记录") : recorded ? "第 {n} 轮" : "第 {n} 轮 · 没有记录";
      return { value: turn.id, label: tf(key, { n: turn.index, ...(at != null ? { time: fmtWhen(at, now) } : {}) }) };
    }),
    { value: NEXT_KEY, label: t("下一轮（预计）") },
  ];
}

/** 已经消费过的 detailsFocus 请求（按对象认：右栏关了再开、卡头返回再进来，同一个请求不再处理一遍） */
const consumedFocus = new WeakSet<object>();

/** ChatDetails 用：「下一轮（预计）」或最后一轮的合计（F18：和上面「上下文」进度条差得多时加一句说明） */
export type ContextTotals = { key: string; total: number; windowTokens: number } | null;

/** 选中的那一轮记着是第几段对话里选的（epoch）：换了对话就作废（回到默认），不按轮号落到另一段对话的同号轮次上 */
type Pick = { epoch: number; anchor: string | null; ref: { id: string; index: number | null } | typeof NEXT_KEY } | null;

/* =====================================================================
   原文（按 hash 读，内存里记一份：读过的、读不到的、读失败的）
   ===================================================================== */

/** 读不到 / 读失败的：记下第几次、多久之后才能再读（再读只在展开、换了 hash 时发生，不跟着每次重画） */
type Retry = { tries: number; retryAt: number };
type TextState =
  | { status: "loading"; tries?: number }
  | { status: "ok"; text: ContextText }
  | ({ status: "missing" } & Retry)
  | ({ status: "failed" } & Retry);

/** 第 n 次没读到之后等多久才再读：1s、2s、4s…… 最多 30s */
export const textRetryDelay = (tries: number): number => Math.min(30_000, 1_000 * 2 ** Math.max(0, tries - 1));
/** 读失败的自己最多再读到第几次（之后只在收起再展开时、过了退避才再读） */
const TEXT_AUTO_RETRIES = 4;
type TextSource = { get(hash: string): TextState | undefined; load(hash: string): void };

const EMPTY_TEXTS: readonly ContextText[] = [];

function mcpResolver(servers: readonly McpServerConfig[] | undefined): McpNameResolver | undefined {
  if (!servers || servers.length === 0) return undefined;
  const map = new Map<string, { server: string; tool: string }>();
  for (const server of servers) for (const tool of server.tools ?? []) if (tool.dynamicName) map.set(tool.dynamicName, { server: server.name, tool: tool.name });
  return (name) => map.get(name) ?? null;
}

/* =====================================================================
   这一节
   ===================================================================== */

export const ModelContextSection: FC<{ onTotals?(totals: ContextTotals): void }> = ({ onTotals }) => {
  useT();
  const lang = currentLang();
  const page = useAiPage();
  const chat = useAiChat();
  const { layout } = page;
  const api = chat.modelContext;
  const busy = chat.busy;
  const compacting = !!chat.compacting;
  const convId = page.conversations?.activeId ?? null;

  // 流式时 visibleMessages 约 25 FPS 一变：视图（buildTurnModel 等）按延后的值算
  const visibleAll = useDeferredValue(chat.visibleMessages);
  const visible = useMemo(() => visibleAll.filter((message) => !isSummaryMessage(message)), [visibleAll]);
  const turns = useMemo(() => assistantTurns(visible), [visible]);
  const lastTurn = turns.length ? turns[turns.length - 1] : null;
  const runningId = busy && lastTurn && visible[visible.length - 1]?.role === "assistant" ? lastTurn.id : null;

  /* ---------- 选中哪一轮 ---------- */
  // 第几段对话：activeId 变了就换（新对话第一次落库、activeId 从 null 变成数字、那时已经有消息了，还是同一段）
  const [convEpoch, setConvEpoch] = useState({ id: convId, n: 0 });
  if (convEpoch.id !== convId) setConvEpoch({ id: convId, n: convEpoch.id == null && visible.length > 0 ? convEpoch.n : convEpoch.n + 1 });
  const anchor = visible.length ? String(visible[0]?.id) : null;
  const [pickState, setPickState] = useState<Pick>(null);
  // 换了对话（换过去再换回来也算）：之前选的不算，回到默认（最新一轮有记录的，或「下一轮（预计）」），不按轮号落到这段对话的同号轮次上。
  // 还没落库的新对话（activeId 一直是 null）按选的时候第一条消息认：变了是又开了一段新对话
  const pick = pickState && pickState.epoch === convEpoch.n && (convId != null || pickState.anchor == null || pickState.anchor === anchor) ? pickState.ref : null;
  const setPick = (ref: NonNullable<Pick>["ref"]) => setPickState({ epoch: convEpoch.n, anchor, ref });
  const picked = pick && pick !== NEXT_KEY ? resolveTurnRef(turns, pick) : null;
  const key = pick === NEXT_KEY ? NEXT_KEY : pick ? (picked?.id ?? lastTurn?.id ?? NEXT_KEY) : defaultContextKey(turns, runningId);
  const isNext = key === NEXT_KEY;
  const turn = isNext ? null : (turns.find((item) => item.id === key) ?? null);

  /* ---------- 页脚 ⋯ 进来的：选中那一轮、滚到这一节、键盘触发的移焦点 ---------- */
  const sectionRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const request = layout.detailsFocus;
  const [jump, setJump] = useState<{ seq: number; focus: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!request || consumedFocus.has(request)) return;
    consumedFocus.add(request);
    setPick({ id: request.turnId, index: request.index });
    setJump({ seq: request.seq, focus: request.focus });
  }, [request]);
  useLayoutEffect(() => {
    if (!jump) return;
    const section = sectionRef.current;
    const body = section?.closest(".aia-body") as HTMLElement | null | undefined;
    if (section && body) {
      // 只滚右栏自己的滚动区（scrollIntoView 会牵动外层）
      const top = section.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
      body.scrollTo({ top: Math.max(0, top - 8) });
    }
    if (jump.focus) headingRef.current?.focus({ preventScroll: true });
  }, [jump]);

  /* ---------- 「下一轮（预计）」：选中它、不在回答时才算；modelContext 引用变了（对话、消息、设置变了）重取 ---------- */
  const [previewState, setPreviewState] = useState<{ api: ModelContextApi; result: ContextPreviewResult | null } | null>(null);
  useEffect(() => {
    if (!isNext || busy || compacting) return;
    let alive = true;
    setPreviewState({ api, result: null });
    api.previewNext().then(
      (result) => {
        if (alive) setPreviewState({ api, result });
      },
      () => {
        if (alive) setPreviewState({ api, result: { status: "failed" } });
      },
    );
    return () => {
      alive = false;
    };
  }, [isNext, busy, compacting, api]);
  const previewResult = isNext && !busy && !compacting && previewState?.api === api ? previewState.result : null;
  const previewTexts = previewResult?.status === "ready" ? previewResult.preview.texts : EMPTY_TEXTS;

  /* ---------- 原文 ---------- */
  const textCache = useRef(new Map<string, TextState>());
  const [textVersion, setTextVersion] = useState(0);
  // modelContext 在流式时约 25 次 / 秒换一个引用（它跟着 messages 变）：load 经 ref 读最新的，引用不变，
  // 展开着的原文不会因为重画再读一遍（每次读都是一次库操作）
  const apiRef = useRef(api);
  apiRef.current = api;
  const previewTextsRef = useRef(previewTexts);
  previewTextsRef.current = previewTexts;
  const textGen = useRef(0);
  const textConv = useRef(convId);
  // 换了对话：读不到、读失败、还在读的作废（下次展开按新对话重读，不等退避）；读到的按 hash 留着（内容按 hash 定，不会错）
  useEffect(() => {
    if (textConv.current === convId) return;
    textConv.current = convId;
    textGen.current += 1;
    let changed = false;
    for (const [hash, state] of textCache.current) {
      if (state.status !== "ok") {
        textCache.current.delete(hash);
        changed = true;
      }
    }
    if (changed) setTextVersion((v) => v + 1);
  }, [convId]);
  // 读：读到了、正在读的不再读；读不到 / 读失败的过了退避时间才再读（只在展开、换 hash、失败的定时重试时调用）
  const load = useCallback((hash: string) => {
    if (previewTextsRef.current.some((text) => text.hash === hash)) return;
    const current = textCache.current.get(hash);
    if (current && (current.status === "ok" || current.status === "loading")) return;
    if (current && Date.now() < current.retryAt) return;
    const tries = (current?.tries ?? 0) + 1;
    const gen = textGen.current;
    textCache.current.set(hash, { status: "loading", tries });
    setTextVersion((v) => v + 1);
    const settle = (state: TextState) => {
      if (gen !== textGen.current) return;
      textCache.current.set(hash, state);
      setTextVersion((v) => v + 1);
    };
    const retryAt = () => Date.now() + textRetryDelay(tries);
    apiRef.current.loadTexts([hash]).then(
      (map) => {
        const text = map.get(hash);
        settle(text ? { status: "ok", text } : { status: "missing", tries, retryAt: retryAt() });
      },
      () => settle({ status: "failed", tries, retryAt: retryAt() }),
    );
  }, []);
  const texts = useMemo<TextSource>(
    () => ({
      get: (hash) => {
        const own = previewTexts.find((text) => text.hash === hash);
        return own ? { status: "ok", text: own } : textCache.current.get(hash);
      },
      load,
    }),
    // textVersion：缓存（ref）变了要换一个引用，让展开着的原文重画
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [previewTexts, load, textVersion],
  );

  /* ---------- 视图 ---------- */
  const manifest = useMemo(() => (turn ? turnManifest(turn.messages) : null), [turn]);
  const summaryText = useMemo(() => summaryTextOf(chat.messages), [chat.messages]);
  const mcpServers = page.integrations?.mcpServers;
  const mcpName = useMemo(() => mcpResolver(mcpServers), [mcpServers]);
  const view = useMemo<ContextView | null>(() => {
    if (isNext) {
      return previewResult?.status === "ready"
        ? turnContextView(null, visible, { kind: "preview", preview: previewResult.preview }, { summaryText, mcpName })
        : null;
    }
    if (!turn) return null;
    return turnContextView(turn, visible, { kind: "turn", manifest, running: turn.id === runningId }, { summaryText, mcpName });
    // lang：段名、过程行的说法按界面语言生成
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNext, previewResult, turn, visible, manifest, runningId, summaryText, mcpName, lang]);

  // F18：「下一轮（预计）」和最后一轮的合计交给 ChatDetails（和「上下文」进度条差得多时加一句说明）
  const totals: ContextTotals =
    view && view.sections.length > 0 && (view.key === NEXT_KEY || view.key === lastTurn?.id)
      ? { key: view.key, total: view.total, windowTokens: view.windowTokens }
      : null;
  const totalsSig = totals ? `${totals.key}|${totals.total}|${totals.windowTokens}` : "";
  useEffect(() => {
    onTotals?.(totals);
    // 只在数变了时报
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalsSig]);
  useEffect(() => () => onTotals?.(null), [onTotals]);

  const options = useMemo(() => contextTurnOptions(turns, runningId), [turns, runningId, lang]);
  const pickTurn = (value: string) =>
    setPick(value === NEXT_KEY ? NEXT_KEY : { id: value, index: turns.find((item) => item.id === value)?.index ?? null });

  // 预计里「范围」那一行：输入框里现在选的范围（F20a：预计已经把它算进去了）
  const composerScope = useMemo<QueryContextPayload | null>(() => {
    const scope = page.scope;
    if (!scope || (scope.chips.length === 0 && scope.attachments.length === 0)) return null;
    return {
      v: 1,
      summary: scope.resolved?.summary ?? "",
      start: null,
      end: null,
      apps: [],
      segmentIds: [],
      frameIds: [],
      attachments: scope.attachments.map((card) => ({
        source: card.source,
        kind: card.kind,
        ...(card.title ? { title: card.title } : {}),
        ...(card.at != null ? { at: card.at } : {}),
        ...(card.start != null ? { start: card.start } : {}),
        ...(card.end != null ? { end: card.end } : {}),
      })),
      chips: scope.chips,
    };
  }, [page.scope]);

  let content: ReactNode = null;
  if (isNext) {
    // 正在压缩（手动「立即压缩」或自动）时没有回答在跑：说压缩，不说「等这一轮回答完」
    if (compacting && !busy) content = <p className="aia-cx-status">{t("正在压缩，压缩完再估算")}</p>;
    else if (busy || previewResult?.status === "busy") content = <p className="aia-cx-status">{t("等这一轮回答完再估算")}</p>;
    else if (!previewResult || previewResult.status === "stale") content = <p className="aia-cx-status">{t("正在估算…")}</p>;
    else if (previewResult.status === "no-model") content = <p className="aia-cx-status">{t("还没有选模型，没法估算")}</p>;
    else if (previewResult.status === "failed") content = <p className="aia-cx-status">{t("没能估算")}</p>;
    else if (view) content = <ViewBody key={convEpoch.n} view={view} turn={null} texts={texts} page={page} composerScope={composerScope} />;
  } else if (view?.state === "not-recorded") {
    content = <NotRecorded question={view.question} onNext={() => setPick(NEXT_KEY)} />;
  } else if (view && turn) {
    content = <ViewBody key={convEpoch.n} view={view} turn={turn} texts={texts} page={page} composerScope={null} />;
  }

  return (
    <section className="aia-dt aia-cx" ref={sectionRef} aria-labelledby="aia-cx-h">
      <h3 className="aia-dt-h aia-cx-h" id="aia-cx-h" tabIndex={-1} ref={headingRef}>
        {t("模型上下文")}
      </h3>
      <Select size="sm" className="aia-cx-pick" ariaLabel={t("选择轮次")} value={key} options={options} onChange={pickTurn} />
      {content}
    </section>
  );
};

/* =====================================================================
   各种状态
   ===================================================================== */

/** 「你问：…」：提问本身要糊（.aia-cx-q），前面的「你问：」不糊；最多 2 行 */
const Question: FC<{ text: string }> = ({ text }) => {
  const [before = "", after = ""] = tf("你问：{q}", { q: "\u0000" }).split("\u0000");
  return (
    <p className="aia-cx-qline">
      {before}
      <span className="aia-cx-q">{text}</span>
      {after}
    </p>
  );
};

const NotRecorded: FC<{ question: string; onNext(): void }> = ({ question, onNext }) => (
  <div className="aia-cx-empty">
    {question && <Question text={question} />}
    <p className="aia-cx-lead">{t("这一轮没有记录模型上下文")}</p>
    <p className="aia-cx-sub">{t("只有这次更新之后的新回答才会记录。想知道这段对话现在有多大，可以看下一轮会发什么。")}</p>
    <div className="aia-dt-acts aia-cx-acts">
      <button type="button" className="aia-link" onClick={onNext}>
        {t("看下一轮会发什么")}
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  </div>
);

const fmtNum = (n: number) => new Intl.NumberFormat(currentLang() === "zh" ? "zh-CN" : "en-US").format(Math.round(n));

/** 服务商 / CLI 报告的输入 tokens（有才出） */
function reportedLine(view: ContextView): string | null {
  const requests = view.requests;
  if (!requests || view.state === "preview" || requests.firstReported == null) return null;
  const { firstReported: first, lastReported: last, count } = requests;
  if (count > 1 && last != null && last !== first) return tf("服务商报告：第一次 {a} · 最后一次 {b} tokens", { a: fmtNum(first), b: fmtNum(last) });
  return tf("服务商报告：{n} tokens", { n: fmtNum(last ?? first) });
}

const ViewBody: FC<{ view: ContextView; turn: AssistantTurn | null; texts: TextSource; page: AiPageValue; composerScope: QueryContextPayload | null }> = ({
  view,
  turn,
  texts,
  page,
  composerScope,
}) => {
  const baseId = useId();
  const [open, setOpen] = useState<ReadonlySet<ContextSectionKind>>(() => new Set());
  const [hl, setHl] = useState<ContextSectionKind | null>(null);
  const toggle = (kind: ContextSectionKind) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  const reported = reportedLine(view);
  const count = view.requests?.count ?? 1;
  // 大小不知道的段（CLI 没报每次请求的用量时「{cli} 自己加的」）：合计里没有它，说一句，免得把合计当成全部
  const unknown = view.sections.find((section) => section.tokens == null) ?? null;
  return (
    <>
      {view.question && <Question text={view.question} />}
      {view.state === "running" && <p className="aia-cx-sub">{t("还在进行，数字会随着每一步更新")}</p>}
      {view.state === "preview" && <p className="aia-cx-sub">{t("按现在的设置和对话估算：你再发一句时，AI 会收到这些")}</p>}
      {view.sections.length > 0 && (
        <>
          <p className="aia-cx-total">
            <span className="aia-cx-n">{tf("≈ {n} tokens", { n: fmtTokens(view.total) })}</span>
            <span className="aia-cx-dot" aria-hidden="true">
              {" · "}
            </span>
            <span>{tf("占模型上下文窗口 {p}", { p: fmtShare(view.share) })}</span>
          </p>
          {unknown && <p className="aia-cx-sub">{tf("合计没算「{name}」：那部分大小不知道", { name: tf(unknown.titleKey, unknown.titleVars ?? {}) })}</p>}
          {reported && <p className="aia-cx-sub">{reported}</p>}
          {view.state !== "preview" && count > 1 && (
            <p className="aia-cx-sub">{tf("这一轮发给 AI {n} 次，每次都带着前面的内容；「用量」里的输入是这 {n} 次的总和", { n: fmtNum(count) })}</p>
          )}
          <ContextBar view={view} hl={hl} />
          <div className="aia-cx-list">
            {view.sections.map((section) => (
              <SectionItem
                key={section.kind}
                section={section}
                view={view}
                open={open.has(section.kind)}
                onToggle={() => toggle(section.kind)}
                onHl={setHl}
                baseId={baseId}
                texts={texts}
                turn={turn}
                page={page}
                composerScope={composerScope}
              />
            ))}
          </div>
          <p className="aia-cx-foot">{t("token 数按字数估算，和服务商的计数会有出入")}</p>
        </>
      )}
    </>
  );
};

/** 分段条：只用中性色（--text-muted 按 4 档混进右栏底色），段间 1px 缝；宽度 = 占窗口的比例；悬停 / 聚焦某一行时那一段加深、其余变淡 */
const ContextBar: FC<{ view: ContextView; hl: ContextSectionKind | null }> = ({ view, hl }) => (
  <>
    <div className="aia-cx-bar" aria-hidden="true" data-hl={hl ? "" : undefined}>
      <div className="aia-cx-fill">
        {view.sections.map((section) =>
          section.tokens != null && section.tokens > 0 ? (
            <i
              key={section.kind}
              data-kind={section.kind}
              data-tier={section.tier}
              className={hl === section.kind ? "is-hl" : undefined}
              style={{ width: `${Math.min(100, (section.tokens / view.windowTokens) * 100)}%` }}
            />
          ) : null,
        )}
      </div>
      {view.compactAt != null && <b className="aia-cx-tick" style={{ left: `${view.compactAt * 100}%` }} />}
    </div>
    {view.compactAt != null && (
      <p className="aia-cx-legend">
        <b className="aia-cx-tick-k" aria-hidden="true" />
        {t("到这里会自动压缩")}
      </p>
    )}
  </>
);

/* =====================================================================
   一段
   ===================================================================== */

const SectionItem: FC<{
  section: ContextSectionView;
  view: ContextView;
  open: boolean;
  onToggle(): void;
  onHl(kind: ContextSectionKind | null): void;
  baseId: string;
  texts: TextSource;
  turn: AssistantTurn | null;
  page: AiPageValue;
  composerScope: QueryContextPayload | null;
}> = ({ section, view, open, onToggle, onHl, baseId, texts, turn, page, composerScope }) => {
  const rowId = `${baseId}-${section.kind}-row`;
  const regionId = `${baseId}-${section.kind}`;
  const number = section.tokens == null ? t("不知道") : `${section.approx ? "≈ " : ""}${fmtTokens(section.tokens)}`;
  const body = section.body;
  return (
    <div className="aia-cx-sec" data-kind={section.kind} data-open={open || undefined}>
      <button
        type="button"
        className="aia-cx-row"
        id={rowId}
        aria-expanded={open}
        aria-controls={open ? regionId : undefined}
        onClick={onToggle}
        onMouseEnter={() => onHl(section.kind)}
        onMouseLeave={() => onHl(null)}
        onFocus={() => onHl(section.kind)}
        onBlur={() => onHl(null)}
      >
        <ChevronRight size={14} className="aia-cx-chev" aria-hidden />
        <span className="aia-cx-sw" data-tier={section.tier} aria-hidden="true" />
        <span className="aia-cx-t">
          {tf(section.titleKey, section.titleVars ?? {})}
          {section.count && <span className="aia-cx-c">{` · ${countText(section.count)}`}</span>}
          {section.tag && <span className="aia-cx-tag">{tf(section.tag.key, section.tag.vars ?? {})}</span>}
        </span>
        <span className="aia-cx-n aia-cx-num">{number}</span>
        <span className="aia-cx-n aia-cx-pct">{section.tokens == null ? "" : fmtShare(section.share)}</span>
      </button>
      {open && (
        <div className="aia-cx-region" id={regionId} role="region" aria-labelledby={rowId}>
          {section.notes.map((note) => (
            <p key={note.key} className="aia-cx-note">
              {tf(note.key, note.vars ?? {})}
            </p>
          ))}
          {body.type === "text" && body.zhOnly && currentLang() !== "zh" && <p className="aia-cx-note">{t("这段说明是中文写的；AI 会按你的界面语言回答")}</p>}
          {body.type === "tools" && currentLang() !== "zh" && <p className="aia-cx-note">{t("工具说明是中文写的，这里照发给 AI 的原文显示")}</p>}
          <SectionBodyView body={body} view={view} texts={texts} turn={turn} page={page} composerScope={composerScope} />
        </div>
      )}
    </div>
  );
};

const SectionBodyView: FC<{
  body: SectionBody;
  view: ContextView;
  texts: TextSource;
  turn: AssistantTurn | null;
  page: AiPageValue;
  composerScope: QueryContextPayload | null;
}> = ({ body, view, texts, turn, page, composerScope }) => {
  switch (body.type) {
    case "size-only":
      return body.ref ? <StoredText textRef={body.ref} texts={texts} /> : null;
    case "text":
      return <StoredText textRef={body.ref} texts={texts} />;
    case "tools":
      return <ToolsBody textRef={body.ref} texts={texts} />;
    case "summary":
      if (body.text) return <ClampText text={body.text} lines={12} />;
      return <p className="aia-cx-note">{body.stale ? t("这份摘要后来又压缩过一次，原文没有留下") : t("原文没有留下")}</p>;
    case "history":
      return <HistoryBody body={body} />;
    case "user":
      return <UserBody body={body} composerScope={composerScope} />;
    case "results":
      return turn ? <ResultsBody body={body} cliName={view.cliName} turnId={turn.id} page={page} /> : null;
  }
};

/* ---------------- 原文 ---------------- */

/** 长文字：先折成 lines 行（量出来真的超了才给「展开全文 / 收起」），正文字体、保留换行 */
const ClampText: FC<{ text: string; lines: number; className?: string }> = ({ text, lines, className = "aia-cx-text" }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    if (full) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [full, text]);
  return (
    <>
      <div ref={ref} className={`${className}${full ? "" : " is-clamped"}`} style={{ WebkitLineClamp: full ? undefined : lines }}>
        {text}
      </div>
      {(overflow || full) && (
        <button type="button" className="aia-cx-more" aria-expanded={full} onClick={() => setFull((value) => !value)}>
          {full ? t("收起") : t("展开全文")}
        </button>
      )}
    </>
  );
};

/** 按 hash 读的原文：读取中 / 读不到 / 读失败各一句；截短了的说一句 */
function useStoredText(textRef: TextRef | null, texts: TextSource): TextState | null {
  const hash = textRef?.hash ?? null;
  const { load } = texts;
  const state = hash ? texts.get(hash) : undefined;
  // absent：缓存里那一项被作废了（换了对话）、hash 没变时也要再读
  const absent = !!hash && state === undefined;
  useEffect(() => {
    if (hash) load(hash);
  }, [hash, load, absent]);
  // 读失败的（多半是库正忙）：按退避时间自己再读几次；读不到的（没存下）不自己重读，收起再展开时过了退避才再读
  const retryAt = state?.status === "failed" && state.tries < TEXT_AUTO_RETRIES ? state.retryAt : null;
  useEffect(() => {
    if (!hash || retryAt == null) return;
    const timer = setTimeout(() => load(hash), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [hash, retryAt, load]);
  return hash ? (state ?? { status: "loading" }) : null;
}

const TextStatus: FC<{ state: TextState | null }> = ({ state }) => {
  if (!state || state.status === "missing") return <p className="aia-cx-note">{t("原文没有留下")}</p>;
  if (state.status === "failed") return <p className="aia-cx-note">{t("没能读取原文")}</p>;
  return <p className="aia-cx-note">{t("正在读取…")}</p>;
};

const StoredText: FC<{ textRef: TextRef | null; texts: TextSource }> = ({ textRef, texts }) => {
  const state = useStoredText(textRef, texts);
  if (state?.status !== "ok") return <TextStatus state={state} />;
  return (
    <>
      <ClampText text={state.text.body} lines={12} />
      {textRef?.truncated && <p className="aia-cx-note">{t("原文太长，只存下了前面一部分")}</p>}
    </>
  );
};

/* ---------------- 工具目录 ---------------- */

const ToolsBody: FC<{ textRef: TextRef | null; texts: TextSource }> = ({ textRef, texts }) => {
  const state = useStoredText(textRef, texts);
  const body = state?.status === "ok" ? state.text.body : null;
  const entries = useMemo(() => (body != null ? parseToolCatalog(body) : null), [body]);
  if (state?.status !== "ok") return <TextStatus state={state} />;
  if (!entries) return <p className="aia-cx-note">{t("原文没有留下")}</p>;
  return (
    <>
      <ul className="aia-cx-tools">
        {entries.map((entry, index) => (
          <ToolItem key={`${entry.name}-${index}`} entry={entry} />
        ))}
      </ul>
      {/* 工具目录超过上限时按整条截（capToolCatalog）：列得出来的是前面那些，后面的没存下 */}
      {textRef?.truncated && <p className="aia-cx-note">{t("原文太长，只存下了前面一部分")}</p>}
    </>
  );
};

/** 一个工具：人话名 + 灰色原名（+ 你装的技能 / 外接 MCP）+ tokens；描述（先 2 行）；参数说明。用户自己装的整条要糊 */
const ToolItem: FC<{ entry: ToolCatalogEntry }> = ({ entry }) => {
  const own = entry.source !== "builtin";
  const priv = own ? " aia-cx-private" : "";
  const label = toolLabel(entry.name);
  return (
    <li className="aia-cx-tool">
      <div className="aia-cx-tool-h">
        <span className="aia-cx-tool-name">
          <span className={`aia-cx-tool-n${priv}`}>{label}</span>
          {label !== entry.name && <span className={`aia-cx-tool-id${priv}`}>{entry.name}</span>}
          {own && <span className="aia-cx-badge">{t(entry.source === "skill" ? "你装的技能" : "外接 MCP")}</span>}
        </span>
        <span className="aia-cx-n">{fmtTokens(entry.tokens)}</span>
      </div>
      {entry.description && <ClampText text={entry.description} lines={2} className={`aia-cx-tool-d${priv}`} />}
      <p className={`aia-cx-tool-p${priv}`}>{toolParamsText(entry.inputSchema)}</p>
    </li>
  );
};

/* ---------------- 之前的对话 ---------------- */

const Line: FC<{ label: ReactNode; n: number | null; children?: ReactNode }> = ({ label, n, children }) => (
  <div className="aia-cx-line">
    <span className="aia-cx-lk">{label}</span>
    {children}
    <span className="aia-cx-n">{n == null ? "" : fmtTokens(n)}</span>
  </div>
);

const HistoryBody: FC<{ body: Extract<SectionBody, { type: "history" }> }> = ({ body }) => {
  const earlier = body.earlier;
  if (body.rows.length === 0 && !earlier) return <p className="aia-cx-note">{t("之前没有对话")}</p>;
  return (
    <div className="aia-cx-hist">
      {earlier && (
        <Line
          label={countText(
            earlier.notLoaded
              ? { one: "更早的 1 轮还没载入", many: "更早的 {n} 轮还没载入", n: earlier.groups }
              : { one: "更早的 1 轮", many: "更早的 {n} 轮", n: earlier.groups },
          )}
          n={earlier.tokens}
        />
      )}
      {body.rows.map((row) => (
        <HistoryItem key={row.key} row={row} textOnly={body.textOnly} />
      ))}
    </div>
  );
};

const HistoryItem: FC<{ row: HistoryRowView; textOnly: boolean }> = ({ row, textOnly }) => {
  const [open, setOpen] = useState(false);
  const id = useId();
  const head = row.turnIndex != null ? tf("第 {n} 轮", { n: row.turnIndex }) : "";
  return (
    <div className="aia-cx-hitem" data-open={open || undefined}>
      <button type="button" className="aia-cx-hrow" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((value) => !value)}>
        <ChevronRight size={12} className="aia-cx-chev" aria-hidden />
        {head && <span className="aia-cx-hk">{head}</span>}
        {row.question ? (
          <span className="aia-cx-hq" title={row.question}>
            {row.question}
          </span>
        ) : (
          <span className="aia-cx-hk">{t("（只有回答）")}</span>
        )}
        <span className="aia-cx-n">{fmtTokens(row.tokens)}</span>
      </button>
      {open && (
        <div className="aia-cx-hbody" id={id} role="group" aria-label={head || t("之前的对话")}>
          {row.question && (
            <>
              <Line label={t("你问")} n={row.userTokens} />
              <ClampText text={row.question} lines={4} />
              {row.images > 0 && <p className="aia-cx-note">{countText({ one: "带 1 张图片", many: "带 {n} 张图片", n: row.images })}</p>}
            </>
          )}
          <Line label={t("AI 答")} n={row.answerTokens} />
          {row.answer && <div className="aia-cx-text aia-cx-snip">{row.answer}</div>}
          {!textOnly && row.calls > 0 && (
            <Line label={countText({ one: "当时查到的内容 · 1 项", many: "当时查到的内容 · {n} 项", n: row.calls })} n={row.toolTokens}>
              {row.turnId && <RevealLink turnId={row.turnId} toolCallId={row.toolCallId} />}
            </Line>
          )}
        </div>
      )}
    </div>
  );
};

/* ---------------- 这一轮你发的 ---------------- */

const UserBody: FC<{ body: Extract<SectionBody, { type: "user" }>; composerScope: QueryContextPayload | null }> = ({ body, composerScope }) => {
  const { user, message, preview } = body;
  const text = useMemo(
    () =>
      (Array.isArray(message?.parts) ? message.parts : [])
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n")
        .trim(),
    [message],
  );
  const scope = useMemo(() => scopeLines(preview ? composerScope : readQueryContext(message)), [preview, composerScope, message]);
  const files = useMemo(() => userFiles(message), [message]);
  const fileTokens = Math.max(0, user.tokens - user.text - user.scope - user.time - user.images * IMAGE_TOKENS);
  return (
    <div className="aia-cx-user">
      {preview ? (
        <Line label={t("你下一句话会加在这里")} n={null} />
      ) : (
        <>
          <Line label={t("你写的话")} n={user.text} />
          {text && <ClampText text={text} lines={6} />}
        </>
      )}
      {(user.scope > 0 || scope.length > 0) && (
        <>
          <Line label={t("范围")} n={user.scope} />
          {scope.length > 0 && (
            <ul className="aia-cx-scope">
              {scope.map((line, index) => (
                <li key={index} className={line.private ? "aia-cx-private" : undefined}>
                  {line.text}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {user.images > 0 && <Line label={countText({ one: "1 张图片", many: "{n} 张图片", n: user.images })} n={user.images * IMAGE_TOKENS} />}
      {user.files > 0 && (
        <>
          <Line label={t("附件")} n={fileTokens} />
          {files.files.length > 0 && (
            <ul className="aia-cx-scope">
              {files.files.map((name, index) => (
                <li key={index} className="aia-cx-private">
                  {name}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <Line label={t("发送时间（自动附上）")} n={user.time} />
    </div>
  );
};

/* ---------------- 工具结果 ---------------- */

/** 「在过程里看 ›」：那条回答的过程列表挂着时才画（点了一定有反应） */
const RevealLink: FC<{ turnId: string; toolCallId: string | null }> = ({ turnId, toolCallId }) => {
  const { layout } = useAiPage();
  const can = useCanRevealInProcess(turnId);
  if (!can || !toolCallId) return null;
  return (
    <button type="button" className="aia-cx-reveal" onClick={() => revealInProcess(layout, turnId, toolCallId)}>
      {t("在过程里看")}
      <ChevronRight size={12} aria-hidden />
    </button>
  );
};

const ResultsBody: FC<{ body: Extract<SectionBody, { type: "results" }>; cliName: string; turnId: string; page: AiPageValue }> = ({
  body,
  cliName,
  turnId,
  page,
}) => (
  <div className="aia-cx-steps">
    {body.rows.length === 0 && <p className="aia-cx-note">{t("这一轮没有调用工具")}</p>}
    {/* CLI：每一行是交给 CLI 的大小（模型实际看到的可能更少），和上面 CLI 报告的合计分开说（F2）；写在这里一次，行上只留数字，名字不被挤掉 */}
    {body.cli && body.rows.length > 0 && <p className="aia-cx-note">{tf("下面每一步的数字是交给 {cli} 的大小", { cli: cliName })}</p>}
    {body.rows.map((row) => (
      <ResultItem key={row.rowKey} row={row} cli={body.cli} turnId={turnId} page={page} />
    ))}
    {body.own > 0 && <Line label={t("AI 每一步写下的思路和调用")} n={body.own} />}
    {body.more && <Line label={countText({ one: "另外 1 次调用", many: "另外 {n} 次调用", n: body.more.calls })} n={body.more.tokens} />}
  </div>
);

const ResultItem: FC<{ row: ResultRowView; cli: boolean; turnId: string; page: AiPageValue }> = ({ row, cli, turnId, page }) => {
  const [open, setOpen] = useState(false);
  const id = useId();
  const tokens = row.running
    ? "…"
    : row.tokens == null
      ? ""
      : cli
        ? `≈ ${fmtTokens(row.tokens)}`
        : fmtTokens(row.tokens);
  const images = row.images > 0 ? countText({ one: "1 张图片", many: "{n} 张图片", n: row.images }) : "";
  const number = [tokens, images].filter(Boolean).join(" · ");
  const label = (
    <span className="aia-cx-sl">
      <span className="aia-cx-step-l" title={row.label}>
        {row.label}
      </span>
      {row.detail && <span className="aia-cx-sd">{` · ${row.detail}`}</span>}
    </span>
  );
  const canOpen = row.hasContext && !row.running;
  return (
    <div className="aia-cx-step" data-open={open || undefined}>
      {canOpen ? (
        <button type="button" className="aia-cx-srow" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((value) => !value)}>
          <ChevronRight size={12} className="aia-cx-chev" aria-hidden />
          {label}
          <span className="aia-cx-n">{number}</span>
        </button>
      ) : (
        <div className="aia-cx-srow is-static">
          <span className="aia-cx-chev-sp" aria-hidden="true" />
          {label}
          <span className="aia-cx-n">{number}</span>
        </div>
      )}
      {open && (
        <div className="aip-ctx aia-cx-ctx" id={id} role="group" aria-label={t("交给 AI 的内容")}>
          <RevealLink turnId={turnId} toolCallId={row.toolCallId} />
          <RowContext members={row.members} page={page} paged={row.paged} turnId={turnId} />
        </div>
      )}
      {!canOpen && !row.running && (
        <div className="aia-cx-srow-acts">
          <RevealLink turnId={turnId} toolCallId={row.toolCallId} />
        </div>
      )}
    </div>
  );
};
