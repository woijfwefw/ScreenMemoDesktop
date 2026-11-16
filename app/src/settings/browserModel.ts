/**
 * 设置 › 浏览器 的纯逻辑：主进程 / 数据层返回值的防御性解析、连接状态推导、断开会牵连哪些浏览器、安装步骤的说法、
 * 按网站排除失效的判断、清除范围、最近访问的网站、punycode → Unicode 显示；外加设置 › AI 浏览器信息组「显示着才刷新」的小工具。
 * 不碰 React，也不引用 desktop/shared（见 browserModel.test.ts）。
 *
 * 这些命令和界面是同时开发的：命令缺失（旧主进程）或字段缺失都要能退回到「需要更新 ScreenMemo」这类状态，不能抛。
 */
import type { SegmentRow } from "../ai/segments";

/* ---------------- 设置 ---------------- */

export type UrlDetail = "full" | "domain";

/** browser_settings / save_browser_settings 的返回形状（config.json 里的 browser_* 与 excluded_domains） */
export type BrowserSettings = {
  enabled: boolean;
  skipIncognito: boolean;
  /** 规范化后的 ASCII / punycode 主机名 */
  excludedDomains: string[];
  recordSearch: boolean;
  recordDownloads: boolean;
  urlDetail: UrlDetail;
};

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = {
  enabled: true,
  skipIncognito: true,
  excludedDomains: [],
  recordSearch: true,
  recordDownloads: false,
  urlDetail: "full",
};

const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);

/** 缺的字段用 fallback 补（保存后主进程只回了一部分时，用当前值而不是默认值补） */
export function coerceBrowserSettings(raw: unknown, fallback: BrowserSettings = DEFAULT_BROWSER_SETTINGS): BrowserSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const domains = Array.isArray(r.excludedDomains)
    ? [...new Set(r.excludedDomains.filter((d): d is string => typeof d === "string" && d.trim() !== "").map((d) => d.trim()))]
    : fallback.excludedDomains;
  return {
    enabled: bool(r.enabled, fallback.enabled),
    skipIncognito: bool(r.skipIncognito, fallback.skipIncognito),
    excludedDomains: domains,
    recordSearch: bool(r.recordSearch, fallback.recordSearch),
    recordDownloads: bool(r.recordDownloads, fallback.recordDownloads),
    urlDetail: r.urlDetail === "domain" || r.urlDetail === "full" ? r.urlDetail : fallback.urlDetail,
  };
}

/* ---------------- 连接状态 ---------------- */

export type BrowserId = "chrome" | "edge" | "chromium" | "brave";
/**
 * guard_only：连着、在录制，但宿主说不准这个浏览器在不在「记录范围」排除的应用里，只记截图保护要用的信息、不记网页
 * （宿主状态文件 guardOnly）。不算「已连接」，界面给单独的状态和说明（guardOnlyKind）。
 */
export type ConnState = "connected" | "guard_only" | "paused" | "disconnected" | "not_set_up";
export type PauseReason = "paused" | "app_excluded" | "disabled";

/** browser_sources 的一行 + 宿主按来源写的状态文件字段（都可能缺） */
export type SourceInfo = {
  source: string;
  browser: string | null;
  browserVersion: string | null;
  extensionVersion: string | null;
  /** 扩展能不能进无痕窗口；旧扩展不报这个字段 → null */
  incognitoAllowed: boolean | null;
  lastReceivedAt: number | null;
  lastKind: string | null;
  rows: number | null;
  connected: boolean | null;
  /** 主进程合并数据库和状态文件推出的在线状态；旧主进程不给 → null */
  live: boolean | null;
  /** 主进程按扩展版本号判断的「需要更新」；旧主进程不给 → null（退回看 incognitoAllowed） */
  outdated: boolean | null;
  paused: boolean | null;
  reason: PauseReason | null;
  /** 在录制，但只记截图保护要用的信息、不记网页（见 ConnState 的 guard_only）；旧主进程 / 旧宿主不给 → false */
  guardOnly: boolean;
  error: string | null;
  /** 宿主跳过的超长 / 坏掉的消息条数和最近一次的时间（不算错误，见 skipNotice）；旧主进程不给 → 0 / null */
  skippedMessages: number;
  skippedAt: number | null;
  /** 宿主因为在设置里断开而退出（状态文件；这个来源下次连上时清掉） */
  revoked: boolean;
};

export type BrowserStatus = {
  id: BrowserId;
  installed: boolean;
  /** 浏览器按自己的查找顺序能找到本应用的注册（Windows 上 Edge 会退回读 Chromium / Chrome 的） */
  registered: boolean;
  /** 自己的键 / 目录里有本应用的注册；旧主进程不给时当作和 registered 一样 */
  ownRegistration: boolean;
  /** 实际读到的是哪个浏览器的注册（不是自己时，行里说明用的是谁的连接信息）；不知道时 null */
  via: BrowserId | null;
  /** 要真的断开它得删哪些浏览器的注册（主进程按查找顺序算）；旧主进程不给时按 ownRegistration 推 */
  unregisterKeys: BrowserId[];
  /**
   * 只写回它自己的注册（这一行或 Opera 等那一行的「立即连接」）时会跟着连回来的其他浏览器（主进程按查找顺序算）：
   * Windows 上 Edge 自己的键没了就读 Chrome 的，写回 Chrome 的键 Edge 也连回来。旧主进程不给时为 []
   */
  registerAlso: BrowserId[];
  manifestOk: boolean;
  sources: SourceInfo[];
  state: ConnState;
};

