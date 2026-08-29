/**
 * 动态：AI 把一天的截图按时间窗归纳成可读的事件卡片流。
 *
 * 窗口规划（5 分钟贪心窗 + 20 秒采样）由 Rust 侧幂等完成；
 * 归纳在前端逐窗调用视觉模型（间隔限速），完成一张刷新一张。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { RadioGroup, RadioGroupItem } from "@/components/motion/radio";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/motion/popover";
import { Button } from "../ui/Button";
import { NumField } from "../ui/NumField";
import { invoke } from "@tauri-apps/api/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FrameRow } from "../types";
import { cancelBatch, clearDynamicsError, clearFailCount, getDynamicsRuntime, listAllDays, runDays, runSegment, subscribeDynamicsRuntime, withAiLock, type SegmentRow, type SegmentStructured } from "../ai/segments";
import { splitMergedParts, tryMergeBackward } from "../ai/merge";
import { isContextConfigured, resolveContext, type AiSettings } from "../ai/provider";
import type { ContextSel } from "../ai/provider";
import { ModelSelect } from "./Ai";
import { Select } from "../ui/Select";
import { Loader } from "@/components/motion/loader";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { FrameThumbnail } from "../ui/FrameThumbnail";

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const shiftDay = (day: string, delta: number) => {
  const d = new Date(day + "T12:00:00");
  d.setDate(d.getDate() + delta);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtHm = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
const fmtUsd = (n: number) => (n >= 0.01 ? n.toFixed(4) : n.toFixed(6));
const fmtDayLabel = (day: string) => {
  if (day === todayStr()) return "今天";
  if (day === shiftDay(todayStr(), -1)) return "昨天";
  const d = new Date(day + "T00:00:00");
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
const INITIAL_SEGMENT_COUNT = 8;
const SEGMENT_PAGE_SIZE = 8;

/** 取流式文本的尾巴：折掉换行只留最新的一小段，工具栏是单行 */
const tailOf = (t: string, n = 200) => {
  const flat = t.replace(/\s+/g, " ").trim();
  return flat.length > n ? `…${flat.slice(-n)}` : flat;
};

function parseStructured(json: string | null): SegmentStructured | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as SegmentStructured;
  } catch {
    return null;
  }
}


