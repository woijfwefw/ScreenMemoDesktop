import { memo, type CSSProperties } from "react";
import { EyeOff, FileText, Star } from "lucide-react";
import type { FrameRow } from "../types";
import { FrameThumbnail } from "../ui/FrameThumbnail";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../mediaPrivacy";

/* 帧卡片（E · 融合版）：1px 细线 + 8px 圆角的白卡，16:10 缩略图在 --bg-raised 上，
   下面两行：应用图标 + 应用名 + 备注标记 + 时间；窗口标题（退化为 OCR 第一行）。
   时间线、收藏页共用；样式在 timeline/page.css 的 .fc-* 段。 */

const pad = (n: number) => String(n).padStart(2, "0");

/** HH:MM:SS（卡片一屏几百张，不走 toLocaleTimeString） */
export const fmtClock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 卡片第二行：窗口标题 → OCR 第一行非空文字 → 空串 */
export function frameSubtitle(f: FrameRow): string {
  const title = f.windowTitle?.trim();
  if (title) return title;
  const ocr = f.ocrText;
  if (!ocr) return "";
  // 逐行找第一行非空文字；OCR 可能几 KB，不整段 split
  let from = 0;
  while (from < ocr.length) {
    const nl = ocr.indexOf("\n", from);
    const line = ocr.slice(from, nl < 0 ? ocr.length : nl).trim();
    if (line) return line.length > 160 ? line.slice(0, 160) : line;
    if (nl < 0) break;
    from = nl + 1;
  }
  return "";
}

/** 应用图标：有 base64 PNG 就用图，没有就退成首字母方块 */
export function AppIcon({
  icon,
  name,
  size = 16,
  className,
  title,
}: {
  icon?: string;
  name: string;
  size?: number;
  className?: string;
  title?: string;
}) {
  const style: CSSProperties = { width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.58)) };
  return (
    <span className={`fc-appicon${icon ? " has-img" : ""}${className ? ` ${className}` : ""}`} style={style} title={title} aria-hidden={title ? undefined : true}>
      {icon ? (
        <img src={`data:image/png;base64,${icon}`} alt="" draggable={false} />
      ) : (
        (name.trim().charAt(0) || "?").toUpperCase()
      )}
    </span>
  );
}

export type FrameCardProps = {
  frame: FrameRow;
  appName: (id: string | null) => string;
  icon?: string;
  onOpen: (f: FrameRow) => void;
  onToggleStar?: (f: FrameRow) => void;
  /** 活动条 / 右栏跳转到某个 10 分钟格后，命中的几张卡轻闪一下 */
  flash?: boolean;
  /** 第二行显示备注而不是窗口标题（收藏页：备注是收藏的意义所在） */
  showNote?: boolean;
};

function FrameCardImpl({ frame: f, appName, icon, onOpen, onToggleStar, flash, showNote }: FrameCardProps) {
  const name = appName(f.appId);
  const note = f.note?.trim() ?? "";
  // 隐私模式 / NSFW 保护把缩略图模糊了：窗口标题与 OCR 首行同样是画面内容，不能写在卡片上。
  // 备注是用户自己写的，不在遮挡范围内（收藏页靠它认帧）。
  const protection = useMediaProtection();
  const concealed = (protection.privacyMode && isPrivateFrame(f)) || (protection.nsfwProtection && isNsfwFrame(f));
  const noteRow = !!showNote && !!note;
  const sub = noteRow ? note : concealed ? "" : frameSubtitle(f);
  const time = fmtClock(f.capturedAt);

  return (
    <article
      className={`fc-card${f.starred ? " is-starred" : ""}${flash ? " flash" : ""}`}
      role="button"
      tabIndex={0}
      data-frame-id={f.id}
      aria-label={`${name} · ${time}${f.starred ? " · 已收藏" : ""}${note ? " · 有备注" : ""}`}
      onClick={() => onOpen(f)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(f);
        }
      }}
    >
      <div className="fc-thumb">
        <FrameThumbnail frame={f} maxDim={480} />
        {onToggleStar && (
          <button
            type="button"
            className="fc-star"
            title={f.starred ? "取消收藏" : "收藏"}
            aria-label={f.starred ? "取消收藏" : "收藏"}
            aria-pressed={f.starred}
            onClick={(e) => {
              e.stopPropagation();
              onToggleStar(f);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Star aria-hidden />
          </button>
        )}
      </div>
      <div className="fc-meta">
        <div className="fc-meta-top">
          <AppIcon icon={icon} name={name} size={16} />
          <span className="fc-app" title={name}>
            {name}
          </span>
          {note && !noteRow && (
            <span className="fc-note-ind" title={`备注：${note}`}>
              <FileText aria-hidden />
            </span>
          )}
          <time className="fc-time" dateTime={new Date(f.capturedAt).toISOString()}>
            {time}
          </time>
        </div>
        {/* 没有标题时也占住这一行，卡片高度在网格里保持一致 */}
        {concealed && !noteRow ? (
          <div className="fc-sub is-concealed">
            <EyeOff aria-hidden />
            <span>已模糊</span>
          </div>
        ) : (
          <div className={`fc-sub${noteRow ? " is-note" : ""}`} title={sub || undefined}>
            {noteRow && <FileText aria-hidden />}
            <span>{sub || " "}</span>
          </div>
        )}
      </div>
    </article>
  );
}

/** memo：时间线滚动联动会频繁重渲染页面，卡片本身的 props 不变就不重画 */
export const FrameCard = memo(FrameCardImpl);
