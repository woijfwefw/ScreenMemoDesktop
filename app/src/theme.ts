/** 外观主题：跟随系统（默认）/ 浅色 / 深色。token 定义在 theme.css。
 *
 * theme.css 的两个主题块按 [data-theme="light"|"dark"] 选中，所以 "auto" 必须
 * 在这里解析成具体值再写进 DOM —— 不能像以前那样删掉属性交给
 * @media (prefers-color-scheme)，那套媒体查询已经不存在了。
 *
 * 偏好本身是一个小 store：侧栏的主题按钮和设置页的「外观」下拉都会改它，
 * 设置页用 useThemePref() 订阅，两边永远显示同一个值。 */

import { useSyncExternalStore } from "react";

export type ThemePref = "auto" | "light" | "dark";
const KEY = "sm_theme";

const mql = () =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

const readPref = (): ThemePref => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "auto";
  } catch {
    return "auto";
  }
};

let current: ThemePref = readPref();
const listeners = new Set<() => void>();

export const themePref = (): ThemePref => current;

/** 把偏好解析成真正要写进 data-theme 的值 */
export const resolveTheme = (pref: ThemePref): "light" | "dark" =>
  pref === "auto" ? (mql()?.matches ? "dark" : "light") : pref;

const write = (pref: ThemePref) => {
  const theme = resolveTheme(pref);
  document.documentElement.dataset.theme = theme;
  window.screenmemo?.setTheme?.(theme);
};

export function applyTheme(pref: ThemePref) {
  current = pref;
  // 存储被禁 / 配额满时只在本次会话生效，主题照样切过去
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    /* ignore */
  }
  write(pref);
  listeners.forEach((fn) => fn());
}

/** 模块级的 subscribe：每次渲染传同一个函数，React 才不会在每次提交后退订再重订 */
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const serverPref = (): ThemePref => "auto";

/** 组件内订阅主题偏好（设置页的「主题」预览卡） */
export function useThemePref(): ThemePref {
  return useSyncExternalStore(subscribe, themePref, serverPref);
}

/** 应用启动时恢复，并在 auto 下跟随系统切换 */
export function initTheme() {
  current = readPref();
  write(current);

  // 系统主题变化时，只有 auto 需要跟着动
  mql()?.addEventListener("change", () => {
    if (current === "auto") write("auto");
  });

  // macOS 下顶栏要给红绿灯让出 84px，见 theme.css 的 --traffic-inset
  const ua = navigator.userAgent;
  const platform = /Mac/i.test(ua) ? "macos" : /Win/i.test(ua) ? "windows" : "linux";
  document.documentElement.dataset.platform = platform;
}
