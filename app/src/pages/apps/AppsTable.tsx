/**
 * 应用页第一级：一行一个应用的紧凑表格（40px 行，按容器宽度逐级收列，见 ../apps.css）。
 *
 * - 整行可点（行 onClick），名称按钮是唯一的 Tab 站点（roving tabindex：↑↓ / PageUp / PageDown / Home / End）；
 *   悬停或键盘焦点进入行时，行尾的 › 换成操作：最宽一档是 取消截屏 / 截图设置 / 删除 三个图标按钮，
 *   其余各档只留一个 ⋯（操作列 40px，省下的宽度给名称与最近画面），点开是同样三项的菜单。
 * - 近 30 天：每行一个内联 SVG，全表同一对数刻度；最近画面：FrameThumbnail（暗色压暗、隐私 / NSFW 模糊照常生效），
 *   悬停 200ms 出一个全页共用的大图预览（portal 到 body：容器查询的容器会成为 fixed 定位的包含块）。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Eye,
  EyeOff,
  ImageOff,
  Lock,
  MoreHorizontal,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { currentLang, t, tf, useT } from "../../i18n";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { browserFamily } from "../../settings/browserModel";
import {
  LIVE_MS,
  TREND_DAYS,
  buildTable,
  filterRows,
  fmtDate,
  fmtDateTime,
  fmtDayKey,
  fmtFirst,
  fmtClock,
  fmtLast,
  fmtPct,
  fmtSize,
  localDayKey,
  nextSort,
  sortRows,
  sparkGeometry,
  sparkHeight,
  startOfLocalDay,
  type AppRowModel,
  type Fmt,
  type OverviewData,
  type SortKey,
  type SortState,
  type SparkGeometry,
} from "./model";

/** i18n 版的格式化器：有占位符走 tf，否则 t */
const fmt: Fmt = (zh, vars) => (vars ? tf(zh, vars) : t(zh));

/** 把译文里的 {占位符} 换成 React 节点（删除确认里要把帧数和大小加粗） */
function rich(zh: string, vars: Record<string, ReactNode>): ReactNode[] {
  return t(zh)
    .split(/\{(\w+)\}/g)
    .map((part, i) => (i % 2 === 1 ? <span key={i}>{part in vars ? vars[part] : `{${part}}`}</span> : part));
}

const SORT_LABEL: Record<SortKey, string> = {
  name: "应用",
  count: "帧数",
  size: "占用",
  avg: "每帧",
  last: "最近",
  first: "首次",
  days: "活跃",
};

const PREVIEW_DELAY = 200;
const REFRESH_MS = 30_000;

export type AppsTableProps = {
  data: OverviewData | null;
  /** app_overview 与 app_stats 都失败了 */
  loadFailed: boolean;
  onRetry: () => void;
  nameOf: (appId: string) => string;
  icons: Record<string, string>;
  /** App.tsx 的按需取图标（自带去重）：表里显示到哪些应用就请求哪些 */
  requestIcons: (ids: string[]) => void;
  customised: Record<string, { useCustom: boolean }>;
  excluded: Set<string>;
  isBuiltinExcluded: (appId: string) => boolean;
  isSystemLogin: (appId: string) => boolean;
  updatingCaptureApp: string | null;
  confirmDeleteApp: string | null;
  deletingApp: string | null;
  actionError: string | null;
  query: string;
  onQuery: (q: string) => void;
  sort: SortState;
  onSort: (s: SortState) => void;
  /** 挂载时要聚焦的行（从详情页返回） */
  initialFocusId: string | null;
  onOpen: (appId: string, opts?: { panel?: boolean }) => void;
  onToggleCapture: (appId: string) => void;
  onAskDelete: (appId: string | null) => void;
  /** 成功 true / 失败 false */
  onDelete: (appId: string) => Promise<boolean>;
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
  /** 30 秒一次（页面可见时）：重新拉 app_overview */
  onRefresh: () => void;
};

type Preview = { appId: string; top: number; left: number; width: number };
/** y：向下开 = 菜单上沿（top）；向上开 = 菜单下沿离视口底的距离（bottom） */
type MenuPos = { appId: string; y: number; left: number; up: boolean };
const MENU_W = 196;

