/**
 * 采集引擎的浏览器守卫：前台是浏览器、而当前标签属于排除的域名或无痕窗口时，这一帧不截。
 *
 * 宿主（另一个进程）把扩展事件实时写进 browser_events；引擎每轮截图前按 id 增量读新行、喂给和数据层同一个
 * BrowserTimeline 状态机。判断顺序（任何一步说敏感就不截，只有都不拦才截）：
 *   1. 窗口标题认得出是 Edge 的 InPrivate 窗口（见 privateWindowTitle，只认很确定的写法）→ 不截。普通窗口的标题不会带
 *      这个后缀，所以放在最前面：别的窗口里恰好有同名的普通标签，也不能拿它放行；
 *   2. 在线会话有焦点窗口的活动标签敏感（排除的网站 / 无痕）→ 不截。排除 / 无痕的标签不存标题，永远对不上窗口标题，
 *      所以别的窗口里同名的普通标签不能盖过它；
 *   3. 窗口标题对上某个活动标签 → 按那个标签判断（它的域名现在在不在排除清单里，比如规则是后加的）；
 *   4. 暂停收尾的会话、睡醒后过期的会话最后的焦点标签敏感 → 不截（只拦不放，见 heldTabs）。只有另一个在线会话的
 *      焦点标签正好和窗口标题对上时（另一个浏览器配置在前台）以在线的为准；
 *   5. 刚开始 / 恢复录制、睡醒、浏览器刚启动，扩展的状态还没跟上（见下），而前台窗口没人认领 → 先不截，最多 RESUME_GRACE_MS。
 * 截图要花几百毫秒，期间可能切了标签或应用：截完再读一次前台窗口（main.ts，不管截图前是不是浏览器），换了应用就丢掉这一帧，
 * 同一个应用就再按它判断一次（被排除的应用、敏感页面都丢掉）。
 * 没装扩展、浏览器不在前台时放行（标题兜底除外），和没有这个功能时一样。
 *
 * 恢复录制的空窗：没在录制时宿主不写任何行（停止录制、应用退出、浏览器被排除、关了接收），
 * 恢复后它最多 POLICY_POLL_MS（5 秒）才发现，再写 hello、让扩展补发 checkpoint；引擎这边一恢复就截图。这段时间里，
 * 和前台进程同一种浏览器只要有来源「状态还没跟上」就先不截：
 *   - 数据库里它最后的会话是暂停收尾的（disconnect 带原因），还没有新会话报过状态；
 *   - 宿主状态文件 <数据目录>/browser-host/<source>.status 说它连着、但在暂停（宿主启动时就在暂停，一行都没写过）；
 *   - 睡醒：两次 poll 之间隔得比心跳过期阈值还久（系统睡眠，宿主和扩展也停着），醒来时还没结束、已经超过 STALE_MS
 *     没有事件的会话（见 BrowserTimeline.wake）。谁先醒都一样：宿主先检查就按心跳过期暂停（上一种）；引擎先跑的话
 *     宿主看到的心跳是新的，它自己发现两次检查隔了太久，再按暂停收尾、换会话（session.ts cycleSession）；
 *   - 冷启动：见过的来源（这个进程里从库里读到过，或者状态文件 KNOWN_HOST_MS 内更新过）现在一个会话都没有
 *     （浏览器关着，或者刚启动、hello 还没写进库：宿主要经启动器拉起 Node、打开数据库，常常要一秒上下）。
 *     在「设置 › 浏览器」里断开过的来源不算（状态文件说 revoked、没连着，或者断开标记 revoked.json 还断开着它的品牌、
 *     它的宿主也不在了）：注册已经删了，它不会再来。
 *     状态文件说宿主已经不在了（connected 为 false、超过 HOST_STATUS_FRESH_MS 没刷新、pid 对应的进程没了）的会话
 *     不算：断电、强制关机，或关浏览器时 disconnect 没写进库，库里的会话看起来还在线，重新打开浏览器时一样要等；
 *   - 刚 hello、还没报前台标签（浏览器刚启动，或者恢复后 checkpoint 还没到）。
 * 只在前台窗口没人认领时才等：窗口标题对上了某个在线会话焦点窗口的活动标签（而且不敏感），前台就是那个会话的，
 * 不为别的来源等（另一个浏览器配置关着时，开着的这个配置的普通页面照常截）。只对上非焦点窗口的标签不算认领：
 * 那个会话的焦点不在这个窗口上（焦点是 -1 时前台一定不是它的），可能只是标题前缀撞上了。
 * 前四种从第一次因它拦截起最多拦 RESUME_GRACE_MS；来源一直不来（扩展被卸载、另一个配置没装扩展）时就只等这一次，
 * 不会一直不截（标题一直在变、在别的应用和浏览器之间来回切也一样）。只有看到这个来源可能正在启动的迹象才从头再等：
 *   - 它的宿主写了启动标记（browser-host/<source>.starting，宿主一读到 hello 就写，比 hello 进库早），时间比开始等时新；
 *   - 前台是一个开始等以后没见过的、同一种浏览器的进程（按 pid：浏览器刚启动或重启过，会话恢复出来的窗口可能就是它的）。
 *   两种迹象各有一份名额：每个来源 REWAIT_MIN_GAP_MS 内因进程、因启动标记各最多从头再等一次（宿主一启动就失败、扩展
 *   反复重连时也不会一直不截）；浏览器重启这种常常白等的进程迹象不占启动标记的名额（复审 engine-refix#1）。
 * 它接上过、下次再断开也重新等。第五种从 hello 起算。
 * 排除清单为空、也不跳过无痕时没什么可拦，不等。
 *
 * 读库失败：按退避间隔（1 秒起翻倍，最长 30 秒）重试，不会永久失效。失败期间沿用最后读到的状态（会话超过 STALE_MS
 * 没有新事件就自然失效）；刚启动就读不了时没有状态，只剩标题兜底。
 * 关掉「接收浏览器扩展的网页记录」（browser_extension_enabled = false）时守卫什么都不做：不读库、不读宿主状态文件、
 * 不拦截、不按标题兜底。
 *
 * 状态写到 <数据目录>/browser-guard.status（设置页「浏览器」读它提示排除规则是否生效）：
 *   {failed, error, lastEventAt, live, updatedAt}；状态变了立即写，没变时每 30 秒刷新一次 updatedAt。
 * 状态里只有时间和错误信息，不含网址、域名、标题。
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  BROWSER_GUARD_COLS,
  BrowserTimeline,
  LOOKBACK_MS,
  STALE_MS,
  browserEventFromRow,
  browserFamilyOf,
  compatibleBrowser,
  normalizeTitle,
  type BrowserEvent,
  type TabState,
} from "../shared/browser-align.js";
import { heartbeatStaleAfterMs, type BrowserPolicy } from "../shared/browser-policy.js";
import { domainMatches } from "../shared/browser-url.js";
import { isRevoked, parseRevocation, REVOCATION_FILE } from "../browser/revocation.js";
import { parseStartingMarker, STARTING_SUFFIX } from "../browser/starting.js";

/** pid：前台窗口所属的进程（原生助手给；测试、旧版助手可能没有） */
type Frontmost = { appId: string | null; windowTitle: string | null; pid?: number | null };

