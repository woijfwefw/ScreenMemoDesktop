import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AskAiContext } from "../pages/ai/types";
import { History, Monitor, Search, SearchX, X } from "lucide-react";
import { AiAssistantIcon } from "../shell/AiIcon";
import type { FrameRow, HomeStats } from "../types";
import type { Page } from "../shell/types";
import { useIncrementalGrid } from "../hooks";
import { Button } from "../ui/Button";
import { fmtSize } from "../format";
import { tf, useT } from "../i18n";
import { openSettingsSection } from "../settings/model";
import { Scrubber } from "./Scrubber";
import { TodayAside } from "./TodayAside";
import { useDaySegments } from "./useDaySegments";
import { segmentForHour } from "./segmentsView";
import type { AppPalette } from "./appColor";
import { dayStartMs, hourStartMs } from "./bins";
import { middleFrame } from "./spanPick";
import { AppIcon, FrameCard, fmtClock } from "./FrameCard";
import "./aiEntry.css";

/* 时间线页（E · 融合版）：
     中间列 = 24h 活动条（搜索时换成同高的结果条）+ 滚动容器
              （工具行：分段 tabs / 筛选 chips · 当日概况条 · 摘要；下面是小时段网格）
     右栏   = TodayAside（只有今日动态），收起时网格列宽过渡到 0
   原右栏的「今日概况」= 工具行中间那条 DayStats（记录时长 · 本机存储；帧数就是「全部」tab）；
   「应用分布」与当天的应用数 = 标题栏的应用筛选按钮和它的弹层（AppFilter.tsx）。
   本组件持有「正在看的小时」（滚动联动）、跳转、分段 tabs 与小时分组；
   数据、筛选、搜索、查看器状态都在 App.tsx。样式在 timeline/page.css 的 .tp-* 段。 */

export type TimelinePageProps = {
  day: string;
  isToday: boolean;
  now: number;
  /** 所选日期的全部帧（未筛选，最新在前） */
  frames: FrameRow[];
  /** 搜索结果；null = 不在搜索 */
  results: FrameRow[] | null;
  query: string;
  onClearQuery: () => void;
  appFilter: string | null;
  onAppFilter: (id: string | null) => void;
  deviceFilter: string | null;
  onDeviceFilter: (id: string | null) => void;
  devices: HomeStats["devices"];
  stats: HomeStats | null;
  recording: boolean;
  asideOpen: boolean;
  icons: Record<string, string>;
  /** 当天的应用调色板（App.tsx 算一次，与标题栏应用筛选弹层共用）：活动条按它给柱子分段着色 */
  palette: AppPalette;
  appName: (id: string | null) => string;
  requestIcons: (ids: string[]) => void;
  /** list = 当前显示的帧（查看器里上一帧 / 下一帧在这里面走） */
  onOpenFrame: (frame: FrameRow, list: FrameRow[]) => void;
  onToggleStar: (f: FrameRow) => void;
  onOpenPage: (p: Page) => void;
  /** 「问 AI」（M7 加按钮：选中的一帧 / 一段、搜索结果）：App 切到 AI 页并把上下文放进输入框 */
  onAskAi?: (ctx: AskAiContext) => void;
  /** 从 AI 页「在时间线中定位」过来：滚到这个时刻（M7 实现；seq 只增，同一个时刻也能再跳） */
  focusTime?: { time: number; seq: number } | null;
};

type Tab = "all" | "starred" | "noted";
type Section = {
  key: string;
  /** 小时段的小时；搜索态按天分组时为 null */
  hour: number | null;
  ts: number;
  frames: FrameRow[];
  /** 在 shown 里的首 / 末下标（shown 按时间倒序，同一段连续） */
  first: number;
  last: number;
  /** 段内应用，按帧数降序 */
  apps: string[];
};
type PendingJump = { hour: number; minute?: number; instant?: boolean };

const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (n: number) => String(n).padStart(2, "0");
const hm = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const dateKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hasNote = (f: FrameRow) => !!f.note?.trim();
const EMPTY_IDS: ReadonlySet<number> = new Set();
/** 吸顶小时标题高度（与 page.css 的 .tp-hour-head 一致） */
const HEAD_H = 52;
/** 滚动联动的「吸顶线」：段顶进入这条线以内就算正在看它 */
const SPY_LINE = 60;
/** 搜索结果「问 AI」带上最前面几条结果 */
const ASK_RESULTS = 12;

