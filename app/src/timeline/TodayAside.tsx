/**
 * 时间线右栏：只放「今日动态」一张卡（看的不是今天时换成「当日动态」）。
 * 原来的「今日概况」搬进了中间列工具行的概况条（TimelinePage 的 DayStats），
 * 「应用分布」并进了标题栏应用筛选弹层（AppFilter）；全局统计（记录天数 / 累计帧数）
 * 在日期弹层底部，累计应用数在侧栏「应用」的计数里，这里不再重复。
 *
 * 右栏是贴边的整高面板（同左侧应用侧栏：没有外边距和卡框，只有左边线）：标题行固定，动态列表在下面自己滚
 * （overscroll-behavior: contain，滚到头不带动页面）。标题行高 = --scrub-h，它的分隔线和活动条底边线落在同一像素行。
 */
import { useEffect, useMemo, useRef } from "react";
import { ChevronRight } from "lucide-react";
import { AiAssistantIcon } from "../shell/AiIcon";
import { tf, useT } from "../i18n";
import type { FrameRow } from "../types";
import type { AskAiContext } from "../pages/ai/types";
import { dayStartMs } from "./bins";
import { liveSegmentId, segmentForHour, type DaySegment } from "./segmentsView";
import { middleFrame } from "./spanPick";
import "./aiEntry.css";

export type TodayAsideProps = {
  day: string;
  isToday: boolean;
  now: number;
  /** 当天全部帧（未筛选）：点动态时找这段时间里最早的一帧 */
  frames: FrameRow[];
  segments: DaySegment[];
  activeHour: number | null;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onJump: (hour: number, minute?: number) => void;
  onOpenDynamics: () => void;
  /** 可选：动态里出现、但还没加载的应用图标交给上层去取 */
  requestIcons?: (ids: string[]) => void;
  /** 可选「问 AI」：每条动态悬停 / 键盘聚焦时出现的小按钮，App 切到 AI 页并把这一段放进输入框 */
  onAskAi?: (ctx: AskAiContext) => void;
};

/* ---------------- 应用图标（右栏与活动条提示共用） ---------------- */

export function AppIcon({
  id,
  icons,
  name,
  size = 16,
}: {
  id: string | null;
  icons: Record<string, string>;
  name: string;
  size?: number;
}) {
  const b64 = id ? icons[id] : undefined;
  const box = { width: size, height: size };
  return b64 ? (
    <img className="tw-icon" src={`data:image/png;base64,${b64}`} alt="" draggable={false} style={box} />
  ) : (
    <span
      className="tw-icon tw-icon-letter"
      style={{ ...box, fontSize: Math.max(9, Math.round(size * 0.6)), borderRadius: Math.max(3, Math.round(size * 0.26)) }}
      aria-hidden
    >
      {(name.trim().charAt(0) || "?").toUpperCase()}
    </span>
  );
}

/* ---------------- 格式化 ---------------- */

const pad2 = (n: number) => String(n).padStart(2, "0");
const fmtHm = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

