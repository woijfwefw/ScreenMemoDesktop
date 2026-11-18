/**
 * D03 · 正文里的时刻（规格 §3.4）：时刻 chip、动态 chip、议程行的日期 / 时段、裸时间链接，以及给它们省日期用的 DayContext。
 *
 * - TimeChip（[frame:…]，button.aim-tc）：12px 应用图标 + 时刻 + 多帧时「2 张」。日期按上下文省：这一行（表格行 / 议程行，DayContext）
 *   或整轮引用（turn.singleDay）是同一天就只写「17:25」，否则「11/10 13:55」（chipStamp）。读屏标签照旧是完整的「截图 11/14 17:25 · Claude」，
 *   没有应用 id 的帧写「截图 11/14 17:25」，不出现未翻译的「未知」。确认中只写时刻（.is-pending，不能点）；删了 / 拦下 → 同高的虚线
 *   .is-gone。悬停 150ms / 键盘聚焦弹预览卡（EvidencePreview），点 / Enter 开查看器（列表 = turn.figureList）。
 *   悬停联动 key = anchorKey(turn, "frame", 这一处的全部 id)：时间带上一组钉子一起亮。正文、推理、压缩摘要都是它（不再有「图 N」和迷你缩略图）。
 * - SegChip（行内 [seg:…]，button.aim-tc.aim-tc-seg）：前 3 个应用图标叠放 + 时段（同样按上下文省日期）；标题只进 title。
 *   点开 AI 页内的动态抽屉（useOpenSegment）。查不到这段 → .is-muted 只写「动态」。
 * - AgendaTime（议程行的 <sm-time>）：日期列 .aim-ag-d（和上一项同一天就空着）+ 时段列 .aim-ag-t（就是这段动态的引用：
 *   模型原文的「17:46–19:49」+ 下面一行最多 4 个应用图标「+N」）。AgendaItem（li.aim-ag）把这一行认定的那天交给行里的 chip / 裸时间。
 * - BareTime（<sm-when>）：只在这条回答画了时间带（AI 写了 timeline-v1，turn.linkWindow）、落在带的范围里的裸时间才画点状下划线
 *   （button.aim-bt），点了去时间线那一刻，悬停时时间带画出这一段；没有时间带 → 原样文字（fix2 R10）。
 *   日期：自己写的 → DayContext → 同一段前面最近的日期 → turn.singleDay → 都没有就不链接。运行中只画下划线不联动。
 * - TableRow / TableCell：表格行把「截图时点」那一格的日期交给同行的 chip（依据列只写「17:25」）；首列是纯日期时追加星期。
 * 联动只在回答完成后（linkEnabled）；高亮只用中性底色。
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FC, type ReactNode } from "react";
import type { FrameRow } from "../../types";
import { t, tf, useT } from "../../i18n";
import { useAiPage } from "./context";
import { anchorKey, timeAnchorKey } from "./anchors";
import { AppGlyph, EvidencePreview } from "./EvidencePreview";
import { chipStamp, clockOf, dayStartOf, evidenceRange, evidenceStamp, frameStamp, parseAnswerDate, sameLocalDay, shortDateFrom, shortWeekday } from "./dateFormat";
import { clockRange, hasWeekday, isDateOnlyText, isDottedPair, isStampText, parseClock, type ClockParts } from "./timeSyntax";
import { useAnswerTurn, useFrameStatuses, useHoverLink, type AnswerTurnValue, type FrameStatus } from "./useEvidence";
import { useOpenSegment } from "./segmentRows";
import "./answer.css";

/** 这一行（表格行 / 议程行）认定的那一天（本地 0 点）：同行的 chip 省日期、裸时间按它认 */
export const DayContext = createContext<number | null>(null);

const HOVER_OPEN_MS = 150;
const HOVER_CLOSE_MS = 160;
const DAY_MS = 24 * 3600_000;

/** 悬停预览的开合（chip 和弹层之间有空隙：离开 chip 后稍等，进了弹层就不关） */
function usePreview() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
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
    setAnchor(null);
  }, []);
  return {
    anchor,
    close,
    hoverIn(el: HTMLElement) {
      clear();
      openTimer.current = setTimeout(() => setAnchor(el), HOVER_OPEN_MS);
    },
    focusIn(el: HTMLElement) {
      clear();
      setAnchor(el);
    },
    out() {
      if (openTimer.current) clearTimeout(openTimer.current);
      openTimer.current = null;
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(() => setAnchor(null), HOVER_CLOSE_MS);
    },
    keep() {
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = null;
    },
  };
}

