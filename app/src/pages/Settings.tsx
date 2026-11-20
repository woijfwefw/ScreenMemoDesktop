import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppWindow,
  ArrowRight,
  Globe,
  ScanText,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "../ui/Button";
import { invoke } from "../platform";
import { useThemePref } from "../theme";
import { currentLang, langPref, setLangPref, tf, useT, type LangPref } from "../i18n";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { NumField } from "../ui/NumField";
import { AiIntegrationsCard } from "./ai/AiIntegrations";
import { useAiSettings } from "../ai/settingsStore";
import { PRESET_CARDS } from "../ai/presets";
import { AiServicesSection } from "../settings/ai/AiServicesSection";
import { BrowserAiToggle, BROWSER_AI_SEARCH_ENTRIES } from "../settings/ai/BrowserAiToggle";
import { updateMediaProtection, useMediaProtection } from "../mediaPrivacy";
import { AppScope } from "../settings/AppScope";
import { BrowserSection, refreshBrowserAlert, useBrowserAlert } from "../settings/BrowserSection";
import { BROWSER_SEARCH_ENTRIES } from "../settings/browserSearchEntries";
import { Group, Row, Status, ThemePicker } from "../settings/parts";
import { AiAssistantIcon } from "../shell/AiIcon";
import { loginItemActionLabel, loginItemProblemText } from "../shell/LoginItemSync";
import { errorText } from "../settings/browserModel";
import { startVisiblePolling, watchScreenPermission } from "../refreshPolicy";
import {
  CATEGORIES,
  SECTION_EVENT,
  matchesDoc,
  normalizeQuery,
  parseSectionDetail,
  readSection,
  setSettingsSearching,
  takePendingAnchor,
  writeSection,
  type SearchDoc,
  type SettingsCategory,
} from "../settings/model";
import "../settings/settings.css";

export type EngineStatus = { running: boolean; pid: number | null; lastHeartbeatMs: number | null };
/** 登录项（开机启动）在系统里的状态，主进程 engine_settings 返回 */
export type LoginItemStatus =
  | "ok"
  | "off"
  | "disabled-by-system"
  | "requires-approval"
  | "not-found"
  | "dev"
  | "unsupported"
  | "error";
export type LoginItemState = {
  supported: boolean;
  registered: boolean;
  /** 系统里是否允许（Windows「启动应用」/ macOS「登录项」）；查不到时 null */
  approvedBySystem: boolean | null;
  status: LoginItemStatus;
  reason?: string;
};
export type EngineSettings = {
  captureIntervalMs: number;
  phashThreshold: number;
  autoStart: boolean;
  /** 关闭 ScreenMemo 时一起停止采集引擎；旧主进程不返回这个字段 */
  stopOnQuit?: boolean;
  /** 登录系统时在后台开始录制（生效值）；旧主进程不返回这几个字段 */
  openAtLogin?: boolean;
  /** 用户已经看到过这个选择（引导里的复选框，或升级后的一次性提示） */
  openAtLoginAck?: boolean;
  loginItem?: LoginItemState;
};

/** 登录项相关的字段只经 set_open_at_login 改，不随 save_engine_settings 回写 */
const engineSettingsToSave = ({ openAtLogin: _a, openAtLoginAck: _b, loginItem: _c, ...rest }: EngineSettings) => rest;

const IS_MAC = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

/* 录制引擎分组的文案（中文即 key，英文在 i18n.ts）。Windows 说「通知区域」，macOS 说「菜单栏」 */
const OPEN_AT_LOGIN_DESC_WIN =
  "登录电脑后只启动录制，不打开窗口，占用内存最少；通知区域会显示录制图标。需要时再点开 ScreenMemo。";
const OPEN_AT_LOGIN_DESC_MAC =
  "登录电脑后只启动录制，不打开窗口，占用内存最少；菜单栏会显示录制图标。需要时再点开 ScreenMemo。";
const AUTOSTART_DESC = "点开 ScreenMemo 时如果没在录制，就自动开始（需已授权屏幕录制）。";
const STOP_ON_QUIT_ON = "关掉窗口时一起停止录制。";
const STOP_ON_QUIT_OFF_WIN = "关掉窗口后继续在后台录制，可从通知区域的录制图标停止。";
const STOP_ON_QUIT_OFF_MAC = "关掉窗口后继续在后台录制，可从菜单栏的录制图标停止。";
const STOP_ON_QUIT_WITH_LOGIN = "已开启「登录时后台录制」：关窗口会停止录制，直到下次登录或再次打开 ScreenMemo。";
type AppInfo = { id: string; name: string; path?: string | null };
type OcrStatus = { backend: string; ready: boolean; pendingReocr: number };
type QualitySettings = {
  imageFormat?: string | null;
  imageQuality?: number | null;
  useTargetSize?: boolean | null;
  targetSizeKb?: number | null;
};
type DynamicsSettings = {
  segmentDurationSec?: number | null;
  segmentSampleIntervalSec?: number | null;
  mergeEnabled?: boolean | null;
  mergeMaxSpanSec?: number | null;
  mergeMaxGapSec?: number | null;
  mergeMaxImages?: number | null;
  mergeMaxEvents?: number | null;
};

const INTERVALS = [1000, 2000, 3000, 5000, 10000, 15000, 30000, 60000];
const DEDUPE = [
  { v: 6, label: "保守", desc: "画面稍有变化就记录，帧数多、更完整" },
  { v: 12, label: "均衡（默认）", desc: "过滤静止画面，保留有效变化" },
  { v: 20, label: "激进", desc: "只记录明显变化，最省空间" },
];

const CAT_ICON: Record<SettingsCategory, LucideIcon> = {
  general: SlidersHorizontal,
  recording: Video,
  scope: AppWindow,
  browser: Globe,
  privacy: ShieldCheck,
  ocr: ScanText,
  // 和侧栏「AI 助手」同一个图标
  ai: AiAssistantIcon,
};

/**
 * 一项可搜索的设置。行（node）在分类页和搜索结果里是同一个元素；
 * 复合块（应用列表 / 提供商 / Skills / MCP）在搜索结果里显示成跳转行（jump = 锚点 id）。
 */
type Entry = SearchDoc & {
  id: string;
  cat: SettingsCategory;
  /** 条件显示：false 时既不渲染也不参与搜索（例如合并参数只在开启合并时出现） */
  show?: boolean;
  node?: ReactNode;
  jump?: string;
};

/** 中文量词后缀（个 / 张）：英文界面不显示，数字框宽度不变、右缘仍对齐 */
const zhUnit = (unit: string) => (currentLang() === "en" ? undefined : unit);

/** 设置页挂在 App 的 .page-canvas 里，由它负责滚动；这里不写死类名，往上找第一个可滚动的祖先 */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p;
  }
  return null;
}

