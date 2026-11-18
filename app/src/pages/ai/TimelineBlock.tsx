/**
 * D03 fix2 · AI 放的时间带（```timeline-v1 块，§2–§3.2）：AnswerMarkdown 的 CodeView 遇到这种围栏交给这里。
 *
 * - 只在正文（AnswerTurnValue.numbered）里、这条回答第一个块（nth = 0、和模型认的块同一份原文）上画；推理 / 压缩摘要里的块、
 *   第二个起的块什么都不画（不露 JSON）。范围、覆盖、轴都在 useTurnStrip 的模型里（块的范围 ?? 查询窗口，62 天上限）。
 * - 围栏没闭合、这一轮还在跑 → 同尺寸骨架（aria-busy、「正在画时间带…」）；闭合后覆盖没回来（含还没进视口）→ 同一个骨架；
 *   回来是 null（老后端 / 区间里一帧都没有 / tooMany）或范围和查询窗口都没有 → 整块消失。
 * - 来源跟着时间带走：时间带真的画出来了时（这里挂上 .aim-tlb 就登记 stripMountStore，TurnAnchor 看登记让位），页脚「来源 ›」/ S 键 / 点带展开的来源头 + 48px 带 + 来源列表都在这个块里原地展开
 *   （和原来 TurnAnchor 的夹心一样，带是同一个实例，展开 / 收起不重挂）；右栏开着时在右栏看；运行中不展开、带不可点。
 * 根是 div.aim-tlb（放在 .aim-md 里；answer.css 把正文的元素样式排除在它外面，隐私的「还原」规则也认它）。
 */
import { useLayoutEffect, useRef, type FC } from "react";
import { t, useT } from "../../i18n";
import { useAiPage, useStoreSelector } from "./context";
import { blockKey } from "./timelineFence";
import { registerStripMount, stripVisible, useTurnStrip } from "./useTurnStrip";
import { TurnTimeStrip } from "./TimeStrip";
import { AnchorBody, AnchorHead, useSourcesReveal } from "./TurnAnchor";
import { sourceStripStore, useHasSources, useToggleAnswerSources } from "./AnswerFooter";
import { useAnswerTurn } from "./useEvidence";

export const TimelineBlock: FC<{ code: string; open: boolean; nth: number }> = ({ code, open, nth }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  const model = useTurnStrip();
  const turnId = model?.turnId ?? "";
  const running = model?.running ?? false;
  const stripOpen = useStoreSelector(sourceStripStore, (state) => !!state[turnId]);
  const hasSources = useHasSources(turnId);
  const toggle = useToggleAnswerSources();
  const rootRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // 这一块是不是模型认的那个块：正文、第一个、原文对得上。模型认的块没闭合（流式中，key 恒为 "open"）→ 这里也得是没闭合的；
  // 模型认的块闭合了 → 比原文（流式中闭合行刚写出来、显示时还被当成半截围栏藏着，这里 open 仍为 true：照样按原文认，不闪掉一下）
  const block = model?.block ?? null;
  const same = !!block && (block.open ? open && running : block.key === blockKey(code));
  const mine = !!turn?.numbered && nth === 0 && same;
  const visible = mine && stripVisible(model);
  const sourcesOpen = visible && stripOpen && !page.layout.asideOpen && !running;
  useSourcesReveal({ turnId, sourcesOpen, running, rootRef, headingRef });
  // 真的画出 .aim-tlb 时登记（stripMountStore）：TurnAnchor 只在这时让位，裸时间、范围条也只在这时用带的轴
  const rendered = visible && !!model?.block;
  useLayoutEffect(() => (rendered && turnId ? registerStripMount(turnId) : undefined), [rendered, turnId]);

  if (!rendered || !model?.block) return null;
  const busy = model.block.open;
  return (
    <div
      ref={rootRef}
      className="aim-tlb"
      data-mode={sourcesOpen ? "sources" : "done"}
      role={sourcesOpen ? "region" : busy ? "group" : undefined}
      aria-label={sourcesOpen ? t("本回答的来源") : busy ? t("正在画时间带…") : undefined}
      aria-busy={busy || undefined}
    >
      {sourcesOpen ? <AnchorHead turnId={turnId} hint={!!model.axis} headingRef={headingRef} /> : null}
      {/* 完成态点带 = 页脚「来源 ›」：页脚不出按钮（没有来源）、正文还在流时带子不可点 */}
      <TurnTimeStrip mode={sourcesOpen ? "sources" : "done"} onOpenSources={hasSources && !running ? () => toggle(turnId) : undefined} />
      {sourcesOpen ? <AnchorBody rootRef={rootRef} /> : null}
    </div>
  );
};
