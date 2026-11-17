/**
 * M5 Composer：范围 chip（规格 §6.1）——24 高、--r-full、1px 虚线（同时间线筛选 chip），前面图标（日历 / 应用图标 / 动态）、后面 ×；
 * 悬停写出解析出的日期（「11/16（周一）至今」）。chip 获得焦点时 Backspace / Delete 删掉它（焦点挪到前一个 chip，没有就回输入框）；
 * 输入框开头按 Backspace 删最后一个 chip（这条在 ComposerContext 里注册）。
 *
 * 导出名是契约：ComposerContext 里用（读写 page.scope）。
 */
import { useRef, type FC, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Activity, Calendar, X } from "lucide-react";
import { tf, useT } from "../../i18n";
import { ShAppIcon } from "../../timeline/AppFilter";
import { useAiPage } from "./context";
import { chipLabel, chipTitle } from "./scopeResolver";
import type { ScopeChip } from "./types";
import "./composer.css";

export const ScopeChips: FC<{ className?: string }> = ({ className }) => {
  useT();
  const page = useAiPage();
  const list = useRef<HTMLDivElement | null>(null);
  const { chips } = page.scope;
  if (chips.length === 0) return null;
  const opts = { appName: (id: string) => page.appName(id) };

  const remove = (chip: ScopeChip, index: number, refocus: boolean) => {
    page.scope.removeChip(chip.id);
    if (!refocus) return;
    // 焦点：前一个 chip；没有就下一个（删掉后它挪到这个位置）；都没有回输入框
    requestAnimationFrame(() => {
      const items = [...(list.current?.querySelectorAll<HTMLElement>(".aic-chip") ?? [])];
      const target = items[Math.max(0, index - 1)] ?? items[0];
      if (target) target.focus();
      else page.composer.focus();
    });
  };

  const onKey = (event: ReactKeyboardEvent<HTMLSpanElement>, chip: ScopeChip, index: number) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Backspace" || event.key === "Delete") {
      event.preventDefault();
      remove(chip, index, true);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const items = [...(list.current?.querySelectorAll<HTMLElement>(".aic-chip") ?? [])];
      const next = items[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (next) {
        event.preventDefault();
        next.focus();
      }
    }
  };

  return (
    <div ref={list} className={`aic-chips${className ? ` ${className}` : ""}`} role="list" aria-label={tf("范围 · {n} 个", { n: chips.length })}>
      {chips.map((chip, index) => {
        const label = chipLabel(chip, opts);
        const tip = chipTitle(chip, opts);
        return (
          <span
            className="aic-chip"
            key={chip.id}
            role="listitem"
            tabIndex={0}
            title={tip}
            aria-label={tip && tip !== label ? `${label} · ${tip}` : label}
            onKeyDown={(event) => onKey(event, chip, index)}
          >
            {chip.kind === "time" ? (
              <Calendar size={14} strokeWidth={1.75} className="aic-chip-lead" aria-hidden />
            ) : chip.kind === "app" ? (
              <ShAppIcon id={chip.appId} name={label} icons={page.icons} size={14} />
            ) : (
              <Activity size={14} strokeWidth={1.75} className="aic-chip-lead" aria-hidden />
            )}
            <span className="aic-chip-label">{label}</span>
            <button
              type="button"
              className="aic-x"
              tabIndex={-1}
              aria-label={tf("移除「{label}」", { label })}
              title={tf("移除「{label}」", { label })}
              onClick={() => remove(chip, index, false)}
            >
              <X size={12} strokeWidth={1.75} aria-hidden />
            </button>
          </span>
        );
      })}
    </div>
  );
};
