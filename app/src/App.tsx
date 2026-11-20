import { Suspense, lazy, startTransition, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { invoke } from "./platform";
import Onboarding from "./onboarding/Onboarding";

/* 按需加载的页面（加载逻辑见下方「按需加载的页面」）。这张表有意写在 import 中间、紧跟 Onboarding：
   构建时 vite.config.ts 的 keepCssOrder 把动态 import() 当作写在同一位置的静态 import 来排样式顺序，
   这里的位置和先后（AI 页在前：拆分前它经由设置页最先被引入）让合成的样式表和拆分前逐字节相同。
   改动它的位置或先后会改变样式的层叠顺序：构建会对照 app/css-order.json 报错，确认界面无误后要同步更新那份期望顺序。 */
const pageLoaders = {
  ai: () => import("./pages/Ai"),
  settings: () => import("./pages/Settings"),
  favorites: () => import("./pages/Favorites"),
  apps: () => import("./pages/Apps"),
  dynamics: () => import("./pages/Dynamics"),
  storage: () => import("./pages/storage/StoragePage"),
} satisfies Partial<Record<Page, () => Promise<{ default: ComponentType<never> }>>>;
import type { EngineStatus, EngineSettings } from "./pages/Settings";
import type { AppInfo, FrameRow, HomeStats } from "./types";
import { getDynamicsRuntime, subscribeDynamicsRuntime } from "./ai/dynamicsRuntime";
import { openSettingsSection } from "./settings/model";
import { initTheme } from "./theme";
import { initMediaProtection } from "./mediaPrivacy";
import { initPrivacy } from "./privacy";
// 隐私遮挡的样式：全部规则挂在 :root[data-privacy="on"] 下，不靠层叠顺序取胜，放在这里和开关一起加载
import "./privacy.css";
import type { Page } from "./shell/types";
import Sidebar from "./shell/Sidebar";
import LoginItemSync from "./shell/LoginItemSync";
import { PageLoadBoundary, PageLoadError } from "./shell/PageLoadBoundary";
import Titlebar, { type ShellMenu } from "./shell/Titlebar";
import TimelinePage from "./timeline/TimelinePage";
import Viewer from "./timeline/Viewer";
import { useDaySegments } from "./timeline/useDaySegments";
import { markIconMissing, setIconRequester, useAppPalette } from "./timeline/appColor";
import { rankApps } from "./timeline/bins";
import { AiTitlebarSlot, type AskAiContext } from "./pages/ai/index";
import { liveDayCount, startVisiblePolling, syncOcrText, watchDayOcr } from "./refreshPolicy";

initTheme();
initMediaProtection();
// React 首次渲染前挂好 <html data-privacy>：开着遮挡重启，第一帧就是糊的
initPrivacy();

const ONBOARD_KEY = "sm_onboarded";

/* ---------------- 按需加载的页面 ----------------
   首页是时间线（连同查看器、侧栏、标题栏）静态打进主包；其余页面各自一块，第一次进入时才加载：
   AI 页带着 assistant-ui / shiki / katex / markdown，动态页和设置页带着 AI SDK 与各家提供商，
   不访问就不进渲染进程的内存，冷启动也少解析一大块。
   同一个页面只建一次加载 promise：idle 预取、切页前的等待、React.lazy 共用它。 */
type LazyPage = keyof typeof pageLoaders;
const pageLoads = new Map<LazyPage, Promise<unknown>>();
const isLazyPage = (p: string): p is LazyPage => Object.prototype.hasOwnProperty.call(pageLoaders, p);

/** 读一次 AI 设置（共享 store 顺带做一次幂等迁移，旧版「归纳借用对话模型」写成显式值）。
 *  这个 store 连着 AI SDK 和各家提供商，不放在启动路径上：主界面空闲后、进 AI / 设置 / 动态页前、后台归纳首跑前，谁先到谁触发 */
let aiSettingsWarm: Promise<unknown> | null = null;
const warmAiSettings = () =>
  (aiSettingsWarm ??= import("./ai/settingsStore")
    .then((m) => m.loadAiSettings())
    .catch(() => {
      aiSettingsWarm = null;
    }));
/** 这几页一进来就读 AI 设置：页面代码和设置一起就绪再切过去，和拆分前（启动时就读好）看到的一样。
 *  设置最多等 1 秒：读得慢就先进页面，页面本来就处理「设置还在读」的状态 */
const NEEDS_AI_SETTINGS: ReadonlySet<LazyPage> = new Set<LazyPage>(["ai", "settings", "dynamics"]);
const AI_SETTINGS_WAIT_MS = 1_000;

function loadPage<P extends LazyPage>(p: P): ReturnType<(typeof pageLoaders)[P]> {
  let pending = pageLoads.get(p);
  if (!pending) {
    const settingsReady = NEEDS_AI_SETTINGS.has(p)
      ? Promise.race([warmAiSettings(), new Promise((r) => setTimeout(r, AI_SETTINGS_WAIT_MS))])
      : null;
    pending = Promise.all([pageLoaders[p](), settingsReady]).then(
      ([m]) => m,
      (e: unknown) => {
        // 加载失败：丢掉这个 promise，下次 loadPage 会重新 import()。
        // idle 预取失败时 React 还没调过页面的 lazy 工厂，下次进页面自然走到这里重新请求；
        // 渲染时失败的话 React.lazy 会把失败永久记在 lazy 对象上，由 PageLoadBoundary 换一个新的 lazy（rebuildPage）
        pageLoads.delete(p);
        throw new PageLoadError(p, e);
      },
    );
    pageLoads.set(p, pending);
  }
  return pending as ReturnType<(typeof pageLoaders)[P]>;
}

/** React.lazy 已经解析过的页面：再切过去是同步渲染，和静态引入时一样。
 *  只预取过、还没被 React 渲染过的不算——React.lazy 第一次渲染总要挂起一下，得放在 transition 里，否则会露出空白 */
const readyPages = new Set<LazyPage>();
const ready = <M,>(p: LazyPage, m: M): M => {
  readyPages.add(p);
  return m;
};
const makeLazyPage = {
  ai: () => lazy(() => loadPage("ai").then((m) => ready("ai", m))),
  dynamics: () => lazy(() => loadPage("dynamics").then((m) => ready("dynamics", m))),
  settings: () => lazy(() => loadPage("settings").then((m) => ready("settings", m))),
  storage: () => lazy(() => loadPage("storage").then((m) => ready("storage", m))),
  favorites: () => lazy(() => loadPage("favorites").then((m) => ready("favorites", m))),
  apps: () => lazy(() => loadPage("apps").then((m) => ready("apps", m))),
} satisfies Record<LazyPage, () => unknown>;
/** 当前在用的 lazy 组件。渲染时加载失败后换一个新的（rebuildPage），下次进这页才会真的重新 import() */
const lazyPages = {} as { [K in LazyPage]: ReturnType<(typeof makeLazyPage)[K]> };
const rebuildPage = (p: LazyPage) => {
  (lazyPages as Record<LazyPage, unknown>)[p] = makeLazyPage[p]();
};
for (const p of Object.keys(makeLazyPage) as LazyPage[]) rebuildPage(p);

/* 左右两栏的开合偏好（localStorage 读写一律 try/catch：隐私模式 / 存储被禁时退回默认值）。
   宽窗口（≥1500）与窄窗口的右栏偏好分开记；窄窗口没记过时按宽度给默认值（<1200 默认收起）。 */
const ASIDE_KEY = "sm_aside_open";
const ASIDE_NARROW_KEY = "sm_aside_open_narrow";
/* AI 助手页的右栏（来源 / AI 能看到）单独记：和时间线各记各的，同样按宽 / 窄窗口分开。没记过时默认收起（新用户先看到安静的空态） */
const AI_ASIDE_KEY = "sm_ai_aside_open";
const AI_ASIDE_NARROW_KEY = "sm_ai_aside_open_narrow";
const SIDEBAR_KEY = "sm_sidebar_collapsed";
const PANEL_BP = 1500;
const ASIDE_DEFAULT_BP = 1200;
const readPref = (key: string): boolean | null => {
  try {
    const v = localStorage.getItem(key);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
};
const writePref = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* 写不进去就只在本次会话生效 */
  }
};

