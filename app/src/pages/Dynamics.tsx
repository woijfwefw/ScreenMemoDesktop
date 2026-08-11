/**
 * 动态：AI 把一天的截图按时间窗归纳成可读的事件卡片流。
 *
 * 窗口规划（5 分钟贪心窗 + 20 秒采样）由 Rust 侧幂等完成；
 * 归纳在前端逐窗调用视觉模型（间隔限速），完成一张刷新一张。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FrameRow } from "../types";
import { cancelBatch, clearFailCount, isAutoRunning, listAllDays, runDays, runSegment, withAiLock, type BatchProgress, type SegmentRow, type SegmentStructured } from "../ai/segments";
import { splitMergedParts, tryMergeBackward } from "../ai/merge";
import { isContextConfigured, resolveContext, type AiSettings } from "../ai/provider";
import { ModelSelect } from "./Ai";
import { Select } from "../ui/Select";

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
const fmtDayLabel = (day: string) => {
  if (day === todayStr()) return "今天";
  if (day === shiftDay(todayStr(), -1)) return "昨天";
  const d = new Date(day + "T00:00:00");
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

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
}) {
  const [confirmDel, setConfirmDel] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showOriginals, setShowOriginals] = useState(false);
  const structured = useMemo(() => parseStructured(seg.result?.structuredJson ?? null), [seg.result]);
  // 合并后的正文里，`---` 之后是被合并掉的原始事件摘要——那几段是它们
  // 仅剩的痕迹（原段落已随合并物理删除），必须能展开看到
  const originals = useMemo(
    () => splitMergedParts(structured?.overall_summary ?? seg.result?.outputText ?? "").slice(1),
    [structured, seg.result],
  );
  const appIds = useMemo(() => {
    const seen = new Set<string>();
    seg.samples.forEach((f) => f.appId && seen.add(f.appId));
    return [...seen];
  }, [seg.samples]);
  const done = seg.status === "completed" && !!seg.result?.outputText?.trim();
  // 已完成却没有正文（历史坏数据）：当作失败处理，让用户能重试
  const emptyDone = seg.status === "completed" && !seg.result?.outputText?.trim();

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
        {!running && !merging && done && (
          <button
            className="dy-del dy-mergebtn"
            title={
              seg.mergeAttempted && seg.mergeDecisionReason
                ? `并入上一条事件（跳过判定）\n上次判定：${seg.mergeDecisionReason}`
                : "并入上一条事件（跳过判定，直接生成合并后的总结）"
            }
            onClick={() => onForceMerge(seg)}
          >
            ⌃合并
          </button>
        )}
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
          <button className="dy-thumb" key={f.id} onClick={() => onOpenFrame(f)} title={fmtHm(f.capturedAt)}>
            <img src={convertFileSrc(f.absPath)} loading="lazy" alt="" />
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
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{seg.result!.outputText!}</ReactMarkdown>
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
          </div>
          {showOriginals && (
            <div className="dy-originals">
              {originals.map((text, i) => (
                <div className="dy-original" key={i}>
                  <div className="hm-sub">合并前事件 {i + 1}</div>
                  <div className="ai-md">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {seg.status === "failed" && seg.error && <div className="st-error">{seg.error}</div>}
    </article>
  );
}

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
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const cancelRef = useRef(false);
  // 合并参数在设置页改，这里不展示；但类型必须完整——saveDyn 是整体覆写，
  // 少声明一个字段就会在保存时把它从 config 里删掉
  const [dynSettings, setDynSettings] = useState<{
    segmentDurationSec?: number | null;
    segmentSampleIntervalSec?: number | null;
    mergeEnabled?: boolean | null;
    mergeMaxSpanSec?: number | null;
    mergeMaxGapSec?: number | null;
    mergeMaxImages?: number | null;
  }>({});
  // 弹窗：选择 补全/重建 × 当天/全部
  const [dialog, setDialog] = useState<null | "backfill" | "rebuild">(null);
  const [scope, setScope] = useState<"day" | "all">("day");
  const [allDays, setAllDays] = useState<string[]>([]);
  const [batch, setBatch] = useState<(BatchProgress & { kind: "backfill" | "rebuild" }) | null>(null);
  // 正在归纳的窗口的流式文本（segId → 部分摘要）
  const [streamText, setStreamText] = useState<Record<number, string>>({});
  const [batchError, setBatchError] = useState<string | null>(null);
  // 正在合并的段落与阶段文案（合并会跨两张卡片，单独于归纳进度之外展示）
  const [mergeStage, setMergeStage] = useState<{ id: number; text: string } | null>(null);
  // 工具栏上的实时流水：最近一条流式响应/阶段文案。
  // 批量跑起来后卡片可能滚出视野，用户在工具栏这一行就要能确认「还在动」
  const [ticker, setTicker] = useState("");

  useEffect(() => {
    invoke<typeof dynSettings>("dynamics_settings").then(setDynSettings).catch(() => {});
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
    void reload(day);
  }, [day, reload]);

  useEffect(() => {
    if (!segments) return;
    const ids = new Set<string>();
    segments.forEach((s) => s.samples.forEach((f) => f.appId && ids.add(f.appId)));
    requestIcons([...ids].slice(0, 40));
  }, [segments, requestIcons]);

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
    setBatchError(null);
    const days = scope === "day" ? [day] : allDays;
    // 自动归纳可能正在跑：runDays 内部会等它让出（最多 30 秒），
    // 这里先给一个「排队中」的可见状态，避免点了像没反应
    if (isAutoRunning()) {
      setBatch({
        kind,
        dayLabel: days[0] ?? day,
        dayIndex: 0,
        dayTotal: days.length,
        segDone: 0,
        segTotal: 0,
      });
    }
    try {
      await runDays(days, {
        rebuild: kind === "rebuild",
        appName,
        onProgress: (p) => {
          setBatch({ ...p, kind });
          if (p.segId != null) setRunningId(p.segId);
          // 合并没有 token 流（走的是非流式），阶段文案就是它唯一的活动证据
          if (p.stage) setTicker(p.stage);
        },
        onDelta: (segId, partial) => {
          setStreamText((m) => ({ ...m, [segId]: partial }));
          setTicker(tailOf(partial));
        },
        // 合并会删掉上一张卡片，每段跑完都刷一次，否则屏幕上留着已不存在的卡片
        onSegDone: (d) => {
          if (d === day) void refreshOnly(day);
        },
        onDayDone: (d) => {
          if (d === day) void reload(day);
        },
      });
    } catch (e) {
      setBatchError(String(e instanceof Error ? e.message : e));
    } finally {
      setBatch(null);
      setRunningId(null);
      setStreamText({});
      setTicker("");
      void reload(day);
    }
  }, [dialog, scope, day, allDays, appName, reload, refreshOnly]);

  const aiReady = settings != null && isContextConfigured(settings, "segments");
  const segCtx = settings ? resolveContext(settings, "segments") : null;
  const saveCtx = (patch: Partial<{ providerId: string; model: string }>) => {
    if (!settings) return;
    const cur = settings.contexts["segments"] ?? { providerId: settings.providers[0]?.id ?? "", model: "" };
    const next = { ...cur, ...patch };
    if (patch.providerId && patch.providerId !== cur.providerId) next.model = "";
    const s2 = { ...settings, contexts: { ...settings.contexts, segments: next } };
    setSettings(s2);
    invoke("save_ai_settings", { settings: s2 }).catch(() => {});
  };

  const generate = useCallback(
    async (targets: SegmentRow[]) => {
      if (!settings || !isContextConfigured(settings, "segments") || targets.length === 0) return;
      cancelRef.current = false;
      setProgress({ done: 0, total: targets.length });
      let done = 0;
      // 时间正序逐窗归纳（限速 1s，对齐安卓 ai_min_request_interval 思路）
      for (const seg of [...targets].sort((a, b) => a.startTime - b.startTime)) {
        if (cancelRef.current) break;
        setRunningId(seg.id);
        try {
          await runSegment(
            settings,
            seg,
            appName,
            (partial) => {
              setStreamText((m) => ({ ...m, [seg.id]: partial }));
              setTicker(tailOf(partial));
            },
            undefined,
            // 单卡重试不顺带合并：用户点的是「把这一张修好」，
            // 结果却让旁边一张完好的卡片消失，没人会预期
            { merge: false },
          );
        } catch {
          /* 失败已被 mark_segment_failed 记录，卡片上可重试 */
        }
        done += 1;
        setProgress({ done, total: targets.length });
        const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => null);
        if (rows) setSegments(rows);
        await new Promise((r) => setTimeout(r, 1000));
      }
      setRunningId(null);
      setProgress(null);
      setStreamText({});
      setTicker("");
    },
    [settings, appName, day],
  );

  // 删除单个时间段
  const deleteSegment = useCallback(
    async (seg: SegmentRow) => {
      await invoke("delete_segment", { segmentId: seg.id }).catch(() => {});
      setSegments((rows) => (rows ? rows.filter((r) => r.id !== seg.id) : rows));
    },
    [],
  );

  // 强制合并：跳过硬限制与同一事件判定，直接把本段与上一条并成一条
  const forceMerge = useCallback(
    async (seg: SegmentRow) => {
      if (!settings || !isContextConfigured(settings, "segments")) {
        setBatchError("尚未配置动态归纳的提供商，请先到设置里配置");
        return;
      }
      setBatchError(null);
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
        if (r.kind !== "merged") setBatchError(`未合并：${r.reason}`);
      } catch (e) {
        setBatchError(String(e instanceof Error ? e.message : e));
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
        <div className="hm-dategroup">
          <button className="hm-nav-btn" onClick={() => setDay(shiftDay(day, -1))} aria-label="前一天">
            ‹
          </button>
          <span className="hm-pill">
            <strong>{fmtDayLabel(day)}</strong>
            <span className="hm-sub">{segments ? `${segments.length} 个时间段` : "…"}</span>
          </span>
          <button
            className="hm-nav-btn"
            disabled={day >= todayStr()}
            onClick={() => setDay(shiftDay(day, 1))}
            aria-label="后一天"
          >
            ›
          </button>
          {day !== todayStr() && (
            <button className="hm-pill" onClick={() => setDay(todayStr())}>
              回到今天
            </button>
          )}
        </div>

        {/* 批量跑起来后这三组设置改不了，也没地方放——让位给进度条 */}
        {!batch && !progress && (
          <>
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
          </>
        )}
        {batch || progress || mergeStage ? (
          <span className="dy-ticker" title={ticker || undefined}>
            <span className="dy-ticker-dot" />
            <span className="dy-ticker-text">{ticker || "等待模型响应…"}</span>
          </span>
        ) : (
          <span className="dy-flex" />
        )}
        {batch ? (
          <>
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
            <button className="btn" onClick={() => cancelBatch()}>
              停止
            </button>
          </>
        ) : progress ? (
          <>
            <span className="dy-progress-wrap">
              <span className="hm-sub dy-batch-label" title={`模型 ${segCtx?.model ?? ""}`}>
                归纳中 {progress.done + 1}/{progress.total} 段
              </span>
              <span className="dy-progress">
                <i style={{ width: `${Math.round(((progress.done + 1) / progress.total) * 100)}%` }} />
              </span>
            </span>
            <button className="btn" onClick={() => (cancelRef.current = true)}>
              停止
            </button>
          </>
        ) : aiReady ? (
          <>
            <button className="hm-pill" title="规划并归纳缺失的时间窗（不动已完成的）" onClick={() => openDialog("backfill")}>
              补全
            </button>
            <button className="hm-pill" title="删除后重新归纳（会重新消耗 AI 调用）" onClick={() => openDialog("rebuild")}>
              重建
            </button>
          </>
        ) : (
          <button className="btn" onClick={onGoAi}>
            先去配置 AI 提供商
          </button>
        )}
      </div>

      {batchError && (
        <div className="st-error dy-banner">
          <span>{batchError}</span>
          <button className="link-quiet" onClick={() => setBatchError(null)}>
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
        {(segments ?? []).map((seg) => (
          <SegmentCard
            key={seg.id}
            seg={seg}
            running={runningId === seg.id}
            streaming={streamText[seg.id]}
            appName={appName}
            icons={icons}
            onOpenFrame={onOpenFrame}
            onRetry={(s) => {
              clearFailCount(s.id);
              void generate([s]);
            }}
            onDelete={(s) => void deleteSegment(s)}
            onForceMerge={(s) => void forceMerge(s)}
            merging={mergeStage?.id === seg.id ? mergeStage.text : undefined}
          />
        ))}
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