/** 守卫只看这三个键（新加的搜索词、下载、网址精细度只影响宿主写什么） */
export type GuardPolicy = Pick<BrowserPolicy, "enabled" | "skipIncognito" | "excludedDomains">;

/**
 * 为什么不截：excluded = 排除的网站；incognito = 扩展看得见的无痕窗口；private_title = 按窗口标题认出的 InPrivate 窗口；
 * resuming = 刚开始 / 恢复录制，扩展的标签状态还没跟上
 */
export type GuardReason = "excluded" | "incognito" | "private_title" | "resuming";

/** browser-guard.status 的内容（接口约定，字段不要随意增减） */
export type GuardStatus = {
  /** 最近一次读 browser_events 失败、还没恢复 */
  failed: boolean;
  /** 失败时的错误信息；正常时为 null */
  error: string | null;
  /** 最近处理的事件时间（扩展时间 ts）；还没读到任何事件为 null */
  lastEventAt: number | null;
  /** 有没有在线的扩展会话（没断开、STALE_MS 内有事件） */
  live: boolean;
  updatedAt: number;
};

export type GuardOptions = {
  /** browser-guard.status 的路径；不给就不写（测试） */
  statusPath?: string | null;
  /** 宿主按来源写状态文件的目录（<数据目录>/browser-host）；不给就不读（测试） */
  hostStatusDir?: string | null;
  /** 第一次读之前的策略：关掉了接收就不读库 */
  policy?: GuardPolicy;
  /** 采集间隔（判断「两次 poll 隔了太久 = 睡过」用，和宿主的心跳过期阈值一致）；之后 poll 可以更新，默认 5 秒 */
  captureIntervalMs?: number;
  /** 宿主进程还在不在（按状态文件里的 pid）；默认 process.kill(pid, 0)，测试可替换 */
  processAlive?: (pid: number) => boolean;
};

/** 进程在不在：只有确定没有这个进程（ESRCH）才算不在；没权限（EPERM）等别的错误都当还在 */
function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

const BATCH = 2000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const STATUS_HEARTBEAT_MS = 30_000;
const PRUNE_EVERY_MS = 60_000;
const ERROR_MAX = 300;
/**
 * 恢复录制后最多等扩展这么久：宿主每 5 秒（POLICY_POLL_MS）检查一次心跳，发现恢复就写 hello、推 enabled，
 * 扩展马上补发 checkpoint；留出写库重试的余量。等到了就不再因为「还没跟上」而不截。
 */
