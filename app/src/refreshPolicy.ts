/* App 层的定时刷新规则（从 App.tsx 抽出来的纯逻辑，方便单测） */

/** startVisiblePolling 只用到 document 的这几样（测试里换成假的） */
export type VisibilitySource = {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * 只在页面可见时轮询：先立刻跑一次 load（拿到初值），之后每 intervalMs 跑一次；
 * 窗口隐藏 / 最小化（document.hidden）时停掉定时器，变回可见时立刻跑一次再接着轮询。
 * 返回停止函数（useEffect 的清理）。
 */
export function startVisiblePolling(
  load: () => void,
  intervalMs: number,
  source: VisibilitySource = document,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const resume = () => {
    if (timer === undefined) timer = setInterval(load, intervalMs);
  };
  const pause = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (source.hidden) {
      pause();
    } else if (timer === undefined) {
      load();
      resume();
    }
  };
  load();
  if (!source.hidden) resume();
  source.addEventListener("visibilitychange", onVisibility);
  return () => {
    pause();
    source.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * 时间线按天拉帧要跟着哪个「今天的帧数」重拉：只有选中的就是今天时才跟 todayCount 走（录制中每 15 秒会变）；
 * 选中过去某天时那天的帧不会再变，返回固定的 null，todayCount 变了也不整天重拉（大的一天要 0.6 s、克隆 9 MB）。
 */
export function liveDayCount(selectedDay: string, today: string, todayCount: number | null | undefined): number | null {
  return selectedDay === today ? todayCount ?? null : null;
}
