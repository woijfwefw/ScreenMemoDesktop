/**
 * 设置 › 浏览器：连接、记录、排除的网站、浏览器记录四组（审查结论 #21 #25–#30 #32 #15 #16 #22）。
 *
 * - 照 AppScope 的写法做成 memo 组件：设置页每 3–5 秒因权限 / OCR 轮询重渲染，props（onEngine）是稳定引用就跳过。
 * - 连接状态只在这个分类可见时每 5 秒轮询（分类不在 / 搜索中时整块卸载，窗口隐藏时跳过）；
 *   轮询只让「连接」组重画，记录 / 排除的网站 / 浏览器记录三组是 memo 子组件、props 不随轮询变化。
 * - 所有命令都经 invoke() 走主进程或数据进程（见 desktop/main.ts）。它们和界面同时开发：
 *   命令缺失（旧主进程，热更新后没重启）显示「需要更新 ScreenMemo」，字段缺失按缺省处理，都不抛。
 * - 不引用 desktop/shared：规则规范化交给主进程 normalize_domain_rule，显示用的 punycode 解码在 browserModel。
 * - 设置搜索里这四组的条目在 browserSearchEntries.ts；「记录搜索词」「记录下载」的摘要要和行内说明逐字一致（测试会查）。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Globe, Plus, TriangleAlert, Undo2, X } from "lucide-react";
import { Checkbox } from "../ui/Checkbox";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { invoke } from "../platform";
import { currentLang, t, tf, useT } from "../i18n";
import { fmtDate, fmtLast, type Fmt } from "../pages/apps/model";
import type { SegmentRow } from "../ai/segments";
import type { EngineStatus } from "../pages/Settings";
import { Group, Row, Status, type StatusTone } from "./parts";
import {
  CLEAR_RANGES,
  DEFAULT_BROWSER_SETTINGS,
  actionErrors,
  alsoConnected,
  alsoDisconnected,
  browserAlert,
  browserAlertSnapshot,
  browserName,
  canConnect,
  canDisconnect,
  clearArgs,
  coerceBrowserSettings,
  coerceIntegrationStatus,
  coerceNormalize,
  coerceStats,
  coveredBy,
  deletedCount,
  disconnectNoteKind,
  errorText,
  extensionHelpPlan,
  extensionOutdated,
  frameExclusionCount,
  guardOnlyKind,
  isMissingCommand,
  isOn,
  latestSource,
  listedBrowsers,
  otherBrowsers,
  otherRegistration,
  othersDisconnected,
  othersRegistered,
  recentDayKeys,
  recentDomains,
  restoreAt,
  revokedAmong,
  sameJson,
  setBrowserAlert,
  setupProgress,
  setupStepsView,
  skipNotice,
  sourceLive,
  stepsOpenAfter,
  stillRecordingAfterRemoval,
  subscribeBrowserAlert,
  toUnicodeDomain,
  unprotectedBrowsers,
  unregisterThenClear,
  visibleSources,
  type AppUse,
  type BrowserId,
  type BrowserSettings,
  type BrowserStatus,
  type ClearRange,
  type ConnState,
  type EventStats,
  type GuardOnlyKind,
  type IntegrationStatus,
  type OtherBrowser,
  type SourceInfo,
  type Unprotected,
  type UrlDetail,
} from "./browserModel";

type LoadState = "loading" | "ready" | "missing" | "error";
/** 保存一部分设置；返回要显示的错误文案，成功返回 null */
type SaveFn = (patch: Partial<BrowserSettings>) => Promise<string | null>;

const POLL_MS = 5000;
const EMPTY: string[] = [];
const IS_WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
/** fmtLast / fmtDate 用的翻译函数 */
const fmt: Fmt = (zh, vars) => (vars ? tf(zh, vars) : t(zh));
/** 数据变了（清除、删除某网站的记录）：存储页和本页的统计都重读 */
const STORAGE_EVENT = "sm-storage-updated";

/** 各浏览器的扩展管理页（只能复制到地址栏，chrome:// 这类地址不能从应用里直接打开） */
const EXTENSION_PAGES: Record<BrowserId, string> = {
  chrome: "chrome://extensions",
  edge: "edge://extensions",
  brave: "brave://extensions",
  chromium: "chrome://extensions",
};
/** Opera、Vivaldi 等只读行的扩展管理页；不认识的品牌不写地址，只说「浏览器的扩展页」 */
const OTHER_EXTENSION_PAGES: Record<string, string> = {
  opera: "opera://extensions",
  vivaldi: "vivaldi://extensions",
};

/**
 * 扩展上架后在这里填各浏览器的商店详情页（Edge 加载项、Chrome 应用商店；Brave / Chromium 用 Chrome 应用商店）。
 * 没填的浏览器：开发版（主进程给了扩展文件夹）第 2 步显示「加载已解压的扩展程序」；发行版只说扩展还没上架、暂时装不了（#11）。
 */
const STORE_URLS: Partial<Record<BrowserId, string>> = {};
const STORE_NAMES: Record<BrowserId, string> = {
  chrome: "Chrome 应用商店",
  edge: "Microsoft Edge 加载项",
  brave: "Chrome 应用商店",
  chromium: "Chrome 应用商店",
};

function toAppUse(raw: unknown): AppUse[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a) => a && typeof a.appId === "string" && typeof a.lastCapturedAt === "number")
    .map((a) => ({ appId: a.appId as string, lastCapturedAt: a.lastCapturedAt as number }));
}

/* ---------------- 「浏览器」导航项的警示点 ---------------- */

/** 设置页导航订阅警示点（按网站排除的承诺失效时才亮，见 browserAlert） */
export const useBrowserAlert = (): boolean => useSyncExternalStore(subscribeBrowserAlert, browserAlertSnapshot);

/** 设置页挂载时算一次警示点（浏览器分类没打开时也要能看到）；命令不在就不亮 */
export async function refreshBrowserAlert(): Promise<void> {
  try {
    const settings = coerceBrowserSettings(await invoke("browser_settings"));
    if (!settings.enabled || settings.excludedDomains.length === 0) {
      setBrowserAlert(false);
      return;
    }
    const [rawStatus, rawApps] = await Promise.all([invoke("browser_integration_status"), invoke("app_stats").catch(() => [])]);
    const status = coerceIntegrationStatus(rawStatus);
    if (!status) return;
    setBrowserAlert(browserAlert(settings, status.guard, unprotectedBrowsers(status, toAppUse(rawApps), Date.now())));
  } catch {
    /* 旧主进程：不显示 */
  }
}

/* ---------------- 小构件 ---------------- */

function Warn({ children, role }: { children: ReactNode; role?: "alert" | "note" }) {
  return (
    <span className="set-bw-warn-text" role={role}>
      <TriangleAlert size={12} strokeWidth={2} aria-hidden />
      {children}
    </span>
  );
}

/** 行内确认：说明 + 取消 / 确认。出现时焦点落在「取消」（不可撤销的操作默认停在安全的一侧） */
function Confirm({
  text,
  label,
  confirmLabel,
  onCancel,
  onConfirm,
  busy,
  children,
}: {
  text: ReactNode;
  /** text 不是纯文字时给读屏用的整句 */
  label?: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  busy?: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <div className="set-bw-confirm" role="group" aria-label={label ?? (typeof text === "string" ? text : undefined)}>
      <span className="set-bw-confirm-text">{text}</span>
      {children}
      <span className="set-bw-confirm-actions">
        <Button size="sm" onClick={onCancel} autoFocus disabled={busy}>
          {t("取消")}
        </Button>
        <Button size="sm" variant="danger" onClick={onConfirm} disabled={busy}>
          {confirmLabel}
        </Button>
      </span>
    </div>
  );
}

/** 当前运行的 ScreenMemo 不认识这组命令（旧版本，或热更新后还没重启） */
function UpdateRow({ desc }: { desc: string }) {
  const t = useT();
  return <Row title={t("需要更新 ScreenMemo")} desc={desc} status={<Status tone="warn">{t("需要更新")}</Status>} />;
}

/** 展开 / 收起按钮（「记录哪些内容」「从最近访问的网站中选择」「安装步骤」） */
function Disclosure({ open, onToggle, controls, children }: { open: boolean; onToggle: () => void; controls: string; children: ReactNode }) {
  return (
    <button type="button" className="set-bw-disclosure" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      <ChevronRight size={14} strokeWidth={2} aria-hidden />
      {children}
    </button>
  );
}

/**
 * 地址 / 路径 + 复制按钮（chrome://extensions 这类地址只能让用户自己粘到地址栏）。
 * path：本机文件路径（带系统用户名），隐私遮挡要糊（privacy.css .set-bw-code.is-path）；地址是操作说明，不糊
 */
function CopyText({ text, label, path = false }: { text: string; label: string; path?: boolean }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 1600);
    return () => window.clearTimeout(timer);
  }, [done]);
  return (
    <span className="set-bw-copy">
      <code className={`set-bw-code${path ? " is-path" : ""}`}>{text}</code>
      <button
        type="button"
        className="set-bw-icon-btn set-bw-icon-btn-sm"
        aria-label={done ? t("已复制") : label}
        title={done ? t("已复制") : label}
        onClick={() => {
          navigator.clipboard?.writeText(text).then(() => setDone(true), () => {});
        }}
      >
        {done ? <Check size={12} strokeWidth={2} aria-hidden /> : <Copy size={12} strokeWidth={1.75} aria-hidden />}
      </button>
    </span>
  );
}