export const RESUME_GRACE_MS = 15_000;
/** 宿主状态文件最多每秒读一次 */
const HOST_STATUS_EVERY_MS = 1000;
/** 宿主每 30 秒刷新一次状态文件：超过这么久没刷新就当宿主已经不在了 */
const HOST_STATUS_FRESH_MS = 90_000;
const HOST_STATUS_MAX_FILES = 64;
/** 状态文件这么久内更新过的来源算「见过」：浏览器头天晚上关了、第二天录制中再打开，也按冷启动先等它 */
const KNOWN_HOST_MS = 7 * 24 * 3600_000;
/** 这个进程里从库里见过的来源最多记这么多（超了丢最久没见的） */
const SEEN_MAX = 64;
const DEFAULT_CAPTURE_INTERVAL_MS = 5000;
/**
 * 同一个来源因同一种迹象（新的前台进程 / 启动标记，见 rewait）从头再等（见 holds）的最小间隔：看到启动的迹象也不能让
 * 一个一直不来的来源把浏览器反复拦下
 */
export const REWAIT_MIN_GAP_MS = 10 * 60_000;
/** 每个等待最多记这么多个见过的前台浏览器进程 */
const HOLD_PIDS_MAX = 16;

/** 状态文件说「连着、但在暂停」的宿主；at = 状态文件的 updatedAt（之后开始的会话才算恢复） */
type PausedHost = { source: string; browser: string | null; at: number };

/**
 * Edge（Windows）给 InPrivate 窗口的标题是「<页面> - [InPrivate] - Microsoft​ Edge」：本该放配置名的位置换成带方括号的
 * 标记（多个标签时 <页面> 是「X 和另外 N 个页面」，Microsoft 后面有个零宽空格，normalizeTitle 会去掉）。
 * 标记词和分隔符随界面语言变：绝大多数语言保留「InPrivate」，也有「In Private」，芬兰语等用 en dash。只认这几种写法——
 * 把标记翻成别的词的语言认不出来，宁可漏掉（漏掉 = 照常截图，和没有这个兜底时一样），也不把普通窗口当成 InPrivate：
 *   - 标记必须紧挨在浏览器名前面（浏览器自己加的那一段），页面标题里出现「InPrivate」不算；
 *   - 必须带方括号：多配置时普通窗口的这一段是配置名，配置名恰好叫 InPrivate 也不会误认；
 *   - Guest 窗口的「[Guest]」不是无痕，不认。
 * Chrome / Brave 等的无痕窗口标题和普通窗口一样（「<页面> - Google Chrome」，没有任何标记），没法从标题认出来；
 * macOS 上窗口标题不带浏览器名，也不认。
 */
const EDGE_PRIVATE_TITLE = /(?:^|\s[-–—]\s)\[\s?in\s?private\s?\]\s?[-–—]\s?microsoft\s?edge(?:\s(?:beta|dev|canary))?$/u;

/** 前台窗口标题是不是 Edge 的 InPrivate 窗口（保守：拿不准就返回 false） */
export function privateWindowTitle(appId: string | null, windowTitle: string | null): boolean {
  if (browserFamilyOf(appId) !== "edge") return false;
  return EDGE_PRIVATE_TITLE.test(normalizeTitle(windowTitle));
}

/** 一个还没跟上的来源的等待（见 BrowserGuard.holds） */
type Hold = { since: number; pids: number[]; started: number; pidRewaitAt: number | null; markerRewaitAt: number | null };

/** 只为状态里的 live 记会话：规则和 BrowserTimeline 一样（hello 结束同一来源的旧会话，disconnect 结束本会话） */
type SessionSeen = { source: string; lastAt: number; ended: boolean };

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, ERROR_MAX) || "unknown error";
}

/** 先写临时文件再改名，设置页读的时候不会读到半份 JSON；改名失败（文件正被读）就直接覆盖 */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  try {
    renameSync(temp, path);
  } catch {
    writeFileSync(path, text);
    try { rmSync(temp, { force: true }); } catch { /* 临时文件删不掉不要紧，下次同名覆盖 */ }
  }
}

/** 离上次因这种迹象从头等已经过了 REWAIT_MIN_GAP_MS（没等过、时钟往回拨了也算） */
function rewaitDue(at: number | null, now: number): boolean {
  return at === null || now < at || now - at >= REWAIT_MIN_GAP_MS;
}

