/**
 * 把 browser_events 里的标签 / 焦点事件对到截图帧上。
 *
 * 帧只有前台进程（app_id，如 chrome.exe）、窗口标题和时间；扩展知道每个浏览器窗口的活动标签
 * （网址、标题）和哪个窗口有焦点。对齐分三步：
 *   1. 按时间重放事件，得到截图那一刻每个浏览器会话的状态（各窗口的活动标签、有焦点的窗口）；
 *   2. 只看和前台进程同一种浏览器、仍然在线的会话；
 *   3. 帧的窗口标题以某个活动标签的标题开头（「标题 - Google Chrome」「标题 和另外 3 个页面 - 个人 - Microsoft Edge」）
 *      就是它，有焦点的窗口优先；帧没有标题时才退回「有焦点窗口的活动标签」，且只在唯一一个候选会话时。
 * 标题对不上就不认：宁可这一帧没有网址，也不把网址安到别的页面上。
 *
 * 截图能不能发给 AI、删的时候算不算干净另走 alignFramesGuarded：除了上面的结果，再照引擎守卫的规则②（browser-guard.ts）
 * 给出截图那一刻（及之后 LOOKAHEAD_MS 内）在线、兼容会话有焦点窗口的敏感标签，不管帧有没有标题——排除 / 无痕的标签不存标题，
 * 带标题的帧按标题永远对不上它（复审 privacy#2）。只用于排除判断，不用于显示网址。
 *
 * 纯函数 + 小状态机，数据层（动态抽屉）和采集引擎（按域名 / 无痕跳过截图）共用。
 *
 * 只有引擎守卫用到的部分（数据层的行里没有 pause、也不调 wake，行为和以前一样）：
 *   - 宿主因为暂停录制收尾的会话（disconnect 带 pause）照样算结束、不参与对齐，但它最后的标签状态留着，
 *     在同一来源有新会话报过状态之前只用来拦截（heldTabs），从不用来放行；
 *   - 引擎发现自己被挂起过（系统睡眠，wake）：没结束、睡醒时已经超过 STALE_MS 没有事件的会话不算在线，
 *     但它最后的标签状态同样只用来拦，直到它有了新事件、结束，或者醒来超过 STALE_MS；
 *   - 状态还没跟上的来源（unsettled）：刚 hello 还没报标签和焦点，暂停后还没有新会话接上，或者睡醒后还没有新事件。
 */

/** 扩展每 5 分钟发一次 checkpoint；超过这么久没有任何事件就当会话已经不在了（宿主崩溃、睡眠） */
export const STALE_MS = 15 * 60_000;
/** 对齐一段时间的帧时，从这段开始前多久的事件重放起（要盖住至少一次 checkpoint） */
export const LOOKBACK_MS = 20 * 60_000;
/** 帧抓到的标题已经是新标签、事件晚几百毫秒才落库：往后看这么久找标题对得上的事件 */
export const LOOKAHEAD_MS = 1500;

export type BrowserEvent = {
  id?: number;
  ts: number;
  source: string;
  sessionId: string;
  browser: string | null;
  kind: string;
  windowId: number | null;
  tabId: number | null;
  /** 这一行描述的窗口是否有焦点；不知道时为 null */
  focused: boolean | null;
  url: string | null;
  domain: string | null;
  title: string | null;
  incognito: boolean;
  excluded: boolean;
  /**
   * 只有 disconnect 有：宿主因为暂停录制收尾时的原因（paused / app_excluded / disabled，见 PAUSE_REASONS）；
   * 真的断开（浏览器关闭、扩展停用）或旧版宿主为 null。只有引擎守卫读这一列，数据层不给（undefined 当 null）。
   */
  pause?: string | null;
};

/** 宿主写在暂停收尾的 disconnect 行 detail_json.reason 里的原因（和 browser-policy.ts 的 BrowserPauseReason 一致） */
const PAUSE_REASONS = new Set(["paused", "app_excluded", "disabled"]);

