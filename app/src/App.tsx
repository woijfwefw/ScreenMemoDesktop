import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import Onboarding from "./onboarding/Onboarding";
import Settings, { type EngineStatus, type EngineSettings } from "./pages/Settings";
import Favorites from "./pages/Favorites";
import Apps from "./pages/Apps";
import Ai from "./pages/Ai";
import Dynamics from "./pages/Dynamics";
import type { AppInfo, FrameRow, HomeStats } from "./types";
import { useIncrementalGrid } from "./hooks";
import { autoRunDay, getDynamicsRuntime, subscribeDynamicsRuntime } from "./ai/segments";
import { fmtSize, parseRegions } from "./format";
import StorageViz from "./pages/StorageViz";
import HistoryMaintenance from "./pages/HistoryMaintenance";
import { initTheme } from "./theme";
import { useT } from "./i18n";
import { AiProviderLogo } from "./ui/AiProviderLogo";
import { FrameThumbnail } from "./ui/FrameThumbnail";
import {
  initMediaProtection,
  isNsfwFrame,
  isPrivateFrame,
  useMediaProtection,
} from "./mediaPrivacy";

initTheme();
initMediaProtection();
import logoUrl from "./assets/logo.png";

const ONBOARD_KEY = "sm_onboarded";
type Page = "timeline" | "apps" | "favorites" | "dynamics" | "ai" | "storage" | "import" | "settings";

const fmtTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const fmtHour = (ms: number) => `${String(new Date(ms).getHours()).padStart(2, "0")}:00`;
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtDay = (day: string) => {
  if (day === todayStr()) return "今天";
  const d = new Date(day + "T00:00:00");
  const yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === yest.toDateString()) return "昨天";
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

/* ---------- 侧边栏功能菜单（对齐安卓端功能版图，未落地的标注规划中） ---------- */

const NavIcon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
const ICONS: Record<Page, string> = {
  timeline: "M3 5h18M3 12h18M3 19h18M7 2v6M7 9v6M7 16v6", // 时间刻度
  apps: "M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z",
  favorites: "M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6L12 16.8 6.6 19.6l1.1-6L3.2 9.4l6.1-.8L12 3z",
  dynamics: "M13 3L4 14h6l-1 7 9-11h-6l1-7z",
  ai: "M8 9h8M8 13h5M21 12a8 8 0 1 1-3.2-6.4L21 4v8z",
  storage: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  import: "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM12 18h.01M12 7v6M9.5 10.5L12 13l2.5-2.5",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
};

const NAV_SECTIONS: { title: string; items: { key: Page; label: string; soon?: boolean }[] }[] = [
  {
    title: "记忆",
    items: [
      { key: "timeline", label: "时间线" },
      { key: "apps", label: "应用" },
      { key: "favorites", label: "收藏" },
      { key: "dynamics", label: "动态" },
      { key: "ai", label: "AI 助手" },
    ],
  },
  {
    title: "数据",
    items: [
      { key: "storage", label: "存储" },
      { key: "import", label: "手机导入", soon: true },
    ],
  },
];

const PLACEHOLDER: Partial<Record<Page, { title: string; desc: string; points: string[] }>> = {
  import: {
    title: "手机导入",
    desc: "导入 ScreenMemo 安卓端的 ZIP 备份，两端记录按设备合并到同一条时间线。",
    points: ["按 device_id 分区合并，无冲突", "导入后手机帧出现在时间线与搜索里", "路线图下一优先级，正在开发"],
  },
};

/* ---------------- 主应用 ---------------- */

