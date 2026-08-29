/**
 * 应用页：两级结构对齐安卓端首页——
 * 第一级：应用列表（图标 + 统计副标题 + 「已自定义」徽章，按最近截取排序）；
 * 第二级：单应用图库（按天分组网格、滚动加载更多天）+ 齿轮进按应用设置
 * （use_custom 总闸：关闭时下方设置半透明不可点，能看到全局默认长什么样）。
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { invoke } from "@tauri-apps/api/core";
import type { FrameRow } from "../types";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { NumField } from "../ui/NumField";
import { FrameThumbnail } from "../ui/FrameThumbnail";
import { useIncrementalGrid } from "../hooks";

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

const BUILTIN_EXCLUDED_APP_IDS = new Set([
  "screenmemo-app",
  "com.fqyw.screenmemo.desktop",
  "screenmemodesktop",
  "loginwindow",
  "com.apple.loginwindow",
]);

const isBuiltinExcludedApp = (id: string) => BUILTIN_EXCLUDED_APP_IDS.has(id.toLowerCase());
const isSystemLoginApp = (id: string) =>
  id.toLowerCase() === "loginwindow" || id.toLowerCase() === "com.apple.loginwindow";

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
  const { count: visibleCount, hasMore, sentinelRef } = useIncrementalGrid(
    frames?.length ?? 0,
    `${appId}:${day}`,
    48,
  );

  return (
    <section>
      <div className="hm-datehead">
        {fmtDayLabel(day)}
        <span className="hm-sub">{count} 帧</span>
      </div>
      <div className="hm-grid">
        {(frames ?? []).slice(0, visibleCount).map((f) => (
          <div className="hm-card" key={f.id} onClick={() => onOpenFrame(f)} role="button" tabIndex={0}>
            <FrameThumbnail frame={f} maxDim={480} />
            <span className="hm-card-meta">
              <span className="hm-card-app" title={appName(f.appId)}>
                {f.appId && icons[f.appId] ? (
                  <img className="hm-card-appicon" src={`data:image/png;base64,${icons[f.appId]}`} alt="" />
                ) : (
                  <span className="hm-card-appletter">{appName(f.appId).charAt(0)}</span>
                )}
              </span>
              <span>
                {fmtSize(f.fileSize)} · {fmtTime(f.capturedAt)}
              </span>
            </span>
          </div>
        ))}
      </div>
      {hasMore && (
        <div className="hm-more" ref={sentinelRef}>
          已显示 {visibleCount} / {frames?.length ?? 0} 帧，继续滚动加载…
        </div>
      )}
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
        <Switch checked={value.useCustom} onChange={(next) => save({ useCustom: next })} ariaLabel="按应用自定义" />
      </div>

      <div className={`ap-panel-body${disabled ? " off" : ""}`}>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">截屏间隔</div>
            <div className="st-row-desc">该应用在前台时的最小采集间隔</div>
          </div>
          <Select
            value={String(value.captureIntervalMs ?? "")}
            onChange={(v) => save({ captureIntervalMs: v ? Number(v) : null })}
            options={INTERVALS.map(([ms, label]) => ({ value: ms == null ? "" : String(ms), label }))}
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">目标大小</div>
            <div className="st-row-desc">限制该应用每帧文件大小（自动质量二分，强制 JPEG）</div>
          </div>
          <Select
            value={value.useTargetSize == null ? "" : value.useTargetSize ? "1" : "0"}
            onChange={(v) => save({ useTargetSize: v === "" ? null : v === "1" })}
            options={[
              { value: "", label: "跟随全局" },
              { value: "1", label: "开启" },
              { value: "0", label: "关闭" },
            ]}
          />
        </div>
        {value.useTargetSize === true && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">目标大小（KB）</div>
              <div className="st-row-desc">最低 50 KB</div>
            </div>
            <NumField
              className="ap-kb"
              ariaLabel="目标大小（KB）"
              min={50}
              value={value.targetSizeKb ?? 200}
              clamp={(raw) => Math.max(50, raw || 200)}
              onCommit={(kb) => save({ targetSizeKb: kb })}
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
            <Button onClick={() => setConfirming(false)}>
              取消
            </Button>
            <Button variant="danger"
              className="ap-btn-danger"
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
            </Button>
          </span>
        ) : (
          <Button variant="danger" className="ap-btn-danger" onClick={() => setConfirming(true)}>
            删除全部
          </Button>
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
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [updatingCaptureApp, setUpdatingCaptureApp] = useState<string | null>(null);
  const [confirmDeleteApp, setConfirmDeleteApp] = useState<string | null>(null);
  const [deletingApp, setDeletingApp] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const reloadStats = useCallback(() => {
    invoke<AppStat[]>("app_stats").then(setStats).catch(() => setStats([]));
    invoke<Record<string, AppSettings>>("list_app_settings").then(setSettingsMap).catch(() => {});
    invoke<string[]>("load_capture_rules")
      .then((list) => setExcluded(new Set(list)))
      .catch(() => {});
  }, []);
  useEffect(reloadStats, [reloadStats]);

  const toggleCapture = async (appId: string) => {
    if (!appId || isBuiltinExcludedApp(appId) || updatingCaptureApp) return;
    const wasExcluded = excluded.has(appId);
    const next = new Set(excluded);
    wasExcluded ? next.delete(appId) : next.add(appId);
    setExcluded(next);
    setUpdatingCaptureApp(appId);
    setActionError(null);
    try {
      await invoke("save_capture_rules", { excluded: [...next] });
    } catch (error) {
      setExcluded((current) => {
        const rollback = new Set(current);
        wasExcluded ? rollback.add(appId) : rollback.delete(appId);
        return rollback;
      });
      setActionError(`截屏范围更新失败：${String(error)}`);
    } finally {
      setUpdatingCaptureApp(null);
    }
  };

  const deleteScreenshots = async (appId: string) => {
    if (!appId || deletingApp) return;
    setDeletingApp(appId);
    setActionError(null);
    try {
      await invoke<number>("delete_app_frames", { appId });
      setStats((current) => current?.filter((item) => item.appId !== appId) ?? current);
      setConfirmDeleteApp(null);
      reloadStats();
    } catch (error) {
      setActionError(`截图删除失败：${String(error)}`);
    } finally {
      setDeletingApp(null);
    }
  };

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
          <Button size="icon" variant="ghost" className="hm-nav-btn" onClick={() => setSelected(null)} aria-label="返回">
            ‹
          </Button>
          <span className="hm-appicon ap-head-icon">
            {icons[selected] ? <img src={`data:image/png;base64,${icons[selected]}`} alt="" /> : appName(selected).charAt(0)}
          </span>
          <div className="ap-head-main">
            <div className="ap-head-name">
              {appName(selected)}
              {isSystemLoginApp(selected) && (
                <span className="tag ap-system-excluded" title="系统登录窗口已默认排除；这里保留的是此前的历史记录">
                  已排除
                </span>
              )}
            </div>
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
      <div className="ap-list-head">
        <h1 className="st-title" style={{ margin: 0 }}>
          应用
        </h1>
        <span className="hm-sub">
          {stats ? `${stats.length} 个应用 · ${totalFrames} 帧 · ${fmtSize(totalSize)}` : "…"}
        </span>
        <span style={{ flex: 1 }} />
        <Select
          value={sortKey}
          onChange={(v) => setSortKey(v as typeof sortKey)}
          options={[
            { value: "time", label: "按最近" },
            { value: "count", label: "按帧数" },
            { value: "size", label: "按大小" },
          ]}
        />
        <Button size="icon" variant="ghost" className="hm-nav-btn" title={sortDesc ? "降序" : "升序"} onClick={() => setSortDesc((v) => !v)}>
          {sortDesc ? "↓" : "↑"}
        </Button>
      </div>
      {actionError && (
        <div className="st-error ap-action-error" role="status">
          {actionError}
        </div>
      )}
      <div className="ap-list">
        {sorted.map((s) => {
          const builtInExcluded = isBuiltinExcludedApp(s.appId);
          const captureCancelled = builtInExcluded || excluded.has(s.appId);
          const confirmingDelete = confirmDeleteApp === s.appId;
          const deleting = deletingApp === s.appId;
          return (
            <div
              className={`ap-row${confirmingDelete ? " confirming" : ""}`}
              key={s.appId || "unknown"}
            >
              <button
                className="ap-row-open"
                type="button"
                onClick={() => s.appId && setSelected(s.appId)}
                disabled={!s.appId}
                aria-label={`打开 ${appName(s.appId || null)} 的截图`}
              >
                <span className="hm-appicon ap-row-icon">
                  {s.appId && icons[s.appId] ? (
                    <img src={`data:image/png;base64,${icons[s.appId]}`} alt="" />
                  ) : (
                    appName(s.appId || null).charAt(0)
                  )}
                  {settingsMap[s.appId]?.useCustom && <i className="ap-badge" title="已自定义" />}
                </span>
                <span className="ap-row-main">
                  <span className="ap-row-name">
                    {appName(s.appId || null)}
                    {isSystemLoginApp(s.appId) ? (
                      <span className="tag ap-system-excluded" title="系统登录窗口已默认排除；这里保留的是此前的历史记录">
                        已排除
                      </span>
                    ) : captureCancelled ? (
                      <span className="tag ap-capture-cancelled">已取消截屏</span>
                    ) : null}
                  </span>
                  <span className="hm-sub">
                    {s.count} 帧 · {fmtSize(s.totalSize)} · {fmtRel(s.lastCapturedAt)}
                  </span>
                </span>
                <span className="hm-caret">›</span>
              </button>

              <div className="ap-row-actions" aria-label={`${appName(s.appId || null)} 的操作`}>
                {confirmingDelete ? (
                  <>
                    <span className="ap-row-confirm-label">删除全部截图？</span>
                    <Button size="sm"
                      className="ap-row-action"
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmDeleteApp(null)}
                    >
                      取消
                    </Button>
                    <Button variant="danger" size="sm"
                      className="ap-row-action"
                      type="button"
                      disabled={deleting}
                      onClick={() => void deleteScreenshots(s.appId)}
                    >
                      {deleting ? "删除中…" : "确认删除"}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button size="sm"
                      className="ap-row-action"
                      type="button"
                      disabled={!s.appId || builtInExcluded || updatingCaptureApp !== null}
                      title={builtInExcluded ? "该应用由系统规则默认排除" : undefined}
                      onClick={() => void toggleCapture(s.appId)}
                    >
                      {updatingCaptureApp === s.appId
                        ? "保存中…"
                        : builtInExcluded
                          ? "已取消截屏"
                          : captureCancelled
                            ? "恢复截屏"
                            : "取消截屏"}
                    </Button>
                    <Button size="sm"
                      className="ap-row-action ap-row-delete"
                      type="button"
                      disabled={!s.appId || deletingApp !== null}
                      onClick={() => {
                        setActionError(null);
                        setConfirmDeleteApp(s.appId);
                      }}
                    >
                      删除截图
                    </Button>
                  </>
                )}
              </div>
            </div>
          );
        })}
        {stats && stats.length === 0 && (
          <div className="hm-empty">
            <p style={{ fontWeight: 500 }}>还没有任何记录</p>
          </div>
        )}
      </div>
    </div>
  );
}
