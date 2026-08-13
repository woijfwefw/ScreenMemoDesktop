/**
 * 存储可视化（对齐安卓端存储分析的桌面简化版）：
 * 按应用占用条形图 + 最近 30 天每日新增柱状图。纯 CSS 渲染，无图表库。
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { fmtSize } from "../format";

type AppStat = { appId: string; count: number; totalSize: number; lastCapturedAt: number };
type DaySize = { day: string; count: number; bytes: number };

export default function StorageViz({
  appName,
  icons,
  requestIcons,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
}) {
  const [apps, setApps] = useState<AppStat[] | null>(null);
  const [days, setDays] = useState<DaySize[] | null>(null);

  useEffect(() => {
    const load = () => {
      invoke<AppStat[]>("app_stats").then(setApps).catch(() => setApps([]));
      invoke<DaySize[]>("storage_stats").then(setDays).catch(() => setDays([]));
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
    </>
  );
}
