/**
 * M2 Aside：右栏「来源」（规格 §7.2）。
 *
 * - 按回答分组，最新的在上（M4 的 useConversationEvidence 已按「最新在前」排好；轮次信息来自 assistantTurns）。
 *   组头：message-square +「第 1 轮 · 15:41」，下一行是问题（两行截断），再下一行「7 张截图 · 4 段动态 · 1 条网页」。
 * - 组内分节：动态（今日动态同款 .ta-ev 竖线时间线，「在动态页打开 ›」）· 截图（两列，「13:22 · [C] Coursera」，「逐张查看」）·
 *   网页记录（「taobao.com · 11/15 15:47 · 停留 6 分钟」）。「产出」是 P2，不做。
 * - 联动：条目用 M4 的 useHoverLink(evidenceKey(turnId, kind, id), { enabled: !busy })，只换中性底（--ta-hl = 一层 hover 墨色）。
 * - 页脚按钮请求「滚到这一轮并闪一下」：读 layout.focusSources（{ messageId, seq }），--ta-hl 600ms。
 * - 运行中本轮实时长出来；截图没加载好时 .frame-thumbnail 自己的 --bg-raised 底就是骨架。不写「进行中」。
 * - 卡底：「在时间线中定位」（最新一轮最早的那张截图 / 那段动态）「导出来源清单」（前端拼 Markdown 下载）。
 *
 * 隐私：这里只显示 M4 的证据登记表给出的帧 / 动态 / 网页（它们已经走过 aiFrames / segmentExclusion / browserExclusion 守卫）；
 * 引用了但取不到的帧（删了或被守卫拦下）只写一个数字，不显示任何内容。截图说明只写时刻和应用名，不写窗口标题。
 *
 * 这个文件顺带放 AI 页共用的格式化小函数（时刻、时段、用时、计数），ChatDetails 和过程区等从这里取。
 */
import { memo, useEffect, useMemo, useRef, useState, type FC } from "react";
import { ChevronRight, Download, Globe, LocateFixed, Maximize2, MessageSquare } from "lucide-react";
import { AiAssistantIcon } from "../../shell/AiIcon";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { AppIcon } from "../../timeline/TodayAside";
import { currentLang, t, tf, useT } from "../../i18n";
import type { FrameRow } from "../../types";
import { assistantTurns, useAiChat, useAiPage, type AssistantTurn } from "./context";
import { evidenceKey, type MessageEvidence, type SegmentEvidence, type WebEvidence } from "./types";
import { useConversationEvidence, useHoverLink } from "./useEvidence";
import { shortDateFrom } from "./dateFormat";
import "./aside.css";

/* =====================================================================
   格式化（来源、本对话详情等共用）
   ===================================================================== */

const pad2 = (n: number) => String(n).padStart(2, "0");

export const startOfLocalDay = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** 24 小时制时刻「15:41」 */
export const fmtClock = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** 今天只写时刻；别的日子写「11/15 13:22」（英文「Nov 15 13:22」）；不是今年再加年份 */
export function fmtWhen(ms: number, now = Date.now()): string {
  if (startOfLocalDay(ms) === startOfLocalDay(now)) return fmtClock(ms);
  return `${shortDateFrom(ms, now)} ${fmtClock(ms)}`;
}

/** 一段时间「11/15 13:05–14:20」：同一天只写一次日期 */
export function fmtSpan(start: number, end: number, now = Date.now()): string {
  const tail = startOfLocalDay(start) === startOfLocalDay(end) ? fmtClock(end) : fmtWhen(end, now);
  return `${fmtWhen(start, now)}–${tail}`;
}

/** 「今天 15:41」「昨天 15:41」「11/15 15:41」 */
export function fmtRelativeWhen(ms: number, now = Date.now()): string {
  const day = startOfLocalDay(ms);
  const today = startOfLocalDay(now);
  if (day === today) return tf("今天 {time}", { time: fmtClock(ms) });
  if (day === startOfLocalDay(today - 1)) return tf("昨天 {time}", { time: fmtClock(ms) });
  return fmtWhen(ms, now);
}

/** 用时（精确到秒）：「14 秒」「1 分 20 秒」「1 小时 5 分」 */
export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return tf("{s} 秒", { s: sec });
  if (sec < 3600) return tf("{m} 分 {s} 秒", { m: Math.floor(sec / 60), s: sec % 60 });
  return tf("{h} 小时 {m} 分", { h: Math.floor(sec / 3600), m: Math.floor((sec % 3600) / 60) });
}

