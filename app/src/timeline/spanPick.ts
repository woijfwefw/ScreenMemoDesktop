/**
 * 「问 AI」带上一段时间时用的纯函数（时间线小时段标题、今日动态右栏 → 输入框上下文卡）。
 *
 * 只剩 middleFrame：一段时间里给上下文卡挑一张代表截图。
 * （AI 页首页活动条上点一段 / 拖一段选范围的那些函数随那条活动条一起去掉了。）
 */
import type { FrameRow } from "../types";

/** 一段时间 [start, end] 里离正中间最近的那一帧（「问 AI」上下文卡的缩略图）；没有帧 = undefined */
export function middleFrame(frames: readonly FrameRow[], start: number, end: number): FrameRow | undefined {
  const mid = (start + end) / 2;
  let best: FrameRow | undefined;
  for (const f of frames) {
    if (f.capturedAt < start || f.capturedAt > end) continue;
    if (!best || Math.abs(f.capturedAt - mid) < Math.abs(best.capturedAt - mid)) best = f;
  }
  return best;
}
