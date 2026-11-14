/**
 * 存储可视化（对齐安卓端存储分析的桌面简化版）：
 * 按应用占用条形图 + 最近 30 天每日新增柱状图。纯 CSS 渲染，无图表库。
 * 浏览器扩展记过网页时再加一行「网页记录 · N 条」（browser_events_stats；旧数据进程没有这个命令就不显示）。
 */
import { useEffect, useState } from "react";
import { invoke } from "../platform";
import { fmtSize } from "../format";
import { tf, useT } from "../i18n";
import { Button } from "../ui/Button";

type AppStat = { appId: string; count: number; totalSize: number; lastCapturedAt: number };
type DaySize = { day: string; count: number; bytes: number };
type WebStats = { count: number; earliest: number | null; latest: number | null };

export default function StorageViz({
  appName,
  icons,
  requestIcons,
  onOpenBrowserSettings,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  /** 「管理」按钮：跳到 设置 › 浏览器 › 浏览器记录（App 传了才显示） */
  onOpenBrowserSettings?: () => void;
}) {
  const t = useT();
  const [apps, setApps] = useState<AppStat[] | null>(null);
  const [days, setDays] = useState<DaySize[] | null>(null);
  const [web, setWeb] = useState<WebStats | null>(null);

  useEffect(() => {
    const load = () => {
      invoke<AppStat[]>("app_stats").then(setApps).catch(() => setApps([]));
      invoke<DaySize[]>("storage_stats").then(setDays).catch(() => setDays([]));
      invoke<WebStats>("browser_events_stats")
        .then((value) => setWeb(value && typeof value.count === "number" ? value : null))
        .catch(() => setWeb(null));
    };
    load();
    window.addEventListener("sm-storage-updated", load);
    return () => window.removeEventListener("sm-storage-updated", load);
  }, []);
  useEffect(() => {
    if (apps) requestIcons(apps.slice(0, 12).map((a) => a.appId).filter(Boolean));
  }, [apps, requestIcons]);

  const topApps = [...(apps ?? [])].sort((a, b) => b.totalSize - a.totalSize).slice(0, 12);
  const maxAppSize = Math.max(1, ...topApps.map((a) => a.totalSize));
  const dayList = [...(days ?? [])].reverse(); // 旧 → 新
  const maxDayBytes = Math.max(1, ...dayList.map((d) => d.bytes));

  return (
    <>
      <section className="card st-card">
        <div className="st-card-head">按应用占用</div>
        <div className="sv-bars">
          {topApps.map((a) => (
            <div className="sv-bar-row" key={a.appId || "unknown"}>
              <span className="hm-appicon">
                {a.appId && icons[a.appId] ? (
                  <img src={`data:image/png;base64,${icons[a.appId]}`} alt="" />
                ) : (
                  appName(a.appId || null).charAt(0)
                )}
              </span>
              <span className="sv-bar-name">{appName(a.appId || null)}</span>
              <span className="sv-bar-track">
                <i style={{ width: `${(a.totalSize / maxAppSize) * 100}%` }} />
              </span>
              <span className="sv-bar-val">{fmtSize(a.totalSize)}</span>
            </div>
          ))}
          {apps && apps.length === 0 && <p className="hm-sub">还没有记录</p>}
        </div>
      </section>

      <section className="card st-card">
        <div className="st-card-head">每日新增（最近 30 天）</div>
        <div className="sv-days">
          {dayList.map((d) => (
            <div
              className="sv-day"
              key={d.day}
              title={`${d.day} · ${d.count} 帧 · ${fmtSize(d.bytes)}`}
            >
              <i style={{ height: `${Math.max(4, (d.bytes / maxDayBytes) * 100)}%` }} />
              <span className="sv-day-label">{Number(d.day.slice(8))}</span>
            </div>
          ))}
          {days && days.length === 0 && <p className="hm-sub">还没有记录</p>}
        </div>
      </section>

      {web && web.count > 0 && (
        <section className="card st-card">
          <div className="st-card-head">{t("浏览器")}</div>
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">{t("网页记录")}</div>
              <div className="st-row-desc">{t("浏览器扩展记下的网址和标题，只占很少空间；在 设置 › 浏览器 里可以清除")}</div>
            </div>
            <span className="st-row-value">{tf("{n} 条", { n: web.count.toLocaleString() })}</span>
            {onOpenBrowserSettings && (
              <Button size="sm" onClick={onOpenBrowserSettings}>
                {t("管理")}
              </Button>
            )}
          </div>
        </section>
      )}
    </>
  );
}