export type GuardStatus = {
  failed: boolean;
  error: string | null;
  lastEventAt: number | null;
  live: boolean | null;
  updatedAt: number | null;
};

export type IntegrationStatus = {
  browsers: BrowserStatus[];
  /** Opera、Vivaldi 等不在上面四个里的浏览器的来源（借用 Chrome 等的注册连上来；只留有品牌、不是 anon- 的） */
  otherSources: SourceInfo[];
  /**
   * 它们借用哪个浏览器的注册：Windows 上读 Google Chrome 的（"chrome"），断开 Chrome 会一起断开它们（复审 settings#3）；
   * 别的平台不确定、或旧主进程没给时为 null（不在确认里列出它们，也不说它们用谁的连接信息）。
   */
  otherVia: BrowserId | null;
  guard: GuardStatus | null;
  extensionId: string | null;
  devMode: boolean;
  /** 可选：扩展文件夹（开发版「加载已解压的扩展」要选它）；主进程没给就不显示 */
  extensionDir: string | null;
};

export const BROWSER_IDS: readonly BrowserId[] = ["chrome", "edge", "brave", "chromium"];
const STATES: readonly ConnState[] = ["connected", "guard_only", "paused", "disconnected", "not_set_up"];
const REASONS: readonly PauseReason[] = ["paused", "app_excluded", "disabled"];

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const optBool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

export function coerceSource(raw: unknown): SourceInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const source = str(r.source);
  if (!source) return null;
  return {
    source,
    browser: str(r.browser),
    browserVersion: str(r.browserVersion),
    extensionVersion: str(r.extensionVersion),
    incognitoAllowed: optBool(r.incognitoAllowed),
    lastReceivedAt: num(r.lastReceivedAt) ?? num(r.lastEventAt),
    lastKind: str(r.lastKind),
    rows: num(r.rows),
    connected: optBool(r.connected),
    live: optBool(r.live),
    outdated: optBool(r.outdated),
    paused: optBool(r.paused),
    reason: REASONS.includes(r.reason as PauseReason) ? (r.reason as PauseReason) : null,
    guardOnly: r.guardOnly === true,
    error: str(r.error),
    skippedMessages: Math.max(0, Math.round(num(r.skippedMessages) ?? 0)),
    skippedAt: num(r.skippedAt),
    revoked: r.revoked === true,
  };
}

const isBrowserId = (value: unknown): value is BrowserId => BROWSER_IDS.includes(value as BrowserId);
const coerceSources = (value: unknown): SourceInfo[] =>
  Array.isArray(value) ? value.map(coerceSource).filter((s): s is SourceInfo => s !== null) : [];

export function coerceIntegrationStatus(raw: unknown): IntegrationStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.browsers)) return null;
  const browsers: BrowserStatus[] = [];
  for (const item of r.browsers) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    if (!isBrowserId(b.id) || browsers.some((x) => x.id === b.id)) continue;
    const id = b.id;
    const registered = b.registered === true;
    const own = typeof b.ownRegistration === "boolean" ? b.ownRegistration : registered;
    const registration = b.registration && typeof b.registration === "object" ? (b.registration as Record<string, unknown>) : null;
    browsers.push({
      id,
      installed: b.installed === true,
      registered,
      ownRegistration: own,
      via: registration && isBrowserId(registration.via) ? registration.via : null,
      unregisterKeys: Array.isArray(b.unregisterKeys) ? [...new Set(b.unregisterKeys.filter(isBrowserId))] : own ? [id] : [],
      registerAlso: Array.isArray(b.registerAlso) ? [...new Set(b.registerAlso.filter(isBrowserId))].filter((x) => x !== id) : [],
      manifestOk: b.manifestOk === true,
      sources: coerceSources(b.sources),
      state: STATES.includes(b.state as ConnState) ? (b.state as ConnState) : registered ? "disconnected" : "not_set_up",
    });
  }
  browsers.sort((a, b) => BROWSER_IDS.indexOf(a.id) - BROWSER_IDS.indexOf(b.id));
  const g = r.guard && typeof r.guard === "object" ? (r.guard as Record<string, unknown>) : null;
  return {
    browsers,
    // 主进程已经去掉了隐藏来源和四个已知浏览器；这里再防一遍（不然 Opera 会被当成「暂不支持」，#17 #22）
    otherSources: visibleSources(coerceSources(r.otherSources)).filter((s) => !isBrowserId(s.browser)),
    otherVia: isBrowserId(r.otherVia) ? r.otherVia : null,
    guard: g
      ? {
          failed: g.failed === true,
          error: str(g.error),
          lastEventAt: num(g.lastEventAt),
          live: optBool(g.live),
          updatedAt: num(g.updatedAt),
        }
      : null,
    extensionId: str(r.extensionId),
    devMode: r.devMode === true,
    extensionDir: str(r.extensionDir),
  };
}

/** 设置里显示的来源：anon- 来源（不合规的实例 id）和不知道品牌的来源只进诊断信息，不显示（#27） */
export function visibleSources(sources: readonly SourceInfo[]): SourceInfo[] {
  return sources.filter((s) => !s.source.startsWith("anon-") && !!s.browser);
}

/** 最近有动静的那个来源（状态行的「扩展 x · 浏览器 y · 最近活动 …」取它） */
export function latestSource(sources: readonly SourceInfo[]): SourceInfo | null {
  let best: SourceInfo | null = null;
  for (const s of sources) if (!best || (s.lastReceivedAt ?? 0) > (best.lastReceivedAt ?? 0)) best = s;
  return best;
}