/** 缺图标的应用去要图标 */
function useRequestIcons(ids: readonly (string | null | undefined)[]) {
  const page = useAiPage();
  const key = ids.filter((id): id is string => !!id).join("\u0001");
  const { icons, requestIcons } = page;
  useEffect(() => {
    const missing = key ? key.split("\u0001").filter((id) => !icons[id]) : [];
    if (missing.length > 0) requestIcons?.(missing);
  }, [key, icons, requestIcons]);
}

/** 应用名（没有应用 id → 空，不写「未知」） */
const appNameOf = (page: { appName(id: string | null): string }, appId: string | null | undefined) => (appId ? page.appName(appId) : "");

/* =====================================================================
   时刻 chip
   ===================================================================== */

type Item = { id: number; frame: FrameRow | undefined; status: FrameStatus | undefined };

export type TimeChipProps = {
  /** 所在轮的 id（证据 key 前缀） */
  messageId: string;
  /** 这一处引用的帧 id（按出现顺序） */
  frameIds: number[];
};

export const TimeChip: FC<TimeChipProps> = ({ messageId, frameIds }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  const ctxDay = useContext(DayContext);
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
  const first = ready[0];
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "frame", frameIds), { enabled: linkEnabled && !!first });
  useRequestIcons(ready.slice(0, 1).map((f) => f.appId));

  if (shown.length === 0) return gone.length > 0 ? <GoneChip gone={gone} /> : null;
  const singleDay = turn?.singleDay ?? null;
  const count = shown.length > 1 ? <span className="aim-tc-n">{tf("{n} 张", { n: shown.length })}</span> : null;

  if (!first) {
    // 还在确认（补水 / 守卫）：只写时刻，不能点
    const known = shown.find((item) => item.frame)?.frame;
    return (
      <>
        <span className="aim-tc is-pending" aria-label={t("正在确认截图…")}>
          {known ? chipStamp(known.capturedAt, { ctxDay, singleDay }) : "--:--"}
          {count}
        </span>
        {gone.length > 0 && <GoneChip gone={gone} />}
      </>
    );
  }

  // 查看器列表：本回答的截图（figureList）；这处的帧不在里面时（别处复用）就用这处的
  const list = turn && turn.figureList?.length > 0 ? turn.figureList : turn && turn.frames.length > 0 ? turn.frames : [...ready].sort((a, b) => a.capturedAt - b.capturedAt);
  const open = (frame: FrameRow) => {
    preview.close();
    const inList = list.some((f) => f.id === frame.id) ? list : [frame, ...list];
    page.nav.openViewer(frame, inList, turn?.highlight ? { highlight: turn.highlight } : undefined);
  };
  const labelOf = (frame: FrameRow) => {
    const time = frameStamp(frame.capturedAt);
    const app = appNameOf(page, frame.appId);
    return app ? tf("截图 {time} · {app}", { time, app }) : tf("截图 {time}", { time });
  };
  return (
    <>
      <button
        type="button"
        className={`aim-tc${hovered ? " is-linked" : ""}`}
        data-ids={frameIds.join(",")}
        aria-label={ready.map(labelOf).join(t("、"))}
        onClick={() => open(first)}
        onMouseEnter={(e) => {
          bind.onMouseEnter();
          preview.hoverIn(e.currentTarget);
        }}
        onMouseLeave={() => {
          bind.onMouseLeave();
          preview.out();
        }}
        onFocus={(e) => {
          bind.onFocus();
          preview.focusIn(e.currentTarget);
        }}
        onBlur={() => {
          bind.onBlur();
          preview.out();
        }}
      >
        <AppGlyph icon={first.appId ? page.icons[first.appId] : undefined} name={appNameOf(page, first.appId)} size={12} />
        <span className="aim-tc-t">{chipStamp(first.capturedAt, { ctxDay, singleDay })}</span>
        {count}
      </button>
      {gone.length > 0 && <GoneChip gone={gone} />}
      {preview.anchor && (
        <EvidencePreview
          anchor={preview.anchor}
          messageId={turnId}
          frames={[first]}
          queries={turn?.queries ?? []}
          onClose={preview.close}
          onPointerEnter={preview.keep}
          onPointerLeave={preview.out}
        />
      )}
    </>
  );
};

