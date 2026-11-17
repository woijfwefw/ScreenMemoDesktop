/**
 * M5 Composer：输入框外框里、输入行之前（Thread.tsx 的 ComposerHeader 插槽）——上下文卡（可以多张，自动换行）+ 范围 chip。
 *
 * 上下文卡（规格 §6.1）：缩略图 64×40；第一行 --fs-3「来自时间线 · 今天 14:52」（图标区分时间线 / 动态 / 搜索 / 收藏），
 * 第二行 --fs-4 标题（窗口标题 / 动态标题 / 搜索词）；右边 ×。从别处「问 AI」带来的卡默认在新对话里，
 * 旁边有「改为加到当前对话」= 回到原来那个对话，卡片、范围和输入框里写的话一起带过去。
 * 隐私：截图被隐私模式 / 成人内容保护遮住时，标题也不写（同 FrameCard），缩略图由 FrameThumbnail 按同一规则模糊。
 *
 * 另外在这里（输入框里一直挂着的地方）：
 * - 输入框开头按 Backspace 删最后一个范围 chip；
 * - 挂 / 菜单（SlashMenu）；
 * - 把 page.appName 登记给 ScopeResolver / queryContext（F 调 resolveScope 时不带应用名）。
 */
import { useEffect, type FC } from "react";
import { Activity, History, Search, Star, X } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { useAiPage, useComposerKeyHandler } from "./context";
import { clearDraft, draftKey } from "./drafts";
import { setQueryContextAppNames } from "./queryContext";
import { ScopeChips } from "./ScopeChips";
import { fmtSpan, fmtWhen, setScopeAppNames } from "./scopeResolver";
import { SlashMenu } from "./SlashMenu";
import type { AttachedContext } from "./types";
import "./composer.css";

type CardLike = Pick<AttachedContext, "source" | "kind" | "title" | "at" | "start" | "end" | "appId" | "query" | "segment"> & { via?: unknown };

/** 卡片第一行：「来自时间线 · 今天 14:52」「来自动态 · 11/15 13:05–14:20」「收藏的截图 · 11/15 14:41」 */
export function cardOrigin(card: CardLike, now: number = Date.now(), firstFrameAt?: number): string {
  const at = card.at ?? firstFrameAt;
  const when =
    card.kind === "frame"
      ? at != null
        ? fmtWhen(at, now)
        : ""
      : card.start != null && card.end != null
        ? fmtSpan(card.start, card.end, now)
        : at != null
          ? fmtWhen(at, now)
          : "";
  // 没有时刻时只写来源
  if (card.via === "favorites") return when ? tf("收藏的截图 · {when}", { when }) : t("收藏的截图");
  if (card.source === "dynamics") return when ? tf("来自动态 · {when}", { when }) : t("动态");
  if (card.source === "search") return when ? tf("来自搜索结果 · {when}", { when }) : t("搜索结果");
  return when ? tf("来自时间线 · {when}", { when }) : t("时间线");
}

/** 卡片第二行：窗口标题 / 动态标题 / 搜索词，都没有时用应用名 */
export function cardTitle(card: CardLike, appName: (id: string | null) => string, concealed = false): string {
  const app = card.appId ? appName(card.appId) : "";
  if (card.kind === "segment") return card.segment?.title?.trim() || card.title?.trim() || t("一段动态");
  if (concealed) return app || t("截图");
  const title = card.title?.trim();
  if (title) return title;
  if (card.query?.trim()) return tf("搜索「{q}」", { q: card.query.trim() });
  if (card.kind === "span") return app ? tf("{app} 里的一段", { app }) : t("时间线上的一段");
  return app || t("截图");
}

export const CardIcon: FC<{ card: CardLike; size?: number }> = ({ card, size = 12 }) => {
  const props = { size, strokeWidth: 1.75, "aria-hidden": true } as const;
  if (card.via === "favorites") return <Star {...props} />;
  if (card.source === "dynamics") return <Activity {...props} />;
  if (card.source === "search") return <Search {...props} />;
  return <History {...props} />;
};

const ContextCard: FC<{ item: AttachedContext; onRemove(): void }> = ({ item, onRemove }) => {
  const page = useAiPage();
  const protection = useMediaProtection();
  const frame = item.frames?.[0];
  const concealed = !!frame && ((protection.privacyMode && isPrivateFrame(frame)) || (protection.nsfwProtection && isNsfwFrame(frame)));
  const origin = cardOrigin(item, Date.now(), frame?.capturedAt);
  const title = cardTitle(item, page.appName, concealed);
  return (
    <div className="aic-ctx" role="group" aria-label={`${origin} · ${title}`}>
      {frame ? (
        <button
          type="button"
          className="aic-ctx-thumb"
          title={t("查看这张截图")}
          aria-label={t("查看这张截图")}
          onClick={() => page.nav.openViewer(frame, item.frames && item.frames.length > 1 ? item.frames : [frame])}
        >
          <FrameThumbnail frame={frame} maxDim={160} />
        </button>
      ) : (
        <span className="aic-ctx-thumb aic-ctx-ph" aria-hidden>
          <CardIcon card={item} size={16} />
        </span>
      )}
      <div className="aic-ctx-text">
        <div className="aic-ctx-k">
          <CardIcon card={item} />
          <span>{origin}</span>
        </div>
        <div className="aic-ctx-c" title={title}>
          {title}
        </div>
      </div>
      <button type="button" className="aic-x" aria-label={t("移除")} title={t("移除")} onClick={onRemove}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
};

export const ComposerContext: FC = () => {
  useT();
  const page = useAiPage();
  const { attachments, chips } = page.scope;

  // 摘要 / <query_context> 里的应用名
  useEffect(() => setScopeAppNames((id) => page.appName(id)), [page.appName]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setQueryContextAppNames((id) => page.appName(id)), [page.appName]); // eslint-disable-line react-hooks/exhaustive-deps

  // 输入框开头按 Backspace：删最后一个范围 chip
  useComposerKeyHandler((event) => {
    if (event.key !== "Backspace" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    const input = event.currentTarget;
    if (input.selectionStart !== 0 || input.selectionEnd !== 0) return false;
    const last = page.scope.chips[page.scope.chips.length - 1];
    if (!last) return false;
    page.scope.removeChip(last.id);
    return true;
  });

  // 「改为加到当前对话」：卡片记着「问 AI」之前所在的对话，而现在不在那个对话里
  const movable = attachments.find((a) => a.fromConversationId != null && a.fromConversationId !== page.conversations.activeId);
  const moveToCurrent = async () => {
    const target = movable?.fromConversationId;
    if (target == null) return;
    const carried = page.composer.getText();
    await page.conversations.select(target, { keepScope: true });
    // 新对话的草稿（连同「来自时间线」标记）跟着挪过去：输入框里写的话接在那个对话自己的草稿后面
    clearDraft(draftKey(null));
    const restored = page.composer.getText();
    if (carried.trim()) page.composer.setText(restored.trim() ? `${restored.trimEnd()}\n${carried}` : carried);
    page.composer.focus();
  };

  return (
    <>
      {attachments.length > 0 && (
        <div className="aic-ctx-row">
          {attachments.map((item) => (
            <ContextCard key={item.id} item={item} onRemove={() => page.scope.removeAttachment(item.id)} />
          ))}
          {movable && (
            <button type="button" className="aic-link" onClick={() => void moveToCurrent()}>
              {t("改为加到当前对话")}
            </button>
          )}
        </div>
      )}
      {chips.length > 0 && <ScopeChips />}
      <SlashMenu />
    </>
  );
};
