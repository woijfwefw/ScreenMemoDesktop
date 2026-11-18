/**
 * 右侧详情抽屉：点日记卡片 / 清单行打开，比卡片细得多地讲清这一段在干什么。
 *
 * 头部（吸顶，和选中的卡片同一个底色）重复这一段的时间（点它在列表里定位）、时长 · 帧数 · 应用数、
 * 第几条 / 共几条、上一条 / 下一条 / 关闭，然后是标题和标签——一眼就知道看的是哪一张卡片。
 * 正文依次：正文全文 → 记下的 → 涉及 → 网页（浏览器扩展对上的；老格式和没有归纳正文时是「窗口」，网页也在里面）
 * → 敏感操作（短而值钱的几节先看到）→ 经过（每步的时间、要点、补充、
 * 这一步的截图）→ 截图（全部）→ 由 N 段合并（原始事件切换 + 合并原因）/ 合并判定（折叠）→ 原始归纳（老格式）→ 页脚。
 * 空的小节整节不出现。逐图描述只在大图查看器里（点任何一张截图）。
 *
 * 键盘：↑ / ↓ 上一条 / 下一条（原始事件切换条、输入框里除外），Esc 关闭并把焦点还给卡片；换一条时焦点留在抽屉里。
 * 窄窗口（抽屉盖在列表右侧）时打开就把焦点移进来；列表仍然可以点（不是模态对话框）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDown,
  ArrowUp,
  Clapperboard,
  Copy,
  FileText,
  Folder,
  Gamepad2,
  GitMerge,
  Globe,
  GraduationCap,
  LocateFixed,
  MapPin,
  MessageSquare,
  RotateCcw,
  ShieldAlert,
  ShoppingBag,
  Tag,
  Trash2,
  User,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { Spinner } from "../../ui/Spinner";
import { hasOpenLayer } from "../../ui/layers";
import { invoke } from "../../platform";
// FrameThumbnail 自己懒加载（进入视口才请求缩略图）：抽屉里上百张也不会一次全请求
import { FrameThumbnail as FrameImg } from "../../ui/FrameThumbnail";
import { AiProviderLogo } from "../../ui/AiProviderLogo";
import { AiAssistantIcon } from "../../shell/AiIcon";
import { languageLabel, outputLanguage, sameOutputLanguage } from "../../ai/outputLanguage";
import type { EntityType } from "../../ai/segmentResult";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { currentLang, t, tf, useT } from "../../i18n";
import { privacyOn } from "../../privacy";
import {
  ENTITY_TYPE_LABEL,
  appShares,
  extensionBrowserShare,
  firstLine,
  fmtPct,
  hasFrameCount,
  isRiskyAction,
  keyActionLabel,
  segmentGuardOnly,
  type SegState,
} from "./model";
import { eventVMOf, flagsIn, segWindows, stepFrames, type EventVM, type FlagVM, type WindowVM } from "./eventVM";
import { WindowEntry, useBrowserEventsAround, useBrowserPresence, useEntryMask } from "./WebEntry";
import { splitStream } from "./JournalCard";
import "../../timeline/aiEntry.css";
import {
  AppIcons,
  ConfirmPill,
  catText,
  descSource,
  durLabel,
  fmtHm,
  fmtNum,
  fmtTokens,
  fmtUsd,
  framesLabel,
  openInViewer,
  stateWord,
  type DescSource,
  type DrawerTarget,
  type RowActions,
  type RowCtx,
} from "./Row";

/* ---------------- 全部样本（截图小节 / 每一步的截图） ---------------- */

/**
 * 列表接口每段只给 24 张样本；详情要全部（合并事件常有上百张）。新的主进程有 segment_samples（按顺序全部给），
 * 老的主进程退到 ai_segment_samples（最多 60 张，从头取）并上手里那 24 张（均匀分布在整段里，后半段的步骤也有图），
 * 都没有就用手里的 24 张。按段 id + 样本总数缓存（合并后总数会变）。
 */
const SAMPLES = new Map<number, { total: number; frames: FrameRow[] }>();
const SAMPLES_CAP = 60;
/** 主进程有没有 segment_samples（老主进程没有：问过一次失败就不再问，免得每换一条都在主进程日志里报一次错） */
let hasSegmentSamples = true;
const isFrames = (v: unknown): v is FrameRow[] =>
  Array.isArray(v) && v.every((f) => f && typeof f === "object" && typeof (f as FrameRow).id === "number" && typeof (f as FrameRow).capturedAt === "number");

