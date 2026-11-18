/**
 * D03 · 来源（规格 §3.5；fix2 §2.7）：点页脚「来源 ›」/ 完成态的时间带 / S 键之后原地展开——AI 在正文里放了时间带
 * （```timeline-v1，TimelineBlock）时在那个块里：时间带上方是来源头（SourcesHead），下方是来源列表（SourcesBody），
 * 两块分开导出，时间带夹在中间，展开 / 收起时留在原位（同一个实例，高度 20 → 48 有过渡），不会被重新挂载；
 * 没有时间带时在过程行下、正文上的 .aim-anchor（TurnAnchor）里，只有来源头和列表。
 *
 * - 来源头 .aim-src-h：「来源」+ 计数（sourcesLabel）+「滚轮缩放 · 拖动平移」（只在有时间带时）+ 收起（kit IconButton）。
 * - 动态 N：Day One 式的行（button.aim-src-seg）——56×58 日期块（星期 / 开始 / 结束）、标题（过守卫；不显示时说一句；
 *   放行时写动态抽屉头部的那个短标题——useSegmentTitles，问的途中留空行，问不到用工具结果的第一行）、
 *   一句摘要（segment.blurb，C 填）、日期 · 时长 · 应用图标（ai_segment_rows 的真 app id）、右侧 64×40 代表帧 +「N 帧」。
 *   零长度的动态（只知道开始时刻）不写结束和时长。悬停写 seg key（时间带上墨线加粗、带上方标时段），点 → 页内动态抽屉。
 * - 截图 N：5 列 16:9（窄栏 3 列），按拍摄时间从早到晚（和时间带同一个方向）；点 → 查看器（列表就是网格这份：
 *   「3 / 5」和 ← → 跟着网格的顺序走）；悬停写 frame key；确认中的放同尺寸占位。
 * - 行、代表帧、应用图标、短标题只取列出来的那几段（先 8 段，「显示全部」再取其余的）；抽屉的上一段 / 下一段照旧在整份列表里走。
 * - 网页记录照旧；说明行：「这里只列回答里引用的；查过的全部内容在 {用时 3 分 11 秒} 里。」，链接打开过程列表；
 *   正文一处没引用（cited = false，列的是工具用到的）时换一句。
 * 截图一律走 FrameThumbnail（.frame-thumbnail 隐私管线、暗色压暗 .ai-shot）；不显示的帧（守卫拦下 / 删了）留同尺寸的空框。
 */
import { useEffect, useMemo, useState, type FC, type Ref } from "react";
import { ChevronUp, Globe } from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { IconButton } from "../../ui/IconButton";
import { t, tf, useT } from "../../i18n";
import type { SegmentEvidence } from "./types";
import { useAiPage } from "./context";
import { anchorKey } from "./anchors";
import { shortDateFrom, shortWeekday } from "./dateFormat";
import { AppGlyph, clockOf, frameStamp } from "./EvidencePreview";
import { useFrameStatuses, useHoverLink, type TurnContextValue } from "./useEvidence";
import { useOpenSegment, useSegmentRows, useSegmentTitles, type SegRowLite } from "./segmentRows";
import { formatTook } from "./toolPresenter";
import { fmtInt } from "./SourcesPanel";
import "./sources.css";

/** Day One 行最多画几个应用图标（多的写 +N） */
export const SRC_SEG_APPS = 5;
/**
 * 先列几段 / 几张（多的点「显示全部」）：正文引用的一般就几段几张，一屏放得下；正文一处没引用（cited = false）时
 * 列的是工具用到的，可能上百段，不一次全铺开
 */
export const SRC_SEGS_SHOWN = 8;
export const SRC_SHOTS_SHOWN = 10;

/* =====================================================================
   来源头
   ===================================================================== */

export type SourcesHeadProps = {
  /** 「5 张截图 · 4 段动态」（sourcesLabel） */
  label: string;
  /** 有时间带：写「滚轮缩放 · 拖动平移」 */
  hint: boolean;
  onClose(): void;
  /** 键盘打开时焦点移到标题上 */
  headingRef?: Ref<HTMLHeadingElement>;
};

