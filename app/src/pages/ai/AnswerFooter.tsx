/**
 * M4 Answer：回答页脚（规格 §5.6）、原地来源条（SourceStrip）、跟进建议（§5.8 FollowUps）。
 * - 左：[▤ 7 张截图 · 4 段动态 · 1 条网页]（ghost）：右栏开着 → 切到「来源」、滚到本轮那一组并闪一下
 *   （layout.requestFocusSources）；右栏关着 → 页脚下原地展开 SourceStrip：贴边的分节列表（不套卡片）——
 *   截图（3 列网格，704 宽时每张 229×129，图注「图 n · 时刻 · 应用」，顺序同 figureList：先按编号、再按时间；先显示 9 张）、
 *   动态（一段一行：时间段 · 去掉开头重复时间的标题（两行）· 应用图标）、网页记录（域名 · 标题 · 停留时长）。
 *   P1 的「用到 N 条记得的事」不做。
 * - 右：只在最后一条常驻，其他回答悬停 / 键盘聚焦时才出现：复制 · 重新回答 · ⋯（导出这条为 Markdown / 存为快捷任务 / 本条详情）。
 *   「定时运行这个问题…」是 P2，不做。token 统计不常驻（本条详情里看）。
 *   工具没能启动、没有回答的那一轮（本机 CLI，isNoAnswerTurn）不出页脚：只留过程行的「重试 ›」。
 * - FollowUps：只在最后一条回答下、跑完之后，最多 3 个 outline 胶囊（高 28，concept 偏差 3）；
 *   点了直接发（composer.send），按住 Alt 点击只填进输入框。来源：回答末尾的 followups-v1 块（落库了，重开也在），
 *   runtime suggestions 作补充。
 *
 * 导出契约：AnswerFooter（无 props，读当前消息）、SourceStrip、FollowUps、extractFollowUps。
 * 另外导出 useToggleAnswerSources / sourceStripStore（M3 的 S 键：和点页脚按钮同一个动作）。
 */
import { useEffect, useRef, useState, type FC, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { getExternalStoreMessages, useAui, useAuiState } from "@assistant-ui/react";
import {
  ArrowRight,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  Globe,
  Info,
  Layers,
  Maximize2,
  MoreHorizontal,
  RefreshCw,
} from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { t, tf, useT } from "../../i18n";
import type { ChatMessageMeta } from "./types";
import { createStore, useAiPage, useEscapeLayer, useStoreSelector, type LayoutApi } from "./context";
import { evidenceKey } from "./types";
import { AppGlyph, evidenceRange, evidenceStamp } from "./EvidencePreview";
import { useHoverLink, useTurnEvidence, type TurnContextValue } from "./useEvidence";
import { readQueryContext } from "./queryContext";
import { saveTemplate } from "./templates";
import { formatDuration as formatElapsed } from "./toolPresenter";
import "./answer.css";

/* =====================================================================
   跟进建议：解析
   ===================================================================== */

const FOLLOWUPS_BLOCK = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*followups-v1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)/gi;
const MAX_FOLLOWUPS = 3;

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

