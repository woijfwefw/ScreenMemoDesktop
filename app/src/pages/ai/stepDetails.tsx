/**
 * S05「表格」：点开一行后在那一行下面出现的内容（引擎包进 <tr class="stb-detail"><td><div class="stb-dx">）。只出标记，样式在 stepTable.css。
 * 个人内容（动态标题 / 正文 / 步骤、截图说明、窗口标题、截图文字、画面描述、关键词、搜索词、报错原话、参数）都包在 .stb-private 里。
 *
 * - SegDetail（翻动态）：重点步骤、AI 选的代表截图、截图按应用——这些不在工具结果里，点开时取这一段自己的完整行
 *   （segmentRows.fetchSegmentRows full；只在 rootId === id 时用：合并进别的段时 full 给的是根段，不是 AI 拿到的这一段）；
 *   「全部 N 步」「AI 收到的全文」再点一下才出；
 * - OcrTermDetail / OcrFrameDetail（截图文字）：每次搜索的小表、命中裁切（FocusCrop + 命中框）、AI 拿到的摘录（隐私模式下敏感的先遮住）；
 * - FrameTextDetail（细读）、ShotDetail（看截图 / 按画面内容找）、SummaryStepDetail（完整总结的一步）、FailDetail / RetryTable（失败）。
 * 截图的守卫由调用方做完（只把现在确认能看的帧传进来）；这里取的代表截图自己再过一遍 useFrameStatuses。
 */
import { useEffect, useState, useSyncExternalStore, type CSSProperties, type FC, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import type { SegmentRow } from "../../ai/segments";
import { readV2 } from "../../ai/segmentResult";
import { useAppPalette } from "../../timeline/appColor";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import type { AiPageValue } from "./context";
import { clockOf, clockSecOf, dateRangeText, frameStamp, shortDate } from "./dateFormat";
// 带扩展名：不分大小写的文件系统上 "./FocusCrop" 会先解析到纯逻辑的 focusCrop.ts
import { FocusCrop, naturalSizeOf, useFocusPlan } from "./FocusCrop.tsx";
import type { Size } from "./focusCrop";
import { fetchSegmentRows, useOpenSegment } from "./segmentRows";
import { AppCell, NEUTRAL, TagCell, type AppRef } from "./stepCells";
import type { FrameItem, OcrTermRow, SegRowModel } from "./stepModel";
import { excerptHas, kwicOf } from "./stepModel";
import { readableText } from "./toolContext";
import { fmtCount, redactToolInput, stepErrorText } from "./toolPresenter";
import { localDay, useFrameStatuses } from "./useEvidence";

/** 数到 1 用单数那一句，其余按 fmtCount 分组 */
const plural = (n: number, one: string, many: string) => (n === 1 ? t(one) : tf(many, { count: fmtCount(n) }));

/** 截图的完整时刻「11/17 18:38:12」（展开区的说明） */
export const fullStamp = (ms: number) => `${shortDate(ms)} ${clockSecOf(ms)}`;

/** 刚按「仍然显示」露出来的那一段接住焦点（按钮自己被换掉了，焦点不能掉到 body） */
export type RevealApi = {
  concealed(id: number): boolean;
  reveal(id: number): void;
  /** 露出来的文字挂上它：刚按「仍然显示」的那一帧在挂载时接住焦点（只接一次） */
  focusRef(id: number): (el: HTMLElement | null) => void;
};

/** 展开区右边那一栏（kv / 摘录 / 按钮竖着排） */

/* =====================================================================
   动态的完整行（模块缓存；"sm-storage-updated" 清空）
   ===================================================================== */

/** id → 这一段自己的完整行；null = 取不到 / 老后端 / 合并进了别的段 */
const fullRows = new Map<number, SegmentRow | null>();
const fullInflight = new Set<number>();
let fullVersion = 0;
const fullListeners = new Set<() => void>();
const bumpFull = () => {
  fullVersion += 1;
  fullListeners.forEach((fn) => fn());
};
const subscribeFull = (fn: () => void) => {
  fullListeners.add(fn);
  return () => {
    fullListeners.delete(fn);
  };
};
const fullSnapshot = () => fullVersion;

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("sm-storage-updated", () => {
    fullRows.clear();
    bumpFull();
  });
}

