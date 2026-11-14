/**
 * <数据目录>/engine.heartbeat：引擎每轮循环写一次当前时间（纯数字，格式不变）。浏览器扩展的宿主据此判断在不在录制
 * （见 shared/browser-policy.ts 的 browserPauseReason：读不到文件、或者超过 max(30 秒, 3 × 采集间隔) 没更新就暂停记录）。
 *
 * 引擎退出时删掉它：宿主下一次检查（最多 5 秒，每条扩展消息也会检查）就暂停浏览器记录，不用等心跳过期——
 * 采集间隔 60 秒时那要 3 分钟，期间还在记网址和标题。删不掉（极少见）就写 0，宿主同样当作已经过期。
 * 引擎控制（engine-control.ts）读不到数字时 lastHeartbeatMs 为 null，界面只在引擎在跑时才显示心跳。
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HEARTBEAT_FILE = "engine.heartbeat";

export function writeHeartbeat(directory: string, now = Date.now()): void {
  writeFileSync(join(directory, HEARTBEAT_FILE), String(now));
}

/** 引擎退出（停止录制、应用退出、出错）时调用；从不抛错 */
export function clearHeartbeat(directory: string): void {
  const path = join(directory, HEARTBEAT_FILE);
  try {
    rmSync(path, { force: true });
  } catch (error) {
    try {
      writeFileSync(path, "0");
    } catch {
      console.warn("清除引擎心跳失败，浏览器记录要等心跳过期才暂停", error);
    }
  }
}
