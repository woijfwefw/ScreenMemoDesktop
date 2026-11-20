import { useEffect, useState } from "react";
import { invoke } from "../platform";
import { getDynamicsRuntime, subscribeDynamicsRuntime } from "../ai/dynamicsRuntime";
import type { SegmentRow } from "../ai/segments";
import { toDaySegment, type DaySegment } from "./segmentsView";

/** 后台自动归纳每 3 分钟跑一轮且不发通知，靠这个轮询跟上；批量补全/重建会直接 bump revision */
const REFRESH_MS = 60_000;
const EMPTY: DaySegment[] = [];

const sameSegments = (a: DaySegment[], b: DaySegment[]) =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return (
      x.id === y.id &&
      x.startTime === y.startTime &&
      x.endTime === y.endTime &&
      x.title === y.title &&
      x.summary === y.summary &&
      x.appIds.join("\u0000") === y.appIds.join("\u0000")
    );
  });

/**
 * 某一天已完成的动态（标题 + 摘要），最新在前。只读：不做规划（plan_segments 归动态页 /
 * 自动归纳管），失败与待归纳的段不出现。
 *
 * 刷新时机：段落数据变了（动态 store 的 revision——流式文本的每个增量也会通知，所以只看
 * revision）、存储变更（sm-storage-updated：清理 / 导入 / 历史维护）、以及每 60 秒一次。
 * 内容没变时返回同一个数组引用，右栏不会白白重渲染。
 */
export function useDaySegments(day: string): DaySegment[] {
  const [state, setState] = useState<{ day: string; segs: DaySegment[] }>({ day, segs: EMPTY });

  useEffect(() => {
    let alive = true;
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      invoke<SegmentRow[]>("day_segments", { day })
        .then((rows) => {
          // 切天 / 卸载后迟到的响应、以及被更新的一次请求超车的响应都丢掉
          if (!alive || mine !== seq) return;
          const segs = (rows ?? [])
            .map(toDaySegment)
            .filter((s): s is DaySegment => s !== null)
            .sort((a, b) => b.startTime - a.startTime || b.id - a.id);
          setState((prev) => (prev.day === day && sameSegments(prev.segs, segs) ? prev : { day, segs }));
        })
        .catch(() => {
          /* 后端暂时不可用：保留上一次的结果，下一轮再试 */
        });
    };
    load();

    let revision = getDynamicsRuntime().revision;
    const unsubscribe = subscribeDynamicsRuntime(() => {
      const rt = getDynamicsRuntime();
      if (rt.revision === revision) return;
      revision = rt.revision;
      load();
    });
    const onStorage = () => load();
    window.addEventListener("sm-storage-updated", onStorage);
    const timer = setInterval(() => {
      // 窗口最小化 / 藏到托盘时不必刷；回来后下一轮自然补上
      if (typeof document !== "undefined" && document.hidden) return;
      load();
    }, REFRESH_MS);

    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener("sm-storage-updated", onStorage);
      clearInterval(timer);
    };
  }, [day]);

  // 切天的那一帧还没拿到新数据：不要把前一天的动态显示在新日期下
  return state.day === day ? state.segs : EMPTY;
}
