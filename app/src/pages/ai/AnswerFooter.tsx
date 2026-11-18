/**
 * M4 Answer：回答页脚（规格 §5.6；D03 §3.5）、跟进建议（§5.8 FollowUps）。
 * - 左：「来源 **5 张截图 · 4 段动态** ›」（ghost）：右栏开着 → 切到「来源」、滚到本轮那一组并闪一下
 *   （layout.requestFocusSources）；右栏关着 → 原地展开来源（SourcesSection：动态 Day One 行、截图网格、说明行）：
 *   AI 放了时间带（timeline-v1）时在那个块里（TimelineBlock，带加高到 48px），没有时在正文上方（TurnAnchor），并把它滚进视口；
 *   键盘触发的把焦点移到来源头的标题。
 *   完成态点时间带、焦点在回答上按 S 都是同一个动作（useToggleAnswerSources）。
 * - 右：只在最后一条常驻，其他回答悬停 / 键盘聚焦时才出现：复制 · 重新回答 · ⋯（导出这条为 Markdown / 存为快捷任务 /
 *   查看这一轮的模型上下文（layout.showContext：右栏「本对话详情」里的「模型上下文」选中这一轮）/ 本条详情）。
 *   「定时运行这个问题…」是 P2，不做。token 统计不常驻（本条详情里看）。
 *   工具没能启动、没有回答的那一轮（本机 CLI，isNoAnswerTurn）不出页脚：只留过程行的「重试 ›」。
 * - FollowUps：只在最后一条回答下、跑完之后，最多 3 个 outline 胶囊（高 28，concept 偏差 3）；
 *   点了直接发（composer.send），按住 Alt 点击只填进输入框。来源：回答末尾的 followups-v1 块（落库了，重开也在），
 *   runtime suggestions 作补充。
 *
 * 导出契约：AnswerFooter（无 props，读当前消息）、FollowUps、extractFollowUps、parseFollowUps、cleanAnswerText、sourcesLabel、
 * isNoAnswerTurn。另外导出 useToggleAnswerSources / sourceStripStore / setSourceStripOpen（页脚按钮、S 键、完成态点时间带共用的开合）、
 * sourcesRevealStore（展开之后滚进视口 / 移焦点，落点那一边的 useSourcesReveal 消费）、SourcesButton、originalsOf；
 * sourcesPresentStore / useHasSources（这一轮有没有来源可看：页脚发布，S 键和完成态点时间带只在有时才动）、isTurnBusy（运行中 / 等确认）、
 * ContextMenuItem / turnIndexOf（⋯ 菜单「查看这一轮的模型上下文」，给单测）。
 * D03：原来页脚下的原地来源块（SourceStrip）由回答顶部的 SourcesSection 取代，已删。
 */