async function loadSamples(seg: SegmentRow): Promise<FrameRow[]> {
  const hit = SAMPLES.get(seg.id);
  if (hit && hit.total === seg.samplesTotal) return hit.frames;
  let frames: FrameRow[] | null = null;
  if (hasSegmentSamples) {
    try {
      const r = await invoke<unknown>("segment_samples", { segmentId: seg.id });
      if (isFrames(r) && r.length) frames = r;
    } catch (e) {
      // 「未知桌面命令：segment_samples」：老主进程（重启后就有）；别的错误（库忙等）下次还问
      if (/未知桌面命令[:：]\s*segment_samples\b|unknown (?:desktop )?command/i.test(String(e))) hasSegmentSamples = false;
    }
  }
  if (!frames) {
    try {
      const r = await invoke<unknown>("ai_segment_samples", { segmentId: seg.id, limit: SAMPLES_CAP });
      if (isFrames(r) && r.length) {
        const ids = new Set(r.map((f) => f.id));
        frames = [...r, ...seg.samples.filter((f) => !ids.has(f.id))];
      }
    } catch {
      /* 落到手里的样本 */
    }
  }
  const list = frames && frames.length >= seg.samples.length ? frames : seg.samples;
  const sorted = [...list].sort((a, b) => a.capturedAt - b.capturedAt);
  SAMPLES.set(seg.id, { total: seg.samplesTotal, frames: sorted });
  if (SAMPLES.size > 200) SAMPLES.delete(SAMPLES.keys().next().value as number);
  return sorted;
}

function useAllSamples(seg: SegmentRow): FrameRow[] {
  const initial = () => {
    const hit = SAMPLES.get(seg.id);
    return hit && hit.total === seg.samplesTotal ? hit.frames : [...seg.samples].sort((a, b) => a.capturedAt - b.capturedAt);
  };
  const [state, setState] = useState(() => ({ seg, frames: initial() }));
  if (state.seg !== seg) setState({ seg, frames: initial() });
  useEffect(() => {
    let live = true;
    void loadSamples(seg).then((frames) => live && setState((s) => (s.seg === seg ? { seg, frames } : s)));
    return () => {
      live = false;
    };
  }, [seg]);
  return state.seg === seg ? state.frames : initial();
}

/* ---------------- 小零件 ---------------- */

const NO_ENTRIES: WindowVM[] = [];

const ENTITY_ICON: Record<EntityType, LucideIcon> = {
  person: User,
  group: Users,
  message: MessageSquare,
  file: FileText,
  page: Globe,
  media: Clapperboard,
  project: Folder,
  product: ShoppingBag,
  place: MapPin,
  course: GraduationCap,
  game: Gamepad2,
  other: Tag,
};

/**
 * 一组缩略图：一个 Tab 站点，← / → / Home / End 在格子间移动，Enter / 空格看大图。
 * ↑ / ↓ 不拦：留给抽屉换上一条 / 下一条。
 */
function ThumbRow({
  frames,
  more,
  src,
  className,
  label,
  appName,
  onOpen,
  maxDim = 256,
}: {
  frames: FrameRow[];
  more?: ReactNode;
  src: DescSource;
  className: string;
  label: string;
  appName: (id: string | null) => string;
  onOpen: (f: FrameRow) => void;
  maxDim?: number;
}) {
  const [rove, setRove] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  if (!frames.length) return null;
  const rv = Math.min(rove, frames.length - 1);
  const onKey = (p: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const last = frames.length - 1;
    let next: number;
    if (e.key === "ArrowLeft") next = Math.max(0, p - 1);
    else if (e.key === "ArrowRight") next = Math.min(last, p + 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else return;
    e.preventDefault();
    e.stopPropagation();
    setRove(next);
    ref.current?.querySelectorAll<HTMLButtonElement>(".dy-ph")[next]?.focus();
  };
  return (
    <div className={className} ref={ref} role="group" aria-label={label}>
      {frames.map((f, p) => {
        const tip = `${fmtHm(f.capturedAt)} · ${appName(f.appId)} · ${src.descByFrame.has(String(f.id)) ? t("点击查看大图与 AI 描述") : t("点击查看大图")}`;
        return (
          <button
            type="button"
            key={f.id}
            className="dy-ph"
            tabIndex={p === rv ? 0 : -1}
            title={tip}
            aria-label={tip}
            onFocus={() => setRove(p)}
            onKeyDown={onKey(p)}
            onClick={() => onOpen(f)}
          >
            <FrameImg frame={f} maxDim={maxDim} />
          </button>
        );
      })}
      {more}
    </div>
  );
}

function Section({ id, title, count, extra, children, className }: { id?: string; title: string; count?: ReactNode; extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`dy-sec${className ? ` ${className}` : ""}`} id={id} aria-labelledby={id ? `${id}-h` : undefined}>
      <h3 id={id ? `${id}-h` : undefined}>
        {title}
        {count != null && <span className="c">{count}</span>}
        {extra && (
          <>
            <span className="sp" />
            {extra}
          </>
        )}
      </h3>
      {children}
    </section>
  );
}

/** 合并 / 未合并的判定（页脚上面一节）：合并事件 = 原因；单段事件 = 判定结果 + 原因 + 强制合并 */
function decisionOf(seg: SegmentRow, state: SegState, ctx: RowCtx, mergeText?: string) {
  const doneLike = state === "done" || state === "merging";
  if (!doneLike || seg.merged) return null;
  if (!mergeText && !seg.mergeAttempted && !seg.mergeForced) return null;
  const stored = seg.mergeDecisionReason?.trim() ?? "";
  const canForce = !mergeText && !ctx.busy && seg.mergeAttempted && seg.mergePrevId != null;
  // 没有原因、不在合并、也不能强制合并：这一节什么有用的都没有，不出现
  if (!stored && !mergeText && !canForce) return null;
  const reason = mergeText || stored || t("尚未记录判断原因");
  return {
    word: mergeText
      ? t("正在合并")
      : seg.mergeForced
        ? t("强制合并未完成")
        : seg.mergeAttempted
          ? t("判断为不合并")
          : t("等待合并判断"),
    reason,
    merging: !!mergeText,
    canForce,
  };
}