export const SourcesHead: FC<SourcesHeadProps> = ({ label, hint, onClose, headingRef }) => {
  useT();
  return (
    <div className="aim-src-h">
      <h3 className="aim-src-h-t" tabIndex={-1} ref={headingRef}>
        {t("来源")}
      </h3>
      {label && <span className="aim-src-h-n">{label}</span>}
      {hint && <span className="aim-src-hint">{t("滚轮缩放 · 拖动平移")}</span>}
      <IconButton className="aim-src-x" size="sm" label={t("收起来源")} icon={<ChevronUp size={14} strokeWidth={1.75} />} onClick={onClose} />
    </div>
  );
};

/* =====================================================================
   小工具
   ===================================================================== */

/** 「3 张截图已删除或不显示」（1 张时用单数的词条：英文「1 screenshot …」）；来源列表和正文图组共用 */
export const goneShotsText = (n: number): string => (n === 1 ? t("1 张截图已删除或不显示") : tf("{n} 张截图已删除或不显示", { n: fmtInt(n) }));

/** 时长：「44 分钟」「2 小时 3 分」「2 小时」（不到 1 分钟按 1 分钟） */
export function segDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return tf("{m} 分钟", { m: minutes });
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? tf("{h} 小时 {m} 分", { h, m }) : tf("{h} 小时", { h });
}

/**
 * 这一段在行上显示的起止：正文 / 工具结果给的（SegmentEvidence）为准；那边只知道开始时刻（end ≤ start，F24）而
 * ai_segment_rows 给了同一段的真实起止时，用后者
 */
export function segSpan(segment: Pick<SegmentEvidence, "startTime" | "endTime">, lite?: Pick<SegRowLite, "startTime" | "endTime"> | null) {
  if (segment.endTime > segment.startTime) return { start: segment.startTime, end: segment.endTime };
  if (lite && lite.endTime > lite.startTime) return { start: lite.startTime, end: lite.endTime };
  return { start: segment.startTime, end: null as number | null };
}

/* =====================================================================
   动态：Day One 行
   ===================================================================== */

export type SegSourceRowProps = {
  turnId: string;
  segment: SegmentEvidence;
  /**
   * 短标题（useSegmentTitles：动态抽屉头部的那一个）。只在守卫放行（segment.title 非空）时用；
   * undefined / "" → 用 segment.title（工具结果的第一行）
   */
  shortTitle?: string;
  /** 短标题还在问：标题行先留空（同高），不先写长标题再换 */
  titlePending?: boolean;
  /** ai_segment_rows 的这一行（还没回来 / 老后端：undefined） */
  lite?: SegRowLite;
  /** 代表帧（守卫放行了、帧缓存里有）；undefined = 留同尺寸的空框 */
  thumb?: FrameRow;
  linkEnabled: boolean;
  onOpen(segment: SegmentEvidence): void;
};

