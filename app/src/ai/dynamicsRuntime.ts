/**
 * 动态归纳的批量进度与「段落有变化」计数（模块级 store，不随页面卸载消失）。
 * 从 ai/segments.ts 原样搬出来：首页（侧栏、时间线右栏、App）只需要订阅它，
 * 这个文件不引用 AI SDK，主包因此不用带上整套归纳代码；归纳流程本身仍在 segments.ts，由它调用 patchRuntime。
 */

/** 批量执行进度（补全/重建共用） */
export type BatchProgress = {
  dayLabel: string;
  dayIndex: number;
  dayTotal: number;
  segDone: number;
  segTotal: number;
  /** 当前正在归纳的窗口 id（UI 据此在对应卡片上显示流式文本） */
  segId?: number;
  /** 当前子步骤（归纳完成后进入合并判定/合并总结时显示） */
  stage?: string;
};

/* ---------------- 批量运行时状态（模块级，不随页面卸载消失） ---------------- */

/**
 * 批量补全/重建的进度住在模块里，而不是 Dynamics 组件的 state 里。
 *
 * 批量本身就是一个模块级的异步循环：切到别的页面时组件被卸载，
 * 状态跟着没了——回来看到的是「补全/重建」两个按钮，用户完全不知道
 * 后台还在跑，再点一次还会把正在跑的那次抢占掉。
 */
export type BatchRuntime = {
  kind: "backfill" | "rebuild";
  progress: BatchProgress;
  /** 用户已点停止，正在等待当前请求/子进程退出。 */
  cancelling: boolean;
  /** 最近一条流式响应（工具栏流水条） */
  ticker: string;
  /** 各窗口的流式文本（卡片里的流式区） */
  streamText: Record<number, string>;
};

export type DynamicsRuntime = {
  batch: BatchRuntime | null;
  error: string | null;
  /** 段落数据发生变化的计数：页面据此刷新列表，不用再往下传回调 */
  revision: number;
};

/** 只读导出（活绑定，给 segments.ts 的归纳流程读）；要改一律走 patchRuntime，订阅方才会收到通知 */
export let runtime: DynamicsRuntime = { batch: null, error: null, revision: 0 };
const runtimeListeners = new Set<() => void>();

export const subscribeDynamicsRuntime = (fn: () => void) => {
  runtimeListeners.add(fn);
  return () => {
    runtimeListeners.delete(fn);
  };
};
/** useSyncExternalStore 要求未变化时引用稳定：只在 patch 时换新对象 */
export const getDynamicsRuntime = () => runtime;

export function patchRuntime(patch: Partial<DynamicsRuntime>) {
  runtime = { ...runtime, ...patch };
  runtimeListeners.forEach((fn) => fn());
}
export const clearDynamicsError = () => patchRuntime({ error: null });