/** 判活：最新一行不超过约 7 分钟（checkpoint 每 5 分钟一次）且不是 disconnect（#27）。用 received_at，不用 ts。 */
export const LIVE_WINDOW_MS = 7 * 60_000;
export function sourceLive(s: SourceInfo, now: number): boolean {
  if (s.lastReceivedAt == null || s.lastKind === "disconnect") return false;
  return now - s.lastReceivedAt <= LIVE_WINDOW_MS;
}

/**
 * 「扩展需要更新」：只看现在连着的来源（在线或暂停；很久没用的旧配置不提示，浏览器下次打开它时扩展会自己更新）。
 * 主进程给了 outdated（按扩展版本号和 MIN_EXTENSION_VERSION 比）就以它为准；
 * 旧主进程没有这个字段时，退回看在线的来源有没有报 incognitoAllowed（这是和本版宿主一起加的 hello 字段）。
 */
export function extensionOutdated(s: SourceInfo, now: number): boolean {
  if (s.outdated !== null) return s.outdated && (s.live === true || sourceLive(s, now) || s.paused === true);
  return sourceLive(s, now) && s.incognitoAllowed === null;
}

/** Opera、Vivaldi 等借用别的浏览器注册连上来的浏览器：按品牌归成一行，只读（没有自己的注册可断开） */
export type OtherBrowser = { id: string; sources: SourceInfo[]; state: ConnState };

/**
 * 在线判断用主进程合并数据库和状态文件给的 live（和四个浏览器行的 state、主进程 browserState 同一套规则）：
 * 有在记网页的来源 → 已连接；在录制的都只写截图保护要用的行 → guard_only；在线的都暂停了 → 已暂停
 */
export function otherBrowsers(status: IntegrationStatus | null): OtherBrowser[] {
  const groups = new Map<string, SourceInfo[]>();
  for (const s of status?.otherSources ?? []) {
    if (!s.browser) continue;
    groups.set(s.browser, [...(groups.get(s.browser) ?? []), s]);
  }
  return [...groups].map(([id, sources]) => {
    const recording = sources.filter((s) => s.live === true && s.paused !== true);
    const state: ConnState = recording.some((s) => !s.guardOnly)
      ? "connected"
      : recording.length > 0
        ? "guard_only"
        : sources.some((s) => s.live === true)
          ? "paused"
          : "disconnected";
    return { id, sources, state };
  });
}

/** 连着（在记网页、只记截图保护要用的信息，或暂停中）：守卫有它的标签状态，断开要说明，第 3 步算连上 */
export const isOn = (state: ConnState) => state === "connected" || state === "guard_only" || state === "paused";

/**
 * guard_only 时怎么说（brand = 这一行的浏览器品牌）：
 *   same_brand：品牌认得出，它或同品牌的另一个版本 / 分支在「记录范围」里被排除（macOS 上只排除了 Chrome 正式版，Beta / Canary 也报 chrome；
 *     只排除了 LibreWolf，Firefox 和它的分支都报 firefox）——界面按「已排除」显示；
 *   unknown_brand：扩展报的是 chromium（Arc、360、QQ、搜狗、Thorium 等认不出品牌的 Chromium 系浏览器），
 *     「记录范围」里排除了某个 Chromium 系浏览器，或者宿主一时认不出拉起它的浏览器进程、排除清单里又有表外的应用
 *     （可能是表外的浏览器，也可能是普通应用），说不准是不是它——界面说「可能是排除的某个应用」。
 * 不是 guard_only 时为 null。
 */
export type GuardOnlyKind = "same_brand" | "unknown_brand";
export function guardOnlyKind(state: ConnState, brand: string): GuardOnlyKind | null {
  if (state !== "guard_only") return null;
  return brand === "chromium" ? "unknown_brand" : "same_brand";
}

/** Opera、Vivaldi 等借用的那个浏览器的状态行（Windows 上是 Google Chrome 的；不知道时 null） */
export function otherRegistration(status: IntegrationStatus | null): BrowserStatus | null {
  if (!status?.otherVia) return null;
  return status.browsers.find((b) => b.id === status.otherVia) ?? null;
}

/**
 * 设置向导第几步做完了：1 连接本机（注册且清单完好）；2 拿到扩展（见过至少一个来源）；3 连上（有在线 / 暂停的浏览器）。
 * 第 1 步只看界面上列出的浏览器（装了的、来过数据的）的注册，加上 Opera 等借用的那份注册：
 * 隐藏的、没装的浏览器剩下的注册（例如断开 Edge 后只剩 Brave 的键）不算，不然已装的浏览器都没连上时这一步也打勾（复审 settings#6）。
 */
export function setupProgress(status: IntegrationStatus | null): { registered: boolean; broken: boolean; seen: boolean; connected: boolean } {
  const list = status?.browsers ?? [];
  const others = otherBrowsers(status);
  const regs = listedBrowsers(status).filter((b) => b.registered);
  if (others.length > 0) {
    const via = otherRegistration(status);
    // 不知道借用谁的注册（macOS / Linux、旧主进程）：任何一份注册都可能是它们在用的
    const borrowed = via ? [via] : list;
    for (const b of borrowed) if (b.registered && !regs.includes(b)) regs.push(b);
  }
  return {
    registered: regs.length > 0 && regs.every((b) => b.manifestOk),
    broken: regs.some((b) => !b.manifestOk),
    seen: list.some((b) => visibleSources(b.sources).length > 0) || others.length > 0,
    connected: list.some((b) => isOn(b.state)) || others.some((o) => isOn(o.state)),
  };
}

