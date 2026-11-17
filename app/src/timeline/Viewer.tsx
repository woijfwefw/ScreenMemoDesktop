import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AskAiContext, DraftOrigin } from "../pages/ai/types";
import {
  Activity,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  LocateFixed,
  Minus,
  Plus,
  Scan,
  Star,
  X,
} from "lucide-react";
import { convertFileSrc, invoke } from "../platform";
import type { FrameRow, HomeStats } from "../types";
import type { SegmentRow } from "../ai/segments";
import { fmtSize, parseRegions } from "../format";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { AiAssistantIcon } from "../shell/AiIcon";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../mediaPrivacy";
import { currentLang, t, tf, useT } from "../i18n";
import { splitKeywords, webLinkTip, webLinkView, type AiRange } from "../pages/dynamics/model";
import { WebLink } from "../pages/dynamics/WebEntry";
import { AppIcon, fmtClock } from "./FrameCard";
import { toDaySegment, type DaySegment } from "./segmentsView";
import { hasAnyTerm, highlightTerms, termsIn, termsRegex } from "./highlight";
import "./aiEntry.css";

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

/* ---------- 这一帧落在哪一段动态里（「打开那一段动态」）：day_segments（动态页同一份数据），按天缓存 30 秒 ---------- */

const pad2 = (n: number) => String(n).padStart(2, "0");
/** 本地日期 YYYY-MM-DD（和 App 的 dayKey 一致） */
const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const SEGS = new Map<string, { at: number; segs: DaySegment[] }>();
const SEGS_TTL = 30_000;
const SEGS_INFLIGHT = new Map<string, Promise<DaySegment[]>>();

function daySegments(day: string): Promise<DaySegment[]> {
  const hit = SEGS.get(day);
  if (hit && Date.now() - hit.at < SEGS_TTL) return Promise.resolve(hit.segs);
  let p = SEGS_INFLIGHT.get(day);
  if (!p) {
    // 只认已归纳完的段（toDaySegment：失败 / 待归纳 / 空正文的为 null），和时间线右栏一致
    p = invoke<SegmentRow[]>("day_segments", { day })
      .then((rows) => {
        const segs = (rows ?? []).map(toDaySegment).filter((s): s is DaySegment => s !== null);
        SEGS.set(day, { at: Date.now(), segs });
        if (SEGS.size > 32) SEGS.delete(SEGS.keys().next().value as string);
        return segs;
      })
      .finally(() => SEGS_INFLIGHT.delete(day));
    SEGS_INFLIGHT.set(day, p);
  }
  return p;
}

/** 包含时刻 t 的那一段：几段都包含时取开始得最晚的（最贴近这一刻的那件事） */
function segmentAt(segs: readonly DaySegment[], at: number): DaySegment | null {
  let best: DaySegment | null = null;
  for (const s of segs) {
    if (s.startTime > at || s.endTime < at) continue;
    if (!best || s.startTime > best.startTime || (s.startTime === best.startTime && s.endTime < best.endTime)) best = s;
  }
  return best;
}

