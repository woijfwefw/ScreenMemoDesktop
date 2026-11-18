/**
 * 回答正文里引用的截图（remarkFigures 在 AI 单独写成一行的引用处插 <sm-figs>，这里画）。D03：焦点裁切（规格 §3.4）。
 *
 * - 一组最多 2 张（FIGS_SHOWN）：两张并排、间距 --sp-3、各占半栏（704 栏 = 346×196，比例 354:200）；一张时整栏宽、高 ≤ 300。
 *   第三张起写「还有 n 张 · 逐张查看」，不在截图上叠「+N」。
 * - 每张是焦点裁切（FocusCrop）：以引用它的那一行 / 那一句的锚点词（data-anchors，remarkFigures 写的）在截图文字里的位置为中心，
 *   原图约 1:1.5–1:1.8 缩小，「5 小时 54 分」在栏里直接读得清；构图从命中上方的标题（应用名那一行）排起，上下边落在两行字之间。
 *   没有 OCR 框、压缩过的文件、锚点没有强命中（focusCrop.isStrongHit；本轮的截图文字检索词不算）→ 整张图 contain（单张按原图比例、
 *   高 ≤ 300；两张并排时同一个 354:200 的框）。裁切的读原图（FrameThumbnail source="original"），整张图读够用的缩略图（FocusCrop），
 *   带 ai-shot（暗色压暗走 --media-* 管线）。
 * - 整张图（button.aim-fig-media）是打开查看器的按钮、键盘入口；右上角常驻的放大键 .aim-fig-zoom 是它的兄弟节点（按钮里不套按钮），
 *   只给指针用（tabIndex -1、aria-hidden）。
 * - 图注：40×4 的当天位置刻度（珊瑚竖线 = 这张图在当天的哪个时刻）+ 时间 + 12px 应用图标 + 应用名。没有「图 N」、没有「在时间线中定位」
 *   （时间带和刻度承担定位）。没有应用 id 的帧只写时间，不写「未知」。
 * - 过滤：删了的 / 不显示的不出图，组底计数。整条回答最多 FIG_MAX 张大图（提示词按同一个常量告诉模型）：按单独一行的引用在正文里的
 *   先后数（before = 前面几组的 id，每组算它实际画出来的张数），句子 / 表格里的 chip 不占名额；名额用完的组退回成 chip。
 *   一张都没得出：单独一行的（它替换掉了原来的段落）退回成时刻 chip（「截图已删除」），其他的不出东西（正文里的 chip 已经写了）。
 * - 守卫还没结论：同尺寸的骨架，不加载任何像素、不能点（aria-busy）；文件读不出来：「截图读不出来」，不能点。
 * - 点图：timeline 的查看器（原图、缩放、← →、OCR、隐私遮挡都接好了），列表 = figureList；悬停联动：图、正文 chip、时间带钉子、
 *   右栏条目互相高亮（回答完成后）。
 */
import { useState, type FC } from "react";
import { ImageOff, Maximize2 } from "lucide-react";
import type { FrameRow } from "../../types";
import { t, tf, useT } from "../../i18n";
import { useAiPage } from "./context";
import { anchorKey } from "./anchors";
import { AppGlyph } from "./EvidencePreview";
import { dayStartOf, evidenceStamp, frameStamp } from "./dateFormat";
import type { Size } from "./focusCrop";
import { FocusCrop, frameShapeOf, wantsCrop } from "./FocusCrop.tsx";
import { TimeChip } from "./TimeChip";
import { FIG_MAX, FIGS_SHOWN } from "../../ai/renderLimits";
import { goneShotsText } from "./SourcesSection";
import { useAnswerTurn, useHoverLink, type AnswerTurnValue, type FrameStatus } from "./useEvidence";
import "./answer.css";

/** 一组最多出几张图（其余写「还有 n 张」）：两张并排（renderLimits，提示词按同一个常量写） */
export { FIGS_SHOWN };
/** 量不到外框时用的尺寸：两张并排（704 栏的一半减间距）、一张整栏 */
const PAIR_SIZE: Size = { w: 346, h: 196 };
const WIDE_SIZE: Size = { w: 704, h: 300 };
const WIDE = 16 / 9;
const DAY_MS = 24 * 3600_000;
const EMPTY: readonly string[] = [];
const NO_GROUPS: readonly (readonly number[])[] = [];