export type TabState = {
  tabId: number;
  windowId: number | null;
  url: string | null;
  domain: string | null;
  title: string | null;
  incognito: boolean;
  excluded: boolean;
  at: number;
};

export type BrowserMatch = TabState & {
  sessionId: string;
  source: string;
  browser: string | null;
  /** title：窗口标题对上了；focus：帧没有标题，按有焦点窗口的活动标签认 */
  how: "title" | "focus";
};

export type AlignFrame = { capturedAt: number; appId: string | null; windowTitle: string | null };

type Session = {
  id: string;
  source: string;
  browser: string | null;
  lastAt: number;
  ended: boolean;
  tabs: Map<number, TabState>;
  /** windowId → 活动标签 id */
  active: Map<number, number>;
  /** 有焦点的窗口；-1 = 浏览器不在前台；null = 还不知道 */
  focused: number | null;
  /** hello 的时间；没看到 hello（早于回看窗口）时是第一条读到的事件的时间 */
  startedAt: number;
  /** 报过「前台是哪个标签」：checkpoint、window_focus，或带 focused=true 的标签事件 */
  synced: boolean;
  /** 宿主因为暂停录制写 disconnect 收尾的时间；null = 没暂停过（在线，或者是真的断开） */
  pausedAt: number | null;
  /** 引擎发现自己被挂起过（系统睡眠）、醒来时这个会话还没结束：醒来的时间（见 wake）；null = 没有 */
  wokeAt: number | null;
};

/**
 * 引擎守卫用：状态还没跟上的来源。fresh = 刚 hello、还没报前台标签；paused = 暂停收尾后还没有新会话报过状态；
 * asleep = 睡醒后会话已经过期、还没有新事件
 */
export type UnsettledSource = { source: string; browser: string | null; kind: "fresh" | "paused" | "asleep" };

const CHROMIUM = new Set(["chrome", "edge", "brave", "vivaldi", "opera", "chromium", "arc", "360", "qq", "sogou", "yandex"]);

/**
 * 扩展里总会报出自己品牌的 Chromium 系浏览器：Edge、Brave、Opera 的 navigator.userAgentData.brands 里一定有自己的名字
 * （manifest 的 minimum_chrome_version 116 起都有），扩展的 detectBrowser 先认它们，所以报 chromium（认不出品牌）的扩展
 * 不可能装在这些进程里。Chrome 不算（以 chrome.exe 运行的 Ungoogled Chromium 报 chromium）；拿不准 Vivaldi 报不报自己的
 * 品牌，也不算。
 */
const SELF_BRANDED = new Set(["edge", "brave", "opera"]);

/** 报 chromium（认不出品牌）的扩展可能装在这种浏览器里：Chromium 系、但不是总会自报品牌的 Edge / Brave / Opera */
export function unbrandedChromium(family: string): boolean {
  return CHROMIUM.has(family) && !SELF_BRANDED.has(family);
}

/** 前台进程 → 浏览器种类。Windows 是 exe 名，macOS 是 bundle id（键里带点的只用于 macOS）；不是已知浏览器返回 null。 */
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

/** 前台进程 / excluded_apps 里的一项 → BROWSER_APPS 键的写法：只取文件名、小写、去掉 .exe */
export function browserAppKey(appId: string | null | undefined): string | null {
  if (!appId) return null;
  return appId.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "") || null;
}

export function browserFamilyOf(appId: string | null | undefined): string | null {
  const key = browserAppKey(appId);
  // hasOwn：「constructor.exe」之类不能取到 Object 原型上的东西
  return key !== null && Object.hasOwn(BROWSER_APPS, key) ? BROWSER_APPS[key] : null;
}