const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const todayStr = () => dayKey(new Date());

/** highlight：从 AI 打开时带上的检索词（查看器里 OCR 高亮）；不给就用搜索框的词 */
type ViewerState = { frame: FrameRow; list: FrameRow[]; highlight?: string };

const sameFrame = (a: FrameRow, b: FrameRow) =>
  a.capturedAt === b.capturedAt &&
  a.absPath === b.absPath &&
  a.appId === b.appId &&
  a.deviceId === b.deviceId &&
  a.starred === b.starred &&
  a.note === b.note &&
  a.fileSize === b.fileSize &&
  (a.windowTitle ?? null) === (b.windowTitle ?? null) &&
  a.ocrRegions === b.ocrRegions &&
  a.ocrText === b.ocrText;

/** 同一天重新拉取（录制中每 15 秒一次）：没变的帧沿用旧对象，memo 的卡片不必整屏重画；
 *  整体没变就原样返回 prev，下游的 useMemo 也不重算 */
function reuseFrames(prev: FrameRow[], rows: FrameRow[]): FrameRow[] {
  if (!prev.length) return rows;
  const byId = new Map(prev.map((f) => [f.id, f]));
  let changed = prev.length !== rows.length;
  const next = rows.map((r, i) => {
    const p = byId.get(r.id);
    const keep = p && sameFrame(p, r) ? p : r;
    if (keep !== prev[i]) changed = true;
    return keep;
  });
  return changed ? next : prev;
}

/* ---------------- 主应用 ---------------- */