/** 删了的 / 守卫拦下的：同高的虚线「截图已删除」「截图不可用」 */
function GoneChip({ gone }: { gone: Item[] }) {
  const deleted = gone.every((item) => item.status === "deleted");
  return (
    <span className="aim-tc is-gone" title={deleted ? t("这张截图已经删除") : t("这张截图来自排除的网站，或暂时无法确认，不显示")}>
      {deleted ? t("截图已删除") : t("截图不可用")}
      {gone.length > 1 && <span className="aim-tc-n">×{gone.length}</span>}
    </span>
  );
}

/* =====================================================================
   动态 chip
   ===================================================================== */

/** 时段按上下文省日期：这一行 / 整轮是同一天 → 「17:46–19:49」，否则「11/12 17:46–19:49」；没有结束（零长度）只写开始 */
export function segRangeText(start: number, end: number, ctx: { ctxDay: number | null; singleDay: number | null }): string {
  const day = dayStartOf(start);
  if (day !== ctx.ctxDay && day !== ctx.singleDay) return evidenceRange(start, end);
  const head = clockOf(start);
  if (!(end > start)) return head;
  return `${head}–${sameLocalDay(start, end) ? clockOf(end) : evidenceStamp(end)}`;
}

/** 这一轮引用的动态 id（抽屉里上一段 / 下一段在这份里走） */
const segListOf = (turn: AnswerTurnValue | null, id: number): number[] => {
  const ids = turn?.segments.map((s) => s.id) ?? [];
  return ids.includes(id) ? ids : [id, ...ids];
};

export const SegChip: FC<{ messageId: string; segmentId: number }> = ({ messageId, segmentId }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  const ctxDay = useContext(DayContext);
  const info = turn?.segmentById(segmentId);
  const turnId = turn?.turnId || messageId;
  const openSegment = useOpenSegment();
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "seg", [segmentId]), { enabled: (turn?.linkEnabled ?? true) && !!info });
  const apps = (turn?.segApps?.(segmentId) ?? []).slice(0, 3);
  useRequestIcons(apps);
  if (!info) {
    // 对话里查不到这一段（工具结果里没有）：只写「动态」，不能点
    return <span className="aim-tc aim-tc-seg is-muted">{t("动态")}</span>;
  }
  const text = segRangeText(info.startTime, info.endTime, { ctxDay, singleDay: turn?.singleDay ?? null });
  return (
    <button
      type="button"
      className={`aim-tc aim-tc-seg${hovered ? " is-linked" : ""}`}
      title={info.title || t("打开这段动态")}
      aria-label={tf("动态 {time}", { time: evidenceRange(info.startTime, info.endTime) })}
      onClick={() => openSegment({ id: segmentId, day: info.day }, segListOf(turn, segmentId))}
      {...bind}
    >
      {apps.length > 0 && (
        <span className="aim-tc-stack" aria-hidden="true">
          {apps.map((id) => (
            <AppGlyph key={id} icon={page.icons[id]} name={page.appName(id)} size={12} />
          ))}
        </span>
      )}
      <span className="aim-tc-t">{text}</span>
    </button>
  );
};

/* =====================================================================
   哪一天：议程行、表格行、裸时间
   ===================================================================== */

/** 一行认定的那一天：引用的动态的开始时刻（权威）→ 模型写的日期（按窗口推年份）→ 不知道 */
export function rowDayOf(turn: AnswerTurnValue | null, segmentId: number | undefined, date: string | undefined): number | null {
  const info = segmentId != null && turn ? turn.segmentById(segmentId) : undefined;
  if (info && info.startTime > 0) return dayStartOf(info.startTime);
  if (date) return parseAnswerDate(date, turn?.window ?? null, turn?.startedAt ?? null);
  return null;
}

const segIdOf = (value: unknown): number | undefined => {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
};

type HNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HNode[] };
const hastText = (node: HNode | undefined): string =>
  !node ? "" : node.type === "text" ? String(node.value ?? "") : (node.children ?? []).map(hastText).join("");

/** 议程行 li.aim-ag：把这一行认定的那天交给行里的 chip / 裸时间（日期列、时段列由 AgendaTime 画） */
export function AgendaItem({ node, children, ...props }: { node?: HNode; children?: ReactNode; [key: string]: unknown }) {
  const turn = useAnswerTurn();
  const time = (node?.children ?? []).find((c) => c.type === "element" && c.tagName === "sm-time");
  const day = rowDayOf(turn, segIdOf(time?.properties?.dataSeg), typeof time?.properties?.dataDate === "string" ? (time.properties.dataDate as string) : undefined);
  return (
    <li {...(props as object)}>
      <DayContext.Provider value={day}>{children}</DayContext.Provider>
    </li>
  );
}