/**
 * 状态组里列哪些浏览器：装了的、或者来过数据的。只有注册不算：Windows 上一键连接会给四个浏览器都写注册，
 * 没装的 Brave / Chromium 不该冒出来让人去装扩展（#24）。
 */
export function listedBrowsers(status: IntegrationStatus | null): BrowserStatus[] {
  return (status?.browsers ?? []).filter((b) => b.installed || visibleSources(b.sources).length > 0);
}

/** 这一行能不能「断开」：浏览器现在读得到本应用的注册，而且主进程说得出要删哪些 */
export const canDisconnect = (b: BrowserStatus): boolean => b.registered && b.unregisterKeys.length > 0;

/**
 * 这一行能不能「立即连接」（只写回这个浏览器自己的注册）：现在找不到本应用的注册，而且这一行列出来了——装了，或者来过数据。
 * 没装、但来过数据的也给：扩展认不出品牌的 Chromium 系浏览器报 chromium，显示在 Chromium 一行（Chromium 本身多半没装），
 * 断开这一行后它们的宿主一启动就因为断开标记退出，只有写回 Chromium 的注册才能把标记里的 chromium 去掉；
 * 以前只给装了的，只能「全部断开并移除」再重新连接（复审 verify:S3）。
 */
export const canConnect = (b: BrowserStatus): boolean => !b.registered && (b.installed || visibleSources(b.sources).length > 0);

/**
 * 断开 target（连同它会退回去读的注册一起删，#7 #10）会一起断开的其他浏览器：
 * 它们要删的注册全在这次删除之内。只列界面上显示的浏览器（没装的 Chromium 不提）。
 */
export function alsoDisconnected(status: IntegrationStatus | null, target: BrowserId): BrowserId[] {
  const self = status?.browsers.find((b) => b.id === target);
  if (!self) return [];
  const removed = new Set(self.unregisterKeys);
  return listedBrowsers(status)
    .filter((b) => b.id !== target && canDisconnect(b) && b.unregisterKeys.every((key) => removed.has(key)))
    .map((b) => b.id);
}

/**
 * 断开 target 会一起断开的 Opera、Vivaldi 等（复审 settings#3 / cross#4）：它们借用的注册（Windows 上是 Google Chrome 的键）
 * 在这次删除之内——断开 Chrome，或者带 fallback 断开 Edge 时连带删掉 Chrome 的键。列出连过扩展的这些浏览器的品牌。
 */
export function othersDisconnected(status: IntegrationStatus | null, target: BrowserId): string[] {
  const self = status?.browsers.find((b) => b.id === target);
  const via = otherRegistration(status);
  if (!self || !via || !canDisconnect(via)) return [];
  const removed = new Set(self.unregisterKeys);
  if (!via.unregisterKeys.every((key) => removed.has(key))) return [];
  return otherBrowsers(status).map((o) => o.id);
}

/**
 * 「立即连接」只写回 target 的注册时，会跟着连回来的其他浏览器（复审 S3：断开 Edge 后在 Opera 行点「立即连接」写回 Chrome 的键，
 * Edge 读 Chrome 的键也连回来，断开标记里的 Edge 随之去掉）：界面上列出的浏览器里 registerAlso 的那些，
 * 加上借用 target 注册的 Opera、Vivaldi 等（连过扩展的品牌）。exclude = 发起连接的那一行自己（Opera 行不再列 Opera）。
 * target 已经连着时什么都不会变，返回 []。
 */
export function alsoConnected(status: IntegrationStatus | null, target: BrowserId, exclude: string = target): string[] {
  const row = status?.browsers.find((b) => b.id === target);
  if (!row || row.registered) return [];
  const listed = new Set(listedBrowsers(status).map((b) => b.id));
  const browsers = row.registerAlso.filter((id) => id !== exclude && listed.has(id));
  const borrowing = status?.otherVia === target ? otherBrowsers(status).map((o) => o.id).filter((id) => id !== exclude) : [];
  return [...browsers, ...borrowing];
}

/**
 * ids 里有没有在设置里断开过、还没连回来的浏览器（四个浏览器的 id 或 Opera 等的品牌）：「立即连接」会把用户刚断开的浏览器
 * 一起连回来时，那句说明用警示的样式；第一次连接时（谁都没断开过）只是普通说明。
 */
export function revokedAmong(status: IntegrationStatus | null, ids: readonly string[]): boolean {
  const rows = (status?.browsers ?? [])
    .filter((b) => ids.includes(b.id))
    .map((b) => ({ sources: visibleSources(b.sources), state: b.state }));
  const others = otherBrowsers(status).filter((o) => ids.includes(o.id));
  return [...rows, ...others].some((row) => revokedInSettings(row.sources, row.state));
}

/**
 * Opera、Vivaldi 等现在还找得到本应用的注册吗（它们那一行的断开说明据此说「已断开」还是「已重新连接」）：
 * 知道借用谁的（Windows 上是 Google Chrome 的）就看那一份；不知道时（macOS / Linux）任意一份注册都算，
 * 和 setupProgress 一样——一份都不剩（「全部断开并移除」之后）就是没有，不能再当成还注册着（复审 S3）。
 */
export function othersRegistered(status: IntegrationStatus | null): boolean {
  const via = otherRegistration(status);
  if (via) return via.registered;
  return (status?.browsers ?? []).some((b) => b.registered);
}

/**
 * 「连接信息已移除，这个浏览器还在记录」：注册已经删了，来源却还在线。本版宿主几秒内就会因为断开标记退出；
 * 更新 ScreenMemo 之前就在运行的旧宿主要等浏览器重启（复审 settings#1）。
 */
