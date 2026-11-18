/**
 * M2 Aside：右栏「本对话详情」视图（规格 §7.5、§15 #5 #23；标题栏 ⋯ → 本对话详情，或 layout.showDetails()）。
 * 页签隐藏，卡头「‹ 返回」回到页签。从上到下：
 * - 概况：开始时间、轮数、模型、总用时；
 * - 用量：输入 / 输出 / 缓存 tokens、约 $；「上下文 N%」进度条 +「立即压缩」（原来进度条下面那 4 行明细由下面的「模型上下文」取代）；
 *   进度条按存下的对话内容算，和「模型上下文」差得多（≥ 窗口 1%）时，进度条下面一行弱色说明（spec F18）：模型上下文更大 =
 *   它还包括给 AI 的说明和工具；更小 = AI 实际没收到那么多（本机 CLI 模型不带之前的工具结果、排除的内容不发）；
 * - 模型上下文（ModelContext.tsx）：每一轮 AI 真正收到了什么，按段、可展开；回答页脚 ⋯「查看这一轮的模型上下文」直接定位到这里；
 * - 卡底：「导出整段对话…」「删除对话」（软删除，F 弹 10 秒撤销 toast）。
 * 这里只放给人看的汇总，不放原始调用、解析值这类调试信息。「记忆快照」是 P1，不显示。
 *
 * 契约（别处在用，签名不要改）：
 * - contextBreakdown(messages) / sumConversationUsage(messages)：Ai.tsx 算 useAiChat() 的 tokenParts / conversationUsage
 * - ChatDetails：AiAside 在 asideView === "details" 时渲染（无 props）
 */
import { useMemo, useState, type FC } from "react";
import { ChevronLeft, Download, Trash2 } from "lucide-react";
import { estimateTokens } from "../../ai/budget";
import type { AiUsage } from "../../ai/usage";
import { t, tf, useT } from "../../i18n";
import { assistantTurns, useAiChat, useAiPage, type ContextBreakdown } from "./context";
import type { ChatMessageMeta } from "./types";
import { fmtElapsed, fmtInt, fmtRelativeWhen, turnStartedAt } from "./SourcesPanel";
import { ModelContextSection, type ContextTotals } from "./ModelContext";
import "./aside.css";

/* =====================================================================
   纯函数（契约）
   ===================================================================== */

export function contextBreakdown(messages: any[]): ContextBreakdown {
  const out: ContextBreakdown = { user: 0, assistant: 0, reasoning: 0, tools: 0 };
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type === "text") {
        out[message.role === "user" ? "user" : "assistant"] += estimateTokens(String(part.text ?? ""));
      } else if (part.type === "reasoning") {
        out.reasoning += estimateTokens(String(part.text ?? ""));
      } else if (typeof part.type === "string" && part.type.startsWith("tool-")) {
        // 图片数据本身由工具路径/引用表示，不把 data URL 算进上下文估值。
        const safe = JSON.stringify({ input: part.input ?? null, output: part.output ?? null }).replace(
          /data:[^;]+;base64,[A-Za-z0-9+/=]+/g,
          "[image-data]",
        );
        out.tools += estimateTokens(safe);
      }
    }
  }
  return out;
}

export function sumConversationUsage(messages: any[]): AiUsage {
  const sum: Required<Omit<AiUsage, "costKind">> = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  let hasCost = false;
  let reported = true;
  for (const message of messages) {
    const usage = (message.metadata as ChatMessageMeta | undefined)?.usage;
    if (!usage) continue;
    sum.inputTokens += usage.inputTokens ?? 0;
    sum.outputTokens += usage.outputTokens ?? 0;
    sum.reasoningTokens += usage.reasoningTokens ?? 0;
    sum.cacheReadTokens += usage.cacheReadTokens ?? 0;
    sum.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
    sum.totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    if (usage.costUsd != null) {
      hasCost = true;
      sum.costUsd += usage.costUsd;
      if (usage.costKind !== "reported") reported = false;
    }
  }
  return {
    ...sum,
    ...(hasCost ? { costUsd: sum.costUsd, costKind: reported ? "reported" : "estimated" } : { costUsd: undefined }),
  };
}

/* =====================================================================
   小工具
   ===================================================================== */

/** 摘要消息（压缩后模型上下文开头那条）不算对话里的一轮 */
const isSummaryMessage = (message: any) => String(message?.id ?? "").startsWith("sum_");

