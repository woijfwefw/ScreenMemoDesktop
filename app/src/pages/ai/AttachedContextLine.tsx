/**
 * M5 Composer：用户气泡上的附加上下文（规格 §5.1）。数据来自这条用户消息里的 data-sm-query-context part（readQueryContext）。
 * - position="top"：气泡顶部，每张上下文卡一行折叠小卡「[缩略图 24×15] 时间线 · 今天 14:52 · Figma — Bean There 海报 v3 ⌄」，
 *   点开显示原卡（64×40 缩略图，点缩略图打开查看器）；
 * - position="bottom"：气泡底部一行 --fs-3 muted「📅 本周 · Figma」（悬停写出发送时解析出的确切区间）。
 * 缩略图按 id 现取（frames_by_ids）：截图删了就显示「截图已删除」，隐私模式 / 成人内容保护按现在的设置遮挡（标题也不写）。
 *
 * F 把它挂在 SmUserMessage（Ai.tsx）的气泡里，上下各一个。
 */
import { useEffect, useMemo, useState, type FC } from "react";
import { getExternalStoreMessages, useAuiState } from "@assistant-ui/react";
import { Calendar, ChevronDown, ImageOff } from "lucide-react";
import { t, useT } from "../../i18n";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { invoke } from "../../platform";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { CardIcon, cardOrigin, cardTitle } from "./ComposerContext";
import { useAiPage } from "./context";
import { readQueryContext, type QueryContextAttachment, type QueryContextPayload } from "./queryContext";
import { chipLabel, fmtSpan, fmtWhen } from "./scopeResolver";
import "./composer.css";

/* ---------------- 按 id 取帧（缩略图用；删了的记 null） ---------------- */

const frameCache = new Map<number, FrameRow | null>();
const inflight = new Map<number, Promise<void>>();

if (typeof window !== "undefined") {
  // 删帧 / 清理之后重新取
  window.addEventListener("sm-storage-updated", () => frameCache.clear());
}

function fetchFrames(ids: readonly number[]): Promise<void> {
  const missing = ids.filter((id) => !frameCache.has(id) && !inflight.has(id));
  if (!missing.length) return Promise.all(ids.map((id) => inflight.get(id)).filter(Boolean)).then(() => undefined);
  const job = invoke<FrameRow[]>("frames_by_ids", { ids: missing })
    .then((rows) => {
      const found = new Map((rows ?? []).map((r) => [r.id, r]));
      for (const id of missing) frameCache.set(id, found.get(id) ?? null);
    })
    .catch(() => {
      /* 取不到：这次不显示缩略图，下次再试 */
    })
    .finally(() => missing.forEach((id) => inflight.delete(id)));
  missing.forEach((id) => inflight.set(id, job));
  return job;
}

/** id → 帧（undefined = 还在取；null = 已删除 / 取不到） */
function useFrame(id: number | undefined, getCached: (id: number) => FrameRow | undefined): FrameRow | null | undefined {
  const [, bump] = useState(0);
  const cached = id == null ? null : (getCached(id) ?? frameCache.get(id));
  useEffect(() => {
    if (id == null || cached !== undefined) return;
    let alive = true;
    void fetchFrames([id]).then(() => alive && bump((n) => n + 1));
    return () => {
      alive = false;
    };
  }, [id, cached]);
  return cached;
}

/* ---------------- 顶部：折叠的上下文卡 ---------------- */

const SHORT_SOURCE: Record<string, string> = { timeline: "时间线", dynamics: "动态", search: "搜索结果" };