export function stillRecordingAfterRemoval(registered: boolean, state: ConnState): boolean {
  return !registered && isOn(state);
}

/**
 * 这个浏览器最近一次断开是不是在设置里断开的（宿主写的 revoked；连着时不算）。
 * 看最近有动静的那个来源：之后另一个配置正常连上又断开过，就按正常断开说
 */
export function revokedInSettings(sources: readonly SourceInfo[], state: ConnState): boolean {
  return !isOn(state) && latestSource(sources)?.revoked === true;
}

/**
 * 断开之后那一行说哪句（四个浏览器行和 Opera 等只读行共用，文案在 BrowserSection 的 disconnectNote）：
 *   still_recording 注册删了来源却还在线；reconnected 在设置里断开过、现在又找得到注册了（等扩展自己重连）；
 *   disconnected 在设置里断开过、还没重新连接。registered：这一行现在找不找得到本应用的注册（Opera 等用 othersRegistered）。
 */
export type DisconnectNoteKind = "still_recording" | "reconnected" | "disconnected";
export function disconnectNoteKind(registered: boolean, sources: readonly SourceInfo[], state: ConnState): DisconnectNoteKind | null {
  if (stillRecordingAfterRemoval(registered, state)) return "still_recording";
  if (!revokedInSettings(sources, state)) return null;
  return registered ? "reconnected" : "disconnected";
}

/** 跳过的消息提示显示多久：只提醒最近发生的，连接和写库本身都正常（复审 host#2） */
export const SKIP_NOTICE_MS = 60 * 60_000;

/** 最近跳过的消息：有就返回条数（最近 SKIP_NOTICE_MS 内跳过过的来源的合计），没有返回 null */
export function skipNotice(sources: readonly SourceInfo[], now: number): number | null {
  let total = 0;
  for (const s of sources) if (s.skippedAt !== null && s.skippedMessages > 0 && now - s.skippedAt <= SKIP_NOTICE_MS) total += s.skippedMessages;
  return total > 0 ? total : null;
}

/** browser_register / browser_unregister 回的 errors：写注册表失败的浏览器（不抛，跟着状态一起回来，#9） */
export type ActionError = { browser: string; error: string };
export function actionErrors(raw: unknown): ActionError[] {
  if (!raw || typeof raw !== "object") return [];
  const list = (raw as Record<string, unknown>).errors;
  if (!Array.isArray(list)) return [];
  const out: ActionError[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const browser = str((item as Record<string, unknown>).browser);
    const error = str((item as Record<string, unknown>).error);
    if (browser && error) out.push({ browser, error: error.replace(/\s+/g, " ") });
  }
  return out;
}

export type UnregisterOutcome = {
  /** browser_unregister 回的新状态（含逐个浏览器的 errors） */
  raw: unknown;
  /** 要清除网页记录、而清除失败了：清除抛出的错误；没要清除或清除成功时为 null */
  clearFailure: { error: unknown } | null;
};

/**
 * 断开（browser_unregister），clear 时再清除所有网页记录（delete_browser_events {all}，「全部断开并移除」勾了清除）：
 * 两步分开报（复审 ui#6）。断开失败才抛；断开成功后清除失败不抛——注册已经删了、宿主已经退出，
 * 界面照样应用新状态、关掉确认，再单独说「已断开，但清除网页记录失败」，不能报成「断开失败」。
 * call = invoke（测试里换成假的）。
 */
export async function unregisterThenClear(
  call: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
  args: Record<string, unknown>,
  clear: boolean,
): Promise<UnregisterOutcome> {
  const raw = await call("browser_unregister", args);
  if (!clear) return { raw, clearFailure: null };
  try {
    await call("delete_browser_events", { all: true });
    return { raw, clearFailure: null };
  } catch (error) {
    return { raw, clearFailure: { error } };
  }
}

/* ---------------- 安装步骤 ---------------- */

/**
 * 安装步骤的展开状态（stepsOpen 是用户点出来的，null = 默认）：没连上时默认展开，连上后默认收起；
 * 「安装步骤」开关在连上时、或用户动过时都在，展开的步骤总能再收起 / 打开（#25）。
 */
export function setupStepsView(stepsOpen: boolean | null, connected: boolean): { open: boolean; toggle: boolean } {
  return { open: stepsOpen ?? !connected, toggle: connected || stepsOpen !== null };
}

/** 连上 / 掉线时回到默认：连着时收起过、掉线后修复步骤要重新出现（#25） */
export function stepsOpenAfter(stepsOpen: boolean | null, wasConnected: boolean, connected: boolean): boolean | null {
  return wasConnected === connected ? stepsOpen : null;
}

/**
 * 第 2 步「获取扩展」给哪些浏览器什么说法（#11）：
 *   stores 有商店详情页的（发行版）；unpacked 加载已解压的扩展（只在主进程给了扩展文件夹时：开发版且文件夹在）；
 *   unavailable 两样都没有（发行版、扩展还没上架这个浏览器的商店）：只说还装不了，不让人去找不存在的文件夹。
 */
export function extensionHelpPlan(
  targets: readonly BrowserId[],
  devMode: boolean,
  extensionDir: string | null,
  storeUrls: Partial<Record<BrowserId, string>>,
): { stores: BrowserId[]; unpacked: BrowserId[]; unavailable: BrowserId[] } {
  const stores = devMode ? [] : targets.filter((id) => !!storeUrls[id]);
  const rest = targets.filter((id) => !stores.includes(id));
  return { stores, unpacked: extensionDir ? rest : [], unavailable: extensionDir ? [] : rest };
}