export type AgendaTimeProps = { start: string; end?: string; date?: string; segmentId?: number; prevDate?: string; prevSeg?: number };

/** 议程行的日期列 + 时段列（<sm-time> 的组件；rehypeAgenda 已把它提成 li 的第一个子节点） */
export const AgendaTime: FC<AgendaTimeProps> = ({ start, end, date, segmentId, prevDate, prevSeg }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  const openSegment = useOpenSegment();
  const info = segmentId != null ? turn?.segmentById(segmentId) : undefined;
  const turnId = turn?.turnId ?? "";
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "seg", segmentId != null ? [segmentId] : []), { enabled: (turn?.linkEnabled ?? true) && !!info });
  const apps = segmentId != null && info ? (turn?.segApps?.(segmentId) ?? []) : [];
  useRequestIcons(apps.slice(0, 4));
  const day = rowDayOf(turn, segmentId, date);
  const prevDay = prevSeg != null || prevDate ? rowDayOf(turn, prevSeg, prevDate) : null;
  const showDate = day != null && day !== prevDay;
  const text = `${start}${end ? `–${end}` : ""}`;
  const dateCell = (
    <span className="aim-ag-d">
      {showDate && (
        <>
          <b>{shortDateFrom(day, turn?.startedAt ?? Date.now())}</b>
          <span className="aim-ag-wd">{shortWeekday(day)}</span>
        </>
      )}
    </span>
  );
  if (!info || segmentId == null) {
    // 没有能对上的动态：纯文字时段（落在查询窗口里按裸时间的规则可点）
    return (
      <>
        {dateCell}
        <span className="aim-ag-t is-plain">
          <span className="aim-ag-tm">
            <TimeText text={text} date={date} start={start} end={end} day={day} />
          </span>
        </span>
      </>
    );
  }
  const more = apps.length - 4;
  return (
    <>
      {dateCell}
      <button
        type="button"
        className={`aim-ag-t${hovered ? " is-linked" : ""}`}
        title={info.title || t("打开这段动态")}
        aria-label={tf("动态 {time}", { time: evidenceRange(info.startTime, info.endTime) })}
        onClick={() => openSegment({ id: segmentId, day: info.day }, segListOf(turn, segmentId))}
        {...bind}
      >
        <span className="aim-ag-tm">{text}</span>
        {apps.length > 0 && (
          <span className="aim-ag-apps" aria-hidden="true">
            {apps.slice(0, 4).map((id) => (
              <AppGlyph key={id} icon={page.icons[id]} name={page.appName(id)} size={12} />
            ))}
            {more > 0 && <span className="aim-ag-more">+{more}</span>}
          </span>
        )}
      </button>
    </>
  );
};

/** 那一天 + 时分秒 → 本地毫秒 */
function atClock(day: number, c: ClockParts | null): number | null {
  if (!c) return null;
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), c.h, c.m, c.s).getTime();
}

export type BareTimeSpec = { date?: string; start: string; end?: string; endDate?: string; ctxDate?: string };

/**
 * 裸时间 → [start, end]（end 可能没有）。日期：自己写的 → ctxDay（DayContext）→ 同一段前面最近的日期 → singleDay；都没有 → null。
 * 12 小时制只在一端写了 AM / PM（「1:05–2:10 PM」）：另一端照它补（clockRange），不按 24 小时制读成凌晨 1:05
 */
export function bareRange(spec: BareTimeSpec, ctx: { ctxDay: number | null; turn: Pick<AnswerTurnValue, "window" | "startedAt" | "singleDay"> | null }): { start: number; end: number | null } | null {
  const window = ctx.turn?.window ?? null;
  const now = ctx.turn?.startedAt ?? null;
  const base = spec.date
    ? parseAnswerDate(spec.date, window, now)
    : (ctx.ctxDay ?? (spec.ctxDate ? parseAnswerDate(spec.ctxDate, window, now) : null) ?? ctx.turn?.singleDay ?? null);
  if (base == null) return null;
  const clocks = spec.end ? clockRange(spec.start, spec.end, !spec.endDate) : { start: parseClock(spec.start), end: null };
  const start = atClock(base, clocks.start);
  if (start == null) return null;
  if (!spec.end) return { start, end: null };
  const endBase = spec.endDate ? parseAnswerDate(spec.endDate, window, now) : base;
  let end = endBase != null ? atClock(endBase, clocks.end) : null;
  // 「23:30–00:40」：没写结束日期、结束比开始早 → 跨到第二天
  if (end != null && !spec.endDate && end <= start) end += DAY_MS;
  return { start, end: end != null && end > start ? end : null };
}