function MainApp() {
  const [page, setPageNow] = useState<Page>("timeline");
  /** 刚在这次事件里发起了「第一次进某页」的 transition（微任务里清掉）：同一次事件里随后的关查看器也归进去，见 closeViewer */
  const lazyNavTick = useRef(false);
  /* 切页。also：要和切页一起生效的其他状态更新（换天、定位到某段、关查看器、带上问 AI 的上下文……）。
     第一次进某个按需加载的页面时，切页连同 also 整个放进 transition——React 先留着当前界面，代码到了再一次换过去：
     不会先闪一下空白，也不会先露出半截变化（时间线先跳了天、查看器先关了，过一会儿才换页）。
     进过的页面（以及时间线）照旧同步切换，和静态引入时一样 */
  const goTo = useCallback((p: Page, also?: () => void) => {
    if (isLazyPage(p) && !readyPages.has(p)) {
      void loadPage(p).catch(() => {
        /* 失败由 React.lazy（拿到的是同一个 promise）抛给 PageLoadBoundary；这里只是别留下未处理的 rejection */
      });
      lazyNavTick.current = true;
      queueMicrotask(() => {
        lazyNavTick.current = false;
      });
      startTransition(() => {
        also?.();
        setPageNow(p);
      });
    } else {
      also?.();
      setPageNow(p);
    }
  }, []);
  // 给子组件的只有一个参数（侧栏、时间线等按 (p: Page) => void 调用）
  const setPage = useCallback((p: Page) => goTo(p), [goTo]);
  /** 页面代码加载失败（PageLoadBoundary 接住）：换掉那一页的 lazy，下次进入重新 import()；人先回到时间线 */
  const onPageLoadError = useCallback((p: string) => {
    if (isLazyPage(p)) rebuildPage(p);
    setPageNow("timeline");
  }, []);
  const [stats, setStats] = useState<HomeStats | null>(null);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [selectedDay, setSelectedDay] = useState(todayStr());
  const [frames, setFrames] = useState<FrameRow[]>([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FrameRow[] | null>(null);
  const [appFilter, setAppFilter] = useState<string | null>(null);
  const [deviceFilter, setDeviceFilter] = useState<string | null>(null);
  const [menu, setMenu] = useState<ShellMenu>(null);
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [favFrames, setFavFrames] = useState<FrameRow[] | null>(null);
  // 侧栏「收藏」计数：home_stats 给权威值，星标切换时先乐观 ±1
  const [favCount, setFavCount] = useState<number | null>(null);
  const [dataDir, setDataDir] = useState("");
  const [storageRevision, setStorageRevision] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const appMeta = useMemo(() => {
    const m: Record<string, { name: string; path?: string | null }> = {};
    apps.forEach((a) => (m[a.id] = { name: a.name, path: a.path }));
    return m;
  }, [apps]);

  // 「现在」：活动条的现在线、今天/昨天的判定都跟着它走（30 秒一跳足够）
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const today = dayKey(new Date(now));
  const isToday = selectedDay === today;

  // 统计，15 秒轻刷新（reloadStats：星标等本地改动后立刻对一次账）。窗口隐藏时不轮询，变回可见立刻刷新一次
  const reloadStats = useRef<() => void>(() => {});
  useEffect(() => {
    const load = () => {
      invoke<HomeStats>("home_stats").then(setStats).catch(() => {});
    };
    reloadStats.current = load;
    const stop = startVisiblePolling(load, 15000);
    window.addEventListener("sm-storage-updated", load);
    return () => {
      stop();
      window.removeEventListener("sm-storage-updated", load);
    };
  }, []);

  // 用户明确开启后才运行；后端同时检查 24 小时间隔并加互斥锁，StrictMode
  // 双执行或多个窗口并存都不会让同一批历史截图重复转码。
  useEffect(() => {
    invoke<unknown>("run_history_maintenance_if_due")
      .then((result) => {
        if (result) window.dispatchEvent(new Event("sm-storage-updated"));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const refresh = () => {
      setStorageRevision((value) => value + 1);
      setFavFrames(null);
    };
    window.addEventListener("sm-storage-updated", refresh);
    return () => window.removeEventListener("sm-storage-updated", refresh);
  }, []);

  // 引擎状态，5 秒轮询；窗口隐藏时不轮询，变回可见立刻刷新一次
  useEffect(
    () =>
      startVisiblePolling(() => {
        invoke<EngineStatus>("engine_status").then(setEngine).catch(() => {});
      }, 5000),
    [],
  );

  // 启动时自动拉起引擎（设置里可关；未授权屏幕录制时不拉起）
  const autoStartFired = useRef(false);
  useEffect(() => {
    if (autoStartFired.current) return; // StrictMode 下防止 effect 双跑双拉起
    autoStartFired.current = true;
    (async () => {
      try {
        const s = await invoke<EngineSettings>("engine_settings");
        if (!s.autoStart) return;
        if (!(await invoke<boolean>("screen_permission_granted"))) return;
        setEngine(await invoke<EngineStatus>("start_engine"));
      } catch {
        /* 引擎二进制缺失等场景：状态轮询会持续反映未运行 */
      }
    })();
  }, []);

  // 应用清单（设置页与过滤下拉共用）与数据目录
  useEffect(() => {
    invoke<AppInfo[]>("list_installed_apps").then(setApps).catch(() => {});
    invoke<string>("data_dir_path").then(setDataDir).catch(() => {});
  }, []);

  useEffect(() => {
    if (stats?.starredCount != null) setFavCount(stats.starredCount);
  }, [stats]);

  // 选中过去某天时，那天的帧 OCR 文字会晚到（OCR worker 先做新帧，积压的旧帧、放回队列重做的失败帧晚些才写），
  // 查看器里的文字直接取自 day_frames 的帧。15 秒问一次那天的 OCR 进度签名（只读索引，便宜），变了才让下面重拉。
  // 这个 effect 要排在 day_frames 那个前面：签名先于帧取到，中间写进来的 OCR 顶多让下一轮多拉一次，不会漏。
  // 换天、存储变化时 day_frames 本来就会重拉，这里也跟着重取基线，不会再多拉一次。
  const [ocrRevision, setOcrRevision] = useState(0);
  useEffect(() => {
    if (isToday) return;
    return watchDayOcr(
      () => invoke<string>("day_ocr_progress", { day: selectedDay }),
      () => setOcrRevision((value) => value + 1),
      15000,
    );
  }, [selectedDay, isToday, storageRevision]);

  // 当天帧：整天全部拉下来（活动条、右栏、小时分组、「最早一帧」都按全天算），不带 OCR 区域坐标
  // （命中框只在搜索结果里画）。同一天的刷新沿用没变的帧对象，见 reuseFrames。
  // 选中今天时跟着 todayCount 重拉（liveDayCount，录制中每 15 秒会变，OCR 先做新帧，跟得上）；
  // 过去某天在换天、存储变化、那天的 OCR 进度变了（ocrRevision）时重拉
  const dayCount = liveDayCount(selectedDay, today, stats?.todayCount);
  const framesDay = useRef("");
  useEffect(() => {
    const day = selectedDay;
    let cancelled = false;
    invoke<FrameRow[]>("day_frames", { day, all: true, regions: false })
      .then((rows) => {
        if (cancelled) return;
        const same = framesDay.current === day;
        framesDay.current = day;
        setFrames((prev) => (same ? reuseFrames(prev, rows) : rows));
        // 查看器开着时拿的是打开那会儿的快照：把这次补上的 OCR 文字同步进去，不用关了重开才看得到
        setViewer((v) => (v ? syncOcrText(v, rows) : v));
      })
      .catch(() => {
        if (cancelled) return;
        framesDay.current = day;
        setFrames([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDay, dayCount, storageRevision, ocrRevision]);

  // 搜索（防抖；cancelled 防清空后迟到的响应把 UI 拽回搜索态）
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      invoke<FrameRow[]>("search_frames", { query: q })
        .then((rows) => !cancelled && setResults(rows))
        .catch(() => !cancelled && setResults([]));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query, storageRevision]);

  /* ---------- 左右两栏：开合、持久化、<1500px 互斥 ---------- */
  const [winW, setWinW] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [asideWide, setAsideWide] = useState(() => readPref(ASIDE_KEY) ?? true);
  const [asideNarrow, setAsideNarrow] = useState<boolean | null>(() => readPref(ASIDE_NARROW_KEY));
  const [sbUserCollapsed, setSbUserCollapsed] = useState(() => readPref(SIDEBAR_KEY) ?? false);
  const [aiAsideWide, setAiAsideWide] = useState(() => readPref(AI_ASIDE_KEY) ?? false);
  const [aiAsideNarrow, setAiAsideNarrow] = useState(() => readPref(AI_ASIDE_NARROW_KEY) ?? false);
  const narrow = winW < PANEL_BP;
  const asideOpen = !narrow ? asideWide : asideNarrow ?? winW >= ASIDE_DEFAULT_BP;
  const aiAsideOpen = !narrow ? aiAsideWide : aiAsideNarrow;
  // 右栏只属于时间线页：别的页面不该被它挤成图标栏
  const narrowBoth = narrow && asideOpen && page === "timeline";
  const sidebarCollapsed = sbUserCollapsed || narrowBoth;

  const setAside = useCallback(
    (open: boolean) => {
      if (!narrow) {
        setAsideWide(open);
        writePref(ASIDE_KEY, open);
      } else {
        setAsideNarrow(open);
        writePref(ASIDE_NARROW_KEY, open);
      }
    },
    [narrow],
  );
  const toggleAside = useCallback(() => setAside(!asideOpen), [setAside, asideOpen]);
  const setAiAside = useCallback(
    (open: boolean) => {
      if (!narrow) {
        setAiAsideWide(open);
        writePref(AI_ASIDE_KEY, open);
      } else {
        setAiAsideNarrow(open);
        writePref(AI_ASIDE_NARROW_KEY, open);
      }
    },
    [narrow],
  );
  const toggleAiAside = useCallback(() => setAiAside(!aiAsideOpen), [setAiAside, aiAsideOpen]);
  const toggleSidebar = useCallback(() => {
    // 窄窗口下侧栏是被右栏挤成图标栏的 → 用户要侧栏，就让右栏让位
    if (narrowBoth) {
      setSbUserCollapsed(false);
      writePref(SIDEBAR_KEY, false);
      setAside(false);
      return;
    }
    const next = !sidebarCollapsed;
    setSbUserCollapsed(next);
    writePref(SIDEBAR_KEY, next);
  }, [narrowBoth, sidebarCollapsed, setAside]);

  // 首帧之后才打开栅格列宽的过渡：启动时按宽度收起侧栏 / 右栏不会看到滑动
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let b = 0;
    const a = requestAnimationFrame(() => {
      b = requestAnimationFrame(() => setReady(true));
    });
    return () => {
      cancelAnimationFrame(a);
      cancelAnimationFrame(b);
    };
  }, []);

  // 切页时收起所有弹层
  useEffect(() => setMenu(null), [page]);

  // 快捷键：⌘K 聚焦搜索，⌘B 侧栏，⌘⌥B 右栏，Esc 关菜单/查看器/清搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && (e.code === "KeyK" || key === "k")) {
        e.preventDefault();
        setMenu(null);
        // 查看器开着时先关掉它（未失焦的备注在卸载时补存），否则焦点落到遮罩后面的搜索框
        setViewer(null);
        setPage("timeline");
        // 从其他页切换时页面要等重渲染：AI 页的标题栏不放搜索框，要等切到时间线、标题栏把它挂上才聚焦得到（多等几帧兜底）
        const focusSearch = (tries: number) => {
          const input = searchRef.current;
          if (input) {
            input.focus();
            input.select();
          } else if (tries > 0) requestAnimationFrame(() => focusSearch(tries - 1));
        };
        setTimeout(() => focusSearch(3), 0);
        return;
      }
      if (mod && e.altKey && e.code === "KeyB") {
        e.preventDefault();
        if (page === "timeline") toggleAside();
        else if (page === "ai") toggleAiAside();
        return;
      }
      // !shiftKey：以后的 Ctrl Shift B 之类组合不误触侧栏
      if (mod && !e.altKey && !e.shiftKey && (e.code === "KeyB" || key === "b")) {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      // 查看器开着时 Esc 由 Viewer 在捕获阶段自己处理并截停，到不了这里
      if (e.key === "Escape") {
        // 文本框里按 Esc：失焦（备注类输入失焦即保存），不连带关别的东西
        const t = e.target as HTMLElement;
        if (t.tagName === "TEXTAREA") {
          t.blur();
          return;
        }
        if (menu) setMenu(null);
        else if (query) setQuery("");
        else if (t === searchRef.current) t.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, query, page, toggleAside, toggleAiAside, toggleSidebar]);

  // 弹层：点击外部关闭（每个弹层的锚点容器都带 data-menu-root；点另一个锚点 = 直接切换过去）
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.("[data-menu-root]")) setMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);

  // 应用清单里没有的（没解析出名字）：exe 退回去掉扩展名的 id——取最后一段的话所有 exe 都叫「exe」
  const appName = useCallback(
    (id: string | null) =>
      id ? appMeta[id]?.name ?? (/\.exe$/i.test(id) ? id.slice(0, -4) || id : id.split(".").pop() || id) : "未知",
    [appMeta],
  );

  // 图标按需加载（ref 记录已请求的 id：updater 保持纯函数，StrictMode 不会双发 IPC）
  const iconReqs = useRef<Set<string>>(new Set());
  const requestIcons = useCallback(
    (ids: string[]) => {
      // 应用清单到了、里面没有这个应用（或没有路径）/ 取图标失败：拿不到图标，告诉调色板不用再等（appColor.ts）
      const listed = Object.keys(appMeta).length > 0;
      ids.forEach((id) => {
        const meta = appMeta[id];
        if (iconReqs.current.has(id)) return;
        if (!meta?.path) {
          if (listed) markIconMissing(id);
          return;
        }
        iconReqs.current.add(id);
        invoke<string | null>("app_icon", { id, path: meta.path })
          .then((b64) => (b64 ? setIcons((p) => ({ ...p, [id]: b64 })) : markIconMissing(id)))
          .catch(() => markIconMissing(id));
      });
    },
    [appMeta],
  );

  // 收藏列表（进入收藏页时拉取；星标变更会把缓存置空触发重拉）
  useEffect(() => {
    if (page !== "favorites" || favFrames !== null) return;
    invoke<FrameRow[]>("favorite_frames").then(setFavFrames).catch(() => setFavFrames([]));
  }, [page, favFrames]);

  // 星标/备注变更后，把补丁同步到所有持有该帧的状态（时间线/搜索/收藏/查看器）
  const patchFrame = useCallback((id: number, patch: Partial<FrameRow>) => {
    const apply = (list: FrameRow[] | null) =>
      list && list.map((f) => (f.id === id ? { ...f, ...patch } : f));
    setFrames((p) => apply(p) ?? []);
    setResults((p) => apply(p));
    setViewer((v) => {
      if (!v || (v.frame.id !== id && !v.list.some((f) => f.id === id))) return v;
      return {
        frame: v.frame.id === id ? { ...v.frame, ...patch } : v.frame,
        list: apply(v.list) ?? v.list,
      };
    });
    setFavFrames((p) => {
      if (!p) return p;
      if (patch.starred === false) return p.filter((f) => f.id !== id);
      return apply(p);
    });
  }, []);

  const toggleStar = useCallback(
    (f: FrameRow) => {
      const next = !f.starred;
      const delta = next ? 1 : -1;
      patchFrame(f.id, { starred: next });
      setFavCount((c) => (c == null ? c : Math.max(0, c + delta)));
      invoke("set_star", { id: f.id, starred: next })
        .then(() => reloadStats.current())
        .catch(() => {
          patchFrame(f.id, { starred: f.starred });
          setFavCount((c) => (c == null ? c : Math.max(0, c - delta)));
        });
      // 时间线里新收藏的帧要能立刻出现在收藏页
      if (next) setFavFrames(null);
    },
    [patchFrame],
  );

  const saveNote = useCallback(
    (f: FrameRow, note: string) => {
      const value = note.trim() || null;
      patchFrame(f.id, { note: value });
      invoke("set_note", { id: f.id, note }).catch(() => patchFrame(f.id, { note: f.note }));
    },
    [patchFrame],
  );

  // 查看器：list = 打开时那一页正在显示的帧（← → 在其中切换）；不给就只看这一帧。
  // opts.highlight：AI 页打开时带上的检索词（OCR 高亮）
  const openViewer = useCallback((frame: FrameRow, list?: FrameRow[], opts?: { highlight?: string }) => {
    setViewer({ frame, list: list?.length ? list : [frame], highlight: opts?.highlight });
  }, []);
  // 收藏页：在整份收藏里切换。必须是稳定引用，否则每次轮询重渲染都会让 memo 的卡片全部重画
  const favFramesRef = useRef(favFrames);
  favFramesRef.current = favFrames;
  const openFavorite = useCallback((frame: FrameRow) => openViewer(frame, favFramesRef.current ?? [frame]), [openViewer]);
  const navigateViewer = useCallback((frame: FrameRow) => setViewer((v) => (v ? { ...v, frame } : v)), []);
  // 查看器「打开那一段动态」会在 onOpenSegment 之后自己调 onClose：第一次去动态页时 openSegment 已经起了 transition，
  // 这次关闭也放进去，和换页一起提交（否则查看器先关、露出时间线，过一会儿才换到动态页）
  const closeViewer = useCallback(() => {
    if (lazyNavTick.current) startTransition(() => setViewer(null));
    else setViewer(null);
  }, []);
  const viewerAppId = viewer?.frame.appId ?? null;
  useEffect(() => {
    if (viewerAppId) requestIcons([viewerAppId]);
  }, [viewerAppId, requestIcons]);

  // 标题栏应用筛选的候选应用，按帧数降序（按钮上的叠放图标 / 应用数 + 弹层的应用分布；不受设备过滤影响）。
  // 筛选作用在时间线正在显示的帧集上：所选日期；搜索时是搜索结果（跨天），候选也跟着换成结果里的应用
  const filterBase = results ?? frames;
  const filterApps = useMemo(() => {
    const counts = new Map<string, number>();
    filterBase.forEach((f) => f.appId && counts.set(f.appId, (counts.get(f.appId) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, count }));
  }, [filterBase]);
  useEffect(() => {
    requestIcons(filterApps.map((a) => a.id));
  }, [filterApps, requestIcons]);
  // 当天的应用调色板：活动条的堆叠柱与标题栏应用筛选弹层的分布条（= 图例）共用这一份，两边颜色永远一致。
  // 按所选日期的全部帧排（不随搜索 / 应用 / 设备筛选变）：颜色跟着应用走，筛选不会让剩下的应用换色
  const dayApps = useMemo(() => rankApps(frames), [frames]);
  // 第三个参数 = 这些帧是哪一天（登记表按它记应用「最近出现的日子」，翻看旧日子不会把它们记成今天）
  const palette = useAppPalette(icons, dayApps, frames[0]?.capturedAt);
  // 调色板在等谁的图标就替谁要（动态页等只给一部分应用要了图标的视图也用得上）
  useEffect(() => {
    setIconRequester(requestIcons);
  }, [requestIcons]);
  useEffect(() => {
    if (favFrames) requestIcons([...new Set(favFrames.map((f) => f.appId).filter((x): x is string => !!x))]);
  }, [favFrames, requestIcons]);

  // 日期索引
  const days = useMemo(() => stats?.days ?? [], [stats]);
  const sortedDays = useMemo(() => days.map((d) => d.day).sort(), [days]);
  const prevDay = useMemo(
    () => [...sortedDays].reverse().find((d) => d < selectedDay) ?? null,
    [sortedDays, selectedDay],
  );
  const nextDay = useMemo(() => {
    const next = sortedDays.find((d) => d > selectedDay) ?? null;
    // 今天还没有帧时，最后一个有记录的日子往后仍能一步回到今天
    return next ?? (selectedDay < today ? today : null);
  }, [sortedDays, selectedDay, today]);
  const clearQuery = useCallback(() => setQuery(""), []);
  const pickDay = useCallback((day: string) => {
    setQuery("");
    setSelectedDay(day);
    setMenu(null);
  }, []);
  const openAppsPage = useCallback(() => setPage("apps"), []);

  // 搜索框常驻标题栏：在别的页面输入也直接回到时间线看结果
  const onQuery = useCallback(
    (q: string) => {
      setQuery(q);
      if (q.trim() && page !== "timeline") setPage("timeline");
    },
    [page],
  );

  /* 主界面稳定下来以后（挂载 4 秒 + 浏览器空闲）：
     - 读一次 AI 设置（顺带做幂等迁移），后台归纳 30 秒后首跑时读到的 ai.json 已经是迁移后的；
     - 预取轻量页面的代码，第一次点过去基本是即时的。AI 页、动态页带着大块依赖（assistant-ui、shiki、katex、markdown），
       不预取——没去过就不占渲染进程内存；去的时候由 setPage 的 transition 兜住，不闪空白 */
  useEffect(() => {
    let idle: number | null = null;
    const timer = setTimeout(() => {
      const run = () => {
        void warmAiSettings();
        for (const p of ["settings", "favorites", "apps", "storage"] as const) {
          void loadPage(p).catch(() => {
            /* 预取失败不要紧：真进页面时会再请求 */
          });
        }
      };
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(run, { timeout: 10_000 });
      else run();
    }, 4_000);
    return () => {
      clearTimeout(timer);
      if (idle != null) window.cancelIdleCallback?.(idle);
    };
  }, []);

  // 自动归纳动态（对齐安卓端后台增量：应用开着就定期补全今天的事件卡片；
  // 动态页设置里可关，默认开；AI 未配置时 autoRunDay 内部静默跳过）
  useEffect(() => {
    // 自动归纳恒定开启：应用开着就持续把新时间段归纳成卡片
    const tick = async () => {
      // 归纳要用 AI SDK 和各家提供商：到点了再加载这块，不压在启动路径上
      await warmAiSettings();
      const { autoRunDay } = await import("./ai/segments");
      await autoRunDay(todayStr(), appName);
      // 跨过午夜后昨天的尾窗再没有任何路径会规划它，顺手补一天
      const y = new Date(Date.now() - 86400000);
      const yesterday = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, "0")}-${String(y.getDate()).padStart(2, "0")}`;
      await autoRunDay(yesterday, appName);
    };
    const first = setTimeout(() => void tick(), 30_000); // 启动 30 秒后首跑，避开打开应用的高峰
    const t = setInterval(() => void tick(), 3 * 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [appName]);

  const dynRt = useSyncExternalStore(subscribeDynamicsRuntime, getDynamicsRuntime);
  /** 带着某一段打开动态页。seq 只增不减（用 ref 计数，不从会被清成 null 的 state 推）：同一段第二次也能再跳 */
  const [dynFocus, setDynFocus] = useState<{ id: number; seq: number; day?: string } | null>(null);
  const focusSeq = useRef(0);
  const clearDynFocus = useCallback(() => setDynFocus(null), []);
  // 侧栏「重建中 / 补全中」：切到正在处理的那一天，列表滚到正在归纳的那一段
  const openBatch = useCallback(() => {
    const p = getDynamicsRuntime().batch?.progress;
    goTo("dynamics", () => {
      if (p?.dayLabel) pickDay(p.dayLabel);
      const id = p?.segId;
      if (id != null) setDynFocus({ id, seq: ++focusSeq.current, day: p?.dayLabel || undefined });
    });
  }, [pickDay, goTo]);
  // 应用详情页的「相关动态」：到那一天并定位到那一段
  const openSegment = useCallback(
    (day: string, id: number) => {
      goTo("dynamics", () => {
        pickDay(day);
        setDynFocus({ id, seq: ++focusSeq.current, day });
      });
    },
    [pickDay, goTo],
  );
  const todaySegments = useDaySegments(today);

  /* ---------- AI 助手页的跳转与「问 AI」 ---------- */
  /** 去时间线并滚到某个时刻（TimelinePage 的 focusTime；seq 只增：同一个时刻也能再跳） */
  const [timelineFocus, setTimelineFocus] = useState<{ time: number; seq: number } | null>(null);
  const timelineSeq = useRef(0);
  const locateInTimeline = useCallback(
    (time: number, appId?: string | null) => {
      setViewer(null);
      pickDay(dayKey(new Date(time)));
      setAppFilter(appId ?? null);
      setTimelineFocus({ time, seq: ++timelineSeq.current });
      setPage("timeline");
    },
    [pickDay],
  );
  /** 从时间线 / 搜索 / 动态 / 查看器点「问 AI」：切到 AI 页，AI 页开一个新对话并把上下文放进输入框（seq 只增，同一个上下文也能再问） */
  const [askAiRequest, setAskAiRequest] = useState<{ ctx: AskAiContext; seq: number } | null>(null);
  const askSeq = useRef(0);
  const askAi = useCallback(
    (ctx: AskAiContext) => {
      goTo("ai", () => {
        setViewer(null);
        setAskAiRequest({ ctx, seq: ++askSeq.current });
      });
    },
    [goTo],
  );
  const clearAskAi = useCallback(() => setAskAiRequest(null), []);
  /** AI 页面包屑第三级（会话栏隐藏 / 浮层时的当前对话标题） */
  const [aiCrumb, setAiCrumb] = useState<string | null>(null);
  const openAiSettings = useCallback((anchor?: string) => {
    openSettingsSection("ai", anchor);
    setPage("settings");
  }, []);

  // 侧栏录制开关（与设置页的启停共用引擎命令）
  const [engineBusy, setEngineBusy] = useState(false);
  const toggleRecording = useCallback(async () => {
    if (engineBusy) return;
    setEngineBusy(true);
    try {
      setEngine(await invoke<EngineStatus>(engine?.running ? "stop_engine" : "start_engine"));
    } catch {
      /* 设置页有完整的错误展示；这里保持开关状态由轮询纠正 */
    } finally {
      setEngineBusy(false);
    }
  }, [engineBusy, engine?.running]);

  // 心跳超过 90 秒（最大间隔 60s 的 1.5 倍）视为无响应，不再声称"录制中"
  const hbStale =
    engine?.running === true &&
    engine.lastHeartbeatMs != null &&
    Date.now() - engine.lastHeartbeatMs > 90000;
  const recording = (engine?.running ?? false) && !hbStale;
  const devices = stats?.devices ?? [];
  // 每次渲染现取：加载失败后 rebuildPage 换上的新 lazy 才会被用到
  const { ai: Ai, dynamics: Dynamics, settings: Settings, storage: StoragePage, favorites: Favorites, apps: Apps } = lazyPages;

  return (
    <div
      className={`sh-app${sidebarCollapsed ? " sb-collapsed" : ""}${ready ? " ready" : ""}`}
      data-page={page}
      data-aside={(page === "timeline" && asideOpen) || (page === "ai" && aiAsideOpen) ? "open" : "closed"}
    >
      <Sidebar
        page={page}
        onPage={setPage}
        collapsed={sidebarCollapsed}
        stats={stats}
        favCount={favCount}
        inert={!!viewer}
        dynCount={todaySegments.length}
        deviceFilter={deviceFilter}
        onDeviceFilter={setDeviceFilter}
        menuOpen={menu === "device"}
        onMenuOpen={(open) => setMenu(open ? "device" : null)}
        recording={recording}
        engineBusy={engineBusy}
        onToggleRecording={() => void toggleRecording()}
        batch={dynRt.batch}
        onOpenBatch={openBatch}
      />

      {/* 查看器开着时背后的侧栏 / 主区不可聚焦：Tab 不会跑到遮罩后面，Enter 也不会换掉正在看的帧 */}
      <div className="sh-main" inert={!!viewer}>
        <Titlebar
          page={page}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={toggleSidebar}
          asideOpen={page === "ai" ? aiAsideOpen : asideOpen}
          onToggleAside={page === "ai" ? toggleAiAside : toggleAside}
          menu={menu}
          onMenu={setMenu}
          day={selectedDay}
          today={today}
          days={days}
          dayCount={stats?.dayCount ?? 0}
          totalCount={stats?.totalCount ?? 0}
          prevDay={prevDay}
          nextDay={nextDay}
          onPickDay={pickDay}
          appFilter={appFilter}
          onAppFilter={setAppFilter}
          filterApps={filterApps}
          filterTotal={filterBase.length}
          searching={results !== null}
          onOpenApps={openAppsPage}
          appName={appName}
          icons={icons}
          palette={palette}
          query={query}
          onQuery={onQuery}
          searchRef={searchRef}
          pageControls={page === "ai" ? <AiTitlebarSlot /> : null}
          crumbTail={page === "ai" ? aiCrumb : null}
        />

        {/* 页面区只有这一个 Suspense 边界，而且一直挂着：切到还没加载的页面走 transition，React 留着当前页直到代码就绪；
            万一真要露底（不在 transition 里的挂起），也只是一块空的画布，不转圈、不闪骨架。
            外面的 PageLoadBoundary 只接页面代码加载失败：退回时间线，不让整个界面卸掉变白屏 */}
        <PageLoadBoundary onLoadError={onPageLoadError}>
        <Suspense fallback={<main className="page-canvas" aria-busy="true" />}>
        {page === "timeline" && (
          <TimelinePage
            day={selectedDay}
            isToday={isToday}
            now={now}
            frames={frames}
            results={results}
            query={query.trim()}
            onClearQuery={clearQuery}
            appFilter={appFilter}
            onAppFilter={setAppFilter}
            deviceFilter={deviceFilter}
            onDeviceFilter={setDeviceFilter}
            devices={devices}
            stats={stats}
            recording={recording}
            asideOpen={asideOpen}
            icons={icons}
            palette={palette}
            appName={appName}
            requestIcons={requestIcons}
            onOpenFrame={openViewer}
            onToggleStar={toggleStar}
            onOpenPage={setPage}
            onAskAi={askAi}
            focusTime={timelineFocus}
          />
        )}

        {page === "apps" && (
          <main className="hm-canvas">
            <Apps
              appName={appName}
              icons={icons}
              requestIcons={requestIcons}
              onOpenFrame={openViewer}
              onOpenDynamics={openSegment}
              // 应用详情「连接浏览器扩展 →」：AppDetail 先 openSettingsSection("browser") 选好分类，这里只切页
              onOpenSettings={() => setPage("settings")}
            />
          </main>
        )}

        {page === "favorites" && (
          <main className="hm-canvas">
            <Favorites
              frames={favFrames}
              appName={appName}
              icons={icons}
              onOpen={openFavorite}
              onUnstar={toggleStar}
            />
          </main>
        )}

        {page === "dynamics" && (
          <main className="hm-canvas">
            <Dynamics appName={appName} icons={icons} requestIcons={requestIcons} onOpenFrame={openViewer} onGoAi={() => {
                // 「配置 AI」：直接落在 设置 → AI → 用途模型
                openSettingsSection("ai", "set-b-ai-purposes");
                setPage("settings");
              }}
              day={selectedDay}
              onPickDay={pickDay}
              palette={palette}
              now={now}
              recording={recording}
              focusSegment={dynFocus}
              onFocusConsumed={clearDynFocus}
              onAskAi={askAi}
            />
          </main>
        )}

        {page === "ai" && (
          <main className="page-canvas">
            <Ai
              appName={appName}
              icons={icons}
              requestIcons={requestIcons}
              openViewer={openViewer}
              openSegment={openSegment}
              locateInTimeline={locateInTimeline}
              onOpenSettings={openAiSettings}
              asideOpen={aiAsideOpen}
              onAsideOpenChange={setAiAside}
              askAiRequest={askAiRequest}
              onAskAiConsumed={clearAskAi}
              onCrumb={setAiCrumb}
              recording={recording}
            />
          </main>
        )}

        {page === "settings" && (
          <main className="page-canvas">
            <Settings engine={engine} onEngine={setEngine} apps={apps} icons={icons} requestIcons={requestIcons} />
          </main>
        )}

        {page === "storage" && (
          <main className="page-canvas">
            <StoragePage
              appName={appName}
              icons={icons}
              requestIcons={requestIcons}
              devices={devices}
              dataDir={dataDir}
              onOpenDay={(day) => {
                pickDay(day);
                setPage("timeline");
              }}
              onOpenApps={openAppsPage}
              onOpenBrowserSettings={() => {
                openSettingsSection("browser", "set-b-browser-data");
                setPage("settings");
              }}
            />
          </main>
        )}
        </Suspense>
        </PageLoadBoundary>
      </div>

      {viewer && (
        <Viewer
          frame={viewer.frame}
          list={viewer.list}
          highlight={viewer.highlight ?? (results ? query.trim() : "")}
          appName={appName}
          icons={icons}
          devices={devices}
          onNavigate={navigateViewer}
          onClose={closeViewer}
          onToggleStar={toggleStar}
          onSaveNote={saveNote}
          onAskAi={askAi}
          // 上下文卡写「来自哪里」：动态页 → 动态；时间线上的搜索结果（不是 AI 页带着检索词打开的）→ 搜索；其余 → 时间线
          askSource={page === "dynamics" ? "dynamics" : page === "timeline" && viewer.highlight === undefined && results ? "search" : "timeline"}
          onLocate={(frame) => locateInTimeline(frame.capturedAt)}
          onOpenSegment={openSegment}
        />
      )}
      <LoginItemSync onOpenSettings={() => setPage("settings")} />
    </div>
  );
}

export default function App() {
  const [onboarded, setOnboarded] = useState(() => localStorage.getItem(ONBOARD_KEY) === "1");

  if (!onboarded) {
    return (
      <Onboarding
        onDone={() => {
          localStorage.setItem(ONBOARD_KEY, "1");
          setOnboarded(true);
        }}
      />
    );
  }
  return <MainApp />;
}