/* ---------------- 只在显示着时刷新 ---------------- */

/**
 * 只在显示着时刷新（设置 › AI 的浏览器信息组，#27）：刚变得可见（切回这个分类、窗口回到前台）立即刷新一次，
 * 之后显示期间每 intervalMs 一次。check() 可以随便多调（定时器、visibilitychange、IntersectionObserver），
 * 没到时间、也不是刚变可见时什么都不做；返回这次有没有刷新。
 */
export function visibilityRefresher(options: { isVisible: () => boolean; refresh: () => void; intervalMs: number; now?: () => number }): {
  check: () => boolean;
} {
  const now = options.now ?? Date.now;
  let shown = false;
  let last = -Infinity;
  return {
    check() {
      const visible = options.isVisible();
      const at = now();
      const due = visible && (!shown || at - last >= options.intervalMs);
      shown = visible;
      if (due) {
        last = at;
        options.refresh();
      }
      return due;
    },
  };
}

/* ---------------- 按网站排除失效（#22） ---------------- */

/** 前台进程 → 浏览器种类（和 desktop/shared/browser-align.ts 的 BROWSER_APPS 同一张表；渲染端不引用 desktop/shared） */
const BROWSER_APPS: Record<string, string> = {
  "chrome": "chrome", "com.google.chrome": "chrome", "com.google.chrome.beta": "chrome", "com.google.chrome.canary": "chrome",
  "msedge": "edge", "com.microsoft.edgemac": "edge", "com.microsoft.edgemac.beta": "edge", "com.microsoft.edgemac.dev": "edge",
  "brave": "brave", "com.brave.browser": "brave",
  "vivaldi": "vivaldi", "com.vivaldi.vivaldi": "vivaldi",
  "opera": "opera", "com.operasoftware.opera": "opera", "com.operasoftware.operagx": "opera",
  "chromium": "chromium", "org.chromium.chromium": "chromium", "thorium": "chromium",
  "arc": "arc", "company.thebrowser.browser": "arc",
  "360chrome": "360", "360se": "360", "qqbrowser": "qq", "sogouexplorer": "sogou",
  "firefox": "firefox", "org.mozilla.firefox": "firefox", "org.mozilla.firefoxdeveloperedition": "firefox",
  "waterfox": "firefox", "librewolf": "firefox", "floorp": "firefox", "zen": "firefox",
};
const CHROMIUM_FAMILIES = new Set(["chrome", "edge", "brave", "vivaldi", "opera", "chromium", "arc", "360", "qq", "sogou", "yandex"]);

export function browserFamily(appId: string | null | undefined): string | null {
  if (!appId) return null;
  const base = appId.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");
  return BROWSER_APPS[base] ?? null;
}

/**
 * 总会报出自己品牌的 Chromium 系浏览器：扩展的 detectBrowser 先按 userAgentData 的品牌认 Edge、Opera、Brave，
 * 在它们里面的扩展一定报 edge / opera / brave，不会报 chromium（复审 ui#2 ui#3）。
 */
const SELF_BRANDED = new Set(["edge", "opera", "brave"]);

/**
 * 报 chromium 的扩展（认不出品牌：Arc、360、QQ、搜狗、Thorium、Yandex、不报品牌的 Vivaldi，以及以 chrome.exe 运行的
 * Chromium / Ungoogled Chromium）可能装在这个前台进程里吗。设置页「X 未连接扩展」的警告和导航警示点（unprotectedBrowsers）、
 * 动态抽屉「不记网页」的原因（segmentGuardOnly）、应用详情页的连接提示（presenceCovers）共用这一条：
 * 以前报 chromium 的扩展一连着，没装扩展的 Edge、Brave 也被当成受保护，警告和提示都不出现（复审 ui#2 ui#3）。
 *   - Edge、Opera、Brave 不会（SELF_BRANDED）；
 *   - 进程名认得出是 Google Chrome 时不会（macOS 的 com.google.chrome…、Linux 的 google-chrome…）：它里面的扩展总报 chrome；
 *   - 别的叫 chrome 的进程可能是 Chromium（Windows 上 Chromium 的进程也叫 chrome.exe）。googleChromeInstalled：
 *     检测到装了 Google Chrome 时不算（只有设置页知道）——这些帧可能就是它的，宁可多提示一次；
 *   - 其余 Chromium 系浏览器可能会。
 * family：appId 对应的浏览器种类（browserFamily，动态页用 extensionBrowserOf）。
 */
export function chromiumSourceMayRunIn(appId: string, family: string | null, googleChromeInstalled = false): boolean {
  if (!family || !CHROMIUM_FAMILIES.has(family) || SELF_BRANDED.has(family)) return false;
  if (family !== "chrome") return true;
  const base = appId.split(/[\\/]/).pop()!.toLowerCase();
  if (base.startsWith("com.google.chrome") || base.startsWith("google-chrome")) return false;
  return !googleChromeInstalled;
}

/** 浏览器显示名（产品名，不翻译） */
export const BROWSER_NAMES: Record<string, string> = {
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
  brave: "Brave",
  chromium: "Chromium",
  vivaldi: "Vivaldi",
  opera: "Opera",
  arc: "Arc",
  "360": "360",
  qq: "QQ",
  sogou: "Sogou",
  firefox: "Firefox",
};
export const browserName = (family: string): string => BROWSER_NAMES[family] ?? family;

