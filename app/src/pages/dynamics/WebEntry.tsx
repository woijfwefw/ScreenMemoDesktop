/**
 * 浏览器扩展对上的网页，在界面上的几处共用零件：
 *
 * - WebEntry：抽屉里的一条网页（待归纳 / 老格式的「窗口」、v2 的「网页」共用，归纳前后长得一样）。
 *   第 1 行是标签标题（和窗口标题行同一个 .nm 样式；「新标签页」这类泛化标题由 cleanTitles 换成域名），
 *   第 2 行是弱化的「Unicode 主机 + 路径」（查询串折成「?…」，过长省略），只有 http(s) 是链接（交给系统浏览器打开），
 *   完整地址只在提示框里，Unicode 和 punycode 写法不同时把 punycode 也写上（防同形字冒充）。
 *   保留浏览器的应用图标；不抓 favicon，不加色条、徽标、溢出菜单。
 * - WindowEntry：「窗口」里的一条（网页交给 WebEntry，其余是窗口标题）。
 * - 遮挡（useEntryMask）：条目背后只要有一帧在隐私模式 / NSFW 保护下会被模糊，就只留应用图标（和域名），
 *   标题和链接换成「显示原图后可见」，不能点，提示框和读屏文字里也不出现原标题。规则和大图查看器一样。
 * - WebLink：一个网址的链接 / 纯文本（查看器「信息」里的「网页」行也用它）。
 * - useBrowserPresence：浏览器扩展连没连过、哪些来源只写守卫要用的行（browser_sources）、设置里开没开（browser_settings），缓存一分钟。
 * - useBrowserEventsAround：一段前后有几条浏览器事件（browser_events_stats），分辨那时扩展连没连着。
 * - BrowserExtensionHint：浏览器应用详情页上可关闭的一行「想看到网站而不只是窗口标题？连接浏览器扩展 →」。
 *
 * 样式在 ../dynamics.css（dy- 前缀；它由 App 静态引入，查看器 / 应用页也能用）。
 */
import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { invoke } from "../../platform";
import { AppIcon } from "../../timeline/TodayAside";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { openSettingsSection } from "../../settings/model";
import type { FrameRow } from "../../types";
import { t, useT } from "../../i18n";
import {
  entryFrameIds, extensionBrowserOf, sourceFitsApp, webLinkTip, webLinkView, type ExtensionSource, type WebLinkView,
} from "./model";
import type { WindowVM } from "./eventVM";

/* ---------------- 链接 ---------------- */

/** 一个网址：http(s) 是链接（主进程把新窗口交给系统浏览器），别的协议是纯文本 */
export function WebLink({ view, className }: { view: WebLinkView; className?: string }) {
  return view.href ? (
    <a className={className} href={view.href} target="_blank" rel="noreferrer">
      {view.text}
    </a>
  ) : (
    <span className={`${className ? `${className} ` : ""}plain`}>{view.text}</span>
  );
}

/* ---------------- 抽屉里的条目 ---------------- */

type EntryProps = {
  entry: WindowVM;
  /** 背后有被遮挡的帧：只留图标（和域名） */
  masked: boolean;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
};

const entryIcon = (entry: WindowVM, icons: Record<string, string>, appName: (id: string | null) => string) =>
  entry.appId ? <AppIcon id={entry.appId} icons={icons} name={appName(entry.appId)} size={14} /> : null;

/** 一条网页（entry.url 必须有）：标签标题 / 弱化的「主机 + 路径」 */
export function WebEntry({ entry, masked, icons, appName }: EntryProps) {
  const view = useMemo(() => webLinkView(entry.url ?? ""), [entry.url]);
  if (masked) {
    return (
      <li className="dy-ent win web">
        {entryIcon(entry, icons, appName)}
        <span className="pg">
          <span className="nm">{entry.domain}</span>
          <span className="url cc">{t("显示原图后可见")}</span>
        </span>
      </li>
    );
  }
  return (
    <li className="dy-ent win web" title={`${entry.title}\n${webLinkTip(view)}`}>
      {entryIcon(entry, icons, appName)}
      <span className="pg">
        <span className="nm">{entry.title}</span>
        <WebLink view={view} className="url" />
      </span>
    </li>
  );
}

/** 「窗口」里的一条：网页交给 WebEntry，其余是清洗后的窗口标题 */
export function WindowEntry(p: EntryProps) {
  if (p.entry.url && p.entry.domain) return <WebEntry {...p} />;
  const { entry, masked, icons, appName } = p;
  return (
    <li className="dy-ent win" title={masked ? undefined : entry.title}>
      {entryIcon(entry, icons, appName)}
      {masked ? <span className="nm cc">{t("显示原图后可见")}</span> : <span className="nm">{entry.title}</span>}
    </li>
  );
}

/* ---------------- 遮挡 ---------------- */