/* ---------------- 抽屉 ---------------- */

export type DrawerProps = {
  seg: SegmentRow;
  state: SegState;
  /** 在当前筛选下的第几条（0 起）/ 共几条 */
  index: number;
  total: number;
  target: DrawerTarget | null;
  /** 每次「打开到某一步 / 原始事件」都换一个号：同一个目标再点一次也要滚过去 */
  targetSeq: number;
  /** 窄窗口：盖在列表右侧（打开时焦点移进来；不是模态：列表仍可点） */
  overlay: boolean;
  /** 经过里每一步最多放几张截图（宽屏 5 张，其余 3 张） */
  stepThumbs: number;
  streaming?: string;
  mergeText?: string;
  ctx: RowCtx;
  actions: RowActions;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onLocate: () => void;
  /** 可选「问 AI」（头部，归纳中 / 排队中以外的段都有）：Dynamics 用 segmentAskContext 拼上下文交给 App */
  onAskAi?: (seg: SegmentRow) => void;
  /**
   * 只读（AI 页内的抽屉，D03）：不出删除、立即归纳 / 重试 / 重新归纳此段、强制合并、配置 AI——那些动作只有动态页接得住。
   * 只做隐藏，样式和别的行为不变；动态页不传
   */
  readOnly?: boolean;
};