export function TodayAside({
  day,
  isToday,
  now,
  frames,
  segments,
  activeHour,
  appName,
  icons,
  onJump,
  onOpenDynamics,
  requestIcons,
  onAskAi,
}: TodayAsideProps) {
  /** 动态列表 = 右栏里唯一的滚动容器 */
  const listRef = useRef<HTMLOListElement>(null);
  const t = useT();
  const prefix = isToday ? "今日" : "当日";
  const dayStart = useMemo(() => dayStartMs(day), [day]);

  /* ----- 进行中 / 正在看的小时对应的那条 ----- */
  const liveId = liveSegmentId(segments, isToday, now);
  const activeId = useMemo(
    () => (activeHour === null ? null : segmentForHour(segments, activeHour, dayStart)?.id ?? null),
    [segments, activeHour, dayStart],
  );

  // 动态里要显示的图标交给上层按需加载
  useEffect(() => {
    if (!requestIcons) return;
    const ids = new Set<string>();
    segments.forEach((s) => s.appIds.slice(0, 4).forEach((id) => ids.add(id)));
    const missing = [...ids].filter((id) => !icons[id]);
    if (missing.length) requestIcons(missing.slice(0, 40));
  }, [segments, icons, requestIcons]);

  // 正在看的那条动态不在可视范围内时，把它轻轻滚进来（只滚列表自己，不动页面）
  useEffect(() => {
    const list = listRef.current;
    if (activeId === null || !list || list.clientWidth === 0 || list.closest("[inert]")) return;
    const el = list.querySelector<HTMLElement>(`[data-seg="${activeId}"]`);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    if (r.top < lr.top + 8 || r.bottom > lr.bottom - 8) {
      list.scrollTo({ top: list.scrollTop + (r.top - lr.top) - lr.height / 2 + r.height / 2, behavior: "smooth" });
    }
  }, [activeId]);

  /** 点动态：跳到这段时间里最早的一帧所在的 10 分钟（没有帧时退到段的开始时间） */
  const jumpTo = (seg: DaySegment) => {
    const from = Math.max(seg.startTime, dayStart);
    let earliest = Infinity;
    for (const f of frames)
      if (f.capturedAt >= from && f.capturedAt < seg.endTime && f.capturedAt < earliest) earliest = f.capturedAt;
    const d = new Date(Number.isFinite(earliest) ? earliest : from);
    onJump(d.getHours(), Math.floor(d.getMinutes() / 10) * 10);
  };

  /** 「问 AI」：这一段动态（只带 id、时间和标题；真正发给模型的内容由 AI 页按守卫规则现取） */
  const askAbout = (seg: DaySegment) => {
    if (!onAskAi) return;
    const end = isToday ? Math.min(seg.endTime, now) : seg.endTime;
    const rep = middleFrame(frames, Math.max(seg.startTime, dayStart), end);
    onAskAi({
      source: "timeline",
      kind: "segment",
      segment: { day, id: seg.id, title: seg.title },
      start: seg.startTime,
      end,
      at: seg.startTime,
      title: seg.title,
      frames: rep ? [rep] : undefined,
    });
  };

  return (
    <div className="ta-wrap">
      <aside className="ta" aria-label={t(`${prefix}动态`)}>
        <section className="ta-card">
          <div className="ta-head">
            <span className="ta-title">{t(`${prefix}动态`)}</span>
            <span className="ta-badge">{segments.length}</span>
            <button type="button" className="ta-link" onClick={onOpenDynamics}>
              {t("查看全部")}
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
          {segments.length ? (
            <ol className="ta-ev-list" ref={listRef}>
              {segments.map((s) => {
                const end = isToday ? Math.min(s.endTime, now) : s.endTime;
                const active = s.id === activeId;
                return (
                  <li key={s.id} className={onAskAi ? "ta-ev-li has-ask" : undefined}>
                    <button
                      type="button"
                      className={`ta-ev${active ? " active" : ""}`}
                      data-seg={s.id}
                      aria-current={active ? "true" : undefined}
                      title={`${s.title}\n${tf("跳到 {time}", { time: fmtHm(Math.max(s.startTime, dayStart)) })}`}
                      onClick={() => jumpTo(s)}
                    >
                      <span className="ta-ev-pt" aria-hidden />
                      <span className="ta-ev-row">
                        <time className="ta-ev-when">
                          {fmtHm(s.startTime)} – {fmtHm(end)}
                        </time>
                        {s.id === liveId && <span className="ta-live">进行中</span>}
                        {s.appIds.length > 0 && (
                          <span className="ta-ev-icons" title={s.appIds.map((id) => appName(id)).join(" · ")}>
                            {s.appIds.slice(0, 4).map((id) => (
                              <AppIcon key={id} id={id} icons={icons} name={appName(id)} size={14} />
                            ))}
                          </span>
                        )}
                      </span>
                      <span className="ta-ev-title">{s.title}</span>
                      {s.summary && <span className="ta-ev-sum">{s.summary}</span>}
                    </button>
                    {/* 不能放进上面的按钮里（按钮不能套按钮）：绝对定位压在第一行右端预留的位置上 */}
                    {onAskAi && (
                      <button
                        type="button"
                        className="ta-ask"
                        title={t("就这段动态问 AI")}
                        aria-label={tf("问 AI：{title}", { title: s.title })}
                        onClick={() => askAbout(s)}
                      >
                        <AiAssistantIcon size={14} strokeWidth={1.75} aria-hidden />
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : (
            <div className="ta-empty">
              <AiAssistantIcon size={20} strokeWidth={1.75} aria-hidden className="ta-empty-icon" />
              <span className="ta-empty-title">还没有动态</span>
              <span className="ta-empty-hint">
                {isToday ? "AI 会在后台把每段时间自动归纳成动态。" : "可以到动态页为这一天补全动态。"}
              </span>
              <button type="button" className="ta-link ta-empty-link" onClick={onOpenDynamics}>
                去动态页
                <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          )}
        </section>
      </aside>
    </div>
  );
}
