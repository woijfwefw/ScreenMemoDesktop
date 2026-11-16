import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Minus,
  Plus,
  Scan,
  Star,
  X,
} from "lucide-react";
import { convertFileSrc, invoke } from "../platform";
import type { FrameRow, HomeStats } from "../types";
import { fmtSize, parseRegions } from "../format";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { AiAssistantIcon } from "../shell/AiIcon";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../mediaPrivacy";
import { t, tf } from "../i18n";
import { splitKeywords, webLinkTip, webLinkView, type AiRange } from "../pages/dynamics/model";
import { WebLink } from "../pages/dynamics/WebEntry";
import { AppIcon, fmtClock } from "./FrameCard";

/** 动态页交给查看器的帧多带一个 aiRange：这条 AI 描述覆盖的首末两张的时间与张数（别的页面没有） */
type ViewerFrame = FrameRow & { aiRange?: AiRange };

/* ---------- 这一帧对上的网页（浏览器扩展）：frame_page，主进程已按当前浏览器设置过滤 ---------- */

type FramePage = { url: string | null; domain: string | null };
const PAGES = new Map<number, { at: number; page: FramePage | null }>();
const PAGE_TTL = 30_000;
/** 主进程有没有 frame_page（老主进程没有：问过一次失败就不再问） */
let hasFramePage = true;

function asPage(v: unknown): FramePage | null {
  if (!v || typeof v !== "object") return null;
  const r = v as { url?: unknown; domain?: unknown };
  const url = typeof r.url === "string" && r.url.trim() ? r.url : null;
  const domain = typeof r.domain === "string" && r.domain.trim() ? r.domain : null;
  return url || domain ? { url, domain } : null;
}

const cachedPage = (id: number) => {
  const hit = PAGES.get(id);
  return hit && Date.now() - hit.at < PAGE_TTL ? hit : null;
};

/** 帧带着 url / domain（调用方已经知道）就直接用；否则问 frame_page。没对上网页 = null（「网页」行不出现） */
function useFramePage(frame: FrameRow): FramePage | null {
  const preset = frame.url !== undefined || frame.domain !== undefined ? asPage({ url: frame.url, domain: frame.domain }) : undefined;
  const [state, setState] = useState<{ id: number; page: FramePage | null } | null>(null);
  const ask = preset === undefined;
  useEffect(() => {
    if (!ask || !hasFramePage) return;
    const id = frame.id;
    const hit = cachedPage(id);
    if (hit) {
      setState({ id, page: hit.page });
      return;
    }
    let live = true;
    invoke<unknown>("frame_page", { frameId: id })
      .then((r) => {
        const page = asPage(r);
        PAGES.set(id, { at: Date.now(), page });
        if (PAGES.size > 500) PAGES.delete(PAGES.keys().next().value as number);
        if (live) setState({ id, page });
      })
      .catch((e) => {
        if (/未知桌面命令[:：]\s*frame_page\b|unknown (?:desktop )?command/i.test(String(e))) hasFramePage = false;
        if (live) setState({ id, page: null });
      });
    return () => {
      live = false;
    };
  }, [ask, frame.id]);
  if (preset !== undefined) return preset;
  if (state?.id === frame.id) return state.page;
  return cachedPage(frame.id)?.page ?? null;
}

/* 帧详情对话框（E · 融合版）：左边大图舞台（缩放 / 平移 / OCR 命中框 / 隐私遮挡），
   右边 384px 信息面板（收藏 · 复制文字 · 打开所在文件夹，详情 | OCR 文本）。
   App.tsx 只负责 { frame, list } 状态与 patchFrame 同步；样式在 timeline/page.css 的 .vw-* 段。 */

export type ViewerProps = {
  frame: FrameRow;
  list: FrameRow[];
  /** 当前搜索词（"" = 不在搜索）→ 图上画 OCR 命中框、OCR 文本里标出命中 */
  highlight: string;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  devices: HomeStats["devices"];
  onNavigate: (f: FrameRow) => void;
  onClose: () => void;
  onToggleStar: (f: FrameRow) => void;
  onSaveNote: (f: FrameRow, note: string) => void;
};

type Size = { w: number; h: number };
/** 原图尺寸记在帧 id 名下：切帧后新图 onLoad 之前，旧尺寸只拿来占位排版，不拿来画命中框 */
type Natural = Size & { id: number };