export function Drawer(p: DrawerProps) {
  useT();
  const { seg, state, ctx, overlay } = p;
  const doneLike = state === "done" || state === "merging";
  const vm = doneLike ? eventVMOf(seg, ctx.appName) : null;
  const ref = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // 盖在列表上（窄窗口）时：打开后焦点进抽屉（指针打开的没有焦点环，见 focusPolicy），Esc 再还给卡片
  useEffect(() => {
    if (overlay && !ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
  }, [overlay]);

  // 换一条：从顶上看起；带着目标（卡片上的节点 /「合并 N 段」）打开：滚到那一步 / 那一节，并闪一下。
  // 放在 Drawer 里（正文容器 .dy-dr-body 是它的）：子组件的 layout effect 比父组件挂 ref 还早，第一次打开时拿不到容器
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const target = p.target;
    let el: HTMLElement | null = null;
    if (target?.step != null) el = body.querySelector<HTMLElement>(`[data-step="${target.step}"]`);
    else if (target?.section === "originals") el = body.querySelector<HTMLElement>("#dy-sec-originals");
    if (!el) {
      body.scrollTop = 0;
      return;
    }
    const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 12;
    body.scrollTop = Math.max(0, top);
    if (target?.step == null) return;
    const node = el;
    node.classList.add("focus");
    const h = window.setTimeout(() => node.classList.remove("focus"), 1200);
    return () => {
      window.clearTimeout(h);
      node.classList.remove("focus");
    };
    // 只认这次打开的目标（同一个目标再点一次，targetSeq 也会变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.targetSeq, seg.id]);

  // 焦点在抽屉正文里按 ↑ / ↓ 换一条：正文按段重新挂载，焦点所在的元素没了会掉到 body 上，下一次 ↑ / ↓ 就没人接。
  // 换完之后把焦点放回抽屉本身（tabIndex -1，键盘处理还在它身上）
  const keepFocus = useRef(false);
  useLayoutEffect(() => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    const a = document.activeElement;
    if (!a || a === document.body || !a.isConnected || !ref.current?.contains(a)) ref.current?.focus({ preventScroll: true });
  }, [seg.id]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.target as HTMLElement;
    if (e.key === "Escape") {
      // 还有浮层开着（设置弹层之类）：交给浮层栈先收最上面那层，抽屉留着
      if (hasOpenLayer()) return;
      e.preventDefault();
      p.onClose();
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (el.closest('input, textarea, select, [contenteditable="true"], [role="tablist"]')) return;
      e.preventDefault();
      keepFocus.current = true;
      if (e.key === "ArrowUp") p.onPrev();
      else p.onNext();
    }
  };
  const atFirst = p.index <= 0;
  const atLast = p.index >= p.total - 1;

  const title =
    vm?.title ??
    (state === "running"
      ? splitStream(p.streaming).title || t("归纳中")
      : state === "failed"
        ? t("归纳失败")
        : state === "empty"
          ? t("空摘要")
          : stateWord(state));
  const shares = useMemo(() => appShares(seg), [seg]);
  const nApps = shares.filter((s) => s.appId).length;
  const meta = [durLabel(seg), framesLabel(seg), nApps ? tf("{n} 个应用", { n: nApps }) : ""].filter(Boolean).join(" · ");
  const nOrig = vm?.originals.length ?? 0;

  return (
    <aside
      ref={ref}
      id="dy-drawer"
      className={`dy-drawer${overlay ? " overlay" : ""}`}
      role={overlay ? "dialog" : "complementary"}
      aria-labelledby="dy-drawer-title"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className="dy-dr-hd">
        <div className="dy-dr-top">
          <button type="button" className="dy-dr-time" title={t("在列表中定位")} onClick={p.onLocate}>
            <LocateFixed size={14} strokeWidth={1.75} aria-hidden />
            <span>
              {fmtHm(seg.startTime)} – {fmtHm(seg.endTime)}
            </span>
          </button>
          <span className="dy-dr-meta" title={meta}>
            {meta}
          </span>
          <span className="sp" />
          {p.onAskAi && state !== "running" && state !== "queued" && (
            <button type="button" className="dy-dr-ask" title={t("就这段动态问 AI")} onClick={() => p.onAskAi?.(seg)}>
              <AiAssistantIcon size={15} strokeWidth={1.75} aria-hidden />
              <span>{t("问 AI")}</span>
            </button>
          )}
          <span className="dy-dr-pos" aria-label={tf("第 {i} 条，共 {n} 条", { i: p.index + 1, n: p.total })}>
            {p.index + 1} / {p.total}
          </span>
          {/* 到头了用 aria-disabled 而不是 disabled：焦点在这个按钮上时不会因为它变成 disabled 而丢掉 */}
          <button
            type="button"
            className="dy-ib"
            title={`${t("上一条")}（↑）`}
            aria-label={t("上一条")}
            aria-disabled={atFirst || undefined}
            onClick={() => !atFirst && p.onPrev()}
          >
            <ArrowUp size={15} strokeWidth={1.75} aria-hidden />
          </button>
          <button
            type="button"
            className="dy-ib"
            title={`${t("下一条")}（↓）`}
            aria-label={t("下一条")}
            aria-disabled={atLast || undefined}
            onClick={() => !atLast && p.onNext()}
          >
            <ArrowDown size={15} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" className="dy-ib" title={`${t("关闭详情")}（Esc）`} aria-label={t("关闭详情")} onClick={p.onClose}>
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        <h2 className="dy-dr-title" id="dy-drawer-title" title={title} lang={vm?.lang}>
          {title}
        </h2>
        <div className="dy-dr-tags">
          {vm?.cats.map((c) => (
            <span className="dy-tag" key={c.label}>
              {catText(c)}
            </span>
          ))}
          {nOrig > 0 && (
            <span className="dy-tag mgt">
              <GitMerge size={12} strokeWidth={1.75} aria-hidden />
              {tf(seg.mergeForced ? "强制合并 {n} 段" : "合并 {n} 段", { n: nOrig })}
            </span>
          )}
          {vm && vm.flags.length > 0 && (
            <span className="dy-tag warn">
              <ShieldAlert size={12} strokeWidth={1.75} aria-hidden />
              {tf("敏感操作 {n}", { n: vm.flags.length })}
            </span>
          )}
          {/* 只读（AI 页里打开）时没有「重新归纳」这个动作，签上只说是旧格式 */}
          {vm?.legacy && <span className="dy-tag legacy">{t(p.readOnly ? "旧格式" : "旧格式 · 可重新归纳")}</span>}
          {/* 标题已经是状态字（失败 / 空摘要 / 待归纳）时不再重复；归纳中给一个转圈的签 */}
          {state === "running" && (
            <span className="dy-tag st">
              <Spinner size={11} />
              {stateWord(state)}
            </span>
          )}
          {state === "merging" && (
            <span className="dy-tag st">
              <Spinner size={11} />
              {p.mergeText ?? t("合并中")}
            </span>
          )}
          <AppIcons shares={shares} ctx={ctx} max={4} size={16} />
        </div>
      </header>
      <div className="dy-dr-body" ref={bodyRef}>
        <DrawerContent key={seg.id} {...p} vm={vm} />
      </div>
    </aside>
  );
}