/** 测试用 / 外部预置 */
export function rememberFullSegment(id: number, row: SegmentRow | null) {
  fullRows.set(id, row);
  bumpFull();
}

/** 缓存里这一段自己的完整行（没取过 → undefined） */
export const cachedFullSegment = (id: number): SegmentRow | null | undefined => fullRows.get(id);

function requestFull(id: number) {
  if (fullRows.has(id) || fullInflight.has(id)) return;
  fullInflight.add(id);
  void fetchSegmentRows([id], { full: true })
    .then((rows) => {
      const wire = rows?.find((w) => w.id === id);
      fullRows.set(id, wire && wire.rootId === id && wire.row && Number(wire.row.id) === id ? wire.row : null);
    })
    .catch(() => {
      fullRows.set(id, null);
    })
    .finally(() => {
      fullInflight.delete(id);
      bumpFull();
    });
}

function useFullSegment(id: number): { loading: boolean; row: SegmentRow | null } {
  const version = useSyncExternalStore(subscribeFull, fullSnapshot, fullSnapshot);
  useEffect(() => {
    requestFull(id);
  }, [id, version]);
  return { loading: !fullRows.has(id), row: fullRows.get(id) ?? null };
}

/** 一段动态 AI 选的代表截图（v2 frames）的帧 id 和说明 */
export function keyFramesOf(row: SegmentRow | null | undefined): { id: number; note: string }[] {
  const v2 = readV2(row?.result?.structuredJson ?? null);
  if (!v2) return [];
  return v2.frames.flatMap((f) => {
    const id = Number(f.frame);
    return Number.isSafeInteger(id) && id > 0 ? [{ id, note: f.note ?? "" }] : [];
  });
}

/* =====================================================================
   翻动态：SegDetail
   ===================================================================== */

export const SegDetail: FC<{ seg: SegRowModel; page: AiPageValue; turnId: string; segIds: readonly number[] }> = ({ seg, page, turnId, segIds }) => {
  useT();
  if (seg.withheld) {
    return <div className="stb-dx-note">{t("这一段的摘要没有发给 AI（涉及排除的网站，或无法确认），AI 只知道时间和应用。")}</div>;
  }
  return <SegFull seg={seg} page={page} turnId={turnId} segIds={segIds} />;
};