/** 帧的遮挡标记：1 = 隐私（isPrivateFrame）、2 = NSFW（isNsfwFrame）、4 = 还没识别文字（当作不遮，下次打开再问） */
const FLAGS = new Map<number, number>();
const FLAGS_CAP = 50_000;
const FLAG_CHUNK = 300;
const OCR_PENDING = 4;

const flagOf = (f: Pick<FrameRow, "ocrText">) => (f.ocrText == null ? OCR_PENDING : (isPrivateFrame(f) ? 1 : 0) | (isNsfwFrame(f) ? 2 : 0));
function remember(id: number, flag: number) {
  if (!FLAGS.has(id) && FLAGS.size >= FLAGS_CAP) FLAGS.delete(FLAGS.keys().next().value as number);
  FLAGS.set(id, flag);
}
const needsLookup = (id: number) => {
  const f = FLAGS.get(id);
  return f === undefined || f === OCR_PENDING;
};

/** 不在样本里的帧按 id 批量取 OCR 判断；已经删掉的帧没有画面可遮，记成不遮 */
async function loadFlags(ids: readonly number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += FLAG_CHUNK) {
    const chunk = ids.slice(i, i + FLAG_CHUNK);
    const rows = await invoke<unknown>("frames_by_ids", { ids: chunk });
    const got = new Set<number>();
    if (Array.isArray(rows)) {
      for (const r of rows as FrameRow[]) {
        if (!r || typeof r.id !== "number") continue;
        got.add(r.id);
        remember(r.id, flagOf(r));
      }
    }
    for (const id of chunk) if (!got.has(id)) remember(id, 0);
  }
}

/**
 * 哪些条目要遮：隐私模式 / NSFW 保护都关着时一条都不遮。背后的帧先看样本（带 OCR），不在样本里的按 id 去取；
 * 还没取到（或取失败）的帧当作要遮——宁可晚一点显示，也不先露出来。
 */
export function useEntryMask(
  entries: readonly WindowVM[],
  samples: readonly FrameRow[],
  appName: (id: string | null) => string,
): (e: WindowVM) => boolean {
  const { privacyMode, nsfwProtection } = useMediaProtection();
  const on = privacyMode || nsfwProtection;
  const ids = useMemo(() => new Map(entries.map((e) => [e, entryFrameIds(e, samples, appName)] as const)), [entries, samples, appName]);
  // 样本自带 OCR：直接记下（新识别出文字的样本覆盖「还没识别」）
  useMemo(() => {
    for (const f of samples) if (needsLookup(f.id) || f.ocrText != null) remember(f.id, flagOf(f));
  }, [samples]);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const missing = [...new Set([...ids.values()].flat())].filter(needsLookup);
    if (!missing.length) return;
    let live = true;
    loadFlags(missing)
      .catch(() => {
        /* 取不到：继续遮着 */
      })
      .finally(() => live && setTick((n) => n + 1));
    return () => {
      live = false;
    };
  }, [on, ids]);
  return (e) => {
    if (!on) return false;
    const list = ids.get(e) ?? entryFrameIds(e, samples, appName);
    return list.some((id) => {
      const f = FLAGS.get(id);
      if (f === undefined) return true;
      return (privacyMode && (f & 1) !== 0) || (nsfwProtection && (f & 2) !== 0);
    });
  };
}

/* ---------------- 浏览器扩展：连过没有 ---------------- */

export type BrowserPresence = {
  /** 连接过的浏览器（扩展报的品牌；不含匿名来源）；null = 读不到（老的主进程） */
  browsers: string[] | null;
  /** 每个来源的品牌和最近一次会话是不是只写守卫要用的行（segmentGuardOnly 用）；null = 读不到 */
  sources: ExtensionSource[] | null;
  /** 设置里「接收浏览器扩展的网页记录」；null = 读不到 */
  enabled: boolean | null;
};

const PRESENCE_TTL = 60_000;
let presence: { at: number; value: BrowserPresence } | null = null;
let presenceLoading: Promise<BrowserPresence> | null = null;

async function loadPresence(): Promise<BrowserPresence> {
  const [sources, settings] = await Promise.allSettled([invoke<unknown>("browser_sources"), invoke<unknown>("browser_settings")]);
  let browsers: string[] | null = null;
  let list: ExtensionSource[] | null = null;
  if (sources.status === "fulfilled" && Array.isArray(sources.value)) {
    // 匿名来源（anon-…）和没报品牌的来源是手动冒烟测试之类，不算连过（设置里也不显示它们）
    list = (sources.value as { source?: unknown; browser?: unknown; guardOnly?: unknown }[])
      .filter((r) => r && typeof r.browser === "string" && r.browser && !(typeof r.source === "string" && r.source.startsWith("anon")))
      .map((r) => ({ browser: String(r.browser).toLowerCase(), guardOnly: r.guardOnly === true }));
    browsers = [...new Set(list.map((r) => r.browser))];
  }
  const s = settings.status === "fulfilled" ? (settings.value as { enabled?: unknown } | null) : null;
  return { browsers, sources: list, enabled: s && typeof s.enabled === "boolean" ? s.enabled : null };
}

