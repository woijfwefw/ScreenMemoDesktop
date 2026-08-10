/** 外观主题：跟随系统（默认）/ 浅色 / 深色。token 定义在 theme.css。 */

export type ThemePref = "auto" | "light" | "dark";
const KEY = "sm_theme";

export const themePref = (): ThemePref => {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "auto";
};

export function applyTheme(pref: ThemePref) {
  localStorage.setItem(KEY, pref);
  const root = document.documentElement;
  if (pref === "auto") delete root.dataset.theme;
  else root.dataset.theme = pref;
}

/** 应用启动时恢复 */
export function initTheme() {
  const pref = themePref();
  if (pref !== "auto") document.documentElement.dataset.theme = pref;
}
