/**
 * 动态：AI 把一天的截图按时间窗归纳成可读的事件。
 *
 * 窗口规划（5 分钟贪心窗 + 20 秒采样）由主进程幂等完成；
 * 归纳在前端逐窗调用视觉模型（间隔限速），完成一段刷新一段。
 *
 * 版式和时间线同一套：日期在标题栏（App 的 selectedDay，两页共用一天，日历 / ‹ › / 回到今天 都在那里）；
 * 左栏顶上吸顶的是当天动态条（外形和用法同时间线的活动条，但每段动态一块，./dynamics/EventStrip.tsx）
 * + 工具栏（状态 tabs · 全部收起 · 设置 · 补全/重建），
 * 下面按小时分组，每段一张日记卡片（时间槽 | 标题 + 正文 + 时间节点 + 敏感操作 | 代表截图）。
 * 点任何一段在右侧打开详情抽屉（经过、涉及、记下的、全部截图、合并前的原始事件……）：从画布顶到底的整条侧栏，
 * 头部重复这一段的时间和标题，↑ / ↓ 换一条时选中跟着走，Esc 关闭并回到卡片。宽窗口并排（挤窄左栏），窄窗口盖在右侧。
 * 卡片在 ./dynamics/JournalCard.tsx、抽屉在 ./dynamics/Drawer.tsx（都读
 * ./dynamics/eventVM.ts 的视图模型），共用零件在 ./dynamics/Row.tsx，
 * 纯函数在 ./dynamics/model.ts，样式在 ./dynamics.css。
 */
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent } from "react";
import type { AskAiContext } from "./ai/types";
import { ArrowDown, ArrowUp, ChevronsDownUp } from "lucide-react";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { hasOpenLayer } from "../ui/layers";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/Popover";
import { Radio, RadioGroup } from "../ui/Radio";
import { NumField } from "../ui/NumField";
import { invoke } from "../platform";
import type { FrameRow } from "../types";
import { cancelBatch, clearDynamicsError, clearFailCount, getDynamicsRuntime, listAllDays, runDays, runSegment, subscribeDynamicsRuntime, withAiLock, type SegmentRow } from "../ai/segments";
import { tryMergeBackward } from "../ai/merge";
import { isContextConfigured, resolveContext } from "../ai/provider";
import { bindPurpose, requestEditService, useAiSettings } from "../ai/settingsStore";
import { ModelPickerPanel, currentBinding } from "../ai/ModelPicker";
import { warmCli } from "../ai/modelStore";
import { cliMetaRevision, subscribeCliMeta } from "../ai/cliInfo";
import { modelLabelFor } from "../settings/ai/util";
import { ProviderMark } from "../settings/ai/ProviderMark";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { AppIcon } from "../timeline/TodayAside";
import { SCRUB_OTHER, type AppPalette } from "../timeline/appColor";
import { currentLang, t, tf, useT } from "../i18n";
import { EventStrip, type Band, type BandSource, type StripEvent } from "./dynamics/EventStrip";
import { DyFold, DyFoldBar, descSourceOf, fmtHm, fmtNum, openInViewer, stateWord, type DrawerTarget, type RowActions, type RowCtx } from "./dynamics/Row";
import { JournalCard, segmentAskContext } from "./dynamics/JournalCard";
import { Drawer } from "./dynamics/Drawer";
import { eventVMOf } from "./dynamics/eventVM";
import { refitAll } from "./dynamics/fit";
import { dayEndMs, dayStartMs, hourStartMs } from "../timeline/bins";
import {
  filterCounts,
  foldPendingRuns,
  groupByHour,
  hasFrameCount,
  appShares,
  matchesFilter,
  mergedShares,
  segFrames,
  segState,
  segTitles,
  shareSegmentRows,
  type ListItem,
  type RowEntry,
  type SegState,
  type SegView,
  type StatusFilter,
} from "./dynamics/model";
import "./dynamics.css";

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const shiftDay = (day: string, delta: number) => {
  const d = new Date(day + "T12:00:00");
  d.setDate(d.getDate() + delta);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
const fmtUsd = (n: number) => (n >= 0.01 ? n.toFixed(4) : n.toFixed(6));
const fmtDayLabel = (day: string) => {
  if (day === todayStr()) return "今天";
  if (day === shiftDay(todayStr(), -1)) return "昨天";
  const d = new Date(day + "T00:00:00");
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
const pad2 = (n: number) => String(n).padStart(2, "0");
/**
 * 分批挂载（折叠行按成员段数计）：日记卡片一张顶好几行，展开时首屏 12 段、每批 12 段，空闲时自己往下补；
 * 全部收起时一段一行，40 / 40。
 */
const pageSize = (view: SegView) => (view === "detail" ? 12 : 40);
/** 能收起 / 展开的段：已归纳（含合并中）。待归纳 / 失败一直是一行，归纳中一直是卡片 */
const canOpen = (s: SegState) => s === "done" || s === "merging";
/** 内容区窄于这个宽度时详情抽屉盖在列表上（不再挤窄列表） */
const OVERLAY_BELOW = 880;
/** 「全部收起」开关（存储键沿用 compact；逐个浏览器记住；读写失败就当详细视图）。旧的 dy.density（要点）不再读 */
const VIEW_KEY = "dy.view";
const readView = (): SegView => {
  try {
    return localStorage.getItem(VIEW_KEY) === "compact" ? "compact" : "detail";
  } catch {
    return "detail";
  }
};
/**
 * 用户点过的展开 / 收起：只记「偏离默认」的那些段（id → 是否展开）。放在模块里：20 秒轮询、换一天、
 * 切到别的页面再回来都还在（本次运行内有效，不落盘）；删段时删掉它的记录，切换视图时整表清空。
 */
const OPEN_OVERRIDES = new Map<number, boolean>();
const OVERRIDE_CAP = 2000;
/** 没分到颜色的应用：与时间线活动条的「其他」同一个灰 */
const OTHER_COLOR = `light-dark(${SCRUB_OTHER.light}, ${SCRUB_OTHER.dark})`;

/** 取流式文本的尾巴：折掉换行只留最新的一小段，工具栏是单行 */
const tailOf = (t: string, n = 200) => {
  const flat = t.replace(/\s+/g, " ").trim();
  return flat.length > n ? `…${flat.slice(-n)}` : flat;
};

/** 顶栏日期切换用的细线箭头（文字符号在不同字号下基线不稳，SVG 不会） */
function Chevron({ dir }: { dir: "left" | "right" | "down" }) {
  const d = dir === "left" ? "M10 3.5 5.5 8l4.5 4.5" : dir === "right" ? "M6 3.5 10.5 8 6 12.5" : "M3.5 6 8 10.5 12.5 6";
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const TABS: { key: StatusFilter; label: string; dot?: string }[] = [
  { key: "all", label: "全部" },
  { key: "done", label: "已归纳", dot: "done" },
  { key: "pending", label: "待归纳", dot: "" },
  { key: "failed", label: "失败", dot: "fail" },
];
const FILTER_WORD: Record<Exclude<StatusFilter, "all">, string> = { done: "已归纳", pending: "待归纳", failed: "失败" };

type PendingFocus =
  | { kind: "key"; key: string; tries: number }
  | { kind: "last"; tries: number }
  | { kind: "jump"; id: number; tries: number; block?: ScrollLogicalPosition; noFocus?: boolean };

/** 本页的读取带 activity：真实帧数 / 各应用帧数 / 窗口标题（其他调用方不付这次聚合） */
const fetchDay = (d: string) => invoke<SegmentRow[]>("day_segments", { day: d, activity: true });

/** 折叠是否展开：任一成员段被记为展开 */
const foldOpen = (it: { rows: RowEntry[] }, open: ReadonlySet<number>) => it.rows.some((r) => open.has(r.seg.id));
/** 折叠行（或其中的元素）上记着的成员段 id（显示顺序） */
const foldMembers = (el: HTMLElement) =>
  (el.closest<HTMLElement>("[data-members]")?.dataset.members ?? "").split(" ").filter(Boolean).map(Number);

/** 读取中：两组骨架（小时标题 + 4 张卡片的轮廓） */
function Skeleton() {
  return (
    <>
      {[0, 1].map((g) => (
        <section className="dy-hour sk" key={g} aria-hidden>
          <div className="dy-hh">
            <span className="dy-skb" style={{ width: 96, height: 14 }} />
            <span className="dy-skb" style={{ width: 120 }} />
          </div>
          <ol className="dy-hcard">
            {Array.from({ length: 4 }, (_, i) => (
              <li className="dy-li" key={i}>
                <div className="dy-card is-row sk">
                  <span className="dy-gut">
                    <span className="dy-skb" style={{ width: 44, height: 14 }} />
                    <span className="dy-skb" style={{ width: 36, height: 10 }} />
                  </span>
                  <span className="dy-main">
                    <span className="dy-skb" style={{ width: `${46 + ((i * 17) % 30)}%` }} />
                    <span className="dy-skb" style={{ width: `${30 + ((i * 11) % 20)}%`, height: 10 }} />
                  </span>
                  <span className="dy-minis" />
                  <span />
                </div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </>
  );
}

export default function Dynamics({
  appName,
  icons,
  requestIcons,
  onOpenFrame,
  onGoAi,
  day,
  onPickDay,
  palette,
  now,
  recording,
  focusSegment,
  onFocusConsumed,
  onAskAi,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  /** list = 这张图所在的那组截图（带各自的 AI 描述）：给查看器翻页用，接收方可以只看第一个参数 */
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
  onGoAi: () => void;
  /** 看哪一天：App 的 selectedDay（和时间线同一天，用标题栏的日期控件切换） */
  day: string;
  onPickDay: (day: string) => void;
  /** 这一天的应用调色板（App 算的那一份，时间线活动条和标题栏的应用分布也用它）：动态条、卡片、抽屉里的应用色 */
  palette: AppPalette;
  /** App 的「现在」（30 秒一跳）：动态条的现在线 */
  now: number;
  /** 录制中：动态条当前小时标珊瑚色、现在线不变灰 */
  recording: boolean;
  /** 带着某一段进来（侧栏「重建中 / 补全中」、应用详情）：滚到这一段并闪一下（不展开）。
   *  seq 在 App 里只增不减（同一段也能再跳一次）；day = 这一段在哪一天，切到别的日子就作废 */
  focusSegment?: { id: number; seq: number; day?: string } | null;
  onFocusConsumed?: () => void;
  /** 「问 AI」（M7 在动态卡片和抽屉上加按钮）：App 切到 AI 页并把这一段放进输入框 */
  onAskAi?: (ctx: AskAiContext) => void;
}) {
  useT();
  const [segments, setSegments] = useState<SegmentRow[] | null>(null);
  // 详细视图（已归纳的段默认展开）/ 全部收起（已归纳的段是预览行，其余一行）
  const [view, setView] = useState<SegView>(readView);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [visibleCount, setVisibleCount] = useState(() => pageSize(view));
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  // AI 设置走共享 store：设置页里改了模型，这里立刻看到
  const settings = useAiSettings();
  // 归纳模型按钮上要写 CLI 的默认模型：只读本机文件补上（不起进程）
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  useEffect(() => {
    if (settings) warmCli(settings.providers);
  }, [settings]);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  /** 本页这一轮「现在归纳 / 重试」还没轮到的段（行上显示「排队中」） */
  const queuedRef = useRef<Set<number>>(new Set());
  const localAbortRef = useRef<AbortController | null>(null);
  const [localCancelling, setLocalCancelling] = useState(false);
  // 合并参数在设置页改，这里不展示；但类型必须完整——saveDyn 是整体覆写，
  // 少声明一个字段就会在保存时把它从 config 里删掉
  const [dynSettings, setDynSettings] = useState<{
    segmentDurationSec?: number | null;
    segmentSampleIntervalSec?: number | null;
    mergeEnabled?: boolean | null;
    mergeMaxSpanSec?: number | null;
    mergeMaxGapSec?: number | null;
    mergeMaxImages?: number | null;
    mergeMaxEvents?: number | null;
  }>({});
  // 弹窗：选择 补全/重建 × 当天/全部
  const [dialog, setDialog] = useState<null | "backfill" | "rebuild">(null);
  const [scope, setScope] = useState<"day" | "all">("day");
  // 有截图的日期（旧 → 新）。日期箭头按它跳转：空白日直接跳过，
  // 而不是让用户在没有记录的日子里一天天按过去。null = 还没拉到。
  const [allDays, setAllDays] = useState<string[] | null>(null);
  // 归纳设置收进弹层，顶栏只留入口
  const [showSettings, setShowSettings] = useState(false);
  // 批量进度住在模块里：切到别的页面再回来还得看得见（组件卸载不该丢状态）
  const rt = useSyncExternalStore(subscribeDynamicsRuntime, getDynamicsRuntime);
  // memo 化：这是个派生对象，每次渲染换引用的话，把它放进 effect 依赖
  // 会让 20 秒轮询定时器不停重建、永远不触发
  const batch = useMemo(
    () => (rt.batch ? { ...rt.batch.progress, kind: rt.batch.kind, cancelling: rt.batch.cancelling } : null),
    [rt.batch],
  );
  const batchError = rt.error;
  // 本地错误：强制合并等不走 runDays 的操作产生的，只在本页有意义
  const [localError, setLocalError] = useState<string | null>(null);
  // 单卡重跑用的流式文本；批量的那份在 store 里
  const [localStream, setLocalStream] = useState<Record<number, string>>({});
  const streamText = rt.batch ? rt.batch.streamText : localStream;
  const setStreamText = setLocalStream;
  // 正在合并的段落与阶段文案（合并会跨两张卡片，单独于归纳进度之外展示）
  const [mergeStage, setMergeStage] = useState<{ id: number; text: string } | null>(null);
  // 工具栏上的实时流水：最近一条流式响应/阶段文案。
  // 批量跑起来后卡片可能滚出视野，用户在工具栏这一行就要能确认「还在动」
  const [localTicker, setLocalTicker] = useState("");
  const ticker = rt.batch ? rt.batch.ticker : localTicker;
  const setTicker = setLocalTicker;

  useEffect(() => {
    invoke<typeof dynSettings>("dynamics_settings").then(setDynSettings).catch(() => {});
    return () => localAbortRef.current?.abort();
  }, []);
  const saveDyn = (patch: Partial<typeof dynSettings>) => {
    const next = { ...dynSettings, ...patch };
    setDynSettings(next);
    invoke("save_dynamics_settings", { settings: next }).catch(() => {});
  };

  // 切天时顺手刷新有记录的日期表（home_stats 很轻）：新截到的今天要能出现在箭头路径里
  useEffect(() => {
    void listAllDays().then(setAllDays).catch(() => {});
  }, [day]);

  // 上一个有记录的日子：这一天没有记录时，空状态里给一个按钮直接跳过去
  const prevRecordedDay = useMemo(() => {
    if (!allDays) return null;
    for (let i = allDays.length - 1; i >= 0; i--) if (allDays[i] < day) return allDays[i];
    return null;
  }, [allDays, day]);

  // 晚到的响应不许把别的日子的列表放上屏幕，也不许用一次更早发出的请求覆盖更新的结果：
  // 只认「还是当前这一天」且「比已经用上的那次更晚发出」的结果
  const dayRef = useRef(day);
  dayRef.current = day;
  const reqSeq = useRef(0);
  const appliedSeq = useRef(0);
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  /**
   * 列表数据换新之前记下的锚点：第一张露出小时标题下面的卡片，和它离视口顶多远。提交后把它放回原处——
   * 上面的待归纳段归纳完了自己展开（多出一两百 px）、今天的列表顶上冒出新的一段时，正在读的内容不往下跳。
   * 已经在最顶上（scrollTop 0）时不锚：新的一段就该露出来。
   */
  const anchorRef = useRef<{ id: string; top: number } | null>(null);
  const applyRows = useCallback((d: string, seq: number, rows: SegmentRow[]) => {
    if (d !== dayRef.current || seq <= appliedSeq.current) return;
    appliedSeq.current = seq;
    // 结构共享：没变的段沿用旧对象，20 秒轮询不再让每一行重画、重新解析；全没变就什么都不做
    const prev = segmentsRef.current;
    const next = shareSegmentRows(prev, rows);
    if (next === prev) return;
    anchorRef.current = null;
    const list = listRef.current;
    const root = list?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    if (list && root && root.scrollTop > 0) {
      const limit = (headRef.current?.getBoundingClientRect().bottom ?? 0) + 38;
      for (const row of list.querySelectorAll<HTMLElement>("[data-seg]")) {
        const r = row.getBoundingClientRect();
        if (r.bottom > limit) {
          anchorRef.current = { id: row.dataset.seg ?? "", top: r.top };
          break;
        }
      }
    }
    segmentsRef.current = next;
    setSegments(next);
  }, []);

  const reload = useCallback(
    async (d: string) => {
      const seq = ++reqSeq.current;
      // 规划幂等：已覆盖窗口直接跳过，开销可忽略
      await invoke("plan_segments", { day: d }).catch(() => {});
      const rows = await fetchDay(d).catch(() => [] as SegmentRow[]);
      applyRows(d, seq, rows);
      return rows;
    },
    [applyRows],
  );

  /** 只读刷新：不做规划，用于跟上后台自动归纳与合并对列表的改动 */
  const refreshOnly = useCallback(
    async (d: string) => {
      const seq = ++reqSeq.current;
      const rows = await fetchDay(d).catch(() => null);
      if (rows) applyRows(d, seq, rows);
    },
    [applyRows],
  );

  // 自动归纳在 App 层每 3 分钟跑一轮，会新增卡片、也会因为合并**删掉**卡片。
  // 不轮询的话，屏幕上会留着一张数据库里已经不存在的卡片，点它必然报错。
  useEffect(() => {
    if (batch || progress || mergeStage) return;
    const t = setInterval(() => void refreshOnly(day), 20_000);
    return () => clearInterval(t);
  }, [day, batch, progress, mergeStage, refreshOnly]);

  useEffect(() => {
    setSegments(null);
    setVisibleCount(pageSize(viewRef.current));
    void reload(day);
  }, [day, reload]);

  // 打开弹窗时拉取全部日期（供「全部」范围显示天数）
  const openDialog = useCallback((kind: "backfill" | "rebuild") => {
    setScope("day");
    setDialog(kind);
    void listAllDays().then(setAllDays);
  }, []);

  // 弹窗确认：按范围批量执行（对齐安卓 backfill/rebuild）
  const startBatch = useCallback(async () => {
    const kind = dialog!;
    setDialog(null);
    setLocalError(null);
    clearDynamicsError();
    const days = scope === "day" ? [day] : (allDays ?? []);
    // runDays 自己把进度、流式文本与错误写进模块 store，这里不再接回调：
    // 组件随时可能被卸载（切页面），回调链没人接得住
    await runDays(days, { rebuild: kind === "rebuild", appName });
  }, [dialog, scope, day, allDays, appName]);

  // 批量在跑时把「当前段」同步给卡片高亮
  useEffect(() => {
    setRunningId(rt.batch?.progress.segId ?? null);
  }, [rt.batch?.progress.segId]);

  // 段落数据变了就刷新列表（合并会删卡片，不刷新会留着已不存在的卡片）
  useEffect(() => {
    if (rt.revision > 0) void refreshOnly(day);
  }, [rt.revision, day, refreshOnly]);

  const aiReady = settings != null && isContextConfigured(settings, "segments");
  const segCtx = settings ? resolveContext(settings, "segments") : null;
  // 归纳设置弹层：第 1 页是时间窗 / 采样 / 模型入口，第 2 页是模型选择器（直接画在弹层里，点击不会被当成点到外面）
  const [popPage, setPopPage] = useState<1 | 2>(1);
  const modelBtnRef = useRef<HTMLButtonElement>(null);
  const backBtnRef = useRef<HTMLButtonElement>(null);
  const backToPage1 = () => {
    setPopPage(1);
    requestAnimationFrame(() => modelBtnRef.current?.focus());
  };
  useEffect(() => {
    if (popPage === 2) requestAnimationFrame(() => backBtnRef.current?.focus());
  }, [popPage]);
  const segBinding = settings ? currentBinding(settings, "segments") : null;
  const dayUsage = useMemo(
    () =>
      (segments ?? []).reduce(
        (sum, seg) => {
          const usage = seg.usage;
          if (!usage) return sum;
          sum.requests += usage.requests;
          sum.usageRequests += usage.usageRequests;
          sum.inputTokens += usage.inputTokens;
          sum.outputTokens += usage.outputTokens;
          sum.reported += usage.reportedCostUsd;
          sum.estimated += usage.estimatedCostUsd;
          return sum;
        },
        { requests: 0, usageRequests: 0, inputTokens: 0, outputTokens: 0, reported: 0, estimated: 0 },
      ),
    [segments],
  );
  // 记录时段：最早一段的开始 – 最晚一段的结束
  const recordSpan = useMemo(() => {
    if (!segments?.length) return null;
    let lo = Infinity;
    let hi = -Infinity;
    for (const s of segments) {
      lo = Math.min(lo, s.startTime);
      hi = Math.max(hi, s.endTime);
    }
    return { from: lo, to: hi };
  }, [segments]);
  const dayUsageTitle = segments
    ? [
        tf("{n} 个时间段", { n: segments.length }),
        recordSpan ? tf("记录 {from}–{to}", { from: fmtHm(recordSpan.from), to: fmtHm(recordSpan.to) }) : "",
        dayUsage.requests > 0 ? `AI ${dayUsage.requests} 次` : "",
        dayUsage.requests > 0 && dayUsage.usageRequests === 0 ? "协议未返回 token" : "",
        dayUsage.usageRequests > 0 ? `输入 ${fmtTokens(dayUsage.inputTokens)}` : "",
        dayUsage.usageRequests > 0 ? `输出 ${fmtTokens(dayUsage.outputTokens)}` : "",
        dayUsage.reported > 0 ? `$${fmtUsd(dayUsage.reported)}` : "",
        dayUsage.estimated > 0 ? `约 $${fmtUsd(dayUsage.estimated)}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "正在读取当天动态";
  const windowMinutes = Math.round((dynSettings.segmentDurationSec ?? 300) / 60);
  const sampleSeconds = dynSettings.segmentSampleIntervalSec ?? 20;

  // 合并进行中（强制合并）时不再接新的本地归纳；用 ref 读，免得 generate 随它换引用、整表重画
  const mergingRef = useRef(false);
  const generate = useCallback(
    async (targets: SegmentRow[]) => {
      if (!settings || !isContextConfigured(settings, "segments") || targets.length === 0 || localAbortRef.current) return;
      // 批量补全/重建自己会归纳（也会重试失败段）：两条链并行就是同一段的重复付费调用
      if (getDynamicsRuntime().batch || mergingRef.current) return;
      const runDay = day;
      const controller = new AbortController();
      localAbortRef.current = controller;
      setLocalCancelling(false);
      queuedRef.current = new Set(targets.map((s) => s.id));
      setProgress({ done: 0, total: targets.length });
      let done = 0;
      try {
        // 与自动归纳 / 批量 / 强制合并共用同一把锁：拿锁会掐掉后台正在跑的那一段，并让 autoRunDay 在我们放锁前不再进场。
        // 不拿锁的话，后台自动归纳可能正在跑同一段（重复调用），它的向后合并还可能删掉 / 改写我们正在写的段
        await withAiLock(
          async () => {
            if (controller.signal.aborted) return;
            // 等锁期间自动归纳可能已经做完（或合并掉）了其中几段：拿到锁后按库里的最新状态重新筛一遍
            const fresh = await invoke<SegmentRow[]>("day_segments", { day: runDay }).catch(() => null);
            const byId = new Map((fresh ?? []).map((r) => [r.id, r] as const));
            const list = fresh
              ? targets.flatMap((s) => {
                  const cur = byId.get(s.id);
                  return cur && (cur.status === s.status || cur.status === "pending" || cur.status === "failed") ? [cur] : [];
                })
              : targets;
            queuedRef.current = new Set(list.map((s) => s.id));
            setProgress({ done: 0, total: Math.max(1, list.length) });
            setTicker("");
            // 时间正序逐窗归纳（限速 1s，对齐安卓 ai_min_request_interval 思路）
            for (const seg of [...list].sort((a, b) => a.startTime - b.startTime)) {
              if (controller.signal.aborted) break;
              setRunningId(seg.id);
              try {
                await runSegment(
                  settings,
                  seg,
                  appName,
                  (partial) => {
                    if (controller.signal.aborted) return;
                    setStreamText((m) => ({ ...m, [seg.id]: partial }));
                    setTicker(tailOf(partial));
                  },
                  controller.signal,
                  // 单卡重跑不顺带合并：用户点的是「把这一张修好」，
                  // 结果却让旁边一张完好的卡片消失，没人会预期
                  { merge: false },
                );
              } catch {
                /* 失败已落库；用户取消则保持原状态 */
              }
              if (controller.signal.aborted) break;
              done += 1;
              setProgress({ done: Math.min(done, list.length - 1), total: list.length });
              await refreshOnly(runDay);
              await new Promise((r) => setTimeout(r, 1000));
            }
          },
          undefined,
          {
            signal: controller.signal,
            onWait: (ms) => setTicker(tf("等自动归纳让出当前这一段… {s}s", { s: Math.round(ms / 1000) })),
          },
        );
      } catch (e) {
        // 用户在等锁时点了停止：不算错误；等锁超时才提示
        if (!controller.signal.aborted) setLocalError(e instanceof Error ? e.message : String(e));
      } finally {
        if (localAbortRef.current === controller) localAbortRef.current = null;
        queuedRef.current = new Set();
        setLocalCancelling(false);
        setRunningId(null);
        setProgress(null);
        setStreamText({});
        setTicker("");
        void refreshOnly(runDay);
      }
    },
    [settings, appName, day, refreshOnly],
  );

  // 删除单个时间段
  const deleteSegment = useCallback(
    async (seg: SegmentRow) => {
      await invoke("delete_segment", { segmentId: seg.id }).catch(() => {});
      setSegments((rows) => (rows ? rows.filter((r) => r.id !== seg.id) : rows));
    },
    [],
  );

  const retrySegment = useCallback(
    (seg: SegmentRow) => {
      clearFailCount(seg.id);
      void generate([seg]);
    },
    [generate],
  );

  // 强制合并：跳过硬限制与同一事件判定，直接把本段与上一条并成一条
  const forceMerge = useCallback(
    async (seg: SegmentRow) => {
      if (!settings || !isContextConfigured(settings, "segments")) {
        setLocalError("尚未配置动态归纳的提供商，请先到设置里配置");
        return;
      }
      setLocalError(null);
      setMergeStage({ id: seg.id, text: "准备合并…" });
      mergingRef.current = true;
      try {
        // 与自动归纳/批量补全共用同一把锁：合并会删段，两条链并行会互相
        // 用过期内容覆盖对方的结果
        const r = await withAiLock(() =>
          tryMergeBackward(settings, seg, appName, {
            forced: true,
            onProgress: (_stage, detail, segId) => {
              setMergeStage({ id: segId, text: detail });
              setTicker(detail);
            },
          }),
        );
        // 合并要么改了两条卡片、要么什么都没改，两种都要让用户看到结果
        if (r.kind !== "merged") setLocalError(`未合并：${r.reason}`);
      } catch (e) {
        setLocalError(String(e instanceof Error ? e.message : e));
      } finally {
        mergingRef.current = false;
        setMergeStage(null);
        setTicker("");
        void reload(day);
      }
    },
    [settings, appName, reload, day],
  );

  /* ======================= 以下是列表的展示状态 ======================= */

  const busy = !!batch || !!progress || !!mergeStage;
  const [filter, setFilter] = useState<StatusFilter>("all");
  // 展开状态 = 用户点过的（OPEN_OVERRIDES 的镜像）?? 按视图的默认（isOpen）
  const [overrides, setOverrides] = useState<ReadonlyMap<number, boolean>>(() => new Map(OPEN_OVERRIDES));
  // 展开了的折叠按成员段 id 记：折叠的 key（首段-末段）会随新规划 / 后台归纳变化，按 key 记会自己收起
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<number>>(() => new Set());
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [, setJumpTick] = useState(0);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  /** 吸顶的头（活动条 + 工具栏）：小时标题、定位胶囊、卡片的滚动边距都按它的高度让位（--bar-h） */
  const headRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lcolRef = useRef<HTMLDivElement | null>(null);

  /* ----- 选中 + 右侧详情 ----- */
  // selectedId 跟着点击 / 方向键同步走（卡片的选中样式马上跟上）；drawerId 是抽屉里正在显示的那一段：
  // 第一次打开同步给，之后换一条放进 transition（按住 ↓ 时卡片先跟上，抽屉正文空闲时再换）
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [drawerId, setDrawerId] = useState<number | null>(null);
  const [drawerTarget, setDrawerTarget] = useState<{ id: number; target: DrawerTarget | null; seq: number }>({ id: -1, target: null, seq: 0 });
  const selectedRef = useRef<{ id: number; start: number } | null>(null);
  /**
   * 选中 / 关闭后要做的滚动：top = 操作前卡片离视口顶多远（列表变窄 / 变宽、上面的卡片重排后把它放回原处，不跳）；
   * reveal = 再确保整张卡片露出来（换一条时）。
   */
  const selAnchor = useRef<{ id: number; top: number; reveal: boolean } | null>(null);
  const pendingFocus = useRef<PendingFocus | null>(null);

  // 数据刷新提交后：锚点卡片被上面的变化挤动了多少就滚回多少（浏览器自己的滚动锚定已经补过时这里量到的是 0）
  useLayoutEffect(() => {
    const a = anchorRef.current;
    anchorRef.current = null;
    if (!a) return;
    const root = listRef.current?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    const li = document.getElementById(`dy-row-${a.id}`);
    if (!root || !li) return;
    const d = li.getBoundingClientRect().top - a.top;
    if (Math.abs(d) >= 1) root.scrollTop += d;
  }, [segments]);

  // 换一天：折叠 / 确认 / 焦点归零（用户点过的展开 / 收起按段 id 记着，回到这一天还是原样）
  const filterCheckPending = useRef(true);
  useEffect(() => {
    setExpandedFolds(new Set());
    setConfirmId(null);
    setActiveKey(null);
    selectedRef.current = null;
    setSelectedId(null);
    setDrawerId(null);
    filterCheckPending.current = true;
  }, [day]);

  /* ----- 每段的显示状态 ----- */
  const batchDay = !!rt.batch && rt.batch.progress.dayLabel === day && rt.batch.progress.segTotal > 0;
  const mergingId = mergeStage?.id ?? null;
  const entries: RowEntry[] = useMemo(
    () =>
      (segments ?? []).map((seg) => ({
        seg,
        state: segState(seg, { runningId, mergingId, queued: queuedRef.current, batchDay }),
      })),
    // progress 变化 = queuedRef 换了一批
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [segments, runningId, mergingId, batchDay, progress],
  );
  const counts = useMemo(() => filterCounts(entries.map((e) => e.state)), [entries]);
  const classes = (["done", "pending", "failed"] as const).filter((c) => counts[c] > 0);
  const mixed = classes.length >= 2;
  const hasDone = counts.done > 0;
  /** 离开电脑的段（锁屏 / 屏保）：默认收成一行，不和真正的活动抢一整张卡片的位置（点开照样能展开） */
  const idleIds = useMemo(
    () => new Set(entries.flatMap((e) => (canOpen(e.state) && eventVMOf(e.seg, appName)?.idle ? [e.seg.id] : []))),
    [entries, appName],
  );
  const idleRef = useRef(idleIds);
  idleRef.current = idleIds;
  /** 这一段现在是否展开：用户点过的优先，否则按视图（全部收起 = 一行；离开电脑的段默认一行）；待归纳的段归纳完成后自己展开 */
  const isOpen = (id: number, state: RowEntry["state"]) =>
    canOpen(state) && (overrides.get(id) ?? (view === "detail" && !idleIds.has(id)));
  const effFilter: StatusFilter = mixed ? filter : "all";

  // 读到新一天的列表后：当前 tab 在这一天是 0 条就回到「全部」
  useEffect(() => {
    if (!segments || !filterCheckPending.current) return;
    filterCheckPending.current = false;
    if (filter !== "all" && counts[filter] === 0) setFilter("all");
    // 只在新一天的数据到达时看一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segments]);

  const ordered = useMemo(() => entries.filter((e) => matchesFilter(e.state, effFilter)), [entries, effFilter]);
  const visible = useMemo(() => ordered.slice(0, visibleCount), [ordered, visibleCount]);
  const foldEnabled = hasDone && (effFilter === "all" || effFilter === "done");
  const groups = useMemo(
    () => groupByHour(visible).map((g) => ({ ...g, items: foldPendingRuns(g.rows, foldEnabled) })),
    [visible, foldEnabled],
  );

  // 行（与折叠行）在屏幕上的顺序：方向键 / roving tabindex 都按它走
  const navKeys = useMemo(() => {
    const keys: string[] = [];
    for (const g of groups)
      for (const it of g.items) {
        if (it.kind === "row") keys.push(`s:${it.seg.id}`);
        else if (foldOpen(it, expandedFolds)) it.rows.forEach((r) => keys.push(`s:${r.seg.id}`));
        else keys.push(`f:${it.key}`);
      }
    return keys;
  }, [groups, expandedFolds]);
  const tabKey = activeKey && navKeys.includes(activeKey) ? activeKey : (navKeys[0] ?? null);

  // 行也分批挂载：只给即将进入视口的下一批建 DOM；行内的 FrameThumbnail
  // 仍使用严格的 0px rootMargin，展开面板离屏时不排版（content-visibility），因此离屏的卡片不会请求图片。
  useEffect(() => {
    if (visibleCount >= ordered.length) return;
    const node = loadMoreRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const page = pageSize(view);
    const observer = new IntersectionObserver(
      (es) => {
        if (es.some((entry) => entry.isIntersecting)) {
          setVisibleCount((count) => Math.min(ordered.length, count + page));
        }
      },
      { rootMargin: "1600px 0px", threshold: 0.01 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [ordered.length, visibleCount, view]);
  // 日记卡片：空闲时一小批一小批地把这一天挂完，滚动途中几乎不再碰到整批挂载
  useEffect(() => {
    if (view !== "detail" || visibleCount >= ordered.length) return;
    const len = ordered.length;
    const bump = () => setVisibleCount((c) => Math.min(len, c + pageSize("detail")));
    if (typeof window.requestIdleCallback === "function") {
      const h = window.requestIdleCallback(bump, { timeout: 2000 });
      return () => window.cancelIdleCallback(h);
    }
    const h = window.setTimeout(bump, 200);
    return () => window.clearTimeout(h);
  }, [view, visibleCount, ordered.length]);

  /* ----- 图标（应用配色 palette 由 App 传进来，和时间线活动条同一份） ----- */
  const rankedDayApps = useMemo(
    () => mergedShares(segments ?? []).flatMap((s) => (s.appId ? [{ appId: s.appId, count: s.frames }] : [])),
    [segments],
  );
  useEffect(() => {
    if (!segments) return;
    const ids = new Set<string>();
    rankedDayApps.slice(0, 7).forEach((a) => ids.add(a.appId));
    for (const { seg } of visible) {
      seg.apps?.forEach((a) => a.appId && ids.add(a.appId));
      seg.samples.forEach((f) => f.appId && ids.add(f.appId));
    }
    requestIcons([...ids].slice(0, 40));
  }, [segments, visible, rankedDayApps, requestIcons]);

  /* ----- 几何：吸顶头（活动条 + 工具栏）的高度 → --bar-h；列表的分档变量 → 缩略图张数 / 占比条宽 ----- */
  // 工具栏永不横向溢出：先按一行排；放不下（英文、批量进度长…）先收掉状态 tabs 的圆点和模型名，还不够才折成两行。
  // data-wrap / data-tight 不归 React 管（不在 JSX 里），这里直接写，量完立刻定，绘制前完成，不闪。
  const fitBarRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const bar = barRef.current;
    const page = pageRef.current;
    if (!bar || !page) return;
    const fit = () => {
      delete bar.dataset.tight;
      delete bar.dataset.wrap;
      const over = () => bar.scrollWidth > bar.clientWidth + 1;
      if (over()) {
        bar.dataset.tight = "";
        if (over()) {
          delete bar.dataset.tight;
          bar.dataset.wrap = "";
        }
      }
      page.style.setProperty("--bar-h", `${headRef.current?.offsetHeight || bar.offsetHeight || 54}px`);
    };
    fitBarRef.current = fit;
    fit();
    // 回调里改布局会触发 ResizeObserver 的 loop 警告：挪到下一帧
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    });
    ro.observe(bar);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);
  // 详情抽屉：内容区够宽时并排（挤窄工具栏 + 列表），窄了盖在右侧；抽屉高 = 滚动区可见高度（从画布顶到底）
  const [overlay, setOverlay] = useState(false);
  // 抽屉够宽（内容区 ≥ 1500：抽屉 580）时经过里每一步放 5 张截图，否则 3 张（不把下面的小节挤出一屏）
  const [wideDrawer, setWideDrawer] = useState(false);
  useLayoutEffect(() => {
    const page = pageRef.current;
    const root = page?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    if (!page) return;
    const measure = () => {
      setOverlay(page.clientWidth > 0 && page.clientWidth < OVERLAY_BELOW);
      setWideDrawer(page.clientWidth >= 1500);
      if (root) {
        page.style.setProperty("--dy-vh", `${root.clientHeight}px`);
        // 宽窗口不开详情时页面最宽 1800、居中：动态条要伸到画布两边，伸出去的量 = 页面离画布内容区左边多远
        const padL = parseFloat(getComputedStyle(root).paddingLeft) || 0;
        const bleed = Math.max(0, page.getBoundingClientRect().left - root.getBoundingClientRect().left - padL);
        page.style.setProperty("--dy-bleed", `${Math.round(bleed)}px`);
      }
    };
    measure();
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    ro.observe(page);
    if (root) ro.observe(root);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);
  // 列表宽度变了（打开 / 关闭详情、拖窗口、侧栏开合）：卡片上的时间节点 / 敏感操作重新量一次放几条
  useLayoutEffect(() => {
    const col = lcolRef.current;
    const list = listRef.current;
    if (!col || !list) return;
    let lastW = col.clientWidth;
    let cancel = () => {};
    const ro = new ResizeObserver((es) => {
      const w = es[es.length - 1]?.contentRect.width ?? lastW;
      if (Math.abs(w - lastW) < 0.5) return;
      lastW = w;
      cancel();
      cancel = refitAll(list, list.closest<HTMLElement>(".hm-canvas, .page-canvas"));
    });
    ro.observe(col);
    return () => {
      ro.disconnect();
      cancel();
    };
  }, []);

  /* ----- 活动条：列表正在看的时间范围（不经过 React 状态，只有活动条订阅） ----- */
  const bandRef = useRef<Band | null>(null);
  const bandListeners = useRef(new Set<() => void>());
  const bandSource = useMemo<BandSource>(
    () => ({
      get: () => bandRef.current,
      subscribe: (fn) => {
        bandListeners.current.add(fn);
        return () => {
          bandListeners.current.delete(fn);
        };
      },
    }),
    [],
  );
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof IntersectionObserver === "undefined") return;
    const root = list.closest<HTMLElement>(".hm-canvas, .page-canvas");
    const top = (headRef.current?.offsetHeight ?? 112) + 36;
    const seen = new Map<Element, [number, number]>();
    let raf = 0;
    const flush = () => {
      raf = 0;
      let lo = Infinity;
      let hi = -Infinity;
      let lead = -Infinity;
      seen.forEach(([a, b]) => {
        if (a < lo) lo = a;
        if (b > hi) hi = b;
        if (a > lead) lead = a;
      });
      const next = lo === Infinity ? null : { from: lo, to: hi, lead };
      const cur = bandRef.current;
      if (cur?.from === next?.from && cur?.to === next?.to && cur?.lead === next?.lead) return;
      bandRef.current = next;
      bandListeners.current.forEach((fn) => fn());
    };
    const io = new IntersectionObserver(
      (es) => {
        for (const en of es) {
          const el = en.target as HTMLElement;
          if (en.isIntersecting) seen.set(el, [Number(el.dataset.t0), Number(el.dataset.t1)]);
          else seen.delete(el);
        }
        if (!raf) raf = requestAnimationFrame(flush);
      },
      { root, rootMargin: `-${top}px 0px 0px 0px`, threshold: 0 },
    );
    list.querySelectorAll("[data-t0]").forEach((el) => io.observe(el));
    if (!list.querySelector("[data-t0]")) {
      bandRef.current = null;
      bandListeners.current.forEach((fn) => fn());
    }
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [groups, expandedFolds, view]);

  /* ----- 焦点：键盘移动 / 跳转 / 删除后的落点 ----- */
  /** 把一行带进视野：整张放得下就滚得最少；比一屏还高的卡片让顶边停在小时标题下面 */
  const revealRow = useCallback((row: HTMLElement) => {
    const root = listRef.current?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    const avail = (root?.clientHeight ?? window.innerHeight) - ((headRef.current?.offsetHeight ?? 112) + 40);
    if (row.getBoundingClientRect().height > avail) row.scrollIntoView({ block: "start" });
    else row.scrollIntoView({ block: "nearest" });
  }, []);
  const focusMain = useCallback((el: HTMLElement | null | undefined, opts?: { block?: ScrollLogicalPosition; flash?: boolean; noFocus?: boolean }) => {
    if (!el) return;
    if (!opts?.noFocus) el.focus({ preventScroll: true });
    const row = el.closest<HTMLElement>("[data-seg], [data-fold]");
    if (!row) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (opts?.block) row.scrollIntoView({ block: opts.block, behavior: reduce ? "auto" : "smooth" });
    else revealRow(row);
    if (opts?.flash) {
      row.classList.remove("flash");
      void row.offsetWidth;
      row.classList.add("flash");
      window.setTimeout(() => row.classList.remove("flash"), 1200);
    }
  }, [revealRow]);
  useEffect(() => {
    const p = pendingFocus.current;
    const list = listRef.current;
    if (!p || !list) return;
    if (p.kind === "key") {
      const el = list.querySelector<HTMLElement>(`.dy-main[data-key="${p.key}"]`);
      if (el) {
        pendingFocus.current = null;
        focusMain(el);
      } else if (--p.tries <= 0) pendingFocus.current = null;
    } else if (p.kind === "last") {
      const mains = list.querySelectorAll<HTMLElement>(".dy-main");
      if (mains.length >= navKeys.length || --p.tries <= 0) {
        pendingFocus.current = null;
        focusMain(mains[mains.length - 1]);
      }
    } else {
      const row = list.querySelector<HTMLElement>(`#dy-row-${p.id}`);
      if (row) {
        pendingFocus.current = null;
        focusMain(row.querySelector<HTMLElement>(".dy-main"), { block: p.block ?? "start", flash: true, noFocus: p.noFocus });
        return;
      }
      const fold = list.querySelector<HTMLElement>(`[data-members~="${p.id}"]`);
      if (fold?.dataset.members) {
        const ids = fold.dataset.members.split(" ").map(Number);
        setExpandedFolds((s) => new Set([...s, ...ids]));
      }
      if (--p.tries <= 0) pendingFocus.current = null;
    }
  });

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const effFilterRef = useRef(effFilter);
  effFilterRef.current = effFilter;
  const navKeysRef = useRef(navKeys);
  navKeysRef.current = navKeys;
  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const expandedRef = useRef(expandedFolds);
  expandedRef.current = expandedFolds;

  /**
   * 选中一段并打开详情（null = 关闭）。how = click：卡片停在点下去的位置；key（方向键 / 换一条）：确保整张露出来。
   * target：打开后直接滚到经过里的某一步 / 合并前的原始事件。
   */
  const select = useCallback((id: number | null, target?: DrawerTarget, how: "click" | "key" = "click") => {
    const cur = selectedRef.current;
    if (id == null) {
      const el = cur ? document.getElementById(`dy-row-${cur.id}`) : null;
      selAnchor.current = cur && el ? { id: cur.id, top: el.getBoundingClientRect().top, reveal: false } : null;
      selectedRef.current = null;
      setSelectedId(null);
      setDrawerId(null);
      return;
    }
    const en = entriesRef.current.find((e) => e.seg.id === id);
    if (!en) return;
    selectedRef.current = { id, start: en.seg.startTime };
    const el = document.getElementById(`dy-row-${id}`);
    selAnchor.current = { id, top: how === "click" && el ? el.getBoundingClientRect().top : NaN, reveal: true };
    setSelectedId(id);
    setDrawerTarget((d) => ({ id, target: target ?? null, seq: d.seq + 1 }));
    if (!cur) setDrawerId(id);
    else startTransition(() => setDrawerId(id));
  }, []);
  /** 关闭详情：清掉选中；focus = 焦点回到那张卡片（键盘关的才有焦点环，见 focusPolicy） */
  const closeDrawer = useCallback(
    (focus = true) => {
      const cur = selectedRef.current;
      select(null);
      if (focus && cur) {
        pendingFocus.current = { kind: "key", key: `s:${cur.id}`, tries: 3 };
        setJumpTick((x) => x + 1);
      }
    },
    [select],
  );
  /** 详情里换上一条 / 下一条：按列表顺序（当前筛选）；在折叠里的展开折叠，还没挂载的多挂一批 */
  const stepSel = useCallback(
    (delta: 1 | -1) => {
      const cur = selectedRef.current;
      if (!cur) return;
      const list = orderedRef.current;
      const i = list.findIndex((e) => e.seg.id === cur.id);
      const next = i >= 0 ? list[i + delta] : undefined;
      if (!next) return;
      const id = next.seg.id;
      setVisibleCount((c) => Math.max(c, i + delta + 1));
      for (const g of groupsRef.current)
        for (const it of g.items)
          if (it.kind === "fold" && !foldOpen(it, expandedRef.current) && it.rows.some((r) => r.seg.id === id)) {
            const ids = it.rows.map((r) => r.seg.id);
            setExpandedFolds((st) => new Set([...st, ...ids]));
          }
      // 焦点在列表里时跟着换到那张卡片（可能还没挂载：挂上后再给）；在抽屉里就留在抽屉
      const inList = !!listRef.current?.contains(document.activeElement);
      select(id, undefined, "key");
      if (inList) {
        pendingFocus.current = { kind: "key", key: `s:${id}`, tries: 3 };
        setJumpTick((x) => x + 1);
      }
    },
    [select],
  );
  // 选中 / 关闭之后：卡片放回原处（列表宽度变了，上面的卡片重排过），换一条时再确保整张露出来
  useLayoutEffect(() => {
    const a = selAnchor.current;
    if (!a) return;
    selAnchor.current = null;
    const el = document.getElementById(`dy-row-${a.id}`);
    const root = listRef.current?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    if (!el || !root) return;
    if (Number.isFinite(a.top)) {
      const d = el.getBoundingClientRect().top - a.top;
      if (Math.abs(d) >= 1) root.scrollTop += d;
    }
    if (a.reveal) revealRow(el);
  }, [selectedId, revealRow]);
  // 列表刷新后：选中的段不在了——被合并进了别的段就选那一段，否则关掉详情；被筛选藏起来了也关掉
  useEffect(() => {
    const cur = selectedRef.current;
    if (!cur || !segments) return;
    if (!segments.some((s) => s.id === cur.id)) {
      const root = segments.find((s) => s.startTime <= cur.start && cur.start < s.endTime);
      select(root ? root.id : null, undefined, "key");
      return;
    }
    if (!ordered.some((e) => e.seg.id === cur.id)) select(null);
  }, [segments, ordered, select]);

  /* ----- 选中的卡片滚出视野：浮出「定位」胶囊（上 / 下），点它滚回去 ----- */
  const [locate, setLocate] = useState<"up" | "down" | null>(null);
  useEffect(() => {
    setLocate(null);
    if (selectedId == null || typeof IntersectionObserver === "undefined") return;
    const el = document.getElementById(`dy-row-${selectedId}`);
    const root = listRef.current?.closest<HTMLElement>(".hm-canvas, .page-canvas");
    if (!el || !root) return;
    const top = (headRef.current?.offsetHeight ?? 112) + 36;
    const io = new IntersectionObserver(
      ([en]) => {
        if (!en) return;
        if (en.isIntersecting) setLocate(null);
        else setLocate(en.boundingClientRect.bottom <= (en.rootBounds?.top ?? 0) + 1 ? "up" : "down");
      },
      { root, rootMargin: `-${top}px 0px 0px 0px`, threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [selectedId, groups, view, expandedFolds]);
  const locateSelected = useCallback(() => {
    const cur = selectedRef.current;
    if (!cur) return;
    pendingFocus.current = { kind: "jump", id: cur.id, tries: 4, block: "nearest" };
    setJumpTick((x) => x + 1);
  }, []);

  /** 跳到某一段：必要时清掉筛选、展开所在的折叠、加载到它，滚到它并闪一下（不展开）。
   *  focus = false：焦点不进列表（动态条上按 ← → 连着跳时，焦点得留在动态条上） */
  const jumpTo = useCallback((id: number, focus = true) => {
    const all = entriesRef.current;
    const en = all.find((e) => e.seg.id === id);
    if (!en) return;
    let f = effFilterRef.current;
    if (!matchesFilter(en.state, f)) {
      f = "all";
      setFilter("all");
    }
    const idx = all.filter((e) => matchesFilter(e.state, f)).findIndex((e) => e.seg.id === id);
    setVisibleCount((c) => Math.max(c, idx + 1));
    pendingFocus.current = { kind: "jump", id, tries: 4, noFocus: !focus };
    setJumpTick((x) => x + 1);
  }, []);

  // 带着某一段进来（侧栏「重建中 / 补全中」、「今日动态」）：这一天的列表里有它了就跳过去；每个请求（seq）只跳一次。
  // 重建会先删再重新规划，段可能过一会儿才出现在列表里：列表每次刷新都再看一眼
  // 列表是在重新规划之前拉的、里面还没有这一段时，马上补拉一次（不干等 20 秒的轮询）
  const focusDone = useRef(0);
  const focusFetched = useRef(0);
  useEffect(() => {
    if (!focusSegment || focusDone.current === focusSegment.seq) return;
    if (focusSegment.day && focusSegment.day !== day) {
      focusDone.current = focusSegment.seq;
      onFocusConsumed?.();
      return;
    }
    if (!segments) return;
    if (!segments.some((s) => s.id === focusSegment.id)) {
      if (focusFetched.current !== focusSegment.seq) {
        focusFetched.current = focusSegment.seq;
        void refreshOnly(day);
      }
      return;
    }
    focusDone.current = focusSegment.seq;
    jumpTo(focusSegment.id);
    onFocusConsumed?.();
  }, [segments, focusSegment, day, jumpTo, refreshOnly, onFocusConsumed]);

  /* ----- 行的回调（稳定引用：行是 memo 的） ----- */
  const onOpenFrameRef = useRef(onOpenFrame);
  onOpenFrameRef.current = onOpenFrame;
  // App 传的是内联箭头（每次 App 渲染都换引用）：走 ref，actions 才稳定，流式增量时不会让每一行跟着重画
  const onGoAiRef = useRef(onGoAi);
  onGoAiRef.current = onGoAi;
  const confirmRef = useRef(confirmId);
  confirmRef.current = confirmId;
  const actions: RowActions = useMemo(
    () => ({
      onSelect: (id, target) => {
        // 点已经选中的那张（不是点它的节点 /「合并 N 段」）= 关掉详情；焦点本来就在它身上
        if (!target && selectedRef.current?.id === id) closeDrawer(false);
        else select(id, target, "click");
      },
      onToggle: (id) => {
        const en = entriesRef.current.find((e) => e.seg.id === id);
        if (!en || !canOpen(en.state)) return;
        const def = viewRef.current === "detail" && !idleRef.current.has(id);
        const next = !(OPEN_OVERRIDES.get(id) ?? def);
        // 只记偏离默认的：重新插入 = 挪到表尾，超过上限从最早点过的开始丢
        OPEN_OVERRIDES.delete(id);
        if (next !== def) {
          OPEN_OVERRIDES.set(id, next);
          while (OPEN_OVERRIDES.size > OVERRIDE_CAP) OPEN_OVERRIDES.delete(OPEN_OVERRIDES.keys().next().value as number);
        }
        setOverrides(new Map(OPEN_OVERRIDES));
      },
      onOpenFrame: (f, list) => onOpenFrameRef.current(f, list),
      onAskDelete: (id, returnFocus) => {
        const prev = confirmRef.current;
        setConfirmId(id);
        if (id == null && returnFocus && prev != null) pendingFocus.current = { kind: "key", key: `s:${prev}`, tries: 2 };
        if (id == null) setJumpTick((x) => x + 1);
      },
      onDelete: (seg) => {
        const keys = navKeysRef.current;
        const i = keys.indexOf(`s:${seg.id}`);
        const next = keys[i + 1] ?? keys[i - 1];
        setConfirmId(null);
        if (next) pendingFocus.current = { kind: "key", key: next, tries: 3 };
        if (OPEN_OVERRIDES.delete(seg.id)) setOverrides(new Map(OPEN_OVERRIDES));
        // 删的是详情里正在看的：详情换到下一条（没有下一条就上一条，都没有就关掉）
        if (selectedRef.current?.id === seg.id) {
          const list = orderedRef.current;
          const k = list.findIndex((e) => e.seg.id === seg.id);
          const nx = list[k + 1] ?? list[k - 1];
          select(nx ? nx.seg.id : null, undefined, "key");
        }
        void deleteSegment(seg);
      },
      onRetry: retrySegment,
      onGenerate: (segs) => void generate(segs),
      onForceMerge: (seg) => void forceMerge(seg),
      onGoAi: () => onGoAiRef.current(),
      onExpandFold: (ids) => {
        if (!ids.length) return;
        setExpandedFolds((s) => new Set([...s, ...ids]));
        pendingFocus.current = { kind: "key", key: `s:${ids[0]}`, tries: 2 };
      },
      onCollapseFold: (ids, key) => {
        setExpandedFolds((s) => {
          const n = new Set(s);
          ids.forEach((id) => n.delete(id));
          return n;
        });
        pendingFocus.current = { kind: "key", key: `f:${key}`, tries: 2 };
      },
    }),
    [retrySegment, generate, forceMerge, deleteSegment, select, closeDrawer],
  );

  const rowCtx: RowCtx = useMemo(
    () => ({
      mixed,
      aiReady,
      busy,
      palette,
      otherColor: OTHER_COLOR,
      icons,
      appName,
    }),
    [mixed, aiReady, busy, palette, icons, appName],
  );

  /* ----- 「问 AI」（卡片和详情抽屉）：拼好这一段的上下文交给 App（切到 AI 页、开新对话、放进输入框）。
     稳定引用（卡片是 memo 的）：App / 当天 / 应用名都走 ref；App 没传 onAskAi 时不出现按钮 ----- */
  const onAskAiRef = useRef(onAskAi);
  onAskAiRef.current = onAskAi;
  const askDayRef = useRef(day);
  askDayRef.current = day;
  const appNameRef = useRef(appName);
  appNameRef.current = appName;
  const canAsk = !!onAskAi;
  const askSegment = useMemo(
    () => (canAsk ? (seg: SegmentRow) => onAskAiRef.current?.(segmentAskContext(seg, askDayRef.current, appNameRef.current)) : undefined),
    [canAsk],
  );

  /* ----- 全部收起 / 全部展开：切换前记下第一段看得见的行，切完把它放回小时标题下面（人还停在同一段上） ----- */
  const viewAnchor = useRef<number | null>(null);
  /** 切换前记下第一段看得见的行（详情开着时就是选中的那张），切完把它放回小时标题下面 */
  const rememberAnchor = () => {
    const top = (headRef.current?.getBoundingClientRect().bottom ?? 0) + 38;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-seg]") ?? [])];
    const sel = selectedRef.current ? rows.find((r) => Number(r.dataset.seg) === selectedRef.current!.id) : undefined;
    const first = sel && sel.getBoundingClientRect().bottom > top ? sel : rows.find((r) => r.getBoundingClientRect().bottom > top);
    viewAnchor.current = first ? Number(first.dataset.seg) : null;
  };
  const toggleView = () => {
    const next: SegView = view === "compact" ? "detail" : "compact";
    rememberAnchor();
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* 无痕窗口 / 存储被禁：只在这次会话里生效 */
    }
    OPEN_OVERRIDES.clear();
    setOverrides(new Map());
    setVisibleCount((c) => Math.max(c, pageSize(next)));
    setView(next);
  };
  useLayoutEffect(() => {
    const id = viewAnchor.current;
    viewAnchor.current = null;
    if (id != null) listRef.current?.querySelector<HTMLElement>(`#dy-row-${id}`)?.scrollIntoView({ block: "start" });
  }, [view]);

  /* ----- 列表键盘 ----- */
  const segById = useCallback((id: number) => entriesRef.current.find((e) => e.seg.id === id), []);
  const openFirstSample = (seg: SegmentRow) => {
    const src = descSourceOf(seg);
    if (src.ordered[0]) openInViewer(seg, src, src.ordered[0], onOpenFrame);
  };
  /**
   * 键盘收起 / 展开：展开的卡片和收起的一行是两个不同的元素，焦点所在的那个会被卸载、掉到 body 上，
   * 之后 ↑ / ↓ / Enter 都没人接。换完之后把焦点交给同一段的新元素（和关闭详情同一套机制）。
   */
  const toggleKeepFocus = (id: number) => {
    actions.onToggle(id);
    pendingFocus.current = { kind: "key", key: `s:${id}`, tries: 3 };
    setJumpTick((x) => x + 1);
  };
  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement;
    const list = listRef.current;
    if (!list) return;
    if (e.key === "Escape") {
      // 还有浮层开着（比如键盘 Tab 出来、没收起的设置弹层）：这一下 Esc 归浮层栈，先收最上面那层，不动详情和卡片
      if (hasOpenLayer()) return;
      // 确认框自己处理 Esc。详情开着：关掉它、焦点回到选中的卡片；否则收起焦点所在的那张卡片
      if (selectedRef.current) {
        e.preventDefault();
        closeDrawer();
        return;
      }
      const row = target.closest<HTMLElement>("[data-seg]");
      const id = Number(row?.dataset.seg);
      const en = row ? segById(id) : undefined;
      if (row && en && isOpen(id, en.state)) {
        e.preventDefault();
        toggleKeepFocus(id);
      }
      return;
    }
    if (!target.classList.contains("dy-main")) return;
    const key = target.dataset.key ?? "";
    const isFold = key.startsWith("f:");
    const mains = [...list.querySelectorAll<HTMLElement>(".dy-main")];
    const i = mains.indexOf(target);
    const hourOf = (el: HTMLElement) => el.closest(".dy-hour");
    /** 焦点挪到另一行；详情开着时选中跟着走（折叠行没有详情，选中留在原处） */
    const move = (el: HTMLElement | undefined) => {
      if (!el) return;
      focusMain(el);
      const k = el.dataset.key ?? "";
      if (selectedRef.current && k.startsWith("s:")) select(Number(k.slice(2)), undefined, "key");
    };
    switch (e.key) {
      case "ArrowDown":
        move(mains[i + 1]);
        break;
      case "ArrowUp":
        move(mains[i - 1]);
        break;
      case "PageDown":
      case "PageUp": {
        const cur = hourOf(target);
        const sections = [...list.querySelectorAll<HTMLElement>(".dy-hour")];
        const si = sections.indexOf(cur as HTMLElement);
        const to = sections[e.key === "PageDown" ? si + 1 : si - 1];
        move(to?.querySelector<HTMLElement>(".dy-main") ?? (e.key === "PageDown" ? mains[mains.length - 1] : mains[0]));
        break;
      }
      case "Home":
        move(mains[0]);
        break;
      case "End":
        if (visibleCount < ordered.length) {
          setVisibleCount(ordered.length);
          pendingFocus.current = { kind: "last", tries: 3 };
        } else move(mains[mains.length - 1]);
        break;
      case "Enter":
        if (isFold) actions.onExpandFold(foldMembers(target));
        else actions.onSelect(Number(key.slice(2)));
        break;
      case "ArrowLeft":
      case "ArrowRight": {
        if (isFold) {
          if (e.key === "ArrowRight") actions.onExpandFold(foldMembers(target));
          break;
        }
        const id = Number(key.slice(2));
        const en = segById(id);
        if (en && canOpen(en.state) && isOpen(id, en.state) !== (e.key === "ArrowRight")) toggleKeepFocus(id);
        break;
      }
      case " ": {
        const id = isFold ? foldMembers(target)[0] : Number(key.slice(2));
        const en = segById(id);
        if (en) openFirstSample(en.seg);
        break;
      }
      case "r":
      case "R": {
        if (isFold) {
          if (aiReady && !busy) {
            const ids = new Set(foldMembers(target));
            void generate(entriesRef.current.filter((x) => ids.has(x.seg.id)).map((x) => x.seg));
          }
          break;
        }
        const en = segById(Number(key.slice(2)));
        if (!en) break;
        // 跑着的时候不接：批量自己也在重试失败段，再起一条就是同一段的并行调用
        if (busy) break;
        if (en.state === "failed" || en.state === "empty") retrySegment(en.seg);
        else if (en.state === "pending" && aiReady) void generate([en.seg]);
        break;
      }
      case "Delete":
      case "Backspace": {
        if (isFold) return;
        const en = segById(Number(key.slice(2)));
        if (en && en.state !== "running" && en.state !== "merging") setConfirmId(en.seg.id);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };
  const onListFocus = (e: FocusEvent<HTMLDivElement>) => {
    const k = (e.target as HTMLElement).dataset?.key;
    if (k && (e.target as HTMLElement).classList.contains("dy-main")) setActiveKey(k);
  };

  /* ----- 状态 tabs ----- */
  const visibleTabs = TABS.filter((tb) => tb.key !== "failed" || counts.failed > 0);
  const onTabsKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = visibleTabs.findIndex((tb) => tb.key === effFilter);
    let n = i;
    if (e.key === "ArrowLeft") n = (i - 1 + visibleTabs.length) % visibleTabs.length;
    else if (e.key === "ArrowRight") n = (i + 1) % visibleTabs.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = visibleTabs.length - 1;
    else return;
    e.preventDefault();
    setFilter(visibleTabs[n].key);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[n]?.focus();
  };

  /* ----- 动态条：每段动态（列表里的一张卡片）一块 ----- */
  const dayStart = useMemo(() => dayStartMs(day), [day]);
  const stripEvents = useMemo<StripEvent[]>(
    () =>
      entries.map(({ seg, state }) => {
        const vm = state === "done" || state === "merging" ? eventVMOf(seg, appName) : null;
        return {
          id: seg.id,
          start: seg.startTime,
          end: seg.endTime,
          state,
          title: vm?.title || segTitles(seg, appName, 1)[0] || "",
          merged: vm?.originals.length ?? 0,
          shares: appShares(seg),
        };
      }),
    [entries, appName],
  );

  /* ----- 渲染 ----- */
  const isToday = day === todayStr();
  const allCounted = !!segments?.length && segments.every(hasFrameCount);
  const totalFrames = segments ? segments.reduce((n, s) => n + segFrames(s), 0) : 0;
  const dayMeta = !segments
    ? t("读取中…")
    : `${segments.length === 1 ? t("1 段") : tf("{n} 段", { n: segments.length })}${allCounted ? ` · ${tf("{n} 帧", { n: fmtNum(totalFrames) })}` : ""}`;
  const single = classes.length === 1 ? classes[0] : null;
  const note =
    single === "pending"
      ? aiReady
        ? tf("{n} 段待归纳 · 等待自动归纳", { n: counts.pending })
        : tf("{n} 段全部待归纳 · AI 未配置", { n: counts.pending })
      : single === "done"
        ? tf("{n} 段已全部归纳", { n: counts.done })
        : single === "failed"
          ? tf("{n} 段归纳失败", { n: counts.failed })
          : "";
  const hasRows = !!segments && segments.length > 0;
  // 至少一段已归纳时才给「全部收起」开关（全是待归纳 / 失败的日子两种视图长得一样）
  const showView = hasRows && entries.some((e) => canOpen(e.state));
  const progressLabel = batch
    ? batch.segTotal === 0
      ? tf(batch.kind === "rebuild" ? "重建排队中 · {stage}" : "补全排队中 · {stage}", { stage: batch.stage ?? t("等自动归纳让出…") })
      : batch.dayTotal <= 1
        ? tf(batch.kind === "rebuild" ? "重建中 {s}/{st} 段" : "补全中 {s}/{st} 段", { s: batch.segDone + 1, st: batch.segTotal })
        : tf(batch.kind === "rebuild" ? "重建中 {d}/{dt} 天 · {s}/{st} 段" : "补全中 {d}/{dt} 天 · {s}/{st} 段", {
            d: batch.dayIndex,
            dt: batch.dayTotal,
            s: batch.segDone + 1,
            st: batch.segTotal,
          })
    : progress
      ? tf("归纳中 {s}/{st} 段", { s: progress.done + 1, st: progress.total })
      : "";

  // 工具栏内容变了（进度文案、状态 tabs ↔ 说明、按钮组、语言）就重新判断要不要折行
  const lang = currentLang();
  const barKey = [busy, mixed, hasRows, showView, isToday, aiReady, progressLabel, mergeStage?.text, note, dayMeta, lang, counts.failed > 0, settings?.providers.length ?? 0, segCtx?.model ?? ""].join("|");
  useLayoutEffect(() => fitBarRef.current(), [barKey]);

  // 跳到某一段；详情开着时详情也换到那一段。focus = false：焦点留在原处（动态条键盘操作）
  const onSegJump = useCallback(
    (id: number, focus = true) => {
      jumpTo(id, focus);
      if (selectedRef.current) select(id, undefined, "key");
    },
    [jumpTo, select],
  );
  const onStripPick = useCallback((id: number) => onSegJump(id), [onSegJump]);
  // 动态条上点小时刻度 / ← →：跳到那个小时最新开始的一段（= 列表里那个小时分组的第一张，列表新的在上）；
  // 那个小时没有新开始的段（只是被前面的长段跨过来）就取跨进来的那段。
  // 有状态筛选时先在符合的段里找，找不到再在全部里找（jumpTo 会把筛选切回「全部」）。小时边界按钟面时间（夏令时不错位）
  const onStripHour = useCallback(
    (hour: number, fromKeyboard: boolean) => {
      const t0 = hourStartMs(dayStart, hour);
      const t1 = hour >= 23 ? dayEndMs(dayStart) : hourStartMs(dayStart, hour + 1);
      const all = entriesRef.current;
      const latest = (pool: typeof all, startsIn: boolean) => {
        let best: (typeof all)[number] | null = null;
        for (const en of pool) {
          const s = Math.max(en.seg.startTime, dayStart);
          if (startsIn ? s < t0 || s >= t1 : en.seg.endTime <= t0 || en.seg.startTime >= t1) continue;
          if (!best || en.seg.startTime > best.seg.startTime) best = en;
        }
        return best;
      };
      const f = effFilterRef.current;
      const pool = all.filter((e) => matchesFilter(e.state, f));
      const hit = latest(pool, true) ?? latest(pool, false) ?? latest(all, true) ?? latest(all, false);
      if (hit) onSegJump(hit.seg.id, !fromKeyboard);
    },
    [dayStart, onSegJump],
  );

  const strip = (
    <EventStrip
      day={day}
      isToday={isToday}
      now={now}
      events={stripEvents}
      filter={effFilter}
      selected={selectedId}
      palette={palette}
      appName={appName}
      icons={icons}
      recording={recording}
      band={bandSource}
      onPick={onStripPick}
      onHour={onStripHour}
    />
  );

  const renderItem = (it: ListItem) => {
    if (it.kind === "row") return renderRow(it.seg, it.state);
    if (!foldOpen(it, expandedFolds))
      return <DyFold key={`f:${it.key}`} fold={it} tabStop={tabKey === `f:${it.key}`} ctx={rowCtx} actions={actions} />;
    return [
      <DyFoldBar key={`fb:${it.key}`} fold={it} ctx={rowCtx} actions={actions} />,
      ...it.rows.map((r) => renderRow(r.seg, r.state)),
    ];
  };
  const renderRow = (seg: SegmentRow, state: RowEntry["state"]) => (
    <JournalCard
      key={`s:${seg.id}`}
      seg={seg}
      state={state}
      open={isOpen(seg.id, state)}
      selected={selectedId === seg.id}
      confirm={confirmId === seg.id}
      tabStop={tabKey === `s:${seg.id}`}
      streaming={state === "running" ? streamText[seg.id] : undefined}
      mergeText={state === "merging" ? mergeStage?.text : undefined}
      ctx={rowCtx}
      actions={actions}
      onAskAi={askSegment}
    />
  );

  /* ----- 详情抽屉 ----- */
  const drawerIndex = drawerId != null ? ordered.findIndex((e) => e.seg.id === drawerId) : -1;
  const drawerEntry = drawerIndex >= 0 ? ordered[drawerIndex] : null;
  const drawerOpen = selectedId != null;
  const selEntry = selectedId != null ? entries.find((e) => e.seg.id === selectedId) : undefined;
  const selTitle = selEntry ? (eventVMOf(selEntry.seg, appName)?.title ?? stateWord(selEntry.state)) : "";
  const locatePill = (dir: "up" | "down") =>
    drawerOpen &&
    locate === dir &&
    selEntry && (
      <div className={`dy-locate-wrap ${dir}`}>
        <button type="button" className="dy-locate" title={t("在列表中定位")} onClick={locateSelected}>
          {dir === "up" ? <ArrowUp size={14} strokeWidth={2} aria-hidden /> : <ArrowDown size={14} strokeWidth={2} aria-hidden />}
          <time>{fmtHm(selEntry.seg.startTime)}</time>
          <span>{selTitle}</span>
        </button>
      </div>
    );

  return (
    <>
      <div
        className={`dy-page${mixed ? " mixed" : ""}${lang === "en" ? " en" : ""}${drawerOpen ? " has-drawer" : ""}${drawerOpen && overlay ? " overlay" : ""}`}
        ref={pageRef}
      >
        {/* 两栏：左 = 工具栏 + 列表，右 = 详情抽屉。抽屉是左栏的兄弟（不在工具栏下面），从画布顶一直到底 */}
        <div className="dy-cols">
          <div className="dy-mcol">
            {/* 吸顶的头：当天活动条（和时间线同一个组件）+ 工具栏；日期在标题栏 */}
            <div className="dy-head" ref={headRef}>
              {strip}
              <div className={`dy-bar${mixed ? " mixed" : ""}${busy ? " busy" : ""}`} ref={barRef}>
                {hasRows &&
                  (mixed ? (
                    <div className="dy-tabs" role="tablist" aria-label={t("按状态筛选")} onKeyDown={onTabsKeyDown}>
                      {visibleTabs.map((tb) => (
                        <button
                          type="button"
                          role="tab"
                          key={tb.key}
                          className={`dy-tab${effFilter === tb.key ? " active" : ""}`}
                          aria-selected={effFilter === tb.key}
                          tabIndex={effFilter === tb.key ? 0 : -1}
                          onClick={() => setFilter(tb.key)}
                        >
                          {tb.dot != null && <span className={`dy-dot${tb.dot ? ` ${tb.dot}` : ""}`} aria-hidden />}
                          {t(tb.label)}
                          <span className={`n${tb.key === "failed" ? " bad" : ""}`}>{counts[tb.key]}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="dy-note" title={single === "pending" && !aiReady ? t("配置归纳模型后，AI 会在后台把每段写成一条动态") : undefined}>
                      {note}
                    </span>
                  ))}
                {showView && (
                  <button
                    type="button"
                    className="dy-ib dy-view"
                    aria-pressed={view === "compact"}
                    aria-label={t("全部收起")}
                    title={view === "compact" ? t("展开已归纳的动态") : t("全部收起：每段只显示标题、摘要和几条关键操作")}
                    onClick={toggleView}
                  >
                    <ChevronsDownUp size={16} strokeWidth={1.75} aria-hidden />
                  </button>
                )}

                {busy ? (
                  <>
                    <span className="dy-ticker" title={ticker || undefined}>
                      <span className="dy-ticker-dot" />
                      {/* codex 在整段图片分析完、开始产出 JSON 之前不发任何增量，一段十几张图
                          正常也要三五分钟——把预期说清楚，免得看起来像卡死 */}
                      <span className="dy-ticker-text">{ticker || t("模型正在分析这一段的截图，十几张图通常要三五分钟…")}</span>
                    </span>
                    <div className="dy-run">
                      <span className="dy-progress-wrap">
                        <span
                          className="hm-sub dy-batch-label"
                          title={[
                            batch ? `${batch.kind === "rebuild" ? "重建" : "补全"} ${batch.dayLabel}` : "",
                            batch?.stage ?? "",
                            `模型 ${segCtx?.model ?? ""}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        >
                          {progressLabel || (mergeStage ? mergeStage.text : "")}
                        </span>
                        {(batch || progress) && (
                          <span className="dy-progress">
                            <i
                              className={batch && batch.segTotal === 0 ? "cv-indeterminate" : undefined}
                              style={{
                                width: `${
                                  batch
                                    ? batch.segTotal > 0
                                      ? Math.round(((batch.segDone + 1) / batch.segTotal) * 100)
                                      : 100
                                    : progress
                                      ? Math.round(((progress.done + 1) / progress.total) * 100)
                                      : 100
                                }%`,
                              }}
                            />
                          </span>
                        )}
                      </span>
                      {batch ? (
                        <Button disabled={batch.cancelling} onClick={() => cancelBatch()}>
                          {batch.cancelling ? t("停止中…") : t("停止")}
                        </Button>
                      ) : progress ? (
                        <Button
                          disabled={localCancelling}
                          onClick={() => {
                            setLocalCancelling(true);
                            setTicker(t("正在停止当前请求…"));
                            localAbortRef.current?.abort();
                          }}
                        >
                          {localCancelling ? t("停止中…") : t("停止")}
                        </Button>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <>
                    <span className="dy-bar-sp" />
                    {(segments === null || hasRows) && (
                      <span className="dy-daymeta" title={dayUsageTitle}>
                        {dayMeta}
                      </span>
                    )}
                    {settings && settings.providers.length > 0 && (
                      <span className="dy-set">
                      <Popover
                        open={showSettings}
                        onOpenChange={(open) => {
                          setShowSettings(open);
                          if (!open) setPopPage(1);
                        }}
                        side="bottom"
                        align="end"
                      >
                        <PopoverTrigger>
                          <button
                            type="button"
                            className="dy-settings-trigger"
                            title={`${tf("时间窗 {m} 分钟 · 采样 {s} 秒", { m: windowMinutes, s: sampleSeconds })}${segCtx ? ` · ${segCtx.entry.name}${segCtx.model ? ` / ${segCtx.model}` : ""}` : ""}`}
                          >
                            <AiProviderLogo provider={segCtx?.entry.provider} model={segCtx?.model} size={15} />
                            <span className="dy-settings-model">{segCtx?.model || segCtx?.entry.name || t("归纳设置")}</span>
                            <span className="dy-settings-meta">{tf("{m} 分钟窗", { m: windowMinutes })}</span>
                            <Chevron dir="down" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent
                          className={`dy-settings-popover${popPage === 2 ? " dy-settings-popover-wide" : ""}`}
                          ariaLabel={t("归纳设置")}
                        >
                          {popPage === 1 ? (
                            <>
                              <div className="dy-pop-title">{t("归纳设置")}</div>
                              <div className="dy-pop-row">
                                <div className="dy-pop-label">
                                  <strong>{t("时间窗")}</strong>
                                  <span>{t("一天按这个长度切成时间段")}</span>
                                </div>
                                <NumField
                                  className="dy-pop-num"
                                  ariaLabel={t("时间窗（分钟）")}
                                  min={1}
                                  max={60}
                                  suffix={t("分钟")}
                                  value={windowMinutes}
                                  clamp={(raw) => Math.min(60, Math.max(1, Math.round(raw) || 5))}
                                  onCommit={(n) => saveDyn({ segmentDurationSec: n * 60 })}
                                />
                              </div>
                              <div className="dy-pop-row">
                                <div className="dy-pop-label">
                                  <strong>{t("采样间隔")}</strong>
                                  <span>{t("每隔这么久取一帧给模型看")}</span>
                                </div>
                                <NumField
                                  className="dy-pop-num"
                                  ariaLabel={t("采样间隔（秒）")}
                                  min={5}
                                  max={120}
                                  suffix={t("秒")}
                                  value={sampleSeconds}
                                  clamp={(raw) => Math.min(120, Math.max(5, Math.round(raw) || 20))}
                                  onCommit={(n) => saveDyn({ segmentSampleIntervalSec: n })}
                                />
                              </div>
                              <div className="dy-pop-row dy-pop-model">
                                <div className="dy-pop-label">
                                  <strong>{t("归纳用的模型")}</strong>
                                  <span>{t("看截图写动态卡片的服务与模型")}</span>
                                </div>
                                <button ref={modelBtnRef} type="button" className="dy-pop-modelbtn" onClick={() => setPopPage(2)}>
                                  {segBinding?.kind === "bound" ? (
                                    <ProviderMark entry={segBinding.entry} size={16} />
                                  ) : segBinding?.kind === "follow" && segBinding.chat ? (
                                    <ProviderMark entry={segBinding.chat.entry} size={16} />
                                  ) : null}
                                  <span className="dy-pop-modelbtn-text">
                                    <span className={segBinding?.kind === "bound" ? "dy-pop-modelbtn-id" : undefined}>
                                      {segBinding?.kind === "bound"
                                        ? modelLabelFor(segBinding.entry, segBinding.model)
                                        : segBinding?.kind === "follow"
                                          ? t("跟随对话")
                                          : t("尚未选择模型")}
                                    </span>
                                    <span className="dy-pop-modelbtn-sub">
                                      {segBinding?.kind === "bound"
                                        ? segBinding.entry.name
                                        : segBinding?.kind === "follow"
                                          ? segBinding.chat
                                            ? `${modelLabelFor(segBinding.chat.entry, segBinding.chat.model)} · ${segBinding.chat.entry.name}`
                                            : t("对话还没有选择模型")
                                          : t("不会自动生成动态")}
                                    </span>
                                  </span>
                                  <span className="dy-pop-modelbtn-chev" aria-hidden>
                                    ›
                                  </span>
                                </button>
                              </div>
                              <p className="dy-pop-hint">{t("改动即时保存，从下一次归纳开始生效；服务和更多模型在 设置 → AI。")}</p>
                            </>
                          ) : (
                            <div
                              className="sai dy-pop-page2"
                              onKeyDown={(e) => {
                                if (e.key !== "Escape") return;
                                e.preventDefault();
                                e.stopPropagation();
                                backToPage1();
                              }}
                            >
                              <button ref={backBtnRef} type="button" className="dy-pop-back" onClick={backToPage1}>
                                <span aria-hidden>‹</span>
                                {t("归纳用的模型")}
                              </button>
                              <ModelPickerPanel
                                purpose="segments"
                                inline
                                autoFocus={false}
                                onSelect={(sel, opts) => {
                                  void bindPurpose("segments", sel, opts);
                                  backToPage1();
                                }}
                                onClose={backToPage1}
                                onManage={() => {
                                  setShowSettings(false);
                                  setPopPage(1);
                                  onGoAi();
                                }}
                                onFix={(id) => {
                                  requestEditService(id, "key");
                                  setShowSettings(false);
                                  setPopPage(1);
                                  onGoAi();
                                }}
                              />
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                      </span>
                    )}
                    <div className="dy-toolbar-actions">
                      {aiReady ? (
                        <>
                          <Button variant="primary" title={t("规划并归纳缺失的时间窗（不动已完成的）")} onClick={() => openDialog("backfill")}>
                            {t("补全")}
                          </Button>
                          <Button title={t("删除后重新归纳（会重新消耗 AI 调用）")} onClick={() => openDialog("rebuild")}>
                            {t("重建")}
                          </Button>
                        </>
                      ) : (
                        <Button variant="primary" onClick={onGoAi}>
                          {t("配置 AI")}
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>

            {(batchError || localError) && (
              <div className="st-error dy-banner">
                <span>{batchError || localError}</span>
                <button
                  className="link-quiet"
                  onClick={() => {
                    clearDynamicsError();
                    setLocalError(null);
                  }}
                >
                  {t("知道了")}
                </button>
              </div>
            )}

            {segments && segments.length === 0 && (
              <div className="hm-empty">
                <p style={{ fontWeight: 500, marginBottom: 6 }}>{t("这一天没有可归纳的记录")}</p>
                <p className="hm-sub">{tf("有截图的日子会被切成 {m} 分钟的时间段，AI 把每段看图归纳成一条动态。", { m: windowMinutes })}</p>
                {prevRecordedDay && (
                  <Button size="sm" style={{ marginTop: 14 }} onClick={() => onPickDay(prevRecordedDay)}>
                    {tf("看最近有记录的一天：{day}", { day: fmtDayLabel(prevRecordedDay) })}
                  </Button>
                )}
              </div>
            )}

            <div className="dy-lcol" ref={lcolRef}>
              {locatePill("up")}
              <div
                className="dy-list journal"
                ref={listRef}
                aria-busy={segments === null || undefined}
                onKeyDown={onListKeyDown}
                onFocus={onListFocus}
              >
                {segments === null ? (
                  <Skeleton />
                ) : (
                  groups.map((g) => {
                    const icons5 = g.apps.filter((a) => a.appId).slice(0, 5);
                    const moreApps = g.apps.filter((a) => a.appId).length - icons5.length;
                    const counted = g.rows.every((r) => hasFrameCount(r.seg));
                    return (
                      <section className="dy-hour" key={g.key}>
                        <div className="dy-hh" role="heading" aria-level={3}>
                          <span className="dy-hr">
                            {pad2(g.hour)}:00<span className="to"> – {pad2(g.hour + 1)}:00</span>
                          </span>
                          <span className="dy-badge">{g.rows.length === 1 ? t("1 段") : tf("{n} 段", { n: g.rows.length })}</span>
                          <span className="dy-hmeta">
                            {counted ? tf("{n} 帧", { n: fmtNum(g.frames) }) : tf("{n} 张样本", { n: g.frames })}
                          </span>
                          {icons5.length > 0 && (
                            <span className="dy-stack" title={g.apps.map((a) => appName(a.appId)).join(" · ")}>
                              {icons5.map((a) => (
                                <AppIcon key={a.appId} id={a.appId} icons={icons} name={appName(a.appId)} size={16} />
                              ))}
                            </span>
                          )}
                          {moreApps > 0 && <span className="dy-more">+{moreApps}</span>}
                          {mixed && (
                            <span className="dy-hstat">
                              {(
                                [
                                  ["done", "done", "已归纳"],
                                  ["running", "run", "归纳中"],
                                  ["failed", "fail", "失败"],
                                  ["pending", "", "待归纳"],
                                ] as const
                              )
                                .filter(([k]) => g.counts[k] > 0)
                                .map(([k, cls, label]) => (
                                  <span key={k} className={`hs-${k}`} title={`${t(label)} ${g.counts[k]}`}>
                                    <i className={`dy-dot${cls ? ` ${cls}` : ""}`} aria-hidden />
                                    <span className="lbl">{t(label)}</span> {g.counts[k]}
                                  </span>
                                ))}
                            </span>
                          )}
                        </div>
                        <ol className="dy-hcard">{g.items.flatMap((it) => renderItem(it))}</ol>
                      </section>
                    );
                  })
                )}
                {hasRows && ordered.length === 0 && effFilter !== "all" && (
                  <p className="dy-nomatch">
                    {tf("这一天没有{status}的时间段", { status: t(FILTER_WORD[effFilter]) })}
                    <button type="button" className="dy-link" onClick={() => setFilter("all")}>
                      {t("显示全部")}
                    </button>
                  </p>
                )}
              </div>

              {visibleCount < ordered.length && (
                <div className="dy-load-more" ref={loadMoreRef}>
                  <span>{tf("继续滚动加载 · 已显示 {x} / {n} 个时间段", { x: visible.length, n: ordered.length })}</span>
                  <button
                    className="link-quiet"
                    onClick={() => setVisibleCount((count) => Math.min(ordered.length, count + pageSize(view)))}
                  >
                    {t("立即加载")}
                  </button>
                </div>
              )}
              {hasRows && visible.length > 0 && (
                <p className="dy-foot">
                  {(
                    [
                      ["↑↓", "上一条 / 下一条"],
                      ["Enter", "详情"],
                      ["←→", "收起 / 展开"],
                      ["Space", "查看大图"],
                      ["R", aiReady ? "重试 / 归纳" : "重试"],
                      ["Delete", "删除"],
                      ["Esc", drawerOpen ? "关闭详情" : "收起"],
                    ] as const
                  ).map(([k, label]) => (
                    <span key={k}>
                      <kbd>{k}</kbd> {t(label)}
                    </span>
                  ))}
                </p>
              )}
              {locatePill("down")}
            </div>
          </div>
          {drawerOpen && drawerEntry && (
            <Drawer
              seg={drawerEntry.seg}
              state={drawerEntry.state}
              index={drawerIndex}
              total={ordered.length}
              target={drawerTarget.id === drawerEntry.seg.id ? drawerTarget.target : null}
              targetSeq={drawerTarget.id === drawerEntry.seg.id ? drawerTarget.seq : 0}
              overlay={overlay}
              stepThumbs={wideDrawer ? 5 : 3}
              streaming={drawerEntry.state === "running" ? streamText[drawerEntry.seg.id] : undefined}
              mergeText={drawerEntry.state === "merging" ? mergeStage?.text : undefined}
              ctx={rowCtx}
              actions={actions}
              onPrev={() => stepSel(-1)}
              onNext={() => stepSel(1)}
              onClose={() => closeDrawer()}
              onLocate={locateSelected}
              onAskAi={askSegment}
            />
          )}
        </div>
      </div>

      {/* 补全 / 重建：原生模态对话框（Esc、点遮罩、取消都关；关掉后焦点回到打开它的按钮） */}
      <Dialog
        open={dialog !== null}
        onClose={() => setDialog(null)}
        labelledBy="dy-modal-title"
        describedBy="dy-modal-desc"
        panelClassName="dy-modal"
      >
        <h3 id="dy-modal-title" className="dy-modal-title">
          {dialog === "rebuild" ? t("重建动态") : t("补全动态")}
        </h3>
        <p id="dy-modal-desc" className="dy-modal-desc">
          {dialog === "rebuild"
            ? t("删除所选范围内的全部事件卡片，重新规划并归纳。会重新消耗 AI 调用。")
            : t("扫描所选范围，规划并归纳缺失的时间窗；已完成的卡片保持不动。")}
        </p>
        {/* 原生单选放在 label 里：点整张选项就选中；整组一个 Tab 停靠点，方向键切换（浏览器自带）。
            strong + em 两行留在外层 .dy-modal-opt 里，单选只画那个点 */}
        <RadioGroup className="dy-modal-opts" ariaLabel={t("范围")} value={scope} onValueChange={(next) => setScope(next as typeof scope)}>
          <label className={`dy-modal-opt${scope === "day" ? " on" : ""}`}>
            <Radio value="day" />
            <span>
              <strong>{fmtDayLabel(day)}</strong>
              <em>{segments ? tf("{n} 个时间段", { n: segments.length }) : ""}</em>
            </span>
          </label>
          <label className={`dy-modal-opt${scope === "all" ? " on" : ""}`}>
            <Radio value="all" />
            <span>
              <strong>{t("全部日期")}</strong>
              <em>{allDays && allDays.length > 0 ? tf("共 {n} 天", { n: allDays.length }) : "…"}</em>
            </span>
          </label>
        </RadioGroup>
        <p className="dy-modal-model">
          {segCtx
            ? tf("使用模型：{model}", {
                model: `${segCtx.entry.name} · ${segCtx.model || (segCtx.entry.provider.endsWith("-cli") ? modelLabelFor(segCtx.entry, "") : t("未选模型"))}`,
              })
            : tf("使用模型：{model}", { model: t("未配置") })}
        </p>
        <div className="dy-modal-actions">
          <Button onClick={() => setDialog(null)}>{t("取消")}</Button>
          <Button variant={dialog === "rebuild" ? "danger" : "primary"} onClick={() => void startBatch()}>
            {dialog === "rebuild" ? t("开始重建") : t("开始补全")}
          </Button>
        </div>
      </Dialog>
    </>
  );
}
