/**
 * 动态：AI 把一天的截图按时间窗归纳成可读的事件卡片流。
 *
 * 窗口规划（5 分钟贪心窗 + 20 秒采样）由 Rust 侧幂等完成；
 * 归纳在前端逐窗调用视觉模型（间隔限速），完成一张刷新一张。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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


/** 数字输入框（自由输入，失焦/回车时按范围夹紧并提交） */
function NumInput({
  value,
  unit,
  min,
  max,
  onCommit,
}: {
  value: number;
  unit: string;
  min: number;
  max: number;
  onCommit: (n: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n)) return setText(String(value));
    const clamped = Math.min(max, Math.max(min, n));
    setText(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <span className="dy-numcombo">
      <input
        className="dy-numinput"
        value={text}
        inputMode="numeric"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        title={`${min}–${max} ${unit}`}
      />
      <span className="dy-unit">{unit}</span>
    </span>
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
            <span className="ai-tool-spin" /> {merging}
          </span>
        )}
        {running && !merging && (
          <span className="dy-status run">
            <span className="ai-tool-spin" /> 归纳中…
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
            <button
              className="btn dy-force-merge"
              onClick={() => {
                if (window.confirm(`当前判断原因：${mergeReason}\n\n仍要跳过判断并与上一条事件强制合并吗？`)) {
                  onForceMerge(seg);
                }
              }}
            >
              强制合并
            </button>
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
  const [allDays, setAllDays] = useState<string[]>([]);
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
    const days = scope === "day" ? [day] : allDays;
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
          <div className="dy-daynav">
            <button
              className="btn btn-sm dy-icon-btn"
              disabled={!segments || segments.length === 0}
              onClick={() => setDay(shiftDay(day, -1))}
              aria-label="前一天"
            >
              ‹
            </button>
            <div className="dy-day-info" title={dayUsageTitle}>
              <strong>{fmtDayLabel(day)}</strong>
              <span>{compactDaySummary}</span>
            </div>
            <button
              className="btn btn-sm dy-icon-btn"
              disabled={day >= todayStr()}
              onClick={() => setDay(shiftDay(day, 1))}
              aria-label="后一天"
            >
              ›
            </button>
            {day !== todayStr() && (
              <button className="btn btn-sm" onClick={() => setDay(todayStr())}>
                回到今天
              </button>
            )}
          </div>

          {batch || progress || mergeStage ? (
            <span className="dy-ticker" title={ticker || undefined}>
              <span className="dy-ticker-dot" />
              <span className="dy-ticker-text">{ticker || "等待模型响应…"}</span>
            </span>
          ) : (
            <span className="dy-flex" />
          )}

          {!batch && !progress && (
            <div className="dy-toolbar-controls" aria-label="归纳设置">
              <div className="dy-setting">
                <span className="dy-setting-label">时间窗</span>
                <NumInput
                  value={Math.round((dynSettings.segmentDurationSec ?? 300) / 60)}
                  unit="分钟"
                  min={1}
                  max={60}
                  onCommit={(n) => saveDyn({ segmentDurationSec: n * 60 })}
                />
              </div>
              <div className="dy-setting">
                <span className="dy-setting-label">采样</span>
                <NumInput
                  value={dynSettings.segmentSampleIntervalSec ?? 20}
                  unit="秒"
                  min={5}
                  max={120}
                  onCommit={(n) => saveDyn({ segmentSampleIntervalSec: n })}
                />
              </div>
              {settings && settings.providers.length > 0 && (
                <div className="dy-setting dy-ctx">
                  <span className="dy-setting-label">归纳用</span>
                  <Select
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
              )}
            </div>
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
              <button className="btn btn-sm" disabled={batch.cancelling} onClick={() => cancelBatch()}>
                {batch.cancelling ? "停止中…" : "停止"}
              </button>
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
              <button
                className="btn btn-sm"
                disabled={localCancelling}
                onClick={() => {
                  setLocalCancelling(true);
                  setTicker("正在停止当前请求…");
                  localAbortRef.current?.abort();
                }}
              >
                {localCancelling ? "停止中…" : "停止"}
              </button>
            </div>
          ) : (
            <div className="dy-toolbar-actions">
              {aiReady ? (
                <>
                  <button className="btn btn-sm btn-primary" title="规划并归纳缺失的时间窗（不动已完成的）" onClick={() => openDialog("backfill")}>
                    补全
                  </button>
                  <button className="btn btn-sm" title="删除后重新归纳（会重新消耗 AI 调用）" onClick={() => openDialog("rebuild")}>
                    重建
                  </button>
                </>
              ) : (
                <button className="btn btn-sm" onClick={onGoAi}>
                  配置 AI
                </button>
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
          <p className="hm-sub">有截图的日子会被切成 5 分钟的时间段，AI 把每段看图归纳成一张事件卡片。</p>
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
            <label className={`dy-modal-opt${scope === "day" ? " on" : ""}`}>
              <input type="radio" name="dy-scope" checked={scope === "day"} onChange={() => setScope("day")} />
              <span>
                <strong>{fmtDayLabel(day)}</strong>
                <em>{segments ? `${segments.length} 个时间段` : ""}</em>
              </span>
            </label>
            <label className={`dy-modal-opt${scope === "all" ? " on" : ""}`}>
              <input type="radio" name="dy-scope" checked={scope === "all"} onChange={() => setScope("all")} />
              <span>
                <strong>全部日期</strong>
                <em>{allDays.length > 0 ? `共 ${allDays.length} 天` : "…"}</em>
              </span>
            </label>
            <p className="dy-modal-model">
              使用模型：{segCtx ? `${segCtx.entry.name} · ${segCtx.model || "未选模型"}` : "未配置"}
            </p>
            <div className="dy-modal-actions">
              <button className="btn" onClick={() => setDialog(null)}>
                取消
              </button>
              <button
                className={dialog === "rebuild" ? "btn ap-btn-danger" : "btn btn-primary"}
                onClick={() => void startBatch()}
              >
                {dialog === "rebuild" ? "开始重建" : "开始补全"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