const SegFull: FC<{ seg: SegRowModel; page: AiPageValue; turnId: string; segIds: readonly number[] }> = ({ seg, page, turnId, segIds }) => {
  const { loading, row } = useFullSegment(seg.id);
  const [allSteps, setAllSteps] = useState(false);
  const [bodyOpen, setBodyOpen] = useState(false);
  const openSegment = useOpenSegment(turnId);
  const v2 = readV2(row?.result?.structuredJson ?? null);
  const steps = v2?.steps ?? [];
  const keySteps = steps.filter((s) => s.highlight);
  const listed = keySteps.length > 0 ? keySteps : steps.slice(0, 4);
  const keyFrames = keyFramesOf(row);
  const statusOf = useFrameStatuses(
    keyFrames.map((f) => f.id),
    page.evidence,
  );
  const shots = keyFrames
    .flatMap((f) => {
      const frame = statusOf(f.id) === "ok" ? page.evidence.getFrame(f.id) : undefined;
      return frame ? [{ frame, note: f.note }] : [];
    })
    .slice(0, 5);
  const shotList = [...shots.map((s) => s.frame)].sort((a, b) => a.capturedAt - b.capturedAt);
  const apps = (row?.apps ?? []).filter((a) => a.frames > 0);
  const palette = useAppPalette(
    page.icons,
    apps.flatMap((a) => (a.appId ? [{ appId: a.appId, count: a.frames }] : [])),
    row?.startTime,
  );
  const full = `${seg.title}${seg.body ? `\n${seg.body}` : ""}`;
  const stepTime = (s: { start_ms: number; end_ms: number }) =>
    Number.isFinite(s.start_ms) ? `${clockOf(s.start_ms)}–${clockOf(Number.isFinite(s.end_ms) ? s.end_ms : s.start_ms)}` : "";

  const sections: ReactNode[] = [];
  if (loading) sections.push(<div key="loading" className="stb-dx-note">{t("正在读取…")}</div>);
  if (steps.length > 0) {
    const shown = allSteps ? steps : listed;
    sections.push(
      <div key="steps">
        <div className="stb-dx-h">
          <b>{allSteps ? tf("全部 {count} 步", { count: fmtCount(steps.length) }) : t("重点步骤")}</b>
          <span>
            {keySteps.length > 0
              ? tf("AI 标了 {k} 步 / 共 {n} 步", { k: keySteps.length, n: steps.length })
              : plural(steps.length, "共 1 步", "共 {count} 步")}
          </span>
        </div>
        <ol className={allSteps ? "stb-dx-steps" : "stb-dx-steps no-star"}>
          {shown.map((s, i) => (
            <li key={i} className={allSteps && !s.highlight ? "is-plain" : undefined}>
              <span className="stb-dx-t">{stepTime(s)}</span>
              {allSteps &&
                (s.highlight ? (
                  <span className="stb-dx-s" role="img" aria-label={t("重点步骤")}>
                    ★
                  </span>
                ) : (
                  <span className="stb-dx-s" aria-hidden="true" />
                ))}
              <span className="stb-dx-l stb-private">{s.label}</span>
            </li>
          ))}
        </ol>
      </div>,
    );
  }
  if (shots.length > 0) {
    sections.push(
      <div key="shots">
        <div className="stb-dx-h">
          <b>{t("代表截图")}</b>
          <span>{t("AI 选的")}</span>
        </div>
        <div className="stb-dx-shots">
          {shots.map(({ frame, note }) => {
            const label = frame.appId ? tf("截图 {time} · {app}", { time: frameStamp(frame.capturedAt), app: page.appName(frame.appId) }) : frameStamp(frame.capturedAt);
            return (
              <figure key={frame.id} className="stb-dx-shot">
                <button type="button" className="stb-dx-im" aria-label={label} onClick={() => page.nav.openViewer(frame, shotList)}>
                  <FrameThumbnail frame={frame} maxDim={256} className="ai-shot" />
                </button>
                <figcaption>
                  <span className="stb-dx-tm">{clockOf(frame.capturedAt)}</span> {note && <span className="stb-private">{note}</span>}
                </figcaption>
              </figure>
            );
          })}
        </div>
      </div>,
    );
  }
  if (apps.length > 0) {
    const total = apps.reduce((sum, a) => sum + a.frames, 0);
    const top = apps.slice(0, 5);
    const rest = apps.slice(5);
    const restN = rest.reduce((sum, a) => sum + a.frames, 0);
    const pct = (n: number) => `${((n / total) * 100).toFixed(2)}%`;
    const colorOf = (id: string | null) => (id ? palette.color(id) : null) ?? NEUTRAL;
    sections.push(
      <div key="mix" className="stb-dx-mix">
        <div className="stb-dx-h">
          <b>{t("截图按应用")}</b>
          <span>{tf("共 {count} 张", { count: fmtCount(total) })}</span>
        </div>
        <div className="stb-dx-mixbar" aria-hidden>
          {top.map((a, i) => (
            <i key={`${a.appId}:${i}`} style={{ "--c": colorOf(a.appId), width: pct(a.frames) } as CSSProperties} />
          ))}
          {restN > 0 && <i className="rest" style={{ width: pct(restN) }} />}
        </div>
        <div className="stb-dx-mixlg">
          {top.map((a, i) => (
            <span key={`${a.appId}:${i}`} style={{ "--c": colorOf(a.appId) } as CSSProperties}>
              <i className="stb-dx-sw" aria-hidden />
              {page.appName(a.appId)} <span className="stb-dx-v">{fmtCount(a.frames)}</span>
            </span>
          ))}
          {restN > 0 && (
            <span>
              {tf("另 {count} 个", { count: fmtCount(rest.length) })} <span className="stb-dx-v">{fmtCount(restN)}</span>
            </span>
          )}
        </div>
      </div>,
    );
  }
  const day = seg.start != null ? localDay(seg.start) : "";
  sections.push(
    <div key="acts" className="stb-dx-acts">
      {steps.length > listed.length && (
        <button type="button" className="stb-textbtn" aria-expanded={allSteps} onClick={() => setAllSteps((v) => !v)}>
          {tf("全部 {count} 步", { count: fmtCount(steps.length) })}
          <ChevronDown size={13} aria-hidden />
        </button>
      )}
      {full.trim() && (
        <button type="button" className="stb-textbtn" aria-expanded={bodyOpen} onClick={() => setBodyOpen((v) => !v)}>
          {tf("AI 收到的全文 · {count} 字", { count: fmtCount(full.length) })}
          <ChevronDown size={13} aria-hidden />
        </button>
      )}
      {day && (
        <button type="button" className="stb-textbtn" onClick={() => openSegment({ id: seg.id, day }, segIds)}>
          {t("打开这段动态")}
          <ChevronRight size={13} aria-hidden />
        </button>
      )}
    </div>,
  );
  if (bodyOpen) {
    sections.push(
      <div key="body" className="stb-dx-body stb-private">
        {full}
      </div>,
    );
  }
  return <>{sections}</>;
};