export function AppsTable(props: AppsTableProps) {
  const {
    data,
    loadFailed,
    onRetry,
    nameOf,
    icons,
    requestIcons,
    customised,
    excluded,
    isBuiltinExcluded,
    isSystemLogin,
    updatingCaptureApp,
    confirmDeleteApp,
    deletingApp,
    actionError,
    query,
    onQuery,
    sort,
    onSort,
    initialFocusId,
    onOpen,
    onToggleCapture,
    onAskDelete,
    onDelete,
    onOpenFrame,
    onRefresh,
  } = props;
  useT();
  const lang = currentLang();
  const protection = useMediaProtection();

  // 相对时间与「正在截屏」圆点：30 秒走一次；同一拍里顺手刷新数据（页面可见时）
  const [now, setNow] = useState(() => Date.now());
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      refreshRef.current();
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);
  const todayKey = localDayKey(now);

  // 行模型：数据 / 名称 / 日期变了才重建（不随 30 秒的 now 重建）
  const model = useMemo(
    () => (data ? buildTable(data, nameOf, Date.now()) : null),
    [data, nameOf, todayKey],
  );
  const rows = useMemo(
    () => (model ? sortRows(filterRows(model.rows, query), sort) : []),
    [model, query, sort],
  );
  const ids = useMemo(() => rows.map((r) => r.appId), [rows]);
  const tableRef = useRef<HTMLDivElement>(null);
  // 图标：表里显示的应用都要（App.tsx 那边按 id 去重，重复请求不发 IPC）
  useEffect(() => {
    requestIcons(ids.filter(Boolean));
  }, [ids, requestIcons]);
  // app_stats 兜底：没有逐日 / 最近一帧，首次、活跃、近 30 天、最近画面整列收起（不铺满一屏「—」）
  const basic = !!data && (data.daily == null || data.latest == null);
  // 帧数列的数字宽度全表统一（按最长的那个数），占比条在每一行都从同一处起、同样长
  const numCh = model ? Math.max(1, ...model.rows.map((r) => r.count.toLocaleString().length)) : 3;

  /* ---------- 近 30 天：每档每天几个 CSS 像素（apps.css 的 --ap-spark-day）× 设备像素比 → 整数设备像素的柱 ---------- */
  const [sparkKey, setSparkKey] = useState<{ day: number; dpr: number }>({ day: 5, dpr: window.devicePixelRatio || 1 });
  const spark = useMemo(() => sparkGeometry(sparkKey.day, sparkKey.dpr), [sparkKey]);
  const syncSpark = useCallback(() => {
    const table = tableRef.current;
    if (!table) return;
    const day = parseFloat(getComputedStyle(table).getPropertyValue("--ap-spark-day")) || 5;
    const dpr = window.devicePixelRatio || 1;
    setSparkKey((cur) => (cur.day === day && cur.dpr === dpr ? cur : { day, dpr }));
  }, []);
  // 换到缩放比例不同的显示器：窗口的 CSS 尺寸可能不变（表格的 ResizeObserver 不触发），单独听分辨率
  useEffect(() => {
    let mq: MediaQueryList | null = null;
    const onChange = () => {
      syncSpark();
      listen();
    };
    const listen = () => {
      mq?.removeEventListener("change", onChange);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener("change", onChange);
    };
    listen();
    return () => mq?.removeEventListener("change", onChange);
  }, [syncSpark]);

  /* ---------- roving tabindex ---------- */
  const [activeId, setActiveId] = useState<string | null>(initialFocusId);
  const effectiveActive = activeId != null && ids.includes(activeId) ? activeId : ids[0] ?? null;

  const focusRow = useCallback((appId: string | null | undefined) => {
    if (appId == null) return;
    const tr = tableRef.current?.querySelector<HTMLElement>(`.ap-tr[data-app="${CSS.escape(appId)}"]`);
    const btn = tr?.querySelector<HTMLButtonElement>(".ap-open");
    if (!tr || !btn) return;
    setActiveId(appId);
    btn.focus({ preventScroll: true });
    tr.scrollIntoView({ block: "nearest" });
  }, []);

  // 状态标签放不下完整文字时整体收成图标（而不是被压成半截字）：按名称与标签文字的自然宽度算，不来回抖。
  // 同一个 ResizeObserver 顺带同步近 30 天的档位（换档必然伴随表格宽度变化）
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!table) return;
    const fit = () => {
      syncSpark();
      table.querySelectorAll<HTMLElement>(".ap-tr .c-app").forEach((cell) => {
        const tags = cell.querySelectorAll<HTMLElement>(".ap-tag");
        if (tags.length === 0) return;
        const cs = getComputedStyle(cell);
        const avail = cell.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        // 图标 24 + 2 + 间距 8 + 名称；每个标签：间距 8 + 左右内边距 5/6 + 图标 12 + 间距 4 + 文字
        let need = 34 + (cell.querySelector<HTMLElement>(".ap-name")?.scrollWidth ?? 0);
        tags.forEach((tag) => {
          need += 35 + (tag.querySelector<HTMLElement>(".ap-tag-t")?.scrollWidth ?? 0);
        });
        cell.classList.toggle("tags-compact", need > avail + 0.5);
      });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(table);
    return () => ro.disconnect();
  }, [rows, lang, customised, excluded, basic, syncSpark]);

  // 从详情页返回：聚焦原来那一行（滚动位置由 Apps.tsx 先恢复）
  useLayoutEffect(() => {
    if (initialFocusId == null) return;
    const btn = tableRef.current?.querySelector<HTMLButtonElement>(
      `.ap-tr[data-app="${CSS.escape(initialFocusId)}"] .ap-open`,
    );
    btn?.focus({ preventScroll: true });
    // 只在挂载时跑一次
  }, []);

  // 删除成功后焦点落到下一行（最后一行就落到上一行）。删除失败就撤销；
  // 删的过程中用户把焦点放到了表格外（比如筛选框）也不去抢
  const pendingFocus = useRef<{ deleted: string; next: string | null } | null>(null);
  useEffect(() => {
    const p = pendingFocus.current;
    if (!p || ids.includes(p.deleted)) return;
    pendingFocus.current = null;
    const ae = document.activeElement;
    if (ae && ae !== document.body && !tableRef.current?.contains(ae)) return;
    if (p.next != null) focusRow(p.next);
  }, [ids, focusRow]);

  const requestDelete = useCallback(
    async (appId: string) => {
      const i = ids.indexOf(appId);
      const p = { deleted: appId, next: ids[i + 1] ?? ids[i - 1] ?? null };
      pendingFocus.current = p;
      const ok = await onDelete(appId);
      if (!ok && pendingFocus.current === p) pendingFocus.current = null;
    },
    [ids, onDelete],
  );

  const cancelDelete = useCallback(
    (appId: string) => {
      onAskDelete(null);
      requestAnimationFrame(() => focusRow(appId));
    },
    [onAskDelete, focusRow],
  );

  const onBodyKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const tr = target.closest<HTMLElement>(".ap-tr[data-app]");
    if (!tr) return;
    const appId = tr.dataset.app ?? "";
    if (e.key === "Escape") {
      if (confirmDeleteApp != null) {
        e.preventDefault();
        e.stopPropagation();
        if (!deletingApp) cancelDelete(confirmDeleteApp);
        return;
      }
      if (query) {
        e.preventDefault();
        e.stopPropagation();
        onQuery("");
      }
      return;
    }
    if (target.closest(".ap-confirm")) return;
    const i = ids.indexOf(appId);
    let next: number;
    switch (e.key) {
      case "ArrowDown": next = i + 1; break;
      case "ArrowUp": next = i - 1; break;
      case "PageDown": next = i + 10; break;
      case "PageUp": next = i - 10; break;
      case "Home": next = 0; break;
      case "End": next = ids.length - 1; break;
      case "Delete":
        if (appId && !deletingApp) {
          e.preventDefault();
          onAskDelete(appId);
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    focusRow(ids[Math.max(0, Math.min(ids.length - 1, next))]);
  };

  /* ---------- 最近画面：悬停大图预览 ---------- */
  const [preview, setPreview] = useState<Preview | null>(null);
  const previewTimer = useRef<number | undefined>(undefined);
  const pageRef = useRef<HTMLDivElement>(null);
  const showPreview = useCallback((appId: string, el: HTMLElement) => {
    window.clearTimeout(previewTimer.current);
    previewTimer.current = window.setTimeout(() => {
      if (!el.isConnected) return;
      const r = el.getBoundingClientRect();
      const canvas = el.closest("main") ?? document.documentElement;
      const cr = canvas.getBoundingClientRect();
      const contentRight = cr.left + canvas.clientWidth;
      const pageW = pageRef.current?.clientWidth ?? 1000;
      const width = pageW < 820 ? 320 : 400;
      // 6px 内边距 ×2 + 16:9 图 + 两行说明（约 46px）
      const height = 12 + ((width - 12) * 9) / 16 + 46;
      const below = r.bottom + 6 + height <= cr.bottom - 8;
      const top = below ? r.bottom + 6 : Math.max(cr.top + 8, r.top - 6 - height);
      const left = Math.max(cr.left + 8, Math.min(r.left, contentRight - width - 8));
      setPreview({ appId, top, left, width });
    }, PREVIEW_DELAY);
  }, []);
  const hidePreview = useCallback(() => {
    window.clearTimeout(previewTimer.current);
    setPreview(null);
  }, []);
  useEffect(() => () => window.clearTimeout(previewTimer.current), []);
  useEffect(() => {
    if (!preview) return;
    const canvas = pageRef.current?.closest("main");
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreview(null);
    };
    const onScroll = () => setPreview(null);
    canvas?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("keydown", onKey, true);
    return () => {
      canvas?.removeEventListener("scroll", onScroll);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [preview]);

  const openLatest = useCallback(
    (appId: string) => {
      const f = model?.rows.find((r) => r.appId === appId)?.latest;
      if (!f) return;
      hidePreview();
      onOpenFrame(f, [f]);
    },
    [model, onOpenFrame, hidePreview],
  );
  const onFocusRow = useCallback((appId: string) => setActiveId(appId), []);
  const openPanel = useCallback((appId: string) => onOpen(appId, { panel: true }), [onOpen]);

  /* ---------- ⋯ 操作菜单（窄档）：全页一个，portal 到 body ---------- */
  const [menu, setMenu] = useState<MenuPos | null>(null);
  const menuState = useRef<MenuPos | null>(null);
  menuState.current = menu;
  const menuTrigger = useCallback(
    (appId: string) =>
      tableRef.current?.querySelector<HTMLButtonElement>(`.ap-tr[data-app="${CSS.escape(appId)}"] .ap-more`) ?? null,
    [],
  );
  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      const cur = menuState.current;
      setMenu(null);
      // 同步聚焦：这一刻行上还带着 .menu-open，⋯ 仍可见、可聚焦
      if (cur && restoreFocus) menuTrigger(cur.appId)?.focus({ preventScroll: true });
    },
    [menuTrigger],
  );
  const toggleMenu = useCallback(
    (appId: string, btn: HTMLElement) => {
      if (menuState.current?.appId === appId) {
        setMenu(null);
        return;
      }
      hidePreview();
      const r = btn.getBoundingClientRect();
      const canvas = btn.closest("main") ?? document.documentElement;
      const bottomLimit = Math.min(window.innerHeight, canvas.getBoundingClientRect().bottom) - 8;
      // 三项 + 分隔线 ≈ 116px；放不下就往上开（用 bottom 定位，不用 transform，免得落到半像素上）
      const up = r.bottom + 4 + 120 > bottomLimit;
      const left = Math.round(Math.max(8, Math.min(r.right - MENU_W, window.innerWidth - MENU_W - 8)));
      setMenu({ appId, y: Math.round(up ? window.innerHeight - r.top + 4 : r.bottom + 4), left, up });
    },
    [hidePreview],
  );
  // 菜单开着时：点到外面、画布滚动、窗口尺寸变化都关掉（不把焦点拉回 ⋯）
  useEffect(() => {
    if (!menu) return;
    const canvas = pageRef.current?.closest("main");
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest(".ap-menu") || target === menuTrigger(menu.appId) || menuTrigger(menu.appId)?.contains(target)) return;
      closeMenu(false);
    };
    const onAway = () => closeMenu(false);
    document.addEventListener("pointerdown", onDown, true);
    canvas?.addEventListener("scroll", onAway, { passive: true });
    window.addEventListener("resize", onAway);
    window.addEventListener("blur", onAway);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      canvas?.removeEventListener("scroll", onAway);
      window.removeEventListener("resize", onAway);
      window.removeEventListener("blur", onAway);
    };
  }, [menu, closeMenu, menuTrigger]);
  const menuRow = menu ? model?.rows.find((r) => r.appId === menu.appId) : undefined;
  // 行被删掉 / 筛掉了：菜单跟着关
  useEffect(() => {
    if (menu && (!menuRow || !ids.includes(menu.appId))) setMenu(null);
  }, [menu, menuRow, ids]);

  /* ---------- 页头 ---------- */
  // 「未知应用」（没有应用 id 的帧）照样占一行，但不算一个应用 —— 和侧栏的应用数（count(DISTINCT app_id)）一致
  const totalApps = data?.apps.filter((a) => a.appId !== "").length ?? 0;
  const filtering = query.trim().length > 0;
  const summary = model ? (
    <>
      {tf("{n} 个应用", { n: totalApps.toLocaleString() })} · {tf("{n} 帧", { n: model.totalFrames.toLocaleString() })} ·{" "}
      {fmtSize(model.totalSize)}
      <span className="ap-sum-x"> · {tf("今天 {n} 个有记录", { n: model.todayApps.toLocaleString() })}</span>
      {filtering && <> · {tf("匹配 {n} 个", { n: rows.length.toLocaleString() })}</>}
    </>
  ) : (
    "…"
  );

  const sinceLabel = model ? `${Number(model.days[0].slice(5, 7))}/${Number(model.days[0].slice(8, 10))} – ${t("今天")}` : "";
  const sortLabel = `${tf("按{label}", { label: t(SORT_LABEL[sort.key]) })} ${sort.desc ? "↓" : "↑"}`;

  const header = (
    <div role="row" className="ap-th">
      <SortHead cls="c-app" k="name" sort={sort} onSort={onSort}>
        <span className="ap-hl">{t("应用")}</span>
        <span className="ap-sort-hint" data-k={sort.key}>
          · {sortLabel}
        </span>
      </SortHead>
      <SortHead cls="c-frames" k="count" sort={sort} onSort={onSort}>
        <span className="ap-hl">
          {t("帧数")}
          <span className="ap-hl-pct"> · {t("占比")}</span>
        </span>
      </SortHead>
      <SortHead cls="c-size num" k="size" sort={sort} onSort={onSort}>
        <span className="ap-hl">{t("占用")}</span>
      </SortHead>
      <SortHead cls="c-avg num" k="avg" sort={sort} onSort={onSort}>
        <span className="ap-hl">{t("每帧")}</span>
      </SortHead>
      <SortHead cls="c-last" k="last" sort={sort} onSort={onSort}>
        <span className="ap-hl">{t("最近")}</span>
      </SortHead>
      <SortHead cls="c-first" k="first" sort={sort} onSort={onSort}>
        <span className="ap-hl">{t("首次")}</span>
      </SortHead>
      <SortHead cls="c-days num" k="days" sort={sort} onSort={onSort} title={t("有截图记录的天数（全部历史）")}>
        <span className="ap-hl">{t("活跃")}</span>
      </SortHead>
      <div role="columnheader" className="ap-h c-spark">
        <span className="ap-hl">{t("近 30 天")}</span>
        {sinceLabel && <span className="ap-hl-sub">{sinceLabel}</span>}
      </div>
      <div role="columnheader" className="ap-h c-latest">
        <span className="ap-hl">
          {t("最近画面")}
          <span className="ap-hl-wt"> · {t("窗口标题")}</span>
        </span>
      </div>
      <div role="columnheader" className="ap-h c-act">
        <span className="ap-sr">{t("操作")}</span>
      </div>
    </div>
  );

  let body: ReactNode;
  if (!model) {
    body = Array.from({ length: 8 }, (_, i) => <SkeletonRow key={i} />);
  } else if (rows.length === 0) {
    body = (
      <div role="row" className="ap-tr ap-nomatch">
        <div role="cell" className="ap-nomatch-c">
          {tf("没有匹配「{q}」的应用", { q: query.trim() })}
          <button type="button" className="link-quiet" onClick={() => onQuery("")}>
            {t("清除")}
          </button>
        </div>
      </div>
    );
  } else {
    body = rows.map((r) => {
      const builtin = r.appId !== "" && isBuiltinExcluded(r.appId);
      const latest = r.latest;
      const concealed =
        !!latest && ((protection.privacyMode && isPrivateFrame(latest)) || (protection.nsfwProtection && isNsfwFrame(latest)));
      return (
        <AppRow
          key={r.appId || "\u0000unknown"}
          row={r}
          icon={r.appId ? icons[r.appId] : undefined}
          globalMax={model.globalMax}
          days={model.days}
          spark={spark}
          now={now}
          lang={lang}
          customised={!!customised[r.appId]?.useCustom}
          excluded={builtin || excluded.has(r.appId)}
          builtin={builtin}
          systemLogin={r.appId !== "" && isSystemLogin(r.appId)}
          concealed={concealed}
          confirming={confirmDeleteApp === r.appId}
          deleting={deletingApp === r.appId}
          updating={updatingCaptureApp === r.appId}
          anyUpdating={updatingCaptureApp !== null}
          anyDeleting={deletingApp !== null}
          isActive={effectiveActive === r.appId}
          previewing={preview?.appId === r.appId}
          menuOpen={menu?.appId === r.appId}
          onMenu={toggleMenu}
          onOpen={onOpen}
          onOpenPanel={openPanel}
          onToggleCapture={onToggleCapture}
          onAskDelete={onAskDelete}
          onCancelDelete={cancelDelete}
          onDelete={requestDelete}
          onOpenLatest={openLatest}
          onThumbEnter={showPreview}
          onThumbLeave={hidePreview}
          onFocusRow={onFocusRow}
        />
      );
    });
  }

  const previewRow = preview ? model?.rows.find((r) => r.appId === preview.appId) : undefined;

  return (
    <div className="ap-page ap-list-page" ref={pageRef}>
      <div className="ap-lh">
        <h1 className="st-title ap-title">{t("应用")}</h1>
        <span className="hm-sub ap-sum">{summary}</span>
        <span className="ap-flex" />
        <label className="ap-filter">
          <Search size={14} aria-hidden />
          <input
            type="text"
            value={query}
            placeholder={t("筛选应用")}
            aria-label={t("筛选应用")}
            spellCheck={false}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                onQuery("");
              }
            }}
          />
        </label>
      </div>

      {actionError && (
        <div className="st-error ap-action-error" role="status">
          {actionError}
        </div>
      )}

      {loadFailed && !data ? (
        <div className="st-error ap-load-error" role="alert">
          {t("加载失败")}
          <button type="button" className="link-quiet" onClick={onRetry}>
            {t("重试")}
          </button>
        </div>
      ) : data && data.apps.length === 0 ? (
        <div className="hm-empty">
          <p style={{ fontWeight: 500 }}>{t("还没有任何记录")}</p>
        </div>
      ) : (
        <>
          <div
            role="table"
            aria-label={t("应用")}
            aria-busy={!model || undefined}
            className={`ap-table${basic ? " ap-basic" : ""}`}
            style={{ "--ap-nw": `${numCh}ch` } as CSSProperties}
            ref={tableRef}
          >
            {header}
            <div role="rowgroup" className="ap-tb" onKeyDown={onBodyKeyDown}>
              {body}
            </div>
          </div>
          <p className="ap-foot">
            {basic ? (
              <span className="ap-foot-note">{t("近 30 天趋势与最近画面暂不可用：重启 ScreenMemo 后显示。")}</span>
            ) : (
              <span className="ap-foot-spark">{t("近 30 天：每格一天，全表同一刻度（对数），珊瑚色 = 今天。")}</span>
            )}
            <span>{t("↑↓ 移动 · Enter 打开 · Delete 删除截图 · Esc 取消")}</span>
          </p>
        </>
      )}

      {menu &&
        menuRow &&
        createPortal(
          <RowMenu
            pos={menu}
            row={menuRow}
            builtin={isBuiltinExcluded(menuRow.appId)}
            userExcluded={!isBuiltinExcluded(menuRow.appId) && excluded.has(menuRow.appId)}
            anyUpdating={updatingCaptureApp !== null}
            anyDeleting={deletingApp !== null}
            onClose={closeMenu}
            onToggleCapture={(id) => {
              closeMenu(true);
              onToggleCapture(id);
            }}
            onOpenPanel={(id) => {
              closeMenu(false);
              openPanel(id);
            }}
            onAskDelete={(id) => {
              closeMenu(false);
              onAskDelete(id);
            }}
          />,
          document.body,
        )}

      {preview &&
        previewRow?.latest &&
        createPortal(
          <PreviewPop
            frame={previewRow.latest}
            name={previewRow.name}
            concealed={
              (protection.privacyMode && isPrivateFrame(previewRow.latest)) ||
              (protection.nsfwProtection && isNsfwFrame(previewRow.latest))
            }
            now={now}
            pos={preview}
          />,
          document.body,
        )}
    </div>
  );
}