/* ---------------- 根组件 ---------------- */

export const BrowserSection = memo(function BrowserSection({ onEngine }: { onEngine: (s: EngineStatus) => void }) {
  const [settings, setSettings] = useState<BrowserSettings | null>(null);
  const [settingsState, setSettingsState] = useState<LoadState>("loading");
  const settingsRef = useRef<BrowserSettings | null>(null);
  const saveSeq = useRef(0);

  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [statusState, setStatusState] = useState<LoadState>("loading");
  const [statusError, setStatusError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [apps, setApps] = useState<AppUse[]>([]);
  const mounted = useRef(false);
  const polling = useRef(false);
  const missing = useRef(false);
  /** 连接 / 断开回了新状态后 +1：在那之前发出的轮询回来时作废，免得把旧状态盖回去 */
  const statusGen = useRef(0);

  useEffect(() => {
    let live = true;
    invoke("browser_settings")
      .then((raw) => {
        if (!live) return;
        const next = coerceBrowserSettings(raw);
        settingsRef.current = next;
        setSettings(next);
        setSettingsState("ready");
      })
      .catch((e) => live && setSettingsState(isMissingCommand(e) ? "missing" : "error"));
    // 哪些浏览器最近在前台（排除规则对没连上扩展的浏览器不生效，#22）；不跟着 5 秒轮询，进分类时读一次
    invoke("app_stats")
      .then((raw) => live && setApps(toAppUse(raw)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  /** 保存一部分设置：先乐观更新，主进程回的完整设置为准；只认最后一次请求的回复，失败退回 */
  const save = useCallback<SaveFn>(async (patch) => {
    const prev = settingsRef.current;
    if (!prev) return t("设置还没读取完");
    const optimistic = { ...prev, ...patch };
    settingsRef.current = optimistic;
    setSettings(optimistic);
    const seq = ++saveSeq.current;
    try {
      // 约定是 save_browser_settings(部分设置)；同时放一份在 settings 里，兼容 save_*_settings({ settings }) 的写法
      const raw = await invoke("save_browser_settings", { ...patch, settings: patch });
      if (seq !== saveSeq.current) return null;
      let confirmed = raw && typeof raw === "object" ? coerceBrowserSettings(raw, optimistic) : optimistic;
      // 列表内容没变就沿用原数组：切别的开关时排除列表（memo）不重画
      if (confirmed.excludedDomains !== optimistic.excludedDomains && sameJson(confirmed.excludedDomains, optimistic.excludedDomains)) {
        confirmed = { ...confirmed, excludedDomains: optimistic.excludedDomains };
      }
      settingsRef.current = confirmed;
      setSettings((cur) => (sameJson(cur, confirmed) ? cur : confirmed));
      return null;
    } catch (e) {
      if (seq !== saveSeq.current) return null;
      settingsRef.current = prev;
      setSettings(prev);
      return isMissingCommand(e) ? t("需要更新 ScreenMemo 才能保存浏览器设置") : tf("保存失败：{e}", { e: errorText(e) });
    }
  }, []);

  /** 主进程回的连接状态（轮询、连接 / 断开之后）；格式不对返回 false */
  const applyStatus = useCallback((raw: unknown): boolean => {
    const next = coerceIntegrationStatus(raw);
    if (!next) return false;
    setStatus((prev) => (sameJson(prev, next) ? prev : next));
    setStatusState("ready");
    setStatusError(null);
    return true;
  }, []);

  /** 轮询（force = 操作之后立刻重读，不等正在进行的那次轮询） */
  const loadStatus = useCallback(async (force = false) => {
    if (missing.current || (polling.current && !force)) return;
    polling.current = true;
    const gen = statusGen.current;
    try {
      const raw = await invoke("browser_integration_status");
      if (!mounted.current || gen !== statusGen.current) return;
      if (!applyStatus(raw)) {
        setStatusState("error");
        setStatusError(t("返回的连接状态格式不对"));
      }
    } catch (e) {
      if (!mounted.current || gen !== statusGen.current) return;
      if (isMissingCommand(e)) {
        missing.current = true;
        setStatusState("missing");
      } else {
        setStatusState("error");
        setStatusError(errorText(e));
      }
    } finally {
      polling.current = false;
      if (mounted.current) setNow(Date.now());
    }
  }, [applyStatus]);

  const actionStatus = useCallback(
    (raw: unknown) => {
      statusGen.current += 1;
      return applyStatus(raw);
    },
    [applyStatus],
  );
  const refreshNow = useCallback(() => loadStatus(true), [loadStatus]);

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadStatus();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void loadStatus();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadStatus]);

  // 按网站排除失效的浏览器：每次轮询都重算，但内容没变时给子组件同一个数组（排除列表不跟着重画）
  const unprotectedKey = JSON.stringify(unprotectedBrowsers(status, apps, now));
  const unprotected = useMemo<Unprotected[]>(() => JSON.parse(unprotectedKey), [unprotectedKey]);
  const guardFailed = status?.guard?.failed === true;
  const guardError = status?.guard?.error ?? null;

  useEffect(() => {
    if (settingsState === "ready" && statusState === "ready") setBrowserAlert(browserAlert(settings, status?.guard ?? null, unprotected));
  }, [settings, settingsState, status, statusState, unprotected]);

  const s = settings ?? DEFAULT_BROWSER_SETTINGS;
  return (
    <div className="set-sections set-bw">
      <ConnectionGroup
        status={status}
        state={statusState}
        error={statusError}
        now={now}
        skipIncognito={s.skipIncognito}
        onStatus={actionStatus}
        onRefresh={refreshNow}
      />
      <RecordGroup settings={settings} state={settingsState} onSave={save} />
      <SitesGroup
        domains={settings?.excludedDomains ?? EMPTY}
        state={settingsState}
        enabled={s.enabled}
        onSave={save}
        unprotected={unprotected}
        guardFailed={guardFailed}
        guardError={guardError}
        onEngine={onEngine}
      />
      <DataGroup />
    </div>
  );
});

/* ---------------- 连接（#27 #28） ---------------- */

const STATE_TONE: Record<ConnState, StatusTone> = { connected: "ok", guard_only: "off", paused: "off", disconnected: "off", not_set_up: "off" };
const STATE_LABEL: Record<ConnState, string> = {
  connected: "已连接",
  guard_only: "不记网页",
  paused: "已暂停",
  disconnected: "未连接",
  not_set_up: "未设置",
};
const PAUSE_TEXT = {
  paused: "录制已停止，网页记录跟着暂停",
  app_excluded: "这个浏览器在「记录范围」里被排除，网页记录跟着暂停",
  disabled: "已关闭「接收浏览器扩展的网页记录」",
} as const;
/** 只记截图保护要用的信息时的说明（见 browserModel guardOnlyKind） */
const GUARD_ONLY_TEXT: Record<GuardOnlyKind, string> = {
  same_brand:
    "这个浏览器或它的其他版本（Beta、Canary、分支版等）在「记录范围」里被排除，ScreenMemo 分不清是哪一个，所以不记网址、标题、搜索词和下载；只记哪个标签在前台，让排除的网站和无痕窗口照样不被截图",
  // 报 chromium 时，宿主认不出拉起它的浏览器进程，排除清单里表外的应用（不一定是浏览器）也会让它只记这些，
  // 和扩展弹窗的说法一致，不再叫用户去取消排除 Chromium 系浏览器（复审 host-ext#1 跟进）
  unknown_brand:
    "认不出这是哪个浏览器，它可能就是「记录范围」里排除的某个应用，所以不记网址、标题、搜索词和下载；只记哪个标签在前台，让排除的网站和无痕窗口照样不被截图",
};

/** 状态标签：只记截图保护要用的信息、品牌认得出时按「已排除」显示（复审 S1：别显示成「已连接」） */
function stateLabel(state: ConnState, brand: string): string {
  return guardOnlyKind(state, brand) === "same_brand" ? "已排除" : STATE_LABEL[state];
}

type Busy = null | "register" | "unregister" | "diag";

const ConnectionGroup = memo(function ConnectionGroup({
  status,
  state,
  error,
  now,
  skipIncognito,
  onStatus,
  onRefresh,
}: {
  status: IntegrationStatus | null;
  state: LoadState;
  error: string | null;
  now: number;
  skipIncognito: boolean;
  onStatus: (raw: unknown) => boolean;
  onRefresh: () => Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState<Busy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<BrowserId | "all" | null>(null);
  const [alsoClear, setAlsoClear] = useState(false);
  const [copied, setCopied] = useState(false);
  const [stepsOpen, setStepsOpen] = useState<boolean | null>(null);
  // 连上 / 掉线时安装步骤回到默认（没连上就展开）：连着时收起过、掉线后修复步骤也要看得到（#25）
  const connectedNow = setupProgress(status).connected;
  const [stepsFor, setStepsFor] = useState(connectedNow);
  if (stepsFor !== connectedNow) {
    setStepsFor(connectedNow);
    setStepsOpen((open) => stepsOpenAfter(open, stepsFor, connectedNow));
  }

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const run = async (kind: Exclude<Busy, null>, work: () => Promise<void>, fail: (e: unknown) => string) => {
    setBusy(kind);
    setActionError(null);
    try {
      await work();
    } catch (e) {
      setActionError(fail(e));
    } finally {
      setBusy(null);
    }
  };

  /** 写 / 删注册表失败不抛，跟着状态回来（#9）：「Brave：ERROR: …」逐个列出；没有返回 null */
  const failures = (raw: unknown): string | null => {
    const list = actionErrors(raw).map((e) => tf("{name}：{e}", { name: browserName(e.browser), e: t(e.error) }));
    return list.length > 0 ? list.join(currentLang() === "en" ? "; " : "；") : null;
  };

  const register = (browsers?: BrowserId[]) =>
    run(
      "register",
      async () => {
        const raw = await invoke("browser_register", browsers ? { browsers } : {});
        onStatus(raw);
        await onRefresh();
        const failed = failures(raw);
        if (failed) setActionError(tf("连接失败：{e}", { e: failed }));
      },
      (e) => (isMissingCommand(e) ? t("需要更新 ScreenMemo 才能连接浏览器") : tf("连接失败：{e}", { e: t(errorText(e)) })),
    );

  const unregister = (target: BrowserId | "all") =>
    run(
      "unregister",
      async () => {
        // 单个浏览器带 fallback：连同它会退回去读的注册一起删（Windows 上 Edge 会读 Chromium / Chrome 的），
        // 会一起断开的浏览器（含借用 Chrome 注册的 Opera 等）确认里已经列出来了（#7 #10、复审 settings#3）。
        // 主进程删完注册会写断开标记、等还连着的宿主退出再返回（复审 settings#1），所以之后再清除记录不会被宿主收尾的行补上。
        // 断开成功、清除失败时不算断开失败：照样应用新状态、关掉确认，清除的错误单独说（复审 ui#6）
        const clear = target === "all" && alsoClear;
        const { raw, clearFailure } = await unregisterThenClear(
          invoke,
          target === "all" ? {} : { browsers: [target], fallback: true },
          clear,
        );
        // 清除失败时也可能已经删掉一部分（分批删），统计照样重读
        if (clear) window.dispatchEvent(new Event(STORAGE_EVENT));
        setConfirm(null);
        setAlsoClear(false);
        onStatus(raw);
        // 删完重新检测一遍，状态以检测为准
        await onRefresh();
        const failed = failures(raw);
        const clearError = clearFailure ? t(errorText(clearFailure.error)) : null;
        const messages = [
          failed ? tf("断开失败：{e}", { e: failed }) : null,
          clearError
            ? failed
              ? tf("清除网页记录失败：{e}", { e: clearError })
              : tf("已断开，但清除网页记录失败：{e}", { e: clearError })
            : null,
        ].filter((m): m is string => m !== null);
        if (messages.length > 0) setActionError(messages.join(currentLang() === "en" ? "; " : "；"));
      },
      (e) => (isMissingCommand(e) ? t("需要更新 ScreenMemo 才能断开浏览器") : tf("断开失败：{e}", { e: t(errorText(e)) })),
    );

  const copyDiagnostics = () =>
    run(
      "diag",
      async () => {
        const text = await invoke<string>("browser_diagnostics");
        await navigator.clipboard.writeText(String(text ?? ""));
        setCopied(true);
      },
      (e) => (isMissingCommand(e) ? t("需要更新 ScreenMemo 才能复制诊断信息") : tf("复制失败：{e}", { e: t(errorText(e)) })),
    );

  const head = { id: "set-b-browser-connect", label: t("连接") };
  if (state === "missing") {
    return (
      <Group {...head}>
        <UpdateRow desc={t("当前运行的 ScreenMemo 还不能连接浏览器；更新或重启 ScreenMemo 后再试")} />
      </Group>
    );
  }
  if (!status) {
    return (
      <Group {...head}>
        {state === "error" ? (
          <Row title={t("无法读取连接状态")} desc={error ?? undefined} status={<Status tone="warn">{t("出错")}</Status>}>
            <Button size="sm" onClick={() => void onRefresh()}>
              {t("重试")}
            </Button>
          </Row>
        ) : (
          <Row title={t("正在检查浏览器…")} status={<Status tone="off">{t("检测中")}</Status>} />
        )}
      </Group>
    );
  }

  const listed = listedBrowsers(status);
  const others = otherBrowsers(status);
  const via = otherRegistration(status);
  const prog = setupProgress(status);
  const connectedCount =
    status.browsers.filter((b) => b.state === "connected").length + others.filter((o) => o.state === "connected").length;
  const anyRegistered = status.browsers.some((b) => b.registered);
  const steps = setupStepsView(stepsOpen, prog.connected);
  const disabled = busy !== null;
  /** 「立即连接」只写回 target 的注册时会跟着连回来的浏览器；其中有在设置里断开过的就用警示的样式说（复审 S3） */
  const connectAlso = (target: BrowserId, exclude?: string): AlsoConnect => {
    const ids = alsoConnected(status, target, exclude);
    return { ids, warn: revokedAmong(status, ids) };
  };

  return (
    <Group
      {...head}
      aside={connectedCount > 0 ? tf("已连接 {n} 个浏览器", { n: connectedCount }) : undefined}
      foot={t(
        "复制的诊断信息不含任何网址和标题。和 ScreenMemo 断开期间，扩展最多暂存 10 分钟的事件，而且只放在浏览器内存里，浏览器关掉就没了。",
      )}
    >
      {listed.length === 0 && others.length === 0 && (
        <Row
          title={t("没有找到支持的浏览器")}
          desc={t("目前支持 Google Chrome、Microsoft Edge、Brave 和 Chromium")}
          status={<Status tone="off">{t("未安装")}</Status>}
        />
      )}
      {listed.map((b) => (
        <BrowserRow
          key={b.id}
          b={b}
          also={confirm === b.id ? alsoDisconnected(status, b.id) : []}
          alsoOthers={confirm === b.id ? othersDisconnected(status, b.id) : []}
          alsoConnect={connectAlso(b.id)}
          otherVia={status.otherVia}
          now={now}
          skipIncognito={skipIncognito}
          disabled={disabled}
          confirming={confirm === b.id}
          onConnect={() => void register([b.id])}
          onAskDisconnect={() => setConfirm(b.id)}
          onCancel={() => setConfirm(null)}
          onDisconnect={() => void unregister(b.id)}
          busy={busy === "unregister"}
        />
      ))}
      {others.map((o) => (
        <OtherBrowserRow
          key={o.id}
          o={o}
          via={via}
          registered={othersRegistered(status)}
          alsoConnect={via ? connectAlso(via.id, o.id) : NO_ALSO_CONNECT}
          now={now}
          skipIncognito={skipIncognito}
          disabled={disabled}
          onConnect={via ? () => void register([via.id]) : undefined}
        />
      ))}

      {steps.toggle && (
        <div className="set-bw-block">
          <Disclosure open={steps.open} onToggle={() => setStepsOpen(!steps.open)} controls="set-bw-steps">
            {t("安装步骤")}
          </Disclosure>
        </div>
      )}
      {steps.open && (
        <SetupSteps
          status={status}
          others={others}
          prog={prog}
          busy={busy === "register"}
          disabled={disabled}
          onRegister={() => void register()}
        />
      )}

      <div className="set-bw-actions">
        <Button size="sm" variant="ghost" onClick={() => void copyDiagnostics()} disabled={disabled}>
          {copied ? <Check size={14} strokeWidth={2} aria-hidden /> : <Copy size={14} strokeWidth={1.75} aria-hidden />}
          {copied ? t("已复制") : t("复制诊断信息")}
        </Button>
        {anyRegistered && (
          <Button size="sm" variant="ghost" onClick={() => setConfirm("all")} disabled={disabled || confirm === "all"}>
            {t("全部断开并移除")}
          </Button>
        )}
      </div>
      {confirm === "all" && (
        <Confirm
          text={t(
            "断开所有浏览器，并移除这台电脑上的连接信息？扩展仍装在浏览器里，工具栏图标会显示红色「!」；要彻底移除，请在浏览器的扩展页删除它。",
          )}
          confirmLabel={t("全部断开")}
          busy={busy === "unregister"}
          onCancel={() => {
            setConfirm(null);
            setAlsoClear(false);
          }}
          onConfirm={() => void unregister("all")}
        >
          <Checkbox
            className="set-bw-check"
            checked={alsoClear}
            onCheckedChange={setAlsoClear}
            label={t("同时清除所有网页记录（截图不受影响）")}
          />
        </Confirm>
      )}
      {state === "error" && (
        <div className="set-row-error" role="alert">
          {tf("刷新连接状态失败：{e}", { e: error ?? "" })}
        </div>
      )}
      {actionError && (
        <div className="set-row-error" role="alert">
          {actionError}
        </div>
      )}
    </Group>
  );
});

/** 中文用顿号、英文用逗号连起几个浏览器名 */
const joinNames = (ids: readonly string[]) => ids.map(browserName).join(currentLang() === "en" ? ", " : "、");

/** 几句直接拼起来：中文不加空格，英文用空格隔开 */
const joinSentences = (parts: readonly string[]) => parts.join(currentLang() === "en" ? " " : "");

/** 「立即连接」会连带连上的浏览器（见 alsoConnected）；warn = 其中有在设置里断开过的 */
type AlsoConnect = { ids: string[]; warn: boolean };
const NO_ALSO_CONNECT: AlsoConnect = { ids: [], warn: false };

/** 连带连接的说明：其中有用户在设置里断开过的浏览器时用警示的样式 */
const alsoConnectLine = (key: string, text: string, warn: boolean): ReactNode => (warn ? <Warn key={key}>{text}</Warn> : text);

/** 版本和最近活动：「扩展 0.2.0 · 浏览器 157 · 最近活动 …」 */
function sourceMeta(latest: SourceInfo | null, now: number): string | null {
  if (!latest) return null;
  const major = latest.browserVersion?.split(".")[0];
  const meta = [
    latest.extensionVersion ? tf("扩展 {v}", { v: latest.extensionVersion }) : null,
    major ? tf("浏览器 {v}", { v: major }) : null,
    latest.lastReceivedAt ? tf("最近活动 {time}", { time: fmtLast(latest.lastReceivedAt, now, fmt) }) : null,
  ].filter(Boolean);
  return meta.length ? meta.join(" · ") : null;
}

/**
 * 来源的说明行：暂停原因 / 只记截图保护要用的信息的原因、扩展过旧、最近跳过的消息、无痕窗口、最近错误（四个浏览器行和 Opera 等只读行共用）。
 * brand = 这一行的浏览器品牌；page = 扩展管理页，不知道时 null
 */
function sourceNotes(sources: SourceInfo[], state: ConnState, brand: string, now: number, skipIncognito: boolean, page: string | null): ReactNode[] {
  const lines: ReactNode[] = [];
  const live = sources.filter((s) => sourceLive(s, now) || s.paused === true);
  const reason = sources.find((s) => s.paused && s.reason)?.reason ?? null;
  if (state === "paused" && reason) lines.push(t(PAUSE_TEXT[reason]));
  const guardOnly = guardOnlyKind(state, brand);
  if (guardOnly) lines.push(t(GUARD_ONLY_TEXT[guardOnly]));
  const outdated = sources.some((s) => extensionOutdated(s, now));
  if (outdated) {
    lines.push(<Warn key="old">{t("扩展需要更新：请在浏览器的扩展页更新 ScreenMemo 扩展")}</Warn>);
  }
  // 宿主跳过了超长 / 坏掉的消息（多半是 0.2.0 及更早的扩展整批补发）：只提醒最近一小时的，连接和写库本身正常（复审 host#2）
  const skipped = skipNotice(sources, now);
  if (skipped !== null) {
    lines.push(
      <Warn key="skip">
        {skipped === 1
          ? t("扩展发来的 1 批记录太大或无法读取，已跳过，这批网页记录没有保存。")
          : tf("扩展发来的 {n} 批记录太大或无法读取，已跳过，这些网页记录没有保存。", { n: skipped })}
        {!outdated && <>{currentLang() === "en" ? " " : ""}{t("如果扩展不是最新版，请在浏览器的扩展页更新它。")}</>}
      </Warn>,
    );
  }
  if (skipIncognito && live.length > 0) {
    const denied = live.some((s) => s.incognitoAllowed === false);
    const allowed = live.every((s) => s.incognitoAllowed === true);
    if (denied) {
      lines.push(
        <span key="inc" className="set-bw-line">
          <Warn>{t("无痕窗口：扩展无权访问，照常截图")}</Warn>
          <span className="set-bw-line">
            {page
              ? tf("在 {page} 打开 ScreenMemo 扩展的「详细信息」，允许它在无痕 / InPrivate 窗口中运行（它在那里什么都不会记录）", { page })
              : t("在浏览器的扩展页打开 ScreenMemo 扩展的「详细信息」，允许它在无痕窗口中运行（它在那里什么都不会记录）")}
          </span>
        </span>,
      );
    } else if (allowed) {
      lines.push(t("无痕窗口：已保护"));
    }
  }
  const lastError = latestSource(sources)?.error;
  if (lastError) lines.push(<Warn key="err">{tf("最近错误：{e}", { e: lastError })}</Warn>);
  return lines;
}

function rowDesc(lines: ReactNode[]): ReactNode {
  if (lines.length === 0) return undefined;
  return (
    <>
      {lines.map((line, i) => (
        <span key={i} className="set-bw-line">
          {line}
        </span>
      ))}
    </>
  );
}

function rowTitle(name: string, profiles: number): ReactNode {
  return (
    <>
      {name}
      {profiles > 1 && (
        <span className="set-bw-muted">
          <span aria-hidden> · </span>
          {tf("{n} 个配置", { n: profiles })}
        </span>
      )}
    </>
  );
}

/**
 * 断开之后的说明（四个浏览器行和 Opera 等只读行共用；复审 settings#1）：
 * 注册删了来源却还在线（旧宿主要等浏览器重启）、在设置里断开过（还没重新连接 / 重新连接了、等扩展自己重连）。没有返回 null
 */
function disconnectNote(registered: boolean, sources: SourceInfo[], state: ConnState): string | null {
  switch (disconnectNoteKind(registered, sources, state)) {
    case "still_recording":
      return t("连接信息已移除，但这个浏览器还在记录；最晚在浏览器重启后停止");
    case "reconnected":
      return t("已重新连接这台电脑：扩展会自动连上（最长约 10 分钟）；也可以在浏览器工具栏点开 ScreenMemo 扩展，点「重新连接」");
    case "disconnected":
      return t("已断开，ScreenMemo 不再接收这个浏览器的网页记录");
    default:
      return null;
  }
}

function BrowserRow({
  b,
  also,
  alsoOthers,
  alsoConnect,
  otherVia,
  now,
  skipIncognito,
  disabled,
  confirming,
  busy,
  onConnect,
  onAskDisconnect,
  onCancel,
  onDisconnect,
}: {
  b: BrowserStatus;
  /** 确认断开时，会一起断开的其他浏览器（Edge 会退回读 Chromium / Chrome 的注册） */
  also: BrowserId[];
  /** 确认断开时，会一起断开的 Opera、Vivaldi 等（它们借用 otherVia 的注册） */
  alsoOthers: string[];
  /** 点「立即连接」只写回这个浏览器的注册，会跟着连回来的其他浏览器（Edge 退回读 Chrome 的键、借用 Chrome 注册的 Opera 等） */
  alsoConnect: AlsoConnect;
  otherVia: BrowserId | null;
  now: number;
  skipIncognito: boolean;
  disabled: boolean;
  confirming: boolean;
  busy: boolean;
  onConnect: () => void;
  onAskDisconnect: () => void;
  onCancel: () => void;
  onDisconnect: () => void;
}) {
  const t = useT();
  const name = browserName(b.id);
  const sources = visibleSources(b.sources);
  const lines: ReactNode[] = [];

  const meta = sourceMeta(latestSource(sources), now);
  if (meta) lines.push(meta);
  const afterDisconnect = disconnectNote(b.registered, sources, b.state);
  if (b.registered && !b.manifestOk) {
    lines.push(<Warn key="broken">{t("连接信息已损坏：点「修复」重新连接")}</Warn>);
  } else if (afterDisconnect) {
    lines.push(stillRecordingAfterRemoval(b.registered, b.state) ? <Warn key="removed">{afterDisconnect}</Warn> : afterDisconnect);
  } else if (b.state === "not_set_up") {
    lines.push(
      b.registered
        ? tf("已连接这台电脑，还没收到扩展的消息：在 {name} 里装上 ScreenMemo 扩展", { name })
        : t("还没有连接这台电脑"),
    );
  } else if (b.state === "disconnected") {
    lines.push(t("浏览器没在运行，或者扩展被停用了"));
  }
  // Windows 上 Edge 找不到自己的注册时读 Chromium / Chrome 的：说清楚它连着的是谁的（#7 #10）
  if (b.registered && b.via && b.via !== b.id) lines.push(tf("使用 {name} 的连接信息", { name: browserName(b.via) }));
  // 「立即连接」会连带连上的浏览器先说出来：用户可能刚断开过其中的 Edge（复审 S3）
  if (canConnect(b) && alsoConnect.ids.length > 0) {
    const text = joinSentences([
      tf("{names} 也会使用 {name} 的连接信息，点「立即连接」后会一起连接。", { names: joinNames(alsoConnect.ids), name }),
      t("只想停止一个浏览器的记录，可以在它的扩展页关闭 ScreenMemo 扩展。"),
    ]);
    lines.push(alsoConnectLine("also-connect", text, alsoConnect.warn));
  }
  lines.push(...sourceNotes(sources, b.state, b.id, now, skipIncognito, EXTENSION_PAGES[b.id]));

  const confirmText = tf(
    "断开 {name}？ScreenMemo 扩展仍装在浏览器里，工具栏图标会显示红色「!」；要彻底移除，请在浏览器的扩展页删除它。已有的网页记录保留。",
    { name },
  );
  // 会一起断开的浏览器：Edge 的回落（#7 #10），以及借用 Chrome 注册的 Opera、Vivaldi 等（复审 settings#3 / cross#4）
  const alsoParts = [
    also.length > 0
      ? tf("会同时断开 {others}：Microsoft Edge 找不到自己的连接信息时，会改用 Chromium 或 Google Chrome 的。", { others: joinNames(also) })
      : null,
    alsoOthers.length > 0 && otherVia
      ? tf("{names} 使用 {via} 的连接信息，也会一起断开。", { names: joinNames(alsoOthers), via: browserName(otherVia) })
      : null,
  ].filter((part): part is string => part !== null);
  const alsoText =
    alsoParts.length > 0 ? joinSentences([...alsoParts, t("只想停止一个浏览器的记录，可以在它的扩展页关闭 ScreenMemo 扩展。")]) : null;

  return (
    <>
      <Row
        id={`browser-${b.id}`}
        title={rowTitle(name, sources.length)}
        desc={rowDesc(lines)}
        status={<Status tone={STATE_TONE[b.state]}>{t(stateLabel(b.state, b.id))}</Status>}
      >
        {b.registered && !b.manifestOk ? (
          <Button size="sm" onClick={onConnect} disabled={disabled}>
            {t("修复")}
          </Button>
        ) : canConnect(b) ? (
          <Button size="sm" onClick={onConnect} disabled={disabled}>
            {t("立即连接")}
          </Button>
        ) : null}
        {canDisconnect(b) && (
          <Button size="sm" variant="ghost" onClick={onAskDisconnect} disabled={disabled || confirming}>
            {t("断开")}
          </Button>
        )}
      </Row>
      {confirming && (
        <Confirm
          text={
            alsoText ? (
              <>
                <span className="set-bw-line">{confirmText}</span>
                <span className="set-bw-line">
                  <Warn>{alsoText}</Warn>
                </span>
              </>
            ) : (
              confirmText
            )
          }
          label={alsoText ? `${confirmText} ${alsoText}` : undefined}
          confirmLabel={t("断开")}
          busy={busy}
          onCancel={onCancel}
          onConfirm={onDisconnect}
        />
      )}
    </>
  );
}

/**
 * Opera、Vivaldi 等借用别的浏览器的注册连上来的浏览器：没有自己的注册可断开（#17 #22）。
 * via = 它们借用的那个浏览器的状态行（Windows 上是 Google Chrome；不知道时 null）：说明用的是谁的连接信息；
 * 那份注册被删了（断开了 Chrome，或带 fallback 断开了 Edge）就说清楚原因，并给「立即连接」把它补回来（复审 settings#3 / cross#4）；
 * 补回来时会连带连上的浏览器（Windows 上 Edge 自己的键没了会读 Chrome 的）点之前就列出来（复审 S3）。
 */
function OtherBrowserRow({
  o,
  via,
  registered,
  alsoConnect,
  now,
  skipIncognito,
  disabled,
  onConnect,
}: {
  o: OtherBrowser;
  via: BrowserStatus | null;
  /** 它们现在还找得到本应用的注册吗（见 othersRegistered：不知道借用谁的时，一份注册都不剩就是没有） */
  registered: boolean;
  /** 点「立即连接」写回 via 的注册时，除了 via 自己还会跟着连回来的浏览器（见 alsoConnected） */
  alsoConnect: AlsoConnect;
  now: number;
  skipIncognito: boolean;
  disabled: boolean;
  onConnect?: () => void;
}) {
  const t = useT();
  const lines: ReactNode[] = [];
  const meta = sourceMeta(latestSource(o.sources), now);
  if (meta) lines.push(meta);
  const viaName = via ? browserName(via.id) : null;
  const afterDisconnect = disconnectNote(registered, o.sources, o.state);
  if (stillRecordingAfterRemoval(registered, o.state) && afterDisconnect) {
    lines.push(<Warn key="removed">{afterDisconnect}</Warn>);
  } else if (via && viaName && !via.registered) {
    const removed = tf("使用 {via} 的连接信息，它已被移除：点「立即连接」恢复（{names} 也会一起连接）", {
      via: viaName,
      names: joinNames([via.id, ...alsoConnect.ids]),
    });
    lines.push(
      alsoConnect.ids.length > 0
        ? alsoConnectLine(
            "also-connect",
            joinSentences([removed, t("只想停止一个浏览器的记录，可以在它的扩展页关闭 ScreenMemo 扩展。")]),
            alsoConnect.warn,
          )
        : removed,
    );
  } else if (afterDisconnect) {
    lines.push(afterDisconnect);
  } else if (o.state === "disconnected") {
    lines.push(t("浏览器没在运行，或者扩展被停用了"));
  }
  if (via && viaName && via.registered) lines.push(tf("使用 {name} 的连接信息", { name: viaName }));
  lines.push(...sourceNotes(o.sources, o.state, o.id, now, skipIncognito, OTHER_EXTENSION_PAGES[o.id] ?? null));
  if (o.state !== "disconnected") lines.push(t("要断开，请在这个浏览器的扩展页停用 ScreenMemo 扩展"));
  return (
    <Row
      id={`browser-${o.id.replace(/[^a-z0-9-]/gi, "")}`}
      title={rowTitle(browserName(o.id), o.sources.length)}
      desc={rowDesc(lines)}
      status={<Status tone={STATE_TONE[o.state]}>{t(stateLabel(o.state, o.id))}</Status>}
    >
      {via && !via.registered && onConnect && (
        <Button size="sm" onClick={onConnect} disabled={disabled}>
          {t("立即连接")}
        </Button>
      )}
    </Row>
  );
}

/** 三步清单：连接这台电脑 → 获取扩展 → 等待连接（#28） */
function SetupSteps({
  status,
  others,
  prog,
  busy,
  disabled,
  onRegister,
}: {
  status: IntegrationStatus;
  others: OtherBrowser[];
  prog: ReturnType<typeof setupProgress>;
  busy: boolean;
  disabled: boolean;
  onRegister: () => void;
}) {
  const t = useT();
  const installed = status.browsers.filter((b) => b.installed).map((b) => b.id);
  const targets: BrowserId[] = installed.length ? installed : status.browsers.map((b) => b.id);
  const connected = [...status.browsers.filter((b) => isOn(b.state)).map((b) => b.id), ...others.filter((o) => isOn(o.state)).map((o) => o.id)];
  return (
    <ol className="set-bw-steps" id="set-bw-steps" aria-label={t("连接浏览器的步骤")}>
      <Step
        n={1}
        done={prog.registered}
        title={t("连接这台电脑")}
        desc={
          IS_WINDOWS
            ? t("让浏览器扩展找得到 ScreenMemo。只写当前用户的注册表，不需要管理员权限，不联网。")
            : t("让浏览器扩展找得到 ScreenMemo。只在当前用户的浏览器配置目录里写一个说明文件，不需要管理员权限，不联网。")
        }
      >
        {!prog.registered && (
          <Button variant="primary" size="sm" onClick={onRegister} disabled={disabled}>
            {busy ? t("正在连接…") : prog.broken ? t("修复连接") : t("连接浏览器")}
          </Button>
        )}
      </Step>
      <Step
        n={2}
        done={prog.seen}
        title={t("获取扩展")}
        desc={<ExtensionHelp targets={targets} devMode={status.devMode} extensionDir={status.extensionDir} />}
      />
      <Step
        n={3}
        done={prog.connected}
        title={t("等待连接")}
        desc={
          <span role="status">
            {prog.connected ? tf("{names} 已连接", { names: joinNames(connected) }) : t("装好扩展后会自动连上，这里每 5 秒检查一次")}
          </span>
        }
      />
    </ol>
  );
}

function Step({ n, done, title, desc, children }: { n: number; done: boolean; title: string; desc: ReactNode; children?: ReactNode }) {
  const t = useT();
  return (
    <li className="set-bw-step" data-done={done ? "" : undefined}>
      <span className="set-bw-step-mark" aria-hidden>
        {done ? <Check size={12} strokeWidth={2.25} /> : n}
      </span>
      <div className="set-bw-step-body">
        <div className="set-bw-step-title">
          {title}
          {done && <span className="set-bw-sr">{t("（已完成）")}</span>}
        </div>
        <div className="set-bw-step-desc">{desc}</div>
      </div>
      {children && <div className="set-bw-step-ctl">{children}</div>}
    </li>
  );
}

function ExtensionHelp({ targets, devMode, extensionDir }: { targets: BrowserId[]; devMode: boolean; extensionDir: string | null }) {
  const t = useT();
  // 「加载已解压的扩展」只在主进程给了扩展文件夹时（开发版）出现：发行版不带这个文件夹，没上架的浏览器只说暂时装不了（#11）
  const { stores, unpacked, unavailable } = extensionHelpPlan(targets, devMode, extensionDir, STORE_URLS);
  const pages = [...new Set(unpacked.map((id) => EXTENSION_PAGES[id]))];
  return (
    <>
      {unavailable.length > 0 && (
        <span className="set-bw-line">
          {stores.length === 0
            ? t("ScreenMemo 扩展还没有上架浏览器的扩展商店，暂时还不能安装；上架后这里会出现安装按钮。")
            : tf("ScreenMemo 扩展还没有上架 {names} 的扩展商店；上架后这里会出现安装按钮。", { names: joinNames(unavailable) })}
        </span>
      )}
      {stores.length > 0 && (
        <span className="set-bw-line set-bw-links">
          {stores.map((id) => (
            <Button key={id} size="sm" onClick={() => window.open(STORE_URLS[id], "_blank", "noopener")}>
              {tf("从{store}安装", { store: t(STORE_NAMES[id]) })}
            </Button>
          ))}
        </span>
      )}
      {stores.length > 0 && <span className="set-bw-line">{t("商店打不开时，可以改用 Microsoft Edge 和它的加载项商店。")}</span>}
      {unpacked.length > 0 && (
        <>
          <span className="set-bw-line">
            {devMode ? t("开发版：加载已解压的扩展。") : t("扩展还没上架这个浏览器的商店，先加载已解压的扩展：")}
          </span>
          <span className="set-bw-line">
            {t("1. 在浏览器地址栏打开")}{" "}
            {pages.map((page) => (
              <CopyText key={page} text={page} label={t("复制地址")} />
            ))}
          </span>
          <span className="set-bw-line">{t("2. 打开「开发者模式」，点「加载已解压的扩展程序」")}</span>
          <span className="set-bw-line">
            {t("3. 选择 ScreenMemo 的 browser-extension 文件夹")}
            {extensionDir && (
              <>
                {" "}
                <CopyText text={extensionDir} label={t("复制文件夹路径")} path />
              </>
            )}
          </span>
          {unpacked.includes("edge") && (
            <span className="set-bw-line">
              {t("Edge 每次启动都会提示「关闭开发人员模式下的扩展」，点「关闭」会把 ScreenMemo 扩展停用；停用后到 edge://extensions 重新打开它。")}
            </span>
          )}
        </>
      )}
      <span className="set-bw-line">
        {t("安装时浏览器会提示两项权限：读取浏览历史（记下当前标签的网址和标题）、与协作的本机应用通信（把记录交给这台电脑上的 ScreenMemo）。")}
      </span>
      <span className="set-bw-line">{t("从不读取：页面内容、表单和输入、密码、cookie。")}</span>
    </>
  );
}

/* ---------------- 记录（#25 #26 #15 #16 #32） ---------------- */

const RecordGroup = memo(function RecordGroup({
  settings,
  state,
  onSave,
}: {
  settings: BrowserSettings | null;
  state: LoadState;
  onSave: SaveFn;
}) {
  const t = useT();
  const ready = state === "ready" && settings != null;
  const s = settings ?? DEFAULT_BROWSER_SETTINGS;
  const off = !ready || !s.enabled;
  const [confirmIncognito, setConfirmIncognito] = useState(false);
  const [incognitoHint, setIncognitoHint] = useState(false);
  const [whatOpen, setWhatOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 读回设置前开关一律「关 + 禁用」，读回后换 key 重新挂载：不会先画成缺省值再弹到真实值（和设置页其他开关一致）
  const key = ready ? "ready" : "loading";

  const put = async (patch: Partial<BrowserSettings>) => {
    setError(null);
    const e = await onSave(patch);
    if (e) setError(e);
  };
  const focusSwitch = (row: string) =>
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`#set-row-${row} [role="switch"]`)?.focus());

  return (
    <Group
      id="set-b-browser-record"
      label={t("记录")}
      foot={t(
        "修改几秒内生效。网页记录只保存在这台电脑上；开启「设置 › AI › 在归纳中使用浏览器扩展信息」时，站点名和标签标题会和截图一起发给动态归纳所选的服务商，再打开那里的「包含搜索词和下载」时，搜索词和下载的文件名也会一起发送。",
      )}
    >
      {state === "missing" && <UpdateRow desc={t("当前运行的 ScreenMemo 还不能修改浏览器设置；更新或重启 ScreenMemo 后再试")} />}
      {state === "error" && (
        <Row title={t("无法读取浏览器设置")} status={<Status tone="warn">{t("出错")}</Status>} />
      )}
      <Row
        id="browserEnabled"
        title={t("接收浏览器扩展的网页记录")}
        desc={
          <>
            <span className="set-bw-line">
              {t("让动态和查看器显示你看过的网页。关闭后不再记录新的网页；动态、查看器和 AI 也不再使用已有记录（已有记录可在下方「浏览器记录」清除）；按网站排除和跳过无痕窗口也会一起停止。")}
            </span>
            {ready && !s.enabled && s.excludedDomains.length > 0 && (
              <span className="set-bw-line">
                <Warn role="note">
                  {tf("排除的 {n} 个网站现在不生效：在浏览器里打开它们时会照常截图", { n: s.excludedDomains.length })}
                </Warn>
              </span>
            )}
          </>
        }
      >
        <Switch
          key={key}
          checked={ready && s.enabled}
          disabled={!ready}
          onChange={(next) => {
            setConfirmIncognito(false);
            void put({ enabled: next });
          }}
          ariaLabel={t("接收浏览器扩展的网页记录")}
        />
      </Row>
      <div className="set-bw-sub" data-off={off ? "" : undefined}>
        <Row
          id="browserIncognito"
          title={t("跳过无痕 / InPrivate 窗口")}
          desc={t("不记网址和标题；扩展能看到的无痕窗口在前台时也不截图。扩展要在浏览器里获准进入无痕窗口才看得到它们，见上方各浏览器的状态。")}
        >
          <Switch
            key={key}
            checked={ready && s.skipIncognito}
            disabled={off || confirmIncognito}
            onChange={(next) => {
              if (next) {
                void put({ skipIncognito: true });
                setIncognitoHint(true);
              } else {
                setIncognitoHint(false);
                setConfirmIncognito(true);
              }
            }}
            ariaLabel={t("跳过无痕 / InPrivate 窗口")}
          />
        </Row>
        {confirmIncognito && (
          <Confirm
            text={t("关闭后，扩展能看到的无痕窗口会像普通窗口一样记下网址和标题，并照常截图。确定关闭？")}
            confirmLabel={t("关闭跳过")}
            onCancel={() => {
              setConfirmIncognito(false);
              focusSwitch("browserIncognito");
            }}
            onConfirm={() => {
              setConfirmIncognito(false);
              void put({ skipIncognito: false });
              focusSwitch("browserIncognito");
            }}
          />
        )}
        {incognitoHint && s.skipIncognito && (
          <p className="set-bw-note" role="status">
            {t("关闭期间记下的无痕页面仍保存在这台电脑上，可以在下方「浏览器记录」按时间清除。")}
            <button type="button" className="set-foot-link" onClick={() => setIncognitoHint(false)}>
              {t("知道了")}
            </button>
          </p>
        )}
        <Row
          id="browserSearch"
          title={t("记录搜索词")}
          desc={t(
            "从搜索结果页的网址里取出搜索词，保存在这台电脑上；只有在「设置 › AI」打开「包含搜索词和下载」时，才会和截图一起发给动态归纳所选的服务商。支持 Google、Bing、DuckDuckGo、百度、Yandex、Naver、Yahoo! JAPAN、Seznam 等搜索引擎，以及 YouTube、GitHub、Wikipedia、Amazon 等网站的站内搜索；关闭后网址里的搜索词也会去掉。",
          )}
        >
          <Switch
            key={key}
            checked={ready && s.recordSearch}
            disabled={off}
            onChange={(next) => void put({ recordSearch: next })}
            ariaLabel={t("记录搜索词")}
          />
        </Row>
        <Row
          id="browserDownloads"
          title={t("记录下载")}
          desc={
            <>
              <span className="set-bw-line">
              {t("记下文件名、来源网站和大小；不记本机文件夹。只有在「设置 › AI」打开「包含搜索词和下载」时，文件名才会发给动态归纳所选的服务商。")}
            </span>
              {ready && s.recordDownloads && (
                <span className="set-bw-line">
                  {t("还要在浏览器工具栏点开 ScreenMemo 扩展，点「允许记录下载」，扩展才拿得到下载权限。")}
                </span>
              )}
            </>
          }
        >
          <Switch
            key={key}
            checked={ready && s.recordDownloads}
            disabled={off}
            onChange={(next) => void put({ recordDownloads: next })}
            ariaLabel={t("记录下载")}
          />
        </Row>
        <Row
          id="browserUrlDetail"
          title={t("网址精细度")}
          desc={
            s.urlDetail === "domain"
              ? t("只记网站域名，不记路径和参数；动态和查看器里只看得到是哪个网站。只对以后的记录生效。")
              : t("记下完整网址（已去掉登录令牌、会话 id 等敏感参数）；更在意隐私可以改成只记域名。")
          }
        >
          <Select
            ariaLabel={t("网址精细度")}
            disabled={off}
            value={s.urlDetail}
            onChange={(v) => void put({ urlDetail: v as UrlDetail })}
            options={[
              { value: "full", label: t("完整网址") },
              { value: "domain", label: t("只记域名") },
            ]}
          />
        </Row>
      </div>
      <div className="set-bw-block" id="set-row-browserWhat">
        <Disclosure open={whatOpen} onToggle={() => setWhatOpen((v) => !v)} controls="set-bw-what">
          {t("记录哪些内容")}
        </Disclosure>
        {whatOpen && (
          <div className="set-bw-what" id="set-bw-what">
            <p className="set-bw-what-head">{t("会记录")}</p>
            <ul>
              <li>{t("当前标签的网址（已去掉登录令牌等敏感参数）和标题")}</li>
              <li>{t("标签和窗口的切换时间")}</li>
              <li>{t("正在发声的后台标签：只记网站，不记网址和标题")}</li>
              <li>{t("搜索词：开启「记录搜索词」时")}</li>
              <li>{t("下载：开启「记录下载」时，只记文件名、来源网站和大小")}</li>
            </ul>
            <p className="set-bw-what-head">{t("从不记录")}</p>
            <ul>
              <li>{t("页面内容、表单和输入、密码、cookie")}</li>
              <li>{t("以前的浏览历史：只记扩展连上之后发生的事")}</li>
            </ul>
            <p>
              {t(
                "网页记录只保存在这台电脑上。开启「设置 › AI › 在归纳中使用浏览器扩展信息」时，站点名和标签标题会和截图一起发给动态归纳所选的服务商；再打开那里的「包含搜索词和下载」时，搜索词和下载的文件名也会一起发送。",
              )}
            </p>
          </div>
        )}
      </div>
      {error && (
        <div className="set-row-error" role="alert">
          {error}
        </div>
      )}
    </Group>
  );
});

/* ---------------- 排除的网站（#21 #22） ---------------- */

const SitesGroup = memo(function SitesGroup({
  domains,
  state,
  enabled,
  onSave,
  unprotected,
  guardFailed,
  guardError,
  onEngine,
}: {
  domains: string[];
  state: LoadState;
  enabled: boolean;
  onSave: SaveFn;
  unprotected: Unprotected[];
  guardFailed: boolean;
  guardError: string | null;
  onEngine: (s: EngineStatus) => void;
}) {
  const t = useT();
  const ready = state === "ready";
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [undo, setUndo] = useState<{ domain: string; index: number } | null>(null);
  const [offer, setOffer] = useState<{ domain: string; display: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const domainsRef = useRef(domains);
  domainsRef.current = domains;
  const undoRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const add = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text) return;
      setAdding(true);
      setInputError(null);
      setNote(null);
      setError(null);
      try {
        const res = coerceNormalize(await invoke("normalize_domain_rule", { input: text }));
        if (!res) {
          setInputError(t("无法识别这个网站"));
          return;
        }
        if (!res.ok) {
          setInputError(res.error ? t(res.error) : t("这不是有效的网站地址，例如 bank.example"));
          return;
        }
        const covered = coveredBy(res.domain, domainsRef.current);
        if (covered) {
          setInputError(
            covered === res.domain
              ? tf("{d} 已在列表里", { d: res.display })
              : tf("{d} 已包含在 {p} 里（含子域名）", { d: res.display, p: toUnicodeDomain(covered) }),
          );
          return;
        }
        const e = await onSave({ excludedDomains: [...domainsRef.current, res.domain] });
        if (e) {
          setInputError(e);
          return;
        }
        setInput("");
        setUndo(null);
        setOffer({ domain: res.domain, display: res.display });
      } catch (e) {
        setInputError(isMissingCommand(e) ? t("需要更新 ScreenMemo 才能添加网站") : t(errorText(e)));
      } finally {
        setAdding(false);
      }
    },
    [onSave],
  );

  const remove = useCallback(
    (domain: string) => {
      const list = domainsRef.current;
      const index = list.indexOf(domain);
      if (index < 0) return;
      setError(null);
      setNote(null);
      setOffer((o) => (o?.domain === domain ? null : o));
      setUndo({ domain, index });
      requestAnimationFrame(() => undoRef.current?.focus());
      void onSave({ excludedDomains: list.filter((d) => d !== domain) }).then((e) => {
        if (e) {
          setError(e);
          setUndo(null);
        }
      });
    },
    [onSave],
  );

  const restore = async () => {
    if (!undo) return;
    const { domain, index } = undo;
    setUndo(null);
    const e = await onSave({ excludedDomains: restoreAt(domainsRef.current, domain, index) });
    if (e) setError(e);
  };

  const deleteRecords = async () => {
    if (!offer) return;
    setDeleting(true);
    try {
      const n = deletedCount(await invoke("delete_browser_events", { domain: offer.domain }));
      setNote(
        n == null
          ? tf("已删除 {d} 的网页记录", { d: offer.display })
          : n === 0
            ? tf("{d} 没有已存的网页记录", { d: offer.display })
            : tf("已删除 {d} 的 {n} 条网页记录", { d: offer.display, n }),
      );
      setOffer(null);
      window.dispatchEvent(new Event(STORAGE_EVENT));
    } catch (e) {
      setError(isMissingCommand(e) ? t("需要更新 ScreenMemo 才能删除网页记录") : tf("删除失败：{e}", { e: errorText(e) }));
    } finally {
      setDeleting(false);
    }
  };

  const restartEngine = async () => {
    setRestarting(true);
    setError(null);
    try {
      await invoke("stop_engine");
      onEngine(await invoke<EngineStatus>("start_engine"));
    } catch (e) {
      setError(tf("重启录制引擎失败：{e}", { e: errorText(e) }));
    } finally {
      setRestarting(false);
    }
  };

  const promiseAtRisk = enabled && domains.length > 0;
  return (
    <Group
      id="set-b-browser-sites"
      label={t("排除的网站")}
      aside={domains.length > 0 ? tf("{n} 个网站", { n: domains.length }) : undefined}
      foot={t("命中的页面（含子域名）不记网址和标题，在前台时也不截图。只对以后生效；本地文件和浏览器内置页面不能按网站排除。")}
    >
      {promiseAtRisk && guardFailed && (
        <Row
          title={<Warn>{t("浏览器排除规则暂不生效（读取浏览器事件失败）")}</Warn>}
          desc={guardError ?? t("录制引擎读不到浏览器事件，排除的网站在前台时会照常截图")}
        >
          <Button size="sm" onClick={() => void restartEngine()} disabled={restarting}>
            {restarting ? t("正在重启…") : t("重启录制引擎")}
          </Button>
        </Row>
      )}
      {promiseAtRisk && unprotected.length > 0 && (
        <div className="set-bw-warns" role="note">
          {unprotected.map((u) => (
            <span key={u.family} className="set-bw-line">
              <Warn>
                {u.supported
                  ? tf("{name} 未连接扩展：在 {name} 里打开这些网站仍会被截图", { name: browserName(u.family) })
                  : tf("{name} 暂不支持浏览器扩展：在 {name} 里打开这些网站仍会被截图", { name: browserName(u.family) })}
              </Warn>
            </span>
          ))}
        </div>
      )}
      {ready && !enabled && domains.length > 0 && (
        <p className="set-bw-note">{t("已关闭「接收浏览器扩展的网页记录」，排除规则现在不生效。")}</p>
      )}
      {state === "missing" ? (
        <UpdateRow desc={t("当前运行的 ScreenMemo 还不能编辑排除的网站；更新或重启 ScreenMemo 后再试")} />
      ) : (
        <div className="set-bw-add">
          <div className="set-bw-add-bar">
            <label className="set-input set-bw-add-input">
              <Globe size={14} strokeWidth={1.75} aria-hidden />
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  if (inputError) setInputError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void add(input);
                  } else if (e.key === "Escape" && input) {
                    e.stopPropagation();
                    setInput("");
                    setInputError(null);
                  }
                }}
                placeholder={t("添加网站，如 bank.example 或粘贴网址")}
                aria-label={t("要排除的网站")}
                aria-invalid={inputError ? true : undefined}
                aria-describedby={inputError ? "set-bw-add-error" : undefined}
                disabled={!ready}
                spellCheck={false}
                autoComplete="off"
                inputMode="url"
              />
            </label>
            <Button onClick={() => void add(input)} disabled={!ready || adding || !input.trim()}>
              <Plus size={14} strokeWidth={2} aria-hidden />
              {t("添加")}
            </Button>
          </div>
          {inputError && (
            <p className="set-bw-field-error" id="set-bw-add-error" role="alert">
              {inputError}
            </p>
          )}
        </div>
      )}
      {offer && (
        <Confirm
          text={tf(
            "{d} 已加入。同时删除这个网站已有的网页记录吗？截图不受影响；它们仍不会发给 AI，之后把网站移出清单也一样。不能按网站解除，只能在下方「浏览器记录」里把所有这类截图（删除记录时留下的无痕 / InPrivate 窗口截图也在内）一起解除。",
            { d: offer.display },
          )}
          confirmLabel={t("删除记录")}
          busy={deleting}
          onCancel={() => {
            setOffer(null);
            inputRef.current?.focus();
          }}
          onConfirm={() => void deleteRecords()}
        />
      )}
      {note && (
        <p className="set-bw-note" role="status">
          {note}
        </p>
      )}
      {ready && <SiteList domains={domains} onRemove={remove} />}
      {undo && (
        <div className="set-bw-undo" role="status">
          <span>{tf("已移除 {d}", { d: toUnicodeDomain(undo.domain) })}</span>
          <Button ref={undoRef} size="sm" variant="ghost" onClick={() => void restore()}>
            <Undo2 size={14} strokeWidth={1.75} aria-hidden />
            {t("撤销")}
          </Button>
        </div>
      )}
      {ready && <RecentSites domains={domains} enabled={enabled} onPick={add} />}
      {error && (
        <div className="set-row-error" role="alert">
          {error}
        </div>
      )}
    </Group>
  );
});