type Fig = { id: number; frame: FrameRow | undefined; status: FrameStatus | undefined };

const isGone = (status: FrameStatus | undefined) => status === "deleted" || status === "hidden";

export type FigureGroupProps = {
  /** 这一块里第一次出现的帧 id（按出现顺序） */
  ids: number[];
  /** 替换掉了原来的段落（单独一行的引用） */
  standalone?: boolean;
  /** 每张图的锚点词（引用它的那一行 / 那一句；remarkFigures 的 data-anchors） */
  anchors?: Readonly<Record<string, readonly string[]>>;
  /** 正文里前面几组的 id（remarkFigures 的 data-before）：算整条回答的 FIG_MAX 名额还剩几张 */
  before?: readonly (readonly number[])[];
};

/**
 * 这一组还能画几张大图：整条回答最多 FIG_MAX 张，前面每组画了 min(FIGS_SHOWN, 能显示的张数) 张（删了的 / 不显示的不占名额）。
 * 导出给单测
 */
export function figureBudget(before: readonly (readonly number[])[], status: (id: number) => FrameStatus | undefined): number {
  let left = FIG_MAX;
  for (const group of before) {
    if (left <= 0) break;
    left -= Math.min(FIGS_SHOWN, group.filter((id) => !isGone(status(id))).length);
  }
  return Math.max(0, Math.min(FIGS_SHOWN, left));
}

/** 一组图（<sm-figs>） */
export const FigureGroup: FC<FigureGroupProps> = ({ ids, standalone, anchors, before = NO_GROUPS }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  if (!turn || ids.length === 0) return standalone ? <StandaloneChip ids={ids} /> : null;
  const all: Fig[] = ids.map((id) => ({ id, frame: page.evidence.getFrame(id), status: turn.status(id) }));
  const gone = all.filter((fig) => isGone(fig.status));
  const candidates = all.filter((fig) => !isGone(fig.status));
  // 整条回答的大图名额用完了（前面几组画满了 FIG_MAX 张）：这一组不出图，单独一行的退回成 chip
  const shown = candidates.slice(0, figureBudget(before, turn.status));
  const more = candidates.slice(shown.length);
  if (shown.length === 0) return standalone ? <StandaloneChip ids={ids} /> : null;

  const list = turn.figureList;
  const open = (frame: FrameRow) => {
    const inList = list.some((f) => f.id === frame.id) ? list : [frame, ...list];
    page.nav.openViewer(frame, inList, turn.highlight ? { highlight: turn.highlight } : undefined);
  };
  const moreReady = more.find((fig) => fig.status === "ok" && fig.frame)?.frame;
  const n = shown.length;
  return (
    <div className="aim-figs" data-n={n} role="group" aria-label={t("本段引用的截图")}>
      {shown.map((fig) => (
        <Figure key={fig.id} fig={fig} turn={turn} single={n === 1} anchors={anchors?.[fig.id] ?? EMPTY} onOpen={open} />
      ))}
      {(more.length > 0 || gone.length > 0) && (
        <div className="aim-figs-foot">
          {more.length > 0 && (
            <button type="button" className="aim-link" disabled={!moreReady} onClick={() => moreReady && open(moreReady)}>
              {tf("还有 {n} 张 · 逐张查看", { n: more.length })}
            </button>
          )}
          {gone.length > 0 && <span>{goneShotsText(gone.length)}</span>}
        </div>
      )}
    </div>
  );
};

/** 单独一行的引用、一张图都出不了：退回成正文 chip（读者能看到「截图已删除」） */
function StandaloneChip({ ids }: { ids: number[] }) {
  const turn = useAnswerTurn();
  return (
    <p>
      <TimeChip messageId={turn?.turnId ?? ""} frameIds={ids} />
    </p>
  );
}

/** 当天位置刻度：40 宽的轨上，这一刻在 [0, 24h) 里的位置（竖线 2 宽，居中对齐那一刻） */
function DayPos({ ms }: { ms: number }) {
  const left = Math.min(38, Math.max(0, ((ms - dayStartOf(ms)) / DAY_MS) * 40 - 1));
  return (
    <span className="aim-fig-pos" title={t("在当天的位置")}>
      <i style={{ left: `${Math.round(left * 10) / 10}px` }} />
    </span>
  );
}