/** 去掉跟进块和证据标记（[app:名称|id] 留名称），给复制、导出用 */
export function cleanAnswerText(text: string): string {
  return text
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*followups-v1[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/gi, "$1")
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
   来源条开合（页脚按钮和 M3 的 S 键共用）
   ===================================================================== */

/** 哪些回答下面展开了来源条（turnId → true） */
export const sourceStripStore = createStore<Readonly<Record<string, boolean>>>({});

export function setSourceStripOpen(turnId: string, open: boolean) {
  sourceStripStore.set((prev) => {
    if (!!prev[turnId] === open) return prev;
    const next = { ...prev };
    if (open) next[turnId] = true;
    else delete next[turnId];
    return next;
  });
}

function toggleSources(layout: LayoutApi, turnId: string) {
  if (layout.asideOpen) {
    layout.openAside("sources");
    layout.requestFocusSources(turnId);
    return;
  }
  setSourceStripOpen(turnId, !sourceStripStore.get()[turnId]);
}

/**
 * 「看本轮来源」：右栏开着 → 切到来源并闪这一轮；关着 → 开合页脚下的来源条。
 * AiAssistantMessage（M3）焦点在回答上按 S 时也调它（和点页脚按钮同一个动作）。
 */
export function useToggleAnswerSources(): (turnId: string) => void {
  const { layout } = useAiPage();
  return (turnId: string) => toggleSources(layout, turnId);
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
  const asideOpen = page.layout.asideOpen;
  // 右栏开了以后来源在右栏里看：收起原地的来源条
  useEffect(() => {
    if (asideOpen && stripOpen) setSourceStripOpen(turn.turnId, false);
  }, [asideOpen, stripOpen, turn.turnId]);

  if (turn.running || noAnswer) return null;
  const counts = { frames: turn.frames.length + turn.pendingFrameIds.length, segments: turn.segments.length, web: turn.web.length };
  const label = sourcesLabel(counts);
  const expanded = stripOpen && !asideOpen;
  return (
    <div className="aim-foot-wrap">
      <div className="aim-foot">
        {label && (
          <button
            type="button"
            className={`aim-q${expanded ? " is-on" : ""}`}
            title={asideOpen ? t("在右栏「来源」里看本轮") : expanded ? t("收起来源") : t("在这里展开来源")}
            aria-expanded={asideOpen ? undefined : expanded}
            onClick={() => toggleSources(page.layout, turn.turnId)}
          >
            <Layers size={14} aria-hidden />
            <span className="aim-q-text">{label}</span>
            {!asideOpen && (expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />)}
          </button>
        )}
        <span className="aim-sp" />
        <AnswerActions pinned={isLast} />
      </div>
      {expanded && <SourceStrip turnId={turn.turnId} onClose={() => setSourceStripOpen(turn.turnId, false)} />}
      <FollowUps />
    </div>
  );
};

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

function AnswerActions({ pinned }: { pinned: boolean }) {
  const page = useAiPage();
  const aui = useAui();
  const threadRunning = useAuiState((s: any) => !!s.optional?.thread?.isRunning);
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
    // 页脚贴着输入框：下面放不下就往上开
    setUp(!!rect && rect.bottom + 220 > window.innerHeight);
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
function originalsOf(message: any): any[] {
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
   原地来源块（右栏关着时）
   ===================================================================== */

/** 截图先显示几张（更多的点「显示全部 n 张」）：704 宽的正文栏下是两行，每行 4 张 */
const SRC_SHOTS = 8;
/** 动态行最多画几个应用图标（多的写 +N） */
const SRC_APPS = 3;

/** 右栏关着时页脚下原地展开的来源块（导出名不变） */
export const SourceStrip: FC<{ turnId: string; onClose?: () => void }> = ({ turnId, onClose }) => {
  useT();
  const page = useAiPage();
  const turn = useTurnEvidence(turnId);
  const [allShots, setAllShots] = useState(false);
  const linkEnabled = !turn.running;
  // 和正文的大图、查看器同一份列表：先有编号的（按编号），再按时间
  const frames = turn.figureList.length > 0 ? turn.figureList : turn.frames;
  const open = (frame: FrameRow) => page.nav.openViewer(frame, frames, turn.highlight ? { highlight: turn.highlight } : undefined);
  const hiddenCount = turn.missingFrameIds.length;
  const shotCount = frames.length + turn.pendingFrameIds.length;
  const visible = allShots ? frames : frames.slice(0, SRC_SHOTS);
  // 还在确认的帧：同尺寸占位格（不加载像素），排在能显示的后面
  const pending = allShots ? turn.pendingFrameIds : turn.pendingFrameIds.slice(0, Math.max(0, SRC_SHOTS - visible.length));
  return (
    <section className="aim-src" aria-label={t("本回答的来源")}>
      {(shotCount > 0 || hiddenCount > 0) && (
        <div className="aim-src-sec">
          <div className="aim-src-h">
            <span className="aim-src-lab">{t("截图")}</span>
            <span className="aim-src-n">{shotCount}</span>
            <span className="aim-sp" />
            {frames.length > 0 && (
              <button type="button" className="aim-link" onClick={() => open(frames[0])}>
                <Maximize2 size={14} aria-hidden />
                {t("逐张查看")}
              </button>
            )}
          </div>
          {shotCount > 0 && (
            <div className="aim-src-shots">
              {visible.map((frame) => (
                <SrcShot key={frame.id} turn={turn} frame={frame} linkEnabled={linkEnabled} onOpen={open} />
              ))}
              {pending.map((id) => (
                <div key={`p${id}`} className="aim-src-shot is-pending" aria-hidden>
                  <span className="aim-src-img" />
                  <span className="aim-src-cap">{t("正在确认截图…")}</span>
                </div>
              ))}
            </div>
          )}
          {!allShots && shotCount > SRC_SHOTS && (
            <button type="button" className="aim-link aim-src-all" onClick={() => setAllShots(true)}>
              {tf("显示全部 {n} 张", { n: shotCount })}
            </button>
          )}
          {hiddenCount > 0 && <div className="aim-src-note">{tf("{n} 张截图已删除或不显示", { n: hiddenCount })}</div>}
        </div>
      )}
      {turn.segments.length > 0 && (
        <div className="aim-src-sec">
          <div className="aim-src-h">
            <span className="aim-src-lab">{t("动态")}</span>
            <span className="aim-src-n">{turn.segments.length}</span>
          </div>
          <ul className="aim-src-segs">
            {turn.segments.map((segment) => (
              <li key={segment.id}>
                <SrcSegment turnId={turn.turnId} segment={segment} linkEnabled={linkEnabled} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {turn.web.length > 0 && (
        <div className="aim-src-sec">
          <div className="aim-src-h">
            <span className="aim-src-lab">{t("网页记录")}</span>
            <span className="aim-src-n">{turn.web.length}</span>
          </div>
          <ul className="aim-src-segs">
            {turn.web.map((item) => (
              <li key={item.id}>
                <SrcWeb turnId={turn.turnId} item={item} linkEnabled={linkEnabled} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {!page.layout.asideOpen && (
        <div className="aim-src-ft">
          <button
            type="button"
            className="aim-link"
            onClick={() => {
              page.layout.openAside("sources");
              page.layout.requestFocusSources(turn.turnId);
              onClose?.();
            }}
          >
            {t("在右栏查看 ›").replace(/\s*›$/, "")}
            <ChevronRight size={14} aria-hidden />
          </button>
        </div>
      )}
    </section>
  );
};

function SrcShot({ turn, frame, linkEnabled, onOpen }: { turn: TurnContextValue; frame: FrameRow; linkEnabled: boolean; onOpen: (frame: FrameRow) => void }) {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turn.turnId, "frame", frame.id), { enabled: linkEnabled });
  const app = page.appName(frame.appId);
  // 和正文的大图、右栏「来源」同一种写法：今天的只写「16:21」，别的日子带日期「11/14 16:21」
  const time = evidenceStamp(frame.capturedAt);
  const no = turn.figureNo(frame.id);
  const label =
    no != null
      ? app
        ? tf("图 {n} · 截图 {time} · {app}", { n: no, time, app })
        : tf("图 {n} · 截图 {time}", { n: no, time })
      : app
        ? tf("截图 {time} · {app}", { time, app })
        : tf("截图 {time}", { time });
  return (
    <button type="button" className={`aim-src-shot${hovered ? " is-linked" : ""}`} aria-label={label} title={label} onClick={() => onOpen(frame)} {...bind}>
      <FrameThumbnail frame={frame} maxDim={480} className="aim-src-img" />
      {/* 小卡（约 170 宽）：编号 + 时刻，应用只放图标靠尾（应用名在 title / 读屏标签里，不截成「Electr…」） */}
      <span className="aim-src-cap">
        {no != null && <span className="aim-src-no">{tf("图 {n}", { n: no })}</span>}
        <span className="aim-src-time">{time}</span>
        {app && (
          <span className="aim-src-app" aria-hidden>
            <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={app} size={14} />
          </span>
        )}
      </span>
    </button>
  );
}

function SrcSegment({ turnId, segment, linkEnabled }: { turnId: string; segment: TurnContextValue["segments"][number]; linkEnabled: boolean }) {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "seg", segment.id), { enabled: linkEnabled });
  const { requestIcons } = page;
  const apps = segment.appIds ?? [];
  const missing = apps.slice(0, SRC_APPS).filter((id) => !page.icons[id]);
  const missingKey = missing.join(",");
  useEffect(() => {
    if (missingKey) requestIcons?.(missingKey.split(","));
  }, [missingKey, requestIcons]);
  // 别的日子的动态带日期（同证据标记的写法）
  const range = evidenceRange(segment.startTime, segment.endTime);
  return (
    <button
      type="button"
      className={`aim-src-seg${hovered ? " is-linked" : ""}`}
      title={t("在动态里打开这一段")}
      onClick={() => page.nav.openSegment(segment.day, segment.id)}
      {...bind}
    >
      <span className="aim-src-seg-time">{range}</span>
      {segment.title ? (
        <span className="aim-src-seg-t" title={segment.title}>
          {segment.title}
        </span>
      ) : (
        <span className="aim-src-seg-none">{t("这段动态的标题不显示")}</span>
      )}
      {apps.length > 0 && (
        <span className="aim-src-seg-apps">
          {/* 16px：没有图标时是首字母方块（比一排一样的窗口图标好认） */}
          {apps.slice(0, SRC_APPS).map((id) => (
            <span key={id} title={page.appName(id) || undefined} className="aim-src-seg-app">
              <AppGlyph icon={page.icons[id]} name={page.appName(id) || id} size={16} />
            </span>
          ))}
          {apps.length > SRC_APPS && <span className="aim-src-more">+{apps.length - SRC_APPS}</span>}
        </span>
      )}
    </button>
  );
}

function SrcWeb({ turnId, item, linkEnabled }: { turnId: string; item: TurnContextValue["web"][number]; linkEnabled: boolean }) {
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "web", item.id), { enabled: linkEnabled });
  const minutes = item.dwellMs ? Math.max(1, Math.round(item.dwellMs / 60_000)) : 0;
  const web = /^https?:\/\//i.test(item.url);
  const body = (
    <>
      <Globe size={14} aria-hidden className="aim-src-globe" />
      <span className="aim-src-web-t">{[item.domain, item.title].filter(Boolean).join(" · ")}</span>
      {minutes > 0 ? <span className="aim-src-web-m">{tf("停留 {n} 分钟", { n: minutes })}</span> : <span />}
    </>
  );
  return web ? (
    <a className={`aim-src-web${hovered ? " is-linked" : ""}`} href={item.url} target="_blank" rel="noopener noreferrer" title={t("用默认浏览器打开")} {...bind}>
      {body}
    </a>
  ) : (
    <span className={`aim-src-web${hovered ? " is-linked" : ""}`} {...bind}>
      {body}
    </span>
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