import { useEffect, useRef, useState, type FC, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { getExternalStoreMessages, useAui, useAuiState } from "@assistant-ui/react";
import { ArrowRight, BookmarkPlus, Check, ChevronRight, ChevronUp, Copy, Download, Info, Layers, MoreHorizontal, RefreshCw } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { MAX_FOLLOWUPS } from "../../ai/renderLimits";
import type { ChatMessageMeta } from "./types";
import { createStore, useAiPage, useEscapeLayer, useStoreSelector, type LayoutApi } from "./context";
import { useTurnEvidence } from "./useEvidence";
import { readQueryContext } from "./queryContext";
import { saveTemplate } from "./templates";
import { formatDuration as formatElapsed } from "./toolPresenter";
import "./answer.css";
// 页脚 / 来源 / 跟进建议的样式（D03：P0 从 answer.css 原样搬出，层叠顺序不变；之后归来源这一块）
import "./sources.css";

/* =====================================================================
   跟进建议：解析
   ===================================================================== */

const FOLLOWUPS_BLOCK = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*followups-v1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/gi;

const cleanFollowUp = (value: unknown): string => {
  if (typeof value !== "string") return "";
  return value
    .replace(/[[【]\s*(?:frame|seg|web)\s*[:：][^\]】]*[\]】]/gi, "")
    .replace(/[[【]\s*app\s*[:：]\s*([^\]|｜】]+)[^\]】]*[\]】]/gi, "$1")
    .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, "")
    .replace(/^["'“‘「]+|["'”’」]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
};

/** 从一段回答正文里取出 followups-v1 块的问题（最多 3 个，去重）。导出给单测 */
export function parseFollowUps(text: string): string[] {
  let body: string | null = null;
  FOLLOWUPS_BLOCK.lastIndex = 0;
  for (let m = FOLLOWUPS_BLOCK.exec(text); m; m = FOLLOWUPS_BLOCK.exec(text)) body = m[2];
  if (body == null) return [];
  let items: unknown[] = [];
  try {
    const parsed = JSON.parse(body.trim());
    const list = Array.isArray(parsed) ? parsed : parsed?.items ?? parsed?.followups ?? parsed?.questions ?? [];
    items = Array.isArray(list) ? list.map((item: any) => (typeof item === "string" ? item : item?.q ?? item?.text ?? item?.prompt ?? item?.question)) : [];
  } catch {
    items = body.split(/\r?\n/);
  }
  const out: string[] = [];
  for (const item of items) {
    const q = cleanFollowUp(item);
    if (q && !out.includes(q)) out.push(q);
    if (out.length >= MAX_FOLLOWUPS) break;
  }
  return out;
}

const messageText = (message: any): string => {
  const parts: any[] = Array.isArray(message?.content) ? message.content : Array.isArray(message?.parts) ? message.parts : [];
  return parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
};

/**
 * runtime suggestions 适配器（F 在 Ai.tsx 里接到 useAISDKRuntime 的 adapters.suggestion）：每轮跑完调用一次，
 * 从最后一条回答的 followups-v1 块取出问题。结果在 useAuiState(s => s.thread.suggestions)。
 * messages 可以是 assistant-ui 的线程消息（content）或 UIMessage（parts）。
 */
export function extractFollowUps(messages: readonly unknown[]): { prompt: string }[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as any;
    if (message?.role === "user") return [];
    if (message?.role !== "assistant") continue;
    return parseFollowUps(messageText(message)).map((prompt) => ({ prompt }));
  }
  return [];
}

/* =====================================================================
   复制 / 导出用的干净正文
   ===================================================================== */

