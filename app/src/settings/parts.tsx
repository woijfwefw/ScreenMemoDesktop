/**
 * 设置页的基础构件：分组（小标题 + 细线容器）、设置行（标题 / 说明 | 控件）、状态点、主题预览卡。
 * 只用 theme.css 的语义 token（样式在 settings.css，类名 set- 前缀）。
 */
import type { KeyboardEvent, ReactNode } from "react";
import { applyTheme, type ThemePref } from "../theme";

export function Group({
  id,
  label,
  aside,
  foot,
  className,
  children,
}: {
  id?: string;
  label?: ReactNode;
  aside?: ReactNode;
  /** 容器下方的一行弱化说明 */
  foot?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={className ? `set-group ${className}` : "set-group"} id={id}>
      {(label || aside) && (
        <div className="set-group-head">
          {label && <h2 className="set-group-label">{label}</h2>}
          {aside && <div className="set-group-aside">{aside}</div>}
        </div>
      )}
      <div className="set-group-box">{children}</div>
      {foot && <p className="set-group-foot">{foot}</p>}
    </section>
  );
}

export function Row({
  id,
  title,
  desc,
  status,
  children,
  stack,
}: {
  id?: string;
  title: ReactNode;
  desc?: ReactNode;
  /** 状态点 + 简短状态文字，排在控件左边 */
  status?: ReactNode;
  /** 右侧控件 */
  children?: ReactNode;
  /** 控件放到文字下方整行（主题预览卡这类宽控件） */
  stack?: boolean;
}) {
  return (
    <div className={`set-row${stack ? " set-row-stack" : ""}`} id={id ? `set-row-${id}` : undefined}>
      <div className="set-row-text">
        <div className="set-row-title">{title}</div>
        {desc && <div className="set-row-desc">{desc}</div>}
      </div>
      {(status || children) && (
        <div className="set-row-ctl">
          {status}
          {children}
        </div>
      )}
    </div>
  );
}

export type StatusTone = "rec" | "ok" | "warn" | "off";

/** rec = 正在录制（珊瑚点，唯一允许的珊瑚指示）；ok = 就绪 / 已授权；warn = 需要处理；off = 未运行 / 检测中 */
export function Status({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  return (
    <span className="set-status" data-tone={tone}>
      <i aria-hidden />
      {children}
    </span>
  );
}

/** 迷你窗口：侧栏三行 + 顶栏 + 2×2 卡片 + 一个录制点。颜色由 settings.css 按 data-mode 从 --ink / --paper 派生 */
function MiniWindow({ mode }: { mode: "light" | "dark" }) {
  return (
    <span className="set-mini" data-mode={mode} aria-hidden>
      <span className="set-mini-side">
        <i />
        <i />
        <i />
        <b />
      </span>
      <span className="set-mini-main">
        <span className="set-mini-bar" />
        <span className="set-mini-grid">
          <i />
          <i />
          <i />
          <i />
        </span>
      </span>
    </span>
  );
}

export function ThemePicker({
  value,
  label,
  options,
}: {
  value: ThemePref;
  label: string;
  options: { value: ThemePref; label: string }[];
}) {
  // 单选组的键盘约定：方向键在选项间移动并立即选中，Tab 只停在当前项
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = options[(index + delta + options.length) % options.length];
    applyTheme(next.value);
    const group = e.currentTarget.parentElement;
    requestAnimationFrame(() => group?.querySelector<HTMLButtonElement>(`[data-value="${next.value}"]`)?.focus());
  };
  return (
    <div className="set-themes" role="radiogroup" aria-label={label}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-value={o.value}
            className="set-theme"
            onClick={() => applyTheme(o.value)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="set-theme-preview">
              {o.value === "auto" ? (
                <>
                  <MiniWindow mode="light" />
                  <span className="set-mini-half">
                    <MiniWindow mode="dark" />
                  </span>
                </>
              ) : (
                <MiniWindow mode={o.value} />
              )}
            </span>
            <span className="set-theme-label">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