/** 排除列表：只在列表本身变化时重画（轮询不碰它） */
const SiteList = memo(function SiteList({ domains, onRemove }: { domains: string[]; onRemove: (domain: string) => void }) {
  const t = useT();
  if (domains.length === 0) {
    return <p className="set-bw-empty">{t("还没有排除任何网站。加进来的网站在前台时不截图，也不记网址和标题。")}</p>;
  }
  return (
    <ul className="set-bw-sites" aria-label={t("排除的网站")}>
      {domains.map((domain) => {
        const display = toUnicodeDomain(domain);
        // Unicode 和 punycode 写法不同时把 punycode 放进提示，防同形字
        return (
          <li key={domain} className="set-bw-site">
            <span className="set-bw-site-name" title={display !== domain ? `${display}（${domain}）` : display}>
              {display}
            </span>
            <span className="set-bw-site-tag">{t("含子域名")}</span>
            <button
              type="button"
              className="set-bw-icon-btn"
              aria-label={tf("移除 {d}", { d: display })}
              title={t("移除")}
              onClick={() => onRemove(domain)}
            >
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
});

/** 「从最近访问的网站中选择」：默认收起（共享屏幕时会露出浏览历史），展开时才读今天和昨天的网页条目 */
const RecentSites = memo(function RecentSites({
  domains,
  enabled,
  onPick,
}: {
  domains: string[];
  enabled: boolean;
  onPick: (domain: string) => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<{ domain: string; frames: number }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setFound(null);
    setFailed(false);
    Promise.all(
      recentDayKeys(Date.now(), 2).map((day) =>
        invoke<SegmentRow[]>("day_segments", { day, activity: true }).then((rows) => (Array.isArray(rows) ? rows : [])),
      ),
    )
      .then((days) => live && setFound(recentDomains(days.flat(), [], 40)))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open]);

  const excludedDisplay = useMemo(() => domains.map(toUnicodeDomain), [domains]);
  const shown = useMemo(
    () => (found ?? []).filter((f) => coveredBy(f.domain, excludedDisplay.map((d) => d.toLowerCase())) === null).slice(0, 12),
    [found, excludedDisplay],
  );

  return (
    <div className="set-bw-block">
      <Disclosure open={open} onToggle={() => setOpen((v) => !v)} controls="set-bw-recent">
        {t("从最近访问的网站中选择")}
      </Disclosure>
      {!open && <p className="set-bw-hint">{t("默认收起：展开后会列出今天和昨天访问过的网站，共享屏幕时请留意。")}</p>}
      {open && (
        <div className="set-bw-recent" id="set-bw-recent">
          {failed ? (
            <p className="set-bw-hint">{t("读取最近访问的网站失败")}</p>
          ) : found == null ? (
            <p className="set-bw-hint">{t("正在读取…")}</p>
          ) : shown.length === 0 ? (
            <p className="set-bw-hint">
              {!enabled ? t("已关闭接收网页记录，没有可选的网站") : t("今天和昨天没有可选的网站")}
            </p>
          ) : (
            <ul className="set-bw-chips" aria-label={t("最近访问的网站")}>
              {shown.map((f) => (
                <li key={f.domain}>
                  <button
                    type="button"
                    className="set-bw-chip"
                    disabled={picking !== null}
                    aria-label={tf("排除 {d}", { d: f.domain })}
                    onClick={() => {
                      setPicking(f.domain);
                      void onPick(f.domain).finally(() => setPicking(null));
                    }}
                  >
                    <Plus size={12} strokeWidth={2} aria-hidden />
                    {f.domain}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
});

/* ---------------- 浏览器记录（#30） ---------------- */

const RANGE_LABEL: Record<ClearRange, string> = {
  hour: "最近一小时",
  today: "今天",
  week: "最近 7 天",
  all: "全部",
};
const RANGE_CONFIRM: Record<ClearRange, string> = {
  hour: "永久删除最近一小时的网页记录？",
  today: "永久删除今天的网页记录？",
  week: "永久删除最近 7 天的网页记录？",
  all: "永久删除全部网页记录？",
};

const DataGroup = memo(function DataGroup() {
  const t = useT();
  const [stats, setStats] = useState<EventStats | null>(null);
  const [state, setState] = useState<LoadState>("loading");
  const [range, setRange] = useState<ClearRange>("hour");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      invoke("browser_events_stats")
        .then((raw) => {
          if (!live) return;
          const next = coerceStats(raw);
          setStats((prev) => (sameJson(prev, next) ? prev : next));
          setState(next ? "ready" : "error");
        })
        .catch((e) => live && setState(isMissingCommand(e) ? "missing" : "error"));
    void load();
    window.addEventListener(STORAGE_EVENT, load);
    return () => {
      live = false;
      window.removeEventListener(STORAGE_EVENT, load);
    };
  }, []);

  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      const n = deletedCount(await invoke("delete_browser_events", clearArgs(range, Date.now())));
      setConfirming(false);
      setNote(n == null ? t("已清除") : tf("已删除 {n} 条网页记录", { n }));
      window.dispatchEvent(new Event(STORAGE_EVENT));
    } catch (e) {
      setError(isMissingCommand(e) ? t("需要更新 ScreenMemo 才能清除网页记录") : tf("清除失败：{e}", { e: errorText(e) }));
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  const desc =
    state === "missing"
      ? t("需要更新 ScreenMemo 才能查看和清除网页记录")
      : state === "error"
        ? t("无法读取网页记录的统计")
        : !stats
          ? t("正在统计…")
          : stats.count === 0
            ? t("还没有网页记录")
            : stats.earliest
              ? tf("共 {n} 条，最早 {date}", { n: stats.count.toLocaleString(), date: fmtDate(stats.earliest, now, fmt) })
              : tf("共 {n} 条", { n: stats.count.toLocaleString() });

  return (
    <Group
      id="set-b-browser-data"
      label={t("浏览器记录")}
      foot={t("清除只删除网页记录，截图不受影响。保留期限跟随「存储 › 历史压缩与过期清理」：过期截图被清理时，同一时段的网页记录一起删除。")}
    >
      <Row id="browserData" title={t("网页记录")} desc={desc}>
        <Select
          ariaLabel={t("要清除的时间范围")}
          value={range}
          onChange={(v) => {
            setRange(v as ClearRange);
            setNote(null);
          }}
          options={CLEAR_RANGES.map((r) => ({ value: r, label: t(RANGE_LABEL[r]) }))}
        />
        <Button
          onClick={() => {
            setNote(null);
            setConfirming(true);
          }}
          disabled={busy || confirming || state !== "ready" || !stats || stats.count === 0}
        >
          {t("清除浏览器记录")}
        </Button>
      </Row>
      {confirming && (
        <Confirm
          text={`${t(RANGE_CONFIRM[range])}${t("删除后无法恢复；截图不受影响。")}`}
          confirmLabel={t("永久删除")}
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void clear()}
        />
      )}
      {note && (
        <p className="set-bw-note" role="status">
          {note}
        </p>
      )}
      {error && (
        <div className="set-row-error" role="alert">
          {error}
        </div>
      )}
      <WithheldFrames />
    </Group>
  );
});

/**
 * 删网页记录时记下的「当时算排除」的截图（复审 data#4，约定 C2）：网页记录删了，ScreenMemo 只记下这些截图（不记网站），
 * 它们照旧不发给 AI，之后把网站移出排除清单也一样。这里说明有多少张，并在确认后解除，让它们像普通截图一样可以发给 AI。
 * 记号不记网站，只能全部一起解除：其中可能有仍在排除清单里的网站的截图（按时间清除、全部断开并清除、历史过期留下的收藏帧也会写记号），
 * 行说明和确认里都写明，加网站时的提示也不再暗示能按网站解除（复审 S3）。
 * 记号也来自跳过无痕时的无痕 / InPrivate 窗口（数据层 excludedByPolicy），记号也不记是不是无痕：行说明、确认和加网站时的提示
 * 都写明其中可能有无痕窗口的截图，排除清单是空的也一样（复审 ui#1）。只放开网站、留着无痕的要数据层给记号加原因，现在做不到。
 * 数据进程还没有这组命令（旧版本）或者一张都没有时不显示。
 */
function WithheldFrames() {
  const t = useT();
  const [count, setCount] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      invoke("browser_frame_exclusions_stats")
        .then((raw) => live && setCount(frameExclusionCount(raw)))
        .catch(() => live && setCount(null));
    void load();
    window.addEventListener(STORAGE_EVENT, load);
    return () => {
      live = false;
      window.removeEventListener(STORAGE_EVENT, load);
    };
  }, []);

  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      const cleared = frameExclusionCount(await invoke("browser_frame_exclusions_clear"), "cleared");
      setConfirming(false);
      setCount(0);
      setNote(cleared == null ? t("已解除") : tf("已解除 {n} 张截图，它们之后可以发给 AI", { n: cleared }));
      window.dispatchEvent(new Event(STORAGE_EVENT));
    } catch (e) {
      setError(isMissingCommand(e) ? t("需要更新 ScreenMemo 才能解除") : tf("解除失败：{e}", { e: errorText(e) }));
    } finally {
      setBusy(false);
    }
  };

  if (!count && !note && !error) return null;
  return (
    <>
      {!!count && (
        <Row
          id="browserWithheld"
          title={t("不发给 AI 的截图")}
          desc={tf(
            "删除网页记录时，有 {n} 张截图当时来自排除的网站或无痕 / InPrivate 窗口。网页记录删掉后，ScreenMemo 只记下了这些截图（不记网站，也不记是不是无痕窗口），它们仍不会发给 AI，即使之后把网站移出排除清单。只能全部一起解除，其中可能有无痕窗口的截图，或仍在排除清单里的网站的截图。",
            { n: count },
          )}
        >
          <Button
            onClick={() => {
              setNote(null);
              setConfirming(true);
            }}
            disabled={busy || confirming}
          >
            {t("允许发给 AI")}
          </Button>
        </Row>
      )}
      {confirming && !!count && (
        <Confirm
          text={tf(
            "允许把这 {n} 张截图全部发给 AI？它们的网页记录已经删除，ScreenMemo 不再知道它们来自哪个网站、是不是无痕窗口，只能全部一起解除，不能只放开某个网站的。其中可能有无痕 / InPrivate 窗口的截图，或仍在排除清单里的网站的截图，它们也会像普通截图一样，在动态归纳和 AI 对话里发给所选的服务商。",
            { n: count },
          )}
          confirmLabel={t("允许发给 AI")}
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void clear()}
        />
      )}
      {note && (
        <p className="set-bw-note" role="status">
          {note}
        </p>
      )}
      {error && (
        <div className="set-row-error" role="alert">
          {error}
        </div>
      )}
    </>
  );
}