/**
 * 等过的来源要不要从头再等（见 BrowserGuard.holds）：记下这次看到的迹象（前台进程、启动标记），有新的迹象、而且离上次
 * 因同一种迹象从头等已经过了 REWAIT_MIN_GAP_MS 才从头等，并记下这种迹象的时间。两种迹象各算各的名额（复审 engine-refix#1）：
 * 浏览器重启、前台切到另一个兼容浏览器这种进程迹象常常是白等（这个配置没跟着打开），不能让它把启动标记的名额也占掉——
 * 之后在同一个浏览器进程里真打开这个配置时，靠的只有宿主写的启动标记。间隔内看到的迹象照样记下（算用掉了），
 * 不留到间隔过后再拦；所以每个来源 REWAIT_MIN_GAP_MS 内最多因进程、因标记各从头等一次，不会一直不截。
 */
function rewait(hold: Hold, pid: number | null, started: number, now: number): boolean {
  let markerSign = false;
  let pidSign = false;
  // 宿主在开始等以后写了启动标记：这个来源正在启动（比开始等早的标记，那次等待已经盖住了）
  if (started > hold.started) {
    if (started > hold.since) markerSign = true;
    hold.started = started;
  }
  // 前台换成了开始等以后没见过的同一种浏览器进程：浏览器刚启动或重启过（开始等时不知道前台进程的，第一次见到不算）
  if (pid !== null && !hold.pids.includes(pid)) {
    if (hold.pids.length > 0) pidSign = true;
    hold.pids.push(pid);
    if (hold.pids.length > HOLD_PIDS_MAX) hold.pids.shift();
  }
  let again = false;
  if (markerSign && rewaitDue(hold.markerRewaitAt, now)) {
    hold.markerRewaitAt = now;
    again = true;
  }
  if (pidSign && rewaitDue(hold.pidRewaitAt, now)) {
    hold.pidRewaitAt = now;
    again = true;
  }
  return again;
}

export class BrowserGuard {
  private readonly db: DatabaseSync;
  private readonly statusPath: string | null;
  private readonly hostStatusDir: string | null;
  private timeline = new BrowserTimeline();
  private readonly sessions = new Map<string, SessionSeen>();
  private next: StatementSync | null = null;
  /** 已处理到的 id；null = 还没定位（刚启动、关过接收，或者定位时读库失败） */
  private lastId: number | null = null;
  private lastEventAt: number | null = null;
  private prunedAt = 0;
  private failure: { message: string; attempts: number; retryAt: number } | null = null;
  private statusKey = "";
  private statusAt = -Infinity;
  private statusWarned = false;
  private pausedHosts: PausedHost[] = [];
  /** 状态文件 KNOWN_HOST_MS 内更新过的来源（不管连没连着），冷启动用 */
  private knownHosts: PausedHost[] = [];
  /**
   * 状态文件说宿主已经不在了的会话 id：connected 为 false、超过 HOST_STATUS_FRESH_MS 没刷新，或者 pid 对应的进程没了。
   * 库里却没有它的 disconnect（断电、强制关机、蓝屏，关浏览器时写库失败）时，冷启动不能把它当成还在（见 absent）
   */
  private goneSessions = new Set<string>();
  /**
   * 在「设置 › 浏览器」里断开过的来源：注册已经删了、宿主也退出了，这个来源不会再来，冷启动不等它（不然断开后 7 天里每次
   * 开始录制、前台是这种浏览器时都要白等 RESUME_GRACE_MS）。两种来路：状态文件说 revoked、而且没连着（断开时宿主在运行，
   * 收尾时写的；重新连接后宿主把它清掉）；或者断开标记 revoked.json 现在还断开着这个来源的品牌、它的宿主也不在了
   * （断开时浏览器关着，没有宿主去写状态文件，复审 host-ext#2；重新连接时主进程把品牌从标记里去掉）
   */
  private revokedSources = new Set<string>();
  private readonly processAlive: (pid: number) => boolean;
  private hostsReadAt = -Infinity;
  /** 这个进程里从库里见过的来源 → 浏览器种类、最后见到的时间（会话被 prune 掉也留着，冷启动用） */
  private readonly seen = new Map<string, { browser: string | null; at: number }>();
  /**
   * 状态还没跟上的来源 → 等待：since = 第一次因它拦截的时间（RESUME_GRACE_MS 从这里算）；跟上了就删掉，下次暂停 / 断开
   * 重新计时。一直没跟上（等满了）的留着，不再等它——标题一直在变、在别的应用和浏览器之间来回切也不再等。
   * 只有看到它可能正在启动的迹象才从头再等（复审 guard-engine#1：多个配置时，B 关着的那段时间里等待已经用掉了，
   * B 重新打开、会话恢复出排除的网站时要再等它；可没有迹象时不能光凭「前台换过窗口」就再等，不然浏览器会被反复拦下）：
   *   pids：开始等以后见过的、同一种浏览器的前台进程，前台换成一个没见过的进程（浏览器刚启动或重启过）；
   *   started：已经算过的这个来源的启动标记时间（hostStarts），宿主又写了更新的、而且比 since 新；
   *   pidRewaitAt / markerRewaitAt：上一次因新进程 / 因启动标记从头再等的时间，各自 REWAIT_MIN_GAP_MS 内不再因同一种
   *   迹象从头等（迹象照样记下，不留到以后再算）。分开记是因为进程迹象常常是白等（浏览器重启、切到另一个兼容浏览器，
   *   这个配置没跟着打开），不能把之后真打开它时的启动标记压下去（复审 engine-refix#1）。
   */
  private readonly holds = new Map<string, Hold>();
  /** 来源 → 它的宿主最近一次写启动标记的时间（browser-host/<source>.starting，见 browser/starting.ts） */
  private hostStarts = new Map<string, number>();
  /** 上一次 poll 的时间：和这次隔得比心跳过期阈值还久 = 引擎被挂起过（系统睡眠） */
  private polledAt: number | null = null;
  private captureIntervalMs: number;

