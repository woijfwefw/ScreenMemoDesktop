/**
 * 动态页各个渲染器共用的零件：类型（RowCtx / RowActions）、格式化、交给大图查看器的帧（带逐图描述）、
 * 缩略图按钮、应用图标、删除确认、连续待归纳的折叠行。
 *
 * 渲染器：日记卡片 ./JournalCard.tsx、右侧详情抽屉 ./Drawer.tsx，
 * 都读 ./eventVM.ts 的视图模型。样式在 ../dynamics.css（dy- 前缀）。
 */
import { Fragment, memo, useEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { AppIcon } from "../../timeline/TodayAside";
import type { AppPalette } from "../../timeline/appColor";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { currentLang, t, tf, useT } from "../../i18n";
import {
  appShares,
  cleanTitles,
  describeRanges,
  evenPick,
  fmtPct,
  hasFrameCount,
  imageDescriptionsOf,
  mergedShares,
  parseStructured,
  rangeOfFrame,
  segFrames,
  titleCounts,
  type AiRange,
  type AppShare,
  type DescRange,
  type FoldEntry,
  type SegState,
} from "./model";
import type { CatVM } from "./eventVM";

/* ---------------- 共享类型 ---------------- */

/** 全部行共用、很少变化的上下文：变了才整表重画 */
export type RowCtx = {
  /** 当天有 ≥2 种状态：待归纳的行挂状态签 */
  mixed: boolean;
  aiReady: boolean;
  /** 批量 / 单段归纳 / 合并进行中：现在归纳、重试、强制合并都不可点 */
  busy: boolean;
  palette: AppPalette;
  /** 没分到颜色的应用（并进「其他」）的灰：与时间线活动条同一个 */
  otherColor: string;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
};

/** 打开详情时要直接看的地方：经过里的某一步（卡片上的时间节点）/ 合并前的原始事件（「合并 N 段」） */
export type DrawerTarget = { step?: number; section?: "originals" };

export type RowActions = {
  /** 点卡片：选中并打开右侧详情；点已选中的那一张（没有 target）= 关闭 */
  onSelect: (id: number, target?: DrawerTarget) => void;
  /** 收起 / 展开（日记卡片 ↔ 一行；清单两行 ↔ 一行） */
  onToggle: (id: number) => void;
  /** list = 这张图所在的那组截图（同样带描述），查看器拿来 ←/→ 翻页 */
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
  onAskDelete: (id: number | null, returnFocus?: boolean) => void;
  onDelete: (seg: SegmentRow) => void;
  onRetry: (seg: SegmentRow) => void;
  onGenerate: (segs: SegmentRow[]) => void;
  onForceMerge: (seg: SegmentRow) => void;
  onGoAi: () => void;
  /** 折叠的展开状态按成员段记（折叠的 key 随首末段变化，按 key 记会在列表刷新时自己收起） */
  onExpandFold: (ids: number[]) => void;
  onCollapseFold: (ids: number[], key: string) => void;
};

/* ---------------- 格式化 ---------------- */

const pad2 = (n: number) => String(n).padStart(2, "0");
export const fmtHm = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
export const fmtHms = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
export const fmtNum = (n: number) => n.toLocaleString("en-US");
export const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);
/** $0.2134 / $0.0071 / $0.000001：一分钱以上 4 位小数，以下保留两位有效数字 */
export const fmtUsd = (n: number) => (n >= 0.01 ? n.toFixed(4) : n >= 1e-6 ? String(+n.toPrecision(2)) : n.toFixed(6));
export const minutesOf = (seg: Pick<SegmentRow, "startTime" | "endTime">) =>
  Math.max(1, Math.round((seg.endTime - seg.startTime) / 60_000));
/** 「48 分钟」 */
export const durLabel = (seg: Pick<SegmentRow, "startTime" | "endTime">) => tf("{m} 分钟", { m: minutesOf(seg) });

/** 帧数字样：有后端聚合写「48 帧」，没有就老实写「15 张样本」 */
export const framesLabel = (seg: SegmentRow) =>
  hasFrameCount(seg) ? tf("{n} 帧", { n: fmtNum(seg.frameCount!) }) : tf("{n} 张样本", { n: seg.samplesTotal });

const STATE_WORD: Record<SegState, string> = {
  done: "已归纳",
  merging: "合并中",
  pending: "待归纳",
  queued: "排队中",
  running: "归纳中",
  failed: "归纳失败",
  empty: "空摘要",
};
export const stateWord = (s: SegState) => t(STATE_WORD[s]);