export type AppUse = { appId: string; lastCapturedAt: number };

/** 「近期」= 最近 7 天有过前台帧 */
export const RECENT_USE_MS = 7 * 24 * 3600_000;

export type Unprotected = { family: string; supported: boolean };

/**
 * 最近在前台出现过、却没有在线扩展会话的浏览器：排除列表对它们不生效（打开排除的网站照样截图）。
 * 暂停（录制停止 / 浏览器被排除）的会话算受保护：那时本来就不截图。
 * 认不出品牌的 Chromium 系扩展（browser = chromium）只算它可能装在里面的进程受保护（chromiumSourceMayRunIn）：
 * Edge、Brave、Opera 里的扩展总报自己的品牌，它们没装扩展时照样警告（复审 ui#2）；
 * 装着 Google Chrome 时 chrome.exe 也不算（可能就是没装扩展的 Google Chrome）。一种浏览器里有一个进程不受保护就列出。
 * Opera、Vivaldi 等在 otherSources 里：它们连着时引擎守卫同样按品牌保护（compatibleBrowser("opera", "opera")），不能报成没保护（#17 #22）；
 * 连过扩展、现在没连着的，和四个浏览器一样说「未连接扩展」，不说「暂不支持」（连接组里明明有它们一行，复审 settings#5）。
 */
export function unprotectedBrowsers(status: IntegrationStatus | null, apps: readonly AppUse[], now: number): Unprotected[] {
  const live = new Set<string>();
  for (const b of status?.browsers ?? []) {
    const rowLive = isOn(b.state);
    for (const s of b.sources) {
      if (!s.browser) continue;
      if (rowLive && (sourceLive(s, now) || s.paused === true)) live.add(s.browser);
    }
    if (rowLive && b.sources.length === 0) live.add(b.id);
  }
  const others = otherBrowsers(status);
  for (const o of others) if (isOn(o.state)) live.add(o.id);
  const googleChrome = (status?.browsers ?? []).some((b) => b.id === "chrome" && b.installed);
  const used = new Map<string, { last: number; unprotected: boolean }>();
  for (const a of apps) {
    const family = browserFamily(a.appId);
    if (!family || now - a.lastCapturedAt > RECENT_USE_MS) continue;
    const covered = live.has(family) || (live.has("chromium") && chromiumSourceMayRunIn(a.appId, family, googleChrome));
    const prev = used.get(family);
    used.set(family, { last: Math.max(prev?.last ?? 0, a.lastCapturedAt), unprotected: (prev?.unprotected ?? false) || !covered });
  }
  const out: Unprotected[] = [];
  for (const [family, use] of [...used.entries()].sort((a, b) => b[1].last - a[1].last)) {
    if (!use.unprotected) continue;
    out.push({ family, supported: BROWSER_IDS.includes(family as BrowserId) || others.some((o) => o.id === family) });
  }
  return out;
}

/** 「浏览器」导航项上的警示点：只在按网站排除的承诺失效时出现（守卫读库失败，或有浏览器没连上扩展） */
export function browserAlert(settings: BrowserSettings | null, guard: GuardStatus | null, unprotected: readonly Unprotected[]): boolean {
  if (!settings || !settings.enabled || settings.excludedDomains.length === 0) return false;
  return guard?.failed === true || unprotected.length > 0;
}

/* ---------------- 警示点的会话内 store（设置页导航订阅，浏览器分类在轮询时更新） ---------------- */

let alertOn = false;
const alertListeners = new Set<() => void>();
export function setBrowserAlert(next: boolean): void {
  if (alertOn === next) return;
  alertOn = next;
  alertListeners.forEach((fn) => fn());
}
export function subscribeBrowserAlert(fn: () => void): () => void {
  alertListeners.add(fn);
  return () => {
    alertListeners.delete(fn);
  };
}
export const browserAlertSnapshot = (): boolean => alertOn;

/* ---------------- 清除范围（#30） ---------------- */

export type ClearRange = "hour" | "today" | "week" | "all";
export const CLEAR_RANGES: readonly ClearRange[] = ["hour", "today", "week", "all"];

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** delete_browser_events 的参数。ts 可能比收到时间晚最多 60 秒（扩展时钟），终点多放 1 分钟 */
export function clearArgs(range: ClearRange, now: number): { from: number; to: number } | { all: true } {
  const to = now + 60_000;
  if (range === "all") return { all: true };
  if (range === "hour") return { from: now - 3600_000, to };
  if (range === "today") return { from: startOfLocalDay(now), to };
  return { from: now - 7 * 24 * 3600_000, to };
}

/** browser_events_stats 的返回 */
export type EventStats = { count: number; earliest: number | null; latest: number | null };
export function coerceStats(raw: unknown): EventStats | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const count = num(r.count);
  if (count == null) return null;
  return { count: Math.max(0, Math.round(count)), earliest: num(r.earliest), latest: num(r.latest) };
}

/** delete_browser_events 的返回 → 删了几条（字段缺失时 null） */
export function deletedCount(raw: unknown): number | null {
  if (!raw || typeof raw !== "object") return null;
  return num((raw as Record<string, unknown>).deleted);
}

/**
 * 删网页记录时记下的「当时属于排除网站」的截图（数据层 browser_frame_exclusions，只存截图 id，不存网站）：
 * browser_frame_exclusions_stats → { count }、browser_frame_exclusions_clear → { cleared }（复审 data#4，约定 C2）。
 * 格式不对返回 null。
 */
