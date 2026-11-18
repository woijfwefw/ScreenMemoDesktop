/**
 * D03 · 时刻 chip 的悬停预览卡（规格 §3.4「预览卡」，Recall 式）——悬停 chip 150ms 或 Tab 聚焦时弹出 .sh-pop.aim-pv：
 * - 宽 296、内距 8：一张 280×158 的焦点裁切（FocusCrop，裁切框按正文并排图 346×196 算、等比缩小；锚点 = chip 所在那一行 / 那一句的锚点词）；
 * - 有强命中（focusCrop.isStrongHit：数字 + 单位、引号里的词、像标签一样出现的应用名）：
 *   .aim-pv-ocr = 命中的那一行截图文字（命中框和同一行、在裁切框里的邻居按 x 拼接），锚点用 <mark>；
 *   .aim-pv-meta = 12px 应用图标 + 应用名 · 窗口标题（.aim-pv-win，省略）+ 右侧「17:25:13」。
 * - 没有强命中（对话 4 末段「最后一段样本显示 Telegram」那张：句子里没有一样东西出现在截图文字里）：不裁，整张图按比例缩放；
 *   不拿本轮检索词凑一行无关的 OCR 碎片（「O 14小时前」），那一行改写窗口标题（.aim-pv-title > .aim-pv-win，最多两行），
 *   .aim-pv-meta 只写应用和时刻。没有窗口标题就只有 meta 那一行。
 * - 没有应用 id 的帧不写「未知」。
 * - 设置里开了隐私模式 / NSFW 保护、这一帧被认成敏感的（isPrivateFrame / isNsfwFrame，同 FrameCard、查看器）：图照旧模糊，
 *   不写屏幕文字那一行、不写窗口标题，换一句「已按你的设置遮住」，只留应用和时刻。
 * - 定位：右边缘对齐正文栏（anchor.closest(".aim-md")）的右边缘、不超出栏；下面放不下翻到 chip 上方。portal + fixed：
 *   对话列会滚动 / 裁切，弹层不能被裁掉；对话一滚动就关（不跟着飘）。Esc 关（useEscapeLayer）。
 * - 没有旧的脚注（Enter / ←→ / 在时间线中定位）：Enter 在 chip 上照旧开查看器，定位交给时间带和图注的当天位置刻度。
 * 多帧 chip 只预览第一张。
 *
 * 另外放着几处共用的小件（契约，别处在用）：AppGlyph（应用图标）；clockOf / frameStamp / evidenceStamp / evidenceRange
 * （实现挪到了 dateFormat.ts，这里原样转出）。
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type FC, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { AppWindow } from "lucide-react";
import type { FrameRow } from "../../types";
import { t, useT } from "../../i18n";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { useAiPage, useEscapeLayer } from "./context";
import { clockSecOf } from "./dateFormat";
import { anchorTerms, markTerms, regionExtent, regionsOfFrame, regionsOverflow, strongLine, type Size } from "./focusCrop";
import { FocusCrop, naturalSizeOf } from "./FocusCrop.tsx";
import "./answer.css";

export { clockOf, evidenceRange, evidenceStamp, frameStamp } from "./dateFormat";

/* =====================================================================
   应用图标
   ===================================================================== */

/** 深色图标（按图标数据记）：画到 16×16 canvas，不透明像素占一半以上、平均亮度 < 0.2 */
const darkIcons = new Map<string, boolean>();

function isDarkIcon(img: HTMLImageElement): boolean {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext("2d", { willReadFrequently: true } as CanvasRenderingContext2DSettings);
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, 16, 16);
    const data = ctx.getImageData(0, 0, 16, 16).data;
    let opaque = 0;
    let lum = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      opaque += 1;
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    return opaque > 128 && lum / opaque < 0.2;
  } catch {
    // 读不了像素（跨源等）：不加细环
    return false;
  }
}

/**
 * 应用图标（16 / 12px）：有图标用图；没有时 16px 及以上退成首字母方块（字号 12px：中文小字下限，「微信」的「微」也看得清）；
 * 更小的方块放不下 12px 的字，用中性的窗口图标（应用名就在旁边写着）。
 * 深色图标（ScreenMemo 自己的深色圆形图标这类）加 data-dark：暗色主题下 answer.css 给它一圈 1px 的浅色细环，免得糊进背景。
 */
export function AppGlyph({ icon, name, size = 16 }: { icon?: string; name: string; size?: number }) {
  if (icon) {
    const dark = darkIcons.get(icon);
    const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
      if (darkIcons.has(icon)) return;
      const value = isDarkIcon(e.currentTarget);
      darkIcons.set(icon, value);
      if (darkIcons.size > 300) darkIcons.delete(darkIcons.keys().next().value as string);
      if (value) e.currentTarget.setAttribute("data-dark", "");
    };
    return (
      <img
        className="aim-appic"
        src={`data:image/png;base64,${icon}`}
        alt=""
        draggable={false}
        data-dark={dark ? "" : undefined}
        onLoad={dark === undefined ? onLoad : undefined}
        style={{ width: size, height: size }}
      />
    );
  }
  if (size < 16) return <AppWindow className="aim-appic aim-appic-generic" size={size} aria-hidden />;
  return (
    <span className="aim-appic aim-appic-letter" aria-hidden style={{ width: size, height: size }}>
      {(Array.from(name.trim())[0] ?? "?").toUpperCase()}
    </span>
  );
}

/* =====================================================================
   预览卡
   ===================================================================== */

/** 卡里那张裁切图的尺寸 */
export const PREVIEW_CROP: Size = { w: 280, h: 158 };
/** 卡里的裁切框按正文并排图（346×196）算：和正文那张图是同一块，只是等比缩小（稿子 hover.png） */
export const PREVIEW_PLAN: Size = { w: 346, h: 196 };