  constructor(db: DatabaseSync, now = Date.now(), options: GuardOptions = {}) {
    this.db = db;
    this.statusPath = options.statusPath ?? null;
    this.hostStatusDir = options.hostStatusDir ?? null;
    this.captureIntervalMs = options.captureIntervalMs ?? DEFAULT_CAPTURE_INTERVAL_MS;
    this.processAlive = options.processAlive ?? defaultProcessAlive;
    this.poll(now, options.policy);
  }

  /**
   * 读进新事件（读库失败时按退避间隔重试，从不抛错）；顺带刷新状态文件。policy 不给时按开启处理。
   * captureIntervalMs：当前的采集间隔（不给沿用上一次的）。
   */
  poll(now = Date.now(), policy?: GuardPolicy, captureIntervalMs?: number): void {
    if (captureIntervalMs !== undefined) this.captureIntervalMs = captureIntervalMs;
    // 时钟往回拨时 retryAt 可能远在未来：超过最长退避就当到点了
    const due = !this.failure || now >= this.failure.retryAt || this.failure.retryAt - now > RETRY_MAX_MS;
    if (policy && !policy.enabled) this.reset();
    else {
      // 睡醒：先记下来再读库，睡了很久的会话不会在这次 prune 里被丢掉
      if (this.polledAt !== null && now - this.polledAt > heartbeatStaleAfterMs(this.captureIntervalMs)) this.timeline.wake(now);
      // 先读宿主状态文件、再读库：宿主恢复时先写 hello 行、再改状态文件，这个顺序下两边之间不会漏掉恢复的那一刻
      this.readHosts(now);
      if (due) this.read(now);
      this.forgetSettled(now);
    }
    this.polledAt = now;
    this.writeStatus(now);
  }

  /** 前台窗口为什么不该截；该截返回 null。会记下「第一次因为状态没跟上而拦」的时间（见 RESUME_GRACE_MS）。 */
  verdict(app: Frontmost, policy: GuardPolicy, now = Date.now()): GuardReason | null {
    if (!policy.enabled) return null;
    const family = browserFamilyOf(app.appId);
    if (!family) return null;
    // 普通窗口的标题不会带 Edge 的「[InPrivate] - Microsoft Edge」后缀：不管扩展怎么说，先按标题认
    if (policy.skipIncognito && privateWindowTitle(app.appId, app.windowTitle)) return "private_title";
    const reason = (tab: TabState): GuardReason | null => {
      if (tab.excluded || domainMatches(tab.domain, policy.excludedDomains)) return "excluded";
      return tab.incognito && policy.skipIncognito ? "incognito" : null;
    };
    // 有焦点窗口的活动标签敏感就不截：它没有标题，别的窗口里同名的普通标签不能盖过它
    for (const tab of this.timeline.focusedTabs(app.appId, now)) {
      const r = reason(tab);
      if (r) return r;
    }
    // 标题对上了扩展看得见的标签：按它判断（规则可能是后加的）
    const match = this.timeline.match(app, now);
    const matched = match ? reason(match) : null;
    if (matched) return matched;
    // 暂停收尾 / 睡醒后过期的会话留下的焦点标签：比在线的状态弱——别的在线会话的焦点标签和窗口标题对上了
    // （另一个浏览器配置在前台），就以在线的为准；否则敏感就不截
    if (!match || !this.timeline.isFocusedMatch(match)) {
      for (const tab of this.timeline.heldTabs(app.appId, now)) {
        const r = reason(tab);
        if (r) return r;
      }
    }
    // 前台窗口有在线会话认领（窗口标题对上了它焦点窗口的活动标签，而且不敏感）：前台就是它的，不为状态还没跟上的来源等，
    // 也不消耗它们的等待（复审 guard-engine#1：配置 B 关着时，配置 A 的普通页面不该白等，更不该把 B 的等待用掉）。
    // 只对上非焦点窗口的活动标签不算：那个会话的焦点不在这个窗口上（焦点是 -1 时前台一定不是它的），可能只是 B 会话恢复出来的
    // 排除页的标题以 A 某个后台窗口的标题开头（A 的路由器页「Login」、B 的「Login - Example Bank」）
    if (match && this.timeline.isFocusedMatch(match)) return null;
    return this.settling(app, family, policy, now) ? "resuming" : null;
  }