function Figure({ fig, turn, single, anchors, onOpen }: { fig: Fig; turn: AnswerTurnValue; single: boolean; anchors: readonly string[]; onOpen: (frame: FrameRow) => void }) {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(anchorKey(turn.turnId, "frame", [fig.id]), { enabled: turn.linkEnabled });
  const [broken, setBroken] = useState(false);
  const [natural, setNatural] = useState<Size | null>(() => frameShapeOf(fig.id));
  const frame = fig.frame;
  const ready = fig.status === "ok" && !!frame;
  // 引用它的那一行 / 那一句在截图文字里有强命中就按裁切排，否则整张图（单张按原图比例）。
  // 帧在缓存里、守卫还没结论时也按同样的判断占位：结论出来时单张图的版式不跳。
  // 每次重渲染（流式 token、帧补水、整段对话的索引变了）都要判断：强命中的结果按 region 数组 + 锚点缓存（focusCrop.findHits）
  const crop = !!frame && wantsCrop(frame, anchors);
  const ratio = !crop && single && natural ? clampRatio(natural.w / natural.h) : WIDE;
  const style = single && !crop ? ({ "--ar": String(Math.round(ratio * 1000) / 1000) } as Record<string, string>) : undefined;
  const mode = crop ? " is-crop" : " is-whole";

  if (!ready) {
    // 守卫还没结论：占好尺寸的骨架，不加载像素、不能点
    return (
      <figure className={`aim-fig${mode} is-pending`} style={style}>
        <div className="aim-fig-box">
          <div className="aim-fig-media" data-fig-id={fig.id} aria-busy="true" />
        </div>
        <figcaption className="aim-fig-cap">
          <span className="aim-fig-time">{t("正在确认截图…")}</span>
        </figcaption>
      </figure>
    );
  }

  const time = evidenceStamp(frame.capturedAt);
  const app = frame.appId ? page.appName(frame.appId) : "";
  const label = app ? tf("截图 {time} · {app}", { time: frameStamp(frame.capturedAt), app }) : tf("截图 {time}", { time: frameStamp(frame.capturedAt) });
  const caption = (
    <figcaption className="aim-fig-cap">
      <DayPos ms={frame.capturedAt} />
      <span className="aim-fig-time">{time}</span>
      {app && (
        <span className="aim-fig-app">
          <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={app} size={12} />
          <span className="aim-fig-app-t">{app}</span>
        </span>
      )}
    </figcaption>
  );

  if (broken) {
    return (
      <figure className={`aim-fig${mode} is-missing`} style={style}>
        <div className="aim-fig-box">
          <div className="aim-fig-media" data-fig-id={fig.id}>
            <ImageOff size={20} aria-hidden />
            <span>{t("截图读不出来")}</span>
          </div>
        </div>
        {caption}
      </figure>
    );
  }

  return (
    <figure className={`aim-fig${mode}${hovered ? " is-linked" : ""}`} style={style}>
      <div className="aim-fig-box">
        <button type="button" className="aim-fig-media" data-fig-id={fig.id} aria-label={label} title={t("打开大图")} onClick={() => onOpen(frame)} {...bind}>
          <FocusCrop
            frame={frame}
            anchors={anchors}
            size={single ? WIDE_SIZE : PAIR_SIZE}
            imgClassName="aim-fig-img"
            onError={() => setBroken(true)}
            onShape={(size) => setNatural((prev) => (prev && prev.w === size.w && prev.h === size.h ? prev : size))}
          />
        </button>
        {/* 放大键只给指针：整张图本身就是打开查看器的按钮（按钮里不能再套按钮） */}
        <button type="button" className="aim-fig-zoom" tabIndex={-1} aria-hidden="true" title={t("打开大图")} onClick={() => onOpen(frame)}>
          <Maximize2 size={14} aria-hidden />
        </button>
      </div>
      {caption}
    </figure>
  );
}

/** 整张图按原图比例时：太窄 / 太宽的（竖屏、带鱼屏）用 16:9 */
const clampRatio = (r: number) => (r >= 1.2 && r <= 2.4 ? r : WIDE);