/**
 * 报这个品牌（扩展的 browser）的扩展可能装在哪些浏览器进程里：BROWSER_APPS 的键，只取这个平台的写法
 * （macOS 是 bundle id，别的平台是可执行文件名）。品牌认不出（chromium）可能是除 Edge、Brave、Opera（总会自报品牌，
 * 见 SELF_BRANDED）以外的任何 Chromium 系浏览器（以 chrome.exe 运行的 Ungoogled Chromium 也报 chromium），表里没有的
 * Chromium 分支也可能（browserAppExclusion 另外兜底）；没报品牌（null）可能是任何浏览器；
 * 别的品牌是同一种的所有进程（Firefox 和它的分支都报 firefox，macOS 上 Chrome 正式版 / Beta / Canary 都报 chrome）。
 */
export function browserAppsReporting(browser: string | null, platform: string): string[] {
  const mac = platform === "darwin";
  const fits = (family: string) => browser === null || (browser === "chromium" ? unbrandedChromium(family) : family === browser);
  return Object.entries(BROWSER_APPS).filter(([key, family]) => key.includes(".") === mac && fits(family)).map(([key]) => key);
}

/**
 * 扩展报的浏览器（来自 userAgentData）和前台进程是不是同一种。认不出品牌的 Chromium 系扩展可以配除 Edge、Brave、Opera
 * 以外的任何 Chromium 系进程（那三个总会自报品牌，报 chromium 的扩展不在它们里面）。
 */
export function compatibleBrowser(sessionBrowser: string | null, family: string): boolean {
  if (!sessionBrowser || sessionBrowser === family) return true;
  return sessionBrowser === "chromium" && unbrandedChromium(family);
}

const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿]/g;

export function normalizeTitle(value: string | null | undefined): string {
  return value ? value.normalize("NFC").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().toLowerCase() : "";
}

/** 窗口标题是不是这个标签的：相同，或以标签标题开头、紧跟分隔（空格 / 横线 / 竖线…） */
export function titleMatches(windowTitle: string | null | undefined, tabTitle: string | null | undefined): boolean {
  const w = normalizeTitle(windowTitle);
  const t = normalizeTitle(tabTitle);
  if (!w || !t) return false;
  if (w === t) return true;
  return w.startsWith(t) && /[\s\-–—|·:]/.test(w.charAt(t.length));
}

const TAB_KINDS = new Set(["tab_activated", "tab_updated", "window_focus", "checkpoint"]);

export class BrowserTimeline {
  private readonly sessions = new Map<string, Session>();

  apply(e: BrowserEvent): void {
    if (e.kind === "hello") {
      // 同一个扩展实例（同一浏览器配置）重新连上：之前的会话到此为止
      for (const s of this.sessions.values()) if (s.source === e.source && s.id !== e.sessionId) s.ended = true;
    }
    let s = this.sessions.get(e.sessionId);
    if (!s) {
      s = {
        id: e.sessionId, source: e.source, browser: e.browser, lastAt: e.ts, ended: false, tabs: new Map(), active: new Map(), focused: null,
        startedAt: e.ts, synced: false, pausedAt: null, wokeAt: null,
      };
      this.sessions.set(e.sessionId, s);
    }
    s.lastAt = Math.max(s.lastAt, e.ts);
    // 以 hello（宿主开会话的时间）为准：扩展连上后补发的排队事件时间更早，不算会话开始
    if (e.kind === "hello") s.startedAt = e.ts;
    switch (e.kind) {
      case "disconnect":
        s.ended = true;
        if (e.pause && s.pausedAt === null) s.pausedAt = e.ts;
        return;
      case "window_focus":
        s.synced = true;
        s.focused = e.windowId ?? -1;
        if (e.windowId !== null && e.windowId >= 0 && e.tabId !== null) this.setTab(s, e, true);
        return;
      case "tab_activated":
      case "tab_updated":
      case "checkpoint":
        if (e.kind === "checkpoint" || e.focused === true) s.synced = true;
        if (e.tabId !== null) this.setTab(s, e, true);
        if (e.focused === true && e.windowId !== null) s.focused = e.windowId;
        else if (e.focused === false && s.focused === e.windowId) s.focused = -1;
        return;
      case "navigation": {
        if (e.tabId === null) return;
        const tab = s.tabs.get(e.tabId);
        // 换了网址，新标题等随后的 tab_updated：换了网站就先当标题未知（宁可这几百毫秒的帧不认，也不把旧标题安到新网址上）；
        // 无痕 / 排除以这一行为准
        const keepTitle = !e.excluded && !e.incognito && tab !== undefined && tab.domain === e.domain;
        s.tabs.set(e.tabId, {
          tabId: e.tabId,
          windowId: e.windowId ?? tab?.windowId ?? null,
          url: e.url,
          domain: e.domain,
          title: keepTitle ? tab.title : null,
          incognito: e.incognito,
          excluded: e.excluded,
          at: e.ts,
        });
        return;
      }
      case "window_removed":
        if (e.windowId === null) return;
        s.active.delete(e.windowId);
        if (s.focused === e.windowId) s.focused = -1;
        return;
      default:
        return;
    }
  }

