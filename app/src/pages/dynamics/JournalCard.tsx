/**
 * 日记卡片（默认视图）：一段一张卡片——左边时间槽（开始 / 结束 / 时长 / 应用 / 合并 N 段），中间标题 + 正文
 * （最多 4 行）+ 时间节点（最多两排）+ 敏感操作（一行），右边代表截图拼贴。点卡片任意处打开右侧详情。
 *
 * 收起（单张收起或「全部收起」）= 一行：时间 · 标题 + 正文第一句 · 标签 / 合并 / 敏感操作 · 小缩略图。
 * 待归纳 / 失败 / 空摘要的段始终是一行（各自的状态、错误、窗口标题和动作）；归纳中是带流式正文的卡片。
 * 逐图描述不在卡片上：点截图在大图查看器里看。
 */
import { memo, useLayoutEffect, useMemo, useRef, type MouseEvent } from "react";
import { ChevronDown, GitMerge, PanelRightClose, PanelRightOpen, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { Spinner } from "../../ui/Spinner";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import type { AskAiContext } from "../ai/types";
import { AiAssistantIcon } from "../../shell/AiIcon";
import { currentLang, t, tf, useT } from "../../i18n";
import "../../timeline/aiEntry.css";
import { appShares, evenPick, firstLine, isRiskyAction, keyActionLabel, segFrames, type SegState } from "./model";
import { eventVMOf, type EventVM } from "./eventVM";
import { fitBoxes } from "./fit";
import {
  AppIcons,
  ConfirmPill,
  SharesText,
  Thumb,
  cardClick,
  colon,
  descSourceOf,
  durLabel,
  fmtHm,
  frameById,
  framesLabel,
  openInViewer,
  rawLine,
  stateWord,
  stop,
  type RowActions,
  type RowCtx,
} from "./Row";

export type CardProps = {
  seg: SegmentRow;
  state: SegState;
  /** 已归纳 / 归纳中的段：展开成卡片还是收成一行 */
  open: boolean;
  /** 右侧详情正在看它 */
  selected: boolean;
  confirm: boolean;
  tabStop: boolean;
  /** 只有正在归纳的那一行拿到流式文本（其余 memo 行不跟着重画） */
  streaming?: string;
  /** 正在合并时的阶段文案 */
  mergeText?: string;
  ctx: RowCtx;
  actions: RowActions;
  /** 可选「问 AI」（已归纳的段，悬停 / 键盘聚焦时出现）：Dynamics 用 segmentAskContext 拼上下文交给 App。要稳定引用（卡片是 memo 的） */
  onAskAi?: (seg: SegmentRow) => void;
};

/**
 * 「问 AI」带去 AI 页的上下文：这一段的 id、日期、起止和标题（已归纳才有），外加一张代表截图当上下文卡的缩略图。
 * 只带 id 和显示用的字段；真正发给模型的内容由 AI 页按守卫规则（segmentExclusion / aiFrames）现取。
 * day = 这一段列在哪一天（动态页正在看的那天）。
 */
export function segmentAskContext(seg: SegmentRow, day: string, appName: (id: string | null) => string): AskAiContext {
  const vm = seg.status === "completed" && seg.result ? eventVMOf(seg, appName) : null;
  const title = vm?.title?.trim() || undefined;
  const cover = coverFrames(vm, descSourceOf(seg).ordered, 1)[0];
  return {
    source: "dynamics",
    kind: "segment",
    segment: { day, id: seg.id, title },
    start: seg.startTime,
    end: seg.endTime,
    at: seg.startTime,
    title,
    frames: cover ? [cover] : undefined,
  };
}

/** 卡片右侧控件列里的「问 AI」（同「详情」：悬停 / 键盘聚焦这张卡片时出现） */
export function AskAiBtn({ seg, tabIndex, onAskAi }: { seg: SegmentRow; tabIndex: number; onAskAi: (seg: SegmentRow) => void }) {
  return (
    <button
      type="button"
      className="dy-ib dy-ask"
      tabIndex={tabIndex}
      aria-label={t("问 AI")}
      title={t("就这段动态问 AI")}
      onClick={stop(() => onAskAi(seg))}
    >
      <AiAssistantIcon size={15} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** 代表截图：模型挑的（老格式按描述推出来的），不在界面拿到的样本里时取 id 最近的一张；不够就均匀补 */
export function coverFrames(vm: EventVM | null, ordered: readonly FrameRow[], n = 3): FrameRow[] {
  const out: FrameRow[] = [];
  for (const f of vm?.frames ?? []) {
    const hit = frameById(ordered, f.frameId);
    if (hit && !out.includes(hit)) out.push(hit);
    if (out.length >= n) return out;
  }
  for (const f of evenPick(ordered, n + out.length)) {
    if (out.length >= n) break;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

/** 正文的第一句（收起的一行、清单行用；放不下由 CSS 省略） */
export const firstSentence = (vm: EventVM) => (vm.narrative[0] ?? "").replace(/\s+/g, " ").trim();

/** 流式文本：第一行是标题，其余是正文（v2 的预览是「标题\n正文」） */
export function splitStream(text: string | undefined): { title: string; body: string } {
  const s = (text ?? "").replace(/\r\n?/g, "\n").trimStart();
  const i = s.indexOf("\n");
  if (i < 0) return { title: s.trim(), body: "" };
  return { title: s.slice(0, i).trim(), body: s.slice(i + 1).replace(/\s+/g, " ").trim() };
}

function CardChevron({ open, tabIndex, onClick }: { open: boolean; tabIndex: number; onClick: () => void }) {
  return (
    <button
      type="button"
      className="dy-ib dy-chev"
      tabIndex={tabIndex}
      aria-label={open ? t("收起") : t("展开")}
      title={open ? `${t("收起")}（←）` : `${t("展开")}（→）`}
      onClick={stop(onClick)}
    >
      <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/**
 * 「详情」：点卡片任意处都会打开右侧详情，但这个动作在卡片上要看得见（否则最显眼的收起箭头会被当成主操作）。
 * 悬停 / 键盘聚焦时出现，选中的那张一直在（变成「关闭详情」）。
 */
export function DetailsBtn({ id, selected, tabIndex, actions }: { id: number; selected: boolean; tabIndex: number; actions: RowActions }) {
  const label = selected ? t("关闭详情") : t("查看详情");
  return (
    <button
      type="button"
      className={`dy-ib dy-open${selected ? " on" : ""}`}
      tabIndex={tabIndex}
      aria-label={label}
      title={selected ? `${label}（Esc）` : `${label}（Enter）`}
      onClick={stop(() => actions.onSelect(id))}
    >
      {selected ? <PanelRightClose size={15} strokeWidth={1.75} aria-hidden /> : <PanelRightOpen size={15} strokeWidth={1.75} aria-hidden />}
    </button>
  );
}

/** 标题里已经说了的类别不再当标签重复（「离开电脑」+「离开」） */
export const tagsFor = (cats: readonly { label: string; i18n: boolean }[], title: string, n: number) =>
  cats
    .map((c) => (c.i18n ? t(c.label) : c.label))
    .filter((label) => label && !title.includes(label))
    .slice(0, n)
    .join(" · ");

function DeleteBtn({ id, on, tabIndex, actions }: { id: number; on: boolean; tabIndex: number; actions: RowActions }) {
  return (
    <button
      type="button"
      className={`dy-ib dy-del${on ? " on" : ""}`}
      tabIndex={tabIndex}
      aria-label={t("删除这一段")}
      title={`${t("删除这一段")}（Delete）`}
      onClick={stop(() => actions.onAskDelete(id))}
    >
      <Trash2 size={15} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

export const JournalCard = memo(function JournalCard({ seg, state, open, selected, confirm, tabStop, streaming, mergeText, ctx, actions, onAskAi }: CardProps) {
  useT();
  const { appName } = ctx;
  const doneLike = state === "done" || state === "merging";
  const vm = doneLike ? eventVMOf(seg, appName) : null;
  const shares = useMemo(() => appShares(seg), [seg]);
  const src = descSourceOf(seg);
  const openFrame = (f: FrameRow) => openInViewer(seg, src, f, actions.onOpenFrame);
  const covers = useMemo(() => coverFrames(vm, src.ordered, 3), [vm, src.ordered]);
  const tab = tabStop ? 0 : -1;
  const chipsRef = useRef<HTMLDivElement>(null);
  const flagsRef = useRef<HTMLDivElement>(null);
  const card = (doneLike && vm) || state === "running";
  const full = card && (open || state === "running");

  // 节点两排 / 敏感操作一行：内容变了、刚展开或换了界面语言（「+N 步」的字）时量一次（宽度变化由页面统一重量）
  const uiLang = currentLang();
  useLayoutEffect(() => {
    if (!full) return;
    fitBoxes([chipsRef.current, flagsRef.current].filter((x): x is HTMLDivElement => !!x));
  }, [full, vm, uiLang]);

  const nOrig = vm?.originals.length ?? 0;
  const mergedCount = nOrig > 0 ? nOrig : 0;
  const label = (title: string) =>
    `${fmtHm(seg.startTime)}–${fmtHm(seg.endTime)} ${state === "merging" && mergeText ? mergeText : stateWord(state)}${colon()}${title}`;
  const mainProps = {
    type: "button" as const,
    className: "dy-main",
    id: `dy-main-${seg.id}`,
    "data-key": `s:${seg.id}`,
    tabIndex: tab,
    // 选中 = 右侧详情在看它（aria-current）；不写 aria-expanded：卡片自己的展开 / 收起不是这个按钮管的
    "aria-controls": selected ? "dy-drawer" : undefined,
    "aria-current": selected ? ("true" as const) : undefined,
  };
  const rootProps = {
    id: `dy-row-${seg.id}`,
    "data-seg": seg.id,
    "data-t0": seg.startTime,
    "data-t1": seg.endTime,
    onClick: (e: MouseEvent<HTMLDivElement>) => cardClick(e, () => actions.onSelect(seg.id)),
  };
  const stCls = `${state === "running" ? "is-run" : state === "failed" || state === "empty" ? "is-fail" : `is-${state}`}${vm?.idle ? " is-idle" : ""}`;
  const lang = vm?.lang;
  const sel = selected ? " is-selected" : "";
  const confirmPill = confirm && (
    <ConfirmPill
      start={seg.startTime}
      onCancel={(returnFocus) => actions.onAskDelete(null, returnFocus)}
      onConfirm={() => actions.onDelete(seg)}
    />
  );
  const mergeBtn = mergedCount > 0 && (
    <button
      type="button"
      className="dy-mg"
      tabIndex={-1}
      title={seg.mergeDecisionReason ?? t("由相邻的同一事件合并而来")}
      onClick={stop(() => actions.onSelect(seg.id, { section: "originals" }))}
    >
      <GitMerge size={13} strokeWidth={1.75} aria-hidden />
      <span>{tf(seg.mergeForced ? "强制合并 {n} 段" : "合并 {n} 段", { n: mergedCount })}</span>
    </button>
  );

  /* ---------- 卡片（已归纳 / 合并中 / 归纳中，展开） ---------- */
  if (full) {
    const live = state === "running" ? splitStream(streaming) : null;
    const title = live ? live.title || t("归纳中") : vm!.title;
    const tags = vm ? tagsFor(vm.cats, title, 3) : "";
    const narrative = live ? live.body : vm!.narrative.join(" ");
    const chips = vm?.chips ?? [];
    const flags = vm?.flags ?? [];
    return (
      <li className="dy-li">
        <div className={`dy-card is-open ${stCls}${sel}`} {...rootProps}>
          <div className="dy-gut">
            <span className="dy-t0">{fmtHm(seg.startTime)}</span>
            <span className="dy-t1">– {fmtHm(seg.endTime)}</span>
            <span className="dy-dur">{durLabel(seg)}</span>
            <AppIcons shares={shares} ctx={ctx} />
            {mergeBtn}
          </div>
          <div className="dy-body">
            <button {...mainProps} aria-label={label(title)}>
              <span className="dy-hd">
                <span className="dy-ttl" title={title} lang={lang}>
                  {title}
                </span>
                {tags && <span className="dy-tags">{tags}</span>}
              </span>
              {live ? (
                <span className="dy-nar is-stream">
                  {narrative || t("模型正在分析这一段的截图…")}
                  <span className="dy-caret" aria-hidden />
                </span>
              ) : (
                narrative && (
                  <span className="dy-nar" lang={lang}>
                    {narrative}
                  </span>
                )
              )}
            </button>
            {chips.length > 0 && (
              <div className="dy-chips" ref={chipsRef} data-fit="2" data-fmt="chips">
                {chips.map((c) => (
                  <button
                    type="button"
                    key={c.stepIndex}
                    className="dy-chip"
                    data-fi
                    data-step={c.stepIndex}
                    tabIndex={-1}
                    title={t("在详情里查看这一步")}
                    onClick={stop(() => actions.onSelect(seg.id, { step: c.stepIndex }))}
                  >
                    <time>{fmtHm(c.at)}</time>
                    <span className="x">{c.label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  className="dy-chip more"
                  data-fmore
                  tabIndex={-1}
                  hidden
                  onClick={(e) => {
                    e.stopPropagation();
                    const first = e.currentTarget.parentElement?.querySelector<HTMLElement>("[data-fi][hidden]");
                    actions.onSelect(seg.id, { step: Number(first?.dataset.step ?? 0) });
                  }}
                >
                  {tf("+{n} 步", { n: chips.length })}
                </button>
              </div>
            )}
            {flags.length > 0 && (
              <div className={`dy-flags${flags.some((f) => isRiskyAction(f.type)) ? " risky" : ""}`} ref={flagsRef} data-fit="1" data-fmt="flags">
                <span className="lb">
                  <ShieldAlert size={13} strokeWidth={1.75} aria-hidden />
                  <b>{t("敏感操作")}</b>
                </span>
                {flags.map((f, i) => (
                  <span className="fi" data-fi key={i} title={[t(keyActionLabel(f.type)), f.app, f.detail].filter(Boolean).join(" · ")}>
                    {i > 0 && <span className="sep">· </span>}
                    {Number.isFinite(f.time) && <time>{fmtHm(f.time)}</time>}
                    {f.detail || t(keyActionLabel(f.type))}
                  </span>
                ))}
                <span className="more" data-fmore hidden>
                  · +{flags.length}
                </span>
              </div>
            )}
            {covers.length > 0 && (
              <div className="dy-mini">
                {covers.map((f) => (
                  <Thumb key={f.id} frame={f} appName={appName} onOpen={openFrame} maxDim={160} hasDesc={src.descByFrame.has(String(f.id))} />
                ))}
              </div>
            )}
          </div>
          <div className="dy-shots">
            {covers[0] && (
              <Thumb frame={covers[0]} appName={appName} onOpen={openFrame} className="cover" maxDim={480} hasDesc={src.descByFrame.has(String(covers[0].id))}>
                {seg.samplesTotal > 1 && <span className="plus c">+{seg.samplesTotal - 1}</span>}
              </Thumb>
            )}
            {covers.length > 1 && (
              <span className="dy-side">
                {covers.slice(1).map((f, i, arr) => (
                  <Thumb key={f.id} frame={f} appName={appName} onOpen={openFrame} maxDim={256} hasDesc={src.descByFrame.has(String(f.id))}>
                    {i === arr.length - 1 && seg.samplesTotal > covers.length && <span className="plus s">+{seg.samplesTotal - covers.length}</span>}
                  </Thumb>
                ))}
              </span>
            )}
          </div>
          <div className="dy-ctl">
            {state === "running" || state === "merging" ? (
              <span className="dy-spin" title={state === "merging" ? mergeText ?? t("合并中") : t("归纳中")}>
                <Spinner size={12} label={state === "merging" ? mergeText ?? t("合并中") : t("归纳中")} />
              </span>
            ) : (
              <>
                <CardChevron open tabIndex={tab} onClick={() => actions.onToggle(seg.id)} />
                <DetailsBtn id={seg.id} selected={selected} tabIndex={tab} actions={actions} />
                {onAskAi && doneLike && <AskAiBtn seg={seg} tabIndex={tab} onAskAi={onAskAi} />}
                <DeleteBtn id={seg.id} on={confirm} tabIndex={tab} actions={actions} />
              </>
            )}
          </div>
          {confirmPill}
        </div>
      </li>
    );
  }

  /* ---------- 一行：收起的已归纳段 ---------- */
  if (doneLike && vm) {
    const tags = tagsFor(vm.cats, vm.title, 2);
    return (
      <li className="dy-li">
        <div className={`dy-card is-row ${stCls}${sel}`} {...rootProps}>
          <div className="dy-gut">
            <span className="dy-t0">{fmtHm(seg.startTime)}</span>
            <span className="dy-t1">– {fmtHm(seg.endTime)}</span>
          </div>
          <button {...mainProps} aria-label={label(vm.title)}>
            <span className="dy-cl1">
              <b className="dy-ttl" title={vm.title} lang={lang}>
                {vm.title}
              </b>
              <span className="s" lang={lang}>
                {firstSentence(vm)}
              </span>
            </span>
            <span className="dy-cl2">
              <span className="m">{`${durLabel(seg)} · ${framesLabel(seg)}`}</span>
              {tags && <span className="tg">{` · ${tags}`}</span>}
              {mergedCount > 0 && <span className="tg">{` · ${tf("合并 {n} 段", { n: mergedCount })}`}</span>}
              {vm.flags.length > 0 && (
                <span className={vm.flags.some((f) => isRiskyAction(f.type)) ? "warn" : undefined}>{` · ${tf("敏感操作 {n}", { n: vm.flags.length })}`}</span>
              )}
            </span>
          </button>
          <div className="dy-minis">
            {covers.map((f) => (
              <Thumb key={f.id} frame={f} appName={appName} onOpen={openFrame} maxDim={160} />
            ))}
          </div>
          <div className="dy-ctl">
            {state === "merging" ? (
              <span className="dy-spin" title={mergeText ?? t("合并中")}>
                <Spinner size={12} label={mergeText ?? t("合并中")} />
              </span>
            ) : (
              <>
                <CardChevron open={false} tabIndex={tab} onClick={() => actions.onToggle(seg.id)} />
                <DetailsBtn id={seg.id} selected={selected} tabIndex={tab} actions={actions} />
                {onAskAi && <AskAiBtn seg={seg} tabIndex={tab} onAskAi={onAskAi} />}
                <DeleteBtn id={seg.id} on={confirm} tabIndex={tab} actions={actions} />
              </>
            )}
          </div>
          {confirmPill}
        </div>
      </li>
    );
  }

  /* ---------- 一行：待归纳 / 排队中 / 失败 / 空摘要 ---------- */
  const failLike = state === "failed" || state === "empty" || doneLike;
  const { wins } = rawLine(seg, appName);
  const err =
    state === "empty" || doneLike ? t("模型返回了空摘要") : t(firstLine(seg.error)) || t("失败");
  const head = failLike ? (
    <span className="dy-stl fail">
      <i aria-hidden />
      {state === "failed" ? t("归纳失败") : t("空摘要")}
    </span>
  ) : (
    <span className={`dy-stl pend${state === "queued" ? " q" : ""}`}>
      <i aria-hidden />
      {stateWord(state)}
    </span>
  );
  const thumbs = evenPick(src.ordered, 3);
  return (
    <li className="dy-li">
      <div className={`dy-card is-row ${failLike ? "is-fail" : stCls}${sel}`} {...rootProps}>
        <div className="dy-gut">
          <span className="dy-t0">{fmtHm(seg.startTime)}</span>
          <span className="dy-t1">– {fmtHm(seg.endTime)}</span>
        </div>
        <button {...mainProps} aria-label={label(failLike ? err : wins.join(" · ") || framesLabel(seg))}>
          <span className="dy-cl1">
            {head}
            {failLike ? (
              <span className="s err" title={seg.error ?? undefined}>
                {err}
              </span>
            ) : (
              <span className="m">{`${durLabel(seg)} · ${segFrames(seg) ? framesLabel(seg) : ""}`}</span>
            )}
          </span>
          <span className="dy-cl2">
            {failLike && <span className="m">{`${framesLabel(seg)} · `}</span>}
            <SharesText shares={shares} appName={appName} />
            {wins.length > 0 && <span className="w">{` · ${t("窗口")}：${wins.join("、")}`}</span>}
          </span>
        </button>
        <div className="dy-minis">
          {thumbs.map((f) => (
            <Thumb key={f.id} frame={f} appName={appName} onOpen={openFrame} maxDim={160} />
          ))}
        </div>
        <div className="dy-ctl">
          {failLike ? (
            <button
              type="button"
              className="dy-btn"
              tabIndex={tab}
              disabled={ctx.busy}
              title={ctx.busy ? t("正在归纳，稍后再试") : t("重新归纳这一段（R）")}
              onClick={stop(() => actions.onRetry(seg))}
            >
              <RotateCcw size={13} strokeWidth={2} aria-hidden />
              <span className="lb">{t("重试")}</span>
            </button>
          ) : (
            state === "pending" &&
            ctx.aiReady &&
            !ctx.busy && (
              <button type="button" className="dy-btn" tabIndex={tab} title={t("只归纳这一段（R）")} onClick={stop(() => actions.onGenerate([seg]))}>
                {t("立即归纳")}
              </button>
            )
          )}
          {state !== "queued" && <DeleteBtn id={seg.id} on={confirm} tabIndex={tab} actions={actions} />}
        </div>
        {confirmPill}
      </div>
    </li>
  );
});