export const SegSourceRow: FC<SegSourceRowProps> = ({ turnId, segment, shortTitle, titlePending, lite, thumb, linkEnabled, onOpen }) => {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "seg", [segment.id]), { enabled: linkEnabled });
  const span = segSpan(segment, lite);
  const apps = lite?.apps ?? [];
  const more = apps.length - SRC_SEG_APPS;
  // 守卫只看 segment.title：它空着（不显示）时短标题也不用
  const title = segment.title ? shortTitle || segment.title : "";
  return (
    <button type="button" className={`aim-src-seg${hovered ? " is-linked" : ""}`} data-seg={segment.id} onClick={() => onOpen(segment)} {...bind}>
      <span className="aim-src-seg-d">
        <span className="aim-src-seg-wd">{shortWeekday(span.start)}</span>
        <span className="aim-src-seg-a">{clockOf(span.start)}</span>
        {span.end != null && <span className="aim-src-seg-b">{clockOf(span.end)}</span>}
      </span>
      <span className="aim-src-seg-x">
        {title && titlePending ? (
          <span className="aim-src-seg-t is-pending" aria-hidden>
            {" "}
          </span>
        ) : title ? (
          <span className="aim-src-seg-t" title={title}>
            {title}
          </span>
        ) : (
          <span className="aim-src-seg-none">{t("这段动态的标题不显示")}</span>
        )}
        {segment.title && segment.blurb && <span className="aim-src-seg-s">{segment.blurb}</span>}
        <span className="aim-src-seg-m">
          <span>{shortDateFrom(span.start, Date.now())}</span>
          {span.end != null && (
            <>
              <span aria-hidden>·</span>
              <span>{segDuration(span.end - span.start)}</span>
            </>
          )}
          {apps.length > 0 && (
            <span className="aim-src-seg-apps">
              {apps.slice(0, SRC_SEG_APPS).map((id) => (
                <span key={id} className="aim-src-seg-app" title={page.appName(id) || undefined}>
                  <AppGlyph icon={page.icons[id]} name={page.appName(id) || id} size={12} />
                </span>
              ))}
              {more > 0 && <span className="aim-src-more">+{more}</span>}
            </span>
          )}
        </span>
      </span>
      <span className="aim-src-seg-r">
        <span className="aim-src-seg-th">{thumb && <FrameThumbnail frame={thumb} maxDim={256} className="aim-src-seg-img ai-shot" />}</span>
        {lite && lite.frameCount > 0 && <span className="aim-src-seg-n">{lite.frameCount === 1 ? t("1 帧") : tf("{n} 帧", { n: fmtInt(lite.frameCount) })}</span>}
      </span>
    </button>
  );
};

/* =====================================================================
   截图
   ===================================================================== */

export const ShotSource: FC<{ turnId: string; frame: FrameRow; linkEnabled: boolean; onOpen(frame: FrameRow): void }> = ({ turnId, frame, linkEnabled, onOpen }) => {
  const page = useAiPage();
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "frame", [frame.id]), { enabled: linkEnabled });
  // 没有 appId 的帧（F34）：只写「截图 {time}」、通用窗口图标，不写 appName(null) 的「未知」
  const app = frame.appId ? page.appName(frame.appId) : "";
  const stamp = frameStamp(frame.capturedAt);
  const label = app ? tf("截图 {time} · {app}", { time: stamp, app }) : tf("截图 {time}", { time: stamp });
  return (
    <button type="button" className={`aim-src-shot${hovered ? " is-linked" : ""}`} data-frame={frame.id} aria-label={label} title={label} onClick={() => onOpen(frame)} {...bind}>
      <FrameThumbnail frame={frame} maxDim={480} className="aim-src-img ai-shot" />
      <span className="aim-src-cap" aria-hidden>
        <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={app} size={12} />
        <span className="aim-src-d">{shortDateFrom(frame.capturedAt, Date.now())}</span>
        <span className="aim-src-time">{clockOf(frame.capturedAt)}</span>
      </span>
    </button>
  );
};

/* =====================================================================
   网页记录（照旧）
   ===================================================================== */

function SrcWeb({ turnId, item, linkEnabled }: { turnId: string; item: TurnContextValue["web"][number]; linkEnabled: boolean }) {
  const { hovered, bind } = useHoverLink(anchorKey(turnId, "web", [item.id]), { enabled: linkEnabled });
  const minutes = item.dwellMs ? Math.max(1, Math.round(item.dwellMs / 60_000)) : 0;
  const web = /^https?:\/\//i.test(item.url);
  const body = (
    <>
      <Globe size={14} aria-hidden className="aim-src-globe" />
      <span className="aim-src-web-t">{[item.domain, item.title].filter(Boolean).join(" · ")}</span>
      {minutes > 0 ? <span className="aim-src-web-m">{tf("停留 {n} 分钟", { n: minutes })}</span> : <span />}
    </>
  );
  return web ? (
    <a className={`aim-src-web${hovered ? " is-linked" : ""}`} href={item.url} target="_blank" rel="noopener noreferrer" title={t("用默认浏览器打开")} {...bind}>
      {body}
    </a>
  ) : (
    <span className={`aim-src-web${hovered ? " is-linked" : ""}`} {...bind}>
      {body}
    </span>
  );
}