  private setTab(s: Session, e: BrowserEvent, activate: boolean): void {
    const tabId = e.tabId!;
    s.tabs.set(tabId, {
      tabId,
      windowId: e.windowId,
      url: e.url,
      domain: e.domain,
      title: e.title,
      incognito: e.incognito,
      excluded: e.excluded,
      at: e.ts,
    });
    if (activate && e.windowId !== null) s.active.set(e.windowId, tabId);
  }

  private live(at: number, family: string): Session[] {
    const out: Session[] = [];
    for (const s of this.sessions.values()) {
      if (s.ended || at - s.lastAt > STALE_MS || !compatibleBrowser(s.browser, family)) continue;
      out.push(s);
    }
    return out;
  }

  private focusedTab(s: Session): TabState | null {
    if (s.focused === null || s.focused < 0) return null;
    const tabId = s.active.get(s.focused);
    return tabId === undefined ? null : s.tabs.get(tabId) ?? null;
  }

  private static result(s: Session, tab: TabState, how: BrowserMatch["how"]): BrowserMatch {
    return { ...tab, sessionId: s.id, source: s.source, browser: s.browser, how };
  }

  /** 这一帧对应哪个标签；对不上返回 null。 */
  match(frame: Pick<AlignFrame, "appId" | "windowTitle">, at: number): BrowserMatch | null {
    const family = browserFamilyOf(frame.appId);
    if (!family) return null;
    const candidates = this.live(at, family);
    if (candidates.length === 0) return null;
    if (normalizeTitle(frame.windowTitle)) {
      for (const s of candidates) {
        const tab = this.focusedTab(s);
        if (tab && titleMatches(frame.windowTitle, tab.title)) return BrowserTimeline.result(s, tab, "title");
      }
      for (const s of candidates) {
        for (const tabId of s.active.values()) {
          const tab = s.tabs.get(tabId);
          if (tab && titleMatches(frame.windowTitle, tab.title)) return BrowserTimeline.result(s, tab, "title");
        }
      }
      return null;
    }
    const focused = candidates.flatMap((s) => {
      const tab = this.focusedTab(s);
      return tab ? [BrowserTimeline.result(s, tab, "focus")] : [];
    });
    return focused.length === 1 ? focused[0] : null;
  }

  /**
   * 采集引擎用：前台是浏览器、标题对不上任何已知标签时，有焦点窗口的活动标签（可能有几个会话）。
   * 排除域名 / 无痕的标签没有标题，只能这样认出来。
   */
  focusedTabs(appId: string | null, at: number): TabState[] {
    const family = browserFamilyOf(appId);
    if (!family) return [];
    return this.live(at, family).flatMap((s) => {
      const tab = this.focusedTab(s);
      return tab ? [tab] : [];
    });
  }