export default function Settings({
  engine,
  onEngine,
  apps,
  icons,
  requestIcons,
}: {
  engine: EngineStatus | null;
  onEngine: (s: EngineStatus) => void;
  apps: AppInfo[];
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
}) {
  const [settings, setSettings] = useState<EngineSettings | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perm, setPerm] = useState<boolean | null>(null);
  const [ocr, setOcr] = useState<OcrStatus | null>(null);
  const [ocrModel, setOcrModel] = useState<string>("");

  useEffect(() => {
    invoke<string>("ocr_model").then(setOcrModel).catch(() => {});
  }, []);
  const [quality, setQuality] = useState<QualitySettings | null>(null);
  const [dyn, setDyn] = useState<DynamicsSettings | null>(null);

  useEffect(() => {
    invoke<DynamicsSettings>("dynamics_settings").then(setDyn).catch(() => setDyn({}));
  }, []);
  const saveDyn = (patch: Partial<DynamicsSettings>) => {
    const next = { ...(dyn ?? {}), ...patch };
    setDyn(next);
    invoke("save_dynamics_settings", { settings: next }).catch(() => {});
  };

  useEffect(() => {
    invoke<QualitySettings>("quality_settings").then(setQuality).catch(() => setQuality({}));
  }, []);
  const saveQuality = (patch: Partial<QualitySettings>) => {
    const next = { ...(quality ?? {}), ...patch };
    setQuality(next);
    invoke("save_quality_settings", { settings: next }).catch(() => {});
  };

  // OCR 引擎状态（PP-OCRv5 就绪进度 + 旧帧重识别余量），5 秒一次；窗口隐藏 / 最小化时不轮询（每次都要在主进程开库数一遍），
  // 变回可见立刻刷新一次。值没变就保留旧对象：每 5 秒的轮询不该让整页（含上百行的应用列表）重渲染
  useEffect(
    () =>
      startVisiblePolling(() => {
        invoke<OcrStatus>("ocr_status")
          .then((s) =>
            setOcr((prev) =>
              prev && prev.backend === s.backend && prev.ready === s.ready && prev.pendingReocr === s.pendingReocr ? prev : s,
            ),
          )
          .catch(() => {});
      }, 5000),
    [],
  );

  // 排除集合的最新值：让 saveExcluded / toggleApp 保持引用稳定（AppScope 是 memo 组件）
  const excludedRef = useRef<Set<string>>(excluded);
  useEffect(() => {
    invoke<EngineSettings>("engine_settings").then(setSettings).catch(() => {});
    invoke<string[]>("load_capture_rules")
      .then((list) => {
        const next = new Set(list);
        excludedRef.current = next;
        setExcluded(next);
      })
      .catch(() => {});
  }, []);

  // 登录项的系统状态：用户点〔打开启动应用设置〕/〔打开系统设置〕去系统里改完回来，窗口重新获得焦点 / 变为可见时重读一次。
  // 只合并登录项那两个字段，不覆盖正在保存的其他设置；正在切换开关时不读（以 set_open_at_login 的返回为准）
  const loginBusyRef = useRef(false);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "hidden" || loginBusyRef.current) return;
      invoke<EngineSettings>("engine_settings")
        .then((s) => {
          if (!s || loginBusyRef.current) return;
          setSettings((prev) =>
            prev &&
            (prev.openAtLogin !== s.openAtLogin || JSON.stringify(prev.loginItem) !== JSON.stringify(s.loginItem))
              ? { ...prev, openAtLogin: s.openAtLogin, loginItem: s.loginItem }
              : prev,
          );
        })
        .catch(() => {});
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  // 屏幕录制权限：每问一次都经主进程的原生助手，问个不停助手就永远释放不了。打开时、窗口重新获得焦点 / 变回可见时各问一次；
  // 只有 macOS 在还没授权时每 3 秒再问（用户可能正开着系统设置去授权），授权了就停；窗口隐藏时不问（见 watchScreenPermission）
  useEffect(
    () =>
      watchScreenPermission(() => invoke<boolean>("screen_permission_granted"), setPerm, { poll: IS_MAC, intervalMs: 3000 }),
    [],
  );

  const saveSettings = useCallback((next: EngineSettings) => {
    setSettings(next);
    invoke("save_engine_settings", { settings: engineSettingsToSave(next) }).catch(() => {});
  }, []);

  // 登录时后台录制：主进程写 config、改登录项，返回新的 engine_settings（打开时 stop_on_quit 一并变成关）
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const setOpenAtLogin = async (enabled: boolean) => {
    if (loginBusy || !settings) return;
    const before = settings;
    loginBusyRef.current = true;
    setLoginBusy(true);
    setLoginError(null);
    setSettings({ ...before, openAtLogin: enabled });
    try {
      setSettings(await invoke<EngineSettings>("set_open_at_login", { enabled }));
    } catch (e) {
      setSettings(before);
      // 去掉 Electron IPC 的外壳（Error invoking remote method …: Error:），只留主进程给的原因
      setLoginError(errorText(e) || t("未知错误"));
    } finally {
      loginBusyRef.current = false;
      setLoginBusy(false);
    }
  };

  const toggleEngine = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const st = await invoke<EngineStatus>(engine?.running ? "stop_engine" : "start_engine");
      onEngine(st);
    } catch (e) {
      // WebView 里 alert() 是空操作，错误要渲染在页面里
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveExcluded = useCallback((next: Set<string>) => {
    excludedRef.current = next;
    setExcluded(next);
    invoke("save_capture_rules", { excluded: [...next] }).catch(() => {});
  }, []);
  const toggleApp = useCallback(
    (id: string) => {
      const next = new Set(excludedRef.current);
      next.has(id) ? next.delete(id) : next.add(id);
      saveExcluded(next);
    },
    [saveExcluded],
  );

  const shownApps = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? apps.filter((a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
      : apps;
  }, [apps, filter]);

  const hbAge =
    engine?.lastHeartbeatMs != null ? Math.max(0, Math.round((Date.now() - engine.lastHeartbeatMs) / 1000)) : null;

  const t = useT();
  // 订阅主题 store：侧栏的主题按钮在设置页也能点，预览卡要跟着变
  const theme = useThemePref();
  const [lang, setLang] = useState<LangPref>(langPref());
  const mediaProtection = useMediaProtection();
  // AI 设置走共享 store（设置页、AI 页、动态页看到的是同一份）
  const aiLoaded = useAiSettings() != null;
  // 「浏览器」导航项的警示点：按网站排除的承诺失效时才亮。进设置页算一次，浏览器分类打开时随连接状态轮询更新
  const browserAlertOn = useBrowserAlert();
  useEffect(() => {
    void refreshBrowserAlert();
  }, []);

  /* ---------------- 导航、搜索与滚动 ---------------- */

  const [cat, setCat] = useState<SettingsCategory>(readSection);
  const [query, setQuery] = useState("");
  const terms = normalizeQuery(query);
  const searching = terms.length > 0;
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  /** 切换完成后要滚到哪：anchor = 锚点 id，null = 回到顶部；focus = 把焦点移到目标（触发按钮会随搜索结果一起卸载）；
   *  n 让重复点同一项也能触发 */
  // 别的页面带着锚点跳过来（openSettingsSection(id, anchor)）而设置页当时还没挂载：挂载后滚过去
  const [scrollReq, setScrollReq] = useState<{ anchor: string | null; focus: boolean; n: number } | null>(() => {
    const anchor = takePendingAnchor();
    return anchor ? { anchor, focus: true, n: 1 } : null;
  });

  const go = useCallback((next: SettingsCategory, anchor?: string, focus = false) => {
    setCat(next);
    writeSection(next);
    setQuery("");
    setScrollReq((r) => ({ anchor: anchor ?? null, focus, n: (r?.n ?? 0) + 1 }));
  }, []);

  // 只为可见前 40 行拉图标，滚动继续用首字母兜底；应用列表只在「记录范围」里出现，别处不拉
  const scopeVisible = cat === "scope" && !searching;
  useEffect(() => {
    if (scopeVisible) requestIcons(shownApps.slice(0, 40).map((a) => a.id));
  }, [scopeVisible, shownApps, requestIcons]);

  // 切分类 / 跳到锚点：DOM 提交后再滚，否则目标块还没渲染。
  // AI 的用途 / 服务分组要等设置读回才渲染：目标还不在且设置没读回，就等读回后再处理这一次请求
  const handledScroll = useRef(0);
  useEffect(() => {
    if (!scrollReq || handledScroll.current === scrollReq.n) return;
    const want = scrollReq.anchor;
    if (want && !aiLoaded && want.startsWith("set-") && !document.getElementById(want)) return;
    handledScroll.current = scrollReq.n;
    // Skills 与 MCP 是 AiIntegrationsCard 渲染的两个兄弟 .st-card，没有各自的 id：落到外包层里的第 n 张卡上
    const card = (host: string, i: number) =>
      document.querySelectorAll<HTMLElement>(`#${host} > .st-card`)[i] ?? document.getElementById(host);
    const el = !want
      ? null
      : want === "set-b-providers" // 旧锚点：提供商 → 模型服务
        ? document.getElementById("set-b-ai-services")
        : want === "set-b-skills"
          ? card("set-b-ai-integrations", 0)
          : want === "set-b-mcp"
            ? card("set-b-ai-integrations", 1)
            : document.getElementById(want);
    // 从搜索结果跳过来时，点的按钮已经随结果一起卸载、焦点掉回 <body>：把焦点放到目标上，
    // 下一次 Tab 从目标块继续，而不是从侧栏重新开始（目标已经滚好了，聚焦时不再滚）
    const focusTarget = (target: HTMLElement | null) => {
      if (!scrollReq.focus || !target) return;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.dataset.setFocusTarget = "";
      target.focus({ preventScroll: true });
    };
    if (el) {
      el.scrollIntoView({ block: "start" });
      focusTarget(el);
      el.classList.remove("set-flash");
      void el.offsetWidth; // 重新触发高亮动画
      el.classList.add("set-flash");
      const timer = window.setTimeout(() => el.classList.remove("set-flash"), 1400);
      return () => window.clearTimeout(timer);
    }
    const scroller = scrollParent(rootRef.current);
    if (scroller && scroller.scrollTop > 0) scroller.scrollTop = 0;
    focusTarget(headRef.current);
  }, [scrollReq, aiLoaded]);

  // 其他页面通过 openSettingsSection() 直接跳到某个分类
  useEffect(() => {
    const onSection = (e: Event) => {
      const detail = parseSectionDetail((e as CustomEvent).detail);
      if (!detail) return;
      takePendingAnchor(); // 已经开着：这里直接跳，不留给下次挂载
      go(detail.id, detail.anchor, !!detail.anchor);
    };
    window.addEventListener(SECTION_EVENT, onSection);
    return () => window.removeEventListener(SECTION_EVENT, onSection);
  }, [go]);

  // Ctrl/⌘+F 聚焦设置搜索（全局 Ctrl+K 仍是屏幕记忆搜索）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === "KeyF" || e.key.toLowerCase() === "f")) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onQuery = (q: string) => {
    // 结果集变了就回到顶部（先滚再换内容即可，不必等提交）
    if (normalizeQuery(q).join(" ") !== normalizeQuery(query).join(" ")) {
      const scroller = scrollParent(rootRef.current);
      if (scroller && scroller.scrollTop > 0) scroller.scrollTop = 0;
    }
    setQuery(q);
  };

  /* ---------------- 各项设置（数据 + 行） ---------------- */

  // 设置还没读回来时开关一律显示「关 + 禁用」，读回来后换 key 重新挂载：
  // 不会先按缺省值画成「开」、再用弹簧动画翻成「关」
  const dynReady = dyn != null;
  const mergeOn = dyn?.mergeEnabled ?? true;
  /** 合并参数行：读回设置且合并开着才出现（读回前不先画出来再收起） */
  const mergeRows = dynReady && mergeOn;
  const useTarget = !!quality?.useTargetSize;
  const fmt = quality?.imageFormat ?? "webp";
  const recorded = apps.reduce((n, a) => (excluded.has(a.id) ? n : n + 1), 0);

  // 被开关藏起来的子项不参与搜索；它们的关键词并到上一级开关里，搜「跨度」「格式」仍能找到那个开关
  const MERGE_CHILD_KEYS =
    "合并后最长跨度 跨度 时长 连锁 最大时间间隔 间隔 空档 最多原始事件数 事件 最大图片数 图片 采样 帧 数量 分钟 span gap events images";
  const QUALITY_CHILD_KEYS = "图片格式 格式 WebP JPEG PNG 无损 有损 质量 清晰度 format quality";

  // 「登录系统时在后台开始录制」这一行：按登录项在系统里的实际状态补一句说明，必要时给一个去系统设置的按钮
  const loginItem = settings?.loginItem;
  const loginStatus = loginItem?.status;
  /** 开关不可用：开发版从不注册登录项；系统不支持 */
  const loginLocked = loginStatus === "dev" || loginStatus === "unsupported" || loginItem?.supported === false;
  const loginNote: string | null =
    settings && settings.openAtLogin === undefined
      ? t("重启 ScreenMemo 后才能使用这个选项")
      : loginStatus === "dev"
        ? t("开发版不会注册开机启动。")
        : loginLocked
          ? t("这个系统不支持登录时启动。")
          : // 被系统关掉 / 需要批准 / 注册失败 / 找不到登录项（文案和升级提示共用）
            (loginItemProblemText(loginItem, IS_MAC) ??
            (IS_MAC && settings?.openAtLogin && perm === false
              ? t("尚未授权屏幕录制，登录时不会开始录制。")
              : null));
  /** 被系统拦下时给的跳转按钮文字（已翻译；open_login_item_settings 打开对应的系统设置页） */
  const loginAction = loginLocked ? null : loginItemActionLabel(loginItem, IS_MAC);
  const openAtLoginDesc = (
    <>
      {t(IS_MAC ? OPEN_AT_LOGIN_DESC_MAC : OPEN_AT_LOGIN_DESC_WIN)}
      {loginNote && (
        <span className="set-row-desc-note" style={{ display: "block", marginTop: 2 }}>
          {loginNote}
        </span>
      )}
    </>
  );

  const entries: Entry[] = [
    // —— 通用
    {
      id: "theme",
      cat: "general",
      group: "外观",
      title: "主题",
      desc: "选择浅色、深色，或跟随系统自动切换",
      keywords: "主题 外观 配色 颜色 暗色 夜间 深色 浅色 跟随系统 theme dark light appearance",
      node: (
        <Row id="theme" title={t("主题")} desc={t("选择浅色、深色，或跟随系统自动切换")} stack>
          <ThemePicker
            value={theme}
            label={t("主题")}
            options={[
              { value: "light", label: t("浅色") },
              { value: "dark", label: t("深色") },
              { value: "auto", label: t("跟随系统") },
            ]}
          />
        </Row>
      ),
    },
    {
      id: "lang",
      cat: "general",
      group: "外观",
      title: "语言 / Language",
      desc: "界面显示语言",
      keywords: "中文 英文 English Chinese language 语言",
      node: (
        <Row id="lang" title={currentLang() === "en" ? "Language" : "语言 / Language"} desc={t("界面显示语言")}>
          <Select
            ariaLabel={t("语言")}
            value={lang}
            onChange={(v) => {
              setLang(v as LangPref);
              setLangPref(v as LangPref);
            }}
            options={[
              { value: "auto", label: t("跟随系统") },
              { value: "zh", label: "中文" },
              { value: "en", label: "English" },
            ]}
          />
        </Row>
      ),
    },
    {
      id: "onboarding",
      cat: "general",
      group: "其他",
      title: "重新查看引导",
      desc: "重新走一遍首次启动的权限与记录范围引导",
      keywords: "引导 新手 首次启动 onboarding 教程",
      node: (
        <Row id="onboarding" title={t("重新查看引导")} desc={t("重新走一遍首次启动的权限与记录范围引导")}>
          <Button
            onClick={() => {
              localStorage.removeItem("sm_onboarded");
              location.reload();
            }}
          >
            {t("重新查看")}
          </Button>
        </Row>
      ),
    },

    // —— 录制
    {
      id: "openAtLogin",
      cat: "recording",
      group: "录制引擎",
      title: "登录系统时在后台开始录制",
      desc: IS_MAC ? OPEN_AT_LOGIN_DESC_MAC : OPEN_AT_LOGIN_DESC_WIN,
      keywords: "开机 登录 自启动 启动项 后台 托盘 login startup sign in boot background tray",
      node: (
        <Fragment>
          <Row id="openAtLogin" title={t("登录系统时在后台开始录制")} desc={openAtLoginDesc}>
            {loginAction && (
              <Button onClick={() => invoke("open_login_item_settings").catch(() => {})}>{loginAction}</Button>
            )}
            <Switch
              key={settings ? "ready" : "loading"}
              checked={settings?.openAtLogin ?? false}
              disabled={!settings || settings.openAtLogin === undefined || loginBusy || loginLocked}
              onChange={(next) => void setOpenAtLogin(next)}
              ariaLabel={t("登录系统时在后台开始录制")}
            />
          </Row>
          {loginError && (
            <div className="set-row-error" role="alert">
              {tf("没能设置开机启动：{reason}", { reason: loginError })}
            </div>
          )}
        </Fragment>
      ),
    },
    {
      id: "engine",
      cat: "recording",
      group: "录制引擎",
      title: "录制状态",
      desc: "开始或停止录制，查看引擎进程与心跳",
      keywords: "开始录制 停止录制 录制中 未在录制 引擎 进程 心跳 start stop recording",
      node: (
        <Fragment>
          <Row
            id="engine"
            title={t("录制状态")}
            desc={
              engine?.running
                ? [
                    tf("引擎进程 {pid}", { pid: engine.pid ?? "—" }),
                    hbAge != null ? tf("心跳 {n} 秒前", { n: hbAge }) : null,
                    settings == null ? null : settings.stopOnQuit === true ? t("关闭 ScreenMemo 时会一起停止") : t("关闭本窗口不会停止录制"),
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : t("引擎未运行，屏幕不会被记录")
            }
            status={<Status tone={engine?.running ? "rec" : "off"}>{engine?.running ? t("录制中") : t("未在录制")}</Status>}
          >
            <Button variant={engine?.running ? "secondary" : "primary"} onClick={toggleEngine} disabled={busy}>
              {busy ? t("处理中…") : engine?.running ? t("停止录制") : t("开始录制")}
            </Button>
          </Row>
          {error && (
            <div className="set-row-error" role="alert">
              {error}
            </div>
          )}
        </Fragment>
      ),
    },
    {
      id: "permission",
      cat: "recording",
      group: "录制引擎",
      title: "屏幕录制权限",
      desc: "未授权时引擎无法截屏",
      keywords: "权限 授权 系统设置 permission screen recording",
      node: (
        <Row
          id="permission"
          title={t("屏幕录制权限")}
          desc={t(perm ? "已授权，引擎可以截取屏幕" : "未授权时引擎无法截屏。开发模式下权限记在启动引擎的宿主应用名下。")}
          status={
            <Status tone={perm ? "ok" : perm === false ? "warn" : "off"}>
              {t(perm ? "已授权" : perm === false ? "未授权" : "检测中")}
            </Status>
          }
        >
          {!perm && <Button onClick={() => invoke("open_screen_permission").catch(() => {})}>{t("前往授权")}</Button>}
        </Row>
      ),
    },
    {
      id: "autostart",
      cat: "recording",
      group: "录制引擎",
      title: "打开应用时自动开始录制",
      desc: AUTOSTART_DESC,
      // 不含「开机」：搜「开机」只该找到上面的「登录系统时在后台开始录制」
      keywords: "自动 启动 打开 auto start open",
      node: (
        <Row id="autostart" title={t("打开应用时自动开始录制")} desc={t(AUTOSTART_DESC)}>
          <Switch
            key={settings ? "ready" : "loading"}
            checked={settings?.autoStart ?? false}
            disabled={!settings}
            onChange={(next) => settings && saveSettings({ ...settings, autoStart: next })}
            ariaLabel={t("打开应用时自动开始录制")}
          />
        </Row>
      ),
    },
    {
      id: "stopOnQuit",
      cat: "recording",
      group: "录制引擎",
      title: "关闭 ScreenMemo 时停止录制",
      desc: STOP_ON_QUIT_ON,
      keywords: "关闭 退出 后台 停止 窗口 托盘 quit close exit background stop",
      node: (
        <Row
          id="stopOnQuit"
          title={t("关闭 ScreenMemo 时停止录制")}
          desc={t(
            settings && settings.stopOnQuit === undefined
              ? "重启 ScreenMemo 后才能使用这个选项"
              : settings?.stopOnQuit === false
                ? IS_MAC
                  ? STOP_ON_QUIT_OFF_MAC
                  : STOP_ON_QUIT_OFF_WIN
                : settings?.openAtLogin === true
                  ? STOP_ON_QUIT_WITH_LOGIN
                  : STOP_ON_QUIT_ON,
          )}
        >
          <Switch
            key={settings ? "ready" : "loading"}
            checked={settings?.stopOnQuit ?? false}
            // 旧主进程（热更新后还没重启）不认这个字段：存了也不生效，先禁用
            disabled={!settings || settings.stopOnQuit === undefined}
            onChange={(next) => settings && saveSettings({ ...settings, stopOnQuit: next })}
            ariaLabel={t("关闭 ScreenMemo 时停止录制")}
          />
        </Row>
      ),
    },
    {
      id: "interval",
      cat: "recording",
      group: "采集参数",
      title: "截屏间隔",
      desc: "每隔多久截取一帧；修改即时生效，无需重启引擎",
      keywords: "间隔 频率 秒 帧 interval capture",
      node: (
        <Row id="interval" title={t("截屏间隔")} desc={t("每隔多久截取一帧；修改即时生效，无需重启引擎")}>
          <Select
            ariaLabel={t("截屏间隔")}
            value={String(settings?.captureIntervalMs ?? 5000)}
            onChange={(v) => settings && saveSettings({ ...settings, captureIntervalMs: Number(v) })}
            options={[
              ...(settings != null && !INTERVALS.includes(settings.captureIntervalMs)
                ? [{ value: String(settings.captureIntervalMs), label: tf("{n} 秒（自定义）", { n: settings.captureIntervalMs / 1000 }) }]
                : []),
              ...INTERVALS.map((ms) => ({ value: String(ms), label: tf("{n} 秒", { n: ms / 1000 }) })),
            ]}
          />
        </Row>
      ),
    },
    {
      id: "dedupe",
      cat: "recording",
      group: "采集参数",
      title: "画面去重",
      desc: "画面没有实质变化时跳过，不重复记录",
      keywords: "去重 重复 静止 阈值 保守 均衡 激进 dedupe phash",
      node: (
        <Row
          id="dedupe"
          title={t("画面去重")}
          desc={
            t(DEDUPE.find((d) => d.v === (settings?.phashThreshold ?? 12))?.desc ?? "画面没有实质变化时跳过，不重复记录")
          }
        >
          <Select
            ariaLabel={t("画面去重")}
            value={String(settings?.phashThreshold ?? 12)}
            onChange={(v) => settings && saveSettings({ ...settings, phashThreshold: Number(v) })}
            options={[
              ...(settings != null && !DEDUPE.some((d) => d.v === settings.phashThreshold)
                ? [{ value: String(settings.phashThreshold), label: tf("自定义（阈值 {n}）", { n: settings.phashThreshold }) }]
                : []),
              ...DEDUPE.map((d) => ({ value: String(d.v), label: t(d.label) })),
            ]}
          />
        </Row>
      ),
    },
    {
      id: "targetSize",
      cat: "recording",
      group: "截图质量",
      title: "目标大小",
      desc: "开启后限制每帧文件大小，长期录制最省磁盘",
      keywords: "大小 体积 压缩 磁盘 空间 KB WebP size" + (useTarget ? " " + QUALITY_CHILD_KEYS : " 单张目标大小 单张"),
      node: (
        <Row
          id="targetSize"
          title={t("目标大小")}
          desc={t(
            useTarget
              ? "已开启：每帧自动压到目标大小以内（WebP 质量二分）"
              : "关闭时按下方格式保存原图；开启后限制每帧文件大小，长期录制最省磁盘",
          )}
        >
          <Switch
            key={quality ? "ready" : "loading"}
            checked={useTarget}
            disabled={!quality}
            onChange={(next) => saveQuality({ useTargetSize: next })}
            ariaLabel={t("启用目标大小")}
          />
        </Row>
      ),
    },
    {
      id: "targetKb",
      cat: "recording",
      group: "截图质量",
      title: "单张目标大小",
      desc: "最低 50 KB；应用可在「应用」页单独覆盖",
      keywords: "目标大小（KB） KB 大小 压缩",
      show: useTarget,
      node: quality?.useTargetSize && (
        <Row id="targetKb" title={t("单张目标大小")} desc={t("最低 50 KB；应用可在「应用」页单独覆盖")}>
          <NumField
            className="set-num"
            ariaLabel={t("单张目标大小（KB）")}
            min={50}
            suffix="KB"
            value={quality.targetSizeKb ?? 200}
            clamp={(raw) => Math.max(50, raw || 200)}
            onCommit={(kb) => saveQuality({ targetSizeKb: kb })}
          />
        </Row>
      ),
    },
    {
      id: "format",
      cat: "recording",
      group: "截图质量",
      title: "图片格式",
      desc: "默认 WebP 无损：原图画质，体积约为 PNG 的一半；JPEG 更小但有损",
      keywords: "格式 WebP JPEG PNG 无损 有损 format" + (fmt === "jpeg" ? "" : " JPEG 质量 质量 清晰度 quality"),
      show: !useTarget,
      node: (
        <Row id="format" title={t("图片格式")} desc={t("默认 WebP 无损：原图画质，体积约为 PNG 的一半；JPEG 更小但有损")}>
          <Select
            ariaLabel={t("图片格式")}
            value={fmt}
            onChange={(v) => saveQuality({ imageFormat: v })}
            options={[
              { value: "webp", label: t("WebP（无损原图，推荐）") },
              { value: "jpeg", label: t("JPEG（有损）") },
              { value: "png", label: t("PNG（无损）") },
            ]}
          />
        </Row>
      ),
    },
    {
      id: "jpegQuality",
      cat: "recording",
      group: "截图质量",
      title: "JPEG 质量",
      desc: "默认 82：清晰度与体积的平衡点",
      keywords: "质量 清晰度 quality",
      // 与格式下拉、引擎（desktop/engine/config.ts）的缺省一致：没存过格式 = WebP，不显示 JPEG 质量
      show: !useTarget && fmt === "jpeg",
      node: (
        <Row id="jpegQuality" title={t("JPEG 质量")} desc={t("默认 82：清晰度与体积的平衡点")}>
          <Select
            ariaLabel={t("JPEG 质量")}
            value={String(quality?.imageQuality ?? 82)}
            onChange={(v) => saveQuality({ imageQuality: Number(v) })}
            options={[60, 70, 82, 90, 100].map((q) => ({ value: String(q), label: String(q) }))}
          />
        </Row>
      ),
    },

    // —— 记录范围
    {
      id: "apps",
      cat: "scope",
      group: "应用",
      title: "应用列表",
      desc: "取消勾选的应用在前台时，引擎根本不截屏",
      keywords: "记录范围 排除 不记录 应用 黑名单 白名单 全部记录 反选 exclude app",
      jump: "set-b-apps",
    },

    // —— 浏览器：四组都在 BrowserSection 里（连接状态要轮询、排除列表要撤销），搜索结果里显示成跳转行；条目见 settings/browserSearchEntries.ts
    ...BROWSER_SEARCH_ENTRIES,

    // —— 隐私
    {
      id: "dim",
      cat: "privacy",
      group: "显示",
      title: "深色模式降低截图亮度",
      desc: "给缩略图和大图增加本地灰暗处理，减少明亮画面在深色界面中的刺眼感",
      keywords: "亮度 刺眼 暗色 深色 dim",
      node: (
        <Row
          id="dim"
          title={t("深色模式降低截图亮度")}
          desc={t("给缩略图和大图增加本地灰暗处理，减少明亮画面在深色界面中的刺眼感")}
        >
          <Switch
            checked={mediaProtection.dimScreenshotsInDark}
            onChange={(next) => updateMediaProtection({ dimScreenshotsInDark: next })}
            ariaLabel={t("深色模式降低截图亮度")}
          />
        </Row>
      ),
    },
    {
      id: "nsfw",
      cat: "privacy",
      group: "内容保护",
      title: "NSFW 内容保护",
      desc: "用本地 OCR 粗筛可能的成人内容并默认模糊；原图不上传、不修改，打开大图后可手动显示",
      keywords: "成人 模糊 nsfw blur",
      node: (
        <Row
          id="nsfw"
          title={t("NSFW 内容保护")}
          desc={t("用本地 OCR 粗筛可能的成人内容并默认模糊；原图不上传、不修改，打开大图后可手动显示")}
        >
          <Switch
            checked={mediaProtection.nsfwProtection}
            onChange={(next) => updateMediaProtection({ nsfwProtection: next })}
            ariaLabel={t("NSFW 内容保护")}
          />
        </Row>
      ),
    },
    {
      id: "privacyMode",
      cat: "privacy",
      group: "内容保护",
      title: "隐私模式",
      desc: "模糊可能包含密码、验证码、令牌、卡号、证件号、私钥或助记词的截图，查看大图时再主动显示",
      keywords: "密码 敏感 模糊 privacy blur",
      node: (
        <Row
          id="privacyMode"
          title={t("隐私模式")}
          desc={t("模糊可能包含密码、验证码、令牌、卡号、证件号、私钥或助记词的截图，查看大图时再主动显示")}
        >
          <Switch
            checked={mediaProtection.privacyMode}
            onChange={(next) => updateMediaProtection({ privacyMode: next })}
            ariaLabel={t("隐私模式")}
          />
        </Row>
      ),
    },

    // —— 文字识别
    {
      id: "ocrStatus",
      cat: "ocr",
      group: "识别引擎",
      title: "识别引擎",
      desc: "PP-OCRv6 中文识别引擎的就绪状态与旧记录重识别进度",
      // 行标题随引擎变化（PP-OCRv6 small 中文识别引擎…），这里把可能出现的标题词都收进来
      keywords: "OCR PP-OCR PP-OCRv6 PPOCR ppocr-v6 v6 small medium tiny Vision 中文识别引擎 就绪 准备 重识别 文字识别 精度",
      node: (
        <Row
          id="ocrStatus"
          title={
            ocr?.backend === "ppocr-v6-small"
              ? t("PP-OCRv6 small 中文识别引擎（最高精度档）")
              : ocr?.backend === "ppocr-v6-medium"
                ? t("PP-OCRv6 medium 中文识别引擎（极限精度档）")
                : ocr?.backend === "ppocr-v6-tiny"
                  ? t("PP-OCRv6 tiny 中文识别引擎（轻量档）")
                  : ocr?.backend?.startsWith("ppocr")
                    ? tf("{name} 中文识别引擎", { name: ocr.backend })
                    : t("文字识别引擎（准备中，暂由系统 Vision 兜底）")
          }
          desc={
            ocr?.ready
              ? ocr.pendingReocr > 0
                ? tf("已就绪 · 正在用新引擎重识别旧记录，剩余 {n} 帧", { n: ocr.pendingReocr })
                : t("已就绪 · 所有记录均为最新引擎识别")
              : engine?.running
                ? t("正在准备（首次需下载模型），期间由系统引擎兜底识别")
                : t("引擎启动后自动准备；对中文屏幕文字的识别质量显著优于系统引擎")
          }
          status={
            <Status tone={ocr?.ready ? "ok" : engine?.running ? "warn" : "off"}>
              {t(ocr?.ready ? "已就绪" : engine?.running ? "准备中" : "未启动")}
            </Status>
          }
        />
      ),
    },
    {
      id: "ocrModel",
      cat: "ocr",
      group: "识别引擎",
      title: "识别档位",
      desc: "最高精度 / 极限精度 / 轻量；切换后重启录制引擎生效，全部记录会自动重识别",
      keywords: "档位 精度 速度 模型 small medium tiny mobile",
      node: (
        <Row
          id="ocrModel"
          title={t("识别档位")}
          desc={
            <>
              {t(
                ocrModel === "medium"
                  ? "极限精度：比最高精度档多认约 1% 字符，但单帧约 26 秒，采集高峰会积压"
                  : ocrModel === "mobile"
                    ? "轻量：单帧约 1.6 秒，精度略低于最高精度档"
                    : "最高精度（推荐）：单帧约 6.5 秒，精度与速度的最优点",
              )}
              {t("；切换后重启录制引擎生效，全部记录会自动重识别")}
            </>
          }
        >
          <Select
            ariaLabel={t("识别档位")}
            value={ocrModel}
            onChange={(v) => {
              setOcrModel(v);
              invoke("save_ocr_model", { model: v || null }).catch(() => {});
            }}
            options={[
              { value: "", label: t("最高精度（v6 small，推荐）") },
              { value: "medium", label: t("极限精度（v6 medium，慢 4 倍）") },
              { value: "mobile", label: t("轻量（v6 tiny）") },
            ]}
          />
        </Row>
      ),
    },

    // —— AI
    {
      id: "aiChatModel",
      cat: "ai",
      group: "用途模型",
      title: "对话模型",
      desc: "AI 助手对话用哪个服务的哪个模型",
      keywords: "模型 model 对话 聊天 chat 助手 选择模型 切换模型",
      jump: "set-row-aiChatModel",
    },
    {
      id: "aiSegModel",
      cat: "ai",
      group: "用途模型",
      title: "动态归纳模型",
      desc: "看截图写动态卡片的模型，需要能看图",
      keywords: "模型 model 归纳 动态 总结 视觉 vision 截图",
      jump: "set-row-aiSegModel",
    },
    {
      id: "aiImageModel",
      cat: "ai",
      group: "用途模型",
      title: "图片生成模型",
      desc: "AI 助手「生成图片」工具用的模型",
      keywords: "模型 model 图片 生图 画图 image dall-e gpt-image",
      jump: "set-row-aiImageModel",
    },
    {
      id: "aiServices",
      cat: "ai",
      group: "模型服务",
      title: "模型服务",
      desc: "连接服务商的 API 密钥或本机 Claude Code / Codex CLI；自动获取模型列表、测试连接",
      keywords:
        "提供商 服务商 provider API Key 密钥 获取模型 拉取模型 模型列表 测试连接 地区 接口 " +
        PRESET_CARDS.map((c) => `${c.name} ${t(c.name)} ${c.caption} ${t(c.caption)} ${c.preset.aliases}`).join(" "),
      jump: "set-b-ai-services",
    },
    // 浏览器信息（BrowserAiToggle 自带连接状态轮询）：搜索结果里显示成跳转行
    ...BROWSER_AI_SEARCH_ENTRIES,
    {
      id: "merge",
      cat: "ai",
      group: "动态合并",
      title: "自动合并相邻的同一件事",
      desc: "一段归纳完成后，模型判断它和上一条是不是同一件事；是就并成一条更长的动态",
      keywords: "动态 合并 归纳 AI 调用 merge" + (mergeRows ? "" : " " + MERGE_CHILD_KEYS),
      node: (
        <Row
          id="merge"
          title={t("自动合并相邻的同一件事")}
          desc={t(
            "一段归纳完成后，模型会判断它和上一条是不是同一件事；是就并成一条更长的动态。每次判断额外消耗一次 AI 调用，合并成功再消耗一次（重新生成合并后的总结）。",
          )}
        >
          <Switch
            key={dynReady ? "ready" : "loading"}
            checked={dynReady && mergeOn}
            disabled={!dynReady}
            onChange={(next) => saveDyn({ mergeEnabled: next })}
            ariaLabel={t("自动合并相邻的同一件事")}
          />
        </Row>
      ),
    },
    {
      id: "mergeSpan",
      cat: "ai",
      group: "动态合并",
      title: "合并后最长跨度",
      desc: "合并会一路向前递归，这条是唯一的收敛保证；填 0 表示不限制",
      keywords: "合并后最长跨度（分钟） 分钟 跨度 时长 连锁合并 超长动态",
      show: mergeRows,
      node: (
        <Row
          id="mergeSpan"
          title={t("合并后最长跨度")}
          desc={t("合并会一路向前递归，这条是唯一的收敛保证；填 0 表示不限制（可能连锁合并出一条超长动态）")}
        >
          <NumField
            className="set-num"
            ariaLabel={t("合并后最长跨度（分钟）")}
            min={0}
            suffix={t("分钟")}
            value={Math.round((dyn?.mergeMaxSpanSec ?? 3 * 3600) / 60)}
            clamp={(raw) => Math.max(0, raw || 0)}
            onCommit={(min) => saveDyn({ mergeMaxSpanSec: min * 60 })}
          />
        </Row>
      ),
    },
    {
      id: "mergeGap",
      cat: "ai",
      group: "动态合并",
      title: "最大时间间隔",
      desc: "两段之间空档超过这个值就不合并；填 0 表示不限制",
      keywords: "最大时间间隔（分钟） 分钟 间隔 空档",
      show: mergeRows,
      node: (
        <Row id="mergeGap" title={t("最大时间间隔")} desc={t("两段之间空档超过这个值就不合并；填 0 表示不限制")}>
          <NumField
            className="set-num"
            ariaLabel={t("最大时间间隔（分钟）")}
            min={0}
            suffix={t("分钟")}
            value={Math.round((dyn?.mergeMaxGapSec ?? 3600) / 60)}
            clamp={(raw) => Math.max(0, raw || 0)}
            onCommit={(min) => saveDyn({ mergeMaxGapSec: min * 60 })}
          />
        </Row>
      ),
    },
    {
      id: "mergeEvents",
      cat: "ai",
      group: "动态合并",
      title: "最多原始事件数",
      desc: "合并后最多包含多少个五分钟原始事件；默认 12，填 0 表示不限制",
      keywords: "事件 数量",
      show: mergeRows,
      node: (
        <Row
          id="mergeEvents"
          title={t("最多原始事件数")}
          desc={t("合并后最多包含多少个五分钟原始事件；默认 12，填 0 表示不限制")}
        >
          <NumField
            className="set-num"
            ariaLabel={t("最多原始事件数")}
            min={0}
            suffix={zhUnit("个")}
            value={dyn?.mergeMaxEvents ?? 12}
            clamp={(raw) => Math.max(0, Math.round(raw || 0))}
            onCommit={(n) => saveDyn({ mergeMaxEvents: n })}
          />
        </Row>
      ),
    },
    {
      id: "mergeImages",
      cat: "ai",
      group: "动态合并",
      title: "最大图片数",
      desc: "合并后采样帧超过这个数就不合并；填 0 表示不限制",
      keywords: "图片 采样 帧 数量",
      show: mergeRows,
      node: (
        <Row id="mergeImages" title={t("最大图片数")} desc={t("合并后采样帧超过这个数就不合并；填 0 表示不限制")}>
          <NumField
            className="set-num"
            ariaLabel={t("最大图片数")}
            min={0}
            suffix={zhUnit("张")}
            value={dyn?.mergeMaxImages ?? 200}
            clamp={(raw) => Math.max(0, raw || 0)}
            onCommit={(n) => saveDyn({ mergeMaxImages: n })}
          />
        </Row>
      ),
    },
    {
      id: "aiSkills",
      cat: "ai",
      group: "AI 助手扩展",
      title: "Skills",
      desc: "每个 Skill 是一个 SKILL.md；启用后 AI 会按需读取完整说明与引用文件",
      keywords: "技能 skill SKILL.md 助手 扩展 YAML",
      jump: "set-b-skills",
    },
    {
      id: "aiMcp",
      cat: "ai",
      group: "AI 助手扩展",
      title: "外部 MCP",
      desc: "同步 MCP 服务的工具列表，逐个决定哪些工具能由 AI 调用",
      keywords: "MCP 工具 tools Streamable HTTP SSE 服务 扩展 助手",
      jump: "set-b-mcp",
    },
  ];

  const byId = new Map(entries.map((e) => [e.id, e]));
  /** 分类页里按 id 取行；条件不满足时不渲染 */
  const row = (id: string) => {
    const e = byId.get(id);
    return e && e.show !== false ? e.node : null;
  };

  /* ---------------- 搜索 ---------------- */

  const hits = searching
    ? entries.filter(
        (e) =>
          e.show !== false &&
          matchesDoc(e, terms, [t(e.title), e.desc ? t(e.desc) : "", e.group ? t(e.group) : ""]),
      )
    : [];
  const hitCount = (id: SettingsCategory) => hits.reduce((n, e) => (e.cat === id ? n + 1 : n), 0);

  // 标题栏面包屑「设置 › 搜索结果」；离开设置页时复位
  useEffect(() => {
    setSettingsSearching(searching);
  }, [searching]);
  useEffect(() => () => setSettingsSearching(false), []);

  /* ---------------- 分类页 ---------------- */

  const renderCategory = (id: SettingsCategory) => {
    switch (id) {
      case "general":
        return (
          <>
            <Group label={t("外观")}>
              {row("theme")}
              {row("lang")}
            </Group>
            <Group label={t("其他")}>{row("onboarding")}</Group>
          </>
        );
      case "recording":
        return (
          <>
            <Group label={t("录制引擎")}>
              {row("openAtLogin")}
              {row("engine")}
              {row("permission")}
              {row("autostart")}
              {row("stopOnQuit")}
            </Group>
            <Group label={t("采集参数")}>
              {row("interval")}
              {row("dedupe")}
            </Group>
            <Group label={t("截图质量")}>
              {row("targetSize")}
              {row("targetKb")}
              {row("format")}
              {row("jpegQuality")}
            </Group>
          </>
        );
      case "scope":
        return (
          <Group
            id="set-b-apps"
            label={t("应用")}
            foot={
              <>
                {t("只想排除某个网站？")}
                <button type="button" className="set-foot-link" onClick={() => go("browser", "set-b-browser-sites", true)}>
                  {t("浏览器 › 排除的网站")}
                  <ArrowRight size={12} strokeWidth={2} aria-hidden />
                </button>
              </>
            }
            aside={
              <>
                {tf("已记录 {n} / {m}", { n: recorded, m: apps.length })}
                <span className="set-sep" aria-hidden>
                  ·
                </span>
                {excluded.size > 0 ? tf("另排除 {n} 个应用", { n: excluded.size }) : t("使用默认保护规则")}
              </>
            }
          >
            <AppScope
              apps={apps}
              shownApps={shownApps}
              icons={icons}
              excluded={excluded}
              filter={filter}
              onFilter={setFilter}
              onSave={saveExcluded}
              onToggle={toggleApp}
            />
          </Group>
        );
      case "browser":
        return <BrowserSection onEngine={onEngine} />;
      case "privacy":
        return (
          <>
            <Group label={t("显示")}>{row("dim")}</Group>
            <Group label={t("内容保护")}>
              {row("nsfw")}
              {row("privacyMode")}
            </Group>
          </>
        );
      case "ocr":
        return (
          <Group label={t("识别引擎")}>
            {row("ocrStatus")}
            {row("ocrModel")}
          </Group>
        );
      case "ai":
        // AI 分类的内容在下面的常驻容器里（aiPane），这里不渲染
        return null;
    }
  };

  /* AI 分类：第一次打开后常驻挂载，切到别的分类 / 搜索时只隐藏。
     提供商表单、Skill / MCP 编辑器的草稿都是 Ai.tsx 组件里的局部状态，卸载就丢；
     重新挂载还会重跑集成加载和 CLI 探测。 */
  const aiVisible = !searching && cat === "ai";
  const [aiMounted, setAiMounted] = useState(aiVisible);
  if (aiVisible && !aiMounted) setAiMounted(true); // 渲染期派生状态：同一次提交里就挂上，锚点滚动找得到目标
  const aiPane = aiMounted && (
    <div className="set-sections set-ai-host" hidden={!aiVisible}>
      {/* .set-ai：把 Ai.tsx 里的 .st-card 卡片在这里改画成和其他分组一致的「小标题 + 细线容器」 */}
      <div className="set-ai">
        {/* 用途模型 → 模型服务（含编辑框）：settings/ai/AiServicesSection；读回设置前它自己显示骨架行 */}
        <AiServicesSection mode="settings" />
        {/* 浏览器信息：动态归纳要不要用扩展的站点名 / 标签标题（settings/ai/BrowserAiToggle） */}
        <BrowserAiToggle />
        {/* 合并参数行和搜索结果里的是同一组元素（同一个 id）：隐藏时不渲染，免得搜索时页面里出现两份 */}
        {aiVisible && (
          <Group label={t("动态合并")}>
            {row("merge")}
            {row("mergeSpan")}
            {row("mergeGap")}
            {row("mergeEvents")}
            {row("mergeImages")}
          </Group>
        )}
        {/* Skills / 外部 MCP 管理：AI 页顶栏的「配置」入口已移除，统一在设置页维护 */}
        <div id="set-b-ai-integrations" className="set-ai-block">
          <AiIntegrationsCard />
        </div>
      </div>
    </div>
  );

  const catDef = CATEGORIES.find((c) => c.id === cat) ?? CATEGORIES[0];

  return (
    <div className="set-page" ref={rootRef}>
      <div className="set-layout">
        <nav className="set-nav" aria-label={t("设置")}>
          <label className="set-input set-search">
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                // 有内容时 Esc 只清空搜索，不冒泡给全局（全局 Esc 会清掉时间线的搜索词）
                if (query) {
                  e.stopPropagation();
                  e.preventDefault();
                  onQuery("");
                } else {
                  e.currentTarget.blur();
                }
              }}
              placeholder={t("搜索设置…")}
              aria-label={t("搜索设置")}
              spellCheck={false}
              autoComplete="off"
            />
            {query && (
              <button
                type="button"
                className="set-input-clear"
                aria-label={t("清除搜索")}
                onClick={() => {
                  onQuery("");
                  searchRef.current?.focus();
                }}
              >
                <X size={14} strokeWidth={1.75} aria-hidden />
              </button>
            )}
          </label>
          <ul className="set-nav-list">
            {CATEGORIES.map((c) => {
              const Icon = CAT_ICON[c.id];
              const n = searching ? hitCount(c.id) : 0;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    className="set-nav-item"
                    aria-current={!searching && cat === c.id ? "page" : undefined}
                    data-dim={searching && n === 0 ? "" : undefined}
                    onClick={() => go(c.id)}
                  >
                    <Icon size={16} strokeWidth={1.75} aria-hidden />
                    <span className="set-nav-label">{t(c.label)}</span>
                    {c.id === "browser" && browserAlertOn && (
                      <span className="set-nav-alert" role="img" aria-label={t("按网站排除有未生效的情况")} />
                    )}
                    {searching && n > 0 && <span className="set-nav-count">{n}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="set-pane">
          {searching ? (
            <>
              <header className="set-head">
                <h1>{t("搜索设置")}</h1>
                <p>
                  {hits.length > 0 ? (
                    // 不用引号包搜索词：行首的全角引号墨迹在右半格，整行看起来比标题缩进了半个字
                    <>
                      <strong>{query.trim()}</strong>
                      {" · "}
                      {hits.length === 1 ? t("1 项匹配") : tf("{n} 项匹配", { n: hits.length })}
                    </>
                  ) : (
                    tf("没有与「{q}」匹配的设置", { q: query.trim() })
                  )}
                </p>
              </header>
              {hits.length === 0 ? (
                <div className="set-empty">
                  <Search size={20} strokeWidth={1.75} aria-hidden />
                  <span>{t("换个关键词试试，比如「间隔」「隐私」「MCP」")}</span>
                  <Button
                    size="sm"
                    onClick={() => {
                      onQuery("");
                      searchRef.current?.focus();
                    }}
                  >
                    {t("清除搜索")}
                  </Button>
                </div>
              ) : (
                <div className="set-sections">
                  {CATEGORIES.filter((c) => hitCount(c.id) > 0).map((c) => (
                    <Group
                      key={c.id}
                      label={
                        <button type="button" className="set-hit-cat" onClick={() => go(c.id, undefined, true)}>
                          {t(c.label)}
                          <ArrowRight size={12} strokeWidth={2} aria-hidden />
                        </button>
                      }
                    >
                      {hits
                        .filter((e) => e.cat === c.id)
                        .map((e) =>
                          e.jump ? (
                            <Row key={e.id} title={t(e.title)} desc={e.desc ? t(e.desc) : undefined}>
                              <Button size="sm" onClick={() => go(e.cat, e.jump, true)}>
                                {t("打开")}
                              </Button>
                            </Row>
                          ) : (
                            <Fragment key={e.id}>{e.node}</Fragment>
                          ),
                        )}
                    </Group>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <header className="set-head">
                <h1 ref={headRef} tabIndex={-1} data-set-focus-target="">
                  {t(catDef.label)}
                </h1>
                {cat === "scope" ? (
                  <p>
                    {t("取消勾选的应用在前台时，引擎")}
                    <strong>{t("根本不截屏")}</strong>
                    {t("——不产生任何数据。修改即时生效。系统登录窗口和 ScreenMemo 自身始终排除。")}
                  </p>
                ) : (
                  <p>{t(catDef.desc)}</p>
                )}
              </header>
              {cat !== "ai" && <div className="set-sections">{renderCategory(cat)}</div>}
            </>
          )}
          {aiPane}
        </div>
      </div>
    </div>
  );
}