const AttachedCard: FC<{ card: QueryContextAttachment; payload: QueryContextPayload }> = ({ card, payload }) => {
  const page = useAiPage();
  const protection = useMediaProtection();
  const [open, setOpen] = useState(false);
  const frameId = card.frameIds?.[0];
  const frame = useFrame(frameId, page.evidence.getFrame);
  const appName = (id: string | null) => (id && payload.appNames?.[id]) || page.appName(id);
  // 现在的设置 + 帧本身（还在的话按它的屏幕文字判断；删了就按发送时记下的标记）
  const concealed =
    (protection.privacyMode && (frame ? isPrivateFrame(frame) : !!card.sensitive)) ||
    (protection.nsfwProtection && (frame ? isNsfwFrame(frame) : !!card.nsfw));
  const deleted = frameId != null && frame === null;
  const title = cardTitle(card, appName, concealed);
  const now = Date.now();
  const source = card.via === "favorites" ? t("收藏") : t(SHORT_SOURCE[card.source] ?? "时间线");
  const when =
    card.kind === "frame"
      ? card.at != null
        ? fmtWhen(card.at, now)
        : ""
      : card.start != null && card.end != null
        ? fmtSpan(card.start, card.end, now)
        : "";
  const line = [source, when, title].filter(Boolean).join(" · ");

  const thumb = (cls: string, maxDim: number) =>
    frame ? (
      <FrameThumbnail frame={frame} maxDim={maxDim} className={cls} />
    ) : deleted ? (
      <span className={`${cls} aic-att-gone`} title={t("截图已删除")}>
        <ImageOff size={12} strokeWidth={1.75} aria-hidden />
      </span>
    ) : frameId != null ? (
      <span className={`${cls} aic-att-ph`} aria-hidden />
    ) : (
      <span className={`${cls} aic-att-ph aic-att-icon`} aria-hidden>
        <CardIcon card={card} size={12} />
      </span>
    );

  return (
    <div className={`aic-att${open ? " open" : ""}`}>
      <button type="button" className="aic-att-line" aria-expanded={open} title={line} onClick={() => setOpen((v) => !v)}>
        {thumb("aic-att-thumb", 64)}
        <span className="aic-att-tx">{line}</span>
        <ChevronDown size={14} strokeWidth={1.75} className="aic-att-chev" aria-hidden />
      </button>
      {open && (
        <div className="aic-ctx aic-ctx-static">
          {frame ? (
            <button type="button" className="aic-ctx-thumb" title={t("查看这张截图")} aria-label={t("查看这张截图")} onClick={() => page.nav.openViewer(frame, [frame])}>
              <FrameThumbnail frame={frame} maxDim={160} />
            </button>
          ) : (
            <span className="aic-ctx-thumb aic-ctx-ph" aria-hidden>
              {deleted ? <ImageOff size={16} strokeWidth={1.75} /> : <CardIcon card={card} size={16} />}
            </span>
          )}
          <div className="aic-ctx-text">
            <div className="aic-ctx-k">
              <CardIcon card={card} />
              <span>{deleted ? `${cardOrigin(card, now)} · ${t("截图已删除")}` : cardOrigin(card, now)}</span>
            </div>
            <div className="aic-ctx-c" title={title}>
              {title}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ---------------- 底部：范围一行 ---------------- */

const ScopeLine: FC<{ payload: QueryContextPayload }> = ({ payload }) => {
  const page = useAiPage();
  const appName = (id: string) => payload.appNames?.[id] || page.appName(id);
  const time = payload.chips.find((c) => c.kind === "time");
  const now = Date.now();
  // 发送时的「本周」：按发送那一刻解析（chip 里只记了预设名）
  const at = payload.sentAt ?? now;
  const pieces: string[] = [];
  if (time) pieces.push(chipLabel(time, { now: at, appName }));
  for (const c of payload.chips) if (c.kind === "app") pieces.push(chipLabel(c, { appName }));
  for (const c of payload.chips) if (c.kind === "segment") pieces.push(chipLabel(c));
  if (!pieces.length) return null;
  // 悬停：发送时解析出的确切区间（过几天再看，「本周」指的是哪一周一目了然）
  const exact = payload.start != null && payload.end != null ? fmtSpan(payload.start, payload.end, now) : undefined;
  return (
    <div className="aic-scope-line" title={exact}>
      <Calendar size={12} strokeWidth={1.75} aria-hidden />
      <span>{pieces.join(" · ")}</span>
    </div>
  );
};

export const AttachedContextLine: FC<{ position: "top" | "bottom" }> = ({ position }) => {
  useT();
  const message = useAuiState((s) => s.message);
  const original = useMemo(() => getExternalStoreMessages<any>(message as any)?.[0], [message]);
  const payload = useMemo(() => readQueryContext(original), [original]);
  if (!payload) return null;
  if (position === "bottom") return <ScopeLine payload={payload} />;
  if (!payload.attachments.length) return null;
  return (
    <div className="aic-atts">
      {payload.attachments.map((card, i) => (
        <AttachedCard key={i} card={card} payload={payload} />
      ))}
    </div>
  );
};
