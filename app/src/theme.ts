/** 外观主题：跟随系统（默认）/ 浅色 / 深色。token 定义在 theme.css。
 *
 * theme.css 的两个主题块按 [data-theme="light"|"dark"] 选中，所以 "auto" 必须
 * 在这里解析成具体值再写进 DOM —— 不能像以前那样删掉属性交给
 * @media (prefers-color-scheme)，那套媒体查询已经不存在了。 */

export type ThemePref = "auto" | "light" | "dark";
const KEY = "sm_theme";

const mql = () =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

export const themePref = (): ThemePref => {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "auto";
};

/** 把偏好解析成真正要写进 data-theme 的值 */
export const resolveTheme = (pref: ThemePref): "light" | "dark" =>
  pref === "auto" ? (mql()?.matches ? "dark" : "light") : pref;

const write = (pref: ThemePref) => {
  const theme = resolveTheme(pref);
  document.documentElement.dataset.theme = theme;
  window.screenmemo?.setTheme?.(theme);
};

export function applyTheme(pref: ThemePref) {
  localStorage.setItem(KEY, pref);
  write(pref);
}

/** 应用启动时恢复，并在 auto 下跟随系统切换 */
export function initTheme() {
  write(themePref());

  // 系统主题变化时，只有 auto 需要跟着动
  mql()?.addEventListener("change", () => {
    if (themePref() === "auto") write("auto");
  });

  // macOS 下顶栏要给红绿灯让出 84px，见 theme.css 的 --traffic-inset
  const ua = navigator.userAgent;
  const platform = /Mac/i.test(ua) ? "macos" : /Win/i.test(ua) ? "windows" : "linux";
  document.documentElement.dataset.platform = platform;
}