  /** 同 focusedTabs，带上会话（how = focus）：数据层照守卫规则②判断截图能不能发给 AI 用（见 alignFramesGuarded） */
  focusedMatches(appId: string | null, at: number): BrowserMatch[] {
    const family = browserFamilyOf(appId);
    if (!family) return [];
    return this.live(at, family).flatMap((s) => {
      const tab = this.focusedTab(s);
      return tab ? [BrowserTimeline.result(s, tab, "focus")] : [];
    });
  }

  /** 和前台进程同一种浏览器、at 时在线的会话 id */
  liveSessionIds(appId: string | null, at: number): Set<string> {
    const family = browserFamilyOf(appId);
    return new Set(family ? this.live(at, family).map((s) => s.id) : []);
  }

  /** 这个会话 at 时有焦点窗口的活动标签；会话已经结束、超过 STALE_MS 没有事件、没有有焦点的窗口时为 null */
  sessionFocus(sessionId: string, at: number): BrowserMatch | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.ended || at - s.lastAt > STALE_MS) return null;
    const tab = this.focusedTab(s);
    return tab ? BrowserTimeline.result(s, tab, "focus") : null;
  }

  /** 对上的是不是那个会话有焦点窗口的活动标签（窗口标题和扩展的焦点两边都这么说） */
  isFocusedMatch(match: BrowserMatch): boolean {
    const s = this.sessions.get(match.sessionId);
    return s !== undefined && this.focusedTab(s)?.tabId === match.tabId;
  }

  /** 这个来源有没有在 at 或之后开始、已经报过前台标签的会话（except 除外） */
  syncedSince(source: string, at: number, except?: Session): boolean {
    for (const s of this.sessions.values()) {
      if (s !== except && s.source === source && s.synced && s.startedAt >= at) return true;
    }
    return false;
  }

  /** 暂停收尾、还没有同一来源的新会话报过状态 */
  private holding(s: Session): boolean {
    return s.pausedAt !== null && !this.syncedSince(s.source, s.pausedAt, s);
  }

  /**
   * 睡醒后过期、还在等它的会话：没结束，at 时已经超过 STALE_MS 没有事件（所以不算在线），离醒来还不到 STALE_MS。
   * 有了新事件就又在线了（按在线的状态判断），结束了就按 disconnect / hello 的规则走。
   */
  private asleep(s: Session, at: number): boolean {
    return s.wokeAt !== null && !s.ended && at - s.lastAt > STALE_MS && at - s.wokeAt <= STALE_MS;
  }

  /** 最近一次和这个会话有关的时间：最后一条事件，或者睡醒（睡了很久的会话不能刚醒就被当成过期丢掉） */
  private lastSign(s: Session): number {
    return s.wokeAt === null ? s.lastAt : Math.max(s.lastAt, s.wokeAt);
  }

  /**
   * 采集引擎发现自己被挂起过（两次检查之间隔了很久：系统睡眠），at = 醒来的时间。睡着时宿主和扩展也停着、什么都没发，
   * 宿主醒来要等自己的下一次检查（最多 5 秒）才换会话；引擎先跑的话，睡前的会话已经超过 STALE_MS、不算在线，
   * 排除的网站停在前台就会被截下来。所以没结束的会话记下醒来的时间，过期了也拿它的焦点标签只拦不放（见 asleep）。
   * 上次记下以后没有新事件的不重记（宿主死了、一直没动静时不会每次睡醒都往后推）。
   */
  wake(at: number): void {
    for (const s of this.sessions.values()) {
      if (!s.ended && (s.wokeAt === null || s.lastAt > s.wokeAt)) s.wokeAt = at;
    }
  }

  /** 这个来源有没有暂停收尾 / 睡醒后还没接上的会话（不分浏览器种类） */
  pausedSource(source: string, at: number): boolean {
    for (const s of this.sessions.values()) if (s.source === source && (this.holding(s) || this.asleep(s, at))) return true;
    return false;
  }

  /**
   * 这个来源现在有没有会话：在线（含刚 hello），或者暂停 / 睡醒后留着只拦不放。没有 = 浏览器关着，
   * 或者刚启动、hello 还没写进库（引擎守卫按「冷启动」先等一下）。
   * gone：已经知道宿主不在了的会话 id（宿主状态文件说它断开了 / 很久没刷新 / 进程没了，可库里没有 disconnect：
   * 断电、强制关机、写库失败），不算。
   */
  present(source: string, at: number, gone?: ReadonlySet<string>): boolean {
    for (const s of this.sessions.values()) {
      if (s.source !== source || gone?.has(s.id)) continue;
      if ((!s.ended && at - s.lastAt <= STALE_MS) || this.holding(s) || this.asleep(s, at)) return true;
    }
    return false;
  }

  /**
   * 采集引擎用，只用来拦、不用来放行：宿主因暂停录制收尾的会话，暂停前有焦点窗口的活动标签。
   * 暂停期间扩展什么都不发，恢复录制后宿主最多 5 秒才发现、扩展再补发 checkpoint；这段时间里前台多半还是暂停前那一页。
   * 同一来源的新会话报过状态就作废；暂停超过 STALE_MS 也作废（和在线会话没动静多久算不在了一样）。
   * 睡醒后过期的会话（见 wake）同样：它睡前的焦点标签，直到它有新事件、结束，或者醒来超过 STALE_MS。
   */
  heldTabs(appId: string | null, at: number): TabState[] {
    const family = browserFamilyOf(appId);
    if (!family) return [];
    const out: TabState[] = [];
    for (const s of this.sessions.values()) {
      const since = this.holding(s) ? s.pausedAt! : this.asleep(s, at) ? s.wokeAt! : null;
      if (since === null || at - since > STALE_MS || !compatibleBrowser(s.browser, family)) continue;
      const tab = this.focusedTab(s);
      if (tab) out.push(tab);
    }
    return out;
  }

  /**
   * 采集引擎用：和前台进程同一种浏览器、状态还没跟上的来源——
   *   fresh：在线会话刚开始（startedAt 在 freshMs 内）、还没报过前台标签（hello 之后扩展马上补发 checkpoint）；
   *   paused：宿主因暂停录制收了尾、同一来源还没有新会话报过状态（会话留到 STALE_MS × 4，和 prune 一致）；
   *   asleep：睡醒后已经过期、还没有新事件的会话（见 wake）。
   */
  unsettled(appId: string | null, at: number, freshMs: number): UnsettledSource[] {
    const family = browserFamilyOf(appId);
    if (!family) return [];
    const out: UnsettledSource[] = [];
    for (const s of this.sessions.values()) {
      if (!compatibleBrowser(s.browser, family) || at - this.lastSign(s) > STALE_MS * 4) continue;
      if (!s.ended && !s.synced && at - s.lastAt <= STALE_MS && at - s.startedAt < freshMs) {
        out.push({ source: s.source, browser: s.browser, kind: "fresh" });
      } else if (this.holding(s)) {
        out.push({ source: s.source, browser: s.browser, kind: "paused" });
      } else if (this.asleep(s, at)) {
        out.push({ source: s.source, browser: s.browser, kind: "asleep" });
      }
    }
    return out;
  }

  /** 结束很久的会话不再参与任何判断，丢掉（暂停收尾、还没有新会话接上的留着，睡醒的从醒来算起，见 heldTabs / unsettled） */
  prune(at: number): void {
    for (const [id, s] of this.sessions) {
      if ((s.ended && !this.holding(s)) || at - this.lastSign(s) > STALE_MS * 4) this.sessions.delete(id);
    }
  }
}

