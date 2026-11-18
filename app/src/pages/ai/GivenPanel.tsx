/**
 * D03 · 「看交给 AI 的内容」（规格 §3.3）：步骤列表展开时放在列表最后，整轮一个入口——
 * 「◉ 看交给 AI 的内容  动态 409 段 · 截图文字 357 处 · 5 张截图全文 · 1 段动态总结」，点开就地展开一块只读面板（不另开滚动区、不动右栏）。
 * 面板按过程列表的行分节：节标题是这一行的说法，节里是 StepContext.tsx 的 RowContext（守卫、先列 8 条、敏感文字遮住、
 * 翻页按页分节、失败先列「AI 收到的报错」原句都原样复用）。没有 JSON、没有调用日志。
 * 摘要里的数字是 AI 真正收到的条数（toolPresenter.givenSummary），不是命中总数。
 */
import { useId, useRef, useState, type FC } from "react";
import { Eye } from "lucide-react";
import { t, useT } from "../../i18n";
import type { AiPageValue } from "./context";
import { RowContext } from "./StepContext";
import { givenSummaryText, type GivenSummary, type ProcessRow } from "./toolPresenter";

/** 面板里要列的行：至少有一次调用在「交给 AI 的内容」里有东西（计划、改 MCP 设置、还在跑的没有） */
export const givenRowsOf = (rows: readonly ProcessRow[]): ProcessRow[] => rows.filter((row) => row.members.some((step) => step.hasContext));

/** 就地展开的只读面板：按行分节（没有内容的行不列） */
export const GivenPanel: FC<{ id: string; rows: readonly ProcessRow[]; page: AiPageValue; onClose?(): void }> = ({ id, rows, page, onClose }) => {
  useT();
  return (
    <div className="aip-ctx aip-given-panel" id={id} role="group" aria-label={t("交给 AI 的内容")}>
      {givenRowsOf(rows).map((row) => (
        <section key={row.key} className="aip-ctx-sec aip-given-sec">
          <div className="aip-given-h">{row.label}</div>
          <RowContext members={row.members} page={page} paged={row.kind === "segSearch" && (row.paging?.pages ?? 0) > 1} />
        </section>
      ))}
      {onClose && (
        <button type="button" className="aip-textbtn aip-given-close" onClick={onClose}>
          {t("收起")}
        </button>
      )}
    </div>
  );
};

/**
 * 列表最后那一行：「看交给 AI 的内容」按钮 + 摘要，点开在下面就地展开 GivenPanel。
 * onOpen：打开时告诉过程区（算作用户在看列表，正文开始时不再自动收起）
 */
export const GivenEntry: FC<{ rows: readonly ProcessRow[]; summary: GivenSummary; page: AiPageValue; onOpen?(): void }> = ({ rows, summary, page, onOpen }) => {
  useT();
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const listed = givenRowsOf(rows);
  if (listed.length === 0) return null;
  const text = givenSummaryText(summary);
  const toggle = () => {
    if (!open) onOpen?.();
    setOpen(!open);
  };
  return (
    <div className="aip-given">
      <button ref={buttonRef} type="button" className="aip-given-btn" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle}>
        <Eye size={14} aria-hidden />
        {t("看交给 AI 的内容")}
      </button>
      {text && <span className="aip-given-sum">{text}</span>}
      {open && (
        <GivenPanel
          id={panelId}
          rows={rows}
          page={page}
          onClose={() => {
            setOpen(false);
            // 「收起」跟着面板一起没了：焦点回到入口按钮，不掉到 body
            buttonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
};