/** 抽屉正文：按段 id 重新挂载（换一条时原始事件的选择、「显示全部」、删除确认都回到初始） */
function DrawerContent({
  seg,
  state,
  vm,
  stepThumbs,
  streaming,
  mergeText,
  ctx,
  actions,
  readOnly,
}: DrawerProps & { vm: EventVM | null }) {
  const { appName } = ctx;
  const samples = useAllSamples(seg);
  const src = useMemo(() => descSource(seg, samples), [seg, samples]);
  const openFrame = (f: FrameRow) => openInViewer(seg, src, f, actions.onOpenFrame);

  // 窗口 / 网页的条目（vm 按段对象缓存，数组本身稳定）与遮挡
  const winsFull = useMemo(() => (vm ? vm.windows : segWindows(seg, appName)), [vm, seg, appName]);
  const pages = vm?.pages ?? NO_ENTRIES;
  const maskable = useMemo(() => [...winsFull, ...pages], [winsFull, pages]);
  const masked = useEntryMask(maskable, samples, appName);
  // 主要是浏览器帧却一条网址都没有、而扩展以前连过（设置里也没关）：说一句「这段时间浏览器扩展未连接」。
  // 后端没给活动聚合（seg.titles 不在）时不知道有没有网址，不说；这段时间的网页记录清除过（browserCleared）也不说
  const wantOff = useMemo(
    () => !!seg.titles && !seg.browserCleared && !seg.titles.some((x) => x.url) && extensionBrowserShare(seg) > 0.5,
    [seg],
  );
  const presence = useBrowserPresence(wantOff);
  // 这个浏览器的扩展连着，但宿主说不准它是不是「记录范围」里排除的那个、只写守卫要用的行：说这个原因，不说「未连接」。
  // 来源的标志是最近一次会话的，和这段的时间无关：再看这段前后有没有浏览器事件，一条都没有就是那时还没连上（复审 ui#3）。
  // 读完之前两句都不说，免得先闪一下另一句
  const flagged = wantOff && presence.ready && presence.enabled !== false && segmentGuardOnly(seg, presence.sources);
  const around = useBrowserEventsAround(seg.startTime, seg.endTime, flagged);
  const settled = !flagged || around.ready;
  const guardOnly = flagged && around.ready && segmentGuardOnly(seg, presence.sources, around.count);
  const showOff = wantOff && presence.ready && settled && !!presence.browsers?.length && presence.enabled !== false && !guardOnly;
  const [showAll, setShowAll] = useState(false);
  const [orig, setOrig] = useState(0);
  const [confirm, setConfirm] = useState(false);
  // 原始归纳（老格式）折叠着时不解析 Markdown：按住 ↓ 一条条翻时省掉这一大块
  const [rawOpen, setRawOpen] = useState(false);
  const doneLike = state === "done" || state === "merging";

  const lang = vm?.lang;
  // 「以 English 生成」：用当前界面能读懂的名字（英文界面写 Simplified Chinese (简体中文)，不只写简体中文）
  const ol = lang ? outputLanguage(lang) : null;
  const langName = ol ? (currentLang() === "en" && ol.english !== ol.native ? `${ol.english} (${ol.native})` : languageLabel(ol)) : "";
  const langHint = lang && !sameOutputLanguage(lang) ? tf("以 {lang} 生成", { lang: langName }) : "";

  /* ----- 正文 / 状态说明 ----- */
  let lead: ReactNode = null;
  if (vm) {
    lead = vm.narrative.length > 0 && (
      <div className="dy-sec dy-nar-full" lang={lang}>
        {vm.narrative.map((para, i) => (
          <p key={i}>{para}</p>
        ))}
        {langHint && <p className="dy-lang">{langHint}</p>}
      </div>
    );
  } else if (state === "running") {
    const live = splitStream(streaming);
    lead = (
      <div className="dy-sec dy-nar-full is-stream">
        <p>
          {live.body || t("模型正在分析这一段的截图…")}
          <span className="dy-caret" aria-hidden />
        </p>
      </div>
    );
  } else if (state === "failed" || state === "empty" || doneLike) {
    const err = (seg.error ?? "").trim();
    lead = (
      <div className="dy-sec dy-callout bad">
        <p>
          <b>{state === "failed" ? t("归纳失败") : t("空摘要")}</b>
          {state === "failed" ? (err ? t(firstLine(err)) : t("失败")) : t("归纳完成了，但模型没有返回任何正文。")}
        </p>
        {!readOnly && (
          <button type="button" className="dy-btn" disabled={ctx.busy} title={ctx.busy ? t("正在归纳，稍后再试") : undefined} onClick={() => actions.onRetry(seg)}>
            <RotateCcw size={13} strokeWidth={2} aria-hidden />
            {t("重试")}
          </button>
        )}
      </div>
    );
  } else {
    lead = (
      <div className="dy-sec dy-callout">
        <p>{ctx.aiReady ? t("等待自动归纳 · 也可以现在归纳这一段") : t("这一段还没有归纳 · 配置 AI 后会归纳出标题、正文、经过和逐图描述")}</p>
        {readOnly ? null : ctx.aiReady ? (
          <button type="button" className="dy-btn primary" disabled={ctx.busy} onClick={() => actions.onGenerate([seg])}>
            {t("立即归纳")}
          </button>
        ) : (
          <button type="button" className="dy-btn primary" onClick={actions.onGoAi}>
            {t("配置 AI")}
          </button>
        )}
      </div>
    );
  }

  /* ----- 经过 ----- */
  const steps = vm?.steps ?? [];
  const stepsSec = steps.length > 0 && (
    <Section id="dy-sec-steps" title={t("经过")} count={steps.length === 1 ? t("1 步") : tf("{n} 步", { n: steps.length })}>
      <ol className="dy-steps" lang={lang}>
        {steps.map((s, i) => {
          const frames = stepFrames(s, src.ordered);
          const shown = frames.length > stepThumbs ? frames.slice(0, stepThumbs) : frames;
          const flags = flagsIn(vm!.flags, s.start, s.end);
          const mins = s.timed ? Math.round((s.end - s.start) / 60_000) : 0;
          return (
            <li key={i} className={`dy-st${s.highlight ? " hl" : ""}`} data-step={i}>
              <div className="dy-st-t">
                {s.timed && <time>{fmtHm(s.start)}</time>}
                {s.timed && s.end - s.start >= 60_000 && <span>– {fmtHm(s.end)}</span>}
                {mins >= 3 && <em>{tf("{m} 分钟", { m: mins })}</em>}
              </div>
              <span className="dy-st-d" aria-hidden />
              <div className="dy-st-b">
                <div className="lb">
                  {s.label}
                  {[...new Set(flags.map((f) => f.type))].map((ty) => (
                    <span className={`fl${isRiskyAction(ty) ? " risky" : ""}`} key={ty}>
                      <ShieldAlert size={12} strokeWidth={1.75} aria-hidden />
                      {t(keyActionLabel(ty))}
                    </span>
                  ))}
                </div>
                {s.detail && <p>{s.detail}</p>}
                <ThumbRow
                  frames={shown}
                  src={src}
                  className={`dy-st-shots n${stepThumbs}`}
                  label={tf("{time} 这一步的截图", { time: s.timed ? fmtHm(s.start) : s.label })}
                  appName={appName}
                  onOpen={openFrame}
                  maxDim={160}
                  more={frames.length > shown.length ? <span className="more">+{frames.length - shown.length}</span> : null}
                />
              </div>
            </li>
          );
        })}
      </ol>
    </Section>
  );

  /* ----- 涉及 / 窗口 ----- */
  const entities = vm?.entities ?? [];
  const entSec = entities.length > 0 && (
    <Section title={t("涉及")}>
      <ul className="dy-ents">
        {entities.map((e, i) => {
          const Icon = ENTITY_ICON[e.type] ?? Tag;
          return (
            <li className="dy-ent" key={i} lang={lang} title={`${t(ENTITY_TYPE_LABEL[e.type])} · ${e.name}${e.note ? ` · ${e.note}` : ""}`}>
              <Icon size={14} strokeWidth={1.75} aria-label={t(ENTITY_TYPE_LABEL[e.type])} />
              <span className="nm">{e.name}</span>
              {e.note && <span className="nt">{e.note}</span>}
            </li>
          );
        })}
      </ul>
    </Section>
  );
  // 老格式：窗口标题代替「涉及」；没有归纳正文的段（待归纳 / 失败 / 归纳中）也列窗口。
  // 装了浏览器扩展：网页那几条是 WebEntry（标签标题 + 弱化的「主机 + 路径」，点开用系统浏览器打开），其余照旧是窗口标题。
  // v2：窗口标题由「涉及」代替，网页单独放在「涉及」后面的「网页」里（同一个 WebEntry，归纳前后长得一样）。
  // 条目背后有被模糊的帧（隐私模式 / NSFW 保护）：只留图标和域名，标题和链接换成「显示原图后可见」
  const entryList = (list: readonly WindowVM[]) => (
    <ul className="dy-ents">
      {list.map((w, i) => (
        <WindowEntry key={i} entry={w} masked={masked(w)} icons={ctx.icons} appName={appName} />
      ))}
    </ul>
  );
  const offLine = showOff ? (
    <p className="dy-web-off">{t("这段时间浏览器扩展未连接")}</p>
  ) : (
    guardOnly && <p className="dy-web-off">{t("无法确定这个浏览器是不是「记录范围」里排除的浏览器，所以没有记录网页")}</p>
  );
  const winSec = (winsFull.length > 0 || offLine) && (
    <Section
      title={t("窗口")}
      count={winsFull.length > 0 ? (winsFull.some((w) => w.url) ? t("来自窗口标题和浏览器扩展") : t("来自窗口标题")) : undefined}
    >
      {winsFull.length > 0 && entryList(winsFull)}
      {offLine}
    </Section>
  );
  const webSec = (pages.length > 0 || offLine) && (
    <Section title={t("网页")} count={pages.length > 0 ? t("来自浏览器扩展") : undefined}>
      {pages.length > 0 && entryList(pages)}
      {offLine}
    </Section>
  );

  /* ----- 记下的 / 敏感操作 ----- */
  const notesSec = vm && vm.notes.length > 0 && (
    <Section title={t("记下的")}>
      <ul className="dy-notes" lang={lang}>
        {vm.notes.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
    </Section>
  );
  const flagsSec = vm && vm.flags.length > 0 && (
    <Section title={t("敏感操作")}>
      <ul className="dy-keys">
        {vm.flags.map((f: FlagVM, i) => (
          <li key={i}>
            <time>{Number.isFinite(f.time) ? fmtHm(f.time) : ""}</time>
            <span className={`ty${isRiskyAction(f.type) ? " risky" : ""}`}>{t(keyActionLabel(f.type))}</span>
            <span className="dt" title={f.detail}>
              {f.detail}
            </span>
            <span className="ap">{f.app}</span>
          </li>
        ))}
      </ul>
    </Section>
  );

  /* ----- 截图 ----- */
  const all = src.ordered;
  const GRID = 10;
  const total = Math.max(seg.samplesTotal, all.length);
  const shotsSec = all.length > 0 && (
    <Section
      title={t("截图")}
      count={tf("{n} 张", { n: total })}
      extra={
        <button type="button" className="dy-link" onClick={() => all[0] && openFrame(all[0])}>
          {t("全部看大图")}
        </button>
      }
      className={state === "running" ? "dim" : undefined}
    >
      <ThumbRow
        frames={showAll ? all : all.slice(0, GRID)}
        src={src}
        className="dy-grid"
        label={t("截图，←→ 切换，Enter 看大图")}
        appName={appName}
        onOpen={openFrame}
      />
      {(all.length > GRID && !showAll) || all.length < total ? (
        <div className="dy-grid-more">
          {all.length > GRID && !showAll && (
            <button type="button" className="dy-btn line" onClick={() => setShowAll(true)}>
              {all.length < total ? tf("显示已载入的 {n} 张（共 {m} 张）", { n: all.length, m: total }) : tf("显示全部 {n} 张", { n: all.length })}
            </button>
          )}
          {all.length < total && (showAll || all.length <= GRID) && (
            <span className="note">{tf("共采样 {m} 张，这里显示其中 {n} 张", { m: total, n: all.length })}</span>
          )}
        </div>
      ) : null}
    </Section>
  );

  /* ----- 由 N 段合并 / 合并判定 ----- */
  const originals = vm?.originals ?? [];
  const o = originals[Math.min(orig, Math.max(0, originals.length - 1))];
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = originals.length;
    let next = orig;
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (orig - 1 + n) % n;
    else if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (orig + 1) % n;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    setOrig(next);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  const reason = seg.mergeDecisionReason?.trim() ?? "";
  const origSec = originals.length > 0 && o && (
    <Section id="dy-sec-originals" title={tf("由 {n} 段合并", { n: originals.length })} count={t("←→ 切换")}>
      <div className="dy-origs" role="tablist" aria-label={t("合并前原始事件")} onKeyDown={onTabKey}>
        {originals.map((x, i) => (
          <button
            type="button"
            role="tab"
            key={i}
            id={`dy-og-${seg.id}-${i}`}
            className="dy-og"
            aria-selected={i === orig}
            aria-controls={`dy-ogp-${seg.id}`}
            tabIndex={i === orig ? 0 : -1}
            title={x.title}
            onClick={() => setOrig(i)}
          >
            {Number.isFinite(x.start) ? fmtHm(x.start) : `#${i + 1}`}
          </button>
        ))}
      </div>
      <div className="dy-og-p" role="tabpanel" id={`dy-ogp-${seg.id}`} aria-labelledby={`dy-og-${seg.id}-${orig}`}>
        <b>
          {Number.isFinite(o.start) && (
            <span>
              {fmtHm(o.start)}
              {Number.isFinite(o.end) ? ` – ${fmtHm(o.end)}` : ""}
            </span>
          )}
          {o.title}
        </b>
        {o.narrative.map((para, i) => (
          <p key={i} lang={lang}>
            {para}
          </p>
        ))}
        {o.legacyMarkdown && !o.narrative.length && (
          <div className="ai-md dy-md">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{o.legacyMarkdown}</ReactMarkdown>
          </div>
        )}
      </div>
      {reason && (
        <p className="dy-why">
          <b>{seg.mergeForced ? t("强制合并") : t("合并原因")}</b>
          {t(reason)}
        </p>
      )}
    </Section>
  );
  const dec = decisionOf(seg, state, ctx, mergeText);
  // 单段事件的合并判定（判断为不合并 + 原因 + 强制合并）：多数时候不重要，折起来放在后面；正在合并时展开
  const decSec = !originals.length && dec && (
    <details className="dy-sec dy-raw dy-dec" open={dec.merging || undefined}>
      <summary>
        <span>{t("合并判定")}</span>
        <span className="c">{dec.word}</span>
        <span className="sp" />
        <span className="dy-link cl">{t("展开")}</span>
        <span className="dy-link op">{t("收起")}</span>
      </summary>
      <p className="dy-why">
        <b>
          {dec.merging && <Spinner size={11} />}
          {dec.word}
        </b>
        {t(dec.reason)}
      </p>
      {dec.canForce && !readOnly && (
        <button
          type="button"
          className="dy-btn line"
          onClick={() => {
            // 原生确认框 CSS 糊不到：隐私遮挡开着时不带模型写的判断原因（常引用窗口 / 网页标题）
            const ask = privacyOn()
              ? t("仍要跳过判断并与上一条事件强制合并吗？")
              : tf("当前判断原因：{reason}\n\n仍要跳过判断并与上一条事件强制合并吗？", { reason: dec.reason });
            if (window.confirm(ask)) {
              actions.onForceMerge(seg);
            }
          }}
        >
          <GitMerge size={13} strokeWidth={1.75} aria-hidden />
          {t("强制合并")}
        </button>
      )}
    </details>
  );

  /* ----- 原始归纳（老格式） ----- */
  const rawSec = vm?.legacy && vm.rawMarkdown?.trim() && (
    <details className="dy-sec dy-raw" onToggle={(e) => setRawOpen(e.currentTarget.open)}>
      <summary>
        <span>{t("原始归纳")}</span>
        <span className="sp" />
        <span className="dy-link cl">{t("展开")}</span>
        <span className="dy-link op">{t("收起")}</span>
      </summary>
      {rawOpen && (
        <div className="ai-md dy-md">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{vm.rawMarkdown}</ReactMarkdown>
        </div>
      )}
    </details>
  );

  /* ----- 页脚：应用占比 · 模型与用量 · 操作 ----- */
  const shares = appShares(seg);
  const rest = shares.slice(6).reduce((n, s) => n + s.pct, 0);
  const legend = [
    ...shares.slice(0, 6).map((s) => ({
      key: s.appId ?? "\u0000",
      name: appName(s.appId),
      pct: s.pct,
      color: (s.appId && ctx.palette.color(s.appId)) || ctx.otherColor,
    })),
    ...(rest > 0 ? [{ key: "\u0000other", name: t("其他"), pct: rest, color: ctx.otherColor }] : []),
  ];
  const usage = seg.usage;
  const one = usage?.requests === 1;
  const usageLabel = usage?.requests
    ? usage.usageRequests > 0
      ? tf(one ? "1 次 · 输入 {i} · 输出 {o}" : "{n} 次 · 输入 {i} · 输出 {o}", {
          n: usage.requests,
          i: fmtTokens(usage.inputTokens),
          o: fmtTokens(usage.outputTokens),
        })
      : tf(one ? "1 次 · 协议未返回 token" : "{n} 次 · 协议未返回 token", { n: usage.requests })
    : "";
  const cost = usage
    ? [usage.reportedCostUsd > 0 ? `$${fmtUsd(usage.reportedCostUsd)}` : "", usage.estimatedCostUsd > 0 ? `${t("约")} $${fmtUsd(usage.estimatedCostUsd)}` : ""]
        .filter(Boolean)
        .join(" + ")
    : "";
  const tokTitle =
    usage && usage.usageRequests > 0
      ? tf("输入 {i} · 输出 {o} · 推理 {r} · 缓存读取 {cr} · 缓存写入 {cw}", {
          i: fmtNum(usage.inputTokens),
          o: fmtNum(usage.outputTokens),
          r: fmtNum(usage.reasoningTokens),
          cr: fmtNum(usage.cacheReadTokens),
          cw: fmtNum(usage.cacheWriteTokens),
        })
      : undefined;
  const provider = seg.result?.aiProvider ?? "";
  const model = seg.result?.aiModel ?? "";
  const showModel = doneLike && !!(provider || model);
  const legacySingle = !!vm?.legacy && !seg.merged;
  const copyText = vm ? [vm.title, ...vm.narrative].join("\n\n") : "";
  const footer = (
    <footer className="dy-dr-ft">
      {legend.length > 0 && (
        <>
          <div className="dy-sharebar" aria-hidden>
            {legend.map((x) => (
              <i key={x.key} style={{ flexGrow: x.pct, background: x.color }} />
            ))}
          </div>
          <div className="dy-sharelg">
            {legend.map((x) => (
              <span key={x.key} title={`${x.name} ${fmtPct(x.pct)}`}>
                <i style={{ background: x.color }} aria-hidden />
                <span className="nm">{x.name}</span> {fmtPct(x.pct)}
              </span>
            ))}
          </div>
        </>
      )}
      <div className="dy-usage">
        {`${fmtHm(seg.startTime)} – ${fmtHm(seg.endTime)} · ${hasFrameCount(seg) ? tf("样本 {n} 张", { n: seg.samplesTotal }) : framesLabel(seg)}`}
      </div>
      {showModel && (
        <div className="dy-usage" title={tokTitle}>
          <AiProviderLogo provider={provider} model={model} size={14} />
          <span>{[provider, model, usageLabel, cost].filter(Boolean).join(" · ")}</span>
        </div>
      )}
      <div className="dy-acts">
        {vm?.legacy && !readOnly && (
          <button
            type="button"
            className="dy-btn line"
            disabled={!legacySingle || ctx.busy || !ctx.aiReady}
            title={!legacySingle ? t("合并事件需要重建当天") : !ctx.aiReady ? t("配置 AI 后可用") : t("按新格式重新归纳这一段（会消耗一次 AI 调用）")}
            onClick={() => actions.onRetry(seg)}
          >
            <RotateCcw size={13} strokeWidth={2} aria-hidden />
            {t("重新归纳此段")}
          </button>
        )}
        {copyText && (
          <button
            type="button"
            className="dy-btn line"
            title={t("复制标题和正文")}
            onClick={() => void navigator.clipboard?.writeText(copyText).catch(() => {})}
          >
            <Copy size={13} strokeWidth={1.75} aria-hidden />
            {t("复制文本")}
          </button>
        )}
        {state !== "running" && state !== "merging" && state !== "queued" && !confirm && !readOnly && (
          <button type="button" className="dy-btn line danger" onClick={() => setConfirm(true)}>
            <Trash2 size={13} strokeWidth={1.75} aria-hidden />
            {t("删除")}
          </button>
        )}
        {confirm && !readOnly && <ConfirmPill inline start={seg.startTime} onCancel={() => setConfirm(false)} onConfirm={() => actions.onDelete(seg)} />}
      </div>
    </footer>
  );

  return (
    <>
      {lead}
      {notesSec}
      {entSec}
      {vm && !vm.legacy ? webSec : winSec}
      {flagsSec}
      {stepsSec}
      {shotsSec}
      {origSec}
      {decSec}
      {rawSec}
      {footer}
    </>
  );
}