/** 这一帧所在的动态段（找不到 / 还在查 / 不需要 = null）。凌晨第一个小时里的帧也到前一天找（跨午夜的段记在开始那天） */
function useFrameSegment(at: number, enabled: boolean): { day: string; seg: DaySegment } | null {
  const key = enabled ? `${at}` : "";
  const [state, setState] = useState<{ key: string; hit: { day: string; seg: DaySegment } | null } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const days = [localDay(at)];
    const before = localDay(at - 3_600_000);
    if (before !== days[0]) days.push(before);
    void (async () => {
      for (const day of days) {
        try {
          const seg = segmentAt(await daySegments(day), at);
          if (seg) {
            if (live) setState({ key, hit: { day, seg } });
            return;
          }
        } catch {
          /* 后端暂时不可用：不出现这个入口 */
        }
      }
      if (live) setState({ key, hit: null });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return key && state?.key === key ? state.hit : null;
}

/* 帧详情对话框（E · 融合版）：左边大图舞台（缩放 / 平移 / OCR 命中框 / 隐私遮挡），
   右边 384px 信息面板（收藏 · 复制文字 · 打开所在文件夹，详情 | OCR 文本）。
   App.tsx 只负责 { frame, list } 状态与 patchFrame 同步；样式在 timeline/page.css 的 .vw-* 段。 */

export type ViewerProps = {
  frame: FrameRow;
  /** ← → 在这份列表里切换（时间线：当前显示的帧；AI 页：本回答引用的全部截图，按时间排） */
  list: FrameRow[];
  /** 高亮词（"" = 不高亮）：时间线搜索词（整句），或 AI 页传来的本轮检索词（几个词用空格 / 逗号隔开）
   *  → 图上画 OCR 命中框、OCR 文本里标出命中（highlight.ts：整句出现就只标整句，否则标出现了的词） */
  highlight: string;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  devices: HomeStats["devices"];
  onNavigate: (f: FrameRow) => void;
  onClose: () => void;
  onToggleStar: (f: FrameRow) => void;
  onSaveNote: (f: FrameRow, note: string) => void;
  /** 「问 AI」（M7 加按钮）：App 切到 AI 页、开新对话、把这一帧放进输入框的上下文卡 */
  onAskAi?: (ctx: AskAiContext) => void;
  /** 「在时间线中定位」（M7 加按钮）：App 关掉查看器、去时间线这一刻 */
  onLocate?: (frame: FrameRow) => void;
  /** 「打开那一段动态」（M7 加按钮；M7 自己找出这一帧所在的动态段）：App 去动态页定位。查看器点了之后自己关掉 */
  onOpenSegment?: (day: string, segmentId: number) => void;
  /** 「问 AI」上下文卡写「来自哪里」：不给时按有没有高亮词猜（有 = 搜索结果，没有 = 时间线）。
   *  App 按打开查看器的页面传（动态页 → "dynamics"、搜索结果 → "search"、其余 → "timeline"） */
  askSource?: DraftOrigin;
};

type Size = { w: number; h: number };
/** 原图尺寸记在帧 id 名下：切帧后新图 onLoad 之前，旧尺寸只拿来占位排版，不拿来画命中框 */
type Natural = Size & { id: number };

const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = pad2;
/** 「2026年11月15日 周日」/ 英文界面「Sun, Nov 15, 2026」 */
const longDate = (d: Date) =>
  currentLang() === "en"
    ? d.toLocaleDateString("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric" })
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WD[d.getDay()]}`;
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

/** OCR 文本里把高亮词标出来（re = termsRegex 的结果，带捕获组） */
function markHits(text: string, re: RegExp | null): { nodes: ReactNode; hits: number } {
  if (!re) return { nodes: text, hits: 0 };
  const parts = text.split(re);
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
  onAskAi,
  onLocate,
  onOpenSegment,
  askSource,
}: ViewerProps) {
  useT();
  const name = appName(frame.appId);
  const windowTitle = frame.windowTitle?.trim() ?? "";
  const ocr = frame.ocrText?.trim() ? frame.ocrText : "";
  const query = highlight.trim();
  // 「打开那一段动态」：只在接了 onOpenSegment 时去查这一帧落在哪一段
  const segHit = useFrameSegment(frame.capturedAt, !!onOpenSegment);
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
  const protectedLabel = t(privateMatch && nsfwMatch ? "隐私与 NSFW 保护" : privateMatch ? "隐私模式" : "NSFW 保护");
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

  /* 高亮词：整句在这张图的文字里出现过就只标整句（时间线搜索），否则标出现了的词（AI 页的检索词） */
  const regions = useMemo(() => (query ? parseRegions(frame.ocrRegions) : []), [frame.ocrRegions, query]);
  const terms = useMemo(() => {
    if (!query) return [];
    return termsIn(highlightTerms(query), [ocr, ...regions.map((r) => String(r[4] ?? ""))]);
  }, [query, ocr, regions]);
  const termsRe = useMemo(() => termsRegex(terms), [terms]);

  /* OCR 命中框（原图像素坐标 → 百分比，铺在与图片同尺寸的容器上） */
  const boxes = useMemo(() => regions.filter(([, , , , text]) => hasAnyTerm(String(text), terms)), [regions, terms]);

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

  /* 「问 AI」：App 关掉查看器、切到 AI 页开新对话，这一帧进输入框的上下文卡（只带 id 和显示用的字段；
     真正发给模型的内容由 AI 页按守卫规则现取）。被模糊的帧：画面和窗口标题同样敏感，显示原图之前不给问 */
  const source: DraftOrigin = askSource ?? (query ? "search" : "timeline");
  const askAi = () => {
    if (!onAskAi || concealed) return;
    commitNote();
    onAskAi({
      source,
      kind: "frame",
      frames: [frame],
      at: frame.capturedAt,
      appId: frame.appId,
      title: windowTitle || undefined,
      query: source === "search" && query ? query : undefined,
    });
  };
  const locate = () => {
    if (!onLocate) return;
    commitNote();
    onLocate(frame);
  };
  const openSegment = () => {
    if (!segHit || !onOpenSegment) return;
    commitNote();
    onOpenSegment(segHit.day, segHit.seg.id);
    onClose();
  };

  /* ---------- 文案 ---------- */
  const d = new Date(frame.capturedAt);
  const clock = fmtClock(frame.capturedAt);
  const hour = d.getHours();
  const device = devices.find((x) => x.id === frame.deviceId);
  const deviceLabel = device
    ? [device.name, PLATFORM_LABEL[device.platform] ?? device.platform].filter(Boolean).join(" · ")
    : frame.deviceId;
  const ocrView = useMemo(() => (ocr ? markHits(ocr, termsRe) : null), [ocr, termsRe]);
  const ocrLines = useMemo(() => (ocr ? ocr.split(/\r?\n/).filter((l) => l.trim()).length : 0), [ocr]);
  const ai = frame.aiDescription?.trim() ?? "";
  // 描述末尾的「关键词：…」单独一行；描述覆盖几张图时标出范围（动态页的截图列不再放描述，只在这里看）
  const aiText = useMemo(() => splitKeywords(ai), [ai]);
  const aiRange = (frame as ViewerFrame).aiRange;
  // 列表跨了几天（搜索结果、AI 回答引用的截图）：底栏的时段前面带上日期
  const frameDay = localDay(frame.capturedAt);
  const multiDay = useMemo(() => list.some((f) => localDay(f.capturedAt) !== frameDay), [list, frameDay]);

  return (
    <div
      className="vw-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="vw-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tf("帧详情 · {app} {time}", { app: name, time: clock })}
        ref={dialogRef}
        tabIndex={-1}
      >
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
              {loadFailed && <div className="vw-stage-msg">{t("无法加载这张截图（文件可能已被清理）")}</div>}
            </div>

            {protectedFrame && (
              <div className={`vw-guard${concealed ? " on" : ""}`}>
                {concealed ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                <span>{tf(concealed ? "{label}已模糊" : "{label}已显示", { label: protectedLabel })}</span>
                <button type="button" onClick={() => setRevealed((v) => !v)}>
                  {concealed ? t("显示原图") : t("重新模糊")}
                </button>
              </div>
            )}

            <button
              type="button"
              className="vw-nav prev"
              title={`${t("上一帧")}  ←`}
              aria-label={t("上一帧")}
              disabled={!prev}
              onClick={() => prev && onNavigate(prev)}
            >
              <ChevronLeft aria-hidden />
            </button>
            <button
              type="button"
              className="vw-nav next"
              title={`${t("下一帧")}  →`}
              aria-label={t("下一帧")}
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
                {multiDay && `${d.getMonth() + 1}/${d.getDate()} `}
                {pad(hour)}:00 – {pad(hour + 1)}:00 · {name}
              </span>
            </div>
            <div className="vw-zoom" role="group" aria-label={t("图片缩放")}>
              <button
                type="button"
                className="square"
                title={`${t("缩小")}  −`}
                aria-label={t("缩小")}
                disabled={zoom <= ZOOM_MIN}
                onClick={() => changeZoom(zoom - 0.25)}
              >
                <Minus aria-hidden />
              </button>
              <button type="button" className="vw-zoom-val" title={`${t("恢复 100%")}  0`} onClick={() => changeZoom(1)}>
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="square"
                title={`${t("放大")}  +`}
                aria-label={t("放大")}
                disabled={zoom >= ZOOM_MAX}
                onClick={() => changeZoom(zoom + 0.25)}
              >
                <Plus aria-hidden />
              </button>
              <button type="button" title={t("适应窗口")} onClick={() => changeZoom(1)}>
                <Scan aria-hidden />
                {t("适应")}
              </button>
            </div>
            <div className="vw-foot-r">
              <kbd>←</kbd>
              <kbd>→</kbd>
              <span>{t("切换")}</span>
              <span className="gap" />
              <kbd>Esc</kbd>
              <span>{t("关闭")}</span>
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
            <button type="button" className="vw-close" title={`${t("关闭")}  Esc`} aria-label={t("关闭")} onClick={onClose}>
              <X aria-hidden />
            </button>
          </div>

          <div className="vw-time">
            <Clock aria-hidden />
            <span>
              {longDate(d)}
              <span className="dot">·</span>
              {clock}
            </span>
          </div>

          {/* 去别处看这一刻：时间线（这一天、这一刻）/ 这一帧所在的那段动态（找到了才出现）。安静的文字按钮，不抢「问 AI」 */}
          {(onLocate || segHit) && (
            <div className="vw-goto">
              {onLocate && (
                <button type="button" className="vw-goto-btn" title={t("关掉查看器，在时间线里找到这一刻")} onClick={locate}>
                  <LocateFixed aria-hidden />
                  {t("在时间线中定位")}
                </button>
              )}
              {segHit && (
                <button
                  type="button"
                  className="vw-goto-btn vw-goto-seg"
                  title={`${segHit.seg.title}\n${fmtClock(segHit.seg.startTime)} – ${fmtClock(segHit.seg.endTime)}`}
                  onClick={openSegment}
                >
                  <Activity aria-hidden />
                  {t("打开那一段动态")}
                </button>
              )}
            </div>
          )}

          <div className={`vw-actions${onAskAi ? " has-ask" : ""}`}>
            {onAskAi && (
              <button
                type="button"
                className="vw-btn vw-ask"
                disabled={concealed}
                title={concealed ? t("显示原图后才能问 AI") : t("开一个新对话，带上这张截图")}
                onClick={askAi}
              >
                <AiAssistantIcon aria-hidden />
                {t("问 AI")}
              </button>
            )}
            <button
              type="button"
              className={`vw-btn${frame.starred ? " starred" : ""}`}
              aria-pressed={frame.starred}
              onClick={() => onToggleStar(frame)}
            >
              <Star aria-hidden />
              {frame.starred ? t("已收藏") : t("收藏")}
            </button>
            <button
              type="button"
              className="vw-btn"
              disabled={!ocr || concealed}
              title={!ocr ? t("这一帧没有识别到文字") : concealed ? t("显示原图后才能复制识别文字") : t("复制识别出的文字")}
              onClick={copyText}
            >
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? t("已复制") : t("复制文字")}
            </button>
            <button type="button" className="vw-btn is-grow" title={t("在文件管理器中显示这张截图")} onClick={revealInFolder}>
              <FolderOpen aria-hidden />
              {revealFailed ? t("无法打开") : t("打开所在文件夹")}
            </button>
          </div>

          <div className="vw-tabs-wrap">
            <div className="vw-tabs" role="tablist" aria-label={t("帧信息")}>
              <button type="button" role="tab" aria-selected={tab === "info"} className={`vw-tab${tab === "info" ? " active" : ""}`} onClick={() => setTab("info")}>
                {t("详情")}
              </button>
              <button type="button" role="tab" aria-selected={tab === "ocr"} className={`vw-tab${tab === "ocr" ? " active" : ""}`} onClick={() => setTab("ocr")}>
                {t("OCR 文本")}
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
                      {t("备注")}
                    </span>
                    <span className="hint">{t("会进入全文检索")}</span>
                  </label>
                  <textarea
                    id="vw-note"
                    key={frame.id}
                    className="vw-textarea"
                    defaultValue={frame.note ?? ""}
                    placeholder={t("给这一帧写点什么，方便以后搜到它…")}
                    spellCheck={false}
                    onChange={(e) => {
                      pendingNote.current = { frame, value: e.target.value };
                    }}
                    onBlur={() => commitNote()}
                  />
                </div>

                <div className="vw-field">
                  <div className="vw-field-label">
                    <span className="l">{t("信息")}</span>
                  </div>
                  <dl className="vw-kv">
                    <dt>{t("应用")}</dt>
                    <dd title={frame.appId ?? undefined}>{name}</dd>
                    {windowTitle && (
                      <>
                        <dt>{t("窗口")}</dt>
                        {concealed ? (
                          <dd className="concealed">{t("显示原图后可见")}</dd>
                        ) : (
                          <dd className="vw-kv-window" title={windowTitle}>
                            {windowTitle}
                          </dd>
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
                          <dd className="vw-kv-page" title={webLinkTip(pageView)}>
                            <WebLink view={pageView} className="dy-weblink" />
                          </dd>
                        ) : (
                          <dd className="vw-kv-page" title={page.domain ?? undefined}>
                            {page.domain}
                          </dd>
                        )}
                      </>
                    )}
                    <dt>{t("时间")}</dt>
                    <dd>
                      {d.getFullYear()}-{pad(d.getMonth() + 1)}-{pad(d.getDate())} {clock}
                    </dd>
                    <dt>{t("设备")}</dt>
                    <dd className="vw-kv-device" title={deviceLabel}>
                      {deviceLabel}
                    </dd>
                    <dt>{t("帧 ID")}</dt>
                    <dd className="id">
                      #{frame.id} · {fmtSize(frame.fileSize)}
                    </dd>
                  </dl>
                </div>
              </>
            ) : (
              <div className="vw-field">
                <div className="vw-field-label">
                  <span className="l">{t("识别文本")}</span>
                  {ocr && !concealed && (
                    <button type="button" className="vw-btn-ghost" onClick={copyText}>
                      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                      {copied ? t("已复制") : t("复制")}
                    </button>
                  )}
                </div>
                {ocr && concealed ? (
                  <div className="vw-ocr-empty vw-ocr-concealed">
                    <EyeOff aria-hidden />
                    <span>{t("显示原图后可查看识别文字")}</span>
                    <button type="button" className="vw-btn" onClick={() => setRevealed(true)}>
                      {t("显示原图")}
                    </button>
                  </div>
                ) : ocrView ? (
                  <>
                    <pre className="vw-ocr">{ocrView.nodes}</pre>
                    <div className="vw-help">
                      {tf("{n} 行 · 已建立全文索引", { n: ocrLines })}
                      {ocrView.hits > 0 &&
                        (terms.length === 1 ? (
                          <>
                            {" · "}
                            {/* 带着搜索词：隐私遮挡要糊这一截（privacy.css .vw-help-q） */}
                            <span className="vw-help-q">{tf("命中「{q}」{n} 处", { q: terms[0], n: ocrView.hits })}</span>
                          </>
                        ) : (
                          ` · ${tf("命中 {n} 处", { n: ocrView.hits })}`
                        ))}
                    </div>
                  </>
                ) : (
                  <div className="vw-ocr-empty">{t("这一帧没有识别到文字")}</div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