/**
 * 一批帧逐一对上标签。frames 顺序随意，返回同样顺序的结果；events 须覆盖
 * [最早一帧 − LOOKBACK_MS, 最晚一帧 + LOOKAHEAD_MS]。
 */
export function alignFrames(frames: readonly AlignFrame[], events: readonly BrowserEvent[]): (BrowserMatch | null)[] {
  const out: (BrowserMatch | null)[] = new Array(frames.length).fill(null);
  if (frames.length === 0 || events.length === 0) return out;
  const sorted = byTime(events);
  const timeline = new BrowserTimeline();
  let next = 0;
  for (const index of captureOrder(frames)) {
    const frame = frames[index];
    while (next < sorted.length && sorted[next].ts <= frame.capturedAt) timeline.apply(sorted[next++]);
    out[index] = timeline.match(frame, frame.capturedAt) ?? lookahead(frame, sorted, next);
  }
  return out;
}

const byTime = (events: readonly BrowserEvent[]) => [...events].sort((a, b) => a.ts - b.ts || (a.id ?? 0) - (b.id ?? 0));
const captureOrder = (frames: readonly AlignFrame[]) => frames.map((_, i) => i).sort((a, b) => frames[a].capturedAt - frames[b].capturedAt);

/**
 * alignFramesGuarded 的一帧：
 *   match 和 alignFrames 的结果一样（显示网址只用它）；
 *   focus 照引擎守卫规则②认出的敏感标签（见 alignFramesGuarded），没有为 null。
 */