function fetchPresence(): Promise<BrowserPresence> {
  if (presence && Date.now() - presence.at < PRESENCE_TTL) return Promise.resolve(presence.value);
  presenceLoading ??= loadPresence()
    .then((value) => {
      presence = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      presenceLoading = null;
    });
  return presenceLoading;
}

/** active = false 时不去问（抽屉里只有「主要是浏览器帧却没有网址」的段才要知道） */
export function useBrowserPresence(active = true): BrowserPresence & { ready: boolean } {
  const fresh = () => (presence && Date.now() - presence.at < PRESENCE_TTL ? presence.value : null);
  const [value, setValue] = useState<BrowserPresence | null>(fresh);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void fetchPresence().then((v) => live && setValue(v));
    return () => {
      live = false;
    };
  }, [active]);
  return value ? { ...value, ready: true } : { browsers: null, sources: null, enabled: null, ready: false };
}

/**
 * 这个浏览器（前台应用 appId）连过扩展没有：同品牌的来源，或者可能装在它里面的认不出品牌的来源（chromium）。
 * Edge、Brave 里的扩展总报自己的品牌，报 chromium 的来源不算它们连过（sourceFitsApp，复审 ui#2）。
 */
export const presenceCovers = (p: BrowserPresence, appId: string) =>
  !!p.browsers && p.browsers.some((b) => sourceFitsApp(b, appId));

/* ---------------- 这段时间前后有没有浏览器记录 ---------------- */

/** 和数据层对齐浏览器事件的回看窗口同长（desktop/shared/browser-align.ts LOOKBACK_MS）：在线的会话每 5 分钟至少一条 checkpoint */
export const EVENTS_LOOKBACK_MS = 20 * 60_000;

/**
 * 这一段前后（开始前 EVENTS_LOOKBACK_MS 到结束）有几条浏览器事件（browser_events_stats 按时间范围；只写守卫要用的行也算）：
 * segmentGuardOnly 用它分辨「那时扩展连着、只是不记网页」和「那时扩展还没连上」（复审 ui#3）。
 * active = false 时不去问；ready 之前 count 为 null，读不到（旧数据进程、出错）时 ready 且 count 为 null。
 */
export function useBrowserEventsAround(startTime: number, endTime: number, active: boolean): { ready: boolean; count: number | null } {
  const key = `${startTime}-${endTime}`;
  const [value, setValue] = useState<{ key: string; count: number | null } | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    invoke<unknown>("browser_events_stats", { from: startTime - EVENTS_LOOKBACK_MS, to: endTime })
      .then((raw) => {
        const count = raw && typeof raw === "object" ? (raw as { count?: unknown }).count : null;
        if (live) setValue({ key, count: typeof count === "number" && Number.isFinite(count) ? count : null });
      })
      .catch(() => live && setValue({ key, count: null }));
    return () => {
      live = false;
    };
  }, [active, key, startTime, endTime]);
  return value && value.key === key ? { ready: true, count: value.count } : { ready: false, count: null };
}

/* ---------------- 应用详情页的情境入口 ---------------- */

const HINT_KEY = "sm_browser_ext_hint_dismissed";
const readDismissed = () => {
  try {
    return localStorage.getItem(HINT_KEY) === "1";
  } catch {
    return false;
  }
};

/**
 * 浏览器应用的详情页：一行可关闭的提示，点它到「设置 › 浏览器」。
 * 不是能连扩展的浏览器、这个浏览器已经连着（且没在设置里关掉）、或者关过提示时不出现。
 * onOpen：把页面切到设置（openSettingsSection 只负责选分类）。
 */
export function BrowserExtensionHint({ appId, onOpen }: { appId: string; onOpen: () => void }) {
  useT();
  const browser = extensionBrowserOf(appId);
  const [dismissed, setDismissed] = useState(readDismissed);
  const p = useBrowserPresence(!!browser && !dismissed);
  if (!browser || dismissed || !p.ready || (presenceCovers(p, appId) && p.enabled !== false)) return null;
  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {
      /* 只在这次生效 */
    }
  };
  return (
    <p className="dy-exthint">
      <span className="tx">{t("想看到网站而不只是窗口标题？")}</span>
      <button
        type="button"
        className="dy-link"
        onClick={() => {
          openSettingsSection("browser");
          onOpen();
        }}
      >
        {t("连接浏览器扩展 →")}
      </button>
      <button type="button" className="x" title={t("不再提示")} aria-label={t("不再提示")} onClick={dismiss}>
        <X size={13} strokeWidth={1.75} aria-hidden />
      </button>
    </p>
  );
}