/** 读屏标签里「时间 状态：标题」的冒号：英文用半角加空格 */
export const colon = () => (currentLang() === "en" ? ": " : "：");

export const stop = (fn: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  fn();
};

/** 类别标签的显示文字：语言无关的键过 t()，老数据的中文标签原样 */
export const catText = (c: CatVM) => (c.i18n ? t(c.label) : c.label);

/** 「Google Chrome 54% · Electron 26% · ChatGPT 13%」 */
export const sharesTitle = (shares: AppShare[], appName: (id: string | null) => string) =>
  shares.map((s) => `${appName(s.appId)} ${fmtPct(s.pct)}`).join(" · ");

/** 卡片上的点击：点到子控件（缩略图、节点、按钮）或删除确认里时不算点卡片 */
export function cardClick(e: MouseEvent<HTMLElement>, fn: () => void) {
  const el = e.target as HTMLElement;
  if (el.closest(".dy-confirm")) return;
  const btn = el.closest("button, a, input");
  if (btn && !btn.classList.contains("dy-main")) return;
  fn();
}

/* ---------------- 交给大图查看器的帧 ---------------- */

/** 按时间排好的样本 + 逐图描述覆盖的范围 + 帧 id → 描述 */
export type DescSource = { ordered: FrameRow[]; ranges: DescRange[]; descByFrame: Map<string, string> };

const DESC = new WeakMap<SegmentRow, DescSource>();
/** 一段（界面拿到的那几十张样本）的描述来源：按段对象缓存，卡片和详情共用 */
export function descSourceOf(seg: SegmentRow): DescSource {
  const hit = DESC.get(seg);
  if (hit) return hit;
  const src = descSource(seg, seg.samples);
  DESC.set(seg, src);
  return src;
}
/** 任意一组样本（详情里的全部截图）配上这一段的逐图描述 */
export function descSource(seg: SegmentRow, samples: readonly FrameRow[]): DescSource {
  const d = describeRanges(samples, imageDescriptionsOf(parseStructured(seg.result?.structuredJson)));
  return { ordered: d.ordered, ranges: d.ranges, descByFrame: d.byFrameId };
}

/**
 * 交给大图查看器的帧：带上这张图的 AI 描述、模型，以及这条描述覆盖的范围（aiRange：首末两张的时间 + 张数，
 * 查看器写「14:21:15 – 14:22:16 · 4 张共用」）。src.ordered 是按时间排好的样本，f 必须是其中的对象。
 */
export function viewerFrame(seg: SegmentRow, src: DescSource, f: FrameRow): FrameRow & { aiRange?: AiRange } {
  const desc = src.descByFrame.get(String(f.id)) ?? null;
  const r = desc ? rangeOfFrame(src.ranges, src.ordered.indexOf(f)) : null;
  const a = r ? src.ordered[r.from - 1] : undefined;
  const b = r ? src.ordered[r.to - 1] : undefined;
  return {
    ...f,
    aiDescription: desc,
    aiProvider: seg.result?.aiProvider ?? null,
    aiModel: seg.result?.aiModel ?? null,
    ...(r && a && b ? { aiRange: { from: a.capturedAt, to: b.capturedAt, n: r.to - r.from + 1 } } : {}),
  };
}

/** 打开大图：这一张 + 同一组的全部截图（←/→ 翻页，每张带自己的 AI 描述） */
export function openInViewer(seg: SegmentRow, src: DescSource, f: FrameRow, open: RowActions["onOpenFrame"]) {
  const at = src.ordered.find((x) => x.id === f.id) ?? f;
  open(
    viewerFrame(seg, src, at),
    src.ordered.map((x) => viewerFrame(seg, src, x)),
  );
}

/** 帧 id → 样本；不在界面拿到的那几十张里时取 id 最近的一张（截图 id 随时间递增） */
export function frameById(ordered: readonly FrameRow[], id: string): FrameRow | undefined {
  const exact = ordered.find((f) => String(f.id) === id);
  if (exact || !ordered.length) return exact;
  const n = Number(id);
  if (!Number.isFinite(n)) return undefined;
  let best = ordered[0];
  for (const f of ordered) if (Math.abs(f.id - n) < Math.abs(best.id - n)) best = f;
  return best;
}

/* ---------------- 小零件 ---------------- */