/* =====================================================================
   说明行
   ===================================================================== */

export const SourcesNote: FC<{ cited: boolean; elapsedMs: number | null; onOpenProcess(): void }> = ({ cited, elapsedMs, onOpenProcess }) => {
  useT();
  if (!cited) return <p className="aim-src-note">{t("回答没有直接引用；这里列的是查过的内容。")}</p>;
  // 整句带 {link} 占位，按它拆开再插按钮（tf 只能出字符串）；译文漏了占位就把链接放在句末
  const [before, after = ""] = t("这里只列回答里引用的；查过的全部内容在 {link} 里。").split("{link}");
  // 和过程行的「用时」同一个写法（formatTook：至少 1 秒）
  const link = elapsedMs != null ? tf("用时 {d}", { d: formatTook(elapsedMs) }) : t("处理过程");
  return (
    <p className="aim-src-note">
      {before}
      <button type="button" className="aim-bt" onClick={onOpenProcess}>
        {link}
      </button>
      {after}
    </p>
  );
};

/* =====================================================================
   来源列表
   ===================================================================== */

export type SourcesBodyProps = {
  turn: TurnContextValue;
  /** 这一轮的用时（说明行的链接文字）；不知道时 null */
  elapsedMs: number | null;
  /** 说明行的链接：打开过程列表并滚进视口 */
  onOpenProcess(): void;
};