export type GuardedMatch = { match: BrowserMatch | null; focus: BrowserMatch | null };

/**
 * 判断截图能不能发给 AI、删的时候算不算干净用（数据层 excludedFrame 的输入）：alignFrames 的结果，再照引擎守卫的规则②
 * （browser-guard.ts：在线会话有焦点窗口的活动标签敏感就不截）找这一帧的敏感标签，不管帧有没有窗口标题——
 *   - 截图那一刻：和前台进程兼容（compatibleBrowser）、在线的会话，有焦点窗口的活动标签 sensitive 说敏感；
 *   - 截图之后 LOOKAHEAD_MS 内：截图那一刻就在线的这些会话来了事件，事件之后它有焦点窗口的活动标签敏感（焦点切到了排除 / 无痕
 *     标签，或者焦点标签导航到了排除的网站）。事件比截图晚几百毫秒落库、时间也晚一点时，截到的多半已经是新标签。
 * 宿主给排除 / 无痕的页面不存标题，带标题的帧按标题永远对不上它：守卫因为事件晚到漏截的帧，只有这样才认得出来（复审 privacy#2）。
 * 防止扣多了：截图那一刻已经结束（disconnect、同一来源重新 hello）、超过 STALE_MS 没有事件、和前台进程不是同一种浏览器的会话
 * 不看；会话没有有焦点的窗口（浏览器失焦，focused 为 -1 或还不知道）时也不套。截图之后才连上的会话也不看。
 * frames、events 的要求同 alignFrames；sensitive 由调用方按当前规则给（排除的网站、跳过无痕时的无痕页面）。
 */