/** 一张缩略图（按钮：点开大图）。tabIndex 默认 -1：卡片上的截图不进 Tab 顺序，键盘用 Space 看大图 */
export function Thumb({
  frame,
  appName,
  onOpen,
  className,
  maxDim = 256,
  tabIndex = -1,
  hasDesc,
  children,
}: {
  frame: FrameRow;
  appName: (id: string | null) => string;
  onOpen: (f: FrameRow) => void;
  className?: string;
  maxDim?: number;
  tabIndex?: number;
  hasDesc?: boolean;
  children?: ReactNode;
}) {
  const label = `${fmtHms(frame.capturedAt)} · ${appName(frame.appId)} · ${hasDesc ? t("点击查看大图与 AI 描述") : t("点击查看大图")}`;
  return (
    <button
      type="button"
      className={`dy-ph${className ? ` ${className}` : ""}`}
      tabIndex={tabIndex}
      title={label}
      aria-label={label}
      onClick={stop(() => onOpen(frame))}
    >
      <FrameThumbnail frame={frame} maxDim={maxDim} />
      {children}
    </button>
  );
}

/** 应用图标一排：前 max 个 + 「+N」（悬停看全部应用与占比） */
export function AppIcons({ shares, ctx, max = 3, size = 16 }: { shares: AppShare[]; ctx: RowCtx; max?: number; size?: number }) {
  const ids = shares.filter((s) => s.appId).map((s) => s.appId!);
  if (!ids.length) return null;
  return (
    <span className="dy-icons" title={sharesTitle(shares, ctx.appName)}>
      {ids.slice(0, max).map((id) => (
        <AppIcon key={id} id={id} icons={ctx.icons} name={ctx.appName(id)} size={size} />
      ))}
      {ids.length > max && <span className="dy-more">+{ids.length - max}</span>}
    </span>
  );
}

/** 「Claude 70% · Telegram 23% · ChatGPT 1% · +4」 */
export function SharesText({ shares, appName }: { shares: AppShare[]; appName: (id: string | null) => string }) {
  const top = shares.slice(0, 3);
  const more = shares.length - top.length;
  return (
    <span className="dy-shares">
      {top.map((s, i) => (
        <Fragment key={s.appId ?? "\u0000"}>
          {i > 0 && " · "}
          {appName(s.appId)} <span className="p">{fmtPct(s.pct)}</span>
        </Fragment>
      ))}
      {more > 0 && <span className="p"> · +{more}</span>}
    </span>
  );
}

/** 没有归纳正文的行（待归纳 / 失败 / 空摘要）的第二行：帧数 · 应用占比 · 窗口标题 */
export function rawLine(seg: SegmentRow, appName: (id: string | null) => string) {
  const shares = appShares(seg);
  const wins = cleanTitles(titleCounts([seg]), appName, 3).map((w) => w.title);
  return { shares, wins };
}

/* ---------------- 删除确认：浮在卡片右上，不改布局 ---------------- */

export function ConfirmPill({
  start,
  onCancel,
  onConfirm,
  inline,
}: {
  start: number;
  onCancel: (returnFocus: boolean) => void;
  onConfirm: () => void;
  /** 详情页脚里：跟在按钮后面排，不浮起来 */
  inline?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      // 点到别的控件：焦点交给它；点到空白处：焦点回到这一行（不掉到 <body>）
      const focusable = (e.target as Element | null)?.closest?.("button, a[href], input, textarea, select, [tabindex], [data-seg]");
      onCancel(!focusable);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
    // 只在出现时挂一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      ref={ref}
      className={`dy-confirm${inline ? " inline" : ""}`}
      role="alertdialog"
      aria-label={t("删除确认")}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel(true);
        } else if (e.key === "Tab") {
          // 焦点只在「取消 / 删除」之间来回（alertdialog），Tab 不会把它留在背后的行上
          e.preventDefault();
          e.stopPropagation();
          (document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current)?.focus();
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          // 别让详情 / 列表把它当成换一条
          e.stopPropagation();
        }
      }}
    >
      <span className="q">
        {tf("删除 {time} 这一段？", { time: fmtHm(start) })}
        <span className="k">{t("截图会保留")}</span>
      </span>
      <button type="button" className="dy-link quiet" ref={cancelRef} onClick={() => onCancel(true)}>
        {t("取消")}
      </button>
      <button type="button" className="dy-link danger" ref={confirmRef} onClick={onConfirm}>
        {t("删除")}
      </button>
    </div>
  );
}

/* ---------------- 连续待归纳：折叠行 / 展开后的小标题 ---------------- */