export const SourcesBody: FC<SourcesBodyProps> = ({ turn, elapsedMs, onOpenProcess }) => {
  useT();
  const page = useAiPage();
  const linkEnabled = !turn.running;
  const [allSegs, setAllSegs] = useState(false);
  const [allShots, setAllShots] = useState(false);
  // 抽屉里的上一段 / 下一段在整份列表里走
  const segIds = useMemo(() => turn.segments.map((s) => s.id), [turn.segments]);
  const segsShown = useMemo(() => (allSegs ? turn.segments : turn.segments.slice(0, SRC_SEGS_SHOWN)), [allSegs, turn.segments]);
  // 行、代表帧、应用图标只要列出来的那几段（没引用时 turn.segments 是工具用到的，可能几百段：点「显示全部」再取其余的）
  const shownIds = useMemo(() => segsShown.map((s) => s.id), [segsShown]);
  const rows = useSegmentRows(shownIds);
  const openSegment = useOpenSegment(turn.turnId);
  // 代表帧过一遍守卫（顺带 frames_by_ids 补水进帧缓存）：不能显示的不出图
  const thumbIds = useMemo(() => {
    const out: number[] = [];
    for (const id of shownIds) {
      const thumb = rows.get(id)?.thumbId;
      if (thumb != null && !out.includes(thumb)) out.push(thumb);
    }
    return out;
  }, [shownIds, rows]);
  const thumbStatus = useFrameStatuses(thumbIds, page.evidence);
  const thumbOf = (id: number | null | undefined): FrameRow | undefined =>
    id != null && thumbStatus(id) === "ok" ? page.evidence.getFrame(id) : undefined;
  // 行上的应用图标：缺的要一次
  const { requestIcons, icons } = page;
  const missingIcons = useMemo(() => {
    const out = new Set<string>();
    for (const id of shownIds) for (const app of rows.get(id)?.apps.slice(0, SRC_SEG_APPS) ?? []) if (!icons[app]) out.add(app);
    for (const frame of turn.figureList) if (frame.appId && !icons[frame.appId]) out.add(frame.appId);
    return [...out].join("\u0000");
  }, [shownIds, rows, icons, turn.figureList]);
  useEffect(() => {
    if (missingIcons) requestIcons?.(missingIcons.split("\u0000"));
  }, [missingIcons, requestIcons]);

  // 网格按拍摄时间从早到晚排（和上面的时间带、Day One 行同一个方向）；点开的查看器用同一份列表——
  // 「3 / 5」和 ← → 跟着网格走，不跳到正文引用的顺序（正文的大图、chip 打开的查看器才按 figureList）
  const viewerList = turn.figureList.length > 0 ? turn.figureList : turn.frames;
  const frames = useMemo(() => [...viewerList].sort((a, b) => a.capturedAt - b.capturedAt || a.id - b.id), [viewerList]);
  const openFrame = (frame: FrameRow) => page.nav.openViewer(frame, frames, turn.highlight ? { highlight: turn.highlight } : undefined);
  const shotCount = frames.length + turn.pendingFrameIds.length;
  const hiddenCount = turn.missingFrameIds.length;
  // 短标题只问列出来、守卫放行了的那几段（标题不显示的不问）
  const titleIds = useMemo(() => segsShown.filter((s) => s.title).map((s) => s.id), [segsShown]);
  const shortTitles = useSegmentTitles(titleIds);
  const shotsShown = allShots ? frames : frames.slice(0, SRC_SHOTS_SHOWN);
  const pendingShown = allShots ? turn.pendingFrameIds : turn.pendingFrameIds.slice(0, Math.max(0, SRC_SHOTS_SHOWN - shotsShown.length));

  return (
    <div className="aim-src">
      {turn.segments.length > 0 && (
        <div className="aim-src-grp">
          <div className="aim-src-gh">
            <b>{t("动态")}</b>
            <span>{fmtInt(turn.segments.length)}</span>
          </div>
          <div className="aim-src-segs">
            {segsShown.map((segment) => {
              const lite = rows.get(segment.id);
              return (
                <SegSourceRow
                  key={segment.id}
                  turnId={turn.turnId}
                  segment={segment}
                  shortTitle={shortTitles.get(segment.id)}
                  titlePending={!!segment.title && !shortTitles.has(segment.id)}
                  lite={lite}
                  thumb={thumbOf(lite?.thumbId)}
                  linkEnabled={linkEnabled}
                  onOpen={(seg) => openSegment({ id: seg.id, day: seg.day }, segIds)}
                />
              );
            })}
          </div>
          {segsShown.length < turn.segments.length && (
            <button type="button" className="aim-link aim-src-all" onClick={() => setAllSegs(true)}>
              {tf("显示全部 {n} 条", { n: fmtInt(turn.segments.length) })}
            </button>
          )}
        </div>
      )}
      {(shotCount > 0 || hiddenCount > 0) && (
        <div className="aim-src-grp">
          <div className="aim-src-gh">
            <b>{t("截图")}</b>
            <span>{fmtInt(shotCount)}</span>
          </div>
          {shotCount > 0 && (
            <div className="aim-src-shots">
              {shotsShown.map((frame) => (
                <ShotSource key={frame.id} turnId={turn.turnId} frame={frame} linkEnabled={linkEnabled} onOpen={openFrame} />
              ))}
              {/* 还在确认的帧：同尺寸占位格（不加载像素），排在能显示的后面 */}
              {pendingShown.map((id) => (
                <div key={`p${id}`} className="aim-src-shot is-pending" aria-hidden>
                  <span className="aim-src-img" />
                  <span className="aim-src-cap">{t("正在确认截图…")}</span>
                </div>
              ))}
            </div>
          )}
          {shotsShown.length + pendingShown.length < shotCount && (
            <button type="button" className="aim-link aim-src-all" onClick={() => setAllShots(true)}>
              {tf("显示全部 {n} 张", { n: fmtInt(shotCount) })}
            </button>
          )}
          {hiddenCount > 0 && <p className="aim-src-gone">{goneShotsText(hiddenCount)}</p>}
        </div>
      )}
      {turn.web.length > 0 && (
        <div className="aim-src-grp">
          <div className="aim-src-gh">
            <b>{t("网页记录")}</b>
            <span>{fmtInt(turn.web.length)}</span>
          </div>
          <ul className="aim-src-webs">
            {turn.web.map((item) => (
              <li key={item.id}>
                <SrcWeb turnId={turn.turnId} item={item} linkEnabled={linkEnabled} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <SourcesNote cited={turn.cited} elapsedMs={elapsedMs} onOpenProcess={onOpenProcess} />
    </div>
  );
};