/* =====================================================================
   命中裁切（FocusCrop + 命中框）
   ===================================================================== */

export const HitCrop: FC<{ frame: FrameRow; anchors: readonly string[]; size: Size }> = ({ frame, anchors, size }) => {
  const [natural, setNatural] = useState<Size | null>(() => naturalSizeOf(frame.id));
  const plan = useFocusPlan(frame, anchors, natural, size);
  let hit: ReactNode = null;
  if (plan) {
    const [bx, by, bw] = plan.box;
    const k = size.w / bw;
    const [hx, hy, hw, hh] = plan.hit;
    const px = (v: number) => Math.round(v * 100) / 100;
    hit = <span className="stb-dx-hit" style={{ left: px((hx - bx) * k), top: px((hy - by) * k), width: px(hw * k), height: px(hh * k) }} aria-hidden />;
  }
  return (
    <span className="stb-dx-crop">
      <FocusCrop frame={frame} anchors={anchors} size={size} onNatural={setNatural} />
      {hit}
    </span>
  );
};

/* =====================================================================
   截图文字
   ===================================================================== */

export type GatedFrame = { item: FrameItem; frame: FrameRow };

/** 按词：每次搜索的小表 + 前 3 张命中裁切 */
export const OcrTermDetail: FC<{
  term: OcrTermRow;
  frames: readonly GatedFrame[];
  startedAt: number | null;
  appRef(name: string): AppRef;
  page: AiPageValue;
}> = ({ term, frames, startedAt, appRef, page }) => {
  useT();
  const ranked = frames
    .map((g) => ({ ...g, count: kwicOf(g.frame.ocrText ?? g.item.text, [term.q], g.item.text).count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);
  return (
    <>
      <div>
        <div className="stb-dx-h">
          <b>{t("每次搜索")}</b>
          <span>{term.calls === 1 ? t("1 次") : tf("{times} 次", { times: fmtCount(term.calls) })}</span>
        </div>
        <table className="stb-sub">
          <colgroup>
            <col style={{ width: 150 }} />
            <col />
            <col style={{ width: 90 }} />
            <col style={{ width: 80 }} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" className="stb-sub-th">
                {t("时间范围")}
              </th>
              <th scope="col" className="stb-sub-th">
                {t("应用")}
              </th>
              <th scope="col" className="stb-sub-th is-end">
                {t("共匹配")}
              </th>
              <th scope="col" className="stb-sub-th is-end">
                {t("交给 AI")}
              </th>
            </tr>
          </thead>
          <tbody>
            {term.searches.map((s) => {
              const matched = s.total ?? s.given;
              return (
                <tr key={s.sig}>
                  <td className="stb-sub-td">{s.range ? dateRangeText(s.range.start, s.range.end, startedAt) : "—"}</td>
                  <td className="stb-sub-td">{s.app ? <AppCell app={appRef(s.app)} icons={page.icons} /> : <span className="stb-dim">{t("全部应用")}</span>}</td>
                  <td className="stb-sub-td is-end">{matched > 0 ? fmtCount(matched) : <span className="stb-dim">0</span>}</td>
                  <td className="stb-sub-td is-end">{matched > 0 ? fmtCount(s.given) : <span className="stb-faint">—</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {ranked.length > 0 ? (
        <div>
          <div className="stb-dx-h">
            <b>{t("命中处")}</b>
            <span>{frames.length > 3 ? tf("{count} 张截图里的前 3 张", { count: fmtCount(frames.length) }) : plural(frames.length, "1 张截图", "{count} 张截图")}</span>
          </div>
          <div className="stb-dx-crops">
            {ranked.map(({ frame }) => (
              <figure key={frame.id}>
                <HitCrop frame={frame} anchors={[term.q]} size={{ w: 210, h: 118 }} />
                <figcaption>{[frameStamp(frame.capturedAt), frame.appId ? page.appName(frame.appId) : ""].filter(Boolean).join(" · ")}</figcaption>
              </figure>
            ))}
          </div>
        </div>
      ) : term.hits === 0 ? (
        <div className="stb-dx-note">{t("这个词在这些范围里一处都没找到，AI 拿到的是空列表。")}</div>
      ) : null}
    </>
  );
};

/** 遮住时的说明 +「仍然显示」 */
const Concealed: FC<{ onReveal(): void }> = ({ onReveal }) => (
  <>
    <div className="stb-dx-note">{t("这段文字可能含敏感内容，已按你的设置遮住")}</div>
    <div>
      <button type="button" className="stb-textbtn" onClick={onReveal}>
        {t("仍然显示")}
      </button>
    </div>
  </>
);

/** 「查看这张截图 ›」+ 精确到秒的时间 */
const OpenShot: FC<{ frame: FrameRow; onOpen(): void }> = ({ frame, onOpen }) => (
  <div className="stb-dx-acts">
    <button type="button" className="stb-textbtn" onClick={onOpen}>
      {t("查看这张截图")}
      <ChevronRight size={13} aria-hidden />
    </button>
    <span className="stb-dx-note">{fullStamp(frame.capturedAt)}</span>
  </div>
);

/** AI 拿到的摘录（开头 220 字）；摘录里没有这个词时直说 */
const Excerpt: FC<{ item: FrameItem; reveal: RevealApi; q?: string }> = ({ item, reveal, q }) => {
  if (!item.text) return null;
  const concealed = reveal.concealed(item.id);
  const [before, after] = t("摘录里没有「{q}」：命中处在截图的后半部分").split("{q}");
  return (
    <div>
      <div className="stb-dx-h">
        <b>{t("AI 拿到的摘录")}</b>
        <span>{t("截图文字的开头 220 字")}</span>
      </div>
      {concealed ? (
        <Concealed onReveal={() => reveal.reveal(item.id)} />
      ) : (
        <>
          <div className="stb-dx-ex stb-private" tabIndex={-1} ref={reveal.focusRef(item.id)}>
            {item.text}
          </div>
          {q && !excerptHas(item.text, q) && (
            <div className="stb-dx-note">
              {before}
              <span className="stb-private">{q}</span>
              {after ?? ""}
            </div>
          )}
        </>
      )}
    </div>
  );
};

/** 按截图：命中裁切 + 窗口 / 命中的词 + AI 拿到的摘录 + 查看这张截图 */
export const OcrFrameDetail: FC<{ g: GatedFrame; reveal: RevealApi; onOpen(): void }> = ({ g, reveal, onOpen }) => {
  useT();
  const { item, frame } = g;
  const kwic = kwicOf(frame.ocrText ?? item.text, item.queries, item.text);
  return (
    <div className="stb-dx-two">
      <HitCrop frame={frame} anchors={item.queries} size={{ w: 320, h: 180 }} />
      <div className="stb-dx-side">
        <dl className="stb-dx-kv">
          <dt>{t("窗口")}</dt>
          <dd>{frame.windowTitle ? <span className="stb-private">{frame.windowTitle}</span> : <span className="stb-dim">{t("没有窗口标题")}</span>}</dd>
          {item.queries.length > 0 && (
            <>
              <dt>{t("命中的词")}</dt>
              <dd>
                {item.queries.map((q) => (
                  <TagCell key={q} text={q} />
                ))}
                {kwic.count > 1 && <span className="stb-dim"> {tf("这张里出现 {count} 次", { count: fmtCount(kwic.count) })}</span>}
              </dd>
            </>
          )}
          {!frame.appId && item.app ? (
            <>
              <dt>{t("应用")}</dt>
              <dd>{item.app}</dd>
            </>
          ) : null}
        </dl>
        <Excerpt item={item} reveal={reveal} q={item.queries[0]} />
        <OpenShot frame={frame} onOpen={onOpen} />
      </div>
    </div>
  );
};

/* =====================================================================
   细读截图文字
   ===================================================================== */

/** 细读一次最多给的字数（agent.ts frameBrief full） */
export const FRAME_TEXT_MAX = 6000;

export const FrameTextDetail: FC<{ g: GatedFrame; reveal: RevealApi; onOpen(): void }> = ({ g, reveal, onOpen }) => {
  useT();
  const { item, frame } = g;
  return (
    <>
      <span className="stb-dx-shotwide" onClick={onOpen}>
        <FrameThumbnail frame={frame} maxDim={960} className="ai-shot" />
      </span>
      <div>
        <div className="stb-dx-h">
          <b>{t("AI 拿到的文字")}</b>
          <span>{tf("{count} 字，最多给 {max} 字", { count: fmtCount(item.text.length), max: fmtCount(FRAME_TEXT_MAX) })}</span>
        </div>
        {reveal.concealed(item.id) ? (
          <Concealed onReveal={() => reveal.reveal(item.id)} />
        ) : (
          <div className="stb-dx-text stb-private" tabIndex={0} ref={reveal.focusRef(item.id)}>
            {item.text}
          </div>
        )}
      </div>
      <OpenShot frame={frame} onOpen={onOpen} />
    </>
  );
};

/* =====================================================================
   看截图 / 按画面内容找
   ===================================================================== */

export const ShotDetail: FC<{
  frame: FrameRow;
  /** 按画面内容找：关键词（画面描述已经在这一行的主列里整句显示） */
  keywords?: readonly string[];
  /** 没有画面描述时：AI 拿到的摘录 */
  item?: FrameItem;
  reveal?: RevealApi;
  onOpen(): void;
}> = ({ frame, keywords = [], item, reveal, onOpen }) => {
  useT();
  return (
    <div className="stb-dx-two is-wide">
      <span className="stb-dx-big" onClick={onOpen}>
        <FrameThumbnail frame={frame} maxDim={960} className="ai-shot" />
      </span>
      <div className="stb-dx-side">
        <dl className="stb-dx-kv">
          <dt>{t("窗口")}</dt>
          <dd>{frame.windowTitle ? <span className="stb-private">{frame.windowTitle}</span> : <span className="stb-dim">{t("没有窗口标题")}</span>}</dd>
          {keywords.length > 0 && (
            <>
              <dt>{t("关键词")}</dt>
              <dd>
                {keywords.map((k) => (
                  <TagCell key={k} text={k} />
                ))}
              </dd>
            </>
          )}
        </dl>
        {item && reveal && <Excerpt item={item} reveal={reveal} />}
        <OpenShot frame={frame} onOpen={onOpen} />
      </div>
    </div>
  );
};

/* =====================================================================
   完整总结的一步
   ===================================================================== */

export const SummaryStepDetail: FC<{ detail: string; frames: readonly FrameRow[]; page: AiPageValue; list: FrameRow[] }> = ({ detail, frames, page, list }) => {
  useT();
  return (
    <>
      {detail && (
        <div className="stb-private stb-dx-lead">
          {detail}
        </div>
      )}
      {frames.length > 0 && (
        <div className="stb-dx-pair">
          {frames.map((frame) => {
            const app = frame.appId ? page.appName(frame.appId) : "";
            const label = app ? tf("截图 {time} · {app}", { time: frameStamp(frame.capturedAt), app }) : frameStamp(frame.capturedAt);
            return (
              <figure key={frame.id}>
                <button type="button" className="stb-dx-im" aria-label={label} onClick={() => page.nav.openViewer(frame, list)}>
                  <FrameThumbnail frame={frame} maxDim={256} className="ai-shot" />
                </button>
                <figcaption>{[clockOf(frame.capturedAt), app].filter(Boolean).join(" · ")}</figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </>
  );
};

/* =====================================================================
   失败
   ===================================================================== */

export const FailDetail: FC<{ name: string; rawError: string; input: unknown }> = ({ name, rawError, input }) => {
  useT();
  const params = readableText(redactToolInput(name, input));
  return (
    <>
      <div>
        <div className="stb-dx-h">
          <b>{t("AI 收到的原话")}</b>
        </div>
        <div className="stb-raw stb-private">{rawError}</div>
      </div>
      {params && (
        <div>
          <div className="stb-dx-note">{t("AI 给的参数")}</div>
          <div className="stb-raw stb-private">{params}</div>
        </div>
      )}
    </>
  );
};

/** 重试过的那几次（行成功）：次数｜结果｜AI 收到的原话 */
export const RetryTable: FC<{ attempts: readonly { key: string; n: number; rawError: string; invalid: boolean }[] }> = ({ attempts }) => {
  useT();
  return (
    <table className="stb-sub">
      <colgroup>
        <col style={{ width: 72 }} />
        <col style={{ width: 150 }} />
        <col />
      </colgroup>
      <thead>
        <tr>
          <th scope="col" className="stb-sub-th">
            {t("次数")}
          </th>
          <th scope="col" className="stb-sub-th">
            {t("结果")}
          </th>
          <th scope="col" className="stb-sub-th">
            {t("AI 收到的原话")}
          </th>
        </tr>
      </thead>
      <tbody>
        {attempts.map((a) => (
          <tr key={a.key}>
            <td className="stb-sub-td">{tf("第 {n} 次", { n: a.n })}</td>
            <td className="stb-sub-td">
              {/* 认不出的报错原样写出来（可能带用户的内容）：和原话那一格一样要糊；固定的那句不糊 */}
              {a.invalid ? <span className="stb-dim">{t("参数不对，已重试")}</span> : <span className="stb-dim stb-private">{stepErrorText(a.rawError)}</span>}
            </td>
            <td className="stb-sub-td">
              <span className="stb-raw stb-private" title={a.rawError}>
                {a.rawError}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

