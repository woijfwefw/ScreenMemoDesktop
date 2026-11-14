/**
 * 应用页：两级结构——
 * 第一级：应用表格（apps/AppsTable.tsx：一行一个应用，帧数占比、占用、最近 / 首次、活跃天数、
 *         近 30 天趋势、最近画面；表头排序、筛选、行内取消截屏 / 截图设置 / 删除）；
 * 第二级：单应用详情（apps/AppDetail.tsx：使用概览、使用节律、常用窗口、相关动态、按天分组的截图）
 * + 截图设置面板（use_custom 总闸：关闭时下方设置半透明不可点，能看到全局默认长什么样）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../platform";
import type { AppOverview, FrameRow } from "../types";
import { t, tf } from "../i18n";
import { AppsTable } from "./apps/AppsTable";
import { AppDetail, type AppSettings } from "./apps/AppDetail";
import {
  DEFAULT_SORT,
  overviewSignature,
  parseSort,
  trendSinceMs,
  type OverviewData,
  type SortState,
} from "./apps/model";
import "./apps.css";

type AppStat = { appId: string; count: number; totalSize: number; lastCapturedAt: number };
export type { AppSettings };

const SORT_STORAGE_KEY = "sm_apps_sort";
const readSort = (): SortState => {
  try {
    return parseSort(localStorage.getItem(SORT_STORAGE_KEY));
  } catch {
    return DEFAULT_SORT;
  }
};

const BUILTIN_EXCLUDED_APP_IDS = new Set([
  "screenmemo-app",
  "com.fqyw.screenmemo.desktop",
  "screenmemodesktop",
  "loginwindow",
  "com.apple.loginwindow",
]);

const isBuiltinExcludedApp = (id: string) => BUILTIN_EXCLUDED_APP_IDS.has(id.toLowerCase());
const isSystemLoginApp = (id: string) =>
  id.toLowerCase() === "loginwindow" || id.toLowerCase() === "com.apple.loginwindow";

/* ---------------- 页面入口 ---------------- */

