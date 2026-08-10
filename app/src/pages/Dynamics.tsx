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
import { backfillAllDays, isAutoRunning, runSegment, type SegmentRow, type SegmentStructured } from "../ai/segments";
import { isConfigured, type AiSettings } from "../ai/provider";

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

function parseStructured(json: string | null): SegmentStructured | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as SegmentStructured;
  } catch {
    return null;
  }
}

function SegmentCard({
  seg,
  running,
  appName,
  onOpenFrame,
  onRetry,
}: {
  seg: SegmentRow;
  running: boolean;
  appName: (id: string | null) => string;
  onOpenFrame: (f: FrameRow) => void;
  onRetry: (seg: SegmentRow) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const structured = useMemo(() => parseStructured(seg.result?.structuredJson ?? null), [seg.result]);
  const apps = useMemo(() => {
    const seen = new Set<string>();
    seg.samples.forEach((f) => f.appId && seen.add(appName(f.appId)));
    return [...seen];
  }, [seg.samples, appName]);
  const done = seg.status === "completed" && seg.result?.outputText;

  return (
    <article className={`dy-card${done ? "" : " dy-card-pending"}`}>
      <header className="dy-head">
        <span className="dy-time">
          {fmtHm(seg.startTime)} – {fmtHm(seg.endTime)}
        </span>
        <span className="dy-apps">{apps.join(" · ")}</span>
        <span className="dy-flex" />
        {running && (
          <span className="dy-status run">
            <span className="ai-tool-spin" /> 归纳中…
          </span>
        )}
        {!running && seg.status === "pending" && <span className="dy-status">待归纳</span>}
        {!running && seg.status === "failed" && (
          <span className="dy-status fail" title={seg.error ?? undefined}>
            失败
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
        {seg.samples.length > 10 && <span className="dy-thumb-more">+{seg.samples.length - 10}</span>}
      </div>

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
          <button className="link-quiet dy-toggle" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起" : "展开全部"}
          </button>
        </>
      )}
      {seg.status === "failed" && seg.error && <div className="st-error">{seg.error}</div>}
    </article>
  );
}

export default function Dynamics({
  appName,
  onOpenFrame,
  onGoAi,
}: {
  appName: (id: string | null) => string;
  onOpenFrame: (f: FrameRow) => void;
  onGoAi: () => void;
}) {
  const [day, setDay] = useState(todayStr());
  const [segments, setSegments] = useState<SegmentRow[] | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const cancelRef = useRef(false);
  const [dynSettings, setDynSettings] = useState<{
    segmentDurationSec?: number | null;
    segmentSampleIntervalSec?: number | null;
  }>({});
  const [autoOn, setAutoOn] = useState(() => localStorage.getItem("sm_dyn_auto") !== "0");
  const [backfilling, setBackfilling] = useState<string | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);

  // generate 定义在下方，经 ref 引用避免声明顺序问题
  const generateRef = useRef<((targets: SegmentRow[]) => Promise<void>) | null>(null);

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

  useEffect(() => {
    setSegments(null);
    void reload(day);
  }, [day, reload]);

  // 补全全部：逐天规划+归纳缺失窗口（对齐安卓 backfill）
  const backfill = useCallback(async () => {
    if (isAutoRunning()) return;
    setBackfilling("准备中…");
    try {
      await backfillAllDays(appName, (label) => setBackfilling(label));
      await reload(day);
    } finally {
      setBackfilling(null);
    }
  }, [appName, day, reload]);

  // 重建当天：删除该天窗口与结果 → 重新规划 → 重新归纳（对齐安卓 rebuild）
  const rebuildDay = useCallback(async () => {
    setConfirmRebuild(false);
    await invoke("reset_day_segments", { day }).catch(() => {});
    const rows = await reload(day);
    const pending = rows.filter((s) => s.status === "pending");
    if (pending.length > 0) await generateRef.current?.(pending);
  }, [day, reload]);

  const aiReady = settings != null && isConfigured(settings);
  const pending = useMemo(
    () => (segments ?? []).filter((s) => s.status === "pending" || s.status === "failed"),
    [segments],
  );

  const generate = useCallback(
    async (targets: SegmentRow[]) => {
      if (!settings || !isConfigured(settings) || targets.length === 0) return;
      cancelRef.current = false;
      setProgress({ done: 0, total: targets.length });
      let done = 0;
      // 时间正序逐窗归纳（限速 1s，对齐安卓 ai_min_request_interval 思路）
      for (const seg of [...targets].sort((a, b) => a.startTime - b.startTime)) {
        if (cancelRef.current) break;
        setRunningId(seg.id);
        try {
          await runSegment(settings, seg, appName);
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
    },
    [settings, appName, day],
  );
  generateRef.current = generate;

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

        <div className="dy-setting">
          <span className="dy-setting-label">自动归纳</span>
          <label className="sw sw-sm">
            <input
              type="checkbox"
              checked={autoOn}
              onChange={(e) => {
                setAutoOn(e.target.checked);
                localStorage.setItem("sm_dyn_auto", e.target.checked ? "1" : "0");
              }}
            />
            <i />
          </label>
        </div>
        <div className="dy-setting">
          <span className="dy-setting-label">时间窗</span>
          <select
            className="st-select"
            value={dynSettings.segmentDurationSec ?? 300}
            onChange={(e) => saveDyn({ segmentDurationSec: Number(e.target.value) })}
          >
            <option value={180}>3 分钟</option>
            <option value={300}>5 分钟</option>
            <option value={600}>10 分钟</option>
          </select>
        </div>
        <div className="dy-setting">
          <span className="dy-setting-label">采样</span>
          <select
            className="st-select"
            value={dynSettings.segmentSampleIntervalSec ?? 20}
            onChange={(e) => saveDyn({ segmentSampleIntervalSec: Number(e.target.value) })}
          >
            <option value={10}>10 秒</option>
            <option value={20}>20 秒</option>
            <option value={30}>30 秒</option>
          </select>
        </div>
        <span className="dy-flex" />
        {aiReady && !progress && (
          <>
            <button
              className="hm-pill"
              disabled={backfilling != null}
              title="扫描所有日期，规划并归纳缺失的时间窗"
              onClick={() => void backfill()}
            >
              {backfilling ? `补全中 ${backfilling}` : "补全全部"}
            </button>
            {confirmRebuild ? (
              <span style={{ display: "inline-flex", gap: 6 }}>
                <button className="hm-pill" onClick={() => setConfirmRebuild(false)}>
                  取消
                </button>
                <button className="btn ap-btn-danger" onClick={() => void rebuildDay()}>
                  确认重建
                </button>
              </span>
            ) : (
              <button
                className="hm-pill"
                title="删除这一天的全部事件卡片并重新归纳（会重新消耗 AI 调用）"
                onClick={() => setConfirmRebuild(true)}
              >
                重建{fmtDayLabel(day)}
              </button>
            )}
          </>
        )}
        {progress ? (
          <>
            <span className="hm-sub">
              归纳中 {progress.done}/{progress.total}
            </span>
            <button className="btn" onClick={() => (cancelRef.current = true)}>
              停止
            </button>
          </>
        ) : aiReady ? (
          <button className="btn btn-primary" disabled={pending.length === 0} onClick={() => void generate(pending)}>
            {pending.length > 0 ? `生成动态（${pending.length} 个待归纳）` : "已全部归纳"}
          </button>
        ) : (
          <button className="btn" onClick={onGoAi}>
            先去配置 AI 提供商
          </button>
        )}
      </div>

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
            appName={appName}
            onOpenFrame={onOpenFrame}
            onRetry={(s) => void generate([s])}
          />
        ))}
      </div>
    </div>
  );
}