function foldStats(fold: FoldEntry, appName: (id: string | null) => string) {
  const segs = fold.rows.map((r) => r.seg);
  const start = Math.min(...segs.map((s) => s.startTime));
  const end = Math.max(...segs.map((s) => s.endTime));
  const frames = segs.reduce((n, s) => n + segFrames(s), 0);
  const counted = segs.every(hasFrameCount);
  const chrono = [...segs].sort((a, b) => a.startTime - b.startTime);
  const thumbs = chrono.flatMap((s) => evenPick([...s.samples].sort((a, b) => a.capturedAt - b.capturedAt), 2));
  return {
    segs,
    start,
    end,
    frames,
    counted,
    thumbs,
    shares: mergedShares(segs),
    titles: cleanTitles(titleCounts(segs), appName, 4).map((x) => x.title),
  };
}

/**
 * 连续 ≥3 段待归纳折成一行（日记：凹一档的虚线卡片；清单：一行）。点它展开成逐段的行；
 * 它不会被选中（没有详情可看）。
 */
export const DyFold = memo(function DyFold({ fold, tabStop, ctx, actions }: {
  fold: FoldEntry;
  tabStop: boolean;
  ctx: RowCtx;
  actions: RowActions;
}) {
  useT();
  const { appName } = ctx;
  const st = foldStats(fold, appName);
  const n = st.segs.length;
  const mins = Math.max(1, Math.round((st.end - st.start) / 60_000));
  const meta = `${tf("约 {m} 分钟", { m: mins })} · ${st.counted ? tf("{n} 帧", { n: fmtNum(st.frames) }) : tf("{n} 张样本", { n: st.frames })}`;
  const thumbs = evenPick(st.thumbs, 3);
  const open = (f: FrameRow) => actions.onOpenFrame(f, st.thumbs);
  return (
    <li className="dy-li">
      <div
        className="dy-card is-row is-fold"
        data-fold={fold.key}
        data-members={st.segs.map((s) => s.id).join(" ")}
        data-t0={st.start}
        data-t1={st.end}
        onClick={(e) => cardClick(e, () => actions.onExpandFold(st.segs.map((s) => s.id)))}
      >
        <div className="dy-gut">
          <span className="dy-t0">{fmtHm(st.start)}</span>
          <span className="dy-t1">– {fmtHm(st.end)}</span>
        </div>
        <button
          type="button"
          className="dy-main"
          data-key={`f:${fold.key}`}
          tabIndex={tabStop ? 0 : -1}
          aria-expanded={false}
          aria-label={`${fmtHm(st.start)}–${fmtHm(st.end)} ${tf("{n} 段待归纳", { n })}${colon()}${st.titles.join(" · ") || sharesTitle(st.shares, appName)}`}
        >
          <span className="dy-cl1">
            <span className="dy-stl pend">
              <i aria-hidden />
              {tf("{n} 段待归纳", { n })}
            </span>
            <span className="m">{meta}</span>
          </span>
          <span className="dy-cl2">
            <SharesText shares={st.shares} appName={appName} />
            {st.titles.length > 0 && <span className="w">{` · ${t("窗口")}：${st.titles.join("、")}`}</span>}
          </span>
        </button>
        <div className="dy-minis">
          {thumbs.map((f) => (
            <Thumb key={f.id} frame={f} appName={appName} onOpen={open} maxDim={160} />
          ))}
        </div>
        <div className="dy-ctl">
          {ctx.aiReady && !ctx.busy && (
            <button
              type="button"
              className="dy-btn"
              tabIndex={tabStop ? 0 : -1}
              title={tf("只归纳这 {n} 段", { n })}
              onClick={stop(() => actions.onGenerate(st.segs))}
            >
              {t("立即归纳")}
            </button>
          )}
        </div>
      </div>
    </li>
  );
});

export function DyFoldBar({ fold, ctx, actions }: { fold: FoldEntry; ctx: RowCtx; actions: RowActions }) {
  useT();
  const n = fold.rows.length;
  return (
    <li className="dy-li dy-li-foldbar">
      <div className="dy-foldbar" data-fold={fold.key}>
        <span className="dy-stl pend">
          <i aria-hidden />
          {tf("{n} 段待归纳", { n })}
        </span>
        <button
          type="button"
          className="dy-link quiet"
          onClick={() =>
            actions.onCollapseFold(
              fold.rows.map((r) => r.seg.id),
              fold.key,
            )
          }
        >
          {t("收起")}
        </button>
        {ctx.aiReady && !ctx.busy && (
          <button type="button" className="dy-link" onClick={() => actions.onGenerate(fold.rows.map((r) => r.seg))}>
            {t("立即归纳")}
          </button>
        )}
      </div>
    </li>
  );
}
