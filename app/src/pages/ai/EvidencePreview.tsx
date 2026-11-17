/**
 * M4 Answer：证据悬停预览（规格 §5.5）——悬停 chip 150ms 或 Tab 聚焦时弹出 .sh-pop：
 * 1–2 张 16:9 预览（一张 344×194，两张各 264 宽；object-fit: contain，maxDim 1024 和正文单张图、高分屏下的并排图共用缓存），下面写「11/15 14:41 · [图标] Figma」；
 * 正文里的「图 N」标记只在对应的大图露出不到一半、或超过 8 张上限没出大图时才弹（EvidenceChip）；底部「[Enter] 打开 · [←→] 在本回答 7 张里切换」+「在时间线中定位」。
 * Esc 关（useEscapeLayer）。用 portal + fixed 定位：对话列会滚动 / 裁切，弹层不能被裁掉；下面放不下就翻到 chip 上方。
 * 说明只写时刻和应用名，不写窗口标题。
 */
import { useLayoutEffect, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { AppWindow, LocateFixed } from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { t, tf, useT } from "../../i18n";
import { useAiPage, useEscapeLayer } from "./context";
import { shortDate, shortDateFrom } from "./dateFormat";
import "./answer.css";

export type EvidencePreviewProps = {
  /** 触发它的 chip 元素（定位用） */
  anchor: HTMLElement | null;
  messageId: string;
  /** 这处引用的帧（预览前 1–2 张） */
  frames: FrameRow[];
  /** 本回答引用的全部截图（查看器在里面 ← →） */
  list: FrameRow[];
  onClose: () => void;
  /** 指针进 / 出弹层（chip 用它保持弹层开着，好去点「在时间线中定位」） */
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
};

const pad2 = (n: number) => String(n).padStart(2, "0");
/** 「11/15 14:41」/「Nov 15 14:41」（日期按界面语言：dateFormat.ts） */
export const frameStamp = (ms: number) => `${shortDate(ms)} ${clockOf(ms)}`;
/** 「14:41」 */
export const clockOf = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const sameLocalDay = (a: number, b: number) => {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};
/**
 * 证据 chip 上的时刻：今天的只写「14:41」，别的日子带上日期「11/14 14:41」（英文「Nov 14 14:41」），不是今年再加年份
 * 「2025/11/14 14:41」（和右栏「来源」、悬停预览、覆盖卡同一种写法，免得正文写「16:21」、右栏写「11/14 16:21」对不上）。
 */
export const evidenceStamp = (ms: number, now = Date.now()) => {
  if (sameLocalDay(ms, now)) return clockOf(ms);
  return `${shortDateFrom(ms, now)} ${clockOf(ms)}`;
};
/** 一段时间「13:05–14:20」；不是今天的在前面带一次日期「11/14 13:05–14:20」 */
export const evidenceRange = (start: number, end: number, now = Date.now()) => {
  const head = evidenceStamp(start, now);
  if (!(end > start)) return head;
  return `${head}–${sameLocalDay(start, end) ? clockOf(end) : evidenceStamp(end, now)}`;
};

/**
 * 应用图标（16 / 12px）：有图标用图；没有时 16px 及以上退成首字母方块（字号 12px：中文小字下限，「微信」的「微」也看得清）；
 * 更小的方块放不下 12px 的字，用中性的窗口图标（应用名就在旁边写着）
 */
export function AppGlyph({ icon, name, size = 16 }: { icon?: string; name: string; size?: number }) {
  if (icon) {
    return <img className="aim-appic" src={`data:image/png;base64,${icon}`} alt="" draggable={false} style={{ width: size, height: size }} />;
  }
  if (size < 16) return <AppWindow className="aim-appic aim-appic-generic" size={size} aria-hidden />;
  return (
    <span className="aim-appic aim-appic-letter" aria-hidden style={{ width: size, height: size }}>
      {(Array.from(name.trim())[0] ?? "?").toUpperCase()}
    </span>
  );
}

const GAP = 8;
const MARGIN = 8;

export const EvidencePreview: FC<EvidencePreviewProps> = ({ anchor, messageId, frames, list, onClose, onPointerEnter, onPointerLeave }) => {
  useT();
  const page = useAiPage();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEscapeLayer(true, onClose);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!anchor || !el) return;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.min(Math.max(MARGIN, a.left - 40), Math.max(MARGIN, vw - w - MARGIN));
      const below = a.bottom + GAP;
      const top = below + h <= vh - MARGIN || a.top - GAP - h < MARGIN ? below : a.top - GAP - h;
      setPos({ top: Math.round(top), left: Math.round(left) });
    };
    place();
    // 对话滚动 / 窗口变化时 chip 移走了：直接关掉（不跟着飘）
    const close = () => onClose();
    const scroller = anchor.closest('[data-slot="aui_thread-viewport"]') ?? window;
    scroller.addEventListener("scroll", close, { passive: true });
    window.addEventListener("resize", close);
    return () => {
      scroller.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
    };
  }, [anchor, onClose, frames.length]);

  if (!anchor || frames.length === 0) return null;
  const shown = frames.slice(0, 2);
  const first = shown[0];
  return createPortal(
    <div
      ref={ref}
      className={`sh-pop aim-preview${shown.length > 1 ? " is-two" : ""}`}
      role="dialog"
      aria-label={t("截图预览")}
      data-turn={messageId}
      style={{ position: "fixed", top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? "visible" : "hidden" }}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      <div className="aim-preview-shots">
        {shown.map((frame) => {
          const name = page.appName(frame.appId);
          return (
            <figure key={frame.id} className="aim-preview-shot">
              <FrameThumbnail frame={frame} maxDim={1024} className="aim-preview-img" />
              <figcaption>
                <b>{frameStamp(frame.capturedAt)}</b>
                <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={name} size={12} />
                <span className="aim-preview-app">{name}</span>
              </figcaption>
            </figure>
          );
        })}
      </div>
      <div className="aim-preview-ft">
        <span className="aim-preview-hint">
          <kbd className="sh-kbd">Enter</kbd>
          {t("打开")}
        </span>
        {list.length > 1 && (
          <span className="aim-preview-hint">
            <kbd className="sh-kbd">← →</kbd>
            {tf("在本回答 {n} 张里切换", { n: list.length })}
          </span>
        )}
        <span className="aim-sp" />
        <button
          type="button"
          className="aim-link"
          onClick={() => {
            onClose();
            page.nav.locateInTimeline(first.capturedAt);
          }}
        >
          <LocateFixed size={14} aria-hidden />
          {t("在时间线中定位")}
        </button>
      </div>
    </div>,
    document.body,
  );
};