function MainApp() {
  const t = useT();
  const [page, setPage] = useState<Page>("timeline");
  const [stats, setStats] = useState<HomeStats | null>(null);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [selectedDay, setSelectedDay] = useState(todayStr());
  const [frames, setFrames] = useState<FrameRow[]>([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FrameRow[] | null>(null);
  const [appFilter, setAppFilter] = useState<string | null>(null);
  const [deviceFilter, setDeviceFilter] = useState<string | null>(null);
  const [menu, setMenu] = useState<null | "date" | "app" | "device">(null);
  const [calMonth, setCalMonth] = useState(() => todayStr().slice(0, 7));
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [viewer, setViewer] = useState<FrameRow | null>(null);
  const [favFrames, setFavFrames] = useState<FrameRow[] | null>(null);
  const [dataDir, setDataDir] = useState("");
  const [storageRevision, setStorageRevision] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const appMeta = useMemo(() => {
    const m: Record<string, { name: string; path?: string | null }> = {};
    apps.forEach((a) => (m[a.id] = { name: a.name, path: a.path }));
    return m;
  }, [apps]);

  // 顶栏分隔线只在内容滚动后出现；窗口失焦时侧栏选中态降级成中性灰。
  // 两个状态都挂在 <html> 上，样式在 theme.css / ui.css 里按属性选择器消费。
  useEffect(() => {
    const root = document.documentElement;
    const onScroll = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (!el || typeof el.scrollTop !== "number") return;
      root.toggleAttribute("data-scrolled", el.scrollTop > 8);
    };
    // 用 document.hasFocus() 取真值，不要在 blur/focus 回调里直接写死：
    // 启动过程中 blur 会先触发一次，而窗口本来就是 key，focus 不会再补一次，
    // 属性就永久卡在失焦态，侧栏选中项一直是灰的。
    const syncFocus = () => root.toggleAttribute("data-window-blurred", !document.hasFocus());
    // scroll 不冒泡，用捕获阶段接住内部滚动容器
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", syncFocus);
    window.addEventListener("focus", syncFocus);
    syncFocus();
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", syncFocus);
      window.removeEventListener("focus", syncFocus);
    };
  }, []);

  // 统计，15 秒轻刷新
  useEffect(() => {
    const load = () => invoke<HomeStats>("home_stats").then(setStats).catch(() => {});
    load();
    const t = setInterval(load, 15000);
    window.addEventListener("sm-storage-updated", load);
    return () => {
      clearInterval(t);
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

  // 引擎状态，5 秒轮询
  useEffect(() => {
    const load = () => invoke<EngineStatus>("engine_status").then(setEngine).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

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

  // 当天帧
  useEffect(() => {
    invoke<FrameRow[]>("day_frames", { day: selectedDay }).then(setFrames).catch(() => setFrames([]));
  }, [selectedDay, stats?.todayCount, storageRevision]);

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

  // 快捷键：⌘K 聚焦搜索，Esc 关菜单/查看器/清搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPage("timeline");
        // 从其他页切换时搜索框要等重渲染后才存在
        setTimeout(() => searchRef.current?.focus(), 0);
      }
      if (e.key === "Escape") {
        // 备注框里按 Esc：失焦触发保存，不直接关查看器（否则输入丢失）
        const t = e.target as HTMLElement;
        if (t.tagName === "TEXTAREA") {
          t.blur();
          return;
        }
        if (menu) setMenu(null);
        else if (viewer) setViewer(null);
        else if (query) setQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, viewer, query]);

  // 下拉菜单：点击外部关闭
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".hm-dd")) setMenu(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);

  const appName = useCallback(
    (id: string | null) => (id ? appMeta[id]?.name ?? id.split(".").pop() ?? id : "未知"),
    [appMeta],
  );

  // 图标按需加载（ref 记录已请求的 id：updater 保持纯函数，StrictMode 不会双发 IPC）
  const iconReqs = useRef<Set<string>>(new Set());
  const requestIcons = useCallback(
    (ids: string[]) => {
      ids.forEach((id) => {
        const meta = appMeta[id];
        if (!meta?.path || iconReqs.current.has(id)) return;
        iconReqs.current.add(id);
        invoke<string | null>("app_icon", { id, path: meta.path })
          .then((b64) => b64 && setIcons((p) => ({ ...p, [id]: b64 })))
          .catch(() => {});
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
    setViewer((p) => (p && p.id === id ? { ...p, ...patch } : p));
    setFavFrames((p) => {
      if (!p) return p;
      if (patch.starred === false) return p.filter((f) => f.id !== id);
      return apply(p);
    });
  }, []);

  const toggleStar = useCallback(
    (f: FrameRow) => {
      const next = !f.starred;
      patchFrame(f.id, { starred: next });
      invoke("set_star", { id: f.id, starred: next }).catch(() => patchFrame(f.id, { starred: f.starred }));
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

  // 当前视图帧集（搜索优先，其次应用/设备过滤）
  const shown = useMemo(() => {
    const base = results ?? frames;
    return base.filter(
      (f) => (!appFilter || f.appId === appFilter) && (!deviceFilter || f.deviceId === deviceFilter),
    );
  }, [results, frames, appFilter, deviceFilter]);

  // 应用榜（当天帧，供顶部下拉）
  const topApps = useMemo(() => {
    const counts = new Map<string, number>();
    frames.forEach((f) => f.appId && counts.set(f.appId, (counts.get(f.appId) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  }, [frames]);
  useEffect(() => {
    requestIcons(topApps.map(([id]) => id));
  }, [topApps, requestIcons]);
  useEffect(() => {
    if (favFrames) requestIcons([...new Set(favFrames.map((f) => f.appId).filter((x): x is string => !!x))]);
  }, [favFrames, requestIcons]);

  // 日期索引
  const daysMap = useMemo(() => new Map((stats?.days ?? []).map((d) => [d.day, d.count])), [stats]);
  const sortedDays = useMemo(() => [...daysMap.keys()].sort(), [daysMap]);
  const prevDay = useMemo(
    () => [...sortedDays].reverse().find((d) => d < selectedDay) ?? null,
    [sortedDays, selectedDay],
  );
  const nextDay = useMemo(() => sortedDays.find((d) => d > selectedDay) ?? null, [sortedDays, selectedDay]);

  // 迷你月历（周一起始，日期下拉弹层里）
  useEffect(() => setCalMonth(selectedDay.slice(0, 7)), [selectedDay]);
  const calCells = useMemo(() => {
    const [y, m] = calMonth.split("-").map(Number);
    const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;
    const total = new Date(y, m, 0).getDate();
    const cells: (string | null)[] = Array(lead).fill(null);
    for (let d = 1; d <= total; d++) cells.push(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    return cells;
  }, [calMonth]);
  const shiftMonth = (delta: number) => {
    const [y, m] = calMonth.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    setCalMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  };
  const pickDay = (day: string) => {
    setQuery("");
    setSelectedDay(day);
    setMenu(null);
  };

  // 时段分布（弹层里，随过滤联动）
  const hourBars = useMemo(() => {
    const arr = Array(24).fill(0) as number[];
    frames.forEach((f) => {
      if ((!appFilter || f.appId === appFilter) && (!deviceFilter || f.deviceId === deviceFilter))
        arr[new Date(f.capturedAt).getHours()]++;
    });
    return arr;
  }, [frames, appFilter, deviceFilter]);
  const hourMax = Math.max(1, ...hourBars);
  const jumpHour = (h: number) => {
    if (results) return;
    setMenu(null);
    document
      .getElementById(`sec-${String(h).padStart(2, "0")}:00`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // 滚动增量渲染：一次挂太多 <img> 会卡顿，按需追加
  const gridKey = `${selectedDay}|${query.trim()}|${appFilter ?? ""}|${deviceFilter ?? ""}`;
  const { count: gridCount, hasMore, sentinelRef } = useIncrementalGrid(shown.length, gridKey);

  // 已渲染窗口内出现的应用图标（卡片 meta 行显示 logo 用）
  useEffect(() => {
    const ids = [...new Set(shown.slice(0, gridCount).map((f) => f.appId).filter((x): x is string => !!x))];
    requestIcons(ids.slice(0, 40));
  }, [shown, gridCount, requestIcons]);

  // 按小时分组（只分组当前已渲染的窗口）
  const groups = useMemo(() => {
    const m = new Map<string, FrameRow[]>();
    shown.slice(0, gridCount).forEach((f) => {
      const key = results ? f.capturedAt && new Date(f.capturedAt).toLocaleDateString("zh-CN") : fmtHour(f.capturedAt);
      const k = String(key);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(f);
    });
    return [...m.entries()];
  }, [shown, results, gridCount]);

  // 自动归纳动态（对齐安卓端后台增量：应用开着就定期补全今天的事件卡片；
  // 动态页设置里可关，默认开；AI 未配置时 autoRunDay 内部静默跳过）
  useEffect(() => {
    // 自动归纳恒定开启：应用开着就持续把新时间段归纳成卡片
    const tick = async () => {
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

  // 导航栏录制开关（与设置页的启停共用引擎命令）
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
  const [calY, calM] = calMonth.split("-").map(Number);
  const placeholder = PLACEHOLDER[page];

  return (
    <div className="shell">
      <header className="shell-header">
        <img src={logoUrl} className="shell-logo" alt="" />
        <span className="shell-brand">ScreenMemo</span>
        <span className={`hm-rec${recording ? " on" : ""}`}>
          ● {recording ? t("录制中") : t("未录制")} · 今日 {stats?.todayCount ?? 0} {t("帧")}
        </span>
        {stats && (
          <span className="hm-overview" title="使用天数 · 应用数 · 总帧数 · 总占用">
            {stats.dayCount} 天 · {stats.appCount} 应用 · {stats.totalCount} 帧 · {fmtSize(stats.totalSize)}
          </span>
        )}

        {page !== "timeline" && <div className="shell-drag" data-tauri-drag-region />}

        {page === "timeline" && (
          <>
            {results ? (
              <div className="hm-toolbar-hit" style={{ marginLeft: 16 }}>
                搜索「{query.trim()}」<span className="hm-sub">命中 {shown.length} 帧</span>
                <button className="link-quiet" style={{ margin: 0 }} onClick={() => setQuery("")}>
                  清除
                </button>
              </div>
            ) : (
              <div className="hm-dategroup">
                <button
                  className="hm-nav-btn"
                  disabled={!prevDay}
                  onClick={() => prevDay && pickDay(prevDay)}
                  aria-label="前一天"
                >
                  ‹
                </button>
                <div className="hm-dd">
                  <button
                    className={`hm-pill${menu === "date" ? " open" : ""}`}
                    onClick={() => setMenu(menu === "date" ? null : "date")}
                  >
                    <strong>{fmtDay(selectedDay)}</strong>
                    <span className="hm-sub">{daysMap.get(selectedDay) ?? 0} 帧</span>
                    <span className="hm-caret">▾</span>
                  </button>
                  {menu === "date" && (
                    <div className="hm-menu hm-menu-pop">
                      <div className="hm-cal-head">
                        <span className="hm-cal-title">
                          {calY} 年 {calM} 月
                        </span>
                        <button className="hm-nav-btn" onClick={() => shiftMonth(-1)} aria-label="上个月">
                          ‹
                        </button>
                        <button className="hm-nav-btn" onClick={() => shiftMonth(1)} aria-label="下个月">
                          ›
                        </button>
                      </div>
                      <div className="hm-cal-grid">
                        {WEEKDAYS.map((w) => (
                          <span className="hm-cal-w" key={w}>
                            {w}
                          </span>
                        ))}
                        {calCells.map((day, i) =>
                          day ? (
                            <button
                              key={day}
                              className={`hm-cal-d${daysMap.has(day) ? " has" : ""}${
                                day === selectedDay ? " on" : ""
                              }${day === todayStr() ? " today" : ""}`}
                              disabled={!daysMap.has(day) && day !== todayStr()}
                              title={daysMap.has(day) ? `${fmtDay(day)} · ${daysMap.get(day)} 帧` : undefined}
                              onClick={() => pickDay(day)}
                            >
                              {Number(day.slice(8))}
                              {daysMap.has(day) && <i />}
                            </button>
                          ) : (
                            <span key={`e${i}`} />
                          ),
                        )}
                      </div>
                      <div className="hm-sec" style={{ margin: "10px 2px 4px" }}>
                        当日时段
                      </div>
                      <div className="hm-hours">
                        {hourBars.map((c, h) => (
                          <button
                            key={h}
                            className="hm-hour"
                            disabled={!c}
                            title={c ? `${String(h).padStart(2, "0")}:00 · ${c} 帧` : undefined}
                            onClick={() => jumpHour(h)}
                          >
                            <i style={{ height: c ? `${Math.max(12, (c / hourMax) * 100)}%` : "2px" }} />
                          </button>
                        ))}
                      </div>
                      <div className="hm-hours-axis">
                        <span>0</span>
                        <span>6</span>
                        <span>12</span>
                        <span>18</span>
                        <span>24</span>
                      </div>
                    </div>
                  )}
                </div>
                <button
                  className="hm-nav-btn"
                  disabled={!nextDay}
                  onClick={() => nextDay && pickDay(nextDay)}
                  aria-label="后一天"
                >
                  ›
                </button>
                {selectedDay !== todayStr() && (
                  <button className="hm-pill" onClick={() => pickDay(todayStr())}>
                    回到今天
                  </button>
                )}
              </div>
            )}

            {/* 顶栏空白＝窗口拖拽区。Tauri 只认命中元素自身的属性，不冒泡，
                所以必须是一个真实的撑开元素，不能只靠 margin-left:auto。 */}
            <div className="shell-drag" data-tauri-drag-region />

            <div className="hm-dd">
              <button
                className={`hm-pill${menu === "app" ? " open" : ""}${appFilter ? " filter-on" : ""}`}
                onClick={() => setMenu(menu === "app" ? null : "app")}
              >
                {appFilter ? (
                  <>
                    <span className="hm-appicon">
                      {icons[appFilter] ? (
                        <img src={`data:image/png;base64,${icons[appFilter]}`} alt="" />
                      ) : (
                        appName(appFilter).charAt(0)
                      )}
                    </span>
                    {appName(appFilter)}
                  </>
                ) : (
                  "全部应用"
                )}
                <span className="hm-caret">▾</span>
              </button>
              {menu === "app" && (
                <div className="hm-menu hm-menu-right">
                  <button
                    className={`hm-item hm-click${!appFilter ? " on" : ""}`}
                    onClick={() => {
                      setAppFilter(null);
                      setMenu(null);
                    }}
                  >
                    <span className="hm-item-name">全部应用</span>
                  </button>
                  {topApps.map(([id, count]) => (
                    <button
                      className={`hm-item hm-click${appFilter === id ? " on" : ""}`}
                      key={id}
                      onClick={() => {
                        setAppFilter(appFilter === id ? null : id);
                        setMenu(null);
                      }}
                    >
                      <span className="hm-appicon">
                        {icons[id] ? <img src={`data:image/png;base64,${icons[id]}`} alt="" /> : appName(id).charAt(0)}
                      </span>
                      <span className="hm-item-name">{appName(id)}</span>
                      <span className="hm-count">{count}</span>
                    </button>
                  ))}
                  {topApps.length === 0 && <div className="hm-menu-empty">这一天没有应用记录</div>}
                </div>
              )}
            </div>

            {devices.length > 1 && (
              <div className="hm-dd">
                <button
                  className={`hm-pill${menu === "device" ? " open" : ""}${deviceFilter ? " filter-on" : ""}`}
                  onClick={() => setMenu(menu === "device" ? null : "device")}
                >
                  {deviceFilter ? devices.find((d) => d.id === deviceFilter)?.name ?? "设备" : "全部设备"}
                  <span className="hm-caret">▾</span>
                </button>
                {menu === "device" && (
                  <div className="hm-menu hm-menu-right">
                    <button
                      className={`hm-item hm-click${!deviceFilter ? " on" : ""}`}
                      onClick={() => {
                        setDeviceFilter(null);
                        setMenu(null);
                      }}
                    >
                      <span className="hm-item-name">全部设备</span>
                    </button>
                    {devices.map((d) => (
                      <button
                        className={`hm-item hm-click${deviceFilter === d.id ? " on" : ""}`}
                        key={d.id}
                        onClick={() => {
                          setDeviceFilter(deviceFilter === d.id ? null : d.id);
                          setMenu(null);
                        }}
                      >
                        <span>{d.platform === "macos" || d.platform === "windows" ? "💻" : "📱"}</span>
                        <span className="hm-item-name">{d.name}</span>
                        <span className="hm-count">{d.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="hm-search">
              <svg width="14" height="14" viewBox="0 0 20 20" aria-hidden>
                <circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
                <path d="M13.5 13.5 L17.5 17.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索屏幕记忆…"
                spellCheck={false}
              />
              <span className="kbd kbd-quiet">⌘K</span>
            </div>
          </>
        )}
      </header>

      <div className="hm-body">
        <aside className="nav-side">
          {NAV_SECTIONS.map((sec) => (
            <div key={sec.title}>
              <div className="hm-sec">{t(sec.title)}</div>
              {sec.items.map((it) => (
                <button
                  key={it.key}
                  className={`nav-item${page === it.key ? " on" : ""}`}
                  onClick={() => setPage(it.key)}
                >
                  <NavIcon d={ICONS[it.key]} />
                  <span className="nav-label">{t(it.label)}</span>
                  {it.soon && <span className="nav-soon">{t("规划中")}</span>}
                </button>
              ))}
            </div>
          ))}
          <div className="nav-bottom">
            {/* 批量补全/重建在模块里跑，跟页面无关——放这里，切到哪一页都知道后台在动 */}
            {dynRt.batch && (
              <button
                className="nav-running"
                title={dynRt.batch.ticker || "正在处理动态"}
                onClick={() => setPage("dynamics")}
              >
                <span className="ai-tool-spin" />
                <span className="nav-label">
                  {dynRt.batch.cancelling
                    ? "停止中"
                    : dynRt.batch.kind === "rebuild"
                      ? "重建中"
                      : "补全中"}{" "}
                  {!dynRt.batch.cancelling && dynRt.batch.progress.segTotal > 0
                    ? `${dynRt.batch.progress.segDone + 1}/${dynRt.batch.progress.segTotal}`
                    : ""}
                </span>
              </button>
            )}
            <div className="nav-rec" title={recording ? "点击停止录制" : "点击开始录制"}>
              <span className={`st-dot${recording ? " on" : ""}`} />
              <span className="nav-label">{engineBusy ? t("处理中…") : recording ? t("录制中") : t("未录制")}</span>
              <label className="sw sw-sm">
                <input type="checkbox" checked={recording} disabled={engineBusy} onChange={toggleRecording} />
                <i />
              </label>
            </div>
            <button className={`nav-item${page === "settings" ? " on" : ""}`} onClick={() => setPage("settings")}>
              <NavIcon d={ICONS.settings} />
              <span className="nav-label">{t("设置")}</span>
            </button>
          </div>
        </aside>

        {page === "timeline" && (
          <main className="hm-canvas">
            {groups.length === 0 &&
              (() => {
                const filteredOut = !results && (appFilter || deviceFilter) && (results ?? frames).length > 0;
                return (
                  <div className="hm-empty">
                    <p style={{ fontWeight: 500, marginBottom: 6 }}>
                      {results ? "没有找到匹配的画面" : filteredOut ? "当前过滤条件下没有帧" : "这一天还没有记录"}
                    </p>
                    <p className="hm-sub">
                      {results
                        ? "换个词试试——OCR 已索引画面里的所有文字。"
                        : filteredOut
                          ? "这一天有记录，只是被应用/设备过滤挡住了。"
                          : recording
                            ? "引擎正在记录，稍等片刻就会出现新的帧。"
                            : "到「设置」里开始录制，这里会持续出现你的屏幕记忆。"}
                    </p>
                    {filteredOut && (
                      <button
                        className="btn"
                        style={{ marginTop: 18 }}
                        onClick={() => {
                          setAppFilter(null);
                          setDeviceFilter(null);
                        }}
                      >
                        清除过滤
                      </button>
                    )}
                    {!results && !filteredOut && !recording && (
                      <button className="btn btn-primary" style={{ marginTop: 18 }} onClick={() => setPage("settings")}>
                        去开始录制
                      </button>
                    )}
                  </div>
                );
              })()}
            {groups.map(([label, list]) => (
              <section key={label} id={results ? undefined : `sec-${label}`}>
                <div className="hm-datehead">
                  {label}
                  <span className="hm-sub">{list.length} 帧</span>
                </div>
                <div className="hm-grid">
                  {list.map((f) => (
                    <div
                      className="hm-card"
                      key={f.id}
                      onClick={() => setViewer(f)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => e.key === "Enter" && setViewer(f)}
                    >
                      <FrameThumbnail frame={f} maxDim={480} />
                      <button
                        className={`hm-star${f.starred ? " on" : ""}`}
                        title={f.starred ? "取消收藏" : "收藏"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleStar(f);
                        }}
                      >
                        {f.starred ? "★" : "☆"}
                      </button>
                      <span className="hm-card-meta">
                        <span className="hm-card-app" title={appName(f.appId)}>
                          {f.appId && icons[f.appId] ? (
                            <img className="hm-card-appicon" src={`data:image/png;base64,${icons[f.appId]}`} alt="" />
                          ) : (
                            <span className="hm-card-appletter">{appName(f.appId).charAt(0)}</span>
                          )}
                        </span>
                        <span>
                          {fmtSize(f.fileSize)} · {fmtTime(f.capturedAt)}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
            {hasMore && (
              <div className="hm-more" ref={sentinelRef}>
                已显示 {gridCount} / {shown.length} 帧，继续滚动加载…
              </div>
            )}
          </main>
        )}

        {page === "apps" && (
          <main className="hm-canvas">
            <Apps appName={appName} icons={icons} requestIcons={requestIcons} onOpenFrame={setViewer} />
          </main>
        )}

        {page === "favorites" && (
          <main className="hm-canvas">
            <Favorites
              frames={favFrames}
              appName={appName}
              icons={icons}
              onOpen={setViewer}
              onUnstar={toggleStar}
            />
          </main>
        )}

        {page === "dynamics" && (
          <main className="hm-canvas">
            <Dynamics appName={appName} icons={icons} requestIcons={requestIcons} onOpenFrame={setViewer} onGoAi={() => setPage("ai")} />
          </main>
        )}

        {page === "ai" && (
          <main className="page-canvas">
            <Ai appName={appName} icons={icons} onOpenFrame={setViewer} />
          </main>
        )}

        {page === "settings" && (
          <main className="page-canvas">
            <Settings engine={engine} onEngine={setEngine} apps={apps} icons={icons} requestIcons={requestIcons} />
          </main>
        )}

        {page === "storage" && (
          <main className="page-canvas">
            <div className="st-page">
              <h1 className="st-title">存储</h1>
              <section className="card st-card">
                <div className="st-card-head">数据位置</div>
                <div className="st-row">
                  <div className="st-row-main">
                    <div className="st-row-title">本地数据目录</div>
                    <div className="st-row-desc ob-path">{dataDir || "…"}</div>
                  </div>
                  <button className="btn" onClick={() => invoke("open_data_dir").catch(() => {})}>
                    打开
                  </button>
                </div>
              </section>
              <section className="card st-card">
                <div className="st-card-head">设备与记录</div>
                {devices.map((d) => (
                  <div className="st-row" key={d.id}>
                    <div className="st-row-main">
                      <div className="st-row-title">
                        {d.platform === "macos" || d.platform === "windows" ? "💻 " : "📱 "}
                        {d.name}
                      </div>
                      <div className="st-row-desc">{d.platform}</div>
                    </div>
                    <span className="st-row-value">{d.count} 帧</span>
                  </div>
                ))}
                <div className="st-row">
                  <div className="st-row-main">
                    <div className="st-row-title">全部记录</div>
                  </div>
                  <span className="st-row-value">
                    {stats?.totalCount ?? 0} 帧 · {fmtSize(stats?.totalSize ?? 0)}
                  </span>
                </div>
              </section>
              <StorageViz appName={appName} icons={icons} requestIcons={requestIcons} />
              <HistoryMaintenance />
            </div>
          </main>
        )}

        {placeholder && (
          <main className="page-canvas">
            <div className="st-page ph-page">
              <div className="ph-icon">
                <NavIcon d={ICONS[page]} />
              </div>
              <h1 className="st-title" style={{ marginBottom: 4 }}>
                {placeholder.title} <span className="tag tag-accent">规划中</span>
              </h1>
              <p className="ph-desc">{placeholder.desc}</p>
              <ul className="ph-points">
                {placeholder.points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          </main>
        )}
      </div>

      <footer className="shell-footer">
        <span style={{ color: recording ? "var(--success)" : "var(--text-muted)" }}>●</span>
        <span>
          {recording ? t("引擎运行中") : hbStale ? t("引擎无响应（心跳超时）") : t("引擎未运行")}
        </span>
        <span className="hm-sub" style={{ marginLeft: 8 }}>
          共 {stats?.totalCount ?? 0} 帧
        </span>
        <button
          className="link-quiet"
          onClick={() => {
            localStorage.removeItem(ONBOARD_KEY);
            location.reload();
          }}
        >
          重新查看引导
        </button>
      </footer>

      {viewer && (
        <div className="hm-viewer" onClick={() => setViewer(null)}>
          <div className="hm-viewer-body" role="dialog" aria-modal="true" aria-label="查看截图" onClick={(e) => e.stopPropagation()}>
            <ViewerImage frame={viewer} highlight={results ? query.trim() : ""} />
            <div className="hm-viewer-side">
              <div className="hm-viewer-head">
                <div>
                  <p className="hm-viewer-title">{appName(viewer.appId)}</p>
                  <p className="hm-sub">
                    {new Date(viewer.capturedAt).toLocaleString("zh-CN", { hour12: false })}
                  </p>
                </div>
                <button
                  className={`hm-star hm-star-lg${viewer.starred ? " on" : ""}`}
                  title={viewer.starred ? "取消收藏" : "收藏"}
                  onClick={() => toggleStar(viewer)}
                >
                  {viewer.starred ? "★" : "☆"}
                </button>
              </div>
              <textarea
                className="hm-note"
                key={viewer.id}
                defaultValue={viewer.note ?? ""}
                placeholder="写句备注（会进入全文检索）…"
                spellCheck={false}
                onBlur={(e) => {
                  if ((viewer.note ?? "") !== e.target.value) saveNote(viewer, e.target.value);
                }}
              />
              {viewer.aiDescription?.trim() && (
                <section className="hm-viewer-ai-description">
                  <div className="hm-viewer-ai-headline">
                    <AiProviderLogo provider={viewer.aiProvider} model={viewer.aiModel} size={20} />
                    <div>
                      <div className="hm-viewer-section-title">AI 图片描述</div>
                      {(viewer.aiModel || viewer.aiProvider) && (
                        <div className="hm-viewer-ai-model">
                          {[viewer.aiProvider, viewer.aiModel].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                  </div>
                  <div>{viewer.aiDescription}</div>
                </section>
              )}
              <button className="btn" onClick={() => setViewer(null)}>
                关闭 <span className="kbd kbd-quiet">Esc</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 查看器大图：搜索态下把命中查询词的 OCR 文本块画成黄色高亮框。
 *  坐标是原图像素系——按图片自然尺寸换算成百分比铺在图上（img 保持宽高比，
 *  容器紧贴 img 实际显示区域，百分比天然对齐）。 */
function ViewerImage({ frame, highlight }: { frame: FrameRow; highlight: string }) {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [revealed, setRevealed] = useState(false);
  const protection = useMediaProtection();
  const privateMatch = protection.privacyMode && isPrivateFrame(frame);
  const nsfwMatch = protection.nsfwProtection && isNsfwFrame(frame);
  const protectedFrame = privateMatch || nsfwMatch;
  const concealed = protectedFrame && !revealed;

  useEffect(() => {
    setNatural(null);
    setBaseSize(null);
    setZoom(1);
    setRevealed(false);
  }, [frame.id]);

  const boxes = useMemo(() => {
    const q = highlight.toLowerCase();
    if (!q || !natural) return [];
    return parseRegions(frame.ocrRegions).filter(([, , , , text]) => text.toLowerCase().includes(q));
  }, [frame.ocrRegions, highlight, natural]);

  const setClampedZoom = (value: number) => setZoom(Math.min(4, Math.max(0.5, Math.round(value * 4) / 4)));
  const protectedLabel = privateMatch && nsfwMatch ? "隐私与 NSFW 保护" : privateMatch ? "隐私模式" : "NSFW 保护";

  return (
    <div className="hm-viewer-media">
      <div className="hm-viewer-zoombar">
        <div className="hm-viewer-protection">
          {protectedFrame && (
            <>
              <span>{protectedLabel}{concealed ? "已模糊" : "已显示"}</span>
              <button className="hm-zoom-btn hm-reveal-btn" type="button" onClick={() => setRevealed((value) => !value)}>
                {concealed ? "显示原图" : "重新模糊"}
              </button>
            </>
          )}
        </div>
        <div className="hm-viewer-zoom-controls" aria-label="图片缩放">
          <button className="hm-zoom-btn" type="button" aria-label="缩小" disabled={zoom <= 0.5} onClick={() => setClampedZoom(zoom - 0.25)}>
            −
          </button>
          <button className="hm-zoom-value" type="button" title="恢复适应窗口" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button className="hm-zoom-btn" type="button" aria-label="放大" disabled={zoom >= 4} onClick={() => setClampedZoom(zoom + 0.25)}>
            +
          </button>
        </div>
      </div>
      <div
        className="hm-viewer-imgscroll scroll-slim"
        onWheel={(event) => {
          if (!event.ctrlKey && !event.metaKey) return;
          event.preventDefault();
          setClampedZoom(zoom + (event.deltaY < 0 ? 0.25 : -0.25));
        }}
      >
        <span
          className={`hm-viewer-imgwrap${baseSize ? " sized" : ""}${concealed ? " concealed" : ""}`}
          style={baseSize ? { width: baseSize.w * zoom, height: baseSize.h * zoom } : undefined}
          onDoubleClick={() => setZoom((value) => (value === 1 ? 2 : 1))}
        >
          <img
            className={`hm-viewer-image${privateMatch ? " frame-private" : ""}${nsfwMatch ? " frame-nsfw" : ""}${concealed ? " concealed" : ""}`}
            src={convertFileSrc(frame.absPath)}
            alt=""
            style={baseSize ? { width: baseSize.w * zoom, height: baseSize.h * zoom } : undefined}
            onLoad={(e) => {
              const image = e.currentTarget;
              setNatural({ w: image.naturalWidth, h: image.naturalHeight });
              requestAnimationFrame(() => {
                const rect = image.getBoundingClientRect();
                setBaseSize({ w: rect.width, h: rect.height });
              });
            }}
          />
          {natural &&
            boxes.map(([x, y, w, h], i) => (
              <span
                className="hm-hitbox"
                key={i}
                style={{
                  left: `${(x / natural.w) * 100}%`,
                  top: `${(y / natural.h) * 100}%`,
                  width: `${(w / natural.w) * 100}%`,
                  height: `${(h / natural.h) * 100}%`,
                }}
              />
            ))}
        </span>
      </div>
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
