import { useMemo } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { FrameRow } from "../types";
import { useIncrementalGrid } from "../hooks";
import { fmtSize } from "../format";

const fmtTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

const fmtDate = (ms: number) => {
  const d = new Date(ms);
  const today = new Date();
  const yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "今天";
  if (d.toDateString() === yest.toDateString()) return "昨天";
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

export default function Favorites({
  frames,
  appName,
  icons,
  onOpen,
  onUnstar,
}: {
  frames: FrameRow[] | null;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpen: (f: FrameRow) => void;
  onUnstar: (f: FrameRow) => void;
}) {
  const total = frames?.length ?? 0;
  const { count, hasMore, sentinelRef } = useIncrementalGrid(total, frames);

  // 按自然日分组（只分组当前已渲染的窗口）
  const groups = useMemo(() => {
    const m = new Map<string, FrameRow[]>();
    (frames ?? []).slice(0, count).forEach((f) => {
      const k = fmtDate(f.capturedAt);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(f);
    });
    return [...m.entries()];
  }, [frames, count]);

  if (frames && frames.length === 0) {
    return (
      <div className="hm-empty">
        <p style={{ fontWeight: 500, marginBottom: 6 }}>还没有收藏</p>
        <p className="hm-sub">
          在时间线里把鼠标移到某一帧上点 ☆，或在查看器里收藏并写备注。
          <br />
          备注会进入全文检索——给重要画面留一句话，以后搜得到。
        </p>
      </div>
    );
  }

  return (
    <>
      {groups.map(([label, list]) => (
        <section key={label}>
          <div className="hm-datehead">
            {label}
            <span className="hm-sub">{list.length} 帧</span>
          </div>
          <div className="hm-grid">
            {list.map((f) => (
              <div className="hm-card fav-card" key={f.id} onClick={() => onOpen(f)} role="button" tabIndex={0}>
                <img src={convertFileSrc(f.absPath)} loading="lazy" alt="" />
                <button
                  className="hm-star on"
                  title="取消收藏"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnstar(f);
                  }}
                >
                  ★
                </button>
                {f.note && <span className="fav-note">{f.note}</span>}
                <span className="hm-card-meta">
                  <span className="hm-card-app" title={appName(f.appId)}>
                    {f.appId && icons[f.appId] ? (
                      <img className="hm-card-appicon" src={`data:image/png;base64,${icons[f.appId]}`} alt="" />
                    ) : (
                      <span className="hm-card-appletter">{appName(f.appId).charAt(0)}</span>
                    )}
                  </span>
                  <span>{fmtSize(f.fileSize)} · {fmtTime(f.capturedAt)}</span>
                </span>
              </div>
            ))}
          </div>
        </section>
      ))}
      {hasMore && (
        <div className="hm-more" ref={sentinelRef}>
          已显示 {count} / {total} 帧，继续滚动加载…
        </div>
      )}
    </>
  );
}