/* ---------------- 表头排序按钮 ---------------- */

function SortHead({
  cls,
  k,
  sort,
  onSort,
  title,
  children,
}: {
  cls: string;
  k: SortKey;
  sort: SortState;
  onSort: (s: SortState) => void;
  title?: string;
  children: ReactNode;
}) {
  const on = sort.key === k;
  return (
    <div
      role="columnheader"
      className={`ap-h ${cls}`}
      aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}
    >
      <button type="button" className={`ap-sort${on ? " on" : ""}`} title={title} onClick={() => onSort(nextSort(sort, k))}>
        {children}
        {on && (sort.desc ? <ArrowDown size={12} aria-hidden /> : <ArrowUp size={12} aria-hidden />)}
      </button>
    </div>
  );
}

/* ---------------- 一行 ---------------- */

type AppRowProps = {
  row: AppRowModel;
  icon: string | undefined;
  globalMax: number;
  days: string[];
  spark: SparkGeometry;
  now: number;
  lang: string;
  customised: boolean;
  /** 已取消截屏（用户规则或系统默认排除） */
  excluded: boolean;
  builtin: boolean;
  systemLogin: boolean;
  /** 隐私模式 / NSFW 保护遮住了这一帧：窗口标题同样不显示 */
  concealed: boolean;
  confirming: boolean;
  deleting: boolean;
  updating: boolean;
  anyUpdating: boolean;
  anyDeleting: boolean;
  isActive: boolean;
  previewing: boolean;
  /** 这一行的 ⋯ 菜单开着（菜单 portal 在外面，焦点不在行内时也要保持 ⋯ 可见） */
  menuOpen: boolean;
  onMenu: (appId: string, trigger: HTMLElement) => void;
  onOpen: (appId: string) => void;
  onOpenPanel: (appId: string) => void;
  onToggleCapture: (appId: string) => void;
  onAskDelete: (appId: string | null) => void;
  onCancelDelete: (appId: string) => void;
  onDelete: (appId: string) => void;
  onOpenLatest: (appId: string) => void;
  onThumbEnter: (appId: string, el: HTMLElement) => void;
  onThumbLeave: () => void;
  onFocusRow: (appId: string) => void;
};