/**
 * chip 所在那一行（表格行：除证据格外的单元格）/ 那一句（.aim-sent）/ 那一项 / 那一段的文字 → 锚点词
 */
export function contextAnchors(el: HTMLElement | null): string[] {
  if (!el) return [];
  const row = el.closest("tr");
  if (row) {
    const cells = Array.from(row.children).filter((cell) => !cell.hasAttribute("data-ev"));
    return anchorTerms(cells.map((cell) => cell.textContent ?? "").join(" "));
  }
  const scope = el.closest(".aim-sent") ?? el.closest("li") ?? el.closest("p");
  return anchorTerms(scope?.textContent ?? "");
}

export type EvidencePreviewCardProps = {
  messageId: string;
  frame: FrameRow;
  anchors: readonly string[];
  style?: CSSProperties;
  cardRef?: (el: HTMLDivElement | null) => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
};

/** 卡本身（不定位、不挂 portal：静态渲染和单测直接用它） */
export function EvidencePreviewCard({ messageId, frame, anchors, style, cardRef, onPointerEnter, onPointerLeave }: EvidencePreviewCardProps) {
  useT();
  const page = useAiPage();
  const protection = useMediaProtection();
  const [natural, setNatural] = useState<Size | null>(() => naturalSizeOf(frame.id));
  // 隐私模式 / NSFW 保护遮住的帧（同 FrameCard、查看器）：图照旧模糊，屏幕文字那一行和窗口标题都不写，只留应用和时刻
  const concealed = (protection.privacyMode && isPrivateFrame(frame)) || (protection.nsfwProtection && isNsfwFrame(frame));
  const regions = concealed ? [] : regionsOfFrame(frame);
  // 那一行字（只在有强命中时）：原图尺寸还不知道、或和 OCR 坐标对不上时，按 region 的外包估一个框（只用来挑同一行的邻居）
  const img = natural && !regionsOverflow(regions, natural) ? natural : regionExtent(regions);
  const ocr = regions.length > 0 ? strongLine(regions, anchors, img, PREVIEW_PLAN) : null;
  const line = ocr?.text ?? "";
  const app = frame.appId ? page.appName(frame.appId) : "";
  const win = concealed ? "" : (frame.windowTitle ?? "").trim();
  // 没有强命中：那一行改写窗口标题，meta 里就不再重复它
  const winInMeta = !!line && !!win;
  return (
    <div
      ref={cardRef}
      className="sh-pop aim-pv"
      role="dialog"
      aria-label={t("截图预览")}
      data-turn={messageId}
      style={style}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      <div className="aim-pv-crop">
        <FocusCrop frame={frame} anchors={anchors} size={PREVIEW_CROP} planSize={PREVIEW_PLAN} onNatural={setNatural} />
      </div>
      {concealed ? (
        <div className="aim-pv-title aim-pv-concealed">{t("这张截图可能含敏感内容，文字已按你的设置遮住")}</div>
      ) : line ? (
        <div className="aim-pv-ocr">
          {markTerms(line, ocr?.terms ?? []).map(([text, hit], i) => (hit ? <mark key={i}>{text}</mark> : <span key={i}>{text}</span>))}
        </div>
      ) : (
        win && (
          <div className="aim-pv-title">
            <span className="aim-pv-win" title={win}>
              {win}
            </span>
          </div>
        )
      )}
      <div className="aim-pv-meta">
        {app && (
          <>
            <AppGlyph icon={frame.appId ? page.icons[frame.appId] : undefined} name={app} size={12} />
            <span className={`aim-pv-app${winInMeta ? "" : " is-solo"}`}>{app}</span>
          </>
        )}
        {app && winInMeta && <span aria-hidden="true">·</span>}
        {winInMeta && (
          <span className="aim-pv-win" title={win}>
            {win}
          </span>
        )}
        <span className="aim-pv-t">{clockSecOf(frame.capturedAt)}</span>
      </div>
    </div>
  );
}

export type EvidencePreviewProps = {
  /** 触发它的 chip 元素（定位、取锚点用） */
  anchor: HTMLElement | null;
  messageId: string;
  /** 这处引用的帧（只预览第一张） */
  frames: FrameRow[];
  /** 本轮的截图文字检索词。不再用于裁切：检索词是整轮的，不是这一处引用说的东西（对话 4 的「小时」命中「14小时前」），
   *  只算弱命中——卡上不裁、不出 OCR 那一行。留着这个参数，调用方（TimeChip）照旧传 */
  queries?: readonly string[];
  onClose: () => void;
  /** 指针进 / 出弹层（chip 用它保持弹层开着） */
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
};

const GAP = 8;
const MARGIN = 8;

export const EvidencePreview: FC<EvidencePreviewProps> = ({ anchor, messageId, frames, onClose, onPointerEnter, onPointerLeave }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [anchors] = useState(() => contextAnchors(anchor));
  useEscapeLayer(true, onClose);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!anchor || !el) return;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const col = anchor.closest(".aim-md")?.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      // 右边缘对齐正文栏的右边缘，不超出栏；找不到栏时靠着 chip
      let left = col && col.width > 0 ? Math.max(col.left, col.right - w) : a.left - 40;
      left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, vw - w - MARGIN));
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

  const frame = frames[0];
  if (!anchor || !frame) return null;
  return createPortal(
    <EvidencePreviewCard
      messageId={messageId}
      frame={frame}
      anchors={anchors}
      cardRef={(el) => {
        ref.current = el;
      }}
      style={{ position: "fixed", top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? "visible" : "hidden" }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    />,
    document.body,
  );
};
