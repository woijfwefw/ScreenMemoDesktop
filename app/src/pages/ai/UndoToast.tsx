/**
 * M1 Rail：AI 页的 toast（删除对话后「已删除「…」· 撤销」10 秒、导出结果、附件错误、保存 / 载入失败……）。
 * F 持有队列（page.toast.show / dismiss，到时自动关），在 .ai-page 里渲染 <ToastStack toasts onDismiss />；这里负责外观和位置。
 *
 * - 位置：中间区（.ai-main）水平居中；输入框吸底时放在输入框上方，不盖住发送键；空态（输入框在问候下方）时贴着中间区底部。
 *   位置用 ResizeObserver 跟着会话栏 / 右栏开合、输入框长高走。
 * - 一次最多显示 3 条（最新的在最下面）。
 * - 无障碍：容器常驻、aria-live="polite"（读屏能可靠播报新加的条目）；错误用 role="alert"。
 * - 动作按钮（撤销）是中性文字按钮，不用珊瑚（每屏珊瑚文字链接不超过 3 处）；右边一个 × 关闭。
 *
 * 导出名和 props 是契约。
 */
import { useLayoutEffect, useRef, type FC, type RefObject } from "react";
import { CircleAlert, X } from "lucide-react";
import { t, useT } from "../../i18n";
import type { ToastItem } from "./types";
import "./rail.css";

export type ToastStackProps = {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
};

const MAX_VISIBLE = 3;
/** 输入框底边离中间区底边不到这么多，就算「吸底」 */
const COMPOSER_DOCKED_WITHIN = 96;
/** 和输入框 / 中间区底边的间距（= --sp-3 / --sp-6） */
const GAP_ABOVE_COMPOSER = 12;
const GAP_ABOVE_BOTTOM = 24;

/** 把 toast 摆到中间区的水平中线上、输入框上方（写成 .air-toasts 上的三个 CSS 变量） */
function useToastPlacement(stackRef: RefObject<HTMLElement | null>, active: boolean, version: unknown) {
  useLayoutEffect(() => {
    const stack = stackRef.current;
    if (!active || !stack) return;
    const page = stack.closest<HTMLElement>(".ai-page");
    const main = page?.querySelector<HTMLElement>(".ai-main");
    if (!page || !main) return;
    const place = () => {
      const pageBox = page.getBoundingClientRect();
      const mainBox = main.getBoundingClientRect();
      const composer = main.querySelector<HTMLElement>(".aui-composer-shell")?.getBoundingClientRect();
      const docked = !!composer && composer.height > 0 && mainBox.bottom - composer.bottom < COMPOSER_DOCKED_WITHIN;
      const bottom = docked ? pageBox.bottom - composer!.top + GAP_ABOVE_COMPOSER : pageBox.bottom - mainBox.bottom + GAP_ABOVE_BOTTOM;
      stack.style.setProperty("--air-toast-x", `${Math.round(mainBox.left - pageBox.left + mainBox.width / 2)}px`);
      stack.style.setProperty("--air-toast-bottom", `${Math.round(bottom)}px`);
      stack.style.setProperty("--air-toast-max", `${Math.max(240, Math.round(mainBox.width - 32))}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(page);
    observer.observe(main);
    const composer = main.querySelector(".aui-composer-shell");
    if (composer) observer.observe(composer);
    return () => observer.disconnect();
  }, [stackRef, active, version]);
}

export const ToastStack: FC<ToastStackProps> = ({ toasts, onDismiss }) => {
  useT();
  const ref = useRef<HTMLDivElement>(null);
  const visible = toasts.slice(-MAX_VISIBLE);
  useToastPlacement(ref, visible.length > 0, toasts);
  return (
    <div ref={ref} className="air-toasts" aria-live="polite" aria-relevant="additions text">
      {visible.map((toast) => {
        const error = toast.kind === "error";
        return (
          <div key={toast.id} className={`air-toast${error ? " is-error" : ""}`} role={error ? "alert" : undefined}>
            {error && <CircleAlert size={16} strokeWidth={1.75} aria-hidden className="air-toast-ic" />}
            <span className="air-toast-text" title={toast.text}>
              {toast.text}
            </span>
            {toast.action && (
              <>
                <span className="air-toast-sep" aria-hidden>
                  ·
                </span>
                <button
                  type="button"
                  className="air-toast-act"
                  onClick={() => {
                    toast.action?.run();
                    onDismiss(toast.id);
                  }}
                >
                  {toast.action.label}
                </button>
              </>
            )}
            <button
              type="button"
              className="air-toast-x"
              aria-label={t("关闭")}
              title={t("关闭")}
              onClick={() => onDismiss(toast.id)}
            >
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
};
