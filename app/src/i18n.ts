/**
 * 轻量多语言：中文原文即 key（代码里直接写中文，t() 查英文词典），
 * 无 key 命名负担、可增量覆盖。语言偏好：跟随系统 / 中文 / English。
 */
import { useSyncExternalStore } from "react";

export type LangPref = "auto" | "zh" | "en";
const KEY = "sm_lang";

const EN: Record<string, string> = {
  // 导航
  "记忆": "Memory",
  "数据": "Data",
  "时间线": "Timeline",
  "应用": "Apps",
  "收藏": "Favorites",
  "动态": "Moments",
  "AI 助手": "AI Assistant",
  "存储": "Storage",
  "手机导入": "Phone Import",
  "设置": "Settings",
  "规划中": "Planned",
  // 顶栏/底栏
  "录制中": "Recording",
  "未录制": "Not recording",
  "搜索屏幕记忆…": "Search your screen memory…",
  "全部应用": "All apps",
  "全部设备": "All devices",
  "回到今天": "Back to today",
  "今天": "Today",
  "昨天": "Yesterday",
  "清除": "Clear",
  "引擎未运行": "Engine not running",
  "引擎无响应（心跳超时）": "Engine unresponsive (heartbeat timeout)",
  "引擎运行中": "Engine running",
  "重新查看引导": "Replay onboarding",
  "处理中…": "Working…",
  // 通用
  "保存": "Save",
  "取消": "Cancel",
  "关闭": "Close",
  "重试": "Retry",
  "停止": "Stop",
  "打开": "Open",
  "帧": "frames",
  "天": "days",
  // 设置页
  "录制": "Recording",
  "开始录制": "Start recording",
  "停止录制": "Stop recording",
  "文字识别": "Text recognition",
  "采集参数": "Capture",
  "截屏间隔": "Capture interval",
  "画面去重": "Deduplication",
  "截图质量": "Screenshot quality",
  "目标大小": "Target size",
  "图片格式": "Image format",
  "JPEG 质量": "JPEG quality",
  "记录范围": "Capture scope",
  "权限": "Permissions",
  "屏幕录制权限": "Screen recording permission",
  "前往授权": "Grant access",
  "外观": "Appearance",
  "语言": "Language",
  "跟随系统": "Follow system",
  "浅色": "Light",
  "深色": "Dark",
};

let pref: LangPref = (() => {
  const v = localStorage.getItem(KEY);
  return v === "zh" || v === "en" ? v : "auto";
})();

const resolve = (): "zh" | "en" => {
  if (pref !== "auto") return pref;
  return navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
};

let lang = resolve();
const listeners = new Set<() => void>();

export const langPref = () => pref;
export function setLangPref(next: LangPref) {
  pref = next;
  localStorage.setItem(KEY, next);
  lang = resolve();
  listeners.forEach((fn) => fn());
}

/** 组件内订阅语言变化；返回翻译函数。 */
export function useT() {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => lang,
  );
  return t;
}

/** 中文原文 → 当前语言文案（英文缺词时回退中文）。 */
export function t(zh: string): string {
  return lang === "en" ? (EN[zh] ?? zh) : zh;
}
