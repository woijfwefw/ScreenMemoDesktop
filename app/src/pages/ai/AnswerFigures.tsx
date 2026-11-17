/**
 * 回答正文里引用的截图（remarkFigures 在引用它的那一块后面插 <sm-figs>，这里画）。
 *
 * - 编号按整轮正文第一次出现的顺序（useEvidence 的 figureNo），图注「图 1 · 11/14 17:25 · [图标] Electron」，
 *   正文里的引用标记写「图 1」（EvidenceChip），查看器、来源块用同一份 figureList，「3 / 5」和「图 3」对得上。
 * - 过滤：删了的 / 不显示的不出图，组底计数；编号 > FIG_MAX 的不出大图（正文标记、来源块里还在）；
 *   剩下的前 3 张出图，第 4 张起写「还有 n 张 · 逐张查看」，不在截图上叠「+N」。
 *   一张都没得出：单独一行的（它替换掉了原来的段落）退回成「图 N」/「截图已删除」标记，其他的不出东西（正文里的标记已经写了）。
 * - 排法（answer.css .aim-figs）：和正文同一栏、同样的边距，从不伸出正文栏；上下间距和段落一样。
 *   1 张按原图比例（读 naturalWidth / naturalHeight，[1.2, 2.4] 之外用 16:9），高不超过 300、靠左；2 张两列；3 张三列（16:9）。
 *   图只要认得出是哪一屏，不为了「看全」放大：看清靠点开查看器。
 * - 清晰度：现有的 frame_thumbnail_path（maxDim 夹在 256–2048，按 {id}_{maxDim}.jpg 缓存）；单张的 1024（高分屏 1600），
 *   并排的 640（高分屏 1024）。FrameThumbnail 进视口才加载、最多 8 路并发。
 * - 守卫还没结论：同比例的骨架，不加载任何像素、不能点（aria-busy）；文件读不出来：「截图读不出来」，不能点。
 * - 点图：timeline 的查看器（原图、缩放、← →、OCR、隐私遮挡都接好了）；悬停联动：图和正文标记、右栏条目互相高亮（回答完成后）。
 */
import { useState, type FC, type SyntheticEvent } from "react";
import { ImageOff, LocateFixed, Maximize2 } from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { t, tf, useT } from "../../i18n";
import { useAiPage } from "./context";
import { evidenceKey } from "./types";
import { AppGlyph, evidenceStamp } from "./EvidencePreview";
import { EvidenceChip } from "./EvidenceChip";
import { FIG_MAX } from "./remarkFigures";
import { useAnswerTurn, useHoverLink, type AnswerTurnValue, type FrameStatus } from "./useEvidence";
import "./answer.css";

/** 一组最多出几张图（其余写「还有 n 张」）：一行放得下，整组不比一张单图高 */
export const FIGS_SHOWN = 3;
const WIDE = 16 / 9;
/** 原图比例（按帧缓存，组件重挂载时直接用，不先按 16:9 占位再跳） */
const ratioCache = new Map<number, number>();

type Fig = { id: number; no: number | undefined; frame: FrameRow | undefined; status: FrameStatus | undefined };

const isGone = (status: FrameStatus | undefined) => status === "deleted" || status === "hidden";

/** 清晰度：单张（≤ 正文栏宽 × 300 高）/ 并排的图（≤ 半栏宽） */
function maxDimFor(wide: boolean): number {
  const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
  if (wide) return dpr >= 1.5 ? 1600 : 1024;
  return dpr >= 1.5 ? 1024 : 640;
}

export type FigureGroupProps = {
  /** 这一块里第一次出现的帧 id（按出现顺序） */
  ids: number[];
  /** 替换掉了原来的段落（单独一行的引用） */
  standalone?: boolean;
};

/** 一组大图（<sm-figs>） */
export const FigureGroup: FC<FigureGroupProps> = ({ ids, standalone }) => {
  useT();
  const page = useAiPage();
  const turn = useAnswerTurn();
  if (!turn || ids.length === 0) return standalone ? <StandaloneChip ids={ids} /> : null;
  const all: Fig[] = ids.map((id) => ({ id, no: turn.figureNo(id), frame: page.evidence.getFrame(id), status: turn.status(id) }));
  const gone = all.filter((fig) => isGone(fig.status));
  // 编号超过上限的不出大图、也不计数（正文标记和来源块里还在）
  const candidates = all.filter((fig) => !isGone(fig.status) && fig.no != null && fig.no <= FIG_MAX);
  const shown = candidates.slice(0, FIGS_SHOWN);
  const more = candidates.slice(FIGS_SHOWN);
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
      {shown.map((fig) => {
        // 只有 1 张时按原图比例、用更清楚的图；并排的统一 16:9
        const wide = n === 1;
        return <Figure key={fig.id} fig={fig} turn={turn} wide={wide} locate={wide} onOpen={open} />;
      })}
      {(more.length > 0 || gone.length > 0) && (
        <div className="aim-figs-foot">
          {more.length > 0 && (
            <button type="button" className="aim-link" disabled={!moreReady} onClick={() => moreReady && open(moreReady)}>
              {tf("还有 {n} 张 · 逐张查看", { n: more.length })}
            </button>
          )}
          {gone.length > 0 && <span>{tf("{n} 张截图已删除或不显示", { n: gone.length })}</span>}
        </div>
      )}
    </div>
  );
};

