/**
 * M4 Answer：行内证据（规格 §5.4、§5.5）。
 * - EvidenceChip，正文里（AnswerMarkdown figures，turn.numbered）：一处引用一个「▣ 图 N」标记（几张合成「图 4–5」「图 4、6」），
 *   大图在引用它的那一段后面（AnswerFigures.tsx）；标记和大图悬停互相高亮。只在大图露出不到一半、或超过 8 张上限没出大图时
 *   才弹悬停预览（360 宽，两张 552 宽，16:9 contain）。aria-label「图 1 · 截图 11/14 17:25 · Electron」。
 * - EvidenceChip，推理 / 压缩摘要 / 别处复用：24×15 迷你图 + 时刻（--fs-3，tabular-nums；不是今天的帧带日期「11/14 16:21」，同右栏）；
 *   同一处 >2 张显示前 1 张 +「+N」；悬停 150ms / 聚焦弹 EvidencePreview。
 * - 两种都一样：删了的显示灰色「截图已删除」，守卫拦下的（排除的网站 / 判断读不到）显示灰色「截图不可用」，不出图、没有编号、
 *   不让文字消失；还在确认（补水 / 守卫）的只占位不出图、不能点。
 *   点击 openViewer(frame, figureList（有编号的按编号、其余按时间）, { highlight: 本轮截图文字检索词 })。
 * - WebChip：globe + 域名，悬停显示标题和停留时长，点击用默认浏览器打开。工具没给出这条网页记录时不显示（不编造）。
 * - SegmentRef：动态引用（点状下划线，悬停文字变 --accent，tooltip「在动态里打开这一段」，点击 openSegment(day, id)）；
 *   时间槽里包着时间（children），行内单独出现时写「动态 13:05–14:20」或标题。
 * - AppMark：[app:] 行内标记，16px 应用图标 + 名称。
 * - TimeSlot：时间列表左侧的时间槽（能对上被引用的动态时就是 SegmentRef）。
 * 联动：回答完成后（linkEnabled）悬停 / 聚焦 chip、时间槽时，右栏「来源」对应条目换中性底，反之亦然。
 */
import { useCallback, useEffect, useRef, useState, type FC, type ReactNode } from "react";
import { Globe, Image as ImageIcon } from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { t, tf, useT } from "../../i18n";
import { useAiPage } from "./context";
import { evidenceKey } from "./types";
import { EvidencePreview, AppGlyph, evidenceRange, evidenceStamp } from "./EvidencePreview";
import { FIG_MAX } from "./remarkFigures";
import { useAnswerTurn, useFrameStatuses, useHoverLink, type FrameStatus } from "./useEvidence";
import "./answer.css";

export type EvidenceChipProps = {
  /** 所在轮的 id（证据 key 前缀） */
  messageId: string;
  /** 这一处引用的帧 id（按出现顺序） */
  frameIds: number[];
};

const HOVER_OPEN_MS = 150;
const HOVER_CLOSE_MS = 160;

/** 悬停预览的开合（chip 和弹层之间有空隙：离开 chip 后稍等，进了弹层就不关） */
function usePreview() {
  const [state, setState] = useState<{ index: number; anchor: HTMLElement } | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    openTimer.current = closeTimer.current = null;
  };
  useEffect(() => clear, []);
  const close = useCallback(() => {
    clear();
    setState(null);
  }, []);
  return {
    state,
    close,
    hoverIn(index: number, anchor: HTMLElement) {
      clear();
      openTimer.current = setTimeout(() => setState({ index, anchor }), HOVER_OPEN_MS);
    },
    focusIn(index: number, anchor: HTMLElement) {
      clear();
      setState({ index, anchor });
    },
    out() {
      if (openTimer.current) clearTimeout(openTimer.current);
      openTimer.current = null;
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(() => setState(null), HOVER_CLOSE_MS);
    },
    keep() {
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = null;
    },
  };
}