const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (n: number) => String(n).padStart(2, "0");
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
/** 缩放按 25% 一档取整，显示的百分比始终是整档 */
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 4) / 4));
/** 舞台四周留白：左右要给上一帧 / 下一帧按钮让位 */
const STAGE_PAD_X = 64;
const STAGE_PAD_Y = 28;

const PLATFORM_LABEL: Record<string, string> = { windows: "Windows", macos: "macOS", linux: "Linux", android: "Android", ios: "iOS" };

const isTextTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** OCR 文本里把搜索词标出来 */
function markHits(text: string, q: string): { nodes: ReactNode; hits: number } {
  if (!q) return { nodes: text, hits: 0 };
  const parts = text.split(new RegExp(`(${escapeRe(q)})`, "gi"));
  if (parts.length === 1) return { nodes: text, hits: 0 };
  return {
    nodes: parts.map((p, i) => (i % 2 ? <mark key={i} className="vw-mark">{p}</mark> : p)),
    hits: (parts.length - 1) / 2,
  };
}

export default function Viewer({
  frame,
  list,
  highlight,
  appName,
  icons,
  devices,
  onNavigate,
  onClose,
  onToggleStar,
  onSaveNote,
}: ViewerProps) {
  const name = appName(frame.appId);
  const windowTitle = frame.windowTitle?.trim() ?? "";
  const ocr = frame.ocrText?.trim() ? frame.ocrText : "";
  const query = highlight.trim();
  // 「信息」里「窗口」下面的「网页」：显示规则和动态抽屉一样（Unicode 主机 + 路径，查询串折叠，提示框里是完整地址）
  const page = useFramePage(frame);
  const pageView = useMemo(() => (page?.url ? webLinkView(page.url) : null), [page?.url]);

  const idx = useMemo(() => list.findIndex((f) => f.id === frame.id), [list, frame.id]);
  const prev = idx > 0 ? list[idx - 1] : null;
  const next = idx >= 0 && idx < list.length - 1 ? list[idx + 1] : null;

  /* ---------- 每帧独立的视图状态：切到别的帧就回到「适应窗口 + 重新模糊」 ---------- */
  const [viewId, setViewId] = useState(frame.id);
  const [zoom, setZoom] = useState(1);
  const [revealed, setRevealed] = useState(false);
  const [natural, setNatural] = useState<Natural | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealFailed, setRevealFailed] = useState(false);
  if (viewId !== frame.id) {
    // 渲染期调整状态（React 推荐写法）：不等 effect，新图第一帧就按新状态画
    setViewId(frame.id);
    setZoom(1);
    setRevealed(false);
    // natural 不清：新图加载完之前继续按旧尺寸占位排版（舞台不塌成 1px 再撑开）；
    // 但它属于上一帧 —— 新图在自己的 onLoad 之前隐藏（.pending），命中框也只认本帧的尺寸。
    setLoadFailed(false);
    setCopied(false);
    setRevealFailed(false);
  }
  const [tab, setTab] = useState<"info" | "ocr">("info");

  const protection = useMediaProtection();
  const privateMatch = protection.privacyMode && isPrivateFrame(frame);
  const nsfwMatch = protection.nsfwProtection && isNsfwFrame(frame);
  const protectedFrame = privateMatch || nsfwMatch;
  const concealed = protectedFrame && !revealed;
  const protectedLabel = privateMatch && nsfwMatch ? "隐私与 NSFW 保护" : privateMatch ? "隐私模式" : "NSFW 保护";
  /** 当前这张图自己的原图尺寸（null = 还没加载完 / 加载失败） */
  const ownSize = natural && natural.id === frame.id && !loadFailed ? natural : null;

  /* ---------- 舞台尺寸 → 适应窗口的基准尺寸 ---------- */
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState<Size | null>(null);
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    // 量不带滚动条的外层：放大后出现滚动条不会反过来改变基准尺寸
    const measure = () =>
      setAvail({ w: Math.max(80, el.clientWidth - STAGE_PAD_X * 2), h: Math.max(60, el.clientHeight - STAGE_PAD_Y * 2) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const base = useMemo<Size | null>(() => {
    if (!natural || !avail) return null;
    const s = Math.min(avail.w / natural.w, avail.h / natural.h, 1);
    return { w: natural.w * s, h: natural.h * s };
  }, [natural, avail]);
  const shownSize = base ? { w: Math.round(base.w * zoom), h: Math.round(base.h * zoom) } : null;

  /* 缩放时记住视口中心落在图上的相对位置，缩放后滚回同一点 */
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const anchor = useRef<{ cx: number; cy: number } | null>(null);
  const changeZoom = (value: number) => {
    const z = clampZoom(value);
    if (z === zoomRef.current) return;
    const st = stageRef.current;
    if (st) {
      anchor.current = {
        cx: st.scrollWidth > st.clientWidth ? (st.scrollLeft + st.clientWidth / 2) / st.scrollWidth : 0.5,
        cy: st.scrollHeight > st.clientHeight ? (st.scrollTop + st.clientHeight / 2) / st.scrollHeight : 0.5,
      };
    }
    setZoom(z);
  };
  const changeZoomRef = useRef(changeZoom);
  changeZoomRef.current = changeZoom;
  useLayoutEffect(() => {
    const st = stageRef.current;
    const a = anchor.current;
    anchor.current = null;
    if (!st || !a) return;
    st.scrollLeft = a.cx * st.scrollWidth - st.clientWidth / 2;
    st.scrollTop = a.cy * st.scrollHeight - st.clientHeight / 2;
  }, [zoom]);

  // Ctrl / ⌘ + 滚轮缩放：React 的 onWheel 是 passive，preventDefault 不生效，只能原生挂
  useEffect(() => {
    const st = stageRef.current;
    if (!st) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      changeZoomRef.current(zoomRef.current + (e.deltaY < 0 ? 0.25 : -0.25));
    };
    st.addEventListener("wheel", onWheel, { passive: false });
    return () => st.removeEventListener("wheel", onWheel);
  }, []);

  /* 放大后拖拽平移 */
  const drag = useRef<{ x: number; y: number; l: number; t: number; id: number } | null>(null);
  const [panning, setPanning] = useState(false);

  /* OCR 命中框（原图像素坐标 → 百分比，铺在与图片同尺寸的容器上） */
  const boxes = useMemo(() => {
    const q = query.toLowerCase();
    if (!q) return [];
    return parseRegions(frame.ocrRegions).filter(([, , , , text]) => String(text).toLowerCase().includes(q));
  }, [frame.ocrRegions, query]);

  /* 新 src 已在内存缓存里时浏览器可能同步就绪：直接量，不等 load（两帧同一路径时也不会卡在 pending） */
  const imgRef = useRef<HTMLImageElement>(null);
  const src = convertFileSrc(frame.absPath);
  useLayoutEffect(() => {
    const image = imgRef.current;
    if (!image || !image.complete || !image.naturalWidth || !image.naturalHeight) return;
    const { naturalWidth: w, naturalHeight: h } = image;
    setNatural((n) => (n && n.id === frame.id && n.w === w && n.h === h ? n : { id: frame.id, w, h }));
  }, [frame.id, src]);

  /* ---------- 键盘：← → 切换，+ − 0 缩放；Esc 由下面的捕获监听处理 ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTextTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "ArrowLeft" && prev) {
        e.preventDefault();
        onNavigate(prev);
      } else if (e.key === "ArrowRight" && next) {
        e.preventDefault();
        onNavigate(next);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        changeZoomRef.current(zoomRef.current + 0.25);
      } else if (e.key === "-") {
        e.preventDefault();
        changeZoomRef.current(zoomRef.current - 0.25);
      } else if (e.key === "0") {
        e.preventDefault();
        changeZoomRef.current(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, onNavigate]);

  // Esc：捕获阶段先于 App 的全局监听。备注框里按 Esc 只失焦（触发保存），不关对话框，免得输入丢失
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      const t = e.target as HTMLElement | null;
      if (t && isTextTarget(t)) {
        t.blur();
        return;
      }
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /* 打开时把焦点放进对话框（键盘直接可用），关闭后还给原来的元素 */
  const dialogRef = useRef<HTMLDivElement>(null);
  // 渲染期就记下：effect 跑的时候背后的主区已经 inert，焦点可能已被浏览器挪走
  const [returnFocus] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const before = returnFocus;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (before && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  /* ---------- 备注：失焦保存；切帧 / 关闭时还没失焦的输入也补存 ---------- */
  const pendingNote = useRef<{ frame: FrameRow; value: string } | null>(null);
  const saveRef = useRef(onSaveNote);
  saveRef.current = onSaveNote;
  const commitNote = () => {
    const p = pendingNote.current;
    pendingNote.current = null;
    if (p && (p.frame.note ?? "") !== p.value) saveRef.current(p.frame, p.value);
  };
  const commitRef = useRef(commitNote);
  commitRef.current = commitNote;
  useEffect(() => () => commitRef.current(), [frame.id]);

  /* ---------- 动作 ---------- */
  const copyText = () => {
    // 被模糊的帧：识别文字和画面同样敏感，显示原图之前不给复制
    if (!ocr || concealed || !navigator.clipboard) return;
    navigator.clipboard.writeText(ocr).then(
      () => setCopied(true),
      () => {},
    );
  };
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const revealInFolder = () => {
    invoke("reveal_frame", { path: frame.absPath }).catch(() => setRevealFailed(true));
  };
  useEffect(() => {
    if (!revealFailed) return;
    const t = setTimeout(() => setRevealFailed(false), 2000);
    return () => clearTimeout(t);
  }, [revealFailed]);

  /* ---------- 文案 ---------- */
  const d = new Date(frame.capturedAt);
  const clock = fmtClock(frame.capturedAt);
  const hour = d.getHours();
  const device = devices.find((x) => x.id === frame.deviceId);
  const deviceLabel = device
    ? [device.name, PLATFORM_LABEL[device.platform] ?? device.platform].filter(Boolean).join(" · ")
    : frame.deviceId;
  const ocrView = useMemo(() => (ocr ? markHits(ocr, query) : null), [ocr, query]);
  const ocrLines = useMemo(() => (ocr ? ocr.split(/\r?\n/).filter((l) => l.trim()).length : 0), [ocr]);
  const ai = frame.aiDescription?.trim() ?? "";
  // 描述末尾的「关键词：…」单独一行；描述覆盖几张图时标出范围（动态页的截图列不再放描述，只在这里看）
  const aiText = useMemo(() => splitKeywords(ai), [ai]);
  const aiRange = (frame as ViewerFrame).aiRange;

  return (
    <div
      className="vw-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="vw-dialog" role="dialog" aria-modal="true" aria-label={`帧详情 · ${name} ${clock}`} ref={dialogRef} tabIndex={-1}>
        {/* ---------------- 左：舞台 ---------------- */}
        <div className="vw-viewer">
          <div className="vw-stage-wrap" ref={wrapRef}>
            <div
              ref={stageRef}
              className={`vw-stage${zoom > 1 ? " pannable" : ""}${panning ? " panning" : ""}`}
              onPointerDown={(e) => {
                if (zoom <= 1 || e.button !== 0) return;
                const st = e.currentTarget;
                drag.current = { x: e.clientX, y: e.clientY, l: st.scrollLeft, t: st.scrollTop, id: e.pointerId };
                st.setPointerCapture(e.pointerId);
                setPanning(true);
              }}
              onPointerMove={(e) => {
                const g = drag.current;
                if (!g) return;
                const st = e.currentTarget;
                st.scrollLeft = g.l - (e.clientX - g.x);
                st.scrollTop = g.t - (e.clientY - g.y);
              }}
              onPointerUp={() => {
                drag.current = null;
                setPanning(false);
              }}
              onPointerCancel={() => {
                drag.current = null;
                setPanning(false);
              }}
            >
              <span
                className={`vw-imgwrap${shownSize && !loadFailed ? " sized" : ""}${concealed ? " concealed" : ""}`}
                style={shownSize && !loadFailed ? { width: shownSize.w, height: shownSize.h } : undefined}
                onDoubleClick={() => changeZoom(zoom === 1 ? 2 : 1)}
              >
                <img
                  ref={imgRef}
                  className={`vw-img${concealed ? " concealed" : ""}${ownSize ? "" : " pending"}`}
                  src={src}
                  alt=""
                  draggable={false}
                  onLoad={(e) => {
                    const image = e.currentTarget;
                    if (image.naturalWidth && image.naturalHeight)
                      setNatural({ id: frame.id, w: image.naturalWidth, h: image.naturalHeight });
                  }}
                  onError={() => setLoadFailed(true)}
                />
                {ownSize &&
                  !concealed &&
                  boxes.map(([x, y, w, h], i) => (
                    <span
                      className="vw-hitbox"
                      key={i}
                      style={{
                        left: `${(x / ownSize.w) * 100}%`,
                        top: `${(y / ownSize.h) * 100}%`,
                        width: `${(w / ownSize.w) * 100}%`,
                        height: `${(h / ownSize.h) * 100}%`,
                      }}
                    />
                  ))}
              </span>
              {loadFailed && <div className="vw-stage-msg">无法加载这张截图（文件可能已被清理）</div>}
            </div>

            {protectedFrame && (
              <div className={`vw-guard${concealed ? " on" : ""}`}>
                {concealed ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                <span>
                  {protectedLabel}
                  {concealed ? "已模糊" : "已显示"}
                </span>
                <button type="button" onClick={() => setRevealed((v) => !v)}>
                  {concealed ? "显示原图" : "重新模糊"}
                </button>
              </div>
            )}

            <button
              type="button"
              className="vw-nav prev"
              title="上一帧  ←"
              aria-label="上一帧"
              disabled={!prev}
              onClick={() => prev && onNavigate(prev)}
            >
              <ChevronLeft aria-hidden />
            </button>
            <button
              type="button"
              className="vw-nav next"
              title="下一帧  →"
              aria-label="下一帧"
              disabled={!next}
              onClick={() => next && onNavigate(next)}
            >
              <ChevronRight aria-hidden />
            </button>
          </div>

          <div className="vw-foot">
            <div className="vw-foot-l">
              {idx >= 0 && (
                <span className="vw-badge">
                  {idx + 1} / {list.length}
                </span>
              )}
              <span className="vw-foot-meta">
                {pad(hour)}:00 – {pad(hour + 1)}:00 · {name}
              </span>
            </div>
            <div className="vw-zoom" role="group" aria-label="图片缩放">
              <button type="button" className="square" title="缩小  −" aria-label="缩小" disabled={zoom <= ZOOM_MIN} onClick={() => changeZoom(zoom - 0.25)}>
                <Minus aria-hidden />
              </button>
              <button type="button" className="vw-zoom-val" title="恢复 100%  0" onClick={() => changeZoom(1)}>
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" className="square" title="放大  +" aria-label="放大" disabled={zoom >= ZOOM_MAX} onClick={() => changeZoom(zoom + 0.25)}>
                <Plus aria-hidden />
              </button>
              <button type="button" title="适应窗口" onClick={() => changeZoom(1)}>
                <Scan aria-hidden />
                适应
              </button>
            </div>
            <div className="vw-foot-r">
              <kbd>←</kbd>
              <kbd>→</kbd>
              <span>切换</span>
              <span className="gap" />
              <kbd>Esc</kbd>
              <span>关闭</span>
            </div>
          </div>
        </div>

        {/* ---------------- 右：信息面板 ---------------- */}
        <aside className="vw-panel">
          <div className="vw-head">
            <AppIcon icon={frame.appId ? icons[frame.appId] : undefined} name={name} size={32} className="vw-head-icon" />
            <div className="vw-head-text">
              <div className="vw-appname" title={name}>
                {name}
              </div>
              {/* 被模糊的帧：窗口标题也是画面内容（网页标题、文件名），显示原图后才给看 */}
              {windowTitle && !concealed && <div className="vw-wtitle">{windowTitle}</div>}
            </div>
            <button type="button" className="vw-close" title="关闭  Esc" aria-label="关闭" onClick={onClose}>
              <X aria-hidden />
            </button>
          </div>

          <div className="vw-time">
            <Clock aria-hidden />
            <span>
              {d.getFullYear()}年{d.getMonth() + 1}月{d.getDate()}日 {WD[d.getDay()]}
              <span className="dot">·</span>
              {clock}
            </span>
          </div>

          <div className="vw-actions">
            <button
              type="button"
              className={`vw-btn${frame.starred ? " starred" : ""}`}
              aria-pressed={frame.starred}
              onClick={() => onToggleStar(frame)}
            >
              <Star aria-hidden />
              {frame.starred ? "已收藏" : "收藏"}
            </button>
            <button
              type="button"
              className="vw-btn"
              disabled={!ocr || concealed}
              title={!ocr ? "这一帧没有识别到文字" : concealed ? "显示原图后才能复制识别文字" : "复制识别出的文字"}
              onClick={copyText}
            >
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "已复制" : "复制文字"}
            </button>
            <button type="button" className="vw-btn grow" title="在文件管理器中显示这张截图" onClick={revealInFolder}>
              <FolderOpen aria-hidden />
              {revealFailed ? "无法打开" : "打开所在文件夹"}
            </button>
          </div>

          <div className="vw-tabs-wrap">
            <div className="vw-tabs" role="tablist" aria-label="帧信息">
              <button type="button" role="tab" aria-selected={tab === "info"} className={`vw-tab${tab === "info" ? " active" : ""}`} onClick={() => setTab("info")}>
                详情
              </button>
              <button type="button" role="tab" aria-selected={tab === "ocr"} className={`vw-tab${tab === "ocr" ? " active" : ""}`} onClick={() => setTab("ocr")}>
                OCR 文本
              </button>
            </div>
          </div>

          <div className="vw-body">
            {tab === "info" ? (
              <>
                {ai && !concealed && (
                  <div className="vw-field">
                    <div className="vw-field-label">
                      <span className="l">
                        <AiAssistantIcon aria-hidden />
                        {t("AI 图片描述")}
                      </span>
                      {aiRange && aiRange.n > 1 && (
                        <span className="hint">
                          {fmtClock(aiRange.from)} – {fmtClock(aiRange.to)} · {tf("{n} 张共用", { n: aiRange.n })}
                        </span>
                      )}
                    </div>
                    <div className="vw-ai">
                      <div className="vw-ai-text">{aiText.body}</div>
                      {aiText.kw && <div className="vw-ai-src">{aiText.kw}</div>}
                      {(frame.aiProvider || frame.aiModel) && (
                        <span className="vw-ai-src">
                          <AiProviderLogo provider={frame.aiProvider} model={frame.aiModel} size={14} />
                          {[frame.aiProvider, frame.aiModel].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                <div className="vw-field">
                  <label className="vw-field-label" htmlFor="vw-note">
                    <span className="l">
                      <FileText aria-hidden />
                      备注
                    </span>
                    <span className="hint">会进入全文检索</span>
                  </label>
                  <textarea
                    id="vw-note"
                    key={frame.id}
                    className="vw-textarea"
                    defaultValue={frame.note ?? ""}
                    placeholder="给这一帧写点什么，方便以后搜到它…"
                    spellCheck={false}
                    onChange={(e) => {
                      pendingNote.current = { frame, value: e.target.value };
                    }}
                    onBlur={() => commitNote()}
                  />
                </div>

                <div className="vw-field">
                  <div className="vw-field-label">
                    <span className="l">信息</span>
                  </div>
                  <dl className="vw-kv">
                    <dt>应用</dt>
                    <dd title={frame.appId ?? undefined}>{name}</dd>
                    {windowTitle && (
                      <>
                        <dt>窗口</dt>
                        {concealed ? (
                          <dd className="concealed">显示原图后可见</dd>
                        ) : (
                          <dd title={windowTitle}>{windowTitle}</dd>
                        )}
                      </>
                    )}
                    {/* 没对上网页时不出现；被模糊的帧：网址和标题一样是画面内容，显示原图后才给看 */}
                    {page && (
                      <>
                        <dt>{t("网页")}</dt>
                        {concealed ? (
                          <dd className="concealed">{t("显示原图后可见")}</dd>
                        ) : pageView ? (
                          <dd title={webLinkTip(pageView)}>
                            <WebLink view={pageView} className="dy-weblink" />
                          </dd>
                        ) : (
                          <dd title={page.domain ?? undefined}>{page.domain}</dd>
                        )}
                      </>
                    )}
                    <dt>时间</dt>
                    <dd>
                      {d.getFullYear()}-{pad(d.getMonth() + 1)}-{pad(d.getDate())} {clock}
                    </dd>
                    <dt>设备</dt>
                    <dd title={deviceLabel}>{deviceLabel}</dd>
                    <dt>帧 ID</dt>
                    <dd className="id">
                      #{frame.id} · {fmtSize(frame.fileSize)}
                    </dd>
                  </dl>
                </div>
              </>
            ) : (
              <div className="vw-field">
                <div className="vw-field-label">
                  <span className="l">识别文本</span>
                  {ocr && !concealed && (
                    <button type="button" className="vw-btn-ghost" onClick={copyText}>
                      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                      {copied ? "已复制" : "复制"}
                    </button>
                  )}
                </div>
                {ocr && concealed ? (
                  <div className="vw-ocr-empty vw-ocr-concealed">
                    <EyeOff aria-hidden />
                    <span>显示原图后可查看识别文字</span>
                    <button type="button" className="vw-btn" onClick={() => setRevealed(true)}>
                      显示原图
                    </button>
                  </div>
                ) : ocrView ? (
                  <>
                    <pre className="vw-ocr">{ocrView.nodes}</pre>
                    <div className="vw-help">
                      {ocrLines} 行 · 已建立全文索引
                      {query && ocrView.hits > 0 ? ` · 命中「${query}」${ocrView.hits} 处` : ""}
                    </div>
                  </>
                ) : (
                  <div className="vw-ocr-empty">这一帧没有识别到文字</div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