/** 费用：「$0.03」，估算的写「约 $0.03」 */
export function fmtCost(usage: Pick<AiUsage, "costUsd" | "costKind">): string | null {
  if (usage.costUsd == null) return null;
  const value = usage.costUsd;
  const text = `$${value > 0 && value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
  return usage.costKind === "estimated" ? tf("约 {cost}", { cost: text }) : text;
}

const tokens = (n: number) => tf("{n} tokens", { n: fmtInt(n) });

/* =====================================================================
   本对话详情
   ===================================================================== */

const Kv: FC<{ rows: [string, string][] }> = ({ rows }) => (
  <dl className="aia-kv">
    {rows.map(([k, v]) => (
      <div className="aia-kv-row" key={k}>
        <dt>{k}</dt>
        <dd>{v}</dd>
      </div>
    ))}
  </dl>
);

export const ChatDetails: FC = () => {
  useT();
  const page = useAiPage();
  const chat = useAiChat();
  const { layout, conversations } = page;
  const activeId = conversations.activeId;

  const visible = useMemo(() => chat.visibleMessages.filter((message) => !isSummaryMessage(message)), [chat.visibleMessages]);
  const turns = useMemo(() => assistantTurns(visible), [visible]);

  const overview = useMemo(() => {
    let startedAt: number | null = turns.length ? turnStartedAt(turns[0]) : null;
    if (startedAt == null) {
      const sent = visible.find((message) => message?.role === "user")?.metadata?.sentAt;
      if (typeof sent === "number") startedAt = sent;
    }
    const models: string[] = [];
    let totalMs = 0;
    for (const message of visible) {
      if (message?.role !== "assistant") continue;
      const meta = (message.metadata ?? {}) as ChatMessageMeta;
      if (meta.model && !models.includes(meta.model)) models.push(meta.model);
      if (meta.startedAt && meta.finishedAt) totalMs += Math.max(0, meta.finishedAt - meta.startedAt);
    }
    return { startedAt, models, totalMs };
  }, [turns, visible]);

  // 「模型上下文」里「下一轮（预计）」或最后一轮的合计：和进度条差 ≥ 窗口 1% 时进度条下面说一句为什么对不上（F18）
  const [ctxTotals, setCtxTotals] = useState<ContextTotals>(null);
  const meterGap = !!ctxTotals && ctxTotals.windowTokens > 0 && Math.abs(ctxTotals.total - chat.usedTokens) >= ctxTotals.windowTokens * 0.01;

  const usage = chat.conversationUsage;
  const cost = fmtCost(usage);
  const percent = Math.max(0, Math.min(100, Math.round(chat.contextPercent)));
  const model = overview.models.length ? overview.models.join(" · ") : chat.fallbackMeta.model || page.model.label || "—";

  const exportChat = async () => {
    if (activeId == null) return;
    const outcome = await conversations.exportConversation(activeId);
    if (outcome.status === "saved") page.toast.show({ text: outcome.path ? tf("已导出：{path}", { path: outcome.path }) : t("已导出整段对话") });
    else if (outcome.status === "failed") page.toast.show({ text: tf("导出失败：{e}", { e: outcome.error }), kind: "error" });
  };

  const deleteChat = () => {
    if (activeId == null) return;
    layout.backToTabs();
    void conversations.remove(activeId);
  };

  return (
    <>
      <div className="ta-head aia-head aia-head-stack">
        <button type="button" className="aia-back" onClick={() => layout.backToTabs()}>
          <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          {t("返回")}
        </button>
        <span className="aia-head-title">{t("本对话详情")}</span>
      </div>

      <div className="aia-body">
        <section className="aia-dt">
          <h3 className="aia-dt-h">{t("概况")}</h3>
          <Kv
            rows={[
              [t("开始时间"), overview.startedAt != null ? fmtRelativeWhen(overview.startedAt) : "—"],
              [t("轮数"), fmtInt(turns.length)],
              [t("模型"), model],
              [t("总用时"), overview.totalMs > 0 ? fmtElapsed(overview.totalMs) : "—"],
            ]}
          />
        </section>

        <section className="aia-dt">
          <h3 className="aia-dt-h">{t("用量")}</h3>
          <Kv
            rows={[
              [t("输入"), tokens(usage.inputTokens ?? 0)],
              [t("输出"), tokens(usage.outputTokens ?? 0)],
              ...((usage.reasoningTokens ?? 0) > 0 ? ([[t("推理"), tokens(usage.reasoningTokens ?? 0)]] as [string, string][]) : []),
              [t("缓存"), tokens(usage.cacheReadTokens ?? 0)],
              ...(cost ? ([[t("费用"), cost]] as [string, string][]) : []),
            ]}
          />
          <div className="aia-dt-h aia-dt-sub">
            <span>{t("上下文")}</span>
            <span className="aia-sp" />
            <span className="aia-n">
              {percent}% · {fmtInt(chat.usedTokens)} / {fmtInt(chat.capTokens)}
            </span>
          </div>
          <div
            className={`aia-meter${percent >= 90 ? " warn" : ""}`}
            role="meter"
            aria-label={t("上下文")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <i style={{ width: `${percent}%` }} />
          </div>
          {meterGap && ctxTotals && (
            <p className="aia-dt-note">
              {ctxTotals.total > chat.usedTokens
                ? t("这里只算对话内容；下面的模型上下文还包括给 AI 的说明和工具")
                : t("这里按存下的全部对话估算；下面的模型上下文只算 AI 实际收到的部分")}
            </p>
          )}
          <div className="aia-dt-acts">
            <button type="button" className="aia-link" disabled={!chat.canCompact} onClick={() => chat.compactNow()}>
              {chat.compacting ? t("压缩中…") : t("立即压缩")}
            </button>
          </div>
        </section>

        <ModelContextSection onTotals={setCtxTotals} />
      </div>

      <div className="aia-foot">
        <button type="button" className="aia-link" disabled={activeId == null} onClick={() => void exportChat()}>
          <Download size={14} strokeWidth={1.75} aria-hidden />
          {t("导出整段对话…")}
        </button>
        <span className="aia-sp" />
        <button type="button" className="aia-link danger" disabled={activeId == null} onClick={deleteChat}>
          <Trash2 size={14} strokeWidth={1.75} aria-hidden />
          {t("删除对话")}
        </button>
      </div>
    </>
  );
};
