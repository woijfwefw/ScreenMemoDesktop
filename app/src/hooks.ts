import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 网格滚动增量加载：一次只渲染 step 个卡片，底部哨兵进入视口时追加。
 * 大量 <img> 一次性挂载会让 WebView 布局与解码卡顿，即使 loading=lazy 也扛不住 DOM 数量。
 * resetKey 变化（切换日期/搜索词/过滤器）时回到首屏。
 */
export function useIncrementalGrid(total: number, resetKey: unknown, step = 48) {
  const [count, setCount] = useState(step);
  const obRef = useRef<IntersectionObserver | null>(null);

  // resetKey 变化时在渲染期就回到首屏（React 推荐的「渲染期调整状态」写法）：
  // 不用 effect，免得先按旧的大窗口多画一帧，也免得 effect 里的重置晚于调用方
  // 在 layout effect 里发起的 renderThrough、把刚展开的窗口又收回去。
  const [prevKey, setPrevKey] = useState<unknown>(() => resetKey);
  const [prevStep, setPrevStep] = useState(step);
  if (!Object.is(prevKey, resetKey) || prevStep !== step) {
    setPrevKey(() => resetKey);
    setPrevStep(step);
    setCount(step);
  }

  const sentinelRef = useCallback(
    (el: HTMLElement | null) => {
      obRef.current?.disconnect();
      obRef.current = null;
      if (!el) return;
      const ob = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) setCount((c) => c + step);
        },
        { rootMargin: "0px" }, // 进入当前视口后才追加下一批，避免视口外提前挂载大量卡片
      );
      ob.observe(el);
      obRef.current = ob;
    },
    [step],
  );

  useEffect(() => () => obRef.current?.disconnect(), []);

  /**
   * 强制渲染到第 index 项（含，0 起）：跳转到还没挂载的位置时先展开窗口，
   * 等这次提交完成、布局稳定后再滚动。按 step 向上取整，保持批次边界不变。
   */
  const renderThrough = useCallback(
    (index: number) => {
      if (index < 0) return;
      setCount((c) => (index < c ? c : Math.ceil((index + 1) / step) * step));
    },
    [step],
  );

  return { count: Math.min(count, total), hasMore: count < total, sentinelRef, renderThrough };
}
