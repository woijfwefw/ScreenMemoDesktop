/**
 * M6 Home：快捷任务（规格 §9.1 第 5 项，附录 A.3）。
 * - 区头「快捷任务」，右边「我的模板 ›」（弹层：自己存的模板，点了填进输入框，× 删除；没有时说明怎么存）。
 * - 卡片：M5 templates.ts 的内置任务取前 5 个（P0 里没有「导出本周周报」，它是 P2 的动作任务），第 6 格是虚线卡
 *   「+ 存为我的模板」：把输入框里现在的文字和范围 chip 存成模板（saveTemplate），输入框是空的就提示先写好。
 * - 布局按这一栏自己的宽度（容器查询）：≥600 三列 / 400–600 两列 / <400 变成 chip（只留标题，说明放进 tooltip）。
 * - 点卡片（和「我的模板」里的一项）：直接发出去 —— 先加上预设范围 chip，再把模板文字作为一条新消息发送（composer.send(text)），
 *   输入框里已经写了一半的草稿原样留着。按住 Alt 点击：只填进输入框（composer.insertTemplate），改了再发（和回答下的「接着问」一样）。
 * - 填空式模板（needsInput：「帮我找一个画面：」这种以冒号收尾、要补内容的）点了只填进输入框，光标停在末尾等着补。
 */
import { useCallback, useEffect, useId, useRef, useState, type FC, type MouseEvent } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { useAiPage, useEscapeLayer } from "./context";
import {
  BUILTIN_TEMPLATES,
  deleteTemplate,
  needsInput,
  saveTemplate,
  templateDescription,
  templateIcon,
  templateText,
  templateTitle,
  useMyTemplates,
  type QuickTemplate,
} from "./templates";
import type { ScopeChip, ScopeChipInput } from "./types";
import "./home.css";

const TemplateIcon: FC<{ name?: string; size: number }> = ({ name, size }) => {
  const Icon = templateIcon(name);
  return <Icon size={size} aria-hidden />;
};


/** 存模板时把当前的范围 chip 去掉 id（templates.ts 再只留不会过期的：时间预设、应用） */
export function chipsForTemplate(chips: readonly ScopeChip[]): ScopeChipInput[] {
  return chips.map(({ id: _id, ...rest }) => rest as ScopeChipInput);
}