/** 落在时间带的范围里（区间相交） */
const inWindow = (range: { start: number; end: number | null }, window: { start: number; end: number } | null) =>
  !!window && range.start < window.end && (range.end ?? range.start) >= window.start;

/**
 * 能链接就是 button.aim-bt，否则原样文字。只在这条回答画了时间带（turn.linkWindow）、时间落在带的范围里时链接
 * （fix2 R10：下划线是把文字和 AI 放的时间带连起来的；没有时间带就原样是文字）。日期推断照旧按查询窗口（bareRange 里的 turn.window）
 */
function TimeText({ text, date, start, end, endDate, ctxDate, day, children }: BareTimeSpec & { text: string; day?: number | null; children?: ReactNode }) {
  const turn = useAnswerTurn();
  const ctxDay = useContext(DayContext);
  const linkWindow = turn?.linkWindow ?? null;
  const range = turn && linkWindow ? bareRange({ date, start, end, endDate, ctxDate }, { ctxDay: day ?? ctxDay, turn }) : null;
  const linked = !!range && inWindow(range, linkWindow);
  if (!linked || !range) return <>{children ?? text}</>;
  return <TimeLink start={range.start} end={range.end} text={text} linkEnabled={turn?.linkEnabled ?? true} turnId={turn?.turnId ?? ""} />;
}

function TimeLink({ start, end, text, linkEnabled, turnId }: { start: number; end: number | null; text: string; linkEnabled: boolean; turnId: string }) {
  useT();
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(timeAnchorKey(turnId, start, end ?? start + 60_000), { enabled: linkEnabled });
  if (!linkEnabled) {
    // 运行中：只画下划线，不联动、不能点
    return <span className="aim-bt is-static">{text}</span>;
  }
  return (
    <button type="button" className={`aim-bt${hovered ? " is-linked" : ""}`} title={t("在时间线中定位")} onClick={() => page.nav.locateInTimeline(start)} {...bind}>
      {text}
    </button>
  );
}

/** 裸时间（<sm-when>）的组件 */
export const BareTime: FC<BareTimeSpec & { text: string; children?: ReactNode }> = (props) => <TimeText {...props} />;

/* ---------------- 表格行 / 格子 ---------------- */

/**
 * 表格行：「截图时点」那类时间列的日期 → 同行的 chip 省日期（依据列只写「17:25」）。
 * 只有「数字.数字」的格子（「1.5」「2.25」小时）不在时间列里时不当日期——rehypeTableCols 已经把整列都是这种的判成数字列
 */
export function TableRow({ node, children, ...props }: { node?: HNode; children?: ReactNode; [key: string]: unknown }) {
  const turn = useAnswerTurn();
  let day: number | null = null;
  const cells = (node?.children ?? []).filter((c) => c.type === "element" && (c.tagName === "td" || c.tagName === "th"));
  const timeCells = cells.filter((c) => c.properties?.dataTime != null);
  const stampCells = cells.filter((c) => {
    if (timeCells.includes(c)) return false;
    const text = hastText(c);
    return isStampText(text) && !isDottedPair(text);
  });
  for (const cell of [...timeCells, ...stampCells]) {
    if (cell.tagName === "th") continue;
    day = parseAnswerDate(hastText(cell), turn?.window ?? null, turn?.startedAt ?? null);
    if (day != null) break;
  }
  return (
    <tr {...(props as object)}>
      <DayContext.Provider value={day}>{children}</DayContext.Provider>
    </tr>
  );
}

/**
 * 表格格子：第一列是纯日期时在后面追加星期（「11/14 周六」「Nov 14 Sat」）。认的是 isDateOnlyText（含英文月份；不靠 data-time：
 * rehypeTableCols 的时间列只认数字日期）；已经写了星期的不再追加；只有「数字.数字」的（「1.5」）只在时间列（整列认得出是日期）里才算
 */
export function TableCell({ node, children, ...props }: { node?: HNode; children?: ReactNode; [key: string]: unknown }) {
  const turn = useAnswerTurn();
  const first = props["data-first"] != null;
  const text = first ? hastText(node).trim() : "";
  const dated = first && isDateOnlyText(text) && !hasWeekday(text) && (props["data-time"] != null || !isDottedPair(text));
  const day = dated ? parseAnswerDate(text, turn?.window ?? null, turn?.startedAt ?? null) : null;
  return (
    <td {...(props as object)}>
      {children}
      {day != null && <small className="aim-td-wd">{shortWeekday(day)}</small>}
    </td>
  );
}
