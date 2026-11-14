import { useMemo } from "react";
import { Star } from "lucide-react";
import type { FrameRow } from "../types";
import { useIncrementalGrid } from "../hooks";
import { FrameCard } from "../timeline/FrameCard";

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
      // 与时间线的空状态同一套样式（timeline/page.css 的 .tp-empty）
      <div className="tp-empty">
        <Star aria-hidden />
        <b>还没有收藏</b>
        <span>
          在时间线里把鼠标移到某一帧上点右上角的星标，或在查看器里收藏并写备注。
          <br />
          备注会进入全文检索——给重要画面留一句话，以后搜得到。
        </span>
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
              // 第二行显示备注：收藏的意义多半就在那句备注里
              <FrameCard
                key={f.id}
                frame={f}
                appName={appName}
                icon={f.appId ? icons[f.appId] : undefined}
                onOpen={onOpen}
                onToggleStar={onUnstar}
                showNote
              />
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
