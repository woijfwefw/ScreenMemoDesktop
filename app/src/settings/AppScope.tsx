/**
 * 记录范围：应用列表（搜索 + 全部记录 / 反选 + 逐个勾选）。
 * 纯展示：过滤词、排除集合与保存都由 Settings 持有（图标预取依赖过滤结果，见 Settings.tsx）。
 * memo：设置页每 5 秒会因引擎 / OCR 轮询重渲染，列表有上百行（每行一个复选框），props 没变就跳过。
 * 所以 Settings 传进来的 onSave / onToggle 必须是稳定引用。
 * 每行是一整个 <label>：点行上任何地方都勾选（复选框本身不带 label，不会嵌套）。
 */
import { memo } from "react";
import { Search, X } from "lucide-react";
import { Checkbox } from "../ui/Checkbox";
import { Button } from "../ui/Button";
import { tf, useT } from "../i18n";

export type ScopeApp = { id: string; name: string; path?: string | null };

export const AppScope = memo(function AppScope({
  apps,
  shownApps,
  icons,
  excluded,
  filter,
  onFilter,
  onSave,
  onToggle,
}: {
  apps: ScopeApp[];
  shownApps: ScopeApp[];
  icons: Record<string, string>;
  excluded: Set<string>;
  filter: string;
  onFilter: (q: string) => void;
  onSave: (next: Set<string>) => void;
  onToggle: (id: string) => void;
}) {
  const t = useT();
  return (
    <div className="set-apps">
      <div className="set-apps-bar">
        <label className="set-input set-apps-search">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <input
            value={filter}
            onChange={(e) => onFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.stopPropagation();
                onFilter("");
              }
            }}
            placeholder={t("搜索应用…")}
            aria-label={t("搜索应用")}
            spellCheck={false}
          />
          {filter && (
            <button type="button" className="set-input-clear" aria-label={t("清除")} onClick={() => onFilter("")}>
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          )}
        </label>
        <div className="set-apps-actions">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              // 只作用于当前可见（过滤后）的行；不可见的排除项原样保留
              const next = new Set(excluded);
              shownApps.forEach((a) => next.delete(a.id));
              onSave(next);
            }}
          >
            {t("全部记录")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const next = new Set(excluded);
              shownApps.forEach((a) => (next.has(a.id) ? next.delete(a.id) : next.add(a.id)));
              onSave(next);
            }}
          >
            {t("反选")}
          </Button>
        </div>
      </div>
      <div className="set-apps-list" role="group" aria-label={tf("应用列表，共 {n} 个", { n: apps.length })}>
        {shownApps.map((a) => (
          <label className="set-app" key={a.id}>
            <span className="hm-appicon set-app-icon">
              {icons[a.id] ? <img src={`data:image/png;base64,${icons[a.id]}`} alt="" /> : a.name.charAt(0)}
            </span>
            <span className="set-app-name">{a.name}</span>
            <span className="set-app-id" title={a.id}>
              {a.id}
            </span>
            <Checkbox
              className="set-app-check"
              checked={!excluded.has(a.id)}
              onCheckedChange={() => onToggle(a.id)}
              aria-label={tf("记录 {name}", { name: a.name })}
            />
          </label>
        ))}
        {shownApps.length === 0 && <div className="set-apps-empty">{t("没有匹配的应用")}</div>}
      </div>
    </div>
  );
});