/** 数字按界面语言分组（「18,240」） */
export const fmtInt = (n: number) => new Intl.NumberFormat(currentLang() === "zh" ? "zh-CN" : "en-US").format(Math.round(n));

const plural = (n: number, one: string, many: string) => (n === 1 ? t(one) : tf(many, { n: fmtInt(n) }));
export const shotsLabel = (n: number) => plural(n, "1 张截图", "{n} 张截图");
export const segmentsLabel = (n: number) => plural(n, "1 段动态", "{n} 段动态");
export const webLabel = (n: number) => plural(n, "1 条网页", "{n} 条网页");

/** 「7 张截图 · 4 段动态 · 1 条网页」（只写非零的） */
export function countSummary(frames: number, segments: number, web: number): string {
  const parts: string[] = [];
  if (frames > 0) parts.push(shotsLabel(frames));
  if (segments > 0) parts.push(segmentsLabel(segments));
  if (web > 0) parts.push(webLabel(web));
  return parts.join(" · ");
}

/* =====================================================================
   轮次信息
   ===================================================================== */

/** 一条 UI 消息里的文字（多个 text part 拼起来、压掉多余空白） */
export function messageText(message: any): string {
  return (message?.parts ?? [])
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 这一轮什么时候问的：用户消息的 sentAt，老消息退回 assistant 的 startedAt */
export function turnStartedAt(turn: Pick<AssistantTurn, "user" | "messages">): number | null {
  const sent = turn.user?.metadata?.sentAt;
  if (typeof sent === "number" && sent > 0) return sent;
  for (const message of turn.messages) {
    const started = message?.metadata?.startedAt;
    if (typeof started === "number" && started > 0) return started;
  }
  return null;
}

/** 这一轮在截图文字里搜过的词：从 AI 进入查看器时交给 OCR 高亮（规格 §5.5） */
export function turnSearchTerm(turn: Pick<AssistantTurn, "messages"> | undefined): string | undefined {
  for (const message of turn?.messages ?? []) {
    for (const part of message?.parts ?? []) {
      if (part?.type !== "tool-search_screenshots_ocr") continue;
      const query = typeof part.input?.query === "string" ? part.input.query.trim() : "";
      if (query) return query;
    }
  }
  return undefined;
}

export const evidenceCount = (ev: Pick<MessageEvidence, "frames" | "segments" | "web">) => ev.frames.length + ev.segments.length + ev.web.length;
/**
 * M4 的登记表实际给的是 TurnEvidence（MessageEvidence 加 pendingFrameIds / highlight）；契约类型里没有，这里按可选字段读：
 * pendingFrameIds = 还在补水 / 过守卫的帧（显示骨架，不显示内容），highlight = 本轮在截图文字里搜的词。
 */
type EvidenceExtras = { pendingFrameIds?: number[]; highlight?: string };
const pendingOf = (ev: MessageEvidence) => (ev as MessageEvidence & EvidenceExtras).pendingFrameIds ?? [];
const highlightOf = (ev: MessageEvidence) => (ev as MessageEvidence & EvidenceExtras).highlight;

const hasEvidence = (ev: MessageEvidence) => evidenceCount(ev) > 0 || ev.missingFrameIds.length > 0 || pendingOf(ev).length > 0;

/** 「来源 12」页签上的数：各轮截图、动态、网页之和 */
export const sourcesTotal = (list: readonly MessageEvidence[]) => list.reduce((sum, ev) => sum + evidenceCount(ev), 0);

/* =====================================================================
   导出来源清单（Markdown）
   ===================================================================== */

export type SourceGroupData = {
  turnId: string;
  index: number;
  at: number | null;
  question: string;
  evidence: MessageEvidence;
};

const mdEscape = (text: string) => text.replace(/([\\`*_[\]<>|])/g, "\\$1");

export function sourcesMarkdown(
  title: string,
  groups: readonly SourceGroupData[],
  appName: (id: string | null) => string,
  now = Date.now(),
): string {
  const lines: string[] = [`# ${mdEscape(tf("来源清单 · {title}", { title }))}`, ""];
  for (const group of [...groups].sort((a, b) => a.index - b.index)) {
    const { evidence: ev } = group;
    const head = group.at != null ? tf("第 {n} 轮 · {time}", { n: group.index, time: fmtWhen(group.at, now) }) : tf("第 {n} 轮", { n: group.index });
    lines.push(`## ${mdEscape(head)}`, "");
    if (group.question) lines.push(`> ${mdEscape(group.question)}`, "");
    if (ev.segments.length) {
      lines.push(`### ${t("动态")}`, "");
      for (const seg of ev.segments) {
        const apps = seg.appIds.map((id) => appName(id)).filter(Boolean).join(", ");
        lines.push(`- ${fmtSpan(seg.startTime, seg.endTime, now)} · ${mdEscape(seg.title || t("一段动态"))}${apps ? ` · ${mdEscape(apps)}` : ""}`);
      }
      lines.push("");
    }
    if (ev.frames.length || ev.missingFrameIds.length) {
      lines.push(`### ${t("截图")}`, "");
      for (const frame of ev.frames) lines.push(`- ${fmtWhen(frame.capturedAt, now)} · ${mdEscape(appName(frame.appId))}`);
      if (ev.missingFrameIds.length) lines.push(`- ${missingLabel(ev.missingFrameIds.length)}`);
      lines.push("");
    }
    if (ev.web.length) {
      lines.push(`### ${t("网页记录")}`, "");
      for (const page of ev.web) {
        const name = mdEscape(page.title?.trim() || page.domain || page.url);
        const link = /^https?:\/\//i.test(page.url) ? `[${name}](<${page.url.replace(/>/g, "%3E")}>)` : name;
        const meta = [page.domain, page.visitedAt ? fmtWhen(page.visitedAt, now) : "", page.dwellMs ? dwellLabel(page.dwellMs) : ""].filter(Boolean);
        lines.push(`- ${link}${meta.length ? ` · ${mdEscape(meta.join(" · "))}` : ""}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

const missingLabel = (n: number) => plural(n, "1 张截图已删除", "{n} 张截图已删除");
const dwellLabel = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 1 ? t("停留不到 1 分钟") : tf("停留 {n} 分钟", { n: min });
};

const safeFileName = (title: string) => title.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 80) || "sources";

/** 前端下载一个文本文件（不经过主进程） */
export function downloadTextFile(filename: string, text: string, type = "text/markdown;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const prefersReducedMotion = () => {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
};

/* =====================================================================
   条目
   ===================================================================== */

const SEG_PREVIEW = 4;
const SHOT_PREVIEW = 6;
const WEB_PREVIEW = 4;

type ItemCtx = { turnId: string; linkEnabled: boolean; now: number };

const SegmentItem: FC<ItemCtx & { segment: SegmentEvidence }> = ({ turnId, linkEnabled, now, segment }) => {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "seg", segment.id), { enabled: linkEnabled });
  const apps = segment.appIds.slice(0, 4);
  return (
    <li>
      <button
        type="button"
        className={`ta-ev aia-ev${hovered ? " is-linked" : ""}`}
        title={segment.title ? `${segment.title}\n${t("在动态里打开这一段")}` : t("在动态里打开这一段")}
        onClick={() => page.nav.openSegment(segment.day, segment.id)}
        {...bind}
      >
        <span className="ta-ev-pt" aria-hidden />
        <span className="ta-ev-row">
          <time className="ta-ev-when">{fmtSpan(segment.startTime, segment.endTime, now)}</time>
          {apps.length > 0 && (
            <span className="ta-ev-icons" title={segment.appIds.map((id) => page.appName(id)).join(" · ")}>
              {apps.map((id) => (
                <AppIcon key={id} id={id} icons={page.icons} name={page.appName(id)} size={14} />
              ))}
            </span>
          )}
        </span>
        {/* 标题没过守卫（排除的应用 / 网站）时 M4 给空串：只写「动态」，不露内容 */}
        <span className={`ta-ev-title${segment.title ? "" : " aia-ev-untitled"}`}>{segment.title || t("一段动态")}</span>
      </button>
    </li>
  );
};

const ShotItem: FC<ItemCtx & { frame: FrameRow; list: FrameRow[]; highlight?: string }> = ({ turnId, linkEnabled, now, frame, list, highlight }) => {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "frame", frame.id), { enabled: linkEnabled });
  const app = page.appName(frame.appId);
  const when = fmtWhen(frame.capturedAt, now);
  return (
    <button
      type="button"
      className={`aia-shot${hovered ? " is-linked" : ""}`}
      aria-label={tf("截图 {time} · {app}", { time: when, app })}
      onClick={() => page.nav.openViewer(frame, list, highlight ? { highlight } : undefined)}
      {...bind}
    >
      <FrameThumbnail frame={frame} maxDim={360} className="aia-shot-img" alt="" draggable={false} />
      <span className="aia-shot-cap">
        <b>{when}</b>
        <AppIcon id={frame.appId} icons={page.icons} name={app} size={12} />
        <span>{app}</span>
      </span>
    </button>
  );
};

const WebItem: FC<ItemCtx & { item: WebEvidence }> = ({ turnId, linkEnabled, now, item }) => {
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "web", item.id), { enabled: linkEnabled });
  const title = item.title?.trim() || item.domain || item.url;
  const meta = [item.domain, item.visitedAt ? fmtWhen(item.visitedAt, now) : "", item.dwellMs ? dwellLabel(item.dwellMs) : ""].filter(Boolean).join(" · ");
  const body = (
    <>
      <Globe size={16} strokeWidth={1.75} aria-hidden />
      <span className="aia-web-text">
        <span className="aia-web-t">{title}</span>
        {meta && <span className="aia-web-s">{meta}</span>}
      </span>
    </>
  );
  const className = `aia-web${hovered ? " is-linked" : ""}`;
  // http(s) 是链接（主进程把新窗口交给系统浏览器，同 dynamics/WebEntry 的 WebLink）；别的协议只显示
  return /^https?:\/\//i.test(item.url) ? (
    <a className={className} href={item.url} target="_blank" rel="noreferrer" title={item.url} {...bind}>
      {body}
    </a>
  ) : (
    <div className={className} title={item.url} {...bind}>
      {body}
    </div>
  );
};

/* =====================================================================
   一组（一轮回答）
   ===================================================================== */

type GroupProps = {
  data: SourceGroupData;
  highlight?: string;
  linkEnabled: boolean;
  flash: boolean;
  /** 只用来让 memo 判断内容变没变 */
  signature: string;
};

const SourceGroup = memo(
  function SourceGroup({ data, highlight, linkEnabled, flash }: GroupProps) {
    useT();
    const page = useAiPage();
    const [allSegs, setAllSegs] = useState(false);
    const [allShots, setAllShots] = useState(false);
    const [allWeb, setAllWeb] = useState(false);
    const now = Date.now();
    const { evidence: ev, turnId } = data;
    const ctx: ItemCtx = { turnId, linkEnabled, now };
    const segs = allSegs ? ev.segments : ev.segments.slice(0, SEG_PREVIEW);
    const shots = allShots ? ev.frames : ev.frames.slice(0, SHOT_PREVIEW);
    const pending = pendingOf(ev).length;
    const skeletons = Math.min(pending, Math.max(0, (allShots ? Infinity : SHOT_PREVIEW) - shots.length));
    const web = allWeb ? ev.web : ev.web.slice(0, WEB_PREVIEW);
    const firstSeg = ev.segments[0];
    const summary = countSummary(ev.frames.length + pending, ev.segments.length, ev.web.length);
    return (
      <section className={`aia-grp${flash ? " is-flash" : ""}`} data-turn-id={turnId} aria-label={tf("第 {n} 轮", { n: data.index })}>
        <div className="aia-grp-head">
          <div className="aia-grp-k">
            <MessageSquare size={14} strokeWidth={1.75} aria-hidden />
            <span>{data.at != null ? tf("第 {n} 轮 · {time}", { n: data.index, time: fmtWhen(data.at, now) }) : tf("第 {n} 轮", { n: data.index })}</span>
          </div>
          {data.question && (
            <div className="aia-grp-q" title={data.question}>
              {data.question}
            </div>
          )}
          {summary && <div className="aia-grp-m">{summary}</div>}
        </div>

        {ev.segments.length > 0 && (
          <div className="aia-sec">
            <div className="aia-ah">
              <span>{t("动态")}</span>
              <span className="aia-n">{fmtInt(ev.segments.length)}</span>
              <span className="aia-sp" />
              {firstSeg && (
                <button type="button" className="aia-link aia-ah-link" onClick={() => page.nav.openSegment(firstSeg.day, firstSeg.id)}>
                  {t("在动态页打开")}
                  <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
                </button>
              )}
            </div>
            <ul className="aia-evl">
              {segs.map((segment) => (
                <SegmentItem key={segment.id} {...ctx} segment={segment} />
              ))}
            </ul>
            {ev.segments.length > segs.length && (
              <button type="button" className="aia-more" onClick={() => setAllSegs(true)}>
                {tf("还有 {n} 段", { n: fmtInt(ev.segments.length - segs.length) })}
              </button>
            )}
          </div>
        )}

        {(ev.frames.length > 0 || ev.missingFrameIds.length > 0 || pending > 0) && (
          <div className="aia-sec">
            <div className="aia-ah">
              <span>{t("截图")}</span>
              {ev.frames.length + pending > 0 && <span className="aia-n">{fmtInt(ev.frames.length + pending)}</span>}
              <span className="aia-sp" />
              {ev.frames.length > 1 && (
                <button
                  type="button"
                  className="aia-link aia-ah-link"
                  onClick={() => page.nav.openViewer(ev.frames[0], ev.frames, highlight ? { highlight } : undefined)}
                >
                  <Maximize2 size={14} strokeWidth={1.75} aria-hidden />
                  {t("逐张查看")}
                </button>
              )}
            </div>
            {shots.length + skeletons > 0 && (
              <div className="aia-shots">
                {shots.map((frame) => (
                  <ShotItem key={frame.id} {...ctx} frame={frame} list={ev.frames} highlight={highlight} />
                ))}
                {/* 还在补水 / 过守卫的帧：只画骨架占位，不写「加载中」 */}
                {Array.from({ length: skeletons }, (_, index) => (
                  <span className="aia-shot aia-shot-skel" key={`skel-${index}`} aria-hidden>
                    <span className="aia-shot-img" />
                    <span className="aia-shot-cap">
                      <span className="aia-skel" />
                    </span>
                  </span>
                ))}
              </div>
            )}
            {ev.frames.length > shots.length && (
              <button type="button" className="aia-more" onClick={() => setAllShots(true)}>
                {tf("还有 {n} 张", { n: fmtInt(ev.frames.length - shots.length) })}
              </button>
            )}
            {ev.missingFrameIds.length > 0 && <div className="aia-missing">{missingLabel(ev.missingFrameIds.length)}</div>}
          </div>
        )}

        {ev.web.length > 0 && (
          <div className="aia-sec">
            <div className="aia-ah">
              <span>{t("网页记录")}</span>
              <span className="aia-n">{fmtInt(ev.web.length)}</span>
            </div>
            <div className="aia-webl">
              {web.map((item) => (
                <WebItem key={item.id} {...ctx} item={item} />
              ))}
            </div>
            {ev.web.length > web.length && (
              <button type="button" className="aia-more" onClick={() => setAllWeb(true)}>
                {tf("还有 {n} 条", { n: fmtInt(ev.web.length - web.length) })}
              </button>
            )}
          </div>
        )}
      </section>
    );
  },
  (a, b) =>
    a.signature === b.signature &&
    a.linkEnabled === b.linkEnabled &&
    a.flash === b.flash &&
    a.highlight === b.highlight &&
    a.data.index === b.data.index &&
    a.data.at === b.data.at &&
    a.data.question === b.data.question,
);

/** 内容签名：流式时 M4 每次都给新对象，按 id 列表判断这一组有没有真的变 */
const groupSignature = (ev: MessageEvidence) =>
  [
    ev.frames.map((f) => f.id).join(","),
    ev.missingFrameIds.join(","),
    pendingOf(ev).join(","),
    ev.segments.map((s) => `${s.id}:${s.endTime}:${s.title}`).join(","),
    ev.web.map((w) => `${w.id}:${w.title ?? ""}:${w.dwellMs ?? ""}`).join(","),
  ].join("|");

/* =====================================================================
   面板
   ===================================================================== */

/** 页脚「滚到这一轮」请求已经处理到第几个（模块级：右栏关了再开不会把旧请求再闪一遍） */
let handledFocusSeq = 0;

export type SourcesPanelProps = {
  /** AiAside 已经算过的证据（最新在前）；不传就自己取 */
  evidence?: MessageEvidence[];
};

const SourcesPanelWithEvidence: FC<{ evidence: MessageEvidence[] }> = ({ evidence }) => {
  useT();
  const page = useAiPage();
  const chat = useAiChat();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState<{ id: string; seq: number } | null>(null);
  const flashId = flash?.id ?? null;
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash((current) => (current === flash ? null : current)), 600);
    return () => window.clearTimeout(timer);
  }, [flash]);

  const turns = useMemo(() => new Map(assistantTurns(chat.visibleMessages).map((turn) => [turn.id, turn])), [chat.visibleMessages]);
  const groups = useMemo(() => {
    const out: (SourceGroupData & { signature: string; highlight?: string })[] = [];
    for (const ev of evidence) {
      if (!hasEvidence(ev)) continue;
      const turn = turns.get(ev.messageId);
      out.push({
        turnId: ev.messageId,
        index: turn?.index ?? out.length + 1,
        at: turn ? turnStartedAt(turn) : null,
        question: turn?.user ? messageText(turn.user) : "",
        evidence: ev,
        signature: groupSignature(ev),
        highlight: highlightOf(ev) ?? turnSearchTerm(turn),
      });
    }
    return out;
  }, [evidence, turns]);

  // 联动只在回答完成后启用（流式时不启用，免得闪）
  const linkEnabled = !chat.busy;

  /* ----- 页脚「N 张截图…」：切到来源、滚到这一轮并闪一下（--ta-hl 600ms） ----- */
  const focus = page.layout.focusSources;
  const groupIds = groups.map((g) => g.turnId).join("|");
  useEffect(() => {
    if (!focus || focus.seq <= handledFocusSeq) return;
    const body = bodyRef.current;
    const el = body?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(focus.messageId)}"]`);
    if (!body || !el) return; // 这一轮还没出现（或没有来源）：等它出现再处理
    handledFocusSeq = focus.seq;
    const top = body.scrollTop + (el.getBoundingClientRect().top - body.getBoundingClientRect().top) - 4;
    body.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion() ? "auto" : "smooth" });
    setFlash({ id: focus.messageId, seq: focus.seq });
  }, [focus, groupIds]);

  // 应用图标按需加载
  const { icons, requestIcons } = page;
  const appKey = useMemo(() => {
    const ids = new Set<string>();
    for (const g of groups) {
      g.evidence.frames.forEach((f) => f.appId && ids.add(f.appId));
      g.evidence.segments.forEach((s) => s.appIds.slice(0, 4).forEach((id) => ids.add(id)));
    }
    return [...ids].sort().join("\u0000");
  }, [groups]);
  useEffect(() => {
    if (!requestIcons || !appKey) return;
    const missing = appKey.split("\u0000").filter((id) => id && !icons[id]);
    if (missing.length) requestIcons(missing.slice(0, 40));
  }, [appKey, icons, requestIcons]);

  /* ----- 卡底 ----- */
  const locateTarget = useMemo(() => {
    for (const g of groups) {
      const frame = g.evidence.frames[0];
      if (frame) return frame.capturedAt;
      const seg = g.evidence.segments[0];
      if (seg) return seg.startTime;
    }
    return null;
  }, [groups]);

  const exportList = () => {
    const title = page.conversations.active?.title?.trim() || t("新对话");
    downloadTextFile(`${safeFileName(tf("来源清单 · {title}", { title }))}.md`, sourcesMarkdown(title, groups, page.appName));
    page.toast.show({ text: t("已导出来源清单") });
  };

  if (groups.length === 0) {
    // 「还没有回答」只在确实没有回答时说：切到已有的对话、消息还在载入时 evidence 也是空的
    const noAnswersYet = evidence.length === 0 && !page.conversations.loadingConversation;
    return (
      <div className="ta-empty aia-empty">
        <AiAssistantIcon size={20} strokeWidth={1.75} aria-hidden className="ta-empty-icon" />
        <span className="ta-empty-hint">
          {t(noAnswersYet ? "还没有回答。提问后，回答用到的截图、动态和网页会列在这里" : "回答用到的截图、动态和网页会列在这里")}
        </span>
      </div>
    );
  }

  return (
    <>
      <div className="aia-body" ref={bodyRef}>
        {groups.map((group) => (
          <SourceGroup
            key={group.turnId}
            data={group}
            signature={group.signature}
            highlight={group.highlight}
            linkEnabled={linkEnabled}
            flash={flashId === group.turnId}
          />
        ))}
      </div>
      <div className="aia-foot">
        <button
          type="button"
          className="aia-link"
          disabled={locateTarget == null}
          onClick={() => locateTarget != null && page.nav.locateInTimeline(locateTarget)}
        >
          <LocateFixed size={14} strokeWidth={1.75} aria-hidden />
          {t("在时间线中定位")}
        </button>
        <span className="aia-sp" />
        <button type="button" className="aia-link" onClick={exportList}>
          <Download size={14} strokeWidth={1.75} aria-hidden />
          {t("导出来源清单")}
        </button>
      </div>
    </>
  );
};

const SourcesPanelSelf: FC = () => {
  const evidence = useConversationEvidence();
  return <SourcesPanelWithEvidence evidence={evidence} />;
};

export const SourcesPanel: FC<SourcesPanelProps> = ({ evidence }) =>
  evidence ? <SourcesPanelWithEvidence evidence={evidence} /> : <SourcesPanelSelf />;