type Item = { id: number; frame: FrameRow | undefined; status: FrameStatus | undefined };

/**
 * 编号写法：「4」「4–5」（连续）「4、6」（不连续；英文「4, 6」）。nos 按引用里的顺序，这里排好序再合并连续段
 */
export function figureNumbersText(nos: readonly number[]): string {
  const sorted = [...new Set(nos)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    runs.push(j > i ? `${sorted[i]}–${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return runs.join(t("、"));
}

/** 「图 1」/「图 4–5」/「图 4、6」 */
export function figureMarkText(nos: readonly number[]): string {
  const unique = [...new Set(nos)];
  return unique.length === 1 ? tf("图 {n}", { n: unique[0] }) : tf("图 {list}", { list: figureNumbersText(unique) });
}

/**
 * 正文里这张截图的大图露出来了一半以上（在这条消息里找 [data-fig-id]，和对话视口比）。
 * 露出来了就不用再弹悬停预览：看大图就行
 */
function bigFigureVisible(anchor: HTMLElement, id: number): boolean {
  const root = anchor.closest('[data-slot="aui_assistant-message-root"]');
  const fig = root?.querySelector(`[data-fig-id="${id}"]`);
  if (!fig) return false;
  const viewport = anchor.closest('[data-slot="aui_thread-viewport"]') ?? anchor.closest(".aui-thread-viewport");
  const r = fig.getBoundingClientRect();
  const v = viewport ? viewport.getBoundingClientRect() : { top: 0, bottom: typeof window !== "undefined" ? window.innerHeight : 0 };
  // 输入框贴在视口底部（在视口里面）：被它盖住的部分不算露出来
  const footer = viewport?.querySelector(".aui-thread-viewport-footer");
  const bottom = footer ? Math.min(v.bottom, footer.getBoundingClientRect().top) : v.bottom;
  const shown = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, v.top));
  return r.height > 0 && shown >= r.height / 2;
}

export const EvidenceChip: FC<EvidenceChipProps> = ({ messageId, frameIds }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  // 不在 AnswerMarkdown 里（别处复用）时自己订阅这几帧的状态
  const ownStatus = useFrameStatuses(turn ? [] : frameIds, page.evidence);
  const statusOf = turn?.status ?? ownStatus;
  const linkEnabled = turn?.linkEnabled ?? true;
  const turnId = turn?.turnId || messageId;
  const preview = usePreview();

  const items: Item[] = frameIds.map((id) => ({ id, frame: page.evidence.getFrame(id), status: statusOf(id) }));
  const shown = items.filter((item) => item.status !== "deleted" && item.status !== "hidden");
  const gone = items.filter((item) => item.status === "deleted" || item.status === "hidden");
  const ready = shown.filter((item) => item.status === "ok" && item.frame).map((item) => item.frame!);
  // 查看器列表：本回答的截图（有编号的按编号，其余按时间，和大图、来源块同一份）；这处的帧不在里面时（别处复用）就用这处的
  const list =
    turn && turn.figureList?.length > 0 ? turn.figureList : turn && turn.frames.length > 0 ? turn.frames : [...ready].sort((a, b) => a.capturedAt - b.capturedAt);

  const open = (frame: FrameRow) => {
    preview.close();
    const inList = list.some((f) => f.id === frame.id) ? list : [frame, ...list];
    page.nav.openViewer(frame, inList, turn?.highlight ? { highlight: turn.highlight } : undefined);
  };

  // 正文：「▣ 图 N」标记（大图在这一段后面）；推理、压缩摘要、别处复用：小图 + 时刻
  const nos = turn?.numbered ? shown.map((item) => turn.figureNo(item.id)) : [];
  if (turn?.numbered && shown.length > 0 && nos.every((no) => no != null)) {
    const firstReady = shown.find((item) => item.status === "ok" && item.frame);
    // 只在大图不在眼前（露出不到一半）或超过上限没出大图时弹预览
    const wantPreview = (anchor: HTMLElement) =>
      !!firstReady && ((turn.figureNo(firstReady.id) ?? 0) > FIG_MAX || !bigFigureVisible(anchor, firstReady.id));
    return (
      <>
        <FigMarker
          items={shown}
          nos={nos as number[]}
          turnId={turnId}
          linkEnabled={linkEnabled}
          onOpen={open}
          onHover={(el) => wantPreview(el) && preview.hoverIn(0, el)}
          onFocusMarker={(el) => wantPreview(el) && preview.focusIn(0, el)}
          onOut={preview.out}
        />
        {gone.length > 0 && <GoneChip gone={gone} />}
        {preview.state && ready.length > 0 && (
          <EvidencePreview
            anchor={preview.state.anchor}
            messageId={turnId}
            frames={ready.slice(0, 2)}
            list={list}
            onClose={preview.close}
            onPointerEnter={preview.keep}
            onPointerLeave={preview.out}
          />
        )}
      </>
    );
  }

  const collapsed = shown.length > 2;
  const visible = collapsed ? shown.slice(0, 1) : shown;
  const rest = collapsed ? shown.slice(1) : [];
  const restReady = rest.filter((item) => item.status === "ok" && item.frame).map((item) => item.frame!);

  // 预览：悬停第 i 个 chip → 这张和下一张；悬停「+N」→ 后面的前两张
  const previewFrames = (() => {
    const state = preview.state;
    if (!state) return [];
    if (state.index < 0) return restReady.slice(0, 2);
    const from = ready.findIndex((f) => f.id === visible[state.index]?.id);
    return from < 0 ? [] : ready.slice(from, from + 2);
  })();

  return (
    <>
      {visible.map((item, index) => (
        <FrameChip
          key={item.id}
          item={item}
          turnId={turnId}
          linkEnabled={linkEnabled}
          onOpen={open}
          onHover={(el) => preview.hoverIn(index, el)}
          onFocusChip={(el) => preview.focusIn(index, el)}
          onOut={preview.out}
        />
      ))}
      {rest.length > 0 && (
        <button
          type="button"
          className="aim-ev aim-ev-more"
          aria-label={tf("还有 {n} 张截图", { n: rest.length })}
          onClick={() => restReady[0] && open(restReady[0])}
          onMouseEnter={(e) => preview.hoverIn(-1, e.currentTarget)}
          onMouseLeave={preview.out}
          onFocus={(e) => preview.focusIn(-1, e.currentTarget)}
          onBlur={preview.out}
        >
          +{rest.length}
        </button>
      )}
      {gone.length > 0 && <GoneChip gone={gone} />}
      {preview.state && previewFrames.length > 0 && (
        <EvidencePreview
          anchor={preview.state.anchor}
          messageId={turnId}
          frames={previewFrames}
          list={list}
          onClose={preview.close}
          onPointerEnter={preview.keep}
          onPointerLeave={preview.out}
        />
      )}
    </>
  );
};

/** 删了的 / 守卫拦下的：灰色「截图已删除」「截图不可用」，没有编号 */
function GoneChip({ gone }: { gone: Item[] }) {
  const deleted = gone.every((item) => item.status === "deleted");
  return (
    <span className="aim-ev is-gone" title={deleted ? t("这张截图已经删除") : t("这张截图来自排除的网站，或暂时无法确认，不显示")}>
      {deleted ? t("截图已删除") : t("截图不可用")}
      {gone.length > 1 && <span className="aim-ev-n">×{gone.length}</span>}
    </span>
  );
}

/**
 * 正文里的截图引用标记「▣ 图 1」：一处引用一个标记（几张合成「图 4–5」「图 4、6」）。
 * 点了打开查看器（列表 = figureList）；悬停联动只联动第一张（大图、右栏条目跟着亮）；还在确认的只写编号、不带图标、不能点
 */
function FigMarker({
  items,
  nos,
  turnId,
  linkEnabled,
  onOpen,
  onHover,
  onFocusMarker,
  onOut,
}: {
  items: Item[];
  nos: number[];
  turnId: string;
  linkEnabled: boolean;
  onOpen: (frame: FrameRow) => void;
  onHover: (el: HTMLElement) => void;
  onFocusMarker: (el: HTMLElement) => void;
  onOut: () => void;
}) {
  const page = useAiPage();
  const firstReady = items.find((item) => item.status === "ok" && item.frame);
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "frame", (firstReady ?? items[0]).id), { enabled: linkEnabled && !!firstReady });
  const text = figureMarkText(nos);
  const labelOf = (item: Item, no: number) => {
    if (!item.frame) return tf("图 {n}", { n: no });
    const time = evidenceStamp(item.frame.capturedAt);
    const app = page.appName(item.frame.appId);
    return app ? tf("图 {n} · 截图 {time} · {app}", { n: no, time, app }) : tf("图 {n} · 截图 {time}", { n: no, time });
  };
  if (!firstReady) {
    return (
      <span className="aim-ev aim-ev-fig is-pending" aria-label={`${text} · ${t("正在确认截图…")}`}>
        {text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`aim-ev aim-ev-fig${hovered ? " is-linked" : ""}`}
      aria-label={items.map((item, i) => labelOf(item, nos[i])).join(t("、"))}
      onClick={() => onOpen(firstReady.frame!)}
      onMouseEnter={(e) => {
        bind.onMouseEnter();
        onHover(e.currentTarget);
      }}
      onMouseLeave={() => {
        bind.onMouseLeave();
        onOut();
      }}
      onFocus={(e) => {
        bind.onFocus();
        onFocusMarker(e.currentTarget);
      }}
      onBlur={() => {
        bind.onBlur();
        onOut();
      }}
    >
      <ImageIcon size={12} aria-hidden />
      {text}
    </button>
  );
}

function FrameChip({
  item,
  turnId,
  linkEnabled,
  onOpen,
  onHover,
  onFocusChip,
  onOut,
}: {
  item: Item;
  turnId: string;
  linkEnabled: boolean;
  onOpen: (frame: FrameRow) => void;
  onHover: (el: HTMLElement) => void;
  onFocusChip: (el: HTMLElement) => void;
  onOut: () => void;
}) {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "frame", item.id), { enabled: linkEnabled });
  const frame = item.frame;
  if (item.status !== "ok" || !frame) {
    // 还在确认：只占位（不出图），时刻知道就写
    return (
      <span className="aim-ev is-pending" aria-label={t("正在确认截图…")}>
        <span className="aim-ev-thumb" />
        {frame ? evidenceStamp(frame.capturedAt) : "--:--"}
      </span>
    );
  }
  const time = evidenceStamp(frame.capturedAt);
  const app = page.appName(frame.appId);
  return (
    <button
      type="button"
      className={`aim-ev${hovered ? " is-linked" : ""}`}
      aria-label={app ? tf("截图 {time} · {app}", { time, app }) : tf("截图 {time}", { time })}
      onClick={() => onOpen(frame)}
      onMouseEnter={(e) => {
        bind.onMouseEnter();
        onHover(e.currentTarget);
      }}
      onMouseLeave={() => {
        bind.onMouseLeave();
        onOut();
      }}
      onFocus={(e) => {
        bind.onFocus();
        onFocusChip(e.currentTarget);
      }}
      onBlur={() => {
        bind.onBlur();
        onOut();
      }}
    >
      <FrameThumbnail frame={frame} maxDim={64} className="aim-ev-thumb" />
      {time}
    </button>
  );
}

/* ---------------- 网页 ---------------- */

export type WebChipProps = {
  messageId: string;
  webId: number;
  url?: string;
  domain?: string;
  title?: string;
  dwellMs?: number;
};

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

export const WebChip: FC<WebChipProps> = ({ messageId, webId, ...given }) => {
  useT();
  const turn = useAnswerTurn();
  const known = given.url ? given : turn?.webById(webId);
  const turnId = turn?.turnId || messageId;
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "web", webId), { enabled: turn?.linkEnabled ?? true });
  if (!known?.url) return null;
  const domain = known.domain || known.url;
  const minutes = known.dwellMs ? Math.max(1, Math.round(known.dwellMs / 60_000)) : 0;
  const tip = [known.title, minutes ? tf("停留 {n} 分钟", { n: minutes }) : "", isWebUrl(known.url) ? t("用默认浏览器打开") : ""].filter(Boolean).join(" · ");
  const body = (
    <>
      <Globe size={12} aria-hidden className="aim-ev-ic" />
      {domain}
    </>
  );
  return isWebUrl(known.url) ? (
    <a
      className={`aim-ev aim-web${hovered ? " is-linked" : ""}`}
      href={known.url}
      target="_blank"
      rel="noopener noreferrer"
      title={tip}
      aria-label={tf("网页 {domain}", { domain })}
      {...bind}
    >
      {body}
    </a>
  ) : (
    <span className={`aim-ev aim-web${hovered ? " is-linked" : ""}`} title={tip} {...bind}>
      {body}
    </span>
  );
};

/* ---------------- 动态引用 ---------------- */

export type SegmentRefProps = {
  messageId: string;
  segmentId: number;
  day?: string;
  children?: ReactNode;
};


export const SegmentRef: FC<SegmentRefProps> = ({ messageId, segmentId, day, children }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  const info = turn?.segmentById(segmentId);
  const openDay = day ?? info?.day;
  const turnId = turn?.turnId || messageId;
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "seg", segmentId), { enabled: turn?.linkEnabled ?? true });
  const inline = children == null;
  if (!openDay) {
    // 对话里查不到这一段（工具结果里没有）：时间照常写，行内引用只写「动态」，不能点
    return inline ? <span className="aim-seg is-muted">{t("动态")}</span> : <>{children}</>;
  }
  // 行内只写标题的前 60 个字（标题最长 120 字，来源块 / 右栏按行数截）
  const short = info?.title && info.title.length > 60 ? `${info.title.slice(0, 60).replace(/…$/, "")}…` : info?.title;
  const label = inline ? (short || (info ? tf("动态 {time}", { time: evidenceRange(info.startTime, info.endTime) }) : t("动态"))) : children;
  return (
    <button
      type="button"
      className={`aim-seg${inline ? " is-inline" : ""}${hovered ? " is-linked" : ""}`}
      title={info?.title ? `${info.title} · ${t("在动态里打开这一段")}` : t("在动态里打开这一段")}
      onClick={() => page.nav.openSegment(openDay, segmentId)}
      {...bind}
    >
      {label}
    </button>
  );
};

/* ---------------- 应用标记 / 时间槽 ---------------- */

export const AppMark: FC<{ name: string; appId?: string }> = ({ name, appId }) => {
  const page = useAiPage();
  const icon = appId ? page.icons[appId] : undefined;
  const { requestIcons } = page;
  useEffect(() => {
    if (appId && !icon) requestIcons?.([appId]);
  }, [appId, icon, requestIcons]);
  return (
    <span className="aim-app">
      <AppGlyph icon={icon} name={name} size={16} />
      {name}
    </span>
  );
};

export const TimeSlot: FC<{ start: string; end?: string; date?: string; segmentId?: number }> = ({ start, end, date, segmentId }) => {
  const turn = useAnswerTurn();
  const text = `${date ? `${date} ` : ""}${start}${end ? `–${end}` : ""}`;
  return (
    <span className="aim-tl-time">
      {segmentId != null ? (
        <SegmentRef messageId={turn?.turnId ?? ""} segmentId={segmentId}>
          {text}
        </SegmentRef>
      ) : (
        text
      )}
    </span>
  );
};