export default function Apps({
  appName,
  icons,
  requestIcons,
  onOpenFrame,
  onOpenDynamics,
  onOpenSettings,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  /** list = 那一天已加载的帧（查看器里 ← → 在其中切换） */
  onOpenFrame: (f: FrameRow, list?: FrameRow[]) => void;
  /** 详情页的「相关动态」：到动态页那一天并定位到这一段 */
  onOpenDynamics?: (day: string, segmentId: number) => void;
  /** 详情页「连接浏览器扩展 →」：切到设置页（分类由 AppDetail 先选好）；没有就不显示那条提示 */
  onOpenSettings?: () => void;
}) {
  // 列表数据放在页面这一级：进详情再返回时表格同步渲染出来（不闪骨架），滚动位置才能还原
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [settingsMap, setSettingsMap] = useState<Record<string, AppSettings>>({});
  const [sort, setSort] = useState<SortState>(readSort);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [updatingCaptureApp, setUpdatingCaptureApp] = useState<string | null>(null);
  const [confirmDeleteApp, setConfirmDeleteApp] = useState<string | null>(null);
  const [deletingApp, setDeletingApp] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // 没解析出名字的应用，App.tsx 的兜底 id.split(".").pop() 会把所有 exe 都叫成「exe」：这里退回去掉扩展名的 id
  const displayName = useCallback(
    (id: string | null) => {
      if (!id) return t("未知应用");
      const name = appName(id);
      return name.toLowerCase() === "exe" && /\.exe$/i.test(id) ? id.replace(/\.exe$/i, "") : name;
    },
    [appName],
  );
  const nameOf = useCallback((id: string) => displayName(id || null), [displayName]);

  // app_overview 一次往返：统计 + 近 30 天 + 最近一帧；失败（比如还没重启的旧桌面进程不认识这个命令）退回 app_stats。
  // 30 秒一次的轮询：签名（model.overviewSignature）没变就不 setState，整表不重渲染；
  // 事件触发的重拉（进页面、清理 / 导入 / 历史维护 / 删除之后）一律采用新数据（force）。
  const sigRef = useRef<string | null>(null);
  const loadSeq = useRef(0);
  const loadOverview = useCallback(async (force: boolean) => {
    const seq = ++loadSeq.current;
    let next: OverviewData;
    try {
      next = await invoke<AppOverview>("app_overview", { sinceMs: trendSinceMs(Date.now()) });
    } catch {
      try {
        const stats = await invoke<AppStat[]>("app_stats");
        next = { apps: stats.map((s) => ({ ...s, firstCapturedAt: null, activeDays: null })), daily: null, latest: null };
      } catch {
        if (seq === loadSeq.current) setLoadFailed(true);
        return;
      }
    }
    if (seq !== loadSeq.current) return;
    setLoadFailed(false);
    const sig = overviewSignature(next);
    if (!force && sig === sigRef.current) return;
    sigRef.current = sig;
    setOverview(next);
  }, []);
  const refreshOverview = useCallback(() => void loadOverview(false), [loadOverview]);

  const reloadStats = useCallback(() => {
    void loadOverview(true);
    invoke<Record<string, AppSettings>>("list_app_settings").then(setSettingsMap).catch(() => {});
    invoke<string[]>("load_capture_rules")
      .then((list) => setExcluded(new Set(list)))
      .catch(() => {});
  }, [loadOverview]);
  useEffect(reloadStats, [reloadStats]);
  // 清理 / 导入 / 历史维护 / 这里删除之后：重新拉
  useEffect(() => {
    window.addEventListener("sm-storage-updated", reloadStats);
    return () => window.removeEventListener("sm-storage-updated", reloadStats);
  }, [reloadStats]);

  const changeSort = useCallback((next: SortState) => {
    setSort(next);
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* 存不下就只在本次会话里生效 */
    }
  }, []);

  const toggleCapture = async (appId: string) => {
    if (!appId || isBuiltinExcludedApp(appId) || updatingCaptureApp) return;
    const wasExcluded = excluded.has(appId);
    const next = new Set(excluded);
    wasExcluded ? next.delete(appId) : next.add(appId);
    setExcluded(next);
    setUpdatingCaptureApp(appId);
    setActionError(null);
    try {
      await invoke("save_capture_rules", { excluded: [...next] });
    } catch (error) {
      setExcluded((current) => {
        const rollback = new Set(current);
        wasExcluded ? rollback.add(appId) : rollback.delete(appId);
        return rollback;
      });
      setActionError(tf("截屏范围更新失败：{e}", { e: String(error) }));
    } finally {
      setUpdatingCaptureApp(null);
    }
  };

  // 删掉一个应用的全部截图之后（列表行内删除与详情页「删除全部」共用）：先从表里拿掉这一行，
  // 再发 sm-storage-updated —— 侧栏计数、缩略图缓存和本页数据（本页的监听会强制重拉 app_overview）都靠它刷新
  const afterAppDeleted = useCallback((appId: string) => {
    sigRef.current = null;
    setOverview((current) => current && { ...current, apps: current.apps.filter((item) => item.appId !== appId) });
    setConfirmDeleteApp(null);
    window.dispatchEvent(new Event("sm-storage-updated"));
  }, []);

  /** 成功返回 true；失败显示错误条并返回 false（表格据此取消「删除后把焦点移到下一行」） */
  const deleteScreenshots = async (appId: string): Promise<boolean> => {
    if (!appId || deletingApp) return false;
    setDeletingApp(appId);
    setActionError(null);
    try {
      await invoke<number>("delete_app_frames", { appId });
      afterAppDeleted(appId);
      return true;
    } catch (error) {
      setActionError(tf("截图删除失败：{e}", { e: String(error) }));
      return false;
    } finally {
      setDeletingApp(null);
    }
  };

  const askDelete = useCallback((appId: string | null) => {
    setActionError(null);
    setConfirmDeleteApp(appId);
  }, []);

  // 进详情前记下画布滚动位置与那一行；返回时还原并把焦点放回去。
  // 「截图设置」按钮进详情时直接展开设置面板
  const listScroll = useRef(0);
  const returnFocus = useRef<string | null>(null);
  const [openPanel, setOpenPanel] = useState(false);
  const openApp = useCallback((appId: string, opts?: { panel?: boolean }) => {
    if (!appId) return;
    listScroll.current = canvasEl()?.scrollTop ?? 0;
    returnFocus.current = appId;
    setOpenPanel(!!opts?.panel);
    setConfirmDeleteApp(null);
    setSelected(appId);
  }, []);
  const firstRender = useRef(true);
  useLayoutEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const canvas = canvasEl();
    if (!canvas) return;
    if (selected) canvas.scrollTop = 0;
    else {
      canvas.scrollTop = listScroll.current;
      returnFocus.current = null;
    }
  }, [selected]);

  // 全部应用的帧数与占用：详情页算「占全部记录」
  const totals = useMemo(
    () =>
      overview
        ? overview.apps.reduce((s, a) => ({ frames: s.frames + a.count, bytes: s.bytes + a.totalSize }), { frames: 0, bytes: 0 })
        : null,
    [overview],
  );

  if (selected) {
    return (
      <AppDetail
        key={selected}
        appId={selected}
        stat={overview?.apps.find((s) => s.appId === selected)}
        totals={totals}
        settings={settingsMap[selected] ?? { useCustom: false }}
        excluded={excluded.has(selected)}
        systemLogin={isSystemLoginApp(selected)}
        initialPanel={openPanel}
        displayName={displayName}
        appName={appName}
        icons={icons}
        onSettingsChange={(s) => setSettingsMap((m) => ({ ...m, [selected]: s }))}
        onBack={() => setSelected(null)}
        onDeleted={() => {
          // 这一行已经没了：返回列表时不再去聚焦它
          returnFocus.current = null;
          setSelected(null);
          afterAppDeleted(selected);
        }}
        onOpenFrame={onOpenFrame}
        onOpenDynamics={onOpenDynamics}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  return (
    <AppsTable
      data={overview}
      loadFailed={loadFailed}
      onRetry={reloadStats}
      nameOf={nameOf}
      icons={icons}
      requestIcons={requestIcons}
      customised={settingsMap}
      excluded={excluded}
      isBuiltinExcluded={isBuiltinExcludedApp}
      isSystemLogin={isSystemLoginApp}
      updatingCaptureApp={updatingCaptureApp}
      confirmDeleteApp={confirmDeleteApp}
      deletingApp={deletingApp}
      actionError={actionError}
      query={query}
      onQuery={setQuery}
      sort={sort}
      onSort={changeSort}
      initialFocusId={returnFocus.current}
      onOpen={openApp}
      onToggleCapture={(appId) => void toggleCapture(appId)}
      onAskDelete={askDelete}
      onDelete={deleteScreenshots}
      onOpenFrame={onOpenFrame}
      onRefresh={refreshOverview}
    />
  );
}

/** 应用页所在的滚动画布（同一时刻只有一个页面的 main.hm-canvas） */
const canvasEl = () => document.querySelector<HTMLElement>("main.hm-canvas");