/** 单独一行的引用、一张图都出不了：退回成正文标记（读者能看到「截图已删除」） */
function StandaloneChip({ ids }: { ids: number[] }) {
  const turn = useAnswerTurn();
  return (
    <p>
      <EvidenceChip messageId={turn?.turnId ?? ""} frameIds={ids} />
    </p>
  );
}

function Figure({ fig, turn, wide, locate, onOpen }: { fig: Fig; turn: AnswerTurnValue; wide: boolean; locate: boolean; onOpen: (frame: FrameRow) => void }) {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(evidenceKey(turn.turnId, "frame", fig.id), { enabled: turn.linkEnabled });
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // 只用来在读到原图比例后重渲染一次；比例本身在模块级缓存里（重挂载 / 组里张数变了也不用重新读）
  const [, setMeasured] = useState(0);
  const frame = fig.frame;
  const ready = fig.status === "ok" && !!frame;
  const no = tf("图 {n}", { n: fig.no ?? "" });
  const ratio = wide ? ratioCache.get(fig.id) ?? WIDE : WIDE;
  const style = { "--ar": String(Math.round(ratio * 1000) / 1000) } as Record<string, string>;

  if (!ready) {
    // 守卫还没结论：占好比例的骨架，不加载像素、不能点
    return (
      <figure className="aim-fig is-pending" style={style}>
        <div className="aim-fig-media" data-fig-id={fig.id} aria-busy="true" />
        <figcaption className="aim-fig-cap">
          <span className="aim-fig-no">{no}</span>
          <span className="aim-fig-time">{t("正在确认截图…")}</span>
        </figcaption>
      </figure>
    );
  }

  const time = evidenceStamp(frame.capturedAt);
  const app = page.appName(frame.appId);
  const label = app ? tf("图 {n} · 截图 {time} · {app}", { n: fig.no ?? "", time, app }) : tf("图 {n} · 截图 {time}", { n: fig.no ?? "", time });
  const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    setLoaded(true);
    if (!img.naturalWidth || !img.naturalHeight) return;
    const r = img.naturalWidth / img.naturalHeight;
    const next = r >= 1.2 && r <= 2.4 ? r : WIDE;
    ratioCache.set(fig.id, next);
    if (wide && Math.abs(next - ratio) > 0.001) setMeasured((v) => v + 1);
  };
  const caption = (
    <figcaption className="aim-fig-cap">
      <span className="aim-fig-no">{no}</span>
      <span className="aim-fig-time">{time}</span>
      {app && (
        <span className="aim-fig-app">
          <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={app} size={14} />
          <span className="aim-fig-app-t">{app}</span>
        </span>
      )}
      {locate && (
        <button type="button" className="aim-link aim-fig-loc" onClick={() => page.nav.locateInTimeline(frame.capturedAt)}>
          <LocateFixed size={12} aria-hidden />
          {t("在时间线中定位")}
        </button>
      )}
    </figcaption>
  );

  if (broken) {
    return (
      <figure className="aim-fig is-missing" style={style}>
        <div className="aim-fig-media" data-fig-id={fig.id}>
          <ImageOff size={20} aria-hidden />
          <span>{t("截图读不出来")}</span>
        </div>
        {caption}
      </figure>
    );
  }

  return (
    <figure className={`aim-fig${hovered ? " is-linked" : ""}`} style={style}>
      <button
        type="button"
        className="aim-fig-media"
        data-fig-id={fig.id}
        aria-label={label}
        title={t("打开大图")}
        onClick={() => onOpen(frame)}
        {...bind}
      >
        <FrameThumbnail
          frame={frame}
          maxDim={maxDimFor(wide)}
          className={`aim-fig-img${loaded ? " is-loaded" : ""}`}
          onLoad={onLoad}
          onError={() => setBroken(true)}
        />
        <span className="aim-fig-zoom" aria-hidden>
          <Maximize2 size={14} />
        </span>
      </button>
      {caption}
    </figure>
  );
}
