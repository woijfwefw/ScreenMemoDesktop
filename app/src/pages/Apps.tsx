/**
 * 应用页：两级结构对齐安卓端首页——
 * 第一级：应用列表（图标 + 统计副标题 + 「已自定义」徽章，按最近截取排序）；
 * 第二级：单应用图库（按天分组网格、滚动加载更多天）+ 齿轮进按应用设置
 * （use_custom 总闸：关闭时下方设置半透明不可点，能看到全局默认长什么样）。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type { FrameRow } from "../types";

type AppStat = { appId: string; count: number; totalSize: number; lastCapturedAt: number };
type DayStat = { day: string; count: number };
export type AppSettings = {
  useCustom: boolean;
  captureIntervalMs?: number | null;
  imageFormat?: string | null;
  useTargetSize?: boolean | null;
  targetSizeKb?: number | null;
};

const fmtSize = (bytes: number) => {
  if (bytes <= 0) return "0 KB";
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(2)} GB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};
const fmtRel = (ms: number) => {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
};
const fmtTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const fmtDayLabel = (day: string) => {
  const d = new Date(day + "T00:00:00");
  const today = new Date();
  const yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "今天";
  if (d.toDateString() === yest.toDateString()) return "昨天";
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

const INTERVALS: [number | null, string][] = [
  [null, "跟随全局"],
  [1000, "1 秒"],
  [2000, "2 秒"],
  [3000, "3 秒"],
  [5000, "5 秒"],
  [10000, "10 秒"],
  [30000, "30 秒"],
  [60000, "60 秒"],
];

/* ---------------- 单应用：某一天的网格（挂载时拉取该天帧） ---------------- */