export function alignFramesGuarded(
  frames: readonly AlignFrame[],
  events: readonly BrowserEvent[],
  sensitive: (tab: BrowserMatch) => boolean,
): GuardedMatch[] {
  const out: GuardedMatch[] = frames.map(() => ({ match: null, focus: null }));
  if (frames.length === 0 || events.length === 0) return out;
  const sorted = byTime(events);
  const timeline = new BrowserTimeline();
  // 往后看用的第二份状态：比 timeline 多走到「这一帧 + LOOKAHEAD_MS」，记下每条事件之后它那个会话有焦点窗口的活动标签。
  // 帧按时间走，两份状态都只往前走，一次扫描还是 O(帧数 + 事件数)
  const ahead = new BrowserTimeline();
  const after: (BrowserMatch | null)[] = new Array(sorted.length).fill(null);
  let next = 0;
  let aheadNext = 0;
  for (const index of captureOrder(frames)) {
    const frame = frames[index];
    while (next < sorted.length && sorted[next].ts <= frame.capturedAt) timeline.apply(sorted[next++]);
    while (aheadNext < sorted.length && sorted[aheadNext].ts <= frame.capturedAt + LOOKAHEAD_MS) {
      const event = sorted[aheadNext];
      ahead.apply(event);
      // 不晚于这一帧的事件以后的帧也用不上（它们更晚）
      if (event.ts > frame.capturedAt) after[aheadNext] = ahead.sessionFocus(event.sessionId, event.ts);
      aheadNext += 1;
    }
    const match = timeline.match(frame, frame.capturedAt) ?? lookahead(frame, sorted, next);
    let focus = timeline.focusedMatches(frame.appId, frame.capturedAt).find(sensitive) ?? null;
    if (!focus && next < aheadNext) {
      // [next, aheadNext) 正好是 (截图时间, 截图时间 + LOOKAHEAD_MS] 里的事件
      const live = timeline.liveSessionIds(frame.appId, frame.capturedAt);
      for (let k = next; k < aheadNext && !focus; k += 1) {
        const tab = after[k];
        if (tab && live.has(tab.sessionId) && sensitive(tab)) focus = tab;
      }
    }
    out[index] = { match, focus };
  }
  return out;
}

function lookahead(frame: AlignFrame, events: readonly BrowserEvent[], from: number): BrowserMatch | null {
  const family = browserFamilyOf(frame.appId);
  if (!family || !normalizeTitle(frame.windowTitle)) return null;
  for (let k = from; k < events.length && events[k].ts <= frame.capturedAt + LOOKAHEAD_MS; k += 1) {
    const e = events[k];
    if (!TAB_KINDS.has(e.kind) || e.tabId === null || !compatibleBrowser(e.browser, family)) continue;
    if (!titleMatches(frame.windowTitle, e.title)) continue;
    return {
      tabId: e.tabId,
      windowId: e.windowId,
      url: e.url,
      domain: e.domain,
      title: e.title,
      incognito: e.incognito,
      excluded: e.excluded,
      at: e.ts,
      sessionId: e.sessionId,
      source: e.source,
      browser: e.browser,
      how: "title",
    };
  }
  return null;
}

/** disconnect 行 detail_json 里的暂停原因；不是认得的原因（真的断开、旧版宿主、坏 JSON）为 null */
function pauseOf(detail: unknown): string | null {
  if (typeof detail !== "string") return null;
  try {
    const reason = (JSON.parse(detail) as { reason?: unknown } | null)?.reason;
    return typeof reason === "string" && PAUSE_REASONS.has(reason) ? reason : null;
  } catch {
    return null;
  }
}

/** browser_events 一行 → BrowserEvent（数据层与引擎共用；查询带了 detail_json 时 disconnect 才解析 pause） */
export function browserEventFromRow(row: Record<string, unknown>): BrowserEvent {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    source: String(row.source ?? ""),
    sessionId: String(row.session_id ?? ""),
    browser: str(row.browser),
    kind: String(row.kind ?? ""),
    windowId: num(row.window_id),
    tabId: num(row.tab_id),
    focused: row.focused === null || row.focused === undefined ? null : Number(row.focused) !== 0,
    url: str(row.url),
    domain: str(row.domain),
    title: str(row.title),
    incognito: Number(row.incognito ?? 0) !== 0,
    excluded: Number(row.excluded ?? 0) !== 0,
    pause: row.kind === "disconnect" ? pauseOf(row.detail_json) : null,
  };
}

/** 对齐要用的列（下载事件不参与对齐） */
export const BROWSER_EVENT_COLS = "id, ts, source, session_id, browser, kind, window_id, tab_id, focused, url, domain, title, incognito, excluded";
/** 引擎守卫多读 disconnect 行的 detail_json（暂停原因）；别的行不读，免得白白解析导航 / 下载的 detail */
export const BROWSER_GUARD_COLS = `${BROWSER_EVENT_COLS}, CASE WHEN kind = 'disconnect' THEN detail_json END AS detail_json`;