  /** 前台窗口是不是一个不该截的浏览器页面 */
  blocks(app: Frontmost, policy: GuardPolicy, now = Date.now()): boolean {
    return this.verdict(app, policy, now) !== null;
  }

  /** 守卫管不管这个前台窗口：开着接收、前台是认得出的浏览器 */
  covers(app: Frontmost, policy: GuardPolicy): boolean {
    return policy.enabled && browserFamilyOf(app.appId) !== null;
  }

  status(now = Date.now()): GuardStatus {
    return {
      failed: this.failure !== null,
      error: this.failure?.message ?? null,
      lastEventAt: this.lastEventAt,
      live: this.live(now),
      updatedAt: now,
    };
  }

  /**
   * 前台窗口没人认领时（见 verdict）：和前台进程同一种浏览器里，有没有来源的状态还没跟上、还在等它的头 RESUME_GRACE_MS
   * （见文件开头「恢复录制的空窗」）。排除清单为空、也不跳过无痕时没什么可拦，不等。
   * 每个来源从第一次因它拦截起等 RESUME_GRACE_MS；等满了就不再等，除非看到它可能正在启动的迹象（见 holds、rewait）。
   */
  private settling(app: Frontmost, family: string, policy: GuardPolicy, now: number): boolean {
    if (policy.excludedDomains.length === 0 && !policy.skipIncognito) return false;
    let fresh = false;
    const waiting = new Map<string, string | null>();
    for (const u of this.timeline.unsettled(app.appId, now, RESUME_GRACE_MS)) {
      if (u.kind === "fresh") fresh = true;
      // 在设置里断开过的来源：暂停收尾之后才断开的，它不会再来补发状态，不等（暂停前的焦点标签照样只拦不放）
      else if (!this.revokedSources.has(u.source)) waiting.set(u.source, u.browser);
    }
    for (const host of this.pausedHosts) {
      if (compatibleBrowser(host.browser, family) && !this.timeline.syncedSince(host.source, host.at)) waiting.set(host.source, host.browser);
    }
    for (const [source, browser] of this.knownSources()) {
      if (!waiting.has(source) && compatibleBrowser(browser, family) && this.absent(source, now)) waiting.set(source, browser);
    }
    this.forgetSettled(now);
    const pid = typeof app.pid === "number" && Number.isSafeInteger(app.pid) && app.pid > 0 ? app.pid : null;
    let holding = fresh;
    for (const source of waiting.keys()) {
      const started = this.hostStarts.get(source) ?? -Infinity;
      let hold = this.holds.get(source);
      if (!hold || now < hold.since) {
        hold = { since: now, pids: pid === null ? [] : [pid], started, pidRewaitAt: null, markerRewaitAt: null };
        this.holds.set(source, hold);
      } else if (rewait(hold, pid, started, now)) {
        hold.since = now;
      }
      if (now - hold.since < RESUME_GRACE_MS) holding = true;
    }
    return holding;
  }

  /** 已经跟上的来源（新会话报过状态、状态文件不再说暂停、冷启动的来源接上了）：忘掉计时起点，下次暂停重新从头等 */
  private forgetSettled(now: number): void {
    if (this.holds.size === 0) return;
    const known = this.knownSources();
    for (const source of this.holds.keys()) {
      const waiting = this.timeline.pausedSource(source, now)
        || this.pausedHosts.some((host) => host.source === source && !this.timeline.syncedSince(source, host.at))
        || (known.has(source) && this.absent(source, now));
      if (!waiting) this.holds.delete(source);
    }
  }