/** 顶栏日期切换用的细线箭头（文字符号在不同字号下基线不稳，SVG 不会） */
function Chevron({ dir }: { dir: "left" | "right" | "down" }) {
  const d = dir === "left" ? "M10 3.5 5.5 8l4.5 4.5" : dir === "right" ? "M6 3.5 10.5 8 6 12.5" : "M3.5 6 8 10.5 12.5 6";
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SegmentCard({
  seg,
  running,
  streaming,
  appName,
  icons,
  onOpenFrame,
  onRetry,
  onDelete,
  onForceMerge,
  merging,
  forceDisabled,
}: {
  seg: SegmentRow;
  running: boolean;
  /** 正在归纳时的流式文本（API 是摘要增量，CLI 是活动进度） */
  streaming?: string;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onRetry: (seg: SegmentRow) => void;
  onDelete: (seg: SegmentRow) => void;
  onForceMerge: (seg: SegmentRow) => void;
  /** 正在跑合并时的阶段文案 */
  merging?: string;
  /** 批量任务占用 AI 锁时，其他卡片暂时不能强制合并。 */
  forceDisabled?: boolean;
}) {
  const [confirmDel, setConfirmDel] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showOriginals, setShowOriginals] = useState(false);
  const [activeOriginal, setActiveOriginal] = useState(0);
  const structured = useMemo(() => parseStructured(seg.result?.structuredJson ?? null), [seg.result]);
  const descriptions = structured?.image_descriptions ?? [];
  // 合并后的正文里，`---` 之后是被合并掉的原始事件摘要——那几段是它们
  // 仅剩的痕迹（原段落已随合并物理删除），必须能展开看到
  const originals = useMemo(
    () => splitMergedParts(structured?.overall_summary ?? seg.result?.outputText ?? "").slice(1),
    [structured, seg.result],
  );
  useEffect(() => {
    setActiveOriginal((current) => Math.min(current, Math.max(0, originals.length - 1)));
  }, [originals.length]);
  const appIds = useMemo(() => {
    const seen = new Set<string>();
    seg.samples.forEach((f) => f.appId && seen.add(f.appId));
    return [...seen];
  }, [seg.samples]);
  const done = seg.status === "completed" && !!seg.result?.outputText?.trim();
  // 已完成却没有正文（历史坏数据）：当作失败处理，让用户能重试
  const emptyDone = seg.status === "completed" && !seg.result?.outputText?.trim();
  // 收起状态只需要渲染总览。完整 Markdown（尤其历史异常结果）可能很长，
  // 即使被 CSS 截断仍会让 ReactMarkdown 建出成千上万个离屏节点。
  const bodyMarkdown = useMemo(() => {
    const full = seg.result?.outputText?.trim() ?? "";
    if (expanded) return full;
    const overview = structured?.overall_summary?.trim() || full;
    return overview.length > 1_600 ? `${overview.slice(0, 1_600)}…` : overview;
  }, [expanded, seg.result?.outputText, structured?.overall_summary]);
  // image_descriptions 允许把连续图片写成一个范围。卡片不单独渲染描述；
  // 用户点击范围内任一缩略图时，把对应描述带进全局大图查看器。
  const descriptionByFrameId = useMemo(() => {
    const result = new Map<string, string>();
    const ordered = [...seg.samples].sort((a, b) => a.capturedAt - b.capturedAt);
    for (const item of descriptions) {
      const from = ordered.findIndex((frame) => String(frame.id) === String(item.from_file));
      const to = ordered.findIndex((frame) => String(frame.id) === String(item.to_file));
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from];
        for (const frame of ordered.slice(start, end + 1)) result.set(String(frame.id), item.description);
        continue;
      }
      // 合并事件在列表接口中可能被均匀截断，范围端点未必都在这 24 张渲染帧里。
      // screenshot id 随采集递增，用数值范围仍可把描述挂到当前可见的中间帧。
      const a = Number(item.from_file);
      const b = Number(item.to_file);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (const frame of ordered) {
          if (frame.id >= lo && frame.id <= hi) result.set(String(frame.id), item.description);
        }
      }
    }
    return result;
  }, [descriptions, seg.samples]);
  const openFrame = (frame: FrameRow) =>
    onOpenFrame({
      ...frame,
      aiDescription: descriptionByFrameId.get(String(frame.id)) ?? null,
      aiProvider: seg.result?.aiProvider ?? null,
      aiModel: seg.result?.aiModel ?? null,
    });
  const mergeReason = merging || seg.mergeDecisionReason?.trim() || "尚未记录判断原因";
  const mergeState = merging
    ? "正在合并"
    : seg.merged
      ? seg.mergeForced
        ? "已强制合并"
        : "已合并"
      : seg.mergeForced
        ? "强制合并未完成"
        : seg.mergeAttempted
          ? "判断为不合并"
          : "等待合并判断";
  const showMergeStatus = !!merging || (done && (seg.mergeAttempted || seg.mergeForced || seg.merged));
  const canForceMerge =
    done && !running && !merging && !forceDisabled && !seg.merged && seg.mergeAttempted && seg.mergePrevId != null;
  const usage = seg.usage;
  const usageLabel = usage?.requests
    ? usage.usageRequests > 0
      ? `${usage.requests} 次 · 输入 ${fmtTokens(usage.inputTokens)} · 输出 ${fmtTokens(usage.outputTokens)}`
      : `${usage.requests} 次 · 协议未返回 token`
    : "";
  const usageCost = usage
    ? [
        usage.reportedCostUsd > 0 ? `$${fmtUsd(usage.reportedCostUsd)}` : "",
        usage.estimatedCostUsd > 0 ? `约 $${fmtUsd(usage.estimatedCostUsd)}` : "",
      ]
        .filter(Boolean)
        .join(" + ")
    : "";

  return (
    <article className={`dy-card${done ? "" : " dy-card-pending"}`}>
      <header className="dy-head">
        <span className="dy-time">
          {fmtHm(seg.startTime)} – {fmtHm(seg.endTime)}
        </span>
        <span className="dy-appicons" title={appIds.map((id) => appName(id)).join(" · ")}>
          {appIds.slice(0, 8).map((id) =>
            icons[id] ? (
              <img className="dy-appicon" key={id} src={`data:image/png;base64,${icons[id]}`} alt={appName(id)} />
            ) : (
              <span className="dy-appletter" key={id}>
                {appName(id).charAt(0)}
              </span>
            ),
          )}
        </span>
        {seg.merged && (
          <span
            className="tag tag-accent dy-merged"
            title={seg.mergeDecisionReason ?? "由相邻的同一事件合并而来"}
          >
            {seg.mergeForced ? "强制合并" : "合并事件"}
          </span>
        )}
        <span className="dy-flex" />
        {merging && (
          <span className="dy-status run">
            <Loader variant="spinner" size={11} label={merging} /> {merging}
          </span>
        )}
        {running && !merging && (
          <span className="dy-status run">
            <Loader variant="spinner" size={11} label="归纳中" /> 归纳中…
          </span>
        )}
        {!running && !merging && seg.status === "pending" && <span className="dy-status">待归纳</span>}
        {!running &&
          (confirmDel ? (
            <span className="dy-del-confirm">
              <button className="link-quiet" onClick={() => setConfirmDel(false)}>
                取消
              </button>
              <button className="link-quiet dy-del-yes" onClick={() => onDelete(seg)}>
                确认删除
              </button>
            </span>
          ) : (
            <button className="dy-del" title="删除这个时间段" onClick={() => setConfirmDel(true)}>
              ✕
            </button>
          ))}
        {!running && (seg.status === "failed" || emptyDone) && (
          <span className="dy-status fail" title={seg.error ?? undefined}>
            {emptyDone ? "空摘要" : "失败"}
            <button className="link-quiet" style={{ margin: "0 0 0 6px" }} onClick={() => onRetry(seg)}>
              重试
            </button>
          </span>
        )}
      </header>

      <div className="dy-samples">
        {seg.samples.slice(0, 10).map((f) => (
          <button
            className="dy-thumb"
            key={f.id}
            onClick={() => openFrame(f)}
            title={`${fmtHm(f.capturedAt)}${descriptionByFrameId.has(String(f.id)) ? " · 点击查看大图与 AI 描述" : ""}`}
          >
            <FrameThumbnail frame={f} maxDim={320} />
          </button>
        ))}
        {seg.samplesTotal > 10 && <span className="dy-thumb-more">+{seg.samplesTotal - 10}</span>}
      </div>

      {running && streaming && (
        <div className="dy-streaming">
          <div className="ai-md">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{streaming}</ReactMarkdown>
          </div>
          <span className="dy-caret" />
        </div>
      )}

      {done && (
        <>
          {structured && structured.categories.length > 0 && (
            <div className="dy-cats">
              {structured.categories.map((c) => (
                <span className="tag" key={c}>
                  {c}
                </span>
              ))}
            </div>
          )}
          <div className={`dy-body${expanded ? " open" : ""}`}>
            <div className="ai-md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{bodyMarkdown}</ReactMarkdown>
            </div>
            {expanded && structured && structured.key_actions.length > 0 && (
              <div className="dy-keys">
                <div className="hm-sec" style={{ margin: "8px 0 6px" }}>
                  敏感/关键操作
                </div>
                {structured.key_actions.map((a, i) => (
                  <div className="dy-key" key={i}>
                    <span className="tag tag-accent">{a.type}</span>
                    <span>
                      {a.ref_time && `${a.ref_time} · `}
                      {a.app} · {a.detail}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="dy-actions">
            <button className="link-quiet dy-toggle" onClick={() => setExpanded((v) => !v)}>
              {expanded ? "收起" : "展开全部"}
            </button>
            {originals.length > 0 && (
              <button className="link-quiet dy-toggle" onClick={() => setShowOriginals((v) => !v)}>
                {showOriginals ? "收起原始事件" : `原始事件（${originals.length}）`}
              </button>
            )}
            {(usageLabel || seg.result?.aiModel || seg.result?.aiProvider) && (
              <span
                className="dy-usage dy-ai-usage"
                title={`${[seg.result?.aiProvider, seg.result?.aiModel].filter(Boolean).join(" · ")}${
                  usageLabel ? `\n输入 ${usage?.inputTokens ?? 0} · 输出 ${usage?.outputTokens ?? 0} · 推理 ${usage?.reasoningTokens ?? 0} · 缓存读取 ${usage?.cacheReadTokens ?? 0} · 缓存写入 ${usage?.cacheWriteTokens ?? 0}` : ""
                }`}
              >
                <AiProviderLogo provider={seg.result?.aiProvider} model={seg.result?.aiModel} size={16} />
                <span className="dy-ai-usage-model">{seg.result?.aiModel || seg.result?.aiProvider || "AI"}</span>
                {usageLabel && <span className="dy-ai-usage-detail">· {usageLabel}</span>}
                {usageCost && <span className="dy-ai-usage-detail">· {usageCost}</span>}
              </span>
            )}
          </div>
          {showOriginals && originals.length > 0 && (
            <section className="dy-originals">
              <div className="dy-original-tabs" role="tablist" aria-label="合并前原始事件">
                {originals.map((_, i) => (
                  <button
                    className={`dy-original-tab${activeOriginal === i ? " active" : ""}`}
                    id={`dy-original-tab-${seg.id}-${i}`}
                    key={i}
                    type="button"
                    role="tab"
                    aria-selected={activeOriginal === i}
                    aria-controls={`dy-original-panel-${seg.id}`}
                    tabIndex={activeOriginal === i ? 0 : -1}
                    onClick={() => setActiveOriginal(i)}
                    onKeyDown={(event) => {
                      let next = i;
                      if (event.key === "ArrowLeft") next = (i - 1 + originals.length) % originals.length;
                      else if (event.key === "ArrowRight") next = (i + 1) % originals.length;
                      else if (event.key === "Home") next = 0;
                      else if (event.key === "End") next = originals.length - 1;
                      else return;
                      event.preventDefault();
                      setActiveOriginal(next);
                      event.currentTarget.parentElement
                        ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                        [next]?.focus();
                    }}
                  >
                    原始事件 {i + 1}
                  </button>
                ))}
              </div>
              <div
                className="dy-original"
                id={`dy-original-panel-${seg.id}`}
                role="tabpanel"
                aria-labelledby={`dy-original-tab-${seg.id}-${activeOriginal}`}
              >
                <div className="ai-md">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{originals[activeOriginal] ?? ""}</ReactMarkdown>
                </div>
              </div>
            </section>
          )}
        </>
      )}
      {showMergeStatus && (
        <div className={`dy-merge-status${seg.merged ? " merged" : ""}`}>
          <span className="dy-merge-icon">⌁</span>
          <div className="dy-merge-copy">
            <strong>{mergeState}</strong>
            <span>{mergeReason}</span>
          </div>
          {canForceMerge && (
            <Button
              className="dy-force-merge"
              onClick={() => {
                if (window.confirm(`当前判断原因：${mergeReason}\n\n仍要跳过判断并与上一条事件强制合并吗？`)) {
                  onForceMerge(seg);
                }
              }}
            >
              强制合并
            </Button>
          )}
        </div>
      )}
      {seg.status === "failed" && seg.error && <div className="st-error">{seg.error}</div>}
    </article>
  );
}

const MemoSegmentCard = memo(SegmentCard);

export default function Dynamics({
  appName,
  icons,
  requestIcons,
  onOpenFrame,
  onGoAi,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  onOpenFrame: (f: FrameRow) => void;
  onGoAi: () => void;
}) {
  const [day, setDay] = useState(todayStr());
  const [segments, setSegments] = useState<SegmentRow[] | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_SEGMENT_COUNT);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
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

  useEffect(() => {
    invoke<AiSettings>("ai_settings").then(setSettings).catch(() => {});
  }, []);

  // 切天时顺手刷新有记录的日期表（home_stats 很轻）：新截到的今天要能出现在箭头路径里
  useEffect(() => {
    void listAllDays().then(setAllDays).catch(() => {});
  }, [day]);

  // 上一个/下一个有记录的日子。往后走时允许越过最后一个有记录的日子回到今天
  //（今天可能还没截图，但用户得能回来看「今天」本身）。
  const prevRecordedDay = useMemo(() => {
    if (!allDays) return null;
    for (let i = allDays.length - 1; i >= 0; i--) if (allDays[i] < day) return allDays[i];
    return null;
  }, [allDays, day]);
  const nextRecordedDay = useMemo(() => {
    const today = todayStr();
    const next = allDays?.find((d) => d > day && d < today) ?? null;
    return next ?? (day < today ? today : null);
  }, [allDays, day]);

  const reload = useCallback(async (d: string) => {
    // 规划幂等：已覆盖窗口直接跳过，开销可忽略
    await invoke("plan_segments", { day: d }).catch(() => {});
    const rows = await invoke<SegmentRow[]>("day_segments", { day: d }).catch(() => [] as SegmentRow[]);
    setSegments(rows);
    return rows;
  }, []);

  /** 只读刷新：不做规划，用于跟上后台自动归纳与合并对列表的改动 */
  const refreshOnly = useCallback(async (d: string) => {
    const rows = await invoke<SegmentRow[]>("day_segments", { day: d }).catch(() => null);
    if (rows) setSegments(rows);
  }, []);

  // 自动归纳在 App 层每 3 分钟跑一轮，会新增卡片、也会因为合并**删掉**卡片。
  // 不轮询的话，屏幕上会留着一张数据库里已经不存在的卡片，点它必然报错。
  useEffect(() => {
    if (batch || progress || mergeStage) return;
    const t = setInterval(() => void refreshOnly(day), 20_000);
    return () => clearInterval(t);
  }, [day, batch, progress, mergeStage, refreshOnly]);

  useEffect(() => {
    setSegments(null);
    setVisibleCount(INITIAL_SEGMENT_COUNT);
    void reload(day);
  }, [day, reload]);

  const visibleSegments = useMemo(
    () => (segments ?? []).slice(0, visibleCount),
    [segments, visibleCount],
  );

  // 事件卡片本身也分批挂载。只给即将进入视口的下一批建 DOM；卡片内部的
  // FrameThumbnail 仍使用严格的 0px rootMargin，因此离屏卡片不会请求图片。
  useEffect(() => {
    if (!segments || visibleCount >= segments.length) return;
    const node = loadMoreRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((count) => Math.min(segments.length, count + SEGMENT_PAGE_SIZE));
        }
      },
      { rootMargin: "180px 0px", threshold: 0.01 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [segments, visibleCount]);

  useEffect(() => {
    if (!segments) return;
    const ids = new Set<string>();
    visibleSegments.forEach((s) => s.samples.forEach((f) => f.appId && ids.add(f.appId)));
    requestIcons([...ids].slice(0, 40));
  }, [segments, visibleSegments, requestIcons]);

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
  const saveCtx = (patch: Partial<ContextSel>) => {
    if (!settings) return;
    const cur = settings.contexts["segments"] ?? { providerId: settings.providers[0]?.id ?? "", model: "" };
    const next = { ...cur, ...patch };
    if (patch.providerId && patch.providerId !== cur.providerId) {
      next.model = "";
      next.inputPricePerMillion = undefined;
      next.outputPricePerMillion = undefined;
    }
    if (patch.model !== undefined && patch.model !== cur.model) {
      next.inputPricePerMillion = undefined;
      next.outputPricePerMillion = undefined;
    }
    const s2 = { ...settings, contexts: { ...settings.contexts, segments: next } };
    setSettings(s2);
    invoke("save_ai_settings", { settings: s2 }).catch(() => {});
  };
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
  const compactDaySummary = segments
    ? `${segments.length} 段${dayUsage.requests > 0 ? ` · ${dayUsage.requests} 次 AI` : ""}`
    : "读取中…";
  const dayUsageTitle = segments
    ? [
        `${segments.length} 个时间段`,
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

  const generate = useCallback(
    async (targets: SegmentRow[]) => {
      if (!settings || !isContextConfigured(settings, "segments") || targets.length === 0 || localAbortRef.current) return;
      const controller = new AbortController();
      localAbortRef.current = controller;
      setLocalCancelling(false);
      setProgress({ done: 0, total: targets.length });
      let done = 0;
      try {
        // 时间正序逐窗归纳（限速 1s，对齐安卓 ai_min_request_interval 思路）
        for (const seg of [...targets].sort((a, b) => a.startTime - b.startTime)) {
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
          setProgress({ done, total: targets.length });
          const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => null);
          if (rows) setSegments(rows);
          await new Promise((r) => setTimeout(r, 1000));
        }
      } finally {
        if (localAbortRef.current === controller) localAbortRef.current = null;
        setLocalCancelling(false);
        setRunningId(null);
        setProgress(null);
        setStreamText({});
        setTicker("");
        void refreshOnly(day);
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
        setMergeStage(null);
        setTicker("");
        void reload(day);
      }
    },
    [settings, appName, reload, day],
  );

  return (
    <div className="dy-page">
      <div className="dy-toolbar">
        <div className="dy-toolbar-main">
          {/* 箭头在有记录的日子之间跳（跳过空白日），所以永远不因「当天没记录」而卡死 */}
          <nav className="dy-daynav" aria-label="按日切换">
            <button
              type="button"
              className="dy-nav-btn"
              disabled={allDays != null && !prevRecordedDay}
              onClick={() => setDay(prevRecordedDay ?? shiftDay(day, -1))}
              title={prevRecordedDay ? `上一个有记录的日子：${fmtDayLabel(prevRecordedDay)}` : "没有更早的记录"}
              aria-label="上一个有记录的日子"
            >
              <Chevron dir="left" />
            </button>
            <div className="dy-day-info" title={dayUsageTitle}>
              <strong>{fmtDayLabel(day)}</strong>
              <span>{compactDaySummary}</span>
            </div>
            <button
              type="button"
              className="dy-nav-btn"
              disabled={!nextRecordedDay}
              onClick={() => nextRecordedDay && setDay(nextRecordedDay)}
              title={nextRecordedDay ? `下一个有记录的日子：${fmtDayLabel(nextRecordedDay)}` : "已经是今天"}
              aria-label="下一个有记录的日子"
            >
              <Chevron dir="right" />
            </button>
          </nav>
          {day !== todayStr() && (
            <Button variant="ghost" onClick={() => setDay(todayStr())}>
              回到今天
            </Button>
          )}

          {batch || progress || mergeStage ? (
            <span className="dy-ticker" title={ticker || undefined}>
              <span className="dy-ticker-dot" />
              {/* codex 在整段图片分析完、开始产出 JSON 之前不发任何增量，一段十几张图
                  正常也要三五分钟——把预期说清楚，免得看起来像卡死 */}
              <span className="dy-ticker-text">{ticker || "模型正在分析这一段的截图，十几张图通常要三五分钟…"}</span>
            </span>
          ) : (
            <span className="dy-flex" />
          )}

          {batch ? (
            <div className="dy-toolbar-actions">
              <span className="dy-progress-wrap">
                <span
                  className="hm-sub dy-batch-label"
                  title={`${batch.kind === "rebuild" ? "重建" : "补全"} ${batch.dayLabel} · 模型 ${segCtx?.model ?? ""}`}
                >
                  {batch.segTotal === 0
                    ? `${batch.kind === "rebuild" ? "重建" : "补全"}排队中 · ${batch.stage ?? "等自动归纳让出…"}`
                    : `${batch.kind === "rebuild" ? "重建中" : "补全中"} ${batch.dayIndex}/${batch.dayTotal} 天 · ${batch.segDone + 1}/${batch.segTotal} 段${batch.stage ? ` · ${batch.stage}` : ""}`}
                </span>
                <span className="dy-progress">
                  <i
                    className={batch.segTotal === 0 ? "cv-indeterminate" : undefined}
                    style={{
                      width: `${batch.segTotal > 0 ? Math.round(((batch.segDone + 1) / batch.segTotal) * 100) : 100}%`,
                    }}
                  />
                </span>
              </span>
              <Button disabled={batch.cancelling} onClick={() => cancelBatch()}>
                {batch.cancelling ? "停止中…" : "停止"}
              </Button>
            </div>
          ) : progress ? (
            <div className="dy-toolbar-actions">
              <span className="dy-progress-wrap">
                <span className="hm-sub dy-batch-label" title={`模型 ${segCtx?.model ?? ""}`}>
                  归纳中 {progress.done + 1}/{progress.total} 段
                </span>
                <span className="dy-progress">
                  <i style={{ width: `${Math.round(((progress.done + 1) / progress.total) * 100)}%` }} />
                </span>
              </span>
              <Button
                disabled={localCancelling}
                onClick={() => {
                  setLocalCancelling(true);
                  setTicker("正在停止当前请求…");
                  localAbortRef.current?.abort();
                }}
              >
                {localCancelling ? "停止中…" : "停止"}
              </Button>
            </div>
          ) : (
            <div className="dy-toolbar-actions">
              {settings && settings.providers.length > 0 && (
                <Popover open={showSettings} onOpenChange={setShowSettings} side="bottom" align="end" panelRadius={12}>
                  <PopoverTrigger>
                    <button
                      type="button"
                      className="dy-settings-trigger"
                      title={`时间窗 ${windowMinutes} 分钟 · 采样 ${sampleSeconds} 秒${segCtx ? ` · ${segCtx.entry.name}${segCtx.model ? ` / ${segCtx.model}` : ""}` : ""}`}
                    >
                      <AiProviderLogo provider={segCtx?.entry.provider} model={segCtx?.model} size={15} />
                      <span className="dy-settings-model">{segCtx?.model || segCtx?.entry.name || "归纳设置"}</span>
                      <span className="dy-settings-meta">{windowMinutes} 分钟窗</span>
                      <Chevron dir="down" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="dy-settings-popover">
                    <div className="dy-pop-title">归纳设置</div>
                    <div className="dy-pop-row">
                      <div className="dy-pop-label">
                        <strong>时间窗</strong>
                        <span>一天按这个长度切成时间段</span>
                      </div>
                      <NumField
                        className="dy-pop-num"
                        ariaLabel="时间窗（分钟）"
                        min={1}
                        max={60}
                        suffix="分钟"
                        value={windowMinutes}
                        clamp={(raw) => Math.min(60, Math.max(1, Math.round(raw) || 5))}
                        onCommit={(n) => saveDyn({ segmentDurationSec: n * 60 })}
                      />
                    </div>
                    <div className="dy-pop-row">
                      <div className="dy-pop-label">
                        <strong>采样间隔</strong>
                        <span>每隔这么久取一帧给模型看</span>
                      </div>
                      <NumField
                        className="dy-pop-num"
                        ariaLabel="采样间隔（秒）"
                        min={5}
                        max={120}
                        suffix="秒"
                        value={sampleSeconds}
                        clamp={(raw) => Math.min(120, Math.max(5, Math.round(raw) || 20))}
                        onCommit={(n) => saveDyn({ segmentSampleIntervalSec: n })}
                      />
                    </div>
                    <div className="dy-pop-row dy-pop-model">
                      <div className="dy-pop-label">
                        <strong>归纳用的模型</strong>
                        <span>看图写事件卡片的提供商与模型</span>
                      </div>
                      <div className="dy-pop-model-row">
                        <Select
                          className="dy-pop-provider"
                          value={segCtx?.entry.id ?? ""}
                          onChange={(v) => saveCtx({ providerId: v })}
                          options={settings.providers.map((p) => ({ value: p.id, label: p.name }))}
                        />
                        <ModelSelect
                          entry={segCtx?.entry ?? null}
                          value={settings.contexts["segments"]?.model ?? ""}
                          onChange={(m) => saveCtx({ model: m })}
                          placeholder="选择模型"
                        />
                      </div>
                    </div>
                    <p className="dy-pop-hint">改动即时保存，从下一次归纳开始生效；合并相关的参数在「设置」页。</p>
                  </PopoverContent>
                </Popover>
              )}
              {aiReady ? (
                <>
                  <Button variant="primary" title="规划并归纳缺失的时间窗（不动已完成的）" onClick={() => openDialog("backfill")}>
                    补全
                  </Button>
                  <Button title="删除后重新归纳（会重新消耗 AI 调用）" onClick={() => openDialog("rebuild")}>
                    重建
                  </Button>
                </>
              ) : (
                <Button variant="primary" onClick={onGoAi}>
                  配置 AI
                </Button>
              )}
            </div>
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
            知道了
          </button>
        </div>
      )}

      {segments && segments.length === 0 && (
        <div className="hm-empty">
          <p style={{ fontWeight: 500, marginBottom: 6 }}>这一天没有可归纳的记录</p>
          <p className="hm-sub">有截图的日子会被切成 {windowMinutes} 分钟的时间段，AI 把每段看图归纳成一张事件卡片。</p>
          {prevRecordedDay && (
            <Button size="sm" style={{ marginTop: 14 }} onClick={() => setDay(prevRecordedDay)}>
              看最近有记录的一天：{fmtDayLabel(prevRecordedDay)}
            </Button>
          )}
        </div>
      )}

      <div className="dy-list">
        {visibleSegments.map((seg) => (
          <MemoSegmentCard
            key={seg.id}
            seg={seg}
            running={runningId === seg.id}
            streaming={streamText[seg.id]}
            appName={appName}
            icons={icons}
            onOpenFrame={onOpenFrame}
            onRetry={retrySegment}
            onDelete={deleteSegment}
            onForceMerge={forceMerge}
            merging={mergeStage?.id === seg.id ? mergeStage.text : undefined}
            forceDisabled={!!batch || !!progress || !!mergeStage}
          />
        ))}
        {segments && visibleCount < segments.length && (
          <div className="dy-load-more" ref={loadMoreRef}>
            <span>继续滚动加载 · 已显示 {visibleSegments.length} / {segments.length} 个时间段</span>
            <button
              className="link-quiet"
              onClick={() => setVisibleCount((count) => Math.min(segments.length, count + SEGMENT_PAGE_SIZE))}
            >
              立即加载
            </button>
          </div>
        )}
      </div>

      {dialog && (
        <div className="dy-modal-mask" onClick={() => setDialog(null)}>
          <div className="dy-modal" onClick={(e) => e.stopPropagation()}>
            <h3 className="dy-modal-title">{dialog === "rebuild" ? "重建动态" : "补全动态"}</h3>
            <p className="dy-modal-desc">
              {dialog === "rebuild"
                ? "删除所选范围内的全部事件卡片，重新规划并归纳。会重新消耗 AI 调用。"
                : "扫描所选范围，规划并归纳缺失的时间窗；已完成的卡片保持不动。"}
            </p>
            {/* RadioGroupItem 只接字符串 label，装不下这里的 strong+em 两行，
                所以让它只画那个点，富文本仍留在外层 .dy-modal-opt 里。 */}
            <RadioGroup
              className="contents"
              value={scope}
              onValueChange={(next) => setScope(next as typeof scope)}
            >
              <label className={`dy-modal-opt${scope === "day" ? " on" : ""}`} onClick={() => setScope("day")}>
                <RadioGroupItem value="day" />
                <span>
                  <strong>{fmtDayLabel(day)}</strong>
                  <em>{segments ? `${segments.length} 个时间段` : ""}</em>
                </span>
              </label>
              <label className={`dy-modal-opt${scope === "all" ? " on" : ""}`} onClick={() => setScope("all")}>
                <RadioGroupItem value="all" />
                <span>
                  <strong>全部日期</strong>
                  <em>{allDays && allDays.length > 0 ? `共 ${allDays.length} 天` : "…"}</em>
                </span>
              </label>
            </RadioGroup>
            <p className="dy-modal-model">
              使用模型：{segCtx ? `${segCtx.entry.name} · ${segCtx.model || "未选模型"}` : "未配置"}
            </p>
            <div className="dy-modal-actions">
              <Button onClick={() => setDialog(null)}>
                取消
              </Button>
              <Button
                variant={dialog === "rebuild" ? "danger" : "primary"}
                className={dialog === "rebuild" ? "ap-btn-danger" : undefined}
                onClick={() => void startBatch()}
              >
                {dialog === "rebuild" ? "开始重建" : "开始补全"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