function DaySection({
  appId,
  day,
  count,
  appName,
  icons,
  onOpenFrame,
}: {
  appId: string;
  day: DayStat["day"];
  count: number;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
}) {
  const [frames, setFrames] = useState<FrameRow[] | null>(null);
  useEffect(() => {
    const start = new Date(day + "T00:00:00").getTime();
    invoke<FrameRow[]>("frames_in_range", { startMs: start, endMs: start + 86400000, appId, limit: 2000 })
      .then((rows) => setFrames(rows.reverse())) // 倒序：一天内新帧在前
      .catch(() => setFrames([]));
  }, [appId, day]);

  return (
    <section>
      <div className="hm-datehead">
        {fmtDayLabel(day)}
        <span className="hm-sub">{count} 帧</span>
      </div>
      <div className="hm-grid">
        {(frames ?? []).map((f) => (
          <div className="hm-card" key={f.id} onClick={() => onOpenFrame(f)} role="button" tabIndex={0}>
            <img src={convertFileSrc(f.absPath)} loading="lazy" alt="" />
            <span className="hm-card-meta">
              <span className="hm-card-app">
                {f.appId && icons[f.appId] && (
                  <img className="hm-card-appicon" src={`data:image/png;base64,${icons[f.appId]}`} alt="" />
                )}
                {appName(f.appId)}
              </span>
              <span>
                {fmtSize(f.fileSize)} · {fmtTime(f.capturedAt)}
              </span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------------- 单应用：按应用设置面板 ---------------- */

function AppSettingsPanel({
  appId,
  value,
  onChange,
  onDeleted,
}: {
  appId: string;
  value: AppSettings;
  onChange: (s: AppSettings) => void;
  onDeleted: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = (patch: Partial<AppSettings>) => {
    const next = { ...value, ...patch };
    onChange(next);
    invoke("save_app_settings", { appId, settings: next }).catch(() => {});
  };
  const disabled = !value.useCustom;

  return (
    <section className="card st-card ap-panel">
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">对这个应用使用自定义设置</div>
          <div className="st-row-desc">
            {value.useCustom ? "已自定义——下方未设置的项仍跟随全局" : "跟随全局设置；打开后可单独定制"}
          </div>
        </div>
        <label className="sw">
          <input type="checkbox" checked={value.useCustom} onChange={(e) => save({ useCustom: e.target.checked })} />
          <i />
        </label>
      </div>

      <div className={`ap-panel-body${disabled ? " off" : ""}`}>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">截屏间隔</div>
            <div className="st-row-desc">该应用在前台时的最小采集间隔</div>
          </div>
          <select
            className="st-select"
            value={value.captureIntervalMs ?? ""}
            onChange={(e) => save({ captureIntervalMs: e.target.value ? Number(e.target.value) : null })}
          >
            {INTERVALS.map(([ms, label]) => (
              <option key={label} value={ms ?? ""}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">目标大小</div>
            <div className="st-row-desc">限制该应用每帧文件大小（自动质量二分，强制 JPEG）</div>
          </div>
          <select
            className="st-select"
            value={value.useTargetSize == null ? "" : value.useTargetSize ? "1" : "0"}
            onChange={(e) =>
              save({ useTargetSize: e.target.value === "" ? null : e.target.value === "1" })
            }
          >
            <option value="">跟随全局</option>
            <option value="1">开启</option>
            <option value="0">关闭</option>
          </select>
        </div>
        {value.useTargetSize === true && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">目标大小（KB）</div>
              <div className="st-row-desc">最低 50 KB</div>
            </div>
            <input
              className="ap-kb"
              type="number"
              min={50}
              defaultValue={value.targetSizeKb ?? 200}
              onBlur={(e) => {
                const kb = Math.max(50, Number(e.target.value) || 200);
                e.target.value = String(kb);
                save({ targetSizeKb: kb });
              }}
            />
          </div>
        )}
      </div>

      <div className="st-row ap-danger">
        <div className="st-row-main">
          <div className="st-row-title">删除该应用的全部截图</div>
          <div className="st-row-desc">不可恢复；不会把应用从记录范围移除</div>
        </div>
        {confirming ? (
          <span style={{ display: "inline-flex", gap: 8 }}>
            <button className="btn" onClick={() => setConfirming(false)}>
              取消
            </button>
            <button
              className="btn ap-btn-danger"
              disabled={deleting}
              onClick={async () => {
                setDeleting(true);
                try {
                  await invoke<number>("delete_app_frames", { appId });
                  onDeleted();
                } finally {
                  setDeleting(false);
                  setConfirming(false);
                }
              }}
            >
              {deleting ? "删除中…" : "确认删除"}
            </button>
          </span>
        ) : (
          <button className="btn ap-btn-danger" onClick={() => setConfirming(true)}>
            删除全部
          </button>
        )}
      </div>
    </section>
  );
}

/* ---------------- 页面入口 ---------------- */

export default function Apps({
  appName,
  icons,
  requestIcons,
  onOpenFrame,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  onOpenFrame: (f: FrameRow) => void;
}) {
  const [stats, setStats] = useState<AppStat[] | null>(null);
  const [settingsMap, setSettingsMap] = useState<Record<string, AppSettings>>({});
  // 排序：对齐安卓首页（点击字段循环 时间/数量/大小，箭头切升降序）
  const [sortKey, setSortKey] = useState<"time" | "count" | "size">("time");
  const [sortDesc, setSortDesc] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [days, setDays] = useState<DayStat[] | null>(null);
  const [visibleDays, setVisibleDays] = useState(5);
  const [showPanel, setShowPanel] = useState(false);

  const reloadStats = useCallback(() => {
    invoke<AppStat[]>("app_stats").then(setStats).catch(() => setStats([]));
    invoke<Record<string, AppSettings>>("list_app_settings").then(setSettingsMap).catch(() => {});
  }, []);
  useEffect(reloadStats, [reloadStats]);

  useEffect(() => {
    if (stats) requestIcons(stats.map((s) => s.appId).filter(Boolean).slice(0, 60));
  }, [stats, requestIcons]);

  // 进入单应用视图时拉日期清单
  useEffect(() => {
    if (!selected) return;
    setDays(null);
    setVisibleDays(5);
    setShowPanel(false);
    invoke<DayStat[]>("app_days", { appId: selected }).then(setDays).catch(() => setDays([]));
  }, [selected]);

  if (selected) {
    const stat = stats?.find((s) => s.appId === selected);
    const settings = settingsMap[selected] ?? { useCustom: false };
    return (
      <div className="ap-page">
        <div className="ap-head">
          <button className="hm-nav-btn" onClick={() => setSelected(null)} aria-label="返回">
            ‹
          </button>
          <span className="hm-appicon ap-head-icon">
            {icons[selected] ? <img src={`data:image/png;base64,${icons[selected]}`} alt="" /> : appName(selected).charAt(0)}
          </span>
          <div className="ap-head-main">
            <div className="ap-head-name">{appName(selected)}</div>
            <div className="hm-sub">
              {stat ? `${stat.count} 帧 · ${fmtSize(stat.totalSize)} · 最近 ${fmtRel(stat.lastCapturedAt)}` : "…"}
              {settings.useCustom && <span className="tag" style={{ marginLeft: 8 }}>已自定义</span>}
            </div>
          </div>
          <button className={`hm-pill${showPanel ? " open" : ""}`} onClick={() => setShowPanel((v) => !v)}>
            截图设置
          </button>
        </div>

        {showPanel && (
          <AppSettingsPanel
            appId={selected}
            value={settings}
            onChange={(s) => setSettingsMap((m) => ({ ...m, [selected]: s }))}
            onDeleted={() => {
              setSelected(null);
              reloadStats();
            }}
          />
        )}

        {days && days.length === 0 && (
          <div className="hm-empty">
            <p style={{ fontWeight: 500 }}>这个应用还没有截图记录</p>
          </div>
        )}
        {(days ?? []).slice(0, visibleDays).map((d) => (
          <DaySection key={d.day} appId={selected} day={d.day} count={d.count} appName={appName} icons={icons} onOpenFrame={onOpenFrame} />
        ))}
        {days && days.length > visibleDays && (
          <div className="hm-more">
            <button className="link-quiet" onClick={() => setVisibleDays((v) => v + 7)}>
              加载更早的 {Math.min(7, days.length - visibleDays)} 天（共 {days.length} 天）
            </button>
          </div>
        )}
      </div>
    );
  }

  const totalFrames = (stats ?? []).reduce((a, s) => a + s.count, 0);
  const totalSize = (stats ?? []).reduce((a, s) => a + s.totalSize, 0);
  const SORT_LABELS = { time: "最近", count: "帧数", size: "大小" } as const;
  const sorted = [...(stats ?? [])].sort((a, b) => {
    const v =
      sortKey === "time"
        ? a.lastCapturedAt - b.lastCapturedAt
        : sortKey === "count"
          ? a.count - b.count
          : a.totalSize - b.totalSize;
    return sortDesc ? -v : v;
  });

  return (
    <div className="ap-page">
      <h1 className="st-title">
        应用
        <span className="hm-sub" style={{ fontWeight: 400, marginLeft: 10 }}>
          {stats ? `${stats.length} 个应用 · ${totalFrames} 帧 · ${fmtSize(totalSize)}` : "…"}
        </span>
        <span style={{ flex: 1 }} />
        <button
          className="hm-pill"
          title="切换排序字段"
          onClick={() =>
            setSortKey((k) => (k === "time" ? "count" : k === "count" ? "size" : "time"))
          }
        >
          按{SORT_LABELS[sortKey]}
        </button>
        <button
          className="hm-nav-btn"
          title={sortDesc ? "降序" : "升序"}
          onClick={() => setSortDesc((v) => !v)}
        >
          {sortDesc ? "↓" : "↑"}
        </button>
      </h1>
      <div className="ap-list">
        {sorted.map((s) => (
          <button className="ap-row" key={s.appId || "unknown"} onClick={() => s.appId && setSelected(s.appId)}>
            <span className="hm-appicon ap-row-icon">
              {s.appId && icons[s.appId] ? (
                <img src={`data:image/png;base64,${icons[s.appId]}`} alt="" />
              ) : (
                appName(s.appId || null).charAt(0)
              )}
              {settingsMap[s.appId]?.useCustom && <i className="ap-badge" title="已自定义" />}
            </span>
            <span className="ap-row-main">
              <span className="ap-row-name">{appName(s.appId || null)}</span>
              <span className="hm-sub">
                {s.count} 帧 · {fmtSize(s.totalSize)} · {fmtRel(s.lastCapturedAt)}
              </span>
            </span>
            <span className="hm-caret">›</span>
          </button>
        ))}
        {stats && stats.length === 0 && (
          <div className="hm-empty">
            <p style={{ fontWeight: 500 }}>还没有任何记录</p>
          </div>
        )}
      </div>
    </div>
  );
}