  /**
   * 见过的来源 → 浏览器种类：这个进程里从库里读到过的，加上状态文件 KNOWN_HOST_MS 内更新过的（anon- 来源每次连接都换，不算）。
   * 在设置里断开过的来源（revokedSources）不算
   */
  private knownSources(): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const host of this.knownHosts) out.set(host.source, host.browser);
    for (const [source, s] of this.seen) if (!source.startsWith("anon-")) out.set(source, s.browser);
    for (const source of this.revokedSources) out.delete(source);
    return out;
  }

  /**
   * 冷启动：这个来源现在一个会话都没有（浏览器关着，或者刚启动、hello 还没进库），状态文件也没说它连着在暂停。
   * 状态文件说宿主已经不在了的会话不算（goneSessions）：上一段会话没写 disconnect 就没了，15 分钟内重新打开浏览器时
   * 库里的它看起来还在线，可它的焦点多半早已不是会话恢复出来、此刻在前台的那一页。
   */
  private absent(source: string, now: number): boolean {
    return !this.timeline.present(source, now, this.goneSessions) && !this.pausedHosts.some((host) => host.source === source);
  }

  /**
   * 读 <数据目录>/browser-host/*.status（最多每秒一次；读不了就当没有）：「连着、但在暂停」的宿主，
   * 以及 KNOWN_HOST_MS 内更新过的来源（冷启动用）
   */
  private readHosts(now: number): void {
    if (!this.hostStatusDir || (now >= this.hostsReadAt && now - this.hostsReadAt < HOST_STATUS_EVERY_MS)) return;
    this.hostsReadAt = now;
    const paused: PausedHost[] = [];
    const known: PausedHost[] = [];
    const gone = new Set<string>();
    const revoked = new Set<string>();
    const starts = new Map<string, number>();
    let all: string[] = [];
    try {
      all = readdirSync(this.hostStatusDir);
    } catch {
      // 目录还不存在（从没连过扩展）
    }
    const valid = (source: string) => /^[A-Za-z0-9-]{8,64}$/.test(source) && !source.startsWith("anon-");
    // 启动标记（宿主一读到 hello 就写，见 browser/starting.ts）：这个来源正在启动，hello 可能还没进库
    for (const name of all.filter((n) => n.endsWith(STARTING_SUFFIX)).slice(0, HOST_STATUS_MAX_FILES)) {
      const source = name.slice(0, -STARTING_SUFFIX.length);
      if (!valid(source)) continue;
      try {
        const marker = parseStartingMarker(readFileSync(join(this.hostStatusDir, name), "utf8"));
        if (!marker || now - marker.at > KNOWN_HOST_MS) continue;
        starts.set(source, marker.at);
        known.push({ source, browser: marker.browser, at: marker.at });
      } catch {
        // 读的时候正好在改名：这次跳过
      }
    }
    const names = all.filter((name) => name.endsWith(".status")).slice(0, HOST_STATUS_MAX_FILES);
    // 断开标记：读不到（没有、正在改名）当没断开
    let revocation: ReturnType<typeof parseRevocation> = null;
    if (names.length > 0) {
      try {
        revocation = parseRevocation(readFileSync(join(this.hostStatusDir, REVOCATION_FILE), "utf8"));
      } catch {
        revocation = null;
      }
    }
    for (const name of names) {
      const source = name.slice(0, -".status".length);
      if (!valid(source)) continue;
      try {
        const raw = JSON.parse(readFileSync(join(this.hostStatusDir, name), "utf8")) as Record<string, unknown> | null;
        if (typeof raw?.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) continue;
        const host = { source, browser: typeof raw.browser === "string" ? raw.browser : null, at: raw.updatedAt };
        if (now - host.at <= KNOWN_HOST_MS) known.push(host);
        // 连着的宿主每 30 秒刷新一次；进程没了（断电重启后、崩溃）也不算连着
        const pid = typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
        const alive = raw.connected === true && now - host.at <= HOST_STATUS_FRESH_MS && (pid === null || this.processAlive(pid));
        if (alive && raw.paused === true) paused.push(host);
        if (!alive && typeof raw.sessionId === "string") gone.add(raw.sessionId);
        // 宿主收尾时写了断开过；或者断开时浏览器关着、没有宿主去写，按断开标记里的品牌认（还连着的宿主几秒内自己会退出）。
        // 状态文件之后又有宿主启动过（启动标记更新）：宿主写标记前查过断开标记，它没被断开（重新连接过）
        const restarted = (starts.get(source) ?? -Infinity) > host.at;
        if (!restarted && ((raw.revoked === true && raw.connected !== true) || (!alive && isRevoked(revocation, host.browser)))) revoked.add(source);
      } catch {
        // 读的时候正好坏了 / 被删了：这次跳过
      }
    }
    this.pausedHosts = paused;
    this.knownHosts = known;
    this.goneSessions = gone;
    this.revokedSources = revoked;
    this.hostStarts = starts;
  }

  private read(now: number): void {
    try {
      if (this.lastId === null) this.lastId = this.position(now);
      const next: StatementSync = this.next ??= this.db.prepare(
        `SELECT ${BROWSER_GUARD_COLS} FROM browser_events WHERE id > ? AND kind <> 'download' ORDER BY id LIMIT ${BATCH}`,
      );
      for (;;) {
        const rows: Record<string, unknown>[] = next.all(this.lastId);
        if (rows.length === 0) break;
        // 同一批里按时间应用：扩展补发的排队事件时间更早
        const events: BrowserEvent[] = rows.map(browserEventFromRow).sort((a, b) => a.ts - b.ts || (a.id ?? 0) - (b.id ?? 0));
        for (const event of events) this.apply(event);
        // 每批应用完才前移：中途读失败时下次从这一批重读
        this.lastId = Number(rows[rows.length - 1].id);
        if (rows.length < BATCH) break;
      }
      if (now - this.prunedAt > PRUNE_EVERY_MS || now < this.prunedAt) {
        this.prune(now);
        this.prunedAt = now;
      }
      if (this.failure) {
        console.info("浏览器事件恢复读取，排除规则重新生效", { attempts: this.failure.attempts });
        this.failure = null;
      }
    } catch (error) {
      // 语句可能已经失效（表被重建、连接出错）：下次重新准备
      this.next = null;
      const attempts = (this.failure?.attempts ?? 0) + 1;
      const message = errorText(error);
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10));
      if (attempts === 1 || message !== this.failure?.message) {
        console.warn("读取 browser_events 失败，浏览器排除规则暂不生效，稍后重试", { attempts, retryInMs: delay }, error);
      }
      this.failure = { message, attempts, retryAt: now + delay };
    }
  }

  /** 从最近 LOOKBACK_MS 的事件重放起（扩展每 5 分钟发一次全量 checkpoint）；没有就从表尾开始 */
  private position(now: number): number {
    const start = this.db.prepare("SELECT coalesce(min(id), 0) AS id FROM browser_events WHERE ts >= ?").get(now - LOOKBACK_MS);
    const first = Number(start?.id ?? 0);
    const max = Number(this.db.prepare("SELECT coalesce(max(id), 0) AS id FROM browser_events").get()?.id ?? 0);
    return first > 0 ? first - 1 : max;
  }

  private apply(event: BrowserEvent): void {
    this.timeline.apply(event);
    if (event.kind === "hello") {
      for (const [id, s] of this.sessions) if (s.source === event.source && id !== event.sessionId) s.ended = true;
    }
    let seen = this.sessions.get(event.sessionId);
    if (!seen) {
      seen = { source: event.source, lastAt: event.ts, ended: false };
      this.sessions.set(event.sessionId, seen);
    }
    seen.lastAt = Math.max(seen.lastAt, event.ts);
    if (event.kind === "disconnect") seen.ended = true;
    this.lastEventAt = Math.max(this.lastEventAt ?? event.ts, event.ts);
    this.noteSource(event);
  }

  /** 记下见过的来源（冷启动用）；超过 SEEN_MAX 丢最久没见的 */
  private noteSource(event: BrowserEvent): void {
    if (!event.source) return;
    const known = this.seen.get(event.source);
    this.seen.delete(event.source);
    this.seen.set(event.source, { browser: event.browser ?? known?.browser ?? null, at: Math.max(known?.at ?? event.ts, event.ts) });
    if (this.seen.size <= SEEN_MAX) return;
    let oldest: string | null = null;
    let oldestAt = Infinity;
    for (const [source, s] of this.seen) {
      if (s.at < oldestAt) {
        oldest = source;
        oldestAt = s.at;
      }
    }
    if (oldest !== null) this.seen.delete(oldest);
  }

  private live(now: number): boolean {
    for (const s of this.sessions.values()) if (!s.ended && now - s.lastAt <= STALE_MS) return true;
    return false;
  }

  private prune(now: number): void {
    this.timeline.prune(now);
    for (const [id, s] of this.sessions) if (s.ended || now - s.lastAt > STALE_MS * 4) this.sessions.delete(id);
  }

  /** 关掉了接收：丢掉全部状态；重新打开时和刚启动一样从最近的事件重放 */
  private reset(): void {
    this.pausedHosts = [];
    this.knownHosts = [];
    this.goneSessions = new Set();
    this.revokedSources = new Set();
    this.hostStarts = new Map();
    this.hostsReadAt = -Infinity;
    this.holds.clear();
    this.seen.clear();
    if (this.lastId === null && this.failure === null && this.sessions.size === 0) return;
    this.timeline = new BrowserTimeline();
    this.sessions.clear();
    this.next = null;
    this.lastId = null;
    this.lastEventAt = null;
    this.failure = null;
  }

  private writeStatus(now: number): void {
    if (!this.statusPath) return;
    const status = this.status(now);
    const key = `${status.failed}|${status.error}|${status.live}`;
    if (key === this.statusKey && now >= this.statusAt && now - this.statusAt < STATUS_HEARTBEAT_MS) return;
    try {
      writeAtomic(this.statusPath, JSON.stringify(status));
      this.statusKey = key;
      this.statusAt = now;
      this.statusWarned = false;
    } catch (error) {
      if (!this.statusWarned) console.warn("写入浏览器守卫状态失败", error);
      this.statusWarned = true;
    }
  }
}
