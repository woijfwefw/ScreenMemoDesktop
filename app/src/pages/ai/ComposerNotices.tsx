/**
 * M5 Composer：输入框上方（Thread.tsx 的 ComposerAbove 插槽，F 把它排在 ThreadErrorFallback 后面），需要时才出现（规格 §6.1 / §6.2）：
 * - 冲突提示：detectConflicts(输入文字, chips) —— 本地词表、确定规则、不调模型。一行 --fs-3，两个按钮一键改
 *   （「一并查上周」把时间 chip 换成并集；「只看本周」保持不变、这一条不再提示）；
 * - 「将带上：这张截图和上面的文字 · 本周（11/16 起）· 只看 Figma」—— 只在有 chip 或上下文卡时。这一行不放跳去别的页面的链接：
 *   离开 AI 页会卸掉对话，还没发出的 chip 和上下文卡（只在内存里）就丢了，正是这一行列出来要带上的东西。
 * 全用人话：不写 OCR、帧 id、tokens。
 */
import { Fragment, useEffect, useMemo, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Info } from "lucide-react";
import { currentLang, t, useT } from "../../i18n";
import { createStore, useAiPage, useStore } from "./context";
import { detectConflicts, scopeSummaryParts } from "./scopeResolver";
import "./composer.css";

/**
 * 点过修正按钮（尤其「只看本周」这类不改 chip 的）的冲突 id：这一条不再提示，输入框清空 / 发出后忘掉。
 * 只有输入框上方这一处用。
 */
const dismissedConflictsStore = createStore<ReadonlySet<string>>(new Set());
const dismissConflict = (id: string) => dismissedConflictsStore.set((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
const resetDismissedConflicts = () => dismissedConflictsStore.set((prev) => (prev.size ? new Set() : prev));

export const ComposerNotices: FC = () => {
  useT();
  const page = useAiPage();
  const text = useAuiState((s) => s.composer.text) ?? "";
  const { chips, attachments } = page.scope;
  const dismissed = useStore(dismissedConflictsStore);
  const lang = currentLang();

  // 发出去 / 清空后，「只看本周」记下的不再提示也一起忘掉
  const blank = !text.trim();
  useEffect(() => {
    if (blank) resetDismissedConflicts();
  }, [blank]);

  const conflicts = useMemo(() => {
    try {
      return detectConflicts(text, chips);
    } catch {
      return [];
    }
  }, [text, chips, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const visible = conflicts.filter((c) => !dismissed.has(c.id));
  const conflict = visible[0];

  const parts = useMemo(() => {
    try {
      return scopeSummaryParts(chips, attachments, { appName: (id) => page.appName(id) });
    } catch {
      return [];
    }
  }, [chips, attachments, page.appName, lang]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!conflict && !parts.length) return null;

  const apply = (index: number) => {
    if (!conflict) return;
    const fix = conflict.fixes[index];
    if (!fix) return;
    dismissConflict(conflict.id);
    page.scope.setChips(fix.chips);
    page.composer.focus();
  };

  return (
    <div className="aic-notices">
      {conflict && (
        <div className="aic-conflict" role="status" aria-live="polite">
          <Info size={14} strokeWidth={1.75} className="aic-conflict-ic" aria-hidden />
          <span className="aic-conflict-tx">{conflict.text}</span>
          <span className="aic-conflict-acts">
            {conflict.fixes[0] && (
              <button type="button" className="aic-b sm" onClick={() => apply(0)}>
                {conflict.fixes[0].label}
              </button>
            )}
            {conflict.fixes[1] && (
              <button type="button" className="aic-b sm ghost" onClick={() => apply(1)}>
                {conflict.fixes[1].label}
              </button>
            )}
          </span>
        </div>
      )}
      {parts.length > 0 && (
        <div className="aic-carry">
          <span className="aic-carry-tx" title={parts.join(" · ")}>
            {t("将带上：")}
            {parts.map((part, i) => (
              <Fragment key={i}>
                {i > 0 && " · "}
                <b>{part}</b>
              </Fragment>
            ))}
          </span>
        </div>
      )}
    </div>
  );
};