export const QuickTasks: FC = () => {
  useT();
  const page = useAiPage();
  const mine = useMyTemplates();
  const builtins = BUILTIN_TEMPLATES.filter((tpl) => !tpl.custom).slice(0, 5);

  const { composer, scope } = page;
  const use = useCallback(
    (tpl: QuickTemplate, fillOnly: boolean) => {
      const text = templateText(tpl);
      if (fillOnly || needsInput(tpl)) {
        composer.insertTemplate({ text, chips: tpl.chips });
        return;
      }
      tpl.chips?.forEach(scope.addChip);
      // 等 chip 的状态提交（发送时从 ref 读范围）再发
      window.setTimeout(() => composer.send(text), 0);
    },
    [composer, scope.addChip],
  );
  const onCard = (tpl: QuickTemplate) => (e: MouseEvent) => use(tpl, e.altKey);

  const saveCurrent = () => {
    const text = page.composer.getText().trim();
    if (!text) {
      page.toast.show({ text: t("先在输入框里写好要存的问题") });
      page.composer.focus();
      return;
    }
    try {
      // 标题留空：templates.ts 取第一行
      const saved = saveTemplate({ title: "", text, chips: chipsForTemplate(page.scope.chips) });
      page.toast.show(saved ? { text: tf("已存为模板「{title}」", { title: saved.title }) } : { text: t("存模板失败"), kind: "error" });
    } catch {
      page.toast.show({ text: t("存模板失败"), kind: "error" });
    }
  };

  const hint = (tpl: QuickTemplate) => (needsInput(tpl) ? t("点击填进输入框，补上内容再发送") : t("点击直接发送 · 按住 Alt 点击只填进输入框"));

  return (
    <section className="aih-sec aih-qt" aria-labelledby="aih-qt-h">
      <div className="aih-h2">
        <h2 className="aih-h2-t" id="aih-qt-h">
          {t("快捷任务")}
        </h2>
        <span className="aih-sp" />
        <MyTemplatesButton templates={mine} onUse={use} />
      </div>
      {/* 容器查询只包住卡片：容器自带的布局隔离会让「我的模板」弹层被后面的活动条盖住 */}
      <div className="aih-tasks-box">
        <div className="aih-tasks">
          {builtins.map((tpl) => {
            const desc = templateDescription(tpl);
            return (
              <button
                key={tpl.id}
                type="button"
                className="aih-card aih-task"
                title={[desc, hint(tpl)].filter(Boolean).join("\n")}
                onClick={onCard(tpl)}
              >
                <span className="aih-task-ic">
                  <TemplateIcon name={tpl.icon} size={18} />
                </span>
                <span className="aih-task-tx">
                  <span className="aih-task-t">{templateTitle(tpl)}</span>
                  {desc && <span className="aih-task-d">{desc}</span>}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            className="aih-card aih-task aih-task-save"
            title={t("把常问的问题存起来，用 / 调出")}
            onClick={saveCurrent}
          >
            <span className="aih-task-ic">
              <Plus size={18} aria-hidden />
            </span>
            <span className="aih-task-tx">
              <span className="aih-task-t">{t("存为我的模板")}</span>
              <span className="aih-task-d">{t("把常问的问题存起来，用 / 调出")}</span>
            </span>
          </button>
        </div>
      </div>
    </section>
  );
};

/* ---------------- 「我的模板 ›」弹层 ---------------- */

const MyTemplatesButton: FC<{ templates: QuickTemplate[]; onUse(tpl: QuickTemplate, fillOnly: boolean): void }> = ({ templates, onUse }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus && wrapRef.current?.contains(document.activeElement)) btnRef.current?.focus();
  }, []);
  useEscapeLayer(open, () => close(true));

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>("[data-tpl]")?.focus();
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, close]);

  const move = (dir: 1 | -1) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-tpl]") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + dir + items.length) % items.length]?.focus();
  };

  return (
    <div className="sh-popwrap aih-popwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={`aih-link${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        <span className="aih-link-tx">{t("我的模板")}</span>
        <ChevronRight size={14} aria-hidden />
      </button>
      {open && (
        <div
          id={popId}
          className="sh-pop sh-pop-end aih-tpl-pop"
          role="dialog"
          aria-label={t("我的模板")}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              move(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Escape") {
              e.stopPropagation();
              close(true);
            }
          }}
        >
          {templates.length === 0 ? (
            <div className="aih-tpl-empty">
              <div className="aih-tpl-empty-t">{t("还没有存过模板")}</div>
              <div>{t("在输入框里写好问题，再点「存为我的模板」")}</div>
            </div>
          ) : (
            <div className="sh-cmd-list" ref={listRef}>
              {templates.map((tpl) => (
                <div key={tpl.id} className="aih-tpl-row">
                  <button
                    type="button"
                    data-tpl
                    className="sh-cmd-item aih-tpl-item"
                    title={`${templateText(tpl)}\n${needsInput(tpl) ? t("点击填进输入框，补上内容再发送") : t("点击直接发送 · 按住 Alt 点击只填进输入框")}`}
                    onClick={(e) => {
                      close(false);
                      onUse(tpl, e.altKey);
                    }}
                  >
                    <span className="sh-cmd-ic">
                      <TemplateIcon name={tpl.icon} size={16} />
                    </span>
                    <span className="sh-cmd-name">{templateTitle(tpl)}</span>
                  </button>
                  <button
                    type="button"
                    className="aih-tpl-del"
                    aria-label={tf("删除模板「{title}」", { title: templateTitle(tpl) })}
                    title={t("删除")}
                    onClick={() => deleteTemplate(tpl.id)}
                  >
                    <X size={14} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