/** 搜索态的天分组标题：「今天 11月10日 周二」/「11月3日 周一」/「2025年12月31日 周三」 */
function dayTitle(ms: number): { main: string; sub: string } {
  const d = new Date(ms);
  const now = new Date();
  const k = dateKey(d);
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  const rel =
    k === dateKey(now) ? "今天" : k === dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) ? "昨天" : "";
  if (rel) return { main: rel, sub: `${md} ${WD[d.getDay()]}` };
  const y = d.getFullYear() !== now.getFullYear() ? `${d.getFullYear()}年` : "";
  return { main: `${y}${md}`, sub: WD[d.getDay()] };
}

export default function TimelinePage({
  day,
  isToday,
  now,
  frames,
  results,
  query,
  onClearQuery,
  appFilter,
  onAppFilter,
  deviceFilter,
  onDeviceFilter,
  devices,
  stats,
  recording,
  asideOpen,
  icons,
  palette,
  appName,
  requestIcons,
  onOpenFrame,
  onToggleStar,
  onOpenPage,
  onAskAi,
  focusTime = null,
}: TimelinePageProps) {
  const t = useT();
  const searching = results !== null;
  const q = query.trim();
  const [tab, setTab] = useState<Tab>("all");

  /* ---------- 帧集：搜索优先 → 应用 / 设备筛选 → 分段 tabs ---------- */
  const base = results ?? frames;
  const filteredAD = useMemo(
    () => base.filter((f) => (!appFilter || f.appId === appFilter) && (!deviceFilter || f.deviceId === deviceFilter)),
    [base, appFilter, deviceFilter],
  );
  const tabCounts = useMemo(() => {
    let starred = 0;
    let noted = 0;
    for (const f of filteredAD) {
      if (f.starred) starred++;
      if (hasNote(f)) noted++;
    }
    return { all: filteredAD.length, starred, noted };
  }, [filteredAD]);
  const shown = useMemo(
    () => (tab === "all" ? filteredAD : filteredAD.filter(tab === "starred" ? (f) => f.starred : hasNote)),
    [filteredAD, tab],
  );
  // 活动条：有筛选时把命中的部分画实，其余退成幽灵柱
  const matches = useMemo(() => {
    if (!appFilter && !deviceFilter && tab === "all") return null;
    return (f: FrameRow) =>
      (!appFilter || f.appId === appFilter) &&
      (!deviceFilter || f.deviceId === deviceFilter) &&
      (tab === "all" || (tab === "starred" ? f.starred : hasNote(f)));
  }, [appFilter, deviceFilter, tab]);

  /* ---------- 分组：平时按小时，搜索时按天 ---------- */
  const sections = useMemo(() => {
    const map = new Map<string, Section>();
    shown.forEach((f, i) => {
      const d = new Date(f.capturedAt);
      const hour = d.getHours();
      const key = searching ? dateKey(d) : String(hour);
      let s = map.get(key);
      if (!s) {
        s = { key, hour: searching ? null : hour, ts: f.capturedAt, frames: [], first: i, last: i, apps: [] };
        map.set(key, s);
      }
      s.frames.push(f);
      s.last = i;
    });
    const list = [...map.values()];
    for (const s of list) {
      const c = new Map<string, number>();
      for (const f of s.frames) if (f.appId) c.set(f.appId, (c.get(f.appId) ?? 0) + 1);
      s.apps = [...c.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    }
    return list;
  }, [shown, searching]);
  const sectionByHour = useMemo(() => {
    const m = new Map<number, Section>();
    for (const s of sections) if (s.hour !== null) m.set(s.hour, s);
    return m;
  }, [sections]);
  const sectionByHourRef = useRef(sectionByHour);
  sectionByHourRef.current = sectionByHour;

  /* ---------- 增量渲染（一次挂太多 <img> 会卡）---------- */
  const pageKey = `${day}|${searching ? `q:${q}` : ""}`;
  const filterKey = `${appFilter ?? ""}|${deviceFilter ?? ""}|${tab}`;
  const { count, hasMore, sentinelRef, renderThrough } = useIncrementalGrid(shown.length, `${pageKey}|${filterKey}`);

  /* ---------- 动态（右栏 + 小时标题右侧的 AI 标题） ---------- */
  const segments = useDaySegments(day);
  const dayStart = useMemo(() => dayStartMs(day), [day]);

  // 图标按需加载：当天出现过的应用（右栏 / 活动条提示 / 小时标题）+ 搜索结果已渲染部分 + 动态里的应用
  const iconKey = useMemo(() => {
    const ids = new Set<string>();
    for (const f of frames) if (f.appId) ids.add(f.appId);
    if (results) for (const f of results.slice(0, count)) if (f.appId) ids.add(f.appId);
    for (const s of segments) for (const id of s.appIds) ids.add(id);
    return [...ids].sort().join("\n");
  }, [frames, results, count, segments]);
  useEffect(() => {
    if (iconKey) requestIcons(iconKey.split("\n").slice(0, 160));
  }, [iconKey, requestIcons]);

  /* ---------- 滚动联动：正在看的小时 ---------- */
  const scrollRef = useRef<HTMLElement>(null);
  const [activeHour, setActiveHour] = useState<number | null>(null);
  const activeRef = useRef(activeHour);
  activeRef.current = activeHour;
  /** 程序跳转时钉住目标小时：平滑滚动途中不闪；列表太短滚不到那里时也不被改回去。
   *  用户自己动滚轮 / 指针 / 键盘时解除。 */
  const pinnedRef = useRef<number | null>(null);

  const syncActive = useCallback(() => {
    const el = scrollRef.current;
    if (!el || searching) {
      setActiveHour(null);
      return;
    }
    const secs = el.querySelectorAll<HTMLElement>(".tp-hour[data-hour]");
    if (!secs.length) {
      setActiveHour(null);
      return;
    }
    const top = el.scrollTop;
    let h = Number(secs[0].dataset.hour);
    for (const s of secs) {
      if (s.offsetTop - SPY_LINE <= top) h = Number(s.dataset.hour);
      else break;
    }
    // 滚到底时最后一段（最早的小时）永远顶不到吸顶线 —— 到底就算最后一段
    if (secs.length > 1 && top > 0 && top >= el.scrollHeight - el.clientHeight - 2) h = Number(secs[secs.length - 1].dataset.hour);
    const pin = pinnedRef.current;
    if (pin !== null) {
      if (sectionByHourRef.current.has(pin)) h = pin;
      else pinnedRef.current = null;
    }
    setActiveHour(h);
  }, [searching]);

  const releasePin = useCallback(() => {
    if (pinnedRef.current === null) return;
    pinnedRef.current = null;
    syncActive();
  }, [syncActive]);

  useLayoutEffect(() => {
    syncActive();
  }, [syncActive, sections, count]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncActive());
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncActive]);

  /* ---------- 跳转（活动条 / 右栏动态 / 键盘）---------- */
  const [flashIds, setFlashIds] = useState<ReadonlySet<number>>(EMPTY_IDS);
  const flashTimer = useRef<number | undefined>(undefined);
  const flashRaf = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current);
      if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current);
    },
    [],
  );
  const triggerFlash = useCallback((ids: number[]) => {
    // 先清掉再加回：连续点同一格时动画能重新播
    setFlashIds(EMPTY_IDS);
    window.clearTimeout(flashTimer.current);
    if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current);
    flashRaf.current = requestAnimationFrame(() => {
      flashRaf.current = requestAnimationFrame(() => {
        flashRaf.current = undefined;
        setFlashIds(new Set(ids));
        flashTimer.current = window.setTimeout(() => setFlashIds(EMPTY_IDS), 1000);
      });
    });
  }, []);

  /** 滚到小时段；给了分钟就把那 10 分钟的第一张卡滚到吸顶标题下方，并让这几张卡闪一下 */
  const scrollToTarget = useCallback(
    (hour: number, minute?: number, instant?: boolean) => {
      const el = scrollRef.current;
      const sec = el?.querySelector<HTMLElement>(`.tp-hour[data-hour="${hour}"]`);
      if (!el || !sec) return;
      let y = sec.offsetTop;
      let ids: number[] = [];
      if (minute !== undefined) {
        const s = sectionByHourRef.current.get(hour);
        ids = (s?.frames ?? [])
          .filter((f) => {
            const m = new Date(f.capturedAt).getMinutes();
            return m >= minute && m < minute + 10;
          })
          .map((f) => f.id);
        const card = ids.length ? sec.querySelector<HTMLElement>(`[data-frame-id="${ids[0]}"]`) : null;
        if (card) {
          const cardTop = card.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
          y = Math.max(y, cardTop - HEAD_H - 16);
        }
      }
      const target = Math.max(0, Math.min(y, el.scrollHeight - el.clientHeight));
      const moving = !instant && Math.abs(el.scrollTop - target) > 2;
      if (instant) el.scrollTop = y;
      else el.scrollTo({ top: y, behavior: "smooth" });
      if (!ids.length) return;
      if (!moving) {
        triggerFlash(ids);
        return;
      }
      // 远距离平滑滚动要几百毫秒：等滚完（scrollend，兜底 900ms）再闪，不然卡片到位时动画已经放完了
      let fired = false;
      const fire = () => {
        if (fired) return;
        fired = true;
        el.removeEventListener("scrollend", fire);
        window.clearTimeout(fallback);
        triggerFlash(ids);
      };
      el.addEventListener("scrollend", fire);
      const fallback = window.setTimeout(fire, 900);
    },
    [triggerFlash],
  );

  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  // App 传进来的 onClearQuery 可能是内联箭头函数：放进 ref，免得 jump 每次渲染都换身份
  const clearQueryRef = useRef(onClearQuery);
  clearQueryRef.current = onClearQuery;
  const jump = useCallback(
    (hour: number, minute?: number) => {
      if (searching) {
        // 搜索态没有小时段：先退出搜索，等时间线渲染出来再跳
        clearQueryRef.current();
        setPendingJump({ hour, minute });
        return;
      }
      const s = sectionByHourRef.current.get(hour);
      if (!s) return; // 当前筛选下这个小时没有帧
      pinnedRef.current = hour;
      setActiveHour(hour);
      if (s.last >= count) {
        // 目标还没挂载：先把窗口展开到这一段的末尾，布局完成后再滚（见下面的 effect）
        renderThrough(s.last);
        setPendingJump({ hour, minute });
        return;
      }
      setPendingJump(null);
      scrollToTarget(hour, minute);
    },
    [searching, count, renderThrough, scrollToTarget],
  );

  /* 换天 / 换搜索：回到顶部；只换筛选 / tab：尽量停在原来那个小时 */
  const lastKeys = useRef({ pageKey, filterKey });
  useLayoutEffect(() => {
    const prev = lastKeys.current;
    if (prev.pageKey === pageKey && prev.filterKey === filterKey) return;
    lastKeys.current = { pageKey, filterKey };
    const el = scrollRef.current;
    pinnedRef.current = null;
    if (prev.pageKey !== pageKey) {
      // 挂起的跳转不清：搜索态里点右栏动态是「先退出搜索再跳」，正是靠它在退出后执行
      if (el) el.scrollTop = 0;
      return;
    }
    const keep = activeRef.current;
    if (el && el.scrollTop > SPY_LINE && keep !== null && sectionByHourRef.current.has(keep)) {
      setPendingJump({ hour: keep, instant: true });
    } else if (el) {
      el.scrollTop = 0;
    }
  }, [pageKey, filterKey]);

  // 执行挂起的跳转：目标段完整挂载后才滚
  useLayoutEffect(() => {
    if (!pendingJump || searching) return;
    const s = sectionByHour.get(pendingJump.hour);
    if (!s) {
      setPendingJump(null);
      return;
    }
    if (s.last >= count) {
      renderThrough(s.last);
      return;
    }
    pinnedRef.current = pendingJump.hour;
    setActiveHour(pendingJump.hour);
    scrollToTarget(pendingJump.hour, pendingJump.minute, pendingJump.instant);
    setPendingJump(null);
  }, [pendingJump, searching, sectionByHour, count, renderThrough, scrollToTarget]);

  /* ---------- 从别处「在时间线中定位」过来（AI 页、查看器）：滚到那一刻并让那 10 分钟的卡片闪一下 ----------
     App 已经切好日期、设好 / 清掉应用筛选；这里等这一天的帧到了再跳（帧在 App 里异步加载，切天后的头一刻还是前一天的）。
     那个小时在当前筛选下没有帧时跳到最近的有帧的小时；等了 5 秒这一天还是没有帧就作罢。seq 只增：同一刻也能再跳一次。 */
  const focusDone = useRef(0);
  const focusSince = useRef<{ seq: number; at: number } | null>(null);
  const [focusRetry, setFocusRetry] = useState(0);
  useEffect(() => {
    if (!focusTime || focusDone.current === focusTime.seq) return;
    const target = new Date(focusTime.time);
    if (dateKey(target) !== day) return; // App 的日期还没切过来
    if (focusSince.current?.seq !== focusTime.seq) focusSince.current = { seq: focusTime.seq, at: Date.now() };
    const loaded = frames.length > 0 && dateKey(new Date(frames[0].capturedAt)) === day;
    if (!loaded) {
      if (Date.now() - focusSince.current.at > 5000) {
        focusDone.current = focusTime.seq;
        return;
      }
      // 帧还没到：过一会儿再看（帧一到 frames 变了也会重跑）
      const h = window.setTimeout(() => setFocusRetry((x) => x + 1), 500);
      return () => window.clearTimeout(h);
    }
    focusDone.current = focusTime.seq;
    const want = target.getHours();
    // 搜索态的分组是按天的：按当天的帧找小时（jump 会先退出搜索再跳）
    const hours = searching
      ? [...new Set(frames.map((f) => new Date(f.capturedAt).getHours()))]
      : [...sectionByHour.keys()];
    if (!hours.length) return;
    const hour = hours.includes(want) ? want : hours.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
    jump(hour, hour === want ? Math.floor(target.getMinutes() / 10) * 10 : undefined);
  }, [focusTime, day, frames, sectionByHour, searching, jump, focusRetry]);

  /* ---------- 右栏：首帧之后才开列宽过渡（加载时按偏好收起不会看到滑动） ---------- */
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => setReady(true));
    });
    return () => cancelAnimationFrame(id);
  }, []);

  /* ---------- 回调 ---------- */
  // 稳定引用：shown 每次刷新都是新数组，直接进依赖会让 memo 的卡片整屏重画；打开时再从 ref 取当时的列表
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const openCard = useCallback((f: FrameRow) => onOpenFrame(f, shownRef.current), [onOpenFrame]);
  const openDynamics = useCallback(() => onOpenPage("dynamics"), [onOpenPage]);

  /* ---------- 「问 AI」：App 切到 AI 页、开新对话，把上下文放进输入框（只带 id、时间和显示用的字段；
     真正发给模型的内容由 AI 页按守卫规则现取） ---------- */
  /** 一个小时段（时间线的「一段」）：有应用筛选时带上这个应用 */
  const askHour = (s: Section) => {
    if (!onAskAi || s.hour === null) return;
    const start = hourStartMs(dayStart, s.hour);
    const full = hourStartMs(dayStart, s.hour + 1);
    const end = isToday ? Math.max(start + 1, Math.min(full, now)) : full;
    const seg = segmentForHour(segments, s.hour, dayStart);
    const rep = middleFrame(s.frames, start, end);
    onAskAi({
      source: "timeline",
      kind: "span",
      start,
      end,
      appId: appFilter ?? null,
      at: start,
      title: appFilter ? appName(appFilter) : seg?.title ?? (s.apps.slice(0, 3).map((id) => appName(id)).join(t("、")) || undefined),
      frames: rep ? [rep] : undefined,
    });
  };
  /** 搜索结果：搜索词 + 最前面的 ASK_RESULTS 条结果（缩略图 / 让 AI 先看它们） */
  const askSearch = () => {
    if (!onAskAi || !q || !shown.length) return;
    onAskAi({
      source: "search",
      kind: "frame",
      frames: shown.slice(0, ASK_RESULTS),
      at: shown[0].capturedAt,
      appId: appFilter ?? undefined,
      title: q,
      query: q,
    });
  };

  /* ---------- 渲染 ---------- */
  const rendered = sections.filter((s) => s.first < count);
  const filtered = shown.length !== base.length;
  const deviceName = deviceFilter ? devices.find((d) => d.id === deviceFilter)?.name ?? "设备" : "";
  const summary = searching
    ? `${sections.length} 天 · 最新在前`
    : `${filtered ? `命中 ${shown.length} 帧 · ` : ""}${sections.length} 个时段 · 最新在前`;
  const oldest = shown.length ? shown[shown.length - 1] : null;

  const tabs: { key: Tab; label: string; n: number }[] = [
    { key: "all", label: "全部", n: tabCounts.all },
    { key: "starred", label: "收藏", n: tabCounts.starred },
    { key: "noted", label: "有备注", n: tabCounts.noted },
  ];

  return (
    <div className={`tp-body${asideOpen ? "" : " aside-off"}${ready ? " ready" : ""}`}>
      <div className="tp-center">
        {searching ? (
          <div className="tp-searchbar" role="status">
            <Search aria-hidden />
            <span className="tp-searchbar-q">
              搜索「<b>{q}</b>」
            </span>
            <span className="dot">·</span>
            <span className="tnum">命中 {shown.length} 帧</span>
            <button type="button" className="tp-link" onClick={onClearQuery}>
              清除
            </button>
            {onAskAi && shown.length > 0 && (
              <button
                type="button"
                className="tp-ask tp-ask-search"
                title={tf("开一个新对话，带上「{q}」和最前面的 {n} 条结果", { q, n: Math.min(ASK_RESULTS, shown.length) })}
                onClick={askSearch}
              >
                <AiAssistantIcon aria-hidden />
                {t("问 AI")}
              </button>
            )}
          </div>
        ) : (
          <Scrubber
            day={day}
            isToday={isToday}
            now={now}
            frames={frames}
            matches={matches}
            activeHour={activeHour}
            appName={appName}
            palette={palette}
            onJump={jump}
            icons={icons}
            recording={recording}
          />
        )}

        <main
          className="tp-scroll"
          ref={scrollRef}
          onScroll={syncActive}
          onWheel={releasePin}
          onPointerDown={releasePin}
          onKeyDown={releasePin}
          onTouchStart={releasePin}
        >
          <div className="tp-inner">
            <div className="tp-bar">
              <div className="tp-bar-left">
                <div className="tp-tabs" role="tablist" aria-label="时间线分段">
                  {tabs.map((tb) => (
                    <button
                      key={tb.key}
                      type="button"
                      role="tab"
                      aria-selected={tab === tb.key}
                      className={`tp-tab${tab === tb.key ? " active" : ""}`}
                      onClick={() => setTab(tb.key)}
                    >
                      {tb.label} <span className="n">{tb.n}</span>
                    </button>
                  ))}
                </div>
                {(appFilter || deviceFilter) && (
                  <div className="tp-chips">
                    {appFilter && (
                      <span className="tp-chip">
                        <AppIcon icon={icons[appFilter]} name={appName(appFilter)} size={14} />
                        <span className="label">{appName(appFilter)}</span>
                        <button type="button" title="清除应用筛选" aria-label="清除应用筛选" onClick={() => onAppFilter(null)}>
                          <X aria-hidden />
                        </button>
                      </span>
                    )}
                    {deviceFilter && (
                      <span className="tp-chip tp-chip-device">
                        <Monitor aria-hidden className="lead" />
                        <span className="label">{deviceName}</span>
                        <button type="button" title="清除设备筛选" aria-label="清除设备筛选" onClick={() => onDeviceFilter(null)}>
                          <X aria-hidden />
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </div>
              {/* 当日概况：说的是「这一天」，搜索结果跨天，搜索时不显示 */}
              {!searching && (
                <DayStats frames={frames} isToday={isToday} totalSize={stats?.totalSize ?? null} />
              )}
              {shown.length > 0 && <div className="tp-summary">{summary}</div>}
            </div>

            {shown.length === 0 ? (
              <EmptyState
                searching={searching}
                baseCount={base.length}
                filteredCount={filteredAD.length}
                tab={tab}
                recording={recording}
                isToday={isToday}
                onShowAll={() => setTab("all")}
                onClearFilters={() => {
                  onAppFilter(null);
                  onDeviceFilter(null);
                }}
                onClearQuery={onClearQuery}
                onOpenSettings={() => {
                  // 「去开始录制」直接落在设置页的「录制」分类上
                  openSettingsSection("recording");
                  onOpenPage("settings");
                }}
              />
            ) : (
              rendered.map((s) => {
                const seg = s.hour !== null ? segmentForHour(segments, s.hour, dayStart) : null;
                const title = s.hour === null ? dayTitle(s.ts) : null;
                return (
                  <section key={s.key} className="tp-hour" data-hour={s.hour ?? undefined}>
                    <header className="tp-hour-head">
                      <div className="tp-hour-title">
                        {s.hour !== null ? (
                          <span className="tp-hour-range">
                            {pad(s.hour)}:00<span className="to"> – {pad(s.hour + 1)}:00</span>
                          </span>
                        ) : (
                          <span className="tp-hour-range">
                            {title!.main}
                            <span className="to"> {title!.sub}</span>
                          </span>
                        )}
                        <span className="tp-badge">{s.frames.length} 帧</span>
                        {s.apps.length > 0 && (
                          <span className="tp-icon-stack">
                            {s.apps.slice(0, 5).map((id) => (
                              <AppIcon key={id} icon={icons[id]} name={appName(id)} size={18} title={appName(id)} />
                            ))}
                          </span>
                        )}
                        {s.apps.length > 5 && <span className="tp-more-apps">+{s.apps.length - 5}</span>}
                      </div>
                      {(() => {
                        const event = seg && (
                          <div className="tp-hour-event" title={seg.summary ? `${seg.title}\n${seg.summary}` : seg.title}>
                            <AiAssistantIcon aria-hidden />
                            <span className="t">{seg.title}</span>
                            <span className="sep" />
                            <time>
                              {hm(seg.startTime)} – {hm(seg.endTime)}
                            </time>
                          </div>
                        );
                        // 「问 AI」只给小时段（搜索态按天分组，那里用结果条上的「问 AI」）；悬停这一段或键盘聚焦时出现
                        if (!onAskAi || s.hour === null) return event;
                        return (
                          <div className="tp-hour-side">
                            {event}
                            <button
                              type="button"
                              className="tp-ask tp-ask-hour"
                              title={tf("就 {from}–{to} 这一段问 AI", { from: `${pad(s.hour)}:00`, to: `${pad(s.hour + 1)}:00` })}
                              onClick={() => askHour(s)}
                            >
                              <AiAssistantIcon aria-hidden />
                              {t("问 AI")}
                            </button>
                          </div>
                        );
                      })()}
                    </header>
                    <div className="tp-grid">
                      {s.frames.slice(0, count - s.first).map((f) => (
                        <FrameCard
                          key={f.id}
                          frame={f}
                          appName={appName}
                          icon={f.appId ? icons[f.appId] : undefined}
                          onOpen={openCard}
                          onToggleStar={onToggleStar}
                          flash={flashIds.has(f.id)}
                        />
                      ))}
                    </div>
                  </section>
                );
              })
            )}

            {shown.length > 0 && hasMore && (
              <div className="tp-more" ref={sentinelRef}>
                已显示 {count} / {shown.length} 帧，继续滚动加载…
              </div>
            )}
            {shown.length > 0 && !hasMore && oldest && (
              <div className="tp-end">
                {searching
                  ? `已显示全部 ${shown.length} 条结果`
                  : `${isToday ? "今天" : "当天"}最早一帧 · ${fmtClock(oldest.capturedAt)}`}
              </div>
            )}
          </div>
        </main>
      </div>

      <div className="tp-aside-wrap" inert={!asideOpen}>
        <TodayAside
          day={day}
          isToday={isToday}
          now={now}
          frames={frames}
          segments={segments}
          activeHour={searching ? null : activeHour}
          appName={appName}
          icons={icons}
          onJump={jump}
          onOpenDynamics={openDynamics}
          requestIcons={requestIcons}
          onAskAi={onAskAi}
        />
      </div>
    </div>
  );
}

/* ---------- 当日概况条（工具行中间；原右栏「今日概况」卡） ----------
   一行小字：记录时长 · 本机存储。全部是「这一天」的数（不受应用 / 设备 / tabs 筛选影响），看的不是今天时写「当日」。
   - 帧数不重复：「全部」tab 就是当天帧数；「最近一帧」= 记录时长的终点（精确到秒的放进提示）。
   - 应用不在这里：当天的应用数 + 叠放图标在标题栏的应用筛选按钮上，点开就是应用分布（AppFilter.tsx）。
   - 搜索时不显示（结果跨天，「这一天」说不通）；空的一天也不显示（没有可说的）。
   - 窄了逐级让位（page.css .tp-stats 的容器查询，按概况条自己分到的宽度）：
     先去掉存储的「今日 +…」、时长的「· N 小时 M 分」，再整项去掉存储、去掉时长标签，最后整条不显示。
     再意外的情况（英文、很长的筛选 chip）由 flex-wrap + 定高裁切兜底：放不下的整项折到看不见的第二行，不会半截。
   - frames 每 15 秒轮询一次才换引用；统计只在 frames 变了时重算，组件 memo，滚动联动的重渲染不碰它。 */

/** 一天的概况：没有帧时为 null */
function summarizeDay(frames: FrameRow[]): { first: number; last: number; bytes: number } | null {
  if (!frames.length) return null;
  let first = Infinity;
  let last = -Infinity;
  let bytes = 0;
  for (const f of frames) {
    if (f.capturedAt < first) first = f.capturedAt;
    if (f.capturedAt > last) last = f.capturedAt;
    bytes += f.fileSize || 0;
  }
  return { first, last, bytes };
}

/** 时长：「13 小时 16 分」/「45 分钟」/「不到 1 分钟」 */
function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  if (total < 1) return tf("不到 1 分钟", {});
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? tf("{h} 小时 {m} 分", { h, m }) : tf("{m} 分钟", { m });
}

const hms = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const DayStats = memo(function DayStats({
  frames,
  isToday,
  totalSize,
}: {
  frames: FrameRow[];
  isToday: boolean;
  /** 本机全部记录的占用；首轮 home_stats 回来之前为 null */
  totalSize: number | null;
}) {
  const t = useT();
  const day = useMemo(() => summarizeDay(frames), [frames]);
  if (!day) return null;
  const span = fmtDuration(day.last - day.first);
  const added = fmtSize(day.bytes);

  return (
    <div className="tp-stats" role="group" aria-label={t(isToday ? "今日概况" : "当日概况")}>
      <span
        className="tp-stat tp-stat-span"
        title={tf("首帧 {first} · 最近一帧 {last}\n共 {span}", { first: hms(day.first), last: hms(day.last), span })}
      >
        <span className="tp-stat-l">{t("记录时长")}</span>
        <span className="tp-stat-v">
          {hm(day.first)}
          <span className="tp-stat-dash">–</span>
          {hm(day.last)}
        </span>
        <span className="tp-stat-s">· {span}</span>
      </span>

      {totalSize !== null && (
        <span
          className="tp-stat tp-stat-disk"
          title={tf(isToday ? "本机全部记录共 {total}，今日新增 {day}" : "本机全部记录共 {total}，当日新增 {day}", {
            total: fmtSize(totalSize),
            day: added,
          })}
        >
          <span className="tp-stat-l">{t("本机存储")}</span>
          <span className="tp-stat-v">{fmtSize(totalSize)}</span>
          <span className="tp-stat-s">· {tf(isToday ? "今日 +{size}" : "当日 +{size}", { size: added })}</span>
        </span>
      )}
    </div>
  );
});

/* ---------- 空状态（沿用旧时间线的四种情形，换成 E 的样式） ---------- */
function EmptyState({
  searching,
  baseCount,
  filteredCount,
  tab,
  recording,
  isToday,
  onShowAll,
  onClearFilters,
  onClearQuery,
  onOpenSettings,
}: {
  searching: boolean;
  baseCount: number;
  filteredCount: number;
  tab: Tab;
  recording: boolean;
  isToday: boolean;
  onShowAll: () => void;
  onClearFilters: () => void;
  onClearQuery: () => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  // 分段 tab 挡住了（有帧，但没有收藏 / 备注）。「在哪」× 哪个 tab 各写成一整句，译文才通顺
  if (filteredCount > 0 && tab !== "all") {
    const starred = tab === "starred";
    const title = searching
      ? starred
        ? t("搜索结果里没有收藏的帧")
        : t("搜索结果里没有写过备注的帧")
      : isToday
        ? starred
          ? t("今天没有收藏的帧")
          : t("今天没有写过备注的帧")
        : starred
          ? t("这一天没有收藏的帧")
          : t("这一天没有写过备注的帧");
    return (
      <div className="tp-empty">
        <SearchX aria-hidden />
        <b>{title}</b>
        <span>{starred ? t("在卡片右上角点星标，或在查看器里收藏。") : t("在查看器里给某一帧写句备注，它会进入全文检索。")}</span>
        <Button variant="outline" size="sm" onClick={onShowAll}>
          {t("查看全部")}
        </Button>
      </div>
    );
  }
  // 应用 / 设备筛选挡住了
  if (baseCount > 0) {
    return (
      <div className="tp-empty">
        <SearchX aria-hidden />
        <b>{t("当前筛选条件下没有帧")}</b>
        <span>{searching ? t("搜索有结果，只是被应用 / 设备筛选挡住了。") : t("这一天有记录，只是被应用 / 设备筛选挡住了。")}</span>
        <Button variant="outline" size="sm" onClick={onClearFilters}>
          {t("清除筛选")}
        </Button>
      </div>
    );
  }
  if (searching) {
    return (
      <div className="tp-empty">
        <SearchX aria-hidden />
        <b>{t("没有找到匹配的画面")}</b>
        <span>{t("换个词试试——OCR 已索引画面里的所有文字。")}</span>
        <Button variant="outline" size="sm" onClick={onClearQuery}>
          {t("清除搜索")}
        </Button>
      </div>
    );
  }
  return (
    <div className="tp-empty">
      <History aria-hidden />
      <b>{t("这一天还没有记录")}</b>
      <span>
        {recording ? t("引擎正在记录，稍等片刻就会出现新的帧。") : t("到「设置」里开始录制，这里会持续出现你的屏幕记忆。")}
      </span>
      {!recording && (
        <Button variant="primary" size="sm" onClick={onOpenSettings}>
          {t("去开始录制")}
        </Button>
      )}
    </div>
  );
}