/** 去掉跟进块、时间带块（timeline-v1：对读者没有信息量的 JSON）和证据标记（[app:名称|id] 留名称），给复制、导出用 */
export function cleanAnswerText(text: string): string {
  return text
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*followups-v1[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/gi, "$1")
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*timeline-v1(?![\w-])[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/gi, "$1")
    .replace(/[ \t]*[[【]\s*(?:frame|seg|web)\s*[:：]\s*#?\d[\d\s,，、#]*[\]】]/gi, "")
    .replace(/[[【]\s*app\s*[:：]\s*([^\]|｜】]+?)\s*(?:[|｜][^\]】]*)?[\]】]/gi, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const fileStamp = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
};

/* =====================================================================
   来源开合（页脚按钮、M3 的 S 键、完成态点时间带共用）
   ===================================================================== */

/** 哪些回答原地展开了来源（turnId → true）：TurnAnchor / TimelineBlock 读它，来源头和列表出现（有时间带时带加高） */
export const sourceStripStore = createStore<Readonly<Record<string, boolean>>>({});

/**
 * 刚原地展开了来源、要落点那一边（TurnAnchor 或 TimelineBlock 的 useSourcesReveal）做的事：把来源滚进视口（页脚在回答末尾）；
 * focus = 键盘触发的（页脚按钮按 Enter / 空格、S 键），焦点移到来源头的标题。做完就清掉
 */
export const sourcesRevealStore = createStore<{ turnId: string; focus: boolean; seq: number } | null>(null);
let revealSeq = 0;

export function setSourceStripOpen(turnId: string, open: boolean) {
  sourceStripStore.set((prev) => {
    if (!!prev[turnId] === open) return prev;
    const next = { ...prev };
    if (open) next[turnId] = true;
    else delete next[turnId];
    return next;
  });
}

export type ToggleSourcesOptions = {
  /** 键盘触发的：展开后焦点移到来源头的标题 */
  focus?: boolean;
};

/**
 * 运行中或等确认（requires-action：configure_mcp_server 等用户批准）：来源不展开、页脚不出「来源 ›」、S 键不响应。
 * TurnAnchor、时间带模型（useTurnStrip 的 running）、页脚、S 键同一个口径——等确认时按了也展不开，批准之后才突然弹出来
 */
export const isTurnBusy = (type: string | null | undefined): boolean => type === "running" || type === "requires-action";

/**
 * 哪些回答有来源可看（turnId → true）：页脚算出来的「来源 N 张截图 · N 段动态」不为空、跑完了、不是没回答的那一轮。
 * 页脚按钮、S 键、完成态点时间带用同一个条件：页脚不出「来源 ›」时，另外两个入口也不展开一个空的来源区
 */
export const sourcesPresentStore = createStore<Readonly<Record<string, boolean>>>({});

export function setSourcesPresent(turnId: string, present: boolean) {
  if (!turnId) return;
  sourcesPresentStore.set((prev) => {
    if (!!prev[turnId] === present) return prev;
    const next = { ...prev };
    if (present) next[turnId] = true;
    else delete next[turnId];
    return next;
  });
}

/** 这一轮有没有来源可看（页脚发布的 sourcesPresentStore） */
export function useHasSources(turnId: string): boolean {
  return useStoreSelector(sourcesPresentStore, (all) => !!all[turnId]);
}

/** 开 / 关：关着时只有这一轮有来源（sourcesPresentStore）才打开；返回动了没有 */
function toggleSources(layout: LayoutApi, turnId: string, opts: ToggleSourcesOptions = {}): boolean {
  const open = !sourceStripStore.get()[turnId];
  if (open && !sourcesPresentStore.get()[turnId]) return false;
  if (layout.asideOpen) {
    layout.openAside("sources");
    layout.requestFocusSources(turnId);
    return true;
  }
  setSourceStripOpen(turnId, open);
  if (open) sourcesRevealStore.set({ turnId, focus: !!opts.focus, seq: ++revealSeq });
  return true;
}

/**
 * 「看本轮来源」：右栏开着 → 切到来源并闪这一轮；关着 → 在回答顶部时间带那里原地开合来源（TurnAnchor）。
 * AiAssistantMessage（M3）焦点在回答上按 S、完成态点时间带（TurnAnchor 传给 TurnTimeStrip 的 onOpenSources）也调它
 * （和点页脚按钮同一个动作）。opts.focus：键盘触发，展开后焦点移到来源头的标题
 */
export function useToggleAnswerSources(): (turnId: string, opts?: ToggleSourcesOptions) => boolean {
  const { layout } = useAiPage();
  return (turnId: string, opts?: ToggleSourcesOptions) => toggleSources(layout, turnId, opts);
}

/* =====================================================================
   页脚
   ===================================================================== */

const countLabel = (n: number, one: string, many: string) => (n === 1 ? t(one) : tf(many, { n }));

/**
 * 工具没能启动、这一轮没有回答（本机 CLI，cliTools = off，一个字都没写）：页脚整个不出。复制 / 导出只会拿到空的回答，
 * 「重新回答」和过程行的「重试 ›」是同一件事——这一轮只留「重试 ›」。originals 是这一轮背后的原始 UIMessage
 */
export function isNoAnswerTurn(originals: readonly any[]): boolean {
  const meta = originals[originals.length - 1]?.metadata as ChatMessageMeta | undefined;
  if (meta?.cliTools !== "off") return false;
  return !originals.some((m) => (Array.isArray(m?.parts) ? m.parts : []).some((part: any) => part?.type === "text" && String(part.text ?? "").trim()));
}

export function sourcesLabel(ev: { frames: number; segments: number; web: number }): string {
  return [
    ev.frames ? countLabel(ev.frames, "1 张截图", "{n} 张截图") : "",
    ev.segments ? countLabel(ev.segments, "1 段动态", "{n} 段动态") : "",
    ev.web ? countLabel(ev.web, "1 条网页", "{n} 条网页") : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export const AnswerFooter: FC = () => {
  useT();
  const page = useAiPage();
  const turn = useTurnEvidence();
  const isLast = useAuiState((s: any) => !!s.optional?.message?.isLast);
  const stripOpen = useStoreSelector(sourceStripStore, (open) => !!open[turn.turnId]);
  const noAnswer = useAuiState((s: any) => isNoAnswerTurn(originalsOf(s.optional?.message)));
  const busy = useAuiState((s: any) => isTurnBusy(s.optional?.message?.status?.type));
  const asideOpen = page.layout.asideOpen;
  // 右栏开了以后来源在右栏里看：收起原地展开的来源
  useEffect(() => {
    if (asideOpen && stripOpen) setSourceStripOpen(turn.turnId, false);
  }, [asideOpen, stripOpen, turn.turnId]);

  const counts = { frames: turn.frames.length + turn.pendingFrameIds.length, segments: turn.segments.length, web: turn.web.length };
  const label = sourcesLabel(counts);
  // 有没有来源可看：发布给 S 键和完成态的时间带（和下面这个按钮同一个条件）
  const present = !!label && !busy && !noAnswer;
  useEffect(() => {
    setSourcesPresent(turn.turnId, present);
  }, [turn.turnId, present]);
  useEffect(() => () => setSourcesPresent(turn.turnId, false), [turn.turnId]);

  if (turn.running || noAnswer) return null;
  const expanded = stripOpen && !asideOpen;
  return (
    <div className="aim-foot-wrap">
      <div className="aim-foot">
        {present && (
          <SourcesButton
            label={label}
            expanded={expanded}
            asideOpen={asideOpen}
            // 键盘（Enter / 空格）按的：click 的 detail 是 0 → 展开后焦点移到来源头的标题
            onClick={(event) => toggleSources(page.layout, turn.turnId, { focus: event.detail === 0 })}
          />
        )}
        <span className="aim-sp" />
        <AnswerActions pinned={isLast} turnId={turn.turnId} />
      </div>
      <FollowUps />
    </div>
  );
};

/** 页脚「来源 **5 张截图 · 4 段动态** ›」（原地展开着时 ⌃）。导出给单测 */
export const SourcesButton: FC<{ label: string; expanded: boolean; asideOpen: boolean; onClick(event: ReactMouseEvent<HTMLButtonElement>): void }> = ({
  label,
  expanded,
  asideOpen,
  onClick,
}) => (
  <button
    type="button"
    className={`aim-q${expanded ? " is-on" : ""}`}
    title={asideOpen ? t("在右栏「来源」里看本轮") : expanded ? t("收起来源") : t("在这里展开来源")}
    aria-expanded={asideOpen ? undefined : expanded}
    onClick={onClick}
  >
    <span className="aim-q-text">
      {t("来源")} <b>{label}</b>
    </span>
    {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
  </button>
);

/* ---------------- 右侧操作 ---------------- */

type Menu = null | "more" | "details";

function useOutsideClose(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open, ref, close]);
}

/**
 * 这条回答是第几轮（和「本对话详情」的 assistantTurns 同一个轮号：线程里一条 assistant 消息就是一轮，压缩摘要 sum_ 不算）。
 * 「查看这一轮的模型上下文」带上它：保存之后消息 id 会从 nanoid 变成 db_，按 id 找不到时按轮号找（spec F19）。导出给单测
 */
export function turnIndexOf(messages: readonly any[] | undefined, id: string | undefined): number | undefined {
  if (!messages || !id) return undefined;
  let index = 0;
  for (const message of messages) {
    if (message?.role !== "assistant" || String(message.id ?? "").startsWith("sum_")) continue;
    index += 1;
    if (message.id === id) return index;
  }
  return undefined;
}

/** ⋯ 菜单里「查看这一轮的模型上下文」：打开右栏「本对话详情」并选中这一轮；键盘触发的（click 的 detail 是 0）焦点移到那一节的标题。导出给单测 */
export const ContextMenuItem: FC<{ turnId: string; index: number | undefined; onPick(): void }> = ({ turnId, index, onPick }) => {
  const { layout } = useAiPage();
  return (
    <button
      type="button"
      role="menuitem"
      className="sh-cmd-item"
      onClick={(event) => {
        onPick();
        layout.showContext(turnId, { focus: event.detail === 0, ...(index != null ? { index } : {}) });
      }}
    >
      <Layers size={14} className="sh-cmd-ic" aria-hidden />
      <span className="sh-cmd-name">{t("查看这一轮的模型上下文")}</span>
    </button>
  );
};

function AnswerActions({ pinned, turnId }: { pinned: boolean; turnId: string }) {
  const page = useAiPage();
  const aui = useAui();
  const threadRunning = useAuiState((s: any) => !!s.optional?.thread?.isRunning);
  const turnIndex = useAuiState((s: any) => turnIndexOf(s.optional?.thread?.messages, s.optional?.message?.id));
  const [copied, setCopied] = useState(false);
  const [menu, setMenu] = useState<Menu>(null);
  const [up, setUp] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const close = useRef(() => setMenu(null)).current;
  useEscapeLayer(menu !== null, close);
  useOutsideClose(menu !== null, wrapRef, close);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copyText = () => cleanAnswerText(String(aui.message().getCopyText() ?? ""));

  const openMenu = (next: Menu) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    // 页脚贴着输入框：下面放不下就往上开（菜单四项约 260px 高）
    setUp(!!rect && rect.bottom + 260 > window.innerHeight);
    setMenu((current) => (current === next ? null : next));
  };

  const exportMarkdown = () => {
    close();
    const list = originalsOf(aui.message().getState());
    const meta = list[list.length - 1]?.metadata as ChatMessageMeta | undefined;
    downloadText(`answer-${fileStamp(meta?.finishedAt ?? Date.now())}.md`, `${copyText()}\n`);
  };

  const saveAsTask = () => {
    close();
    const question = previousUserMessage(aui);
    const text = question ? messageText(question).trim() : "";
    if (!text) {
      page.toast.show({ text: t("没能存为快捷任务"), kind: "error" });
      return;
    }
    const original = question ? originalsOf(question)[0] ?? null : null;
    const chips = readQueryContext(original)?.chips?.map(({ id: _id, ...chip }) => chip);
    let saved: unknown = null;
    try {
      saved = saveTemplate({ title: text.length > 24 ? `${text.slice(0, 24)}…` : text, text, ...(chips?.length ? { chips: chips as any } : {}) });
    } catch {
      saved = null;
    }
    page.toast.show(saved ? { text: t("已存为快捷任务") } : { text: t("没能存为快捷任务"), kind: "error" });
  };

  return (
    <div ref={wrapRef} className="aim-actions sh-popwrap" data-pinned={pinned || menu !== null || undefined}>
      <button
        type="button"
        className="aim-ib"
        title={copied ? t("已复制") : t("复制")}
        aria-label={copied ? t("已复制") : t("复制")}
        onClick={() => {
          void navigator.clipboard?.writeText(copyText()).then(() => setCopied(true), () => {});
        }}
      >
        {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </button>
      <button
        type="button"
        className="aim-ib"
        title={t("重新回答")}
        aria-label={t("重新回答")}
        disabled={threadRunning}
        onClick={() => aui.message().reload()}
      >
        <RefreshCw size={16} aria-hidden />
      </button>
      <button
        type="button"
        className={`aim-ib${menu ? " is-on" : ""}`}
        title={t("更多")}
        aria-label={t("更多")}
        aria-haspopup="menu"
        aria-expanded={menu === "more"}
        onClick={() => openMenu("more")}
      >
        <MoreHorizontal size={16} aria-hidden />
      </button>
      {menu === "more" && (
        <div className={`sh-pop sh-pop-end aim-menu${up ? " is-up" : ""}`} role="menu">
          <div className="sh-cmd-list">
            <button type="button" role="menuitem" className="sh-cmd-item" onClick={exportMarkdown}>
              <Download size={14} className="sh-cmd-ic" aria-hidden />
              <span className="sh-cmd-name">{t("导出这条为 Markdown")}</span>
            </button>
            <button type="button" role="menuitem" className="sh-cmd-item" onClick={saveAsTask}>
              <BookmarkPlus size={14} className="sh-cmd-ic" aria-hidden />
              <span className="sh-cmd-name">{t("存为快捷任务")}</span>
            </button>
            <ContextMenuItem turnId={turnId} index={turnIndex} onPick={close} />
            <button type="button" role="menuitem" className="sh-cmd-item" onClick={() => openMenu("details")}>
              <Info size={14} className="sh-cmd-ic" aria-hidden />
              <span className="sh-cmd-name">{t("本条详情")}</span>
            </button>
          </div>
        </div>
      )}
      {menu === "details" && <AnswerDetails up={up} />}
    </div>
  );
}

/** 这条回答前面那条用户消息（线程消息） */
function previousUserMessage(aui: any): any | null {
  try {
    const id = aui.message().getState()?.id;
    const messages: any[] = aui.thread().getState()?.messages ?? [];
    const index = messages.findIndex((m) => m?.id === id);
    for (let i = index - 1; i >= 0; i -= 1) if (messages[i]?.role === "user") return messages[i];
  } catch {
    /* 拿不到就当没有 */
  }
  return null;
}

/** 线程消息背后的原始 UIMessage（读 data part / metadata 用） */
export function originalsOf(message: any): any[] {
  try {
    return message ? [...getExternalStoreMessages<any>(message)] : [];
  } catch {
    return [];
  }
}

const fmtTokens = (n: number | undefined) => {
  if (n == null || !Number.isFinite(n)) return "–";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

/** 本条详情：模型 · 用量 · 用时（MessageStats 不再常驻，§5.6） */
function AnswerDetails({ up }: { up: boolean }) {
  // metadata 在原始 UIMessage 上（合并的一轮取最后一条：本轮结束时写的用量和结束时刻在它身上）
  const info = useAuiState((s: any) => {
    const list = originalsOf(s.optional?.message);
    return list[list.length - 1]?.metadata as ChatMessageMeta | undefined;
  });
  const usage = info?.usage;
  // 「3 分 11 秒」（和过程行同一种写法；不再写「191 秒」），至少 1 秒
  const elapsed = info?.startedAt && info?.finishedAt ? formatElapsed(Math.max(1000, info.finishedAt - info.startedAt)) : null;
  const model = [info?.providerName, info?.model].filter(Boolean).join(" · ");
  const hasUsage = !!usage && (usage.inputTokens != null || usage.outputTokens != null);
  return (
    <div className={`sh-pop sh-pop-end aim-details${up ? " is-up" : ""}`} role="dialog" aria-label={t("本条详情")}>
      <div className="aim-details-h">{t("本条详情")}</div>
      <dl className="aim-details-grid">
        {model && (
          <>
            <dt>{t("模型")}</dt>
            <dd>{model}</dd>
          </>
        )}
        {elapsed && (
          <>
            <dt>{t("用时")}</dt>
            <dd>{elapsed}</dd>
          </>
        )}
        <dt>{t("用量")}</dt>
        <dd>
          {hasUsage ? (
            <>
              {`${t("输入")} ${fmtTokens(usage!.inputTokens)} · ${t("输出")} ${fmtTokens(usage!.outputTokens)}`}
              {usage!.cacheReadTokens ? ` · ${t("缓存")} ${fmtTokens(usage!.cacheReadTokens)}` : ""}
              {usage!.costUsd != null ? ` · ${tf("约 {cost}", { cost: `$${usage!.costUsd < 0.01 ? usage!.costUsd.toFixed(4) : usage!.costUsd.toFixed(2)}` })}` : ""}
            </>
          ) : (
            t("这条回答没有记录用量")
          )}
        </dd>
      </dl>
    </div>
  );
}

/* =====================================================================
   跟进建议
   ===================================================================== */

const EMPTY: readonly { prompt: string }[] = [];

/** 跟进建议（只在最后一条回答下、跑完之后） */
export const FollowUps: FC = () => {
  useT();
  const page = useAiPage();
  const isLast = useAuiState((s: any) => !!s.optional?.message?.isLast);
  const running = useAuiState((s: any) => !!s.optional?.thread?.isRunning || s.optional?.message?.status?.type === "running");
  const content = useAuiState((s: any) => s.optional?.message?.content);
  const suggestions = useAuiState((s: any) => (s.optional?.thread?.suggestions as readonly { prompt: string }[] | undefined) ?? EMPTY);
  if (!isLast || running) return null;
  const own = parseFollowUps(messageText({ content }));
  const items = own.length > 0 ? own : suggestions.map((s) => cleanFollowUp(s?.prompt)).filter(Boolean).slice(0, MAX_FOLLOWUPS);
  if (items.length === 0) return null;
  const pick = (e: ReactMouseEvent, text: string) => {
    if (e.altKey) {
      page.composer.setText(text);
      page.composer.focus();
    } else page.composer.send(text);
  };
  return (
    <div className="aim-follow" role="group" aria-label={t("接着问")}>
      {items.map((text) => (
        <button key={text} type="button" className="aim-fu" title={t("点击直接发送 · 按住 Alt 点击只填进输入框")} onClick={(e) => pick(e, text)}>
          <ArrowRight size={14} aria-hidden />
          <span className="aim-fu-t">{text}</span>
        </button>
      ))}
    </div>
  );
};