const AppRow = memo(function AppRow({
  row,
  icon,
  globalMax,
  days,
  spark,
  now,
  customised,
  excluded,
  builtin,
  systemLogin,
  concealed,
  confirming,
  deleting,
  updating,
  anyUpdating,
  anyDeleting,
  isActive,
  previewing,
  menuOpen,
  onMenu,
  onOpen,
  onOpenPanel,
  onToggleCapture,
  onAskDelete,
  onCancelDelete,
  onDelete,
  onOpenLatest,
  onThumbEnter,
  onThumbLeave,
  onFocusRow,
}: AppRowProps) {
  const { appId, name } = row;
  const known = appId !== "";
  /** 浏览器：删除全部截图时连它的网页记录一起删 */
  const isBrowser = browserFamily(appId) !== null;
  const live = now - row.lastCapturedAt < LIVE_MS;
  const [thumbBroken, setThumbBroken] = useState(false);
  const latestId = row.latest?.id;
  useEffect(() => setThumbBroken(false), [latestId]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);
  // 删除失败、确认条还在：删除中按钮被禁用时焦点掉到了 body，放回「取消」（用户已把焦点挪到别处就不动）
  const wasDeleting = useRef(false);
  useEffect(() => {
    if (confirming && !deleting && wasDeleting.current) {
      const ae = document.activeElement;
      if (!ae || ae === document.body) cancelRef.current?.focus();
    }
    wasDeleting.current = deleting;
  }, [confirming, deleting]);

  const userExcluded = excluded && !builtin;
  const tags: { cls: string; icon: ReactNode; text: string; title: string }[] = [];
  if (customised) tags.push({ cls: "accent", icon: <SlidersHorizontal size={12} aria-hidden />, text: t("已自定义"), title: t("已自定义") });
  // 系统默认排除（登录窗口）用锁，用户自己取消截屏用划掉的眼睛：收成只剩图标时也分得清
  if (systemLogin)
    tags.push({
      cls: "",
      icon: <Lock size={12} aria-hidden />,
      text: t("已排除"),
      title: t("系统登录窗口已默认排除；这里保留的是此前的历史记录"),
    });
  else if (excluded) tags.push({ cls: "", icon: <EyeOff size={12} aria-hidden />, text: t("已取消截屏"), title: t("已取消截屏") });

  const tooltipParts: string[] = [];
  if (row.firstCapturedAt != null) tooltipParts.push(tf("首次 {date}", { date: fmtDateTime(row.firstCapturedAt).split(" ")[0] }));
  tooltipParts.push(tf("最近 {time}", { time: fmtDateTime(row.lastCapturedAt) }));
  if (row.activeDays != null) tooltipParts.push(tf("活跃 {n} 天", { n: row.activeDays }));
  tooltipParts.push(tf("{n} 帧", { n: row.count.toLocaleString() }), fmtSize(row.totalSize));
  const tooltip = `${known ? tf("{name}（{appId}）", { name, appId }) : name}\n${tooltipParts.join(" · ")}${
    tags.length ? `\n${tags.map((x) => x.text).join(" · ")}` : ""
  }`;

  const onRowClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!known || confirming) return;
    if ((e.target as Element).closest("button, a, input, .ap-confirm")) return;
    onOpen(appId);
  };

  const latest = row.latest;
  const hasThumb = !!latest && !thumbBroken;
  const wtitle = latest?.windowTitle?.trim();

  const cls = [
    "ap-tr",
    known ? "" : "unknown",
    excluded ? "excluded" : "",
    confirming ? "confirming" : "",
    menuOpen ? "menu-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div role="row" className={cls} data-app={appId} onClick={onRowClick}>
      <div role="cell" className="ap-c c-app">
        <span className={`hm-appicon ap-icon${icon ? " has-img" : ""}`} aria-hidden>
          {icon ? <img src={`data:image/png;base64,${icon}`} alt="" /> : known ? name.charAt(0).toUpperCase() : "?"}
        </span>
        <button
          type="button"
          className={`ap-open${known ? "" : " unknown"}`}
          tabIndex={isActive ? 0 : -1}
          aria-disabled={known ? undefined : true}
          title={tooltip}
          onFocus={() => onFocusRow(appId)}
          onClick={() => {
            if (known && !confirming) onOpen(appId);
          }}
        >
          <span className="ap-name">{name}</span>
        </button>
        {tags.map((tag) => (
          <span key={tag.text} className={`ap-tag${tag.cls ? ` ${tag.cls}` : ""}`} title={tag.title}>
            {tag.icon}
            <span className="ap-tag-t">{tag.text}</span>
          </span>
        ))}
      </div>

      <div role="cell" className="ap-c c-frames">
        <span className="ap-n">{row.count.toLocaleString()}</span>
        <span className="ap-bar" aria-hidden>
          <i style={{ width: `${row.barPct}%` }} />
        </span>
        <span className="ap-pct">{fmtPct(row.share)}</span>
      </div>

      <div role="cell" className="ap-c num c-size">
        {fmtSize(row.totalSize)}
      </div>

      <div role="cell" className="ap-c num c-avg">
        {fmtSize(row.avg)}
      </div>

      <div role="cell" className="ap-c c-last" title={fmtDateTime(row.lastCapturedAt)}>
        {live && <i className="ap-live" role="img" aria-label={t("正在截屏")} title={t("正在截屏")} />}
        <span className="ap-ellip">{fmtLast(row.lastCapturedAt, now, fmt)}</span>
      </div>

      <div
        role="cell"
        className="ap-c c-first"
        title={row.firstCapturedAt != null ? fmtDateTime(row.firstCapturedAt) : undefined}
      >
        {row.firstCapturedAt != null ? fmtFirst(row.firstCapturedAt, now, fmt) : <span className="ap-dash">—</span>}
      </div>

      <div role="cell" className="ap-c num c-days">
        {row.activeDays != null ? tf("{n} 天", { n: row.activeDays }) : <span className="ap-dash">—</span>}
      </div>

      <div role="cell" className="ap-c c-spark">
        {row.trend ? <Spark trend={row.trend} globalMax={globalMax} days={days} geo={spark} /> : <span className="ap-dash">—</span>}
      </div>

      <div role="cell" className="ap-c c-latest">
        {hasThumb ? (
          <button
            type="button"
            className={`ap-thumb${previewing ? " is-preview" : ""}`}
            tabIndex={-1}
            aria-label={t("查看最近一帧")}
            onClick={(e) => {
              e.stopPropagation();
              onOpenLatest(appId);
            }}
            onPointerEnter={(e) => onThumbEnter(appId, e.currentTarget)}
            onPointerLeave={onThumbLeave}
          >
            <FrameThumbnail frame={latest} maxDim={480} onError={() => setThumbBroken(true)} />
          </button>
        ) : (
          <span className="ap-thumb empty" aria-hidden>
            <ImageOff size={14} />
          </span>
        )}
        <span className={`ap-wtitle${wtitle && !concealed ? "" : " none"}`}>
          {!latest ? <span className="ap-dash">—</span> : concealed ? "" : wtitle || t("无窗口标题")}
        </span>
      </div>

      <div role="cell" className="ap-c c-act">
        {known && !confirming && (
          <>
            <span className="ap-chev" aria-hidden>
              <ChevronRight size={16} />
            </span>
            <span className="ap-acts">
              <button
                type="button"
                className="ap-ib"
                disabled={!builtin && anyUpdating}
                aria-disabled={builtin || undefined}
                aria-busy={updating || undefined}
                title={
                  builtin
                    ? t("该应用由系统规则默认排除")
                    : userExcluded
                      ? t("恢复截屏")
                      : t("取消截屏（之后不再记录这个应用）")
                }
                aria-label={builtin ? t("该应用由系统规则默认排除") : userExcluded ? t("恢复截屏") : t("取消截屏（之后不再记录这个应用）")}
                onClick={() => {
                  if (!builtin) onToggleCapture(appId);
                }}
              >
                {userExcluded ? <Eye size={16} strokeWidth={1.75} aria-hidden /> : <EyeOff size={16} strokeWidth={1.75} aria-hidden />}
              </button>
              <button
                type="button"
                className="ap-ib"
                title={t("截图设置")}
                aria-label={t("截图设置")}
                onClick={() => onOpenPanel(appId)}
              >
                <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden />
              </button>
              <button
                type="button"
                className="ap-ib danger"
                disabled={anyDeleting}
                title={t("删除这个应用的全部截图")}
                aria-label={t("删除这个应用的全部截图")}
                onClick={() => onAskDelete(appId)}
              >
                <Trash2 size={16} strokeWidth={1.75} aria-hidden />
              </button>
            </span>
            <button
              type="button"
              className="ap-ib ap-more"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? "ap-row-menu" : undefined}
              aria-label={t("更多操作")}
              title={t("更多操作")}
              onClick={(e) => onMenu(appId, e.currentTarget)}
            >
              <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </>
        )}
        {confirming && (
          <div className="ap-confirm" role="group" aria-label={t("删除确认")}>
            {/* 浏览器应用：delete_app_frames 连这个浏览器的网页记录一起删（desktop/data/media.ts），确认里要说出来。
                一行放不下时会省略号截断：完整的话放进 title */}
            <span
              className="ap-confirm-t"
              title={
                isBrowser
                  ? tf("删除「{name}」的全部 {n} 张截图（{size}）和它的全部网页记录？不可恢复", {
                      name,
                      n: row.count.toLocaleString(),
                      size: fmtSize(row.totalSize),
                    })
                  : undefined
              }
            >
              <span className="ap-confirm-long">
                {rich(
                  isBrowser
                    ? "删除「{name}」的全部 {n} 张截图（{size}）和它的全部网页记录？不可恢复"
                    : "删除「{name}」的全部 {n} 张截图（{size}）？不可恢复",
                  {
                    name,
                    n: <b>{row.count.toLocaleString()}</b>,
                    size: <b>{fmtSize(row.totalSize)}</b>,
                  },
                )}
              </span>
              <span className="ap-confirm-short">
                {rich(isBrowser ? "删除 {n} 帧（{size}）和网页记录？" : "删除 {n} 帧（{size}）？", {
                  n: <b>{row.count.toLocaleString()}</b>,
                  size: <b>{fmtSize(row.totalSize)}</b>,
                })}
              </span>
            </span>
            <button
              ref={cancelRef}
              type="button"
              className="ap-btn"
              disabled={deleting}
              onClick={() => onCancelDelete(appId)}
            >
              {t("取消")}
            </button>
            <button type="button" className="ap-btn danger" disabled={deleting} onClick={() => onDelete(appId)}>
              {deleting ? t("删除中…") : t("确认删除")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

/* ---------------- 近 30 天：一行一个 SVG ---------------- */

// 坐标单位是设备像素（geo 按设备像素比算好：每天整数个像素、柱宽与间隔也是整数），SVG 的 CSS 尺寸 = 设备像素 / dpr，
// 一个单位正好落在一个设备像素上；crispEdges 下任何小数起点都画成等宽柱
const Spark = memo(function Spark({
  trend,
  globalMax,
  days,
  geo,
}: {
  trend: number[];
  globalMax: number;
  days: string[];
  geo: SparkGeometry;
}) {
  const total = trend.reduce((a, n) => a + n, 0);
  const active = trend.reduce((a, n) => a + (n > 0 ? 1 : 0), 0);
  const { pitch, bar, gap, width, height } = geo;
  const unit = height / 20;
  return (
    <svg
      className="ap-spark"
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: geo.cssWidth, height: geo.cssHeight }}
      preserveAspectRatio="none"
      shapeRendering="crispEdges"
      role="img"
      aria-label={tf("近 30 天 {d} 天有记录，共 {n} 帧", { d: active, n: total.toLocaleString() })}
    >
      {trend.map((n, i) => {
        const h = Math.max(gap, Math.round(sparkHeight(n, globalMax) * unit));
        const label = `${fmtDayKey(days[i], fmt)} · ${tf("{n} 帧", { n: n.toLocaleString() })}`;
        return (
          <g key={i}>
            <title>{label}</title>
            <rect className="hit" x={i * pitch} y={0} width={pitch} height={height} />
            {n > 0 ? (
              <rect className={i === TREND_DAYS - 1 ? "t" : "on"} x={i * pitch} y={height - h} width={bar} height={h} />
            ) : (
              <rect className="z" x={i * pitch} y={height - gap} width={bar} height={gap} />
            )}
          </g>
        );
      })}
    </svg>
  );
});

/* ---------------- ⋯ 操作菜单 ---------------- */

function RowMenu({
  pos,
  row,
  builtin,
  userExcluded,
  anyUpdating,
  anyDeleting,
  onClose,
  onToggleCapture,
  onOpenPanel,
  onAskDelete,
}: {
  pos: MenuPos;
  row: AppRowModel;
  builtin: boolean;
  userExcluded: boolean;
  anyUpdating: boolean;
  anyDeleting: boolean;
  onClose: (restoreFocus: boolean) => void;
  onToggleCapture: (appId: string) => void;
  onOpenPanel: (appId: string) => void;
  onAskDelete: (appId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // 打开即聚焦第一项（菜单按钮的通行做法；鼠标打开也一样，方向键可以直接接着用）
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [pos.appId]);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    switch (e.key) {
      case "ArrowDown": items[(i + 1) % items.length]?.focus(); break;
      case "ArrowUp": items[(i - 1 + items.length) % items.length]?.focus(); break;
      case "Home": items[0]?.focus(); break;
      case "End": items[items.length - 1]?.focus(); break;
      case "Escape":
      case "Tab":
        onClose(true);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const appId = row.appId;
  const captureDisabled = builtin || anyUpdating;
  const style: CSSProperties = pos.up ? { bottom: pos.y, left: pos.left, width: MENU_W } : { top: pos.y, left: pos.left, width: MENU_W };
  return (
    <div
      ref={ref}
      id="ap-row-menu"
      className="ap-menu"
      role="menu"
      aria-label={tf("{name} 的操作", { name: row.name })}
      style={style}
      onKeyDown={onKeyDown}
    >
      <div className="ap-menu-in">
        <button
          type="button"
          role="menuitem"
          className="ap-mi"
          aria-disabled={captureDisabled || undefined}
          title={builtin ? t("该应用由系统规则默认排除") : userExcluded ? undefined : t("取消截屏（之后不再记录这个应用）")}
          onClick={() => {
            if (!captureDisabled) onToggleCapture(appId);
          }}
        >
          {userExcluded ? <Eye size={16} strokeWidth={1.75} aria-hidden /> : <EyeOff size={16} strokeWidth={1.75} aria-hidden />}
          <span>{builtin ? t("系统已排除") : userExcluded ? t("恢复截屏") : t("取消截屏")}</span>
        </button>
        <button type="button" role="menuitem" className="ap-mi" onClick={() => onOpenPanel(appId)}>
          <SlidersHorizontal size={16} strokeWidth={1.75} aria-hidden />
          <span>{t("截图设置")}</span>
        </button>
        <div className="ap-msep" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="ap-mi danger"
          aria-disabled={anyDeleting || undefined}
          onClick={() => {
            if (!anyDeleting) onAskDelete(appId);
          }}
        >
          <Trash2 size={16} strokeWidth={1.75} aria-hidden />
          <span>{t("删除全部截图…")}</span>
        </button>
      </div>
    </div>
  );
}

/* ---------------- 骨架行 ---------------- */

function SkeletonRow() {
  return (
    <div role="row" className="ap-tr sk" aria-hidden>
      <div className="ap-c c-app">
        <i className="ap-sk sq" />
        <i className="ap-sk" style={{ width: 120 }} />
      </div>
      <div className="ap-c c-frames">
        <i className="ap-sk" style={{ width: 28, justifySelf: "end" }} />
        <i className="ap-sk" style={{ width: "70%" }} />
      </div>
      <div className="ap-c num c-size">
        <i className="ap-sk" style={{ width: 48 }} />
      </div>
      <div className="ap-c num c-avg">
        <i className="ap-sk" style={{ width: 40 }} />
      </div>
      <div className="ap-c c-last">
        <i className="ap-sk" style={{ width: 56 }} />
      </div>
      <div className="ap-c c-first">
        <i className="ap-sk" style={{ width: 48 }} />
      </div>
      <div className="ap-c num c-days">
        <i className="ap-sk" style={{ width: 24 }} />
      </div>
      <div className="ap-c c-spark">
        <i className="ap-sk" style={{ width: "100%" }} />
      </div>
      <div className="ap-c c-latest">
        <i className="ap-sk thumb" />
      </div>
      <div className="ap-c c-act" />
    </div>
  );
}

/* ---------------- 悬停预览 ---------------- */

function PreviewPop({
  frame,
  name,
  concealed,
  now,
  pos,
}: {
  frame: FrameRow;
  name: string;
  concealed: boolean;
  now: number;
  pos: Preview;
}) {
  const title = concealed ? name : frame.windowTitle?.trim() || t("无窗口标题");
  const time =
    frame.capturedAt >= startOfLocalDay(now)
      ? fmtClock(frame.capturedAt, true)
      : `${fmtDate(frame.capturedAt, now, fmt)} ${fmtClock(frame.capturedAt, true)}`;
  return (
    <div className="ap-pop" style={{ top: pos.top, left: pos.left, width: pos.width }} aria-hidden>
      <div className="ap-pop-frame">
        <FrameThumbnail frame={frame} maxDim={480} />
      </div>
      <div className="ap-pop-meta">
        <div className={`ap-pop-title${concealed || !frame.windowTitle?.trim() ? " none" : ""}`}>{title}</div>
        <div className="ap-pop-sub">{tf("最近一帧 · {time} · 点击查看", { time })}</div>
      </div>
    </div>
  );
}