export function frameExclusionCount(raw: unknown, field: "count" | "cleared" = "count"): number | null {
  if (!raw || typeof raw !== "object") return null;
  const value = num((raw as Record<string, unknown>)[field]);
  return value == null ? null : Math.max(0, Math.round(value));
}

/* ---------------- 排除规则 ---------------- */

export type NormalizeResult = { ok: true; domain: string; display: string } | { ok: false; error: string };

export function coerceNormalize(raw: unknown): NormalizeResult | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.ok === true && typeof r.domain === "string" && r.domain) {
    return { ok: true, domain: r.domain, display: typeof r.display === "string" && r.display ? r.display : toUnicodeDomain(r.domain) };
  }
  if (r.ok === false) return { ok: false, error: typeof r.error === "string" && r.error ? r.error : "" };
  return null;
}

/** 新规则已被列表里的哪条覆盖（相同，或是它的子域名）；没有返回 null */
export function coveredBy(domain: string, rules: readonly string[]): string | null {
  const host = domain.toLowerCase();
  for (const rule of rules) if (host === rule || host.endsWith(`.${rule}`)) return rule;
  return null;
}

/** 撤销删除：放回原来的位置（已经不在列表里时） */
export function restoreAt(list: readonly string[], domain: string, index: number): string[] {
  if (list.includes(domain)) return [...list];
  const next = [...list];
  next.splice(Math.max(0, Math.min(index, next.length)), 0, domain);
  return next;
}

/* ---------------- 最近访问的网站（「从最近访问的网站中选择」） ---------------- */

/** 今天往前 n 天的本地日期键（YYYY-MM-DD），按日历减，跨夏令时不重不漏 */
export function recentDayKeys(now: number, n: number): string[] {
  const pad = (v: number) => String(v).padStart(2, "0");
  const d = new Date(now);
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    d.setDate(d.getDate() - 1);
  }
  return out;
}

/**
 * day_segments 里各段的网页条目（domain 已是 Unicode 显示名）→ 按帧数排序的网站；
 * 已被排除的（含子域名，按显示名比较）去掉。
 */
export function recentDomains(
  rows: readonly Pick<SegmentRow, "titles">[],
  excludedDisplay: readonly string[],
  limit = 12,
): { domain: string; frames: number }[] {
  const frames = new Map<string, number>();
  for (const row of rows) {
    for (const entry of row.titles ?? []) {
      const domain = typeof entry.domain === "string" ? entry.domain.trim().toLowerCase() : "";
      if (!domain || !entry.url) continue;
      frames.set(domain, (frames.get(domain) ?? 0) + (entry.frames || 1));
    }
  }
  const rules = excludedDisplay.map((d) => d.toLowerCase());
  return [...frames.entries()]
    .filter(([domain]) => coveredBy(domain, rules) === null)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([domain, n]) => ({ domain, frames: n }));
}

/* ---------------- punycode（RFC 3492）→ Unicode，只做显示 ---------------- */

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const MAX_INT = 0x7fffffff;

function adapt(delta: number, points: number, first: boolean): number {
  let k = 0;
  delta = first ? Math.floor(delta / DAMP) : delta >> 1;
  delta += Math.floor(delta / points);
  for (; delta > ((BASE - TMIN) * TMAX) >> 1; k += BASE) delta = Math.floor(delta / (BASE - TMIN));
  return Math.floor(k + ((BASE - TMIN + 1) * delta) / (delta + SKEW));
}

function digitOf(code: number): number {
  if (code >= 0x30 && code < 0x3a) return code - 0x30 + 26;
  if (code >= 0x41 && code < 0x5b) return code - 0x41;
  if (code >= 0x61 && code < 0x7b) return code - 0x61;
  return BASE;
}

/** 一个 punycode 标签（不含 xn--）解码；格式不对返回 null */
export function decodePunycodeLabel(input: string): string | null {
  const output: number[] = [];
  let n = 128;
  let i = 0;
  let bias = 72;
  const basic = Math.max(0, input.lastIndexOf("-"));
  for (let j = 0; j < basic; j += 1) {
    const code = input.charCodeAt(j);
    if (code >= 0x80) return null;
    output.push(code);
  }
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length; ) {
    const old = i;
    for (let w = 1, k = BASE; ; k += BASE) {
      if (index >= input.length) return null;
      const digit = digitOf(input.charCodeAt(index++));
      if (digit >= BASE || digit > Math.floor((MAX_INT - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(MAX_INT / (BASE - t))) return null;
      w *= BASE - t;
    }
    const size = output.length + 1;
    bias = adapt(i - old, size, old === 0);
    if (Math.floor(i / size) > MAX_INT - n) return null;
    n += Math.floor(i / size);
    i %= size;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

/** 显示用：xn-- 标签转回 Unicode（例子.测试）；解不开的标签原样保留 */
export function toUnicodeDomain(domain: string): string {
  return domain
    .split(".")
    .map((label) => {
      if (!/^xn--/i.test(label)) return label;
      const decoded = decodePunycodeLabel(label.slice(4).toLowerCase());
      return decoded ? decoded : label;
    })
    .join(".");
}

/* ---------------- 其他 ---------------- */

/** 旧主进程 / 旧数据进程不认识这个命令（热更新后还没重启，或者是更早的版本） */
export function isMissingCommand(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /未知桌面命令|No handler registered|unknown command/i.test(text);
}

/** 主进程的错误文本去掉 Electron 包的那层「Error invoking remote method …: Error: 」前缀 */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^(Error:\s*)+/, "").trim();
}

/** 轮询结果没变就沿用旧对象（React 跳过重渲染） */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

